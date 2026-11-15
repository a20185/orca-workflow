/**
 * 一致性场景——清理（设计 §8.6 资源清理合同、§14.1.13）：
 * - cfm-c1 失败路径：task fail → FAILED → 归档（未产出证据如实 missing）→ 全量
 *   清理回执（认领 FENCED、env/workspace/派工归零）→ 重复清理幂等（零新外部调用）。
 * - cfm-c2 取消路径：REVIEW_REQUESTED 在飞评审的人工取消 → 评审资源随取消销毁
 *   （§8.6 中止路径：Dispatch 结算后即销毁，无需结论）→ 全量清理回执。
 */
import { strict as assert } from 'node:assert';
import { archiveTask, cleanupItems, consumeCleanupIntents, runCleanup, scheduleCleanup } from '../../../src/services/cleanup.ts';
import { envExists, execJj } from '../../integration/lifecycle/fixture.ts';
import {
  claimStatusOf,
  cleanupDepsFor,
  driveToActive,
  OPERATOR_SESSION,
  reviewsFor,
  submissionsFor,
  taskEventsOf,
  taskStatusOf,
  writeWorkAndSubmit,
  type ScenarioCtx,
} from '../fixture.ts';
import type { ScenarioDef } from './types.ts';

async function jjWorkspaceNames(ctx: ScenarioCtx): Promise<string[]> {
  const { stdout } = await execJj(ctx.rail.repoDir, ['workspace', 'list', '-T', 'name ++ "\\n"']);
  return stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
}

export const cleanupScenarios: readonly ScenarioDef[] = [
  {
    id: 'cfm-c1',
    category: 'cleanup',
    name: 'task fail 全量清理：回执齐全、资源归零、重复清理幂等（零新外部调用）',
    async run(ctx) {
      const active = await ctx.check('铺到 ACTIVE', () => driveToActive(ctx.rail, ctx.shared));
      ctx.id('claim', active.claimId);
      ctx.id('dispatch', active.dispatchId);
      ctx.id('devEnv', active.devEnvId);
      await ctx.check('task fail → FAILED', () =>
        submissionsFor(ctx.rail, ctx.shared)
          .fail({ taskId: ctx.rail.taskId, session: 'gov-cfm-exec', reason: '一致性场景业务失败' })
          .then(() => assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'FAILED')),
      );
      const deps = cleanupDepsFor(ctx.rail, ctx.shared);
      await ctx.check('归档（无评审证据时不伪造产物，如实 missing）', async () => {
        const archived = archiveTask(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        assert.equal(archived.evidenceCopied, 0);
        const manifest = JSON.parse(
          (await import('node:fs')).readFileSync(`${archived.dir}/archive-manifest.json`, 'utf8'),
        ) as { evidence: Array<{ criterionId: string; status: string }> };
        assert.equal(manifest.evidence.find((e) => e.criterionId === 'art-1')?.status, 'missing');
      });
      await ctx.check('全量清理回执（消费意图 + 排程 + 执行）', async () => {
        await consumeCleanupIntents(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        scheduleCleanup(deps, ctx.rail.taskId, { kind: 'full' }, 'gov-cfm');
        const run = await runCleanup(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        assert.equal(run.failed, 0);
        assert.equal(run.total, run.done);
      });
      await ctx.check('清理项全 done + cleanup_receipt 事件', () => {
        const items = cleanupItems(ctx.shared.db, ctx.rail.taskId);
        assert.ok(items.length > 0);
        assert.ok(items.every((item) => item.status === 'done'));
        assert.ok(taskEventsOf(ctx.shared, ctx.rail.taskId, 'cleanup_receipt').length > 0);
      });
      await ctx.check('认领 FENCED、派工已释放、环境销毁、jj 回 default', async () => {
        assert.equal(claimStatusOf(ctx.shared, active.claimId), 'FENCED');
        assert.ok(ctx.rail.orca.releaseCalls.some((r) => r.dispatch === active.dispatchId));
        assert.equal(await envExists(active.devEnvId), false);
        assert.deepEqual(await jjWorkspaceNames(ctx), ['default']);
      });
      await ctx.check('重复 runCleanup 幂等：全 done、零新外部调用', async () => {
        const destroyBefore = ctx.shared.env.destroyCalls.length;
        const forgetBefore = ctx.rail.jj.workspaceForgetCalls.length;
        const stopBefore = ctx.rail.orca.stopCalls.length;
        const releaseBefore = ctx.rail.orca.releaseCalls.length;
        const rerun = await runCleanup(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        assert.equal(rerun.total, rerun.done);
        assert.equal(rerun.failed, 0);
        assert.equal(ctx.shared.env.destroyCalls.length, destroyBefore, '不得再调 destroy');
        assert.equal(ctx.rail.jj.workspaceForgetCalls.length, forgetBefore, '不得再调 workspaceForget');
        assert.equal(ctx.rail.orca.stopCalls.length, stopBefore, '不得再调 workerStop');
        assert.equal(ctx.rail.orca.releaseCalls.length, releaseBefore, '不得再调 workerRelease');
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'FAILED', '重复清理不得重开任务');
      });
    },
  },
  {
    id: 'cfm-c2',
    category: 'cleanup',
    name: 'REVIEW_REQUESTED 人工取消：在飞评审随取消销毁（中止路径无需结论），全量清理回执',
    async run(ctx) {
      const active = await ctx.check('铺到 ACTIVE', () => driveToActive(ctx.rail, ctx.shared));
      ctx.id('claim', active.claimId);
      ctx.id('dispatch', active.dispatchId);
      ctx.id('devEnv', active.devEnvId);
      await ctx.check('写工作文件 + submit → REVIEW_REQUESTED', () =>
        writeWorkAndSubmit(ctx, active).then(() => assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'REVIEW_REQUESTED')),
      );
      ctx.rail.jj.armEditOnNextRevAdd = true;
      const session = await ctx.check('onMergeReady 建评审（在飞）', () =>
        reviewsFor(ctx.rail, ctx.shared).onMergeReady({ taskId: ctx.rail.taskId, session: 'gov-cfm-poll' }),
      );
      ctx.id('review', session.reviewId);
      const reviewWsId = String(
        ctx.shared.db.prepare('SELECT workspace_id FROM reviews WHERE review_id = ?').get(session.reviewId)?.workspace_id,
      );
      const reviewEnv = String(
        (
          ctx.shared.db.prepare('SELECT env_instance_id FROM workspaces WHERE workspace_id = ?').get(reviewWsId) as
            | { env_instance_id?: string }
            | undefined
        )?.env_instance_id ?? '',
      );
      ctx.id('reviewEnv', reviewEnv);
      await ctx.check('评审环境在飞存在', () => envExists(reviewEnv).then((e) => assert.equal(e, true)));

      const deps = cleanupDepsFor(ctx.rail, ctx.shared);
      await ctx.check('人工取消 → CANCELLED + 在飞评审销毁意图', async () => {
        await submissionsFor(ctx.rail, ctx.shared).cancel({ taskId: ctx.rail.taskId, session: OPERATOR_SESSION });
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'CANCELLED');
      });
      await ctx.check('取消清理回执：评审与开发资源全销毁', async () => {
        archiveTask(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        await consumeCleanupIntents(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        scheduleCleanup(deps, ctx.rail.taskId, { kind: 'full' }, 'gov-cfm');
        const run = await runCleanup(deps, { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
        assert.equal(run.failed, 0);
        assert.equal(run.total, run.done);
      });
      await ctx.check('评审工作区已注销（jj 无 gr- 残留）', async () => {
        const names = await jjWorkspaceNames(ctx);
        assert.deepEqual(names, ['default']);
      });
      await ctx.check('两侧环境销毁 + 认领 FENCED', async () => {
        assert.equal(await envExists(reviewEnv), false);
        assert.equal(await envExists(active.devEnvId), false);
        assert.equal(claimStatusOf(ctx.shared, active.claimId), 'FENCED');
      });
      await ctx.check('评审派工随取消结算（清理项 dispatch+terminal 均 done）', () => {
        const items = cleanupItems(ctx.shared.db, ctx.rail.taskId).filter(
          (item) => item.refId === session.dispatchId && (item.kind === 'dispatch' || item.kind === 'terminal'),
        );
        assert.ok(items.length > 0, '应登记评审派工清理项');
        assert.ok(items.every((item) => item.status === 'done'), `评审派工项应全 done: ${JSON.stringify(items)}`);
      });
    },
  },
];
