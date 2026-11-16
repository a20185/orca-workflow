/**
 * 一致性场景——状态机（设计 §7.1/§7.2）：
 * - cfm-s1 合法全链：DECLARED→ACTIVE→REVIEW_REQUESTED→IN_REVIEW→APPROVED→
 *   MERGED→COMPLETED，迁移事件序与终态认领 RELEASED、资源零残留。
 * - cfm-s2 非法迁移与认领唯一性：未声明完成/重复认领/令牌错绑/终态后动作全部
 *   按既定错误码拒绝，状态不被破坏；取消后全量清理回执。
 */
import { strict as assert } from 'node:assert';
import { declareTask } from '../../../src/services/tasks.ts';
import { manualApprove } from '../../../src/services/evidence.ts';
import { TASK_EVENTS } from '../../../src/state/task-machine.ts';
import {
  claimsFor,
  cleanupDepsFor,
  COORD_SESSION,
  DECLARER_SESSION,
  driveToActive,
  EXEC_SESSION,
  mergesFor,
  OPERATOR_SESSION,
  reviewsFor,
  ScenarioFailure,
  submissionsFor,
  taskEventsOf,
  taskStatusOf,
  claimStatusOf,
  writeWorkAndSubmit,
  type ScenarioCtx,
} from '../fixture.ts';
import type { ScenarioDef } from './types.ts';
import { archiveTask, consumeCleanupIntents, runCleanup, scheduleCleanup } from '../../../src/services/cleanup.ts';
import { envExists, execJj } from '../../integration/lifecycle/fixture.ts';

const TRANSITION_TYPES = new Set<string>(TASK_EVENTS);

/** 任务的迁移事件序（events 表 type ∈ TASK_EVENTS，按 seq）。 */
function transitionTrail(ctx: ScenarioCtx): string[] {
  const rows = ctx.shared.db
    .prepare('SELECT type FROM events WHERE task_id = ? ORDER BY seq ASC')
    .all(ctx.rail.taskId) as Array<{ type: string }>;
  return rows.map((r) => r.type).filter((t) => TRANSITION_TYPES.has(t));
}

async function jjWorkspaceNames(ctx: ScenarioCtx): Promise<string[]> {
  const { stdout } = await execJj(ctx.rail.repoDir, ['workspace', 'list', '-T', 'name ++ "\\n"']);
  return stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
}

export const stateScenarios: readonly ScenarioDef[] = [
  {
    id: 'cfm-s1',
    category: 'state',
    name: '合法全链状态机：七个状态逐级迁移、事件序完整、认领 RELEASED、资源零残留',
    async run(ctx) {
      const active = await ctx.check('declare→claim→accept 铺到 ACTIVE', () => driveToActive(ctx.rail, ctx.shared));
      ctx.id('claim', active.claimId);
      ctx.id('dispatch', active.dispatchId);
      ctx.id('devEnv', active.devEnvId);
      await ctx.check('任务状态 = ACTIVE', () => {
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'ACTIVE');
      });
      await ctx.check('认领状态 = ACTIVE（唯一有效写入认领）', () => {
        assert.equal(claimStatusOf(ctx.shared, active.claimId), 'ACTIVE');
      });

      const submitted = await ctx.check('写工作文件 + submit', () => writeWorkAndSubmit(ctx, active));
      await ctx.check('submit 后任务状态 = REVIEW_REQUESTED', () => {
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'REVIEW_REQUESTED');
      });

      ctx.rail.jj.armEditOnNextRevAdd = true;
      const reviews = reviewsFor(ctx.rail, ctx.shared);
      const session = await ctx.check('onMergeReady 建评审会话', () =>
        reviews.onMergeReady({ taskId: ctx.rail.taskId, session: 'gov-cfm-poll' }),
      );
      ctx.id('review', session.reviewId);
      const capability = session.reviewerCapabilityId;
      if (capability === null) {
        throw new ScenarioFailure('评审回执缺 reviewerCapabilityId');
      }
      await ctx.check('reviewAccept → IN_REVIEW', async () => {
        const accepted = await reviews.reviewAccept({
          taskId: ctx.rail.taskId,
          reviewId: session.reviewId,
          tokenReviewId: session.reviewId,
          session: capability,
        });
        assert.equal(accepted.taskStatus, 'IN_REVIEW');
      });
      const manual = await ctx.check('人工验收回执（manual 标准）', () =>
        manualApprove(
          { db: ctx.shared.db },
          { taskId: ctx.rail.taskId, criterionId: 'man-1', session: OPERATOR_SESSION, note: '一致性场景人工核验' },
        ),
      );
      await ctx.check('reviewSubmit(approved) → APPROVED', async () => {
        const verdict = await reviews.reviewSubmit({
          taskId: ctx.rail.taskId,
          reviewId: session.reviewId,
          tokenReviewId: session.reviewId,
          session: capability,
          payload: {
            verdict: 'approved',
            findings: [],
            evidence: [
              { criterionId: 'cmd-1', exitCode: 0 },
              { criterionId: 'art-1', artifactHash: submitted.artHash },
              { criterionId: 'man-1', manualDecisionId: manual.manualDecisionId },
            ],
            reportRef: `gov-cfm://${ctx.rail.taskId}/review-report`,
          },
        });
        assert.equal(verdict.taskStatus, 'APPROVED');
      });

      const deps = cleanupDepsFor(ctx.rail, ctx.shared);
      await ctx.check('评审结论清理意图消费（评审侧资源销毁）', async () => {
        const consumed = await consumeCleanupIntents(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        assert.equal(consumed.consumed, 1);
      });
      await ctx.check('评审侧清理 3 项全成（dispatch/env/workspace）', async () => {
        const run = await runCleanup(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        assert.equal(run.total, 3);
        assert.equal(run.failed, 0);
      });
      const completed = await ctx.check('completeTask → COMPLETED（MERGED 中间态经合并读回确认）', () =>
        mergesFor(ctx.rail, ctx.shared).completeTask({ taskId: ctx.rail.taskId, session: 'gov-cfm' }),
      );
      assert.equal(completed.taskStatus, 'COMPLETED');
      await ctx.check('合并读回确认：merges 行 result_commit = 提交号', () => {
        const row = ctx.shared.db
          .prepare('SELECT result_commit FROM merges WHERE submission_id = ?')
          .get(submitted.submissionId) as { result_commit?: string } | undefined;
        assert.equal(row?.result_commit, submitted.commitId);
      });
      await ctx.check('完成后认领 = RELEASED', () => {
        assert.equal(claimStatusOf(ctx.shared, active.claimId), 'RELEASED');
      });
      await ctx.check('迁移事件序 = accept→submit→review_accept→approve→merge_confirmed→complete', () => {
        assert.deepEqual(transitionTrail(ctx), [
          'accept',
          'submit',
          'review_accept',
          'approve',
          'merge_confirmed',
          'complete',
        ]);
      });
      await ctx.check('开发容器销毁（docker 无此 env）', () => envExists(active.devEnvId).then((e) => assert.equal(e, false)));
      await ctx.check('jj 工作区只剩 default', async () => {
        assert.deepEqual(await jjWorkspaceNames(ctx), ['default']);
      });
      await ctx.check('清理项全 done', async () => {
        const { cleanupItems } = await import('../../../src/services/cleanup.ts');
        const items = cleanupItems(ctx.shared.db, ctx.rail.taskId);
        assert.ok(items.length > 0);
        assert.ok(items.every((item) => item.status === 'done'));
      });
    },
  },
  {
    id: 'cfm-s2',
    category: 'state',
    name: '非法迁移与认领唯一性：重复认领/令牌错绑/终态后动作按错误码拒绝；取消后全量清理回执',
    async run(ctx) {
      await ctx.check('declare（DECLARED）', () =>
        declareTask({ db: ctx.shared.db, config: ctx.rail.config, orca: ctx.rail.orca }, { spec: ctx.rail.spec, session: DECLARER_SESSION }),
      );
      await ctx.check('DECLARED 状态入库', () => {
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'DECLARED');
      });
      await ctx.expectReject('未认领提交被拒（E_SUBMIT_INVALID）', 'E_SUBMIT_INVALID', '认领不属于该任务', () =>
        submissionsFor(ctx.rail, ctx.shared).submit({
          taskId: ctx.rail.taskId,
          claimId: 'clm_bogus',
          tokenClaimId: 'clm_bogus',
          session: EXEC_SESSION,
          evidenceManifest: [],
        }),
      );
      const claim = await ctx.check('首次认领 → DISPATCHED', async () => {
        const result = await claimsFor(ctx.rail, ctx.shared).claim(COORD_SESSION, { taskId: ctx.rail.taskId });
        ctx.id('claim', result.claimId);
        ctx.id('dispatch', result.dispatchId);
        return result;
      });
      assert.ok(claim.workType === 'engineering', '状态场景夹具只支持 engineering 认领');
      await ctx.expectReject('并发第二认领被拒（E_CLAIM_EXISTS，§14.1.2 唯一写入者）', 'E_CLAIM_EXISTS', '任务已有未终结认领', () =>
        claimsFor(ctx.rail, ctx.shared).claim(COORD_SESSION, { taskId: ctx.rail.taskId }),
      );
      await ctx.expectReject('令牌错绑的 accept 被拒（E_CLAIM_STATE_INVALID）', 'E_CLAIM_STATE_INVALID', '令牌未绑定该认领', () =>
        claimsFor(ctx.rail, ctx.shared).accept({
          taskId: ctx.rail.taskId,
          claimId: claim.claimId,
          tokenClaimId: 'clm_other',
          session: EXEC_SESSION,
        }),
      );
      await ctx.check('gov 预结算派工后 accept → ACTIVE', async () => {
        await ctx.rail.orca.workerStop(claim.dispatchId);
        await claimsFor(ctx.rail, ctx.shared).accept({
          taskId: ctx.rail.taskId,
          claimId: claim.claimId,
          tokenClaimId: claim.claimId,
          session: EXEC_SESSION,
        });
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'ACTIVE');
      });
      await ctx.expectReject('ACTIVE 后重复 accept 被拒', 'E_CLAIM_STATE_INVALID', '不可接受', () =>
        claimsFor(ctx.rail, ctx.shared).accept({
          taskId: ctx.rail.taskId,
          claimId: claim.claimId,
          tokenClaimId: claim.claimId,
          session: EXEC_SESSION,
        }),
      );
      await ctx.expectReject('ACTIVE 后再次认领被拒', 'E_CLAIM_STATE_INVALID', '不可认领', () =>
        claimsFor(ctx.rail, ctx.shared).claim(COORD_SESSION, { taskId: ctx.rail.taskId }),
      );
      await ctx.expectReject('无提交时 onMergeReady 被拒', 'E_REQUEST_INVALID', '无可审提交', () =>
        reviewsFor(ctx.rail, ctx.shared).onMergeReady({ taskId: ctx.rail.taskId, session: 'gov-cfm-poll' }),
      );
      await ctx.expectReject('未知评审号的 reviewAccept 被拒（E_NOT_FOUND）', 'E_NOT_FOUND', undefined, () =>
        reviewsFor(ctx.rail, ctx.shared).reviewAccept({
          taskId: ctx.rail.taskId,
          reviewId: 'rev_bogus',
          tokenReviewId: 'rev_bogus',
          session: 'whoever',
        }),
      );
      await ctx.check('人工取消 ACTIVE → CANCELLED', () =>
        submissionsFor(ctx.rail, ctx.shared).cancel({ taskId: ctx.rail.taskId, session: OPERATOR_SESSION }).then(() => {
          assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'CANCELLED');
        }),
      );
      await ctx.expectReject('CANCELLED 后 submit 被拒（认领已非 ACTIVE）', 'E_SUBMIT_INVALID', '不可提交', () =>
        submissionsFor(ctx.rail, ctx.shared).submit({
          taskId: ctx.rail.taskId,
          claimId: claim.claimId,
          tokenClaimId: claim.claimId,
          session: EXEC_SESSION,
          evidenceManifest: [],
        }),
      );
      await ctx.expectReject('CANCELLED 后认领被拒', 'E_CLAIM_STATE_INVALID', '不可认领', () =>
        claimsFor(ctx.rail, ctx.shared).claim(COORD_SESSION, { taskId: ctx.rail.taskId }),
      );
      await ctx.expectReject('CANCELLED 后 rebase 被拒', 'E_REQUEST_INVALID', '不可 rebase', () =>
        (async () => {
          const { createRebaseService } = await import('../../../src/services/rebases.ts');
          return createRebaseService({ db: ctx.shared.db, config: ctx.rail.config, jj: ctx.rail.jj }).rebase({
            taskId: ctx.rail.taskId,
            session: EXEC_SESSION,
          });
        })(),
      );
      const deps = cleanupDepsFor(ctx.rail, ctx.shared);
      await ctx.check('取消后归档 + 全量清理回执', async () => {
        archiveTask(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        await consumeCleanupIntents(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        scheduleCleanup(deps, ctx.rail.taskId, { kind: 'full' }, 'gov-cfm');
        const run = await runCleanup(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        assert.equal(run.failed, 0);
        assert.equal(run.total, run.done);
      });
      await ctx.check('取消清理把认领 FENCED', () => {
        assert.equal(claimStatusOf(ctx.shared, claim.claimId), 'FENCED');
      });
      await ctx.check('清理回执事件存在', () => {
        assert.ok(taskEventsOf(ctx.shared, ctx.rail.taskId, 'cleanup_receipt').length > 0);
      });
      await ctx.check('环境销毁 + jj 工作区回 default', async () => {
        const ws = ctx.shared.db
          .prepare('SELECT host_path, env_instance_id FROM workspaces WHERE workspace_id = ?')
          .get(claim.workspace.workspaceId) as { host_path: string; env_instance_id: string } | undefined;
        assert.ok(ws !== undefined);
        assert.equal(await envExists(String(ws.env_instance_id)), false);
        assert.deepEqual(await jjWorkspaceNames(ctx), ['default']);
      });
    },
  },
];
