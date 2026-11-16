/**
 * P1.2 工作流证据与操作员豁免单测：
 * - 四类证据（source/run-receipt/metric/decision）合法形状与拒绝形状；
 * - 不可改写：只增不改，修正以新记录追加并引用旧记录（同任务/同类别/链尾），
 *   被修正记录退出现行集；终态冻结追加；
 * - NOT_READY 门槛：终审接受缺现行证据拒绝，未记录操作员豁免不得继续；豁免
 *   记录操作者/理由/时间三要素；
 * - 非工程任务不得进入工程管线（loadDeclaredSpec 结构门 = confirmMerge 前置）。
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { GovError } from '../../../src/domain/errors.ts';
import { parseWorkflowEvidence } from '../../../src/domain/evidence.ts';
import { asEngineeringSpec } from '../../../src/domain/workflow-spec.ts';
import {
  appendWorkflowEvidence,
  applyWorkflowTransition,
  hasOperatorExemption,
  listOperatorExemptions,
  listWorkflowEvidence,
  recordOperatorExemption,
} from '../../../src/services/workflow-state.ts';
import { insertRunTask, insertTask, openMigratedMemoryDb } from './testing.ts';

function expectRequestInvalid(fn: () => unknown, needle?: string): void {
  let threw: unknown;
  try {
    fn();
  } catch (err) {
    threw = err;
  }
  assert.ok(threw instanceof GovError, `预期 GovError，实际: ${String(threw)}`);
  assert.equal((threw as GovError).code, 'E_REQUEST_INVALID');
  if (needle !== undefined) {
    assert.ok(threw.message.includes(needle), `message 不含 "${needle}": ${(threw as GovError).message}`);
  }
}

/** 走到研究终审前的库（DECISION_REVIEW）。 */
function researchAtDecisionReview(db: DatabaseSync, taskId = 'gt-ev-r1'): string {
  insertRunTask(db, taskId, 'research');
  applyWorkflowTransition(db, taskId, 'start');
  applyWorkflowTransition(db, taskId, 'advance');
  applyWorkflowTransition(db, taskId, 'advance');
  return taskId;
}

// ---------------------------------------------------------------------------
// 域层：四类形状
// ---------------------------------------------------------------------------

test('四类证据合法解析；未知类别/未知字段/坏 hash/缺必填均拒', () => {
  assert.equal(
    parseWorkflowEvidence({ kind: 'source', summary: '官方指南', uri: 'https://example.com/a' }).kind,
    'source',
  );
  assert.equal(
    parseWorkflowEvidence({
      kind: 'run-receipt',
      summary: '第 3 次运行',
      runId: 'run-3',
      outcome: 'completed',
      exitCode: 0,
    }).kind,
    'run-receipt',
  );
  assert.equal(parseWorkflowEvidence({ kind: 'metric', summary: '通过数', name: 'pass_count', value: 42, unit: '个' }).kind, 'metric');
  assert.equal(parseWorkflowEvidence({ kind: 'decision', summary: '结论：维持基线', decidedBy: '评审会' }).kind, 'decision');

  expectRequestInvalid(() => parseWorkflowEvidence({ kind: 'intuition', summary: '直觉' }), '校验失败');
  expectRequestInvalid(() => parseWorkflowEvidence({ kind: 'source', summary: 'x', extra: 1 }), '校验失败');
  expectRequestInvalid(() => parseWorkflowEvidence({ kind: 'source', summary: 'x', contentHash: 'ZZ' }), '校验失败');
  expectRequestInvalid(() => parseWorkflowEvidence({ kind: 'run-receipt', summary: 'x', runId: 'r' }), '校验失败');
  expectRequestInvalid(() => parseWorkflowEvidence({ kind: 'metric', summary: 'x', name: 'n' }), '校验失败');
  expectRequestInvalid(() => parseWorkflowEvidence({ kind: 'decision', summary: '' }), '校验失败');
});

// ---------------------------------------------------------------------------
// 服务层：追加 / 修正 / 冻结
// ---------------------------------------------------------------------------

test('证据追加落行 + 事件；修正引用旧记录，被修正记录退出现行集', () => {
  const db = openMigratedMemoryDb();
  try {
    const taskId = researchAtDecisionReview(db);
    const first = appendWorkflowEvidence(
      db,
      taskId,
      { kind: 'source', summary: '来源 v1', uri: 'https://example.com' },
      'exec-session',
    );
    assert.ok(first.evidenceId.startsWith('gwe_'));
    assert.equal(first.recordedBy, 'exec-session');
    assert.ok(first.recordedAt.length > 0);

    // 修正：新记录追加并引用旧记录；同任务同类别。
    const correction = appendWorkflowEvidence(
      db,
      taskId,
      { kind: 'source', summary: '来源 v2（修正 v1 转写错误）', correctsEvidenceId: first.evidenceId },
      'exec-session',
    );
    const view = listWorkflowEvidence(db, taskId);
    assert.equal(view.history.length, 2);
    assert.deepEqual(
      view.current.map((row) => row.evidenceId),
      [correction.evidenceId],
      '被修正记录退出现行集',
    );

    // 重复修正同一记录 → 拒（沿链尾追加）；链尾再修可。
    expectRequestInvalid(
      () => appendWorkflowEvidence(db, taskId, { kind: 'source', summary: '再来一次', correctsEvidenceId: first.evidenceId }, 's'),
      '不得重复修正',
    );
    appendWorkflowEvidence(db, taskId, { kind: 'source', summary: 'v3', correctsEvidenceId: correction.evidenceId }, 's');

    // 跨类别修正 → 拒。
    const decision = appendWorkflowEvidence(db, taskId, { kind: 'decision', summary: '结论' }, 's');
    expectRequestInvalid(
      () => appendWorkflowEvidence(db, taskId, { kind: 'source', summary: 'x', correctsEvidenceId: decision.evidenceId }, 's'),
      '同类别',
    );

    // 跨任务 / 不存在目标 → 拒。
    insertRunTask(db, 'gt-ev-other', 'research');
    expectRequestInvalid(
      () => appendWorkflowEvidence(db, 'gt-ev-other', { kind: 'source', summary: 'x', correctsEvidenceId: first.evidenceId }, 's'),
      '不属于本任务',
    );
    expectRequestInvalid(
      () => appendWorkflowEvidence(db, taskId, { kind: 'source', summary: 'x', correctsEvidenceId: 'gwe_none' }, 's'),
      '不存在',
    );

    // 事件留痕（追加类审计流）。
    const events = db
      .prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'wf_evidence_appended'")
      .get(taskId)?.c;
    assert.equal(Number(events), 4);
  } finally {
    db.close();
  }
});

test('终态冻结证据追加（DONE/DECIDED/CANCELLED）', () => {
  const db = openMigratedMemoryDb();
  try {
    const taskId = researchAtDecisionReview(db, 'gt-ev-frozen');
    appendWorkflowEvidence(db, taskId, { kind: 'decision', summary: '结论' }, 's');
    applyWorkflowTransition(db, taskId, 'review_accept');
    expectRequestInvalid(
      () => appendWorkflowEvidence(db, taskId, { kind: 'source', summary: '补录' }, 's'),
      '冻结',
    );
  } finally {
    db.close();
  }
});

test('engineering 任务不适用工作流证据', () => {
  const db = openMigratedMemoryDb();
  try {
    insertTask(db, 'gt-ev-eng');
    expectRequestInvalid(() => appendWorkflowEvidence(db, 'gt-ev-eng', { kind: 'decision', summary: 'x' }, 's'));
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// NOT_READY 门槛 + 操作员豁免
// ---------------------------------------------------------------------------

test('研究终审缺 decision 证据 → NOT_READY；记录豁免后放行并留痕', () => {
  const db = openMigratedMemoryDb();
  try {
    const taskId = researchAtDecisionReview(db, 'gt-ev-gate');
    let threw: unknown;
    try {
      applyWorkflowTransition(db, taskId, 'review_accept');
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof GovError);
    assert.equal((threw as GovError).code, 'E_REQUEST_INVALID');
    assert.ok((threw as GovError).message.startsWith('NOT_READY'), `应带 NOT_READY 前缀: ${(threw as GovError).message}`);
    assert.equal(readStatus(db, taskId), 'DECISION_REVIEW', '拒绝后状态不变');

    // 豁免三要素：缺操作者/缺理由/未知门槛都拒。
    expectRequestInvalid(() => recordOperatorExemption(db, taskId, { gate: 'review_accept', operator: '  ', reason: 'r' }), '操作者');
    expectRequestInvalid(() => recordOperatorExemption(db, taskId, { gate: 'review_accept', operator: 'op', reason: '' }), '理由');
    expectRequestInvalid(() => recordOperatorExemption(db, taskId, { gate: 'merge_gate', operator: 'op', reason: 'r' }), '未知豁免门槛');

    const exemption = recordOperatorExemption(db, taskId, {
      gate: 'review_accept',
      operator: 'op-alice',
      reason: '决策证据由线下会议纪要承载，允许终审',
    });
    assert.ok(exemption.exemptionId.startsWith('gox_'));
    assert.ok(hasOperatorExemption(db, taskId, 'review_accept'));

    // 豁免放行：迁移成功，事件携带豁免 id。
    const result = applyWorkflowTransition(db, taskId, 'review_accept');
    assert.equal(result.to, 'DONE');
    assert.equal(result.exemptionId, exemption.exemptionId);

    // 豁免留痕：操作者/理由/时间三要素可查。
    const records = listOperatorExemptions(db, taskId);
    assert.equal(records.length, 1);
    assert.equal(records[0]?.operator, 'op-alice');
    assert.equal(records[0]?.reason, '决策证据由线下会议纪要承载，允许终审');
    assert.ok((records[0]?.exemptedAt ?? '').length > 0);
    // 终态后豁免无意义（无可继续路径）。
    expectRequestInvalid(() => recordOperatorExemption(db, taskId, { gate: 'review_accept', operator: 'op', reason: 'r' }), '终态');
  } finally {
    db.close();
  }
});

test('实验终审需 run-receipt + metric + decision 三类现行证据；补齐后免豁免放行', () => {
  const db = openMigratedMemoryDb();
  try {
    insertRunTask(db, 'gt-ev-exp', 'experiment');
    applyWorkflowTransition(db, 'gt-ev-exp', 'start');
    applyWorkflowTransition(db, 'gt-ev-exp', 'advance');
    applyWorkflowTransition(db, 'gt-ev-exp', 'advance');
    applyWorkflowTransition(db, 'gt-ev-exp', 'advance'); // → REPORT_REVIEW

    let message = '';
    try {
      applyWorkflowTransition(db, 'gt-ev-exp', 'review_accept');
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    assert.ok(message.startsWith('NOT_READY'));
    assert.ok(message.includes('run-receipt'), `缺类清单应含 run-receipt: ${message}`);
    assert.ok(message.includes('metric'));
    assert.ok(message.includes('decision'));

    appendWorkflowEvidence(db, 'gt-ev-exp', { kind: 'run-receipt', summary: 'run-1', runId: 'run-1', outcome: 'completed' }, 's');
    appendWorkflowEvidence(db, 'gt-ev-exp', { kind: 'metric', summary: 'm', name: 'pass', value: 3 }, 's');
    // 只补两类仍缺 decision。
    try {
      applyWorkflowTransition(db, 'gt-ev-exp', 'review_accept');
      assert.fail('应仍 NOT_READY');
    } catch (err) {
      assert.ok((err as Error).message.includes('decision'));
    }
    appendWorkflowEvidence(db, 'gt-ev-exp', { kind: 'decision', summary: '实验结论' }, 's');
    const result = applyWorkflowTransition(db, 'gt-ev-exp', 'review_accept');
    assert.equal(result.to, 'DECIDED');
    assert.equal(result.exemptionId, undefined, '证据齐备不经豁免');
  } finally {
    db.close();
  }
});

test('门槛按现行集口径：修正链尾记录即现行 decision，草稿不影响判定', () => {
  const db = openMigratedMemoryDb();
  try {
    const taskId = researchAtDecisionReview(db, 'gt-ev-cur');
    const draft = appendWorkflowEvidence(db, taskId, { kind: 'decision', summary: '草稿结论（未定稿）' }, 's');
    // 修正为定稿结论：现行 decision = 链尾记录。
    appendWorkflowEvidence(db, taskId, { kind: 'decision', summary: '定稿：采用方案 A', correctsEvidenceId: draft.evidenceId }, 's');
    const current = listWorkflowEvidence(db, taskId).current;
    assert.equal(current.length, 1);
    assert.equal(current[0]?.record.summary, '定稿：采用方案 A');
    const result = applyWorkflowTransition(db, taskId, 'review_accept');
    assert.equal(result.to, 'DONE');
  } finally {
    db.close();
  }
});

test('非工程终态不得进入 confirmMerge：工程视图读取在 run 任务上即拒（结构门）', () => {
  // claims/merges 管线（含 confirmMerge 第一步）经 loadDeclaredSpec→
  // asEngineeringSpec 读工程视图——research/experiment 任务在该入口被拒，
  // 实验/研究终态结构上不可能进入合并链。
  expectRequestInvalid(
    () => asEngineeringSpec({ schemaVersion: 2, workType: 'research', taskId: 'gt-x' } as never),
    '只适用于工程',
  );
  expectRequestInvalid(
    () => asEngineeringSpec({ schemaVersion: 2, workType: 'experiment', taskId: 'gt-x' } as never),
    '只适用于工程',
  );
});

function readStatus(db: DatabaseSync, taskId: string): string {
  return String(db.prepare('SELECT status FROM workflow_states WHERE task_id = ?').get(taskId)?.status);
}
