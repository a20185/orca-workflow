/**
 * 工作流状态服务（P1.2）：research/experiment 任务的按类型状态机落库、
 * 四类不可改写证据、操作员豁免与 NOT_READY 门槛。
 *
 * 边界：
 * - 状态机迁移表（state/workflow-profiles.ts）是唯一真源；本层只做落库、
 *   门槛与审计事件，不发明边；
 * - `NOT_READY`：终审接受（review_accept → DONE/DECIDED）要求现行证据齐备
 *   （研究需 decision；实验需 run-receipt + metric + decision，均为未被修正
 *   的现行记录）。不齐备时拒绝（E_REQUEST_INVALID，message 以 NOT_READY 起
 *   头），唯一继续路径是先记录操作员豁免（操作者/理由/时间三要素齐一不可）；
 * - 证据只增不改：表无 UPDATE 路径；修正以新记录追加并引用旧记录，被修正
 *   记录退出「现行集」。终态（DONE/DECIDED/CANCELLED）冻结证据追加；
 * - 到达业务终态时发 cleanup_intent（reason=workflow_terminal），完成/取消
 *   均经 archive+cleanup；PARKED 不发（恢复需要资源在位）。工作流终态不经
 *   MERGED——认领结算与清理门控按工作流终态判定（见 cleanup.ts）；
 * - cancel 同步驱动任务状态机（DECLARED/ACTIVE → CANCELLED，既有合法边；
 *   任务已在其他终态则跳过），避免业务取消后任务行永久停留 ACTIVE；
 * - 本服务零外部调用：不自动重试任何不确定外部结果（结构性满足）。
 */
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { GovError } from '../domain/errors.ts';
import {
  parseWorkflowEvidence,
  WORKFLOW_EVIDENCE_KINDS,
  type WorkflowEvidenceKind,
  type WorkflowEvidenceRecord,
} from '../domain/evidence.ts';
import {
  isWorkflowTerminal,
  resolveWorkflowTransition,
  workflowMachineFor,
  WORKFLOW_TERMINAL_STATUSES,
  type WorkflowEvent,
  type WorkflowStatus,
} from '../state/workflow-profiles.ts';
import { withTransaction } from '../db/database.ts';
import { applyTaskTransition } from '../state/task-machine.ts';
import { CLEANUP_INTENT_EVENT_TYPE, recordTaskEvent, sha256Hex } from './submissions.ts';
import { readTaskWorkType } from './tasks.ts';

/** 工作流事件在 events 表的 type 前缀（避免与任务事件 cancel 等撞名）。 */
export const WORKFLOW_EVENT_PREFIX = 'wf_';

/** 终审接受门槛名（豁免按 gate 关联；新增门槛在此登记）。 */
export const REVIEW_ACCEPT_GATE = 'review_accept';

export const KNOWN_WORKFLOW_GATES = [REVIEW_ACCEPT_GATE] as const;
export type WorkflowGate = (typeof KNOWN_WORKFLOW_GATES)[number];

export const WORKFLOW_EVENT_TYPES = {
  evidenceAppended: 'wf_evidence_appended',
  operatorExemption: 'wf_operator_exemption',
} as const;

/** 终审接受所需的现行证据类别（按 workType）。 */
const REQUIRED_KINDS_BY_TYPE: Readonly<Record<'research' | 'experiment', readonly WorkflowEvidenceKind[]>> = {
  research: ['decision'],
  experiment: ['run-receipt', 'metric', 'decision'],
};

export interface WorkflowStatusView {
  readonly taskId: string;
  readonly workType: 'research' | 'experiment';
  readonly status: WorkflowStatus;
}

/**
 * 读取当前工作流状态：无行即 DECLARED（任务声明后、首个工作流事件前）。
 * engineering 任务拒绝（E_REQUEST_INVALID）——工作流机只属 research/experiment。
 */
export function readWorkflowStatus(db: DatabaseSync, taskId: string): WorkflowStatusView {
  const workType = readTaskWorkType(db, taskId);
  if (workType === 'engineering') {
    throw new GovError('E_REQUEST_INVALID', `engineering 任务无工作流状态: ${taskId}`);
  }
  const row = db.prepare('SELECT status FROM workflow_states WHERE task_id = ?').get(taskId);
  return {
    taskId,
    workType,
    status: row === undefined ? 'DECLARED' : (String(row.status) as WorkflowStatus),
  };
}

export interface WorkflowTransitionMeta {
  /** 触发者（会话/令牌身份），仅随事件记录。 */
  readonly actor?: string;
  /** 附加载荷（如预算事实、退回理由），合并进事件 payload。 */
  readonly payload?: unknown;
}

export interface WorkflowTransitionResult {
  readonly workType: 'research' | 'experiment';
  readonly from: WorkflowStatus;
  readonly to: WorkflowStatus;
  readonly eventSeq: number;
  /** 本次越过 NOT_READY 门槛所用的豁免（未用豁免即 undefined）。 */
  readonly exemptionId?: string;
}

/** 工作流事件落 events 表的 type（wf_<event>）。 */
export function workflowEventType(event: WorkflowEvent): string {
  return `${WORKFLOW_EVENT_PREFIX}${event}`;
}

interface ReadinessOutcome {
  readonly missingKinds: readonly WorkflowEvidenceKind[];
  readonly exemptionId?: string;
}

/**
 * 终审门槛：缺现行证据即 NOT_READY；有豁免则放行并回传豁免 id 留痕。
 * 其余事件无门槛（豁免机制按 gate 泛化，当前唯一门槛是 review_accept）。
 */
function checkReadiness(db: DatabaseSync, taskId: string, event: WorkflowEvent): ReadinessOutcome {
  if (event !== REVIEW_ACCEPT_GATE) {
    return { missingKinds: [] };
  }
  const { workType } = readWorkflowStatus(db, taskId);
  const currentKinds = new Set(currentEvidenceKinds(db, taskId));
  const missingKinds = REQUIRED_KINDS_BY_TYPE[workType].filter((kind) => !currentKinds.has(kind));
  if (missingKinds.length === 0) {
    return { missingKinds: [] };
  }
  const exemption = db
    .prepare('SELECT exemption_id FROM operator_exemptions WHERE task_id = ? AND gate = ? ORDER BY rowid DESC LIMIT 1')
    .get(taskId, REVIEW_ACCEPT_GATE);
  if (exemption !== undefined) {
    return { missingKinds, exemptionId: String(exemption.exemption_id) };
  }
  throw new GovError(
    'E_REQUEST_INVALID',
    `NOT_READY: 终审接受缺少现行证据 ${missingKinds.join('/')}(workType=${workType}); 未记录操作员豁免不得继续: ${taskId}`,
  );
}

/** cancel 联动任务状态机：工程终态跳过（幂等），DECLARED/ACTIVE 走既有 cancel 边。 */
function driveTaskCancel(db: DatabaseSync, taskId: string, actor: string | undefined): void {
  const row = db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId);
  if (row === undefined) {
    throw new GovError('E_NOT_FOUND', `任务不存在: ${taskId}`);
  }
  const status = String(row.status);
  if (['COMPLETED', 'FAILED', 'CANCELLED', 'SUPERSEDED'].includes(status)) {
    return;
  }
  if (status === 'DECLARED' || status === 'ACTIVE') {
    applyTaskTransition(db, taskId, 'cancel', actor === undefined ? {} : { actor });
    return;
  }
  throw new GovError(
    'E_REQUEST_INVALID',
    `任务状态 ${status} 不可取消(工作流 cancel 联动被拒): ${taskId}`,
  );
}

/**
 * 校验并执行一次工作流迁移：合法则单事务翻转 workflow_states 行（首事件建行）
 * 并记录 wf_<event> 事件；到达业务终态同事务发 cleanup_intent(workflow_terminal)。
 * 非法组合（未知事件、engineering 任务、状态无出边）抛 E_TRANSITION_INVALID；
 * 终审门槛不满足抛 NOT_READY（E_REQUEST_INVALID），除非已记录操作员豁免。
 */
export function applyWorkflowTransition(
  db: DatabaseSync,
  taskId: string,
  event: WorkflowEvent,
  meta: WorkflowTransitionMeta = {},
): WorkflowTransitionResult {
  const actor = meta.actor ?? 'workflow';
  const workType = readTaskWorkType(db, taskId);
  const machine = workflowMachineFor(workType);
  const row = db.prepare('SELECT status FROM workflow_states WHERE task_id = ?').get(taskId);
  const from = (row === undefined ? 'DECLARED' : String(row.status)) as WorkflowStatus;
  const to = resolveWorkflowTransition(machine, from, event);

  const readiness = checkReadiness(db, taskId, event);
  if (event === 'cancel') {
    driveTaskCancel(db, taskId, meta.actor);
  }

  const payload = {
    workType: machine.workType,
    from,
    to,
    ...(readiness.exemptionId !== undefined ? { exemptionId: readiness.exemptionId } : {}),
    ...(meta.payload === undefined ? {} : { detail: meta.payload }),
  };

  return withTransaction(db, (tx) => {
    const now = new Date().toISOString();
    if (row === undefined) {
      tx.prepare(
        'INSERT INTO workflow_states (task_id, work_type, status, updated_at) VALUES (?, ?, ?, ?)',
      ).run(taskId, workType, to, now);
    } else {
      tx.prepare('UPDATE workflow_states SET status = ?, updated_at = ? WHERE task_id = ?').run(
        to,
        now,
        taskId,
      );
    }
    const payloadJson = JSON.stringify(payload);
    const inserted = tx
      .prepare(
        'INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(taskId, workflowEventType(event), actor, payloadJson, sha256Hex(payloadJson), now);
    if ((WORKFLOW_TERMINAL_STATUSES as readonly string[]).includes(to)) {
      // 完成/取消均经 archive+cleanup（archive 由清理执行侧前置，见 cleanup.ts）；
      // PARKED 不发意图——恢复路径需要 runRoot 等资源在位。
      recordTaskEvent(tx, taskId, CLEANUP_INTENT_EVENT_TYPE, actor, {
        reason: 'workflow_terminal',
        workflow: { workType, from, to },
      });
    }
    return {
      workType: machine.workType,
      from,
      to,
      eventSeq: Number(inserted.lastInsertRowid),
      ...(readiness.exemptionId !== undefined ? { exemptionId: readiness.exemptionId } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// 证据（只增不改）
// ---------------------------------------------------------------------------

export const WORKFLOW_EVIDENCE_PREFIX = 'gwe_';

export interface WorkflowEvidenceRow {
  readonly evidenceId: string;
  readonly taskId: string;
  readonly kind: WorkflowEvidenceKind;
  readonly record: WorkflowEvidenceRecord;
  readonly correctsEvidenceId: string | null;
  readonly recordedBy: string;
  readonly recordedAt: string;
}

function rowToEvidence(row: Record<string, unknown>): WorkflowEvidenceRow {
  return {
    evidenceId: String(row.evidence_id),
    taskId: String(row.task_id),
    kind: String(row.kind) as WorkflowEvidenceKind,
    record: JSON.parse(String(row.payload_json)) as WorkflowEvidenceRecord,
    correctsEvidenceId:
      row.corrects_evidence_id === null || row.corrects_evidence_id === undefined
        ? null
        : String(row.corrects_evidence_id),
    recordedBy: String(row.recorded_by),
    recordedAt: String(row.recorded_at),
  };
}

export interface WorkflowEvidenceView {
  /** 全量历史（含被修正记录），按追加顺序。 */
  readonly history: readonly WorkflowEvidenceRow[];
  /** 现行集：未被任何记录修正的记录。 */
  readonly current: readonly WorkflowEvidenceRow[];
}

export function listWorkflowEvidence(db: DatabaseSync, taskId: string): WorkflowEvidenceView {
  const rows = db
    .prepare(
      'SELECT evidence_id, task_id, kind, payload_json, corrects_evidence_id, recorded_by, recorded_at FROM workflow_evidence WHERE task_id = ? ORDER BY rowid ASC',
    )
    .all(taskId)
    .map((row) => rowToEvidence(row as Record<string, unknown>));
  const corrected = new Set(
    rows.map((row) => row.correctsEvidenceId).filter((id): id is string => id !== null),
  );
  return { history: rows, current: rows.filter((row) => !corrected.has(row.evidenceId)) };
}

function currentEvidenceKinds(db: DatabaseSync, taskId: string): readonly WorkflowEvidenceKind[] {
  return listWorkflowEvidence(db, taskId).current.map((row) => row.kind);
}

export interface AppendWorkflowEvidenceResult extends WorkflowEvidenceRow {}

/**
 * 追加一条证据（不可改写：只 INSERT）。修正（correctsEvidenceId）要求目标
 * 存在、同任务、同类别且尚未被修正（修正链只能沿链尾延伸）。终态冻结追加。
 */
export function appendWorkflowEvidence(
  db: DatabaseSync,
  taskId: string,
  input: unknown,
  actor: string,
): AppendWorkflowEvidenceResult {
  const workType = readTaskWorkType(db, taskId);
  if (workType === 'engineering') {
    throw new GovError('E_REQUEST_INVALID', `engineering 任务不适用工作流证据: ${taskId}`);
  }
  const record = parseWorkflowEvidence(input);
  const { status } = readWorkflowStatus(db, taskId);
  if (isWorkflowTerminal(status)) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `工作流终态 ${status} 冻结证据追加(修正以新记录追加也不再受理): ${taskId}`,
    );
  }

  const evidenceId = WORKFLOW_EVIDENCE_PREFIX + randomBytes(12).toString('base64url');
  const recordedAt = new Date().toISOString();

  withTransaction(db, (tx) => {
    if (record.correctsEvidenceId !== undefined) {
      const target = tx
        .prepare('SELECT task_id, kind FROM workflow_evidence WHERE evidence_id = ?')
        .get(record.correctsEvidenceId);
      if (target === undefined) {
        throw new GovError('E_REQUEST_INVALID', `被修正证据不存在: ${record.correctsEvidenceId}`);
      }
      if (String(target.task_id) !== taskId) {
        throw new GovError('E_REQUEST_INVALID', `被修正证据不属于本任务: ${record.correctsEvidenceId}`);
      }
      if (String(target.kind) !== record.kind) {
        throw new GovError(
          'E_REQUEST_INVALID',
          `修正必须同类别(目标 ${String(target.kind)}, 新记录 ${record.kind}): ${record.correctsEvidenceId}`,
        );
      }
      const alreadyCorrected = tx
        .prepare('SELECT 1 AS hit FROM workflow_evidence WHERE corrects_evidence_id = ? LIMIT 1')
        .get(record.correctsEvidenceId);
      if (alreadyCorrected !== undefined) {
        throw new GovError(
          'E_REQUEST_INVALID',
          `被修正证据已有修正记录(沿链尾追加, 不得重复修正): ${record.correctsEvidenceId}`,
        );
      }
    }
    tx.prepare(
      `INSERT INTO workflow_evidence
         (evidence_id, task_id, kind, payload_json, corrects_evidence_id, recorded_by, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      evidenceId,
      taskId,
      record.kind,
      JSON.stringify(record),
      record.correctsEvidenceId ?? null,
      actor,
      recordedAt,
    );
    recordTaskEvent(tx, taskId, WORKFLOW_EVENT_TYPES.evidenceAppended, actor, {
      evidenceId,
      kind: record.kind,
      correctsEvidenceId: record.correctsEvidenceId ?? null,
    });
  });

  return {
    evidenceId,
    taskId,
    kind: record.kind,
    record,
    correctsEvidenceId: record.correctsEvidenceId ?? null,
    recordedBy: actor,
    recordedAt,
  };
}

// ---------------------------------------------------------------------------
// 操作员豁免（操作者、理由、时间三要素）
// ---------------------------------------------------------------------------

export const OPERATOR_EXEMPTION_PREFIX = 'gox_';

export interface OperatorExemptionRecord {
  readonly exemptionId: string;
  readonly taskId: string;
  readonly gate: WorkflowGate;
  readonly operator: string;
  readonly reason: string;
  readonly exemptedAt: string;
}

export function listOperatorExemptions(db: DatabaseSync, taskId: string): readonly OperatorExemptionRecord[] {
  return db
    .prepare(
      'SELECT exemption_id, task_id, gate, operator, reason, exempted_at FROM operator_exemptions WHERE task_id = ? ORDER BY rowid ASC',
    )
    .all(taskId)
    .map((row) => ({
      exemptionId: String(row.exemption_id),
      taskId: String(row.task_id),
      gate: String(row.gate) as WorkflowGate,
      operator: String(row.operator),
      reason: String(row.reason),
      exemptedAt: String(row.exempted_at),
    }));
}

export function hasOperatorExemption(db: DatabaseSync, taskId: string, gate: WorkflowGate): boolean {
  return (
    db
      .prepare('SELECT 1 AS hit FROM operator_exemptions WHERE task_id = ? AND gate = ? LIMIT 1')
      .get(taskId, gate) !== undefined
  );
}

/**
 * 记录操作员豁免：gate 必须是已知门槛，operator/reason 三要素缺失即拒；
 * 终态任务无「继续」可言，拒绝豁免。豁免只放行门槛，不改变迁移边合法性。
 */
export function recordOperatorExemption(
  db: DatabaseSync,
  taskId: string,
  input: { readonly gate: string; readonly operator: string; readonly reason: string },
): OperatorExemptionRecord {
  const workType = readTaskWorkType(db, taskId);
  if (workType === 'engineering') {
    throw new GovError('E_REQUEST_INVALID', `engineering 任务不适用工作流豁免: ${taskId}`);
  }
  if (!(KNOWN_WORKFLOW_GATES as readonly string[]).includes(input.gate)) {
    throw new GovError('E_REQUEST_INVALID', `未知豁免门槛(已知 ${KNOWN_WORKFLOW_GATES.join('/')}): ${input.gate}`);
  }
  if (input.operator.trim().length === 0) {
    throw new GovError('E_REQUEST_INVALID', '操作员豁免必须记录操作者(不得为空)');
  }
  if (input.reason.trim().length === 0) {
    throw new GovError('E_REQUEST_INVALID', '操作员豁免必须记录理由(不得为空)');
  }
  const { status } = readWorkflowStatus(db, taskId);
  if (isWorkflowTerminal(status)) {
    throw new GovError('E_REQUEST_INVALID', `工作流终态 ${status} 无可继续路径, 豁免无意义: ${taskId}`);
  }

  const exemptionId = OPERATOR_EXEMPTION_PREFIX + randomBytes(12).toString('base64url');
  const exemptedAt = new Date().toISOString();
  withTransaction(db, (tx) => {
    tx.prepare(
      `INSERT INTO operator_exemptions
         (exemption_id, task_id, gate, operator, reason, exempted_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(exemptionId, taskId, input.gate, input.operator, input.reason, exemptedAt);
    recordTaskEvent(tx, taskId, WORKFLOW_EVENT_TYPES.operatorExemption, input.operator, {
      exemptionId,
      gate: input.gate,
      reason: input.reason,
    });
  });
  return {
    exemptionId,
    taskId,
    gate: input.gate as WorkflowGate,
    operator: input.operator,
    reason: input.reason,
    exemptedAt,
  };
}
