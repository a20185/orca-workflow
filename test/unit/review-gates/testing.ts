/**
 * test/unit/review-gates 共用测试设施（P2.3）：在 test/unit/reviews 宿主之上
 * 追加 v2 engineering 任务书构造、合并面假端口（moveBookmarkFF/opLogReceipt 与
 * Orca 结算面）与「铺到 APPROVED」的全链助手——规格门（accept）与独立总审门
 * （merge）各在自己的用例里驱动。
 */
import { strict as assert } from 'node:assert';
import type { DatabaseSync } from 'node:sqlite';
import type { JjMergePort, OrcaSettlementPort } from '../../../src/services/ports.ts';
import type { WorkerSettleReceipt, WorkerShowReceipt } from '../../../src/adapters/orca.ts';
import { createMergeService } from '../../../src/services/merges.ts';
import { createClaimService } from '../../../src/services/claims.ts';
import { declareTask } from '../../../src/services/tasks.ts';
import { recordSpecReview } from '../../../src/services/review-gates.ts';
import {
  approveManual,
  createReviewHost,
  makeReviewService,
  submitForReview,
  type ReviewHost,
} from '../reviews/testing.ts';
import { FakeReviewJj, FakeReviewOrca } from '../reviews/testing.ts';

/** 合并面假 jj：FakeReviewJj + moveBookmarkFF/opLogReceipt（快进恒成功）。 */
export class MergeableJj extends FakeReviewJj implements JjMergePort {
  readonly moveBookmarkFFCalls: Array<{
    readonly bookmark: string;
    readonly toCommit: string;
    readonly expectedCurrent: string;
  }> = [];

  async moveBookmarkFF(input: {
    readonly bookmark: string;
    readonly toCommit: string;
    readonly expectedCurrent: string;
  }): Promise<{ ok: true; from: string; to: string; opIds: string[] }> {
    this.moveBookmarkFFCalls.push(input);
    return { ok: true, from: input.expectedCurrent, to: input.toCommit, opIds: ['op-move'] };
  }

  async opLogReceipt(): Promise<{ ok: true; opIds: string[] }> {
    return { ok: true, opIds: ['op-log'] };
  }
}

/** 结算面假 Orca：FakeReviewOrca + 收窄的 workerStop + show/abandon/release。 */
export class SettleOrca extends FakeReviewOrca implements OrcaSettlementPort {
  readonly abandonCalls: string[] = [];
  readonly releaseCalls: string[] = [];

  override async workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    await super.workerStop(dispatch);
    return {
      ok: true,
      raw: {
        dispatchId: dispatch,
        state: 'closed_agent_terminal',
        alreadySettled: false,
        processAction: 'none',
      },
    };
  }

  async workerShow(dispatch: string): Promise<{ ok: true; raw: WorkerShowReceipt }> {
    return {
      ok: true,
      raw: {
        runId: 'run-1',
        taskId: 'ot-1',
        dispatchId: dispatch,
        worker: { state: 'exited' },
      } as unknown as WorkerShowReceipt,
    };
  }

  async workerAbandon(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.abandonCalls.push(dispatch);
    return {
      ok: true,
      raw: { dispatchId: dispatch, state: 'closed_agent_terminal', alreadySettled: false, processAction: 'none' },
    };
  }

  async workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.releaseCalls.push(dispatch);
    return {
      ok: true,
      raw: { dispatchId: dispatch, state: 'closed_agent_terminal', alreadySettled: false, processAction: 'none' },
    };
  }
}

/** v2 engineering 任务书（stageChannels 留空——本宿主配置未登记通道）。 */
export function engineeringV2Spec(overrides: {
  readonly taskId: string;
  readonly riskLevel: 'low' | 'medium' | 'high';
  readonly complexity?: 'simple' | 'medium' | 'complex';
}): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId: overrides.taskId,
    problem: 'P2.3 评审门单测任务',
    inScope: ['src/a'],
    outOfScope: ['src/b'],
    nonGoals: ['不引入新框架'],
    workType: 'engineering',
    complexity: overrides.complexity ?? 'medium',
    stageChannels: {},
    riskLevel: overrides.riskLevel,
    ownedPaths: ['src/a'],
    repoId: 'demo',
    target: { kind: 'top-level', bookmark: 'main' },
    baseCommitId: '1'.repeat(40),
    acceptanceCriteria: [
      {
        type: 'command',
        criterionId: 'cmd-1',
        config: { command: ['pnpm', 'test'], cwd: 'review-workspace', expectedExit: 0 },
      },
      { type: 'manual', criterionId: 'man-1', config: { description: '人工核验收尾' } },
    ],
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxReviewRounds: 3, maxWallSeconds: 3_600, maxEvidenceBytes: 1_048_576 },
  };
}

export interface GatesHost extends ReviewHost {
  readonly mergeableJj: MergeableJj;
  readonly settleOrca: SettleOrca;
}

/**
 * 宿主：reviews 宿主骨架（库/配置/环境/信任共享），jj/orca 换成合并/结算面
 * 假端口（全新实例——claim/submit/review/merge 全链都落在可断言的实例上）。
 */
export function createGatesHost(): GatesHost {
  const base = createReviewHost();
  const mergeableJj = new MergeableJj();
  const settleOrca = new SettleOrca();
  return { ...base, jj: mergeableJj, orca: settleOrca, mergeableJj, settleOrca };
}

export function makeClaimService(h: GatesHost) {
  return createClaimService({
    db: h.db,
    config: h.config,
    orca: h.orca,
    jj: h.jj,
    env: h.env,
    trustProvision: h.trust.provision,
    stepTimeoutMs: h.stepTimeoutMs,
  });
}

export function makeMergeService(h: GatesHost) {
  return createMergeService({
    db: h.db,
    config: h.config,
    jj: h.mergeableJj,
    env: h.env,
    orca: h.settleOrca,
    stepTimeoutMs: h.stepTimeoutMs,
  });
}

export interface ApprovedV2 {
  readonly taskId: string;
  readonly claimId: string;
  readonly commitId: string;
  readonly submissionId: string;
  readonly reviewerSession: string;
}

/** 铺到 DISPATCHED（v2 engineering）：declare → claim（任务仍 DECLARED，规格门在此后、accept 前处置）。 */
export async function setupDispatchedV2(
  h: GatesHost,
  spec: Record<string, unknown>,
): Promise<{ readonly taskId: string; readonly claimId: string }> {
  const taskId = String(spec['taskId']);
  await declareTask({ db: h.db, config: h.config, orca: h.orca }, { spec, session: 'cap-decl' });
  const claim = await makeClaimService(h).claim('cap-coord', { taskId });
  return { taskId, claimId: claim.claimId };
}

/**
 * 铺到 APPROVED（v2 engineering）：claim →（prepare：规格门须在此满足——默认
 * 记一条 READY 规格评审）→ accept → submit → onMergeReady → review-accept →
 * manual-approve → review-submit approved。评审者身份取自 FakeReviewOrca 的
 * sess-N 序列，回读供独立性断言。
 */
export async function driveToApprovedV2(
  h: GatesHost,
  spec: Record<string, unknown>,
  prepare?: (taskId: string) => void,
): Promise<ApprovedV2> {
  const dispatched = await setupDispatchedV2(h, spec);
  if (prepare !== undefined) {
    prepare(dispatched.taskId);
  } else {
    recordSpecReview(h.db, h.config, {
      taskId: dispatched.taskId,
      verdict: 'READY',
      reviewer: 'spec-rev-1',
      reportRef: 'gov-test://spec-report',
    });
  }
  await makeClaimService(h).accept({
    taskId: dispatched.taskId,
    claimId: dispatched.claimId,
    tokenClaimId: dispatched.claimId,
    session: 'cap-exec-1',
  });
  // 证据按任务书验收标准通用构造：command→exitCode 0、manual→人工回执、
  // artifact→固定哈希（与 reviews 宿主的 manifest 口径一致）。
  const criteria = (spec['acceptanceCriteria'] as Array<Record<string, unknown>>) ?? [];
  const manifest = criteria.map((criterion) => {
    if (criterion['type'] === 'command') {
      return { criterionId: String(criterion['criterionId']), exitCode: 0 };
    }
    if (criterion['type'] === 'artifact') {
      return { criterionId: String(criterion['criterionId']), artifactHash: 'hash-art-1' };
    }
    return { criterionId: String(criterion['criterionId']), exitCode: 0 };
  });
  const submission = await submitForReview(h, { taskId: dispatched.taskId, claimId: dispatched.claimId }, manifest);
  const session = await makeReviewService(h).onMergeReady({ taskId: dispatched.taskId, session: 'gov-poll' });
  assert.ok(session.reviewerSession.length > 0, '评审者身份缺失');
  await makeReviewService(h).reviewAccept({
    taskId: dispatched.taskId,
    reviewId: session.reviewId,
    tokenReviewId: session.reviewId,
    session: session.reviewerCapabilityId ?? 'reviewer',
  });
  const evidence = criteria.map((criterion) => {
    if (criterion['type'] === 'command') {
      return { criterionId: String(criterion['criterionId']), exitCode: 0 };
    }
    if (criterion['type'] === 'artifact') {
      return { criterionId: String(criterion['criterionId']), artifactHash: 'hash-art-1' };
    }
    return { criterionId: String(criterion['criterionId']), manualDecisionId: approveManual(h, dispatched.taskId, String(criterion['criterionId'])) };
  });
  const verdict = await makeReviewService(h).reviewSubmit({
    taskId: dispatched.taskId,
    reviewId: session.reviewId,
    tokenReviewId: session.reviewId,
    session: session.reviewerCapabilityId ?? 'reviewer',
    payload: {
      verdict: 'approved',
      findings: [],
      evidence,
      reportRef: 'gov-test://review-report',
    },
  });
  assert.equal(verdict.taskStatus, 'APPROVED');
  return {
    taskId: dispatched.taskId,
    claimId: dispatched.claimId,
    commitId: submission.commitId,
    submissionId: submission.submissionId,
    reviewerSession: session.reviewerSession,
  };
}

/** 同步 GovError 断言（recordSpecReview/recordFinalReview 等同步入口）。 */
export function expectGovThrow(fn: () => unknown, code: string, messageNeedle?: string): void {
  let threw: unknown;
  try {
    fn();
  } catch (err) {
    threw = err;
  }
  if (!(threw instanceof Error) || !('code' in threw)) {
    throw new Error(`预期 GovError(${code})，实际: ${String(threw)}`);
  }
  const govErr = threw as { code: string; message: string };
  if (govErr.code !== code) {
    throw new Error(`预期错误码 ${code}，实际 ${govErr.code}: ${govErr.message}`);
  }
  if (messageNeedle !== undefined && !govErr.message.includes(messageNeedle)) {
    throw new Error(`错误 message 不含 "${messageNeedle}": ${govErr.message}`);
  }
}

export function taskStatusOf(db: DatabaseSync, taskId: string): string {
  return String(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status);
}

export function taskEventsOf(db: DatabaseSync, taskId: string, type: string): Array<Record<string, unknown>> {
  return db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC')
    .all(taskId, type)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
}
