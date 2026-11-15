/**
 * 一致性场景——恢复（设计 §7.3、§13、§14.1.12）：
 * - cfm-r1 认领链外部调用点中途退出：env.create 已执行未回执 → 认领 UNCERTAIN、
 *   阻断第二写入者；verify-external 判 EXTERNAL_DONE；confirm-done 续跑复用既有
 *   容器（不重建 workspace/env，派工仅一次）；随后全链完成。重复 confirm 幂等。
 */
import { strict as assert } from 'node:assert';
import {
  claimStatusOf,
  driveClaimed,
  OPERATOR_RECOVERY_SESSION,
  opRow,
  recoveryFor,
  taskStatusOf,
  verifyExternal,
  withFaults,
  writeWorkAndSubmit,
  reviewApprove,
  completeFromApproved,
  type ScenarioCtx,
} from '../fixture.ts';
import type { ScenarioDef } from './types.ts';

export const recoveryScenarios: readonly ScenarioDef[] = [
  {
    id: 'cfm-r1',
    category: 'recovery',
    name: '认领链不确定退出 → UNCERTAIN 阻断 → 查明 DONE → confirm 复用资源续跑 → 全链完成',
    async run(ctx) {
      await ctx.check('故障认领（SimulatedExit after env.create：容器已建未回执）浮出', async () => {
        let threw: unknown;
        try {
          await driveClaimed(ctx.rail, ctx.shared, { env: withFaults(ctx.shared.env, { method: 'create', when: 'after' }) });
        } catch (err) {
          threw = err;
        }
        assert.ok(threw instanceof Error && threw.message.includes('SIMULATED_EXIT(after)'), `预期注入退出，实际: ${String(threw)}`);
      });
      const claimId = await ctx.check('认领行 = UNCERTAIN（禁止创建替代写入者）', () => {
        const row = ctx.shared.db
          .prepare('SELECT claim_id, status FROM claims WHERE task_id = ?')
          .get(ctx.rail.taskId) as { claim_id: string; status: string };
        assert.equal(row.status, 'UNCERTAIN');
        ctx.id('claim', row.claim_id);
        return row.claim_id;
      });
      await ctx.expectReject('UNCERTAIN 未处置前第二认领被拒（E_CLAIM_EXISTS）', 'E_CLAIM_EXISTS', undefined, () =>
        driveClaimed(ctx.rail, ctx.shared),
      );
      const envOp = await ctx.check('env 步骤操作行 = UNCERTAIN', () => opRow(ctx.shared.db, `claim:${claimId}:env`));

      const recovery = recoveryFor(ctx.rail, ctx.shared);
      const verification = await ctx.check('verify-external 判 EXTERNAL_DONE（按挂载发现容器）', () => verifyExternal(recovery, envOp.operationId));

      // 未经查明的处置先于任何 disposition 验证（操作仍 UNCERTAIN 才是 E_RECOVERY_UNVERIFIED 的口径）。
      await ctx.expectReject('未经查明的处置被拒（E_RECOVERY_UNVERIFIED）', 'E_RECOVERY_UNVERIFIED', undefined, () =>
        recovery.operationResume({ operationId: envOp.operationId, action: 'mark-failed-retryable', session: OPERATOR_RECOVERY_SESSION }),
      );
      await ctx.expectReject('引用不符的处置被拒（E_RECOVERY_UNVERIFIED）', 'E_RECOVERY_UNVERIFIED', undefined, () =>
        recovery.operationResume({
          operationId: envOp.operationId,
          action: 'confirm-done',
          verificationRef: 'gvr_bogus',
          session: OPERATOR_RECOVERY_SESSION,
        }),
      );
      await ctx.expectReject('分类与动作不符被拒（DONE 不可 mark-failed，E_RECOVERY_UNVERIFIED）', 'E_RECOVERY_UNVERIFIED', undefined, () =>
        recovery.operationResume({
          operationId: envOp.operationId,
          action: 'mark-failed-retryable',
          verificationRef: verification.verificationId,
          session: OPERATOR_RECOVERY_SESSION,
        }),
      );

      const counters = () => ({
        envCreated: ctx.shared.env.createdEnvIds.length,
        wsAdds: ctx.rail.jj.workspaceAddCalls.length,
        realStarts: ctx.rail.orca.realStarts.length,
      });
      const before = counters();
      const confirmed = await ctx.check('confirm-done 续跑：不重建 workspace/env，派工仅一次', async () => {
        const result = await recovery.operationResume({
          operationId: envOp.operationId,
          action: 'confirm-done',
          verificationRef: verification.verificationId,
          session: OPERATOR_RECOVERY_SESSION,
        });
        assert.equal(result.action, 'confirm-done');
        return result;
      });
      assert.equal((confirmed as { idempotentReplay?: boolean }).idempotentReplay, false);
      const after = counters();
      await ctx.check('续跑副作用计数：env +0 / workspace +0 / 派工 +1', () => {
        assert.equal(after.envCreated - before.envCreated, 0, '已查明的容器不得重建');
        assert.equal(after.wsAdds - before.wsAdds, 0, '已查明的 workspace 不得重建');
        assert.equal(after.realStarts - before.realStarts, 1, '续跑只派一次工');
      });
      await ctx.check('续跑后认领 ACTIVE、任务 ACTIVE', () => {
        assert.equal(claimStatusOf(ctx.shared, claimId), 'ACTIVE');
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'ACTIVE');
      });
      await ctx.check('操作行 CONFIRMED', () => {
        assert.equal(opRow(ctx.shared.db, `claim:${claimId}:env`).status, 'CONFIRMED');
      });
      await ctx.check('重复 confirm 幂等回放（零新副作用）', async () => {
        const replay = await recovery.operationResume({
          operationId: envOp.operationId,
          action: 'confirm-done',
          verificationRef: verification.verificationId,
          session: OPERATOR_RECOVERY_SESSION,
        });
        assert.equal((replay as { idempotentReplay?: boolean }).idempotentReplay, true);
        assert.deepEqual(counters(), after);
      });

      // 续跑后的认领走正常链尾：提交 → 评审 → 合并 → 完成。
      const activeLike = {
        claimId,
        dispatchId: String((confirmed as { summary?: Record<string, unknown> }).summary?.['dispatchId'] ?? ''),
        workspaceId: '',
        devWsPath: '',
        devEnvId: '',
      };
      // devWs 路径从工作区行取（confirm 结果不带路径）。
      const ws = ctx.shared.db
        .prepare('SELECT host_path FROM workspaces WHERE workspace_id = (SELECT workspace_id FROM claims WHERE claim_id = ?)')
        .get(claimId) as { host_path?: string } | undefined;
      assert.ok(ws?.host_path !== undefined && ws.host_path.length > 0, '认领工作区行缺失');
      activeLike.devWsPath = String(ws.host_path);
      ctx.id('devWs', activeLike.devWsPath);
      const submitted = await ctx.check('续跑后提交受理', () => writeWorkAndSubmit(ctx, activeLike));
      await ctx.check('评审通过 → APPROVED', () => reviewApprove(ctx, submitted.artHash).then(() => {
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'APPROVED');
      }));
      await ctx.check('合并收尾 → COMPLETED', async () => {
        await completeFromApproved(ctx);
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'COMPLETED');
      });
    },
  },
];
