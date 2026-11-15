/**
 * 一致性场景——身份（设计 §8.2.6/§14.1.3）：
 * - cfm-i1 评审者身份三拒：候选身份命中声明者/历史认领者/当前认领者时，真实
 *   reviews 服务换人（stop 被拒候选 + reviewer_rejected 事件带规则名），第四个
 *   新鲜候选可用；令牌错绑的评审动作被拒。历史认领者由真实 replaceExecutor
 *   产生（认领达 DISPATCHED 记录 claimer_session 后被 FENCED）；当前认领者身份
 *   从库行动态读取（replaceExecutor 新认领的 claimer_session）。
 */
import { strict as assert } from 'node:assert';
import { declareTask } from '../../../src/services/tasks.ts';
import {
  claimAndAccept,
  claimStatusOf,
  DECLARER_SESSION,
  IdentityProbeShim,
  OPERATOR_RECOVERY_SESSION,
  recoveryFor,
  reviewsFor,
  taskStatusOf,
  writeWorkAndSubmit,
  completeFromApproved,
  type ScenarioCtx,
} from '../fixture.ts';
import type { ScenarioDef } from './types.ts';

const HISTORICAL_CLAIMER_SESSION = 'gov-cfm-hist';

export const identityScenarios: readonly ScenarioDef[] = [
  {
    id: 'cfm-i1',
    category: 'identity',
    name: '评审者身份三拒：声明者/历史认领者/当前认领者逐个换人，新鲜候选可用，令牌门拒绝越权',
    async run(ctx) {
      await ctx.check('declare（DECLARER_SESSION 声明）', () =>
        declareTask({ db: ctx.shared.db, config: ctx.rail.config, orca: ctx.rail.orca }, { spec: ctx.rail.spec, session: DECLARER_SESSION }),
      );

      // 历史认领者的真实来源：认领#1 达 DISPATCHED（claimer_session 入库）后经
      // replaceExecutor 替换为 FENCED——历史认领者身份由服务自身记账产生。
      const first = await ctx.check('认领#1（gov-cfm-hist）→ accept → ACTIVE', async () => {
        const result = await claimAndAccept(ctx.rail, ctx.shared, HISTORICAL_CLAIMER_SESSION);
        ctx.id('historicalClaim', result.claimId);
        ctx.id('historicalDispatch', result.dispatchId);
        return result;
      });
      const replaced = await ctx.check('replaceExecutor：结算→FENCED→retry-of 新认领（§13.14）', async () => {
        const result = await recoveryFor(ctx.rail, ctx.shared).replaceExecutor({ taskId: ctx.rail.taskId, session: OPERATOR_RECOVERY_SESSION });
        assert.equal(claimStatusOf(ctx.shared, first.claimId), 'FENCED', '旧认领应 FENCED（成为历史认领者）');
        assert.equal(result.retryOf, first.dispatchId, '重派必须走 retry-of');
        assert.equal(result.claimStatus, 'ACTIVE');
        ctx.id('claim', result.newClaimId);
        ctx.id('dispatch', result.newDispatchId);
        await ctx.rail.orca.workerStop(result.newDispatchId);
        return result;
      });
      const currentClaimer = await ctx.check('当前认领者身份可从库行读出', () => {
        const row = ctx.shared.db
          .prepare('SELECT claimer_session FROM claims WHERE claim_id = ?')
          .get(replaced.newClaimId) as { claimer_session?: string | null } | undefined;
        assert.ok(row?.claimer_session !== undefined && row.claimer_session !== null && row.claimer_session.length > 0);
        assert.notEqual(row.claimer_session, DECLARER_SESSION);
        assert.notEqual(row.claimer_session, HISTORICAL_CLAIMER_SESSION);
        return String(row.claimer_session);
      });
      const active = {
        claimId: replaced.newClaimId,
        dispatchId: replaced.newDispatchId,
        workspaceId: '',
        devWsPath: '',
        devEnvId: '',
      };
      active.devWsPath = String(
        (
          ctx.shared.db
            .prepare('SELECT host_path FROM workspaces WHERE workspace_id = (SELECT workspace_id FROM claims WHERE claim_id = ?)')
            .get(replaced.newClaimId) as { host_path?: string } | undefined
        )?.host_path ?? '',
      );
      assert.ok(active.devWsPath.length > 0, '替换后认领的工作区行缺失');
      await ctx.check('任务 = ACTIVE', () => {
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'ACTIVE');
      });
      const submitted = await ctx.check('写工作文件 + submit → REVIEW_REQUESTED', () => writeWorkAndSubmit(ctx, active));

      // 身份三拒探针：前三个候选依次命中三类禁任身份，第四个回落正常脚本化评审。
      const probe = new IdentityProbeShim(ctx.rail.orca, [DECLARER_SESSION, HISTORICAL_CLAIMER_SESSION, currentClaimer]);
      ctx.rail.jj.armEditOnNextRevAdd = true;
      const reviews = reviewsFor(ctx.rail, ctx.shared, probe);
      const session = await ctx.check('onMergeReady 建评审（身份三拒在候选循环内发生）', () =>
        reviews.onMergeReady({ taskId: ctx.rail.taskId, session: 'gov-cfm-poll' }),
      );
      ctx.id('review', session.reviewId);
      await ctx.check('三类禁任各拒一次，规则名按序 = declarer/historical_claimer/current_claimer', () => {
        const rejected = ctx.shared.db
          .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'reviewer_rejected' ORDER BY seq ASC")
          .all(ctx.rail.taskId)
          .map((row) => JSON.parse(String((row as { payload_json: string }).payload_json)) as { rule?: unknown });
        assert.deepEqual(
          rejected.map((r) => r.rule),
          ['declarer', 'historical_claimer', 'current_claimer'],
        );
      });
      await ctx.check('被拒候选派工均被 stop（3 次）', () => {
        assert.equal(probe.probedStops.length, 3);
      });
      await ctx.check('当选评审者身份 ∉ {声明者, 历史认领者, 当前认领者}', () => {
        assert.ok(session.reviewerSession !== null && session.reviewerSession.length > 0);
        assert.ok(
          ![DECLARER_SESSION, HISTORICAL_CLAIMER_SESSION, currentClaimer].includes(session.reviewerSession as string),
          `评审者身份命中禁任: ${session.reviewerSession}`,
        );
      });
      const capability = session.reviewerCapabilityId;
      if (capability === null) {
        throw new Error('评审回执缺 reviewerCapabilityId');
      }
      await ctx.expectReject('令牌错绑的 reviewAccept 被拒（E_REVIEW_FORBIDDEN）', 'E_REVIEW_FORBIDDEN', '令牌未绑定该评审', () =>
        reviews.reviewAccept({ taskId: ctx.rail.taskId, reviewId: session.reviewId, tokenReviewId: 'rev_other', session: capability }),
      );
      await ctx.expectReject('令牌错绑的 reviewSubmit 被拒（E_REVIEW_FORBIDDEN）', 'E_REVIEW_FORBIDDEN', '令牌未绑定该评审', () =>
        reviews.reviewSubmit({
          taskId: ctx.rail.taskId,
          reviewId: session.reviewId,
          tokenReviewId: 'rev_other',
          session: capability,
          payload: { verdict: 'approved', findings: [], evidence: [], reportRef: 'gov-cfm://x' },
        }),
      );
      await ctx.check('正常评审链收尾 → APPROVED → COMPLETED', async () => {
        await reviews.reviewAccept({ taskId: ctx.rail.taskId, reviewId: session.reviewId, tokenReviewId: session.reviewId, session: capability });
        const { manualApprove } = await import('../../../src/services/evidence.ts');
        const manual = manualApprove(
          { db: ctx.shared.db },
          { taskId: ctx.rail.taskId, criterionId: 'man-1', session: 'gov-cfm-op', note: '一致性场景人工核验' },
        );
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
        await completeFromApproved(ctx);
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'COMPLETED');
      });
      await ctx.check('两个认领终态：历史 FENCED / 完成 RELEASED', () => {
        assert.equal(claimStatusOf(ctx.shared, first.claimId), 'FENCED');
        assert.equal(claimStatusOf(ctx.shared, replaced.newClaimId), 'RELEASED');
      });
    },
  },
];
