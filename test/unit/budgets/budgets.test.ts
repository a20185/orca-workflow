/**
 * T6.2 任务级来源/运行预算单测：beforeSource/beforeRun 的次数、字节、任务级
 * wallSeconds 与 run-level 超时检查（超限 PARKED、不自动重试），执行中用量
 * 结算（recordSourceUsage/recordRunUsage）与 isBudgetExceeded 纯查询。
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { GovError } from '../../../src/domain/errors.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { FakeHost } from '../claims/testing.ts';
import { createFakeHost, declareSampleTask, sampleSpec } from '../claims/testing.ts';
import {
  BUDGET_EVENT_TYPES,
  createBudgetsService,
  type BudgetAdmission,
  type BudgetCountLimits,
} from '../../../src/services/budgets.ts';

const T0 = Date.parse('2026-11-16T00:00:00.000Z');

function specWithBudget(taskId: string, budget: { maxWallSeconds: number; maxEvidenceBytes: number }): Record<string, unknown> {
  return { ...sampleSpec({ taskId }), budget: { maxReviewRounds: 2, ...budget } };
}

interface Clock {
  readonly now: () => Date;
  advance(seconds: number): void;
}

function makeClock(): Clock {
  let ms = T0;
  return {
    now: () => new Date(ms),
    advance(seconds: number): void {
      ms += seconds * 1000;
    },
  };
}

interface Host {
  readonly host: FakeHost;
  readonly db: DatabaseSync;
  readonly taskId: string;
  readonly clock: Clock;
  readonly limits: BudgetCountLimits;
}

async function makeHost(
  budget: { maxWallSeconds: number; maxEvidenceBytes: number },
  limits: Partial<BudgetCountLimits> = {},
): Promise<Host> {
  const host = createFakeHost();
  const taskId = 'gt-unit-budget';
  await declareSampleTask(host, specWithBudget(taskId, budget));
  const clock = makeClock();
  return {
    host,
    db: host.db,
    taskId,
    clock,
    limits: {
      maxSourceDispatches: limits.maxSourceDispatches ?? 8,
      maxRunDispatches: limits.maxRunDispatches ?? 8,
      runTimeoutSeconds: limits.runTimeoutSeconds ?? 600,
      maxConcurrentRuns: limits.maxConcurrentRuns,
    },
  };
}

function serviceOf(h: Host) {
  return createBudgetsService({ db: h.db, config: h.host.config, limits: h.limits, now: h.clock.now });
}

function budgetEventCount(h: Host, type: string): number {
  return Number(h.db.prepare('SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = ?').get(h.taskId, type)?.c ?? 0);
}

function taskStatus(h: Host): string {
  return String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(h.taskId)?.status);
}

async function expectParked(promise: Promise<BudgetAdmission>, reason: string): Promise<Extract<BudgetAdmission, { admitted: false }>> {
  const result = await promise;
  assert.equal(result.admitted, false, `预期停派(${reason})，实际: ${JSON.stringify(result)}`);
  assert.equal(result.parked, true);
  assert.equal(result.reason, reason);
  assert.ok(result.nextStep.length > 0, '停派结果必须携带可执行下一步');
  return result;
}

test('首次准入：落准入事件、run 带 deadline；同 id 重复准入回放不重复计数', async () => {
  const h = await makeHost({ maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 });
  const svc = serviceOf(h);
  const source = await svc.beforeSource({ taskId: h.taskId, sourceId: 'src-1', session: 's' });
  assert.equal(source.admitted, true);
  assert.equal(source.replay, false);
  assert.equal(budgetEventCount(h, BUDGET_EVENT_TYPES.sourceAdmitted), 1);

  const again = await svc.beforeSource({ taskId: h.taskId, sourceId: 'src-1', session: 's' });
  assert.equal(again.admitted, true);
  assert.equal(again.replay, true, '同 sourceId 重复准入是回放');
  assert.equal(budgetEventCount(h, BUDGET_EVENT_TYPES.sourceAdmitted), 1, '回放不落新事件');
  assert.equal(svc.isBudgetExceeded(h.taskId).sourceDispatches, 1, '计数不重复');

  const run = await svc.beforeRun({ taskId: h.taskId, runId: 'run-1', session: 's' });
  assert.equal(run.admitted, true);
  if (run.admitted && run.kind === 'run') {
    assert.equal(run.deadlineAt, new Date(T0 + h.limits.runTimeoutSeconds * 1000).toISOString());
  }
  const runAgain = await svc.beforeRun({ taskId: h.taskId, runId: 'run-1', session: 's' });
  assert.equal(runAgain.admitted, true);
  if (runAgain.admitted && runAgain.kind === 'run') {
    assert.equal(runAgain.replay, true);
    assert.equal(runAgain.deadlineAt, new Date(T0 + h.limits.runTimeoutSeconds * 1000).toISOString(), '回放沿用原 deadline');
  }
});

test('来源次数达上限 → parked(source_dispatch_limit)：budget_parked 首条落账、任务状态不变', async () => {
  const h = await makeHost({ maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 }, { maxSourceDispatches: 2 });
  const svc = serviceOf(h);
  await svc.beforeSource({ taskId: h.taskId, sourceId: 'src-1', session: 's' });
  await svc.beforeSource({ taskId: h.taskId, sourceId: 'src-2', session: 's' });
  await expectParked(svc.beforeSource({ taskId: h.taskId, sourceId: 'src-3', session: 's' }), 'source_dispatch_limit');
  assert.equal(budgetEventCount(h, BUDGET_EVENT_TYPES.parked), 1, '同一 (kind, reason) 只记首条停派');
  await expectParked(svc.beforeSource({ taskId: h.taskId, sourceId: 'src-4', session: 's' }), 'source_dispatch_limit');
  assert.equal(budgetEventCount(h, BUDGET_EVENT_TYPES.parked), 1, '重复停派不重复落账');
  assert.equal(budgetEventCount(h, BUDGET_EVENT_TYPES.sourceAdmitted), 2, '停派后不产生新准入');
  assert.equal(taskStatus(h), 'DECLARED', '停派不改变治理状态');
});

test('字节预算：执行中用量累计达 maxEvidenceBytes → 下一 beforeSource parked(evidence_bytes)', async () => {
  const h = await makeHost({ maxWallSeconds: 3600, maxEvidenceBytes: 1024 });
  const svc = serviceOf(h);
  await svc.beforeSource({ taskId: h.taskId, sourceId: 'src-1', session: 's' });
  const mid = await svc.recordSourceUsage({ taskId: h.taskId, sourceId: 'src-1', bytes: 600, session: 's' });
  assert.equal(mid.bytesUsed, 600);
  assert.equal(mid.exceeded, false);
  const full = await svc.recordSourceUsage({ taskId: h.taskId, sourceId: 'src-1', bytes: 424, session: 's' });
  assert.equal(full.bytesUsed, 1024);
  assert.equal(full.exceeded, true, '执行中结算即报告超限');
  await expectParked(svc.beforeSource({ taskId: h.taskId, sourceId: 'src-2', session: 's' }), 'evidence_bytes');
  // 超限后仍可结算既有来源的证据字节（保留证据），但不产生新来源。
  const after = await svc.recordSourceUsage({ taskId: h.taskId, sourceId: 'src-1', bytes: 50, session: 's' });
  assert.equal(after.bytesUsed, 1074);
});

test('任务级 wallSeconds：时钟越过 maxWallSeconds → beforeRun/beforeSource 均 parked(task_wall_seconds)', async () => {
  const h = await makeHost({ maxWallSeconds: 60, maxEvidenceBytes: 1_048_576 });
  const svc = serviceOf(h);
  await svc.beforeRun({ taskId: h.taskId, runId: 'run-1', session: 's' });
  h.clock.advance(59);
  const ok = await svc.beforeSource({ taskId: h.taskId, sourceId: 'src-1', session: 's' });
  assert.equal(ok.admitted, true);
  h.clock.advance(2);
  await expectParked(svc.beforeRun({ taskId: h.taskId, runId: 'run-2', session: 's' }), 'task_wall_seconds');
  await expectParked(svc.beforeSource({ taskId: h.taskId, sourceId: 'src-2', session: 's' }), 'task_wall_seconds');
});

test('run-level 超时：deadline 过后新派发 parked(run_timeout)，取消回执恰好一条且幂等', async () => {
  const h = await makeHost({ maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 }, { runTimeoutSeconds: 300 });
  const svc = serviceOf(h);
  await svc.beforeRun({ taskId: h.taskId, runId: 'run-1', session: 's' });
  h.clock.advance(301);
  const usage = svc.isBudgetExceeded(h.taskId);
  assert.deepEqual([...usage.timedOutRuns], ['run-1']);
  assert.equal(usage.exceeded, true);

  const parked = await expectParked(svc.beforeRun({ taskId: h.taskId, runId: 'run-2', session: 's' }), 'run_timeout');
  assert.deepEqual([...parked.usage.timedOutRuns], ['run-1']);
  assert.equal(budgetEventCount(h, BUDGET_EVENT_TYPES.runTimeoutCancelled), 1, '停派路径已落取消回执');

  const settleAgain = await svc.settleRunTimeouts({ taskId: h.taskId, session: 's' });
  assert.deepEqual([...settleAgain.cancelled], [], '取消回执幂等：不重复落账');
  assert.equal(budgetEventCount(h, BUDGET_EVENT_TYPES.runTimeoutCancelled), 1);
});

test('run 结束（end=true）后截止不再参与超时判定；未结束 run 的执行中用量计入 isBudgetExceeded', async () => {
  const h = await makeHost({ maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 }, { runTimeoutSeconds: 120 });
  const svc = serviceOf(h);
  await svc.beforeRun({ taskId: h.taskId, runId: 'run-1', session: 's' });
  await svc.recordRunUsage({ taskId: h.taskId, runId: 'run-1', bytes: 100, session: 's' });
  h.clock.advance(121);
  await svc.recordRunUsage({ taskId: h.taskId, runId: 'run-1', end: true, session: 's' });
  const usage = svc.isBudgetExceeded(h.taskId);
  assert.deepEqual([...usage.timedOutRuns], [], '已结束的 run 不计超时');
  assert.equal(usage.exceeded, false);
  assert.equal(usage.bytesUsed, 100, '执行中/已结束用量都在账');
  const next = await svc.beforeRun({ taskId: h.taskId, runId: 'run-2', session: 's' });
  assert.equal(next.admitted, true, '上一 run 已结算，新 run 正常准入');
});

test('recordSourceUsage / recordRunUsage 对未准入 worker 拒绝；负数字节拒绝', async () => {
  const h = await makeHost({ maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 });
  const svc = serviceOf(h);
  await assert.rejects(
    svc.recordSourceUsage({ taskId: h.taskId, sourceId: 'ghost', bytes: 1, session: 's' }),
    /未经 beforeSource 准入/,
  );
  await assert.rejects(
    svc.recordRunUsage({ taskId: h.taskId, runId: 'ghost', bytes: 1, session: 's' }),
    /未经 beforeRun 准入/,
  );
  await svc.beforeSource({ taskId: h.taskId, sourceId: 'src-1', session: 's' });
  await assert.rejects(
    svc.recordSourceUsage({ taskId: h.taskId, sourceId: 'src-1', bytes: -1, session: 's' }),
    /bytes 必须是非负整数/,
  );
});

test('isBudgetExceeded 纯查询：不写任何事件；任务不存在拒绝', async () => {
  const h = await makeHost({ maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 });
  const svc = serviceOf(h);
  await svc.beforeSource({ taskId: h.taskId, sourceId: 'src-1', session: 's' });
  const before = Number(h.db.prepare('SELECT COUNT(*) AS c FROM events WHERE task_id = ?').get(h.taskId)?.c);
  const usage = svc.isBudgetExceeded(h.taskId);
  assert.equal(usage.sourceDispatches, 1);
  assert.equal(usage.exceeded, false);
  const after = Number(h.db.prepare('SELECT COUNT(*) AS c FROM events WHERE task_id = ?').get(h.taskId)?.c);
  assert.equal(after, before, '纯查询不落事件');
  assert.throws(() => svc.isBudgetExceeded('gt-missing'), /任务不存在/);
});

// ---------------------------------------------------------------------------
// P2.2 接线登记项：并发运行门（maxConcurrentRuns）与 0×0 幻影理由（Minor 4）
// ---------------------------------------------------------------------------

test('maxConcurrentRuns 满载：beforeRun 抛 E_BUDGET_EXCEEDED 等待（不落停派不改状态）；重入已准入 run 不受门限', async () => {
  const h = await makeHost(
    { maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 },
    { maxConcurrentRuns: 1 },
  );
  const svc = serviceOf(h);
  await svc.beforeRun({ taskId: h.taskId, runId: 'run-1', session: 's' });
  // 新 runId 满载：等待信号，不落 budget_parked、不改任务状态。
  await assert.rejects(
    svc.beforeRun({ taskId: h.taskId, runId: 'run-2', session: 's' }),
    (err: unknown) => {
      assert.ok(err instanceof GovError);
      assert.equal(err.code, 'E_BUDGET_EXCEEDED');
      assert.ok(err.message.includes('并发运行已达上限'));
      return true;
    },
  );
  assert.equal(budgetEventCount(h, BUDGET_EVENT_TYPES.parked), 0);
  assert.equal(taskStatus(h), 'DECLARED');
  // 已准入 run 的重入是回放：不占新槽位，不因满载被拒。
  const replay = await svc.beforeRun({ taskId: h.taskId, runId: 'run-1', session: 's' });
  assert.equal(replay.admitted, true);
  if (replay.admitted && replay.kind === 'run') {
    assert.equal(replay.replay, true);
  }
  // run-1 结束后槽位释放，run-2 可准入。
  await svc.recordRunUsage({ taskId: h.taskId, runId: 'run-1', end: true, session: 's' });
  const next = await svc.beforeRun({ taskId: h.taskId, runId: 'run-2', session: 's' });
  assert.equal(next.admitted, true);
});

test('0 上限 × 0 计数不计理由（回执面不再恒 exceeded）；0 上限一旦出现该类派发仍计理由（fail-closed 保持）', async () => {
  // research 形态：maxRunDispatches=0（无 run 派发的结构性缺省）。
  const h = await makeHost({ maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 }, { maxRunDispatches: 0 });
  const svc = serviceOf(h);
  await svc.beforeSource({ taskId: h.taskId, sourceId: 'src-1', session: 's' });
  const healthy = svc.isBudgetExceeded(h.taskId);
  assert.equal(healthy.exceeded, false, '健康任务回执面不得恒 exceeded');
  assert.deepEqual([...healthy.reasons], [], '不得带幻影 run_dispatch_limit');
  // 一旦出现 run 准入（未经接线方消费的越界派发）：仍计理由，fail-closed 不变。
  await svc.beforeRun({ taskId: h.taskId, runId: 'run-sneak', session: 's' });
  const sneaked = svc.isBudgetExceeded(h.taskId);
  assert.equal(sneaked.exceeded, true);
  assert.deepEqual([...sneaked.reasons], ['run_dispatch_limit']);

  // experiment 形态：maxSourceDispatches=0（无 source 派生的结构性缺省）。
  const h2 = await makeHost({ maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 }, { maxSourceDispatches: 0 });
  const svc2 = serviceOf(h2);
  await svc2.beforeRun({ taskId: h2.taskId, runId: 'run-1', session: 's' });
  const healthy2 = svc2.isBudgetExceeded(h2.taskId);
  assert.equal(healthy2.exceeded, false, '健康实验任务回执面不得恒 exceeded');
  assert.deepEqual([...healthy2.reasons], [], '不得带幻影 source_dispatch_limit');
});
