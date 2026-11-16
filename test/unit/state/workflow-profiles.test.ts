/**
 * P1.2 工作流状态机单测：
 * - 迁移表是唯一真源：研究 15 边 / 实验 19 边与简报任务全文逐字对照（硬编码
 *   清单 deepEqual），未列出边一律拒绝；
 * - 终态（DONE/DECIDED/CANCELLED）无出边；PARKED 非终态（resume/cancel 有边）；
 * - applyWorkflowTransition：合法翻转 + wf_<event> 事件落库 + DECLARED 缺省 +
 *   engineering 拒绝 + cancel 联动任务状态机 + 终态发 cleanup_intent。
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { GovError } from '../../../src/domain/errors.ts';
import {
  EXPERIMENT_TRANSITION_EDGES,
  RESEARCH_TRANSITION_EDGES,
  RESEARCH_TRANSITIONS,
  EXPERIMENT_TRANSITIONS,
  resolveWorkflowTransition,
  workflowMachineFor,
  WORKFLOW_EVENTS,
} from '../../../src/state/workflow-profiles.ts';
import {
  applyWorkflowTransition,
  readWorkflowStatus,
} from '../../../src/services/workflow-state.ts';
import { insertRunTask, insertTask, openMigratedMemoryDb } from './testing.ts';
import type { DatabaseSync } from 'node:sqlite';

function expectTransitionInvalid(fn: () => unknown, needle?: string): void {
  let threw: unknown;
  try {
    fn();
  } catch (err) {
    threw = err;
  }
  assert.ok(threw instanceof GovError, `预期 GovError，实际: ${String(threw)}`);
  assert.equal((threw as GovError).code, 'E_TRANSITION_INVALID');
  if (needle !== undefined) {
    assert.ok(threw.message.includes(needle), `message 不含 "${needle}": ${threw.message}`);
  }
}

// ---------------------------------------------------------------------------
// 迁移表逐字对照（唯一真源锁定）
// ---------------------------------------------------------------------------

test('研究机合法边全集 = 简报逐字 15 条', () => {
  assert.deepEqual(
    RESEARCH_TRANSITION_EDGES.map((edge) => `${edge.from}--${edge.event}-->${edge.to}`).sort(),
    [
      // 主线
      'DECLARED--start-->COLLECTING',
      'COLLECTING--advance-->ANALYZING',
      'ANALYZING--advance-->DECISION_REVIEW',
      'DECISION_REVIEW--review_accept-->DONE',
      'DECISION_REVIEW--park-->PARKED',
      // 退回可回 ANALYZING
      'DECISION_REVIEW--review_reject-->ANALYZING',
      // 预算耗尽 → PARKED（三个进行态）
      'COLLECTING--budget_exhausted-->PARKED',
      'ANALYZING--budget_exhausted-->PARKED',
      'DECISION_REVIEW--budget_exhausted-->PARKED',
      // 人工取消 → CANCELLED（任何非终态，含 DECLARED 与 PARKED）
      'DECLARED--cancel-->CANCELLED',
      'COLLECTING--cancel-->CANCELLED',
      'ANALYZING--cancel-->CANCELLED',
      'DECISION_REVIEW--cancel-->CANCELLED',
      'PARKED--cancel-->CANCELLED',
      // PARKED 经人工/预算恢复重入（显式边）
      'PARKED--resume-->COLLECTING',
    ].sort(),
  );
});

test('实验机合法边全集 = 简报逐字 19 条', () => {
  assert.deepEqual(
    EXPERIMENT_TRANSITION_EDGES.map((edge) => `${edge.from}--${edge.event}-->${edge.to}`).sort(),
    [
      // 主线
      'DECLARED--start-->DESIGN_REVIEW',
      'DESIGN_REVIEW--advance-->RUNNING',
      'RUNNING--advance-->BENCHMARKING',
      'BENCHMARKING--advance-->REPORT_REVIEW',
      'REPORT_REVIEW--review_accept-->DECIDED',
      'REPORT_REVIEW--park-->PARKED',
      // 设计退回可回 DESIGN_REVIEW；预算内重跑可回 RUNNING
      'REPORT_REVIEW--review_reject-->DESIGN_REVIEW',
      'REPORT_REVIEW--rerun-->RUNNING',
      // 预算耗尽 → PARKED（四个进行态）
      'DESIGN_REVIEW--budget_exhausted-->PARKED',
      'RUNNING--budget_exhausted-->PARKED',
      'BENCHMARKING--budget_exhausted-->PARKED',
      'REPORT_REVIEW--budget_exhausted-->PARKED',
      // 取消 → CANCELLED（任何非终态，含 DECLARED 与 PARKED）
      'DECLARED--cancel-->CANCELLED',
      'DESIGN_REVIEW--cancel-->CANCELLED',
      'RUNNING--cancel-->CANCELLED',
      'BENCHMARKING--cancel-->CANCELLED',
      'REPORT_REVIEW--cancel-->CANCELLED',
      'PARKED--cancel-->CANCELLED',
      // PARKED 重入（显式边）
      'PARKED--resume-->DESIGN_REVIEW',
    ].sort(),
  );
});

test('终态无出边：DONE/DECIDED/CANCELLED 迁移表为空，任何事件非法', () => {
  assert.deepEqual(Object.keys(RESEARCH_TRANSITIONS.DONE), []);
  assert.deepEqual(Object.keys(RESEARCH_TRANSITIONS.CANCELLED), []);
  assert.deepEqual(Object.keys(EXPERIMENT_TRANSITIONS.DECIDED), []);
  assert.deepEqual(Object.keys(EXPERIMENT_TRANSITIONS.CANCELLED), []);
  const research = workflowMachineFor('research');
  const experiment = workflowMachineFor('experiment');
  for (const machine of [research, experiment]) {
    for (const terminal of ['DONE', 'DECIDED', 'CANCELLED'] as const) {
      for (const event of WORKFLOW_EVENTS) {
        expectTransitionInvalid(() => resolveWorkflowTransition(machine, terminal, event));
      }
    }
  }
});

test('未列出的边一律拒绝（跨态抽样）+ 未知事件 + 状态不属于本机', () => {
  const research = workflowMachineFor('research');
  const experiment = workflowMachineFor('experiment');
  // 研究机无实验事件/实验边。
  expectTransitionInvalid(() => resolveWorkflowTransition(research, 'COLLECTING', 'rerun'));
  expectTransitionInvalid(() => resolveWorkflowTransition(research, 'DECLARED', 'advance'));
  expectTransitionInvalid(() => resolveWorkflowTransition(research, 'COLLECTING', 'review_accept'));
  expectTransitionInvalid(() => resolveWorkflowTransition(research, 'PARKED', 'start'));
  // 实验机无研究边。
  expectTransitionInvalid(() => resolveWorkflowTransition(experiment, 'RUNNING', 'review_accept'));
  expectTransitionInvalid(() => resolveWorkflowTransition(experiment, 'DESIGN_REVIEW', 'review_reject'));
  expectTransitionInvalid(() => resolveWorkflowTransition(experiment, 'DECLARED', 'budget_exhausted'));
  expectTransitionInvalid(() => resolveWorkflowTransition(experiment, 'BENCHMARKING', 'rerun'), '非法工作流迁移');
  // 实验机 PARKED resume 只回 DESIGN_REVIEW（不串研究机目标态）。
  assert.equal(resolveWorkflowTransition(experiment, 'PARKED', 'resume'), 'DESIGN_REVIEW');
  // 状态不属于本机（研究态进实验机）。
  expectTransitionInvalid(() => resolveWorkflowTransition(experiment, 'ANALYZING', 'advance'), '不属于');
  // 未知事件。
  expectTransitionInvalid(() => resolveWorkflowTransition(research, 'COLLECTING', 'merge' as never), '未知工作流事件');
});

test('engineering 任务不适用工作流机', () => {
  let threw: unknown;
  try {
    workflowMachineFor('engineering');
  } catch (err) {
    threw = err;
  }
  assert.ok(threw instanceof GovError);
  assert.equal((threw as GovError).code, 'E_REQUEST_INVALID');
});

// ---------------------------------------------------------------------------
// applyWorkflowTransition（落库 + 事件 + 联动）
// ---------------------------------------------------------------------------

test('研究主线走通：start→advance→advance→(补证据)review_accept→DONE，事件逐段落库', () => {
  const db = openMigratedMemoryDb();
  insertRunTask(db, 'gt-wf-r1', 'research');
  try {
    let result = applyWorkflowTransition(db, 'gt-wf-r1', 'start', { actor: 'a1' });
    assert.deepEqual([result.from, result.to], ['DECLARED', 'COLLECTING']);
    result = applyWorkflowTransition(db, 'gt-wf-r1', 'advance');
    assert.equal(result.to, 'ANALYZING');
    result = applyWorkflowTransition(db, 'gt-wf-r1', 'advance');
    assert.equal(result.to, 'DECISION_REVIEW');

    // 终审退回可回 ANALYZING（无门槛事件）。
    result = applyWorkflowTransition(db, 'gt-wf-r1', 'review_reject');
    assert.equal(result.to, 'ANALYZING');
    applyWorkflowTransition(db, 'gt-wf-r1', 'advance');

    // NOT_READY：无 decision 证据不得接受（详见 workflow-evidence.test.ts 的豁免链）。
    let threw: unknown;
    try {
      applyWorkflowTransition(db, 'gt-wf-r1', 'review_accept');
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof GovError && threw.code === 'E_REQUEST_INVALID');
    assert.ok(threw.message.startsWith('NOT_READY'));

    db.prepare(
      `INSERT INTO workflow_evidence (evidence_id, task_id, kind, payload_json, recorded_by, recorded_at)
       VALUES ('gwe-d1', 'gt-wf-r1', 'decision', ?, 'exec', '2026-11-16T00:00:00.000Z')`,
    ).run(JSON.stringify({ kind: 'decision', summary: '结论：采用方案 B' }));
    result = applyWorkflowTransition(db, 'gt-wf-r1', 'review_accept');
    assert.equal(result.to, 'DONE');

    // 状态行 + 事件流。
    assert.equal(
      String(db.prepare('SELECT status FROM workflow_states WHERE task_id = ?').get('gt-wf-r1')?.status),
      'DONE',
    );
    const events = db
      .prepare("SELECT type, actor, payload_json FROM events WHERE task_id = ? AND type LIKE 'wf_%' ORDER BY seq")
      .all('gt-wf-r1')
      .map((row) => String(row.type));
    assert.deepEqual(events, [
      'wf_start',
      'wf_advance',
      'wf_advance',
      'wf_review_reject',
      'wf_advance',
      'wf_review_accept',
    ]);
    // 终态同事务发 cleanup_intent(workflow_terminal)。
    const intent = db
      .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'cleanup_intent' ORDER BY seq DESC")
      .get('gt-wf-r1');
    const payload = JSON.parse(String(intent?.payload_json));
    assert.equal(payload.reason, 'workflow_terminal');
    assert.deepEqual(payload.workflow, { workType: 'research', from: 'DECISION_REVIEW', to: 'DONE' });
  } finally {
    db.close();
  }
});

test('实验主线 + 设计退回 + 预算内重跑 + PARKED 恢复重入', () => {
  const db = openMigratedMemoryDb();
  insertRunTask(db, 'gt-wf-e1', 'experiment');
  try {
    applyWorkflowTransition(db, 'gt-wf-e1', 'start');
    applyWorkflowTransition(db, 'gt-wf-e1', 'advance'); // → RUNNING
    applyWorkflowTransition(db, 'gt-wf-e1', 'advance'); // → BENCHMARKING
    applyWorkflowTransition(db, 'gt-wf-e1', 'advance'); // → REPORT_REVIEW
    let result = applyWorkflowTransition(db, 'gt-wf-e1', 'rerun');
    assert.equal(result.to, 'RUNNING', '预算内重跑回 RUNNING');
    applyWorkflowTransition(db, 'gt-wf-e1', 'advance');
    applyWorkflowTransition(db, 'gt-wf-e1', 'advance');
    result = applyWorkflowTransition(db, 'gt-wf-e1', 'review_reject');
    assert.equal(result.to, 'DESIGN_REVIEW', '设计退回回 DESIGN_REVIEW');
    applyWorkflowTransition(db, 'gt-wf-e1', 'advance');
    result = applyWorkflowTransition(db, 'gt-wf-e1', 'budget_exhausted');
    assert.equal(result.to, 'PARKED');
    result = applyWorkflowTransition(db, 'gt-wf-e1', 'resume');
    assert.equal(result.to, 'DESIGN_REVIEW', 'PARKED 经显式 resume 边重入');
  } finally {
    db.close();
  }
});

test('PARKED 不发 cleanup_intent（恢复需要资源在位）', () => {
  const db = openMigratedMemoryDb();
  insertRunTask(db, 'gt-wf-p1', 'research');
  try {
    applyWorkflowTransition(db, 'gt-wf-p1', 'start');
    applyWorkflowTransition(db, 'gt-wf-p1', 'budget_exhausted');
    assert.equal(
      db.prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'cleanup_intent'").get('gt-wf-p1')?.c,
      0,
    );
  } finally {
    db.close();
  }
});

test('cancel 联动任务状态机：DECLARED/ACTIVE→CANCELLED，任务已终态则跳过', () => {
  const db = openMigratedMemoryDb();
  insertRunTask(db, 'gt-wf-c1', 'research', 'ACTIVE');
  insertRunTask(db, 'gt-wf-c2', 'research', 'CANCELLED');
  try {
    applyWorkflowTransition(db, 'gt-wf-c1', 'start');
    applyWorkflowTransition(db, 'gt-wf-c1', 'cancel', { actor: 'op' });
    assert.equal(
      String(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get('gt-wf-c1')?.status),
      'CANCELLED',
      '工作流 cancel 应同步驱动任务状态机',
    );
    assert.equal(readWorkflowStatus(db, 'gt-wf-c1').status, 'CANCELLED');

    // 任务已在终态（先被任务机取消）：工作流 cancel 仍可收口自身，不重复驱动。
    const result = applyWorkflowTransition(db, 'gt-wf-c2', 'cancel');
    assert.equal(result.to, 'CANCELLED');

    // 任务态非法（工程评审态对 run 任务不该出现）→ 拒绝联动。
    insertRunTask(db, 'gt-wf-c3', 'research', 'IN_REVIEW');
    let threw: unknown;
    try {
      applyWorkflowTransition(db, 'gt-wf-c3', 'cancel');
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof GovError && (threw as GovError).code === 'E_REQUEST_INVALID');
  } finally {
    db.close();
  }
});

test('DECLARED 缺省读取 + engineering 任务读写均拒绝', () => {
  const db = openMigratedMemoryDb();
  insertRunTask(db, 'gt-wf-d1', 'experiment');
  insertTask(db, 'gt-wf-eng');
  try {
    assert.deepEqual(readWorkflowStatus(db, 'gt-wf-d1'), {
      taskId: 'gt-wf-d1',
      workType: 'experiment',
      status: 'DECLARED',
    });
    let threw: unknown;
    try {
      readWorkflowStatus(db, 'gt-wf-eng');
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof GovError && (threw as GovError).code === 'E_REQUEST_INVALID');
    threw = undefined;
    try {
      applyWorkflowTransition(db, 'gt-wf-eng', 'start');
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof GovError && (threw as GovError).code === 'E_REQUEST_INVALID');
    threw = undefined;
    try {
      applyWorkflowTransition(db, 'gt-none', 'start');
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof GovError && (threw as GovError).code === 'E_NOT_FOUND');
  } finally {
    db.close();
  }
});

test('非法迁移零残留：状态行与事件均不变', () => {
  const db: DatabaseSync = openMigratedMemoryDb();
  insertRunTask(db, 'gt-wf-z1', 'research');
  try {
    applyWorkflowTransition(db, 'gt-wf-z1', 'start');
    const statusBefore = String(db.prepare('SELECT status, updated_at FROM workflow_states WHERE task_id = ?').get('gt-wf-z1')?.status);
    const eventsBefore = db.prepare('SELECT COUNT(*) AS c FROM events').get()?.c;
    expectTransitionInvalid(() => applyWorkflowTransition(db, 'gt-wf-z1', 'review_accept'));
    assert.equal(
      String(db.prepare('SELECT status FROM workflow_states WHERE task_id = ?').get('gt-wf-z1')?.status),
      statusBefore,
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM events').get()?.c, eventsBefore);
  } finally {
    db.close();
  }
});
