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
import { OrcaAdapterError, type WorkerStartReceipt } from '../../../src/adapters/orca.ts';
import type { OrcaPort } from '../../../src/services/ports.ts';
import { insertClaim, insertTask, openMigratedMemoryDb } from '../state/testing.ts';
import { createFakeHost, declareSampleTask, sampleSpec } from '../claims/testing.ts';
import { createClaimService } from '../../../src/services/claims.ts';
import { createReviewService } from '../../../src/services/reviews.ts';
import {
  assertReviewAdmission,
  assertTaskClaimAdmission,
  countActiveReviews,
  countActiveTasks,
  MAX_ACTIVE_REVIEWS,
  MAX_ACTIVE_TASKS,
  PRODUCTION_CONCURRENCY_LIMITS,
} from '../../../src/services/budgets.ts';
import { createReviewHost, setupActiveTask, submitForReview, sampleReviewSpec } from '../reviews/testing.ts';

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

test('countActiveReviews：REVIEW_REQUESTED/IN_REVIEW 计数，排除自身任务', () => {
  const db = openMigratedMemoryDb();
  insertTask(db, 'gt-r1', 'REVIEW_REQUESTED');
  insertTask(db, 'gt-r2', 'IN_REVIEW');
  insertTask(db, 'gt-dev', 'ACTIVE');
  insertTask(db, 'gt-done', 'COMPLETED');
  assert.equal(countActiveReviews(db), 2);
  assert.equal(countActiveReviews(db, 'gt-r1'), 1, '排除自身后剩一个在审');
  assert.equal(countActiveReviews(db, 'gt-dev'), 2);
  assert.equal(MAX_ACTIVE_REVIEWS, 1);
  assert.throws(
    () => assertReviewAdmission(db, 'gt-r2', PRODUCTION_CONCURRENCY_LIMITS),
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
