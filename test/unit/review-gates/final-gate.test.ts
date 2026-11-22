/**
 * P2.3 独立总审门单测（high 三段链）：合并前必须有 READY 总审且身份与规格
 * 评审、实现评审相互独立；总审回执绑定签核提交（换提交需重新总审）；合并
 * 确认后记录部署人工决定事件；medium/low 与 v1 不设总审门（交叉矩阵的
 * simple+high 方向在本文件全链用例覆盖）。
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  assertFinalReviewForMerge,
  latestFinalReview,
  recordFinalReview,
  REVIEW_GATE_EVENT_TYPES,
} from '../../../src/services/review-gates.ts';
import { expectGovError } from '../claims/testing.ts';
import { sampleReviewSpec } from '../reviews/testing.ts';
import {
  createGatesHost,
  expectGovThrow,
  driveToApprovedV2,
  engineeringV2Spec,
  makeMergeService,
  setupDispatchedV2,
  taskEventsOf,
  taskStatusOf,
  type GatesHost,
} from './testing.ts';

test('simple+high 三段链全通：规格评审 → 实现评审 → 独立总审 → 合并；部署人工决定事件落账', async () => {
  const h = createGatesHost();
  try {
    const spec = engineeringV2Spec({ taskId: 'gt-final-chain', riskLevel: 'high', complexity: 'simple' });
    const approved = await driveToApprovedV2(h, spec);
    assert.equal(taskStatusOf(h.db, approved.taskId), 'APPROVED');

    // 缺总审：合并被拒，任何外部动作未发生。
    await expectGovError(
      makeMergeService(h).confirmMerge({ taskId: approved.taskId, session: 'cap-op-1' }),
      'E_REQUEST_INVALID',
      'NOT_READY',
    );
    assert.equal(h.mergeableJj.moveBookmarkFFCalls.length, 0, '总审缺失不得移动 bookmark');
    assert.equal(taskStatusOf(h.db, approved.taskId), 'APPROVED');

    // 身份独立：与规格评审/实现评审相同身份均不可自我签核。
    expectGovThrow(() => recordFinalReview(h.db, h.config, {
          taskId: approved.taskId,
          verdict: 'READY',
          reviewer: 'spec-rev-1',
          reportRef: 'r',
        }), 'E_REQUEST_INVALID', '规格评审相同');
    expectGovThrow(() => recordFinalReview(h.db, h.config, {
          taskId: approved.taskId,
          verdict: 'READY',
          reviewer: approved.reviewerSession,
          reportRef: 'r',
        }), 'E_REQUEST_INVALID', '实现评审相同');

    // 独立身份 READY 总审 → 合并放行。
    const final = recordFinalReview(h.db, h.config, {
      taskId: approved.taskId,
      verdict: 'READY',
      reviewer: 'final-rev-1',
      reportRef: 'gov-test://final-report',
    });
    assert.equal(final.reviewedCommitId, approved.commitId, '总审回执绑定当前签核提交');
    const merged = await makeMergeService(h).confirmMerge({ taskId: approved.taskId, session: 'cap-op-1' });
    assert.equal(merged.taskStatus, 'MERGED');
    assert.equal(h.mergeableJj.moveBookmarkFFCalls.length, 1);

    const pending = taskEventsOf(h.db, approved.taskId, REVIEW_GATE_EVENT_TYPES.deploymentPending);
    assert.equal(pending.length, 1, '合并确认后记录部署待决事件');
    assert.equal(pending[0]?.['autoDeploy'], false);
    assert.equal(pending[0]?.['decision'], 'human');

    // 幂等重放（completeTask 重跑路径）不受总审门影响。
    const replay = await makeMergeService(h).confirmMerge({ taskId: approved.taskId, session: 'cap-op-1' });
    assert.equal(replay.idempotentReplay, true);
  } finally {
    h.dispose();
  }
});

test('high：总审 NOT_READY 阻断合并；其后 READY（latest 现行）放行', async () => {
  const h = createGatesHost();
  try {
    const spec = engineeringV2Spec({ taskId: 'gt-final-notready', riskLevel: 'high' });
    const approved = await driveToApprovedV2(h, spec);
    recordFinalReview(h.db, h.config, {
      taskId: approved.taskId,
      verdict: 'NOT_READY',
      reviewer: 'final-rev-1',
      reportRef: 'gov-test://final-notready',
    });
    await expectGovError(
      makeMergeService(h).confirmMerge({ taskId: approved.taskId, session: 'cap-op-1' }),
      'E_REQUEST_INVALID',
      'NOT_READY',
    );
    recordFinalReview(h.db, h.config, {
      taskId: approved.taskId,
      verdict: 'READY',
      reviewer: 'final-rev-2',
      reportRef: 'gov-test://final-ready',
    });
    assert.equal(latestFinalReview(h.db, approved.taskId)?.verdict, 'READY');
    const merged = await makeMergeService(h).confirmMerge({ taskId: approved.taskId, session: 'cap-op-1' });
    assert.equal(merged.taskStatus, 'MERGED');
  } finally {
    h.dispose();
  }
});

test('high：总审回执绑定签核提交——换提交（旧签核失效重审）后旧总审不再放行', async () => {
  const h = createGatesHost();
  try {
    const spec = engineeringV2Spec({ taskId: 'gt-final-stale', riskLevel: 'high' });
    const approved = await driveToApprovedV2(h, spec);
    recordFinalReview(h.db, h.config, {
      taskId: approved.taskId,
      verdict: 'READY',
      reviewer: 'final-rev-1',
      reportRef: 'gov-test://final-ready',
    });
    // 模拟签核提交变化（退回重做→重新签核的账面效果：reviewed_commit_id 换新）
    // ：绑定漂移即拒。直接打门断言语义——confirmMerge 的提交一致性前置检查会
    // 先拦到账面不一致的库手术，真实环路（新提交+新签核一致）下本门生效。
    h.db
      .prepare('UPDATE tasks SET reviewed_commit_id = ? WHERE task_id = ?')
      .run('f'.repeat(40), approved.taskId);
    expectGovThrow(() => assertFinalReviewForMerge(h.db, approved.taskId, h.config), 'E_REQUEST_INVALID', '需重新总审');
  } finally {
    h.dispose();
  }
});

test('recordFinalReview 校验：medium/low 拒（无总审门）、非 APPROVED（时序未到）拒', async () => {
  const h = createGatesHost();
  try {
    const medium = await driveToApprovedV2(h, engineeringV2Spec({ taskId: 'gt-final-med', riskLevel: 'medium' }));
    expectGovThrow(() => recordFinalReview(h.db, h.config, {
          taskId: medium.taskId,
          verdict: 'READY',
          reviewer: 'final-rev-1',
          reportRef: 'r',
        }), 'E_REQUEST_INVALID', '不设总审');
    // high 任务停在 DECLARED（已 claim 未 accept）：三段链时序未到，总审不受理。
    const early = await setupDispatchedV2(h, engineeringV2Spec({ taskId: 'gt-final-early', riskLevel: 'high' }));
    expectGovThrow(() => recordFinalReview(h.db, h.config, {
          taskId: early.taskId,
          verdict: 'READY',
          reviewer: 'final-rev-1',
          reportRef: 'r',
        }), 'E_REQUEST_INVALID', 'APPROVED');
  } finally {
    h.dispose();
  }
});

test('终批 2026-11-22：总审禁任扩至任务声明者与认领行认领者（历史/当前）；无关第三方放行', async () => {
  const h = createGatesHost();
  try {
    const spec = engineeringV2Spec({ taskId: 'gt-final-identity', riskLevel: 'high', complexity: 'simple' });
    const approved = await driveToApprovedV2(h, spec);
    // 历史认领行：真实链路需认领释放/替换，此处以终态 RELEASED 认领行直载记录面
    // （禁任读 claims.claimer_session 记录面，与认领状态无关——同 reviews.ts
    // 评审者身份三拒口径）。
    const now = new Date().toISOString();
    h.db
      .prepare(
        "INSERT INTO claims (claim_id, task_id, claimer_session, status, created_at, updated_at) VALUES ('gcl-hist-identity', ?, 'cap-coord-hist', 'RELEASED', ?, ?)",
      )
      .run(approved.taskId, now, now);

    // 声明者记 READY 被拒。
    expectGovThrow(() => recordFinalReview(h.db, h.config, {
          taskId: approved.taskId,
          verdict: 'READY',
          reviewer: 'cap-decl',
          reportRef: 'r',
        }), 'E_REQUEST_INVALID', '任务声明者相同');
    // 历史认领者被拒。
    expectGovThrow(() => recordFinalReview(h.db, h.config, {
          taskId: approved.taskId,
          verdict: 'READY',
          reviewer: 'cap-coord-hist',
          reportRef: 'r',
        }), 'E_REQUEST_INVALID', '任务认领者相同');
    // 当前认领者（同一认领行记录面）同样被拒。
    expectGovThrow(() => recordFinalReview(h.db, h.config, {
          taskId: approved.taskId,
          verdict: 'READY',
          reviewer: 'cap-coord',
          reportRef: 'r',
        }), 'E_REQUEST_INVALID', '任务认领者相同');

    // 无关第三方放行：回执 independentOf 快照带声明者与认领者面（审计可核）。
    const final = recordFinalReview(h.db, h.config, {
      taskId: approved.taskId,
      verdict: 'READY',
      reviewer: 'final-rev-9',
      reportRef: 'gov-test://final-identity',
    });
    assert.equal(final.verdict, 'READY');
    const payload = h.db
      .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq DESC LIMIT 1')
      .get(approved.taskId, REVIEW_GATE_EVENT_TYPES.finalReview);
    const independentOf = (
      JSON.parse(String(payload?.payload_json)) as { independentOf?: Record<string, unknown> }
    ).independentOf;
    assert.equal(independentOf?.['declarer'], 'cap-decl');
    assert.deepEqual(
      (independentOf?.['claimers'] as string[]).slice().sort(),
      ['cap-coord', 'cap-coord-hist'],
    );
  } finally {
    h.dispose();
  }
});

test('medium 与 complex+low：合并不设总审门（双闸门到实现评审为止；low 一次终审）', async () => {
  const h = createGatesHost();
  try {
    const medium = await driveToApprovedV2(h, engineeringV2Spec({ taskId: 'gt-final-merge-med', riskLevel: 'medium' }));
    const mergedMedium = await makeMergeService(h).confirmMerge({ taskId: medium.taskId, session: 'cap-op-1' });
    assert.equal(mergedMedium.taskStatus, 'MERGED', 'medium 无总审即可合并');
    assert.equal(taskEventsOf(h.db, medium.taskId, REVIEW_GATE_EVENT_TYPES.deploymentPending).length, 1);

    const low = await driveToApprovedV2(
      h,
      engineeringV2Spec({ taskId: 'gt-final-merge-low', riskLevel: 'low', complexity: 'complex' }),
      () => undefined,
    );
    const mergedLow = await makeMergeService(h).confirmMerge({ taskId: low.taskId, session: 'cap-op-1' });
    assert.equal(mergedLow.taskStatus, 'MERGED', 'complex+low 不因复杂度额外加闸门');
  } finally {
    h.dispose();
  }
});

test('v1：合并路径无任何评审门（原路径逐字保持），部署待决事件照记', async () => {
  const h = createGatesHost();
  try {
    const v1 = await driveToApprovedV2(h, sampleReviewSpec({ taskId: 'gt-final-v1' }), () => undefined);
    assert.equal(assertFinalReviewForMerge(h.db, v1.taskId, h.config), undefined);
    const merged = await makeMergeService(h).confirmMerge({ taskId: v1.taskId, session: 'cap-op-1' });
    assert.equal(merged.taskStatus, 'MERGED');
    assert.equal(taskEventsOf(h.db, v1.taskId, REVIEW_GATE_EVENT_TYPES.deploymentPending).length, 1);
  } finally {
    h.dispose();
  }
});
