/**
 * T6.2 状态摘要与事件通知（设计 §7 / §11.2）。
 *
 * 状态摘要：任务视图 + 阻塞原因 + 确定性「下一步」映射 + 状态变化通知。下一步
 * 与通知内容只从库内事实推导，不引入新的写路径。
 *
 * 通知规则（§11.2 已裁定）：
 * - 协调 Session 只接收状态变化与异常；普通进度（worker 事件、claim 派发尝试
 *   等非迁移事实）不产生通知；
 * - 状态变化通知从任务迁移事件推导（applyTaskTransition 是唯一迁移真源，覆盖
 *   全部服务路径）；异常通知在设置 blocked_reason 的现场记录，必须携带可执行
 *   下一步；
 * - 异常通知按 dedupeKey 幂等：重复消息不新增治理事实；
 * - 投递面可选注入：注入时 pushNotifications 尽力送达并落投递回执；投递失败
 *   只记 failed 回执，不改变任何治理状态，也不中断调用方。
 *
 * 本模块与 services/ 全目录同规禁止 import node:child_process。
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { GovError } from '../domain/errors.ts';
import type { GovConfig } from '../config.ts';
import {
  TASK_EVENTS,
  TASK_TRANSITIONS,
  type TaskEvent,
  type TaskStatus,
} from '../state/task-machine.ts';
import { readTaskWorkType } from './tasks.ts';
import { readWorkflowStatus } from './workflow-state.ts';

export const NOTIFICATION_EVENT_TYPES = {
  exception: 'notification_exception',
  delivery: 'notification_delivery',
} as const;

/** 阻塞原因 → 可执行下一步（异常通知与状态摘要共用同一映射，不造两套词）。 */
export function nextStepForBlockedReason(reason: string): string {
  switch (reason) {
    case 'trust_gate':
      return '人工在 Orca UI 信任该工作区后，由协调会话携带 retryOf 重新 claim';
    case 'retry_exhausted':
      return '人工检查 worker 启动失败原因（Orca runtime / agent 就绪），必要时以新任务版本替代';
    case 'writable_switch_failed':
      return '认领已置 UNCERTAIN：人工经 operation-show 查明切换回执后，以 operation-resume 处置';
    case 'env_suspend_failed':
      return '认领已置 UNCERTAIN：人工查明容器状态并经 operation-resume 处置后，再重建评审';
    case 'no_reviewer':
      return '人工补充可用评审者（当前候选均命中身份禁任），再由编排层重建评审';
    case 'review_budget_exhausted':
      return '人工评估：以新任务版本提高轮数预算，或终止任务；轮数预算不自动重置';
    case 'workspace_diverged':
      return '人工核对开发工作副本与受审提交的分叉来源后处置（不自动覆盖）';
    case 'env_resume_failed':
      return '人工查明开发环境恢复失败原因后重试恢复；任务保持 CHANGES_REQUESTED';
    case 'parent_workspace_diverged':
      return '人工核对父工作副本偏离锁定版本的原因后处置（不自动覆盖）';
    case 'parent_advance_failed':
      return '人工核对父版本快进失败原因后处置（不自动覆盖）';
    case 'child_claim_failed':
      return '人工检查子任务建立失败原因后重试 split 续跑（父任务保持 WAITING_CHILD）';
    case 'orca_task_create_failed':
      return '人工检查 Orca 任务登记失败原因后重试 declare（同 taskId 同任务书幂等）';
    default:
      return `未知阻塞标记(${reason})：人工核对 events 账本后处置`;
  }
}

function nextStepForStatus(status: TaskStatus): string {
  switch (status) {
    case 'DECLARED':
      return '等待协调会话 claim 并派发执行 Session，执行者随后 accept';
    case 'ACTIVE':
      return '执行中：执行者完成开发后 submit 送审';
    case 'WAITING_CHILD':
      return '等待子任务终态；完成后由编排层 resumeParent 恢复父任务';
    case 'REVIEW_REQUESTED':
      return '等待编排层轮询建评审会话，评审者随后 review-accept';
    case 'IN_REVIEW':
      return '等待评审者独立复验并 review-submit（approved 或 changes_requested）';
    case 'CHANGES_REQUESTED':
      return '执行者按退回意见修复后重新 submit；仅证据/流程类退回可 review-request 补证据重送';
    case 'APPROVED':
      return '等待编排层执行快进合并确认（merge_confirmed）';
    case 'MERGED':
      // P2.3 部署人工决定点：合并回执（deployment_decision_pending 事件）后
      // 不自动部署——状态摘要在此提示人工决定分支与部署去向。
      return '等待写入者退出、归档与清理完成后收尾 COMPLETED；部署是人工决定点（系统不自动 push 或部署）';
    case 'COMPLETED':
      return '任务已完成（终态）';
    case 'FAILED':
      return '任务已失败（终态）';
    case 'CANCELLED':
      return '任务已取消（终态）';
    case 'SUPERSEDED':
      return '任务已被新版本替代（终态）';
  }
}

/** 阻塞原因优先于状态（异常现场永远有可执行下一步）。 */
export function nextStepForTask(db: DatabaseSync, taskId: string): string {
  const row = db.prepare('SELECT status, blocked_reason FROM tasks WHERE task_id = ?').get(taskId);
  if (row === undefined) {
    throw new GovError('E_NOT_FOUND', `任务不存在: ${taskId}`);
  }
  const blocked = row.blocked_reason;
  if (blocked !== null && blocked !== undefined && String(blocked).length > 0) {
    return nextStepForBlockedReason(String(blocked));
  }
  const workflowStep = nextStepForWorkflowTask(db, taskId);
  if (workflowStep !== null) {
    return workflowStep;
  }
  return nextStepForStatus(String(row.status) as TaskStatus);
}

/**
 * run 任务（research/experiment）的下一步按工作流状态呈现（P1.2 疑虑 1）：
 * 任务行没有 ACTIVE→COMPLETED 边，工作流终态后 tasks.status 停留 ACTIVE——
 * 工程状态文案（"submit 送审"）对 run 任务既是误导也不可达。engineering 任务
 * 返回 null（沿用工程状态映射，逐字不变）。
 */
function nextStepForWorkflowTask(db: DatabaseSync, taskId: string): string | null {
  const workType = readTaskWorkType(db, taskId);
  if (workType === 'engineering') {
    return null;
  }
  const { status } = readWorkflowStatus(db, taskId);
  const byStatus: Readonly<
    Record<'research' | 'experiment', Readonly<Record<string, string>>>
  > = {
    research: {
      DECLARED: '等待协调会话 claim 启动研究流程（进入采集）',
      COLLECTING: '研究采集中：派发来源并记录来源事实',
      ANALYZING: '研究分析中：记录分析笔记与报告',
      DECISION_REVIEW: '研究决策评审：记录决定证据后接受或退回',
      DONE: '研究流程已完成（工作流终态 DONE）',
      PARKED: '研究预算停车：人工核对保留的证据后 resume 重入，或 cancel 收口',
      CANCELLED: '研究流程已取消（终态）',
    },
    experiment: {
      DECLARED: '等待协调会话 claim 启动实验流程（进入设计评审）',
      DESIGN_REVIEW: '实验设计评审中：锁定实验设计（基线/变量矩阵/指标/样本策略/停止规则）后进入运行',
      RUNNING: '实验运行中：按锁定设计的臂派发运行并记录运行回执',
      BENCHMARKING: '实验评测中：由独立 judge 记录评分证据（分母/缺答/降级/失败样本齐全）',
      REPORT_REVIEW: '实验报告评审：记录采用决定后接受、退回或预算内重跑',
      DECIDED: '实验已裁定（工作流终态 DECIDED）；采用结论由编排层新建工程任务承接，本流程不自动合并',
      PARKED: '实验预算停车：人工核对保留的证据后 resume 重入，或 cancel 收口',
      CANCELLED: '实验流程已取消（终态）',
    },
  };
  return byStatus[workType][status] ?? null;
}

// ---------------------------------------------------------------------------
// 异常通知账本（幂等写）
// ---------------------------------------------------------------------------

export interface ExceptionNotificationInput {
  readonly taskId: string;
  readonly session: string;
  /** 去重键：同一键只记录第一条（重复消息不新增治理事实）。 */
  readonly dedupeKey: string;
  readonly subject: string;
  readonly detail: string;
}

export interface ExceptionNotificationView {
  readonly seq: number;
  readonly taskId: string;
  readonly dedupeKey: string;
  readonly subject: string;
  readonly detail: string;
  readonly nextStep: string;
  readonly createdAt: string;
}

/** 在设置 blocked_reason 的现场记录异常通知；duplicate=true 表示同键已存在。 */
export function recordExceptionNotification(
  db: DatabaseSync,
  input: ExceptionNotificationInput,
): { readonly recorded: boolean; readonly reason: 'new' | 'duplicate' } {
  const dup = db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ?')
    .all(input.taskId, NOTIFICATION_EVENT_TYPES.exception)
    .some((row) => {
      try {
        return (JSON.parse(String(row.payload_json)) as { dedupeKey?: unknown }).dedupeKey === input.dedupeKey;
      } catch {
        return false;
      }
    });
  if (dup) {
    return { recorded: false, reason: 'duplicate' };
  }
  // dedupeKey 约定 `<blockedReason>:<锚>`：下一步按阻塞原因映射（与状态摘要
  // 共用同一映射），未知原因走通用处置文案。
  const nextStep = nextStepForBlockedReason(input.dedupeKey.split(':')[0] ?? '');
  const json = JSON.stringify({
    dedupeKey: input.dedupeKey,
    subject: input.subject,
    detail: input.detail,
    nextStep,
  });
  db.prepare(
    'INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(
    input.taskId,
    NOTIFICATION_EVENT_TYPES.exception,
    input.session,
    json,
    createHash('sha256').update(json, 'utf8').digest('hex'),
    new Date().toISOString(),
  );
  return { recorded: true, reason: 'new' };
}

export function listExceptionNotifications(db: DatabaseSync, taskId: string, limit = 10): ExceptionNotificationView[] {
  const rows = db
    .prepare('SELECT seq, payload_json, created_at FROM events WHERE task_id = ? AND type = ? ORDER BY seq DESC')
    .all(taskId, NOTIFICATION_EVENT_TYPES.exception);
  const views: ExceptionNotificationView[] = [];
  for (const row of rows) {
    try {
      const payload = JSON.parse(String(row.payload_json)) as {
        dedupeKey?: unknown;
        subject?: unknown;
        detail?: unknown;
        nextStep?: unknown;
      };
      if (typeof payload.dedupeKey !== 'string') {
        continue;
      }
      views.push({
        seq: Number(row.seq),
        taskId,
        dedupeKey: payload.dedupeKey,
        subject: typeof payload.subject === 'string' ? payload.subject : '',
        detail: typeof payload.detail === 'string' ? payload.detail : '',
        nextStep: typeof payload.nextStep === 'string' ? payload.nextStep : '',
        createdAt: String(row.created_at),
      });
    } catch {
      // 损坏行跳过。
    }
    if (views.length >= limit) {
      break;
    }
  }
  return views;
}

// ---------------------------------------------------------------------------
// 状态变化通知（从迁移事件推导）
// ---------------------------------------------------------------------------

export interface StatusChangeNotification {
  readonly seq: number;
  readonly taskId: string;
  readonly event: TaskEvent;
  readonly fromStatus: TaskStatus;
  readonly toStatus: TaskStatus;
  readonly subject: string;
  readonly actor: string | null;
  readonly createdAt: string;
}

/**
 * 任务状态变化通知：按 seq 重放迁移事件（任务始于 DECLARED），每条迁移事件
 * 一条通知。非迁移事件（claim/budget/清理等普通进度）不进入通知面。
 */
export function deriveStatusChangeNotifications(
  db: DatabaseSync,
  taskId: string,
  sinceSeq = 0,
): StatusChangeNotification[] {
  const rows = db
    .prepare('SELECT seq, type, actor, created_at FROM events WHERE task_id = ? ORDER BY seq ASC')
    .all(taskId);
  let current: TaskStatus = 'DECLARED';
  const notifications: StatusChangeNotification[] = [];
  for (const row of rows) {
    const event = String(row.type);
    if (!(TASK_EVENTS as readonly string[]).includes(event)) {
      continue;
    }
    const to: TaskStatus | undefined = TASK_TRANSITIONS[current][event as TaskEvent];
    if (to === undefined) {
      // 账本与状态机漂移（正常流不可能）：跳过该行，保续重放。
      continue;
    }
    if (Number(row.seq) > sinceSeq) {
      notifications.push({
        seq: Number(row.seq),
        taskId,
        event: event as TaskEvent,
        fromStatus: current,
        toStatus: to,
        subject: `任务 ${event}: ${current} → ${to}`,
        actor: row.actor === null || row.actor === undefined ? null : String(row.actor),
        createdAt: String(row.created_at),
      });
    }
    current = to;
  }
  return notifications;
}

// ---------------------------------------------------------------------------
// 服务：状态摘要 + 可选投递
// ---------------------------------------------------------------------------

export interface NotificationDelivery {
  deliver(input: {
    readonly taskId: string;
    readonly subject: string;
    readonly body: string;
    readonly nextStep: string | null;
  }): Promise<void>;
}

export interface StatusServiceDeps {
  readonly db: DatabaseSync;
  readonly config: GovConfig;
  /** 投递面可选：注入时 pushNotifications 尽力送达并落回执；缺省只落账本。 */
  readonly delivery?: NotificationDelivery | undefined;
}

export interface TaskView {
  readonly taskId: string;
  readonly status: string;
  readonly blockedReason: string | null;
  readonly parentTaskId: string | null;
  readonly currentClaimId: string | null;
  readonly target: unknown;
  readonly reviewedCommitId: string | null;
  readonly mergedCommitId: string | null;
  readonly declaredSession: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ClaimSummary {
  readonly claimId: string;
  readonly taskId: string;
  readonly status: string;
  readonly dispatchId: string | null;
  readonly claimerSession: string | null;
  readonly terminalHandle: string | null;
  readonly workspaceId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type StatusNotification = StatusChangeNotification | ExceptionNotificationView;

export interface TaskSummary {
  readonly task: TaskView;
  readonly currentClaim: ClaimSummary | null;
  readonly nextStep: string;
  /** 最近的状态变化 + 异常通知（各取最近 10 条，按 seq 降序）。 */
  readonly notifications: readonly StatusNotification[];
  /** research/experiment 任务的工作流状态视图；engineering 为 null。 */
  readonly workflow: { readonly workType: 'research' | 'experiment'; readonly status: string } | null;
  /**
   * 呈现状态（P1.2 疑虑 1）：run 任务的工作流业务态优先于任务行——任务行没有
   * ACTIVE→COMPLETED 边，DONE/DECIDED/CANCELLED/PARKED 后 tasks.status 停留
   * ACTIVE 是账面事实（task.status 原样保留），呈现层以工作流态为准；
   * engineering 与工作流进行态沿用任务行状态。
   */
  readonly presentedStatus: string;
}

export interface PushSummary {
  readonly attempted: number;
  readonly delivered: number;
  readonly failed: number;
  readonly skippedDelivered: number;
  /** 未配置投递面：通知只落账本，协调 Session 经 status 拉取。 */
  readonly ledgerOnly: boolean;
}

export function createStatusService(deps: StatusServiceDeps) {
  const db = deps.db;

  function loadTaskView(taskId: string): TaskView {
    const row = db
      .prepare(
        `SELECT task_id, status, blocked_reason, parent_task_id, current_claim_id, target_json,
                reviewed_commit_id, merged_commit_id, declared_session, created_at, updated_at
           FROM tasks WHERE task_id = ?`,
      )
      .get(taskId);
    if (row === undefined) {
      throw new GovError('E_NOT_FOUND', `任务不存在: ${taskId}`);
    }
    let target: unknown = null;
    try {
      target = JSON.parse(String(row.target_json));
    } catch {
      target = String(row.target_json);
    }
    return {
      taskId: String(row.task_id),
      status: String(row.status),
      blockedReason: row.blocked_reason === null ? null : String(row.blocked_reason),
      parentTaskId: row.parent_task_id === null ? null : String(row.parent_task_id),
      currentClaimId: row.current_claim_id === null ? null : String(row.current_claim_id),
      target,
      reviewedCommitId: row.reviewed_commit_id === null ? null : String(row.reviewed_commit_id),
      mergedCommitId: row.merged_commit_id === null ? null : String(row.merged_commit_id),
      declaredSession: String(row.declared_session),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  function loadClaimSummary(claimId: string): ClaimSummary | null {
    const row = db
      .prepare(
        `SELECT claim_id, task_id, status, dispatch_id, claimer_session, terminal_handle,
                workspace_id, created_at, updated_at
           FROM claims WHERE claim_id = ?`,
      )
      .get(claimId);
    if (row === undefined) {
      return null;
    }
    return {
      claimId: String(row.claim_id),
      taskId: String(row.task_id),
      status: String(row.status),
      dispatchId: row.dispatch_id === null ? null : String(row.dispatch_id),
      claimerSession: row.claimer_session === null ? null : String(row.claimer_session),
      terminalHandle: row.terminal_handle === null ? null : String(row.terminal_handle),
      workspaceId: row.workspace_id === null ? null : String(row.workspace_id),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  function summarize(taskId: string): TaskSummary {
    const task = loadTaskView(taskId);
    const currentClaim = task.currentClaimId !== null ? loadClaimSummary(task.currentClaimId) : null;
    const changes = deriveStatusChangeNotifications(db, taskId).slice(-10).reverse();
    const exceptions = listExceptionNotifications(db, taskId);
    const merged = [...changes, ...exceptions].sort((a, b) => b.seq - a.seq);
    const workType = readTaskWorkType(db, taskId);
    let workflow: TaskSummary['workflow'] = null;
    let presentedStatus = task.status;
    if (workType === 'research' || workType === 'experiment') {
      const status = readWorkflowStatus(db, taskId).status;
      workflow = { workType, status };
      if (['DONE', 'DECIDED', 'CANCELLED', 'PARKED'].includes(status)) {
        presentedStatus = status;
      }
    }
    return {
      task,
      currentClaim,
      nextStep: nextStepForTask(db, taskId),
      notifications: merged,
      workflow,
      presentedStatus,
    };
  }

  /** 已投递回执的 seq 集合（notification_delivery 账本）。 */
  function deliveredSeqs(taskId: string): Set<number> {
    const seqs = new Set<number>();
    const rows = db
      .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ?')
      .all(taskId, NOTIFICATION_EVENT_TYPES.delivery);
    for (const row of rows) {
      try {
        const payload = JSON.parse(String(row.payload_json)) as { notificationSeq?: unknown; outcome?: unknown };
        if (payload.outcome === 'delivered' && typeof payload.notificationSeq === 'number') {
          seqs.add(payload.notificationSeq);
        }
      } catch {
        // 损坏行跳过。
      }
    }
    return seqs;
  }

  async function pushNotifications(taskId: string, session: string, sinceSeq = 0): Promise<PushSummary> {
    if (deps.delivery === undefined) {
      return { attempted: 0, delivered: 0, failed: 0, skippedDelivered: 0, ledgerOnly: true };
    }
    const delivered = deliveredSeqs(taskId);
    const changes = deriveStatusChangeNotifications(db, taskId, sinceSeq);
    const exceptions = listExceptionNotifications(db, taskId, 100).filter((n) => n.seq > sinceSeq);
    const candidates = [...changes, ...exceptions];
    const pending = candidates.filter((n) => !delivered.has(n.seq));
    const skipped = candidates.length - pending.length;
    let okCount = 0;
    let failCount = 0;
    for (const notification of pending) {
      const isException = 'dedupeKey' in notification;
      const subject = notification.subject;
      const nextStep = isException ? notification.nextStep : null;
      const body = isException ? notification.detail : `${notification.fromStatus} → ${notification.toStatus}`;
      let outcome: 'delivered' | 'failed' = 'delivered';
      let error: string | undefined;
      try {
        await deps.delivery.deliver({ taskId, subject, body, nextStep });
        okCount += 1;
      } catch (err) {
        // 通知投递失败不改变治理状态、不中断推送循环：落 failed 回执转人工。
        outcome = 'failed';
        error = err instanceof Error ? err.message : String(err);
        failCount += 1;
      }
      const json = JSON.stringify({ notificationSeq: notification.seq, kind: isException ? 'exception' : 'status_change', outcome, ...(error !== undefined ? { error } : {}) });
      db.prepare(
        'INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        taskId,
        NOTIFICATION_EVENT_TYPES.delivery,
        session,
        json,
        createHash('sha256').update(json, 'utf8').digest('hex'),
        new Date().toISOString(),
      );
    }
    return { attempted: pending.length, delivered: okCount, failed: failCount, skippedDelivered: skipped, ledgerOnly: false };
  }

  return { summarize, pushNotifications };
}

export type StatusService = ReturnType<typeof createStatusService>;
