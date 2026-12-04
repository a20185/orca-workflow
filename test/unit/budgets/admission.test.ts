/**
 * T6.2 跨任务并发准入单测（§11.2 两任务一评审）：
 * - 计数口径（存活认领 / 评审态任务）与准入断言边界；
 * - claim / createReviewSession 在注入 concurrency 后于派发前阻断（不动资源、
 *   不改治理状态）；服务直连（未注入）不设门；
 * - 模拟供应商 429：worker 启动被供应商拒绝后任务保持 DECLARED、认领行不
 *   残留、无自动重试（单次尝试），治理状态不被改写。
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { GovError } from '../../../src/domain/errors.ts';
import {
  OrcaAdapterError,
  type WorkerSettleReceipt,
  type WorkerShowReceipt,
  type WorkerStartReceipt,
} from '../../../src/adapters/orca.ts';
import type { OrcaPort, OrcaSettlementPort } from '../../../src/services/ports.ts';
import { insertClaim, insertTask, openMigratedMemoryDb } from '../state/testing.ts';
import { createFakeHost, declareSampleTask, sampleSpec } from '../claims/testing.ts';
import { createClaimService } from '../../../src/services/claims.ts';
import { createReviewService } from '../../../src/services/reviews.ts';
import { archiveTask, consumeCleanupIntents, runCleanup } from '../../../src/services/cleanup.ts';
import { createHandlerRegistry, registerCoreHandlers, type ActionContext } from '../../../src/api.ts';
import {
  assertReviewAdmission,
  assertTaskClaimAdmission,
  countActiveReviews,
  countActiveTasks,
  MAX_ACTIVE_REVIEWS,
  MAX_ACTIVE_TASKS,
  PRODUCTION_CONCURRENCY_LIMITS,
} from '../../../src/services/budgets.ts';
import {
  createReviewHost,
  FakeReviewOrca,
  makeReviewService,
  makeSubmissionService,
  setupActiveTask,
  submitForReview,
  sampleReviewSpec,
  approveManual,
  fullReviewEvidence,
} from '../reviews/testing.ts';

// ---------------------------------------------------------------------------
// 计数口径与准入断言
// ---------------------------------------------------------------------------

test('countActiveTasks：存活认领计 1，RELEASED/FENCED 不计；每任务一行', () => {
  const db = openMigratedMemoryDb();
  insertTask(db, 'gt-a', 'ACTIVE');
  insertTask(db, 'gt-b', 'ACTIVE');
  insertTask(db, 'gt-c', 'DECLARED');
  insertClaim(db, 'gc-a1', 'gt-a', 'ACTIVE');
  insertClaim(db, 'gc-b1', 'gt-b', 'DISPATCHED');
  assert.equal(countActiveTasks(db), 2);
  db.prepare("UPDATE claims SET status = 'RELEASED' WHERE claim_id = ?").run('gc-a1');
  assert.equal(countActiveTasks(db), 1);
  db.prepare("UPDATE claims SET status = 'FENCED' WHERE claim_id = ?").run('gc-b1');
  assert.equal(countActiveTasks(db), 0, 'RELEASED/FENCED 释放任务槽位');
  db.close();
});

test('assertTaskClaimAdmission：达到两任务上限抛 E_BUDGET_EXCEEDED（等待信号），否则放行', () => {
  const db = openMigratedMemoryDb();
  for (const id of ['gt-a', 'gt-b', 'gt-c']) {
    insertTask(db, id, 'ACTIVE');
  }
  insertClaim(db, 'gc-a1', 'gt-a', 'ACTIVE');
  assert.doesNotThrow(() => assertTaskClaimAdmission(db, 'gt-c', PRODUCTION_CONCURRENCY_LIMITS));
  insertClaim(db, 'gc-b1', 'gt-b', 'PREPARING');
  assert.throws(
    () => assertTaskClaimAdmission(db, 'gt-c', PRODUCTION_CONCURRENCY_LIMITS),
    (err: unknown) => {
      assert.ok(err instanceof GovError);
      assert.equal(err.code, 'E_BUDGET_EXCEEDED');
      assert.ok(err.message.includes('保持等待'), '错误必须是等待信号');
      assert.ok(err.message.includes('不自动更换模型'), '钉死不自动换模型裁定');
      return true;
    },
  );
  assert.equal(MAX_ACTIVE_TASKS, 2);
  db.close();
});

test('countActiveReviews：只计 IN_REVIEW（评审 session 在跑），排队 REVIEW_REQUESTED 不计', () => {
  const db = openMigratedMemoryDb();
  insertTask(db, 'gt-r1', 'REVIEW_REQUESTED');
  insertTask(db, 'gt-r2', 'IN_REVIEW');
  insertTask(db, 'gt-dev', 'ACTIVE');
  insertTask(db, 'gt-done', 'COMPLETED');
  // codex-loop iter1：REVIEW_REQUESTED 是排队态（无评审 session），计入会让
  // 两任务先后 submit 后互把对方计满，maxActiveReviews=1 下永久互锁。
  assert.equal(countActiveReviews(db), 1);
  assert.equal(countActiveReviews(db, 'gt-r2'), 0, '排除自身后无在审');
  assert.equal(countActiveReviews(db, 'gt-dev'), 1);
  assert.equal(MAX_ACTIVE_REVIEWS, 1);
  assert.throws(
    () => assertReviewAdmission(db, 'gt-r1', PRODUCTION_CONCURRENCY_LIMITS),
    (err: unknown) => err instanceof GovError && err.code === 'E_BUDGET_EXCEEDED',
  );
  db.close();
});

// ---------------------------------------------------------------------------
// claim 服务接线：注入 concurrency 后派发前阻断
// ---------------------------------------------------------------------------

test('claim 注入 concurrency：两任务占用时第三任务 claim 在建任何资源前阻断', async () => {
  const host = createFakeHost();
  try {
    await declareSampleTask(host, sampleSpec({ taskId: 'gt-admit-claim' }));
    insertTask(host.db, 'gt-other-1', 'ACTIVE');
    insertTask(host.db, 'gt-other-2', 'ACTIVE');
    insertClaim(host.db, 'gc-o1', 'gt-other-1', 'ACTIVE');
    insertClaim(host.db, 'gc-o2', 'gt-other-2', 'ACTIVE');

    const claims = createClaimService({
      db: host.db,
      config: host.config,
      orca: host.orca,
      jj: host.jj,
      env: host.env,
      trustProvision: host.trust.provision,
      stepTimeoutMs: 50,
      concurrency: PRODUCTION_CONCURRENCY_LIMITS,
    });
    await assert.rejects(claims.claim('cap-coord', { taskId: 'gt-admit-claim' }), (err: unknown) => {
      assert.ok(err instanceof GovError);
      assert.equal(err.code, 'E_BUDGET_EXCEEDED');
      return true;
    });
    assert.equal(host.orca.workerStartCalls.length, 0, '未派发任何 worker');
    assert.equal(host.jj.workspaceAddCalls.length, 0, '未建工作区');
    assert.equal(host.env.createCalls.length, 0, '未建环境');
    assert.equal(
      Number(host.db.prepare("SELECT COUNT(*) AS c FROM claims WHERE task_id = 'gt-admit-claim'").get()?.c),
      0,
      '不留认领行',
    );
    assert.equal(
      String(host.db.prepare("SELECT status FROM tasks WHERE task_id = 'gt-admit-claim'").get()?.status),
      'DECLARED',
      '治理状态不变',
    );
  } finally {
    host.dispose();
  }
});

test('claim 注入 concurrency：并发已满时不调用 Orca，安装名单查询的调用次数是 0', async () => {
  // 生产装配那条用例的任务没有声明事件，读任务书那一步就会抛错，证明不了不调用 Orca。
  // 这里的任务有声明事件，被拒只能是因为并发已满。
  const host = createFakeHost();
  try {
    await declareSampleTask(host, sampleSpec({ taskId: 'gt-admit-no-orca' }));
    const callsAfterDeclare = host.orca.agentCatalog.calls;
    insertTask(host.db, 'gt-other-1', 'ACTIVE');
    insertTask(host.db, 'gt-other-2', 'ACTIVE');
    insertClaim(host.db, 'gc-o1', 'gt-other-1', 'ACTIVE');
    insertClaim(host.db, 'gc-o2', 'gt-other-2', 'ACTIVE');
    // 给名单查询装上门闩：它一旦被调用，请求就停在上面。
    const gate = installedQueryGate();
    host.orca.agentCatalog.gate = gate.promise;
    const claims = createClaimService({
      db: host.db,
      config: host.config,
      orca: host.orca,
      jj: host.jj,
      env: host.env,
      trustProvision: host.trust.provision,
      stepTimeoutMs: 50,
      concurrency: PRODUCTION_CONCURRENCY_LIMITS,
    });

    await assert.rejects(claims.claim('cap-coord', { taskId: 'gt-admit-no-orca' }), (err: unknown) => {
      assert.ok(err instanceof GovError);
      assert.equal(err.code, 'E_BUDGET_EXCEEDED');
      return true;
    });
    assert.equal(host.orca.agentCatalog.calls, callsAfterDeclare, '并发已满时没有查询安装名单');

    // 对照：腾出一个名额后同一个任务能认领，这时才查询名单。说明上面的 0 不是因为查不到。
    host.db.prepare("UPDATE claims SET status = 'RELEASED' WHERE claim_id = 'gc-o2'").run();
    gate.release();
    const claimed = await claims.claim('cap-coord', { taskId: 'gt-admit-no-orca' });
    assert.equal(claimed.status, 'DISPATCHED');
    assert.equal(host.orca.agentCatalog.calls, callsAfterDeclare + 1, '并发有空位时认领查询一次安装名单');
  } finally {
    host.dispose();
  }
});

test('claim 未注入 concurrency（服务直连）：同局面放行（门随生产装配注入）', async () => {
  const host = createFakeHost();
  try {
    await declareSampleTask(host, sampleSpec({ taskId: 'gt-direct-claim' }));
    insertTask(host.db, 'gt-other-1', 'ACTIVE');
    insertClaim(host.db, 'gc-o1', 'gt-other-1', 'ACTIVE');
    const claims = createClaimService({
      db: host.db,
      config: host.config,
      orca: host.orca,
      jj: host.jj,
      env: host.env,
      trustProvision: host.trust.provision,
      stepTimeoutMs: 50,
    });
    const claimed = await claims.claim('cap-coord', { taskId: 'gt-direct-claim' });
    assert.equal(claimed.status, 'DISPATCHED');
  } finally {
    host.dispose();
  }
});

/** 造一个可以由测试放行的门闩，让多个请求同时停在安装名单查询上。 */
function installedQueryGate(): { readonly promise: Promise<void>; readonly release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  return { promise, release };
}

test('claim 并发上限：多个认领同时停在安装名单查询上，成功的个数不超过上限', async () => {
  // 活动任务数按认领行统计，PREPARING 也算。名单查询要等 Orca，所以写入认领行之前
  // 紧挨着的那次并发准入检查必须排在它之后，检查到写入之间才没有等待；否则同时
  // 到达的认领会各自通过检查、再各自写入。
  for (const [limit, concurrent] of [
    [1, 2],
    [2, 3],
  ] as const) {
    const host = createFakeHost();
    try {
      const tasks: string[] = [];
      for (let i = 0; i < concurrent; i++) {
        tasks.push((await declareSampleTask(host, sampleSpec({ taskId: `gt-race-claim-${limit}-${i}` }))).taskId);
      }
      const gate = installedQueryGate();
      host.orca.agentCatalog.gate = gate.promise;
      const claims = createClaimService({
        db: host.db,
        config: host.config,
        orca: host.orca,
        jj: host.jj,
        env: host.env,
        trustProvision: host.trust.provision,
        stepTimeoutMs: 50,
        concurrency: { maxActiveTasks: limit, maxActiveReviews: MAX_ACTIVE_REVIEWS },
      });

      const pending = tasks.map((taskId) => claims.claim('cap-coord', { taskId }));
      assert.equal(host.orca.agentCatalog.calls, concurrent, '每个认领都停在安装名单查询上');
      gate.release();

      const settled = await Promise.allSettled(pending);
      const fulfilled = settled.filter((outcome) => outcome.status === 'fulfilled');
      const rejected = settled.filter((outcome) => outcome.status === 'rejected');
      assert.equal(fulfilled.length, limit, `上限 ${limit}：恰好 ${limit} 个认领成功`);
      assert.equal(rejected.length, concurrent - limit, `上限 ${limit}：其余被拒`);
      for (const outcome of rejected) {
        assert.ok(outcome.status === 'rejected');
        assert.ok(outcome.reason instanceof GovError, `应被 GovError 拒绝: ${String(outcome.reason)}`);
        assert.equal(outcome.reason.code, 'E_BUDGET_EXCEEDED');
      }
      assert.equal(countActiveTasks(host.db), limit, '存活认领不超过上限');
      assert.equal(host.orca.workerStartCalls.length, limit, '只启动了上限内的 worker');
      assert.equal(
        Number(host.db.prepare("SELECT COUNT(*) AS c FROM claims WHERE status NOT IN ('RELEASED','FENCED')").get()?.c),
        limit,
      );
    } finally {
      host.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 评审服务接线：注入 concurrency 后暂停开发环境之前阻断
// ---------------------------------------------------------------------------

test('评审注入 concurrency：他任务在审时 onMergeReady 在暂停开发环境前阻断', async () => {
  const h = createReviewHost();
  try {
    const task = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-admit-review' }));
    await submitForReview(h, task);
    insertTask(h.db, 'gt-reviewing-elsewhere', 'IN_REVIEW');

    const reviews = createReviewService({
      db: h.db,
      config: h.config,
      orca: h.orca,
      jj: h.jj,
      env: h.env,
      stepTimeoutMs: h.stepTimeoutMs,
      concurrency: PRODUCTION_CONCURRENCY_LIMITS,
    });
    await assert.rejects(reviews.onMergeReady({ taskId: task.taskId, session: 'gov-poll' }), (err: unknown) => {
      assert.ok(err instanceof GovError);
      assert.equal(err.code, 'E_BUDGET_EXCEEDED');
      return true;
    });
    assert.equal(h.env.suspendCalls.length, 0, '未暂停开发环境（无任何资源动作）');
    assert.equal(h.orca.workerStartCalls.filter((c) => c.agent === 'claude').length, 0, '未派发评审者');
    assert.equal(
      String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId)?.status),
      'REVIEW_REQUESTED',
      '任务保持等待，治理状态不变',
    );
  } finally {
    h.dispose();
  }
});

test('双任务均 REVIEW_REQUESTED：createReviewSession 不互锁（排队态不占评审并发位）', async () => {
  const h = createReviewHost();
  try {
    const taskA = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-deadlock-a' }));
    const taskB = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-deadlock-b' }));
    await submitForReview(h, taskA);
    await submitForReview(h, taskB);
    assert.equal(
      String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskA.taskId)?.status),
      'REVIEW_REQUESTED',
    );

    const reviews = createReviewService({
      db: h.db,
      config: h.config,
      orca: h.orca,
      jj: h.jj,
      env: h.env,
      stepTimeoutMs: h.stepTimeoutMs,
      concurrency: PRODUCTION_CONCURRENCY_LIMITS,
    });
    // 旧口径下 A、B 互把对方的 REVIEW_REQUESTED 计满（各排除自身后仍见对方），
    // 双双 E_BUDGET_EXCEEDED 且无自出口；codex-loop iter1 后排队态不计数，
    // 两侧建评审都成功。
    const sessionA = await reviews.onMergeReady({ taskId: taskA.taskId, session: 'gov-poll' });
    assert.ok(sessionA.reviewId.startsWith('grv_'));
    const sessionB = await reviews.onMergeReady({ taskId: taskB.taskId, session: 'gov-poll' });
    assert.ok(sessionB.reviewId.startsWith('grv_'));

    // 真 IN_REVIEW（评审 session 在跑）仍占并发位：A 接受进 IN_REVIEW 后，
    // 第三个排队任务的建评审被拒（等待信号）。
    await reviews.reviewAccept({
      taskId: taskA.taskId,
      reviewId: sessionA.reviewId,
      tokenReviewId: sessionA.reviewId,
      session: sessionA.reviewerCapabilityId ?? 'reviewer',
    });
    const taskC = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-deadlock-c' }));
    await submitForReview(h, taskC);
    await assert.rejects(reviews.onMergeReady({ taskId: taskC.taskId, session: 'gov-poll' }), (err: unknown) => {
      assert.ok(err instanceof GovError);
      assert.equal(err.code, 'E_BUDGET_EXCEEDED');
      return true;
    });
  } finally {
    h.dispose();
  }
});

test('评审 accept 并发门：两任务各建评审 session 后第二个 accept 被拒，在审出结论后放行（codex-loop iter2）', async () => {
  const h = createReviewHost();
  try {
    const taskA = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-accept-cap-a' }));
    const taskB = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-accept-cap-b' }));
    await submitForReview(h, taskA);
    await submitForReview(h, taskB);

    const reviews = createReviewService({
      db: h.db,
      config: h.config,
      orca: h.orca,
      jj: h.jj,
      env: h.env,
      stepTimeoutMs: h.stepTimeoutMs,
      concurrency: PRODUCTION_CONCURRENCY_LIMITS,
    });
    // iter1 创建门只计 IN_REVIEW：双方建 session 时对方均未 accept，两 session
    // 都放行（这正是缺口入口——session 已各自派发评审者）。
    const sessionA = await reviews.onMergeReady({ taskId: taskA.taskId, session: 'gov-poll' });
    const sessionB = await reviews.onMergeReady({ taskId: taskB.taskId, session: 'gov-poll' });

    // A accept 进 IN_REVIEW 后，B 的 accept 必须被并发门拒（iter1 只堵创建门时
    // B 亦可 accept，双 IN_REVIEW 突破 maxActiveReviews=1）。
    await reviews.reviewAccept({
      taskId: taskA.taskId,
      reviewId: sessionA.reviewId,
      tokenReviewId: sessionA.reviewId,
      session: sessionA.reviewerCapabilityId ?? 'reviewer',
    });
    await assert.rejects(
      reviews.reviewAccept({
        taskId: taskB.taskId,
        reviewId: sessionB.reviewId,
        tokenReviewId: sessionB.reviewId,
        session: sessionB.reviewerCapabilityId ?? 'reviewer',
      }),
      (err: unknown) => {
        assert.ok(err instanceof GovError);
        assert.equal(err.code, 'E_BUDGET_EXCEEDED');
        assert.ok(err.message.includes('保持等待'), '拒绝是等待信号');
        return true;
      },
    );
    assert.equal(
      String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskB.taskId)?.status),
      'REVIEW_REQUESTED',
      'B 保持排队（评审 session 仍在，不改治理状态）',
    );

    // 自出口：A 出结论离开 IN_REVIEW 后，B 的重试 accept 放行——门只等待不死锁。
    const md = approveManual(h, taskA.taskId, 'man-1');
    await reviews.reviewSubmit({
      taskId: taskA.taskId,
      reviewId: sessionA.reviewId,
      tokenReviewId: sessionA.reviewId,
      session: 'rev-session',
      payload: { verdict: 'approved', findings: [], evidence: fullReviewEvidence(md), reportRef: 'report://cap' },
    });
    const acceptedB = await reviews.reviewAccept({
      taskId: taskB.taskId,
      reviewId: sessionB.reviewId,
      tokenReviewId: sessionB.reviewId,
      session: sessionB.reviewerCapabilityId ?? 'reviewer',
    });
    assert.equal(acceptedB.taskStatus, 'IN_REVIEW');
  } finally {
    h.dispose();
  }
});

test('评审并发上限：两个任务同时停在安装名单查询上，会话都能建，但只有一个能 accept 进 IN_REVIEW', async () => {
  // 建评审这道创建门数的是 IN_REVIEW 任务，建会话不改任务状态；硬上限由 reviewAccept
  // 的同一道门守住。名单查询排在创建门之后，不会让上限失效。
  const h = createReviewHost();
  try {
    const taskA = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-race-rev-a' }));
    const taskB = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-race-rev-b' }));
    await submitForReview(h, taskA);
    await submitForReview(h, taskB);

    const gate = installedQueryGate();
    const callsBefore = h.orca.agentCatalog.calls;
    h.orca.agentCatalog.gate = gate.promise;
    const reviews = createReviewService({
      db: h.db,
      config: h.config,
      orca: h.orca,
      jj: h.jj,
      env: h.env,
      stepTimeoutMs: h.stepTimeoutMs,
      concurrency: { maxActiveTasks: MAX_ACTIVE_TASKS, maxActiveReviews: MAX_ACTIVE_REVIEWS },
    });

    const pendingA = reviews.onMergeReady({ taskId: taskA.taskId, session: 'gov-poll' });
    const pendingB = reviews.onMergeReady({ taskId: taskB.taskId, session: 'gov-poll' });
    assert.equal(h.orca.agentCatalog.calls, callsBefore + 2, '两个建评审请求都停在安装名单查询上');
    gate.release();

    const [sessionA, sessionB] = await Promise.all([pendingA, pendingB]);
    assert.ok(sessionA.reviewId.startsWith('grv_'));
    assert.ok(sessionB.reviewId.startsWith('grv_'));
    assert.equal(countActiveReviews(h.db), 0, '建会话不改任务状态，不占评审并发位');

    await reviews.reviewAccept({
      taskId: taskA.taskId,
      reviewId: sessionA.reviewId,
      tokenReviewId: sessionA.reviewId,
      session: sessionA.reviewerCapabilityId ?? 'reviewer',
    });
    await assert.rejects(
      reviews.reviewAccept({
        taskId: taskB.taskId,
        reviewId: sessionB.reviewId,
        tokenReviewId: sessionB.reviewId,
        session: sessionB.reviewerCapabilityId ?? 'reviewer',
      }),
      (err: unknown) => {
        assert.ok(err instanceof GovError);
        assert.equal(err.code, 'E_BUDGET_EXCEEDED');
        return true;
      },
    );
    assert.equal(countActiveReviews(h.db), 1, 'IN_REVIEW 的任务不超过上限');
    assert.equal(
      String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskB.taskId)?.status),
      'REVIEW_REQUESTED',
      '第二个任务保持等待',
    );
  } finally {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// codex-loop iter3：取消不提前释放评审位（countActiveReviews 口径）与
// review-accept 生产装配接线（api.ts 注册的 handler 带并发门）
// ---------------------------------------------------------------------------

/** 结算面可用的假 Orca：dispatch 清理项需要 workerStop/workerRelease 回执。 */
class SettleReviewOrca extends FakeReviewOrca implements OrcaSettlementPort {
  readonly workerReleaseCalls: string[] = [];
  private readonly settleReceipt = (dispatch: string): WorkerSettleReceipt => ({
    dispatchId: dispatch,
    state: 'settled',
    alreadySettled: true,
    processAction: 'none',
  });

  override async workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    return { ok: true, raw: this.settleReceipt(dispatch) };
  }

  async workerShow(dispatch: string): Promise<{ ok: true; raw: WorkerShowReceipt }> {
    throw new Error(`本测试不应调用 workerShow: ${dispatch}`);
  }

  async workerAbandon(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    throw new Error(`本测试不应调用 workerAbandon: ${dispatch}`);
  }

  async workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.workerReleaseCalls.push(dispatch);
    return { ok: true, raw: this.settleReceipt(dispatch) };
  }
}

test('取消带在跑评审的任务：评审名额不提前释放，清理结算后释放（codex-loop iter3）', async () => {
  const h = createReviewHost();
  try {
    const taskA = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-cancel-slot-a' }));
    const taskB = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-cancel-slot-b' }));
    await submitForReview(h, taskA);
    await submitForReview(h, taskB);
    const reviews = createReviewService({
      db: h.db,
      config: h.config,
      orca: h.orca,
      jj: h.jj,
      env: h.env,
      stepTimeoutMs: h.stepTimeoutMs,
      concurrency: PRODUCTION_CONCURRENCY_LIMITS,
    });
    // 双方建 session 时无人 IN_REVIEW（排队态不占位，iter1 口径），都放行。
    const sessionA = await reviews.onMergeReady({ taskId: taskA.taskId, session: 'gov-poll' });
    const sessionB = await reviews.onMergeReady({ taskId: taskB.taskId, session: 'gov-poll' });
    await reviews.reviewAccept({
      taskId: taskA.taskId,
      reviewId: sessionA.reviewId,
      tokenReviewId: sessionA.reviewId,
      session: sessionA.reviewerCapabilityId ?? 'reviewer',
    });

    // 取消 A：任务翻 CANCELLED、只登记清理意图——评审 worker 尚未被 stop。
    await makeSubmissionService(h).cancel({ taskId: taskA.taskId, session: 'gov-op', reason: 'op-cancel' });

    // 缺口复现点：iter3 前 countActiveReviews 只认 IN_REVIEW，A 离开 IN_REVIEW
    // 即释放名额（实际评审 worker 仍在跑）。
    assert.equal(countActiveReviews(h.db), 1, '取消后评审位仍被在飞评审占用');
    assert.equal(countActiveReviews(h.db, taskA.taskId), 0, '自排除口径不变');
    await assert.rejects(
      reviews.reviewAccept({
        taskId: taskB.taskId,
        reviewId: sessionB.reviewId,
        tokenReviewId: sessionB.reviewId,
        session: sessionB.reviewerCapabilityId ?? 'reviewer',
      }),
      (err: unknown) => {
        assert.ok(err instanceof GovError);
        assert.equal(err.code, 'E_BUDGET_EXCEEDED');
        assert.ok(err.message.includes('保持等待'), '拒绝是等待信号');
        return true;
      },
    );
    assert.equal(
      String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskB.taskId)?.status),
      'REVIEW_REQUESTED',
      'B 保持排队，治理状态不变',
    );

    // 释放通道 = T3.3 真实链路：消费 cleanup_intent 登记台账 → 归档（认领侧
    // 门控前置）→ runCleanup 执行 → 评审派工项 done。
    const orca = new SettleReviewOrca();
    const cleanupDeps = { db: h.db, config: h.config, jj: h.jj, env: h.env, orca };
    consumeCleanupIntents(cleanupDeps, { taskId: taskA.taskId, actor: 'gov-op' });
    await archiveTask(cleanupDeps, { taskId: taskA.taskId, actor: 'gov-op' });
    const receipt = await runCleanup(cleanupDeps, { taskId: taskA.taskId, actor: 'gov-op' });
    assert.equal(receipt.failed + receipt.pending, 0, `清理项应全部 done: ${JSON.stringify(receipt.items)}`);
    assert.equal(countActiveReviews(h.db), 0, '评审派工清理结算后名额释放');

    const acceptedB = await reviews.reviewAccept({
      taskId: taskB.taskId,
      reviewId: sessionB.reviewId,
      tokenReviewId: sessionB.reviewId,
      session: sessionB.reviewerCapabilityId ?? 'reviewer',
    });
    assert.equal(acceptedB.taskStatus, 'IN_REVIEW');
  } finally {
    h.dispose();
  }
});

test('取消竞态：结论行先落而迁移失败不释放评审位，清理结算后释放（codex-loop iter5）', async () => {
  const h = createReviewHost();
  try {
    const taskA = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-race-slot-a' }));
    const taskB = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-race-slot-b' }));
    await submitForReview(h, taskA);
    await submitForReview(h, taskB);
    const reviews = createReviewService({
      db: h.db,
      config: h.config,
      orca: h.orca,
      jj: h.jj,
      env: h.env,
      stepTimeoutMs: h.stepTimeoutMs,
      concurrency: PRODUCTION_CONCURRENCY_LIMITS,
    });
    const sessionA = await reviews.onMergeReady({ taskId: taskA.taskId, session: 'gov-poll' });
    const sessionB = await reviews.onMergeReady({ taskId: taskB.taskId, session: 'gov-poll' });
    await reviews.reviewAccept({
      taskId: taskA.taskId,
      reviewId: sessionA.reviewId,
      tokenReviewId: sessionA.reviewId,
      session: sessionA.reviewerCapabilityId ?? 'reviewer',
    });

    // 竞态铺轨：reviewSubmit 停在结审快照的等待窗口内，窗口中任务被取消。
    const manual = approveManual(h, taskA.taskId, 'man-1');
    const realSnapshot = h.jj.snapshot.bind(h.jj);
    let signalEntered: (() => void) | undefined;
    const enteredSnapshot = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    let releaseSnapshot: (() => void) | undefined;
    const snapshotGate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    h.jj.snapshot = async (dir?: string | undefined) => {
      signalEntered?.();
      await snapshotGate;
      return realSnapshot(dir);
    };
    const submitOutcomePromise = reviews
      .reviewSubmit({
        taskId: taskA.taskId,
        reviewId: sessionA.reviewId,
        tokenReviewId: sessionA.reviewId,
        session: sessionA.reviewerCapabilityId ?? 'reviewer',
        payload: {
          verdict: 'approved',
          findings: [],
          evidence: fullReviewEvidence(manual),
          reportRef: 'report://iter5-race',
        },
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (err: unknown) => ({ ok: false as const, err }),
      );
    await enteredSnapshot;
    // 取消在等待窗口内生效：任务翻 CANCELLED、登记清理意图，评审 worker 未 stop。
    await makeSubmissionService(h).cancel({ taskId: taskA.taskId, session: 'gov-op', reason: 'op-cancel' });
    releaseSnapshot?.();

    // 恢复后竞态滞留：结论行先写 approved，approve 迁移在 CANCELLED 上非法——
    // 任务保持 CANCELLED、worker 未 stop、派工清理未 done，而 verdict 已非 aborted。
    const outcome = await submitOutcomePromise;
    assert.ok(!outcome.ok, '迁移失败必须抛错');
    assert.ok(outcome.err instanceof GovError);
    assert.equal(outcome.err.code, 'E_TRANSITION_INVALID');
    assert.equal(String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskA.taskId)?.status), 'CANCELLED');
    assert.equal(
      String(h.db.prepare('SELECT verdict FROM reviews WHERE review_id = ?').get(sessionA.reviewId)?.verdict),
      'approved',
      '结论行先于迁移落库（竞态滞留形态）',
    );

    // iter5 口径：占位不看 verdict 值——派工清理未 done 即仍占评审位。
    assert.equal(countActiveReviews(h.db), 1, '竞态滞留后评审位不提前释放');
    assert.equal(countActiveReviews(h.db, taskA.taskId), 0, '自排除口径不变');
    await assert.rejects(
      reviews.reviewAccept({
        taskId: taskB.taskId,
        reviewId: sessionB.reviewId,
        tokenReviewId: sessionB.reviewId,
        session: sessionB.reviewerCapabilityId ?? 'reviewer',
      }),
      (err: unknown) => {
        assert.ok(err instanceof GovError);
        assert.equal(err.code, 'E_BUDGET_EXCEEDED');
        assert.ok(err.message.includes('保持等待'), '拒绝是等待信号');
        return true;
      },
    );
    assert.equal(
      String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskB.taskId)?.status),
      'REVIEW_REQUESTED',
      'B 保持排队，治理状态不变',
    );

    // 释放通道不变 = T3.3 真实链路：消费意图登记台账 → 归档 → runCleanup 执行
    // dispatch 项 done（cancel 登记的意图已含评审派工）。
    const orca = new SettleReviewOrca();
    const cleanupDeps = { db: h.db, config: h.config, jj: h.jj, env: h.env, orca };
    consumeCleanupIntents(cleanupDeps, { taskId: taskA.taskId, actor: 'gov-op' });
    await archiveTask(cleanupDeps, { taskId: taskA.taskId, actor: 'gov-op' });
    const receipt = await runCleanup(cleanupDeps, { taskId: taskA.taskId, actor: 'gov-op' });
    assert.equal(receipt.failed + receipt.pending, 0, `清理项应全部 done: ${JSON.stringify(receipt.items)}`);
    assert.equal(countActiveReviews(h.db), 0, '派工清理结算后名额释放');

    const acceptedB = await reviews.reviewAccept({
      taskId: taskB.taskId,
      reviewId: sessionB.reviewId,
      tokenReviewId: sessionB.reviewId,
      session: sessionB.reviewerCapabilityId ?? 'reviewer',
    });
    assert.equal(acceptedB.taskStatus, 'IN_REVIEW');
  } finally {
    h.dispose();
  }
});

test('生产装配 review-accept：api.ts 注册的 handler 携带并发门（codex-loop iter3）', async () => {
  const h = createReviewHost();
  try {
    const taskA = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-api-accept-a' }));
    const taskB = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-api-accept-b' }));
    await submitForReview(h, taskA);
    await submitForReview(h, taskB);
    // 铺轨用未注入并发的服务直连（门随装配注入是本仓口径）。
    const sessionA = await makeReviewService(h).onMergeReady({ taskId: taskA.taskId, session: 'gov-poll' });
    const sessionB = await makeReviewService(h).onMergeReady({ taskId: taskB.taskId, session: 'gov-poll' });

    // 生产装配形状：registerCoreHandlers 以 reviewDeps.concurrency 注册全部评审
    // 动作——iter3 前该装配漏传 review-accept 的并发配置，生产 accept 无门。
    const registry = createHandlerRegistry();
    registerCoreHandlers(registry, {
      config: h.config,
      configPath: '',
      reviewDeps: {
        orca: h.orca,
        jj: h.jj,
        env: h.env,
        stepTimeoutMs: h.stepTimeoutMs,
        concurrency: PRODUCTION_CONCURRENCY_LIMITS,
      },
    });
    const acceptHandler = registry.lookup('review-accept');
    assert.ok(acceptHandler !== undefined, 'review-accept 应已注册');
    const reviewCtx = (taskId: string, reviewId: string): ActionContext => ({
      db: h.db,
      dbPath: ':memory:',
      config: h.config,
      configPath: '',
      token: {
        capabilityId: `rev-cap-${reviewId}`,
        role: 'reviewer',
        taskId,
        claimId: null,
        reviewId,
        actions: ['review-accept'],
        expiresAt: null,
      },
      payload: { taskId },
    });

    const acceptedA = (await acceptHandler(reviewCtx(taskA.taskId, sessionA.reviewId))) as {
      taskStatus: string;
    };
    assert.equal(acceptedA.taskStatus, 'IN_REVIEW');
    // A 在审时，经生产注册的 handler accept B 必须被 assertReviewAcceptAdmission 拦。
    await assert.rejects(acceptHandler(reviewCtx(taskB.taskId, sessionB.reviewId)), (err: unknown) => {
      assert.ok(err instanceof GovError);
      assert.equal(err.code, 'E_BUDGET_EXCEEDED');
      return true;
    });
  } finally {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// 模拟供应商 429：治理状态不被改写、无自动重试
// ---------------------------------------------------------------------------

/** 供应商 429 包装：workerStart 永远以限流拒绝（taskCreate 正常放行）。 */
class RateLimitedOrca implements OrcaPort {
  readonly workerStartCalls: Array<Record<string, unknown>> = [];
  private readonly real: OrcaPort;

  constructor(real: OrcaPort) {
    this.real = real;
  }

  async taskCreate(input: Parameters<OrcaPort['taskCreate']>[0]): ReturnType<OrcaPort['taskCreate']> {
    return this.real.taskCreate(input);
  }

  async agentInstalled(): ReturnType<OrcaPort['agentInstalled']> {
    return this.real.agentInstalled();
  }

  async workerStart(input: Parameters<OrcaPort['workerStart']>[0]): Promise<{ ok: true; raw: WorkerStartReceipt }> {
    this.workerStartCalls.push(input as unknown as Record<string, unknown>);
    throw new OrcaAdapterError('E_ORCA_CALL_FAILED', 'HTTP 429 Too Many Requests（供应商限流）', {
      verb: 'worker-start',
      exitCode: 429,
    });
  }
}

test('模拟供应商 429：claim 确定失败 → 任务保持 DECLARED、认领行清理、单次尝试无自动重试', async () => {
  const host = createFakeHost();
  try {
    await declareSampleTask(host, sampleSpec({ taskId: 'gt-429' }));
    const rateLimited = new RateLimitedOrca(host.orca);
    const claims = createClaimService({
      db: host.db,
      config: host.config,
      orca: rateLimited,
      jj: host.jj,
      env: host.env,
      trustProvision: host.trust.provision,
      stepTimeoutMs: 50,
      concurrency: PRODUCTION_CONCURRENCY_LIMITS,
    });
    await assert.rejects(claims.claim('cap-coord', { taskId: 'gt-429' }), (err: unknown) => {
      assert.ok(err instanceof GovError);
      assert.equal(err.code, 'E_CLAIM_PREP_FAILED');
      assert.ok(err.message.includes('429'), '原始限流错误保留在 message');
      return true;
    });
    assert.equal(rateLimited.workerStartCalls.length, 1, '恰好一次尝试，无自动重试');
    assert.equal(
      Number(host.db.prepare("SELECT COUNT(*) AS c FROM claims WHERE task_id = 'gt-429'").get()?.c),
      0,
      '确定失败路径清理认领行',
    );
    assert.equal(
      String(host.db.prepare("SELECT status FROM tasks WHERE task_id = 'gt-429'").get()?.status),
      'DECLARED',
    );
    assert.equal(
      String(host.db.prepare("SELECT blocked_reason FROM tasks WHERE task_id = 'gt-429'").get()?.blocked_reason ?? ''),
      '',
      '供应商限流是可重试的平台失败，不置 blocked_reason',
    );
  } finally {
    host.dispose();
  }
});
