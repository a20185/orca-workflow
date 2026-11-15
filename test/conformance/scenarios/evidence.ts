/**
 * 一致性场景——证据（设计 §8.3.4/§8.3.5、§14.1.4/§14.1.5）：
 * - cfm-e1 签核证据门：缺标准证据 / artifact 哈希不符 / OPEN 中高问题 / low 未
 *   停泊 / PARKED 缺理由逐项拒绝且评审停留 IN_REVIEW；补齐后同会话签核通过，
 *   证据行落库 produced_by=reviewer。
 */
import { strict as assert } from 'node:assert';
import { manualApprove } from '../../../src/services/evidence.ts';
import type { ReviewSubmitPayload } from '../../../src/services/reviews.ts';
import {
  driveToActive,
  OPERATOR_SESSION,
  reviewsFor,
  taskStatusOf,
  writeWorkAndSubmit,
  completeFromApproved,
  type ScenarioCtx,
} from '../fixture.ts';
import type { ScenarioDef } from './types.ts';

export const evidenceScenarios: readonly ScenarioDef[] = [
  {
    id: 'cfm-e1',
    category: 'evidence',
    name: '签核证据门矩阵：五类缺陷逐项拒绝、评审不失效，补齐后同会话通过并落证据行',
    async run(ctx) {
      const active = await ctx.check('铺到 ACTIVE', () => driveToActive(ctx.rail, ctx.shared));
      ctx.id('claim', active.claimId);
      ctx.id('dispatch', active.dispatchId);
      const submitted = await ctx.check('写工作文件 + submit', () => writeWorkAndSubmit(ctx, active));

      ctx.rail.jj.armEditOnNextRevAdd = true;
      const reviews = reviewsFor(ctx.rail, ctx.shared);
      const session = await ctx.check('onMergeReady 建评审', () => reviews.onMergeReady({ taskId: ctx.rail.taskId, session: 'gov-cfm-poll' }));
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

      const submit = (evidence: ReviewSubmitPayload['evidence'], findings: ReviewSubmitPayload['findings']) =>
        reviews.reviewSubmit({
          taskId: ctx.rail.taskId,
          reviewId: session.reviewId,
          tokenReviewId: session.reviewId,
          session: capability,
          payload: {
            verdict: 'approved',
            findings,
            evidence,
            reportRef: `gov-cfm://${ctx.rail.taskId}/review-report`,
          },
        });

      const baseEvidence: ReviewSubmitPayload['evidence'] = [
        { criterionId: 'cmd-1', exitCode: 0 },
        { criterionId: 'art-1', artifactHash: submitted.artHash },
      ];
      await ctx.expectReject('缺 manual 标准证据 → 拒绝（E_REQUEST_INVALID）', 'E_REQUEST_INVALID', 'man-1 缺少评审证据', () =>
        submit(baseEvidence, []),
      );
      await ctx.expectReject('artifact 哈希与提交侧不符 → 拒绝', 'E_REQUEST_INVALID', '哈希不一致', () =>
        submit(
          [...baseEvidence, { criterionId: 'man-1', manualDecisionId: 'pending' }].map((e) =>
            e.criterionId === 'art-1' ? { criterionId: 'art-1', artifactHash: 'deadbeef' } : e,
          ),
          [],
        ),
      );
      await ctx.expectReject('OPEN high 问题 → 拒绝签核', 'E_REQUEST_INVALID', 'OPEN high 问题阻止签核', () =>
        submit(baseEvidence, [{ severity: 'high', note: '严重问题', disposition: 'OPEN' }]),
      );
      await ctx.expectReject('OPEN low 问题未停泊 → 拒绝签核', 'E_REQUEST_INVALID', 'low 问题未停泊', () =>
        submit(baseEvidence, [{ severity: 'low', note: '轻微问题', disposition: 'OPEN' }]),
      );
      await ctx.expectReject('PARKED 缺停泊理由 → 拒绝', 'E_REQUEST_INVALID', 'PARKED 问题缺停泊理由', () =>
        submit(baseEvidence, [{ severity: 'low', note: '轻微问题', disposition: 'PARKED' }]),
      );
      await ctx.check('五次拒绝后任务仍 IN_REVIEW、评审仍无结论', () => {
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'IN_REVIEW');
        const row = ctx.shared.db
          .prepare('SELECT verdict FROM reviews WHERE review_id = ?')
          .get(session.reviewId) as { verdict?: string } | undefined;
        assert.equal(row?.verdict, 'aborted');
      });
      const manual = await ctx.check('人工验收回执（补齐 man-1）', () =>
        manualApprove(
          { db: ctx.shared.db },
          { taskId: ctx.rail.taskId, criterionId: 'man-1', session: OPERATOR_SESSION, note: '一致性场景人工核验' },
        ),
      );
      await ctx.check('证据补齐 + 停泊理由齐全 → APPROVED（含 PARKED low）', async () => {
        const verdict = await reviews.reviewSubmit({
          taskId: ctx.rail.taskId,
          reviewId: session.reviewId,
          tokenReviewId: session.reviewId,
          session: capability,
          payload: {
            verdict: 'approved',
            findings: [{ severity: 'low', note: '轻微问题', disposition: 'PARKED', parkedReason: '证据链已补齐，留观' }],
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
      await ctx.check('评审证据行 3 条全部 produced_by=reviewer', () => {
        const rows = ctx.shared.db
          .prepare('SELECT produced_by FROM evidence WHERE review_id = ?')
          .all(session.reviewId) as Array<{ produced_by?: string }>;
        assert.equal(rows.length, 3);
        assert.ok(rows.every((r) => r.produced_by === 'reviewer'));
      });
      await ctx.check('findings 行带停泊理由落库', () => {
        const row = ctx.shared.db
          .prepare('SELECT status, parked_reason FROM findings WHERE review_id = ?')
          .get(session.reviewId) as { status?: string; parked_reason?: string | null } | undefined;
        assert.equal(row?.status, 'PARKED');
        assert.ok((row?.parked_reason ?? '').length > 0);
      });
      await ctx.check('收尾 → COMPLETED', async () => {
        await completeFromApproved(ctx);
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'COMPLETED');
      });
    },
  },
];
