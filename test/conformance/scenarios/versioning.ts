/**
 * 一致性场景——版本（设计 §8.2.3/§8.2.10、§14.1.6）：
 * - cfm-v1 目标漂移三段：ACTIVE 下外部前移 → submit 返回 requiresRebase（非错误、
 *   状态不动）；rebase 锚定新目标后提交受理、全链 APPROVED；APPROVED 后目标再
 *   前移 → completeTask 拒绝（旧签核失效回 CHANGES_REQUESTED），取消后全量清理。
 * - cfm-v2 提交后修改：submit 受理后工作副本被外部改动，退回恢复时版本比对失败
 *   → E_WORKSPACE_DIVERGED + workspace_diverged，不恢复写入。
 */
import * as fs from 'node:fs';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { createRebaseService } from '../../../src/services/rebases.ts';
import { manualApprove } from '../../../src/services/evidence.ts';
import { rawCommitId, execJj } from '../../integration/lifecycle/fixture.ts';
import {
  blockedReasonOf,
  cleanupDepsFor,
  driveToActive,
  mergesFor,
  OPERATOR_SESSION,
  realJjOf,
  reviewApprove,
  reviewsFor,
  submissionsFor,
  taskStatusOf,
  writeWorkFiles,
  writeWorkAndSubmit,
  completeFromApproved,
  type ScenarioCtx,
} from '../fixture.ts';
import type { ScenarioDef } from './types.ts';
import { archiveTask, consumeCleanupIntents, runCleanup, scheduleCleanup } from '../../../src/services/cleanup.ts';
import { isSubmitAccepted } from '../../../src/services/submissions.ts';

/** 外部前移目标 bookmark：根工作副本提交一次并移动 main。 */
async function externallyMoveBookmark(ctx: ScenarioCtx): Promise<string> {
  fs.writeFileSync(join(ctx.rail.repoDir, 'src', 'a', `external-${ctx.rail.scenario}.txt`), `external move ${Date.now()}\n`);
  await execJj(ctx.rail.repoDir, ['commit', '-m', `external target move ${ctx.rail.scenario}`]);
  const moved = await rawCommitId(ctx.rail.repoDir, '@-');
  await execJj(ctx.rail.repoDir, ['bookmark', 'move', 'main', '--to', moved]);
  return moved;
}

export const versioningScenarios: readonly ScenarioDef[] = [
  {
    id: 'cfm-v1',
    category: 'versioning',
    name: '目标漂移：requiresRebase → rebase 新版本 → 全链 APPROVED → 签核后漂移失效回 CHANGES_REQUESTED',
    async run(ctx) {
      const active = await ctx.check('铺到 ACTIVE', () => driveToActive(ctx.rail, ctx.shared));
      ctx.id('claim', active.claimId);
      ctx.id('dispatch', active.dispatchId);
      const artHash = await ctx.check('写工作文件（未提交）', () => writeWorkFiles(ctx, active));

      const moved = await ctx.check('外部前移目标 bookmark（提交前漂移）', () => externallyMoveBookmark(ctx));
      ctx.id('movedTarget', moved);
      await ctx.check('漂移后 submit → requiresRebase（非错误、任务仍 ACTIVE）', async () => {
        const result = await submissionsFor(ctx.rail, ctx.shared).submit({
          taskId: ctx.rail.taskId,
          claimId: active.claimId,
          tokenClaimId: active.claimId,
          session: 'gov-it-exec',
          evidenceManifest: [
            { criterionId: 'cmd-1', exitCode: 0 },
            { criterionId: 'art-1', artifactHash: artHash },
          ],
        });
        assert.equal(isSubmitAccepted(result), false, '漂移后提交不得受理');
        assert.equal((result as { requiresRebase?: boolean }).requiresRebase, true);
        assert.equal((result as { currentTarget?: string }).currentTarget, moved);
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'ACTIVE');
      });

      await ctx.check('rebase → 无冲突锚定新目标，任务保持 ACTIVE', async () => {
        const result = await createRebaseService({ db: ctx.shared.db, config: ctx.rail.config, jj: ctx.rail.jj }).rebase({
          taskId: ctx.rail.taskId,
          session: 'gov-it-exec',
        });
        assert.equal(result.conflicts.length, 0);
        assert.equal(result.taskStatus, 'ACTIVE');
        assert.deepEqual(result.supersededSubmissionIds, [], '首次提交前漂移无旧提交可作废');
        ctx.id('rebasedCommit', result.newCommitId);
      });
      await ctx.check('执行者修复过期工作副本（§7.1 rebase 后由 worker update-stale）', async () => {
        const fixed = await realJjOf(ctx.rail).workspaceUpdateStale(active.devWsPath);
        assert.equal(fixed.staleRecovered, true, 'rebase 后工作副本应确为 stale 并被修复');
      });
      const final = await ctx.check('rebase 后 submit 受理（新提交号）', () => writeWorkAndSubmit(ctx, active));
      await ctx.check('新版本全链 → APPROVED → COMPLETED（合并落新提交）', async () => {
        await reviewApprove(ctx, final.artHash);
        await completeFromApproved(ctx);
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'COMPLETED');
      });

      await ctx.check('合并结果 = rebase 后提交号', () => {
        const row = ctx.shared.db
          .prepare('SELECT result_commit FROM merges WHERE submission_id = ?')
          .get(final.submissionId) as { result_commit?: string } | undefined;
        assert.equal(row?.result_commit, final.commitId);
      });
    },
  },
  {
    id: 'cfm-v1b',
    category: 'versioning',
    name: 'APPROVED 后目标移动：completeTask 拒绝合并、旧签核失效回 CHANGES_REQUESTED',
    async run(ctx) {
      const active = await ctx.check('铺到 ACTIVE', () => driveToActive(ctx.rail, ctx.shared));
      ctx.id('claim', active.claimId);
      ctx.id('dispatch', active.dispatchId);
      const submitted = await ctx.check('写工作文件 + submit + 评审通过 → APPROVED', async () => {
        const s = await writeWorkAndSubmit(ctx, active);
        await reviewApprove(ctx, s.artHash);
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'APPROVED');
        return s;
      });
      const moved = await ctx.check('签核后外部前移目标', () => externallyMoveBookmark(ctx));
      ctx.id('movedTarget', moved);
      await ctx.expectReject('completeTask → E_JJ_TARGET_MOVED（旧签核失效）', 'E_JJ_TARGET_MOVED', '旧签核失效', () =>
        mergesFor(ctx.rail, ctx.shared).completeTask({ taskId: ctx.rail.taskId, session: 'gov-cfm' }),
      );
      await ctx.check('任务回 CHANGES_REQUESTED，gov 不动被外部移动的目标', async () => {
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'CHANGES_REQUESTED');
        const current = await ctx.rail.jj.bookmarkCurrent('main');
        assert.equal(current.commitId, moved);
      });
      const deps = cleanupDepsFor(ctx.rail, ctx.shared);
      await ctx.check('取消收尾 → 归档 + 全量清理回执', async () => {
        await submissionsFor(ctx.rail, ctx.shared).cancel({ taskId: ctx.rail.taskId, session: OPERATOR_SESSION });
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'CANCELLED');
        archiveTask(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        await consumeCleanupIntents(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        scheduleCleanup(deps, ctx.rail.taskId, { kind: 'full' }, 'gov-cfm');
        const run = await runCleanup(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        assert.equal(run.failed, 0);
        assert.equal(run.total, run.done);
      });
    },
  },
  {
    id: 'cfm-v2',
    category: 'versioning',
    name: '提交后修改：退回恢复时工作副本偏离受审提交 → WORKSPACE_DIVERGED，不恢复写入',
    async run(ctx) {
      const active = await ctx.check('铺到 ACTIVE', () => driveToActive(ctx.rail, ctx.shared));
      ctx.id('claim', active.claimId);
      ctx.id('dispatch', active.dispatchId);
      const submitted = await ctx.check('写工作文件 + submit 受理', () => writeWorkAndSubmit(ctx, active));

      ctx.rail.jj.armEditOnNextRevAdd = true;
      const reviews = reviewsFor(ctx.rail, ctx.shared);
      const session = await ctx.check('onMergeReady 建评审（开发环境暂停）', () => reviews.onMergeReady({ taskId: ctx.rail.taskId, session: 'gov-cfm-poll' }));
      ctx.id('review', session.reviewId);
      const capability = session.reviewerCapabilityId;
      if (capability === null) {
        throw new Error('评审回执缺 reviewerCapabilityId');
      }
      await ctx.check('reviewAccept → IN_REVIEW', () =>
        reviews
          .reviewAccept({ taskId: ctx.rail.taskId, reviewId: session.reviewId, tokenReviewId: session.reviewId, session: capability })
          .then((r) => assert.equal(r.taskStatus, 'IN_REVIEW')),
      );

      await ctx.check('外部改动开发工作副本（受审版本被污染）', () => {
        fs.mkdirSync(join(active.devWsPath, 'src', 'a'), { recursive: true });
        fs.writeFileSync(join(active.devWsPath, 'src', 'a', `stray-${ctx.rail.scenario}.txt`), 'post-submit external edit\n');
      });
      // 已登记观察（登记不修）：validateEvidence 对 changes_requested 退回也要求
      // 逐条完整证据（含 manual 回执），严于设计 §8.3.4（证据完整是签核通过条件）；
      // 场景按现行服务语义先备人工回执再退回。
      const manual = manualApprove(
        { db: ctx.shared.db },
        { taskId: ctx.rail.taskId, criterionId: 'man-1', session: 'gov-cfm-op', note: '一致性场景人工核验' },
      );
      await ctx.expectReject('退回恢复比对失败 → E_WORKSPACE_DIVERGED（不恢复写入）', 'E_WORKSPACE_DIVERGED', '退回恢复转人工', () =>
        reviews.reviewSubmit({
          taskId: ctx.rail.taskId,
          reviewId: session.reviewId,
          tokenReviewId: session.reviewId,
          session: capability,
          payload: {
            verdict: 'changes_requested',
            reasonClass: 'code',
            findings: [{ severity: 'low', note: '示例退回', disposition: 'OPEN' }],
            evidence: [
              { criterionId: 'cmd-1', exitCode: 0 },
              { criterionId: 'art-1', artifactHash: submitted.artHash },
              { criterionId: 'man-1', manualDecisionId: manual.manualDecisionId },
            ],
            reportRef: `gov-cfm://${ctx.rail.taskId}/review-report`,
          },
        }),
      );
      await ctx.check('任务 = CHANGES_REQUESTED + blocked_reason=workspace_diverged', () => {
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'CHANGES_REQUESTED');
        assert.equal(blockedReasonOf(ctx.shared, ctx.rail.taskId), 'workspace_diverged');
      });
      await ctx.check('分叉阻断事件留档（return_recovery_blocked）', () => {
        const rows = ctx.shared.db
          .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'return_recovery_blocked'")
          .all(ctx.rail.taskId);
        assert.equal(rows.length, 1);
      });

      const deps = cleanupDepsFor(ctx.rail, ctx.shared);
      await ctx.check('人工取消 → 归档 + 全量清理回执收口', async () => {
        await submissionsFor(ctx.rail, ctx.shared).cancel({ taskId: ctx.rail.taskId, session: OPERATOR_SESSION });
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'CANCELLED');
        archiveTask(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        await consumeCleanupIntents(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        scheduleCleanup(deps, ctx.rail.taskId, { kind: 'full' }, 'gov-cfm');
        const run = await runCleanup(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        assert.equal(run.failed, 0);
        assert.equal(run.total, run.done);
      });
    },
  },
];
