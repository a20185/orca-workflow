/**
 * 工程风险分级评审门（P2.3，简报 §P2.3 / codex-double-gate 证据）。
 *
 * 评审路径只由 v2 engineering 的 riskLevel 决定，风险覆盖复杂度：
 * - low：一次实现后终审（既有 reviews 路径逐字保持，无实现前规格回执要求）；
 * - medium：必须先规格评审（READY）再实现评审（既有 submission 评审）；
 * - high：规格评审 → 实现评审 → 独立总审三段链，总审身份与规格评审、实现
 *   评审相互独立（不同会话/身份，不可自我签核）。
 * - v1 engineering 与 research/experiment 不新增任何工程规格门（accept/写权限
 *   与工作流路径逐字保持）。
 *
 * 边界：
 * - 规格评审不依赖已有 submission——在实现前对任务书本身评审，以任务事件
 *   （spec_review_recorded）为持久真源，不占 reviews 表（其前提是 submission）；
 * - accept 授权门只落在 claims.ts 的工程写权限切换之前：规格评审 NOT-READY 或
 *   缺失且无操作员豁免时不得调用 setWritable（豁免三要素落 P1.2 的
 *   operator_exemptions 表，gate=spec_review，与工作流豁免同表同事件流）；
 * - 独立总审门落在 merges.ts 的快进合并之前，且总审回执绑定被审提交
 *   （reviewed_commit_id）——重审换提交后旧总审不再有效；
 * - 评审不替代测试；合并后不自动部署（deployment_decision_pending 事件 + 状态
 *   摘要提示人工决定，见 merges.ts / status.ts）；
 * - 本服务零外部调用：纯库读写，编排层直调（与 onMergeReady 同口径，不经
 *   §9.1 动作面）。
 */
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { GovConfig } from '../config.ts';
import { GovError } from '../domain/errors.ts';
import type { RiskLevel } from '../domain/workflow-spec.ts';
import { RISK_LEVELS } from '../domain/workflow-spec.ts';
import { withTransaction } from '../db/database.ts';
import { loadDeclaredSpecAny, readTaskWorkType } from './tasks.ts';
import { recordTaskEvent, sha256Hex } from './submissions.ts';
import { OPERATOR_EXEMPTION_PREFIX, WORKFLOW_EVENT_TYPES } from './workflow-state.ts';

/** 门槛名（operator_exemptions.gate 值）：v2 engineering medium/high 的实现前规格门。 */
export const SPEC_REVIEW_GATE = 'spec_review';

/** 评审门审计事件（events 表自由 type）。 */
export const REVIEW_GATE_EVENT_TYPES = {
  specReview: 'spec_review_recorded',
  finalReview: 'final_review_recorded',
  deploymentPending: 'deployment_decision_pending',
} as const;

export type SpecReviewVerdict = 'READY' | 'NOT_READY';

/**
 * 任务的工程评审档位：v2 engineering 返回任务书 riskLevel；v1 engineering 与
 * research/experiment 返回 null（无工程评审门——复杂度 complexity 不参与分档）。
 */
export function engineeringRiskTier(
  db: DatabaseSync,
  taskId: string,
  config: GovConfig,
): RiskLevel | null {
  if (readTaskWorkType(db, taskId) !== 'engineering') {
    return null;
  }
  const spec = loadDeclaredSpecAny(db, taskId, config);
  const risk = spec.schemaVersion === 2 && spec.workType === 'engineering' ? spec.riskLevel : undefined;
  // schema 层 riskLevel 是宽松 string（parse 期才收窄），这里显式核档——读取面
  // 不裸信声明事件里的自由值。
  return risk !== undefined && (RISK_LEVELS as readonly string[]).includes(risk) ? (risk as RiskLevel) : null;
}

/** 档位需要实现前规格门（v2 engineering medium/high）。 */
function requiresSpecGate(tier: RiskLevel | null): boolean {
  return tier === 'medium' || tier === 'high';
}

function requireTaskExists(db: DatabaseSync, taskId: string): void {
  if (db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(taskId) === undefined) {
    throw new GovError('E_NOT_FOUND', `任务不存在: ${taskId}`);
  }
}

function requireTaskStatus(db: DatabaseSync, taskId: string, allowed: readonly string[], what: string): string {
  const status = String(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status);
  if (!allowed.includes(status)) {
    throw new GovError('E_REQUEST_INVALID', `${what} 在任务状态 ${status} 不可用(允许 ${allowed.join('/')}): ${taskId}`);
  }
  return status;
}

// ---------------------------------------------------------------------------
// 规格评审（实现前，不依赖 submission）
// ---------------------------------------------------------------------------

export interface SpecReviewView {
  readonly taskId: string;
  readonly verdict: SpecReviewVerdict;
  readonly reviewer: string;
  readonly reportRef: string;
  readonly recordedAt: string;
  readonly eventSeq: number;
}

function parseSpecReviewPayload(payload: unknown): {
  readonly verdict?: unknown;
  readonly reviewer?: unknown;
  readonly reportRef?: unknown;
} {
  try {
    return (JSON.parse(String(payload)) ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** 最新一条规格评审（无则 null）；损坏事件行跳过。 */
export function latestSpecReview(db: DatabaseSync, taskId: string): SpecReviewView | null {
  const rows = db
    .prepare('SELECT seq, actor, payload_json, created_at FROM events WHERE task_id = ? AND type = ? ORDER BY seq DESC')
    .all(taskId, REVIEW_GATE_EVENT_TYPES.specReview);
  for (const row of rows) {
    const payload = parseSpecReviewPayload(row.payload_json);
    if (payload.verdict === 'READY' || payload.verdict === 'NOT_READY') {
      return {
        taskId,
        verdict: payload.verdict,
        reviewer: typeof payload.reviewer === 'string' ? payload.reviewer : String(row.actor ?? ''),
        reportRef: typeof payload.reportRef === 'string' ? payload.reportRef : '',
        recordedAt: String(row.created_at),
        eventSeq: Number(row.seq),
      };
    }
  }
  return null;
}

/**
 * 记录一条规格评审：只适用 v2 engineering medium/high、任务仍在 DECLARED
 * （实现前）。NOT_READY 后修订再评以新事件追加（latest 为现行结论）——与
 * reviews 的同提交重开新一轮口径一致，规格门读 latest。
 */
export function recordSpecReview(
  db: DatabaseSync,
  config: GovConfig,
  input: {
    readonly taskId: string;
    readonly verdict: SpecReviewVerdict;
    readonly reviewer: string;
    readonly reportRef: string;
    readonly notes?: string | undefined;
  },
): SpecReviewView {
  requireTaskExists(db, input.taskId);
  const tier = engineeringRiskTier(db, input.taskId, config);
  if (!requiresSpecGate(tier)) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `规格评审只适用 v2 engineering medium/high(当前档位 ${tier ?? '无门'})，low/v1 不设工程规格门: ${input.taskId}`,
    );
  }
  requireTaskStatus(db, input.taskId, ['DECLARED'], '规格评审');
  if (input.reviewer.trim().length === 0) {
    throw new GovError('E_REQUEST_INVALID', '规格评审必须记录评审者身份(reviewer)');
  }
  if (input.reportRef.trim().length === 0) {
    throw new GovError('E_REQUEST_INVALID', '规格评审必须携带报告引用(reportRef)');
  }
  const specHash = String(db.prepare('SELECT spec_hash FROM tasks WHERE task_id = ?').get(input.taskId)?.spec_hash);
  const payload = {
    verdict: input.verdict,
    reviewer: input.reviewer,
    reportRef: input.reportRef,
    specHash,
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
  };
  const json = JSON.stringify(payload);
  const recordedAt = new Date().toISOString();
  const inserted = db
    .prepare(
      'INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(input.taskId, REVIEW_GATE_EVENT_TYPES.specReview, input.reviewer, json, sha256Hex(json), recordedAt);
  return {
    taskId: input.taskId,
    verdict: input.verdict,
    reviewer: input.reviewer,
    reportRef: input.reportRef,
    recordedAt,
    eventSeq: Number(inserted.lastInsertRowid),
  };
}

// ---------------------------------------------------------------------------
// 操作员豁免（操作者、理由、时间三要素 → P1.2 operator_exemptions 表）
// ---------------------------------------------------------------------------

export interface SpecGateExemptionView {
  readonly exemptionId: string;
  readonly taskId: string;
  readonly gate: typeof SPEC_REVIEW_GATE;
  readonly operator: string;
  readonly reason: string;
  readonly exemptedAt: string;
}

const SPEC_EXEMPTION_PREFIX = OPERATOR_EXEMPTION_PREFIX;

function hasSpecGateExemptionRow(db: DatabaseSync, taskId: string): boolean {
  return (
    db
      .prepare('SELECT 1 AS hit FROM operator_exemptions WHERE task_id = ? AND gate = ? LIMIT 1')
      .get(taskId, SPEC_REVIEW_GATE) !== undefined
  );
}

export function hasSpecGateExemption(db: DatabaseSync, taskId: string): boolean {
  return hasSpecGateExemptionRow(db, taskId);
}

/**
 * 记录规格门操作员豁免（三要素齐一不可）：落 operator_exemptions（gate=
 * spec_review）并记 wf_operator_exemption 审计事件——与 P1.2 工作流豁免同表
 * 同事件流，豁免可审计。终态任务无「继续」可言，拒绝。
 */
export function recordSpecGateExemption(
  db: DatabaseSync,
  config: GovConfig,
  input: {
    readonly taskId: string;
    readonly operator: string;
    readonly reason: string;
  },
): SpecGateExemptionView {
  requireTaskExists(db, input.taskId);
  const tier = engineeringRiskTier(db, input.taskId, config);
  if (!requiresSpecGate(tier)) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `规格门豁免只适用 v2 engineering medium/high(当前档位 ${tier ?? '无门'})，low/v1 无门可豁: ${input.taskId}`,
    );
  }
  if (input.operator.trim().length === 0) {
    throw new GovError('E_REQUEST_INVALID', '操作员豁免必须记录操作者(不得为空)');
  }
  if (input.reason.trim().length === 0) {
    throw new GovError('E_REQUEST_INVALID', '操作员豁免必须记录理由(不得为空)');
  }
  const status = String(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(input.taskId)?.status);
  if (['COMPLETED', 'FAILED', 'CANCELLED', 'SUPERSEDED'].includes(status)) {
    throw new GovError('E_REQUEST_INVALID', `任务终态 ${status} 无可继续路径, 豁免无意义: ${input.taskId}`);
  }
  const exemptionId = SPEC_EXEMPTION_PREFIX + randomBytes(12).toString('base64url');
  const exemptedAt = new Date().toISOString();
  withTransaction(db, (tx) => {
    tx.prepare(
      `INSERT INTO operator_exemptions (exemption_id, task_id, gate, operator, reason, exempted_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(exemptionId, input.taskId, SPEC_REVIEW_GATE, input.operator, input.reason, exemptedAt);
    recordTaskEvent(tx, input.taskId, WORKFLOW_EVENT_TYPES.operatorExemption, input.operator, {
      exemptionId,
      gate: SPEC_REVIEW_GATE,
      reason: input.reason,
    });
  });
  return {
    exemptionId,
    taskId: input.taskId,
    gate: SPEC_REVIEW_GATE,
    operator: input.operator,
    reason: input.reason,
    exemptedAt,
  };
}

// ---------------------------------------------------------------------------
// accept 授权门（claims.ts 工程写权限切换前调用）
// ---------------------------------------------------------------------------

/**
 * 规格门裁决：仅 v2 engineering medium/high 生效——规格评审最新结论 READY，或
 * 存在操作员豁免，二者其一才放行写权限切换；否则 NOT_READY 拒绝（不改任何
 * 状态）。low/v1 原样放行（不要求实现前规格回执）。
 */
export function assertSpecGateForAccept(db: DatabaseSync, taskId: string, config: GovConfig): void {
  const tier = engineeringRiskTier(db, taskId, config);
  if (!requiresSpecGate(tier)) {
    return;
  }
  const latest = latestSpecReview(db, taskId);
  if (latest !== null && latest.verdict === 'READY') {
    return;
  }
  if (hasSpecGateExemptionRow(db, taskId)) {
    return;
  }
  throw new GovError(
    'E_REQUEST_INVALID',
    `NOT_READY: v2 engineering(riskLevel=${tier}) 规格评审${latest === null ? '缺失' : ` NOT_READY(${latest.recordedAt})`}，未记录操作员豁免不得进入实现(accept 不切换写权限): ${taskId}`,
  );
}

// ---------------------------------------------------------------------------
// 独立总审（high 三段链末段；身份与规格评审、实现评审相互独立）
// ---------------------------------------------------------------------------

export interface FinalReviewView {
  readonly taskId: string;
  readonly verdict: SpecReviewVerdict;
  readonly reviewer: string;
  readonly reportRef: string;
  /** 总审针对的已签核提交（tasks.reviewed_commit_id 快照）。 */
  readonly reviewedCommitId: string | null;
  readonly recordedAt: string;
  readonly eventSeq: number;
}

function parseFinalReviewPayload(payload: unknown): {
  readonly verdict?: unknown;
  readonly reviewer?: unknown;
  readonly reportRef?: unknown;
  readonly reviewedCommitId?: unknown;
} {
  try {
    return (JSON.parse(String(payload)) ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function latestFinalReview(db: DatabaseSync, taskId: string): FinalReviewView | null {
  const rows = db
    .prepare('SELECT seq, actor, payload_json, created_at FROM events WHERE task_id = ? AND type = ? ORDER BY seq DESC')
    .all(taskId, REVIEW_GATE_EVENT_TYPES.finalReview);
  for (const row of rows) {
    const payload = parseFinalReviewPayload(row.payload_json);
    if (payload.verdict === 'READY' || payload.verdict === 'NOT_READY') {
      return {
        taskId,
        verdict: payload.verdict,
        reviewer: typeof payload.reviewer === 'string' ? payload.reviewer : String(row.actor ?? ''),
        reportRef: typeof payload.reportRef === 'string' ? payload.reportRef : '',
        reviewedCommitId:
          typeof payload.reviewedCommitId === 'string' ? payload.reviewedCommitId : null,
        recordedAt: String(row.created_at),
        eventSeq: Number(row.seq),
      };
    }
  }
  return null;
}

/** 实现评审（最近一次 approve）的评审者身份；无签核记录时 null。 */
function implReviewerSession(db: DatabaseSync, taskId: string): string | null {
  const row = db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq DESC LIMIT 1')
    .get(taskId, 'approve');
  if (row === undefined) {
    return null;
  }
  try {
    const reviewId = (JSON.parse(String(row.payload_json)) as { reviewId?: unknown }).reviewId;
    if (typeof reviewId !== 'string') {
      return null;
    }
    const review = db.prepare('SELECT reviewer_session FROM reviews WHERE review_id = ?').get(reviewId);
    return review?.reviewer_session === null || review?.reviewer_session === undefined
      ? null
      : String(review.reviewer_session);
  } catch {
    return null;
  }
}

/**
 * 记录独立总审（仅 high）：任务必须已 APPROVED（实现评审已过），总审身份必须
 * 与规格评审、实现评审的评审者互不相同（不可自我签核）。总审回执绑定当前
 * reviewed_commit_id——其后换提交（退回重做/重审）则旧总审失效，需重新总审。
 */
export function recordFinalReview(
  db: DatabaseSync,
  config: GovConfig,
  input: {
    readonly taskId: string;
    readonly verdict: SpecReviewVerdict;
    readonly reviewer: string;
    readonly reportRef: string;
  },
): FinalReviewView {
  requireTaskExists(db, input.taskId);
  const tier = engineeringRiskTier(db, input.taskId, config);
  if (tier !== 'high') {
    throw new GovError(
      'E_REQUEST_INVALID',
      `独立总审只适用 v2 engineering high(当前档位 ${tier ?? '无门'})，medium/low 不设总审: ${input.taskId}`,
    );
  }
  requireTaskStatus(db, input.taskId, ['APPROVED'], '独立总审');
  if (input.reviewer.trim().length === 0) {
    throw new GovError('E_REQUEST_INVALID', '独立总审必须记录评审者身份(reviewer)');
  }
  if (input.reportRef.trim().length === 0) {
    throw new GovError('E_REQUEST_INVALID', '独立总审必须携带报告引用(reportRef)');
  }
  const specReviewer = latestSpecReview(db, input.taskId)?.reviewer ?? null;
  const implReviewer = implReviewerSession(db, input.taskId);
  if (input.reviewer === specReviewer) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `独立总审身份与规格评审相同(${input.reviewer})，不可自我签核: ${input.taskId}`,
    );
  }
  if (implReviewer !== null && input.reviewer === implReviewer) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `独立总审身份与实现评审相同(${input.reviewer})，不可自我签核: ${input.taskId}`,
    );
  }
  // 用户终批 2026-11-22（终批裁决 #9）：总审禁任扩至任务声明者与认领行记录的全部
  // 认领者（claims.claimer_session 记录面，含历史认领与当前认领）——与 reviews.ts
  // 评审者身份三拒（reviewerRejectionRule）同口径，任务相关身份不得自我签核。
  const declaredSession =
    db.prepare('SELECT declared_session FROM tasks WHERE task_id = ?').get(input.taskId)?.declared_session ?? null;
  const declarer = declaredSession === null ? null : String(declaredSession);
  const claimers = db
    .prepare('SELECT claimer_session FROM claims WHERE task_id = ? AND claimer_session IS NOT NULL')
    .all(input.taskId)
    .map((row) => String(row.claimer_session));
  if (declarer !== null && input.reviewer === declarer) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `独立总审身份与任务声明者相同(${input.reviewer})，不可自我签核: ${input.taskId}`,
    );
  }
  if (claimers.includes(input.reviewer)) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `独立总审身份与任务认领者相同(${input.reviewer}，认领行记录的认领身份)，不可自我签核: ${input.taskId}`,
    );
  }
  const reviewedCommitId =
    db.prepare('SELECT reviewed_commit_id FROM tasks WHERE task_id = ?').get(input.taskId)?.reviewed_commit_id ?? null;
  const payload = {
    verdict: input.verdict,
    reviewer: input.reviewer,
    reportRef: input.reportRef,
    reviewedCommitId: reviewedCommitId === null ? null : String(reviewedCommitId),
    independentOf: { specReviewer, implReviewer, declarer, claimers },
  };
  const json = JSON.stringify(payload);
  const recordedAt = new Date().toISOString();
  const inserted = db
    .prepare(
      'INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(input.taskId, REVIEW_GATE_EVENT_TYPES.finalReview, input.reviewer, json, sha256Hex(json), recordedAt);
  return {
    taskId: input.taskId,
    verdict: input.verdict,
    reviewer: input.reviewer,
    reportRef: input.reportRef,
    reviewedCommitId: reviewedCommitId === null ? null : String(reviewedCommitId),
    recordedAt,
    eventSeq: Number(inserted.lastInsertRowid),
  };
}

/**
 * 合并前的总审门（merges.ts 快进合并前调用）：仅 high 生效——最新总审 READY
 * 且绑定的提交仍是当前已签核提交；缺失/NOT_READY/绑定漂移均 NOT_READY 拒绝。
 * 幂等重放路径（任务已 MERGED）不经此门。
 */
export function assertFinalReviewForMerge(db: DatabaseSync, taskId: string, config: GovConfig): void {
  const tier = engineeringRiskTier(db, taskId, config);
  if (tier !== 'high') {
    return;
  }
  const reviewedCommitId =
    db.prepare('SELECT reviewed_commit_id FROM tasks WHERE task_id = ?').get(taskId)?.reviewed_commit_id ?? null;
  const current = reviewedCommitId === null ? null : String(reviewedCommitId);
  const latest = latestFinalReview(db, taskId);
  if (latest === null) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `NOT_READY: v2 engineering high 合并前需独立总审(规格评审→实现评审→独立总审三段链)，总审缺失: ${taskId}`,
    );
  }
  if (latest.verdict !== 'READY') {
    throw new GovError(
      'E_REQUEST_INVALID',
      `NOT_READY: 独立总审 ${latest.verdict}(${latest.recordedAt})，合并被拒: ${taskId}`,
    );
  }
  if (latest.reviewedCommitId === null || latest.reviewedCommitId !== current) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `NOT_READY: 总审回执绑定的提交(${latest.reviewedCommitId ?? '无'})已不是当前签核提交(${current ?? '无'})，需重新总审: ${taskId}`,
    );
  }
}

// ---------------------------------------------------------------------------
// 部署人工决定点（合并回执后）
// ---------------------------------------------------------------------------

/**
 * 合并确认后记录部署待决事件：合并回执已确认，但部署永远不自动发生（双闸门
 * ≠ 自动 push/部署，codex-double-gate 证据结论）——分支与部署由人决定，状态
 * 摘要（status.ts）同步提示。
 */
export function recordDeploymentDecision(
  db: DatabaseSync,
  input: {
    readonly taskId: string;
    readonly actor: string;
    readonly mergeId: string;
    readonly bookmark: string;
    readonly commitId: string;
  },
): void {
  recordTaskEvent(db, input.taskId, REVIEW_GATE_EVENT_TYPES.deploymentPending, input.actor, {
    mergeId: input.mergeId,
    bookmark: input.bookmark,
    commitId: input.commitId,
    autoDeploy: false,
    decision: 'human',
    nextStep: '部署是人工决定点：人工核对合并回执后决定分支与部署去向（系统不自动 push 或部署）',
  });
}
