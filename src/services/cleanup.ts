/**
 * 资源记账清理与归档（T3.3，设计 §8.6；P1.2 扩展 run-root/artifact-root 执行）。
 *
 * 三件事：
 * 1. 资源台账：cleanup_items 表按 (taskId, kind, refId) 确定性登记每项待清资源
 *    （env/workspace/dispatch/terminal/run-root/artifact-root），重复登记幂等跳过；
 * 2. runCleanup 逐项执行，固定顺序 dispatch → terminal → env → workspace →
 *    run-root → artifact-root，每项幂等（done 跳过），失败记 failed+lastError
 *    可单独重试、不阻塞其他项；任一项未完成 → 任务保持 cleanup_pending
 *    （tasks.blocked_reason），不影响已确认合并/结算事实，也不重开开发。
 *    挂在 gov 用命令路线开的终端上的派工（任务书角色写了启动命令），Orca 停不掉：对还在
 *    运行的派工执行停止，Orca 回结果不确定，执行者照常运行；关掉终端派工才结束。所以
 *    这种派工的 dispatch 项先关终端，再停派工，再释放派工。gov 开的终端另登记成一项
 *    terminal，期望终态 closed；原有的 terminal 项是派工号、期望终态 settled。执行者还
 *    在终端里跑着的时候不能销毁容器、删工作区：挂在这种终端上的认领或评审，它的容器项
 *    和工作区项要等它的终端项完成才动；
 * 3. archiveTask 在任何删除之前落盘：任务书全文 + 结算/评审/合并回执快照 +
 *    evidence 产物（内容哈希校验后落盘；P1.2 起 research/experiment 分流为
 *    v2 任务书 + 快照 + runRoot/artifactRoot 内容复制）。归档失败 →
 *    cleanup_pending、不删任何资源。认领侧（dev）资源清理额外要求
 *    「归档完成 + 无活动写入者」。
 *
 * P1.2 约束：runRoot 只有归档成功后才可销毁；artifactRoot 只归档和保留，任何
 * 清理路径不得删除（不依赖 confirmMerge）；工作流未到业务终态（含 PARKED——
 * 恢复需要资源在位）拒绝清理根目录；归档失败保留全部目录进 cleanup_pending。
 *
 * 触发点（意图事件消费者 consumeCleanupIntents）：评审结论受理（含中止）→ 评审
 * 侧资源；task fail/cancel/supersede → 全量；工作流业务终态（P1.2，
 * workflow_terminal）→ 全量；正常完成（归档后）→ 全量。
 * T3.2 服务只发 cleanup_intent 事件，本模块是唯一执行方。
 *
 * 本模块与 services/ 全目录禁止 import node:child_process；外部动作全部经注入
 * 端口（ports.ts）。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { GovConfig } from '../config.ts';
import { GovError } from '../domain/errors.ts';
import {
  asEngineeringSpec,
  asRunOrientedSpec,
  isInsideTempArea,
  workTypeOf,
} from '../domain/workflow-spec.ts';
import { applyClaimTransition } from '../state/claim-machine.ts';
import { asTerminalPort, type EnvPort, type JjPort, type OrcaSettlementPort } from './ports.ts';
import {
  claimCommandTerminal,
  closeGovTerminal as closeTerminalHandle,
  commandTerminalOfDispatch,
  reviewCommandTerminal,
  unusableReleaseReason,
} from './command-launch.ts';
import { loadDeclaredSpec, loadDeclaredSpecAny, readTaskWorkType } from './tasks.ts';
import { readWorkflowStatus } from './workflow-state.ts';
import { errorMessage, recordTaskEvent, sha256Hex, withStepTimeout } from './submissions.ts';

/** 任务级清理未完成标记（tasks.blocked_reason）。 */
export const CLEANUP_PENDING_REASON = 'cleanup_pending';

/** 归档完成事件（runCleanup 认领侧门控的真源）。 */
export const ARCHIVED_EVENT_TYPE = 'task_archived';

export const CLEANUP_EVENT_TYPES = {
  scheduled: 'cleanup_scheduled',
  itemFailed: 'cleanup_item_failed',
  receipt: 'cleanup_receipt',
  archiveFailed: 'task_archive_failed',
  claimSettled: 'claim_settled_for_cleanup',
  /** 收尾时处理了一个 gov 用命令路线开的终端：关掉了它，或者它已经退出。关不掉走 itemFailed。 */
  commandTerminalClosed: 'cleanup_command_terminal_closed',
} as const;

export type CleanupItemKind = 'env' | 'workspace' | 'dispatch' | 'terminal' | 'run-root' | 'artifact-root';

/**
 * gov 用命令路线开的终端那一项应到达的终态：关掉。它和原有的 terminal 项同一个 kind，
 * 靠 expected_state 区分：原有的那一项 ref_id 是派工号、终态 settled，做的还是停派工。
 */
export const GOV_TERMINAL_EXPECTED_STATE = 'closed';

/** 各资源项应到达的终态（销毁凭据口径，落入 expected_state 列）。 */
const EXPECTED_STATE_BY_KIND: Readonly<Record<CleanupItemKind, string>> = {
  env: 'destroyed',
  workspace: 'forgotten',
  dispatch: 'released',
  terminal: 'settled',
  // P1.1 TaskSpec v2：runRoot 是可销毁临时目录；artifactRoot 只登记保留，不删除。
  'run-root': 'destroyed',
  'artifact-root': 'retained',
};

/**
 * 执行顺序：派工项先结束派工（挂在 gov 开的终端上的，先关终端，再停派工，再释放派工），
 * 然后是终端项，再销毁容器，最后注销工作区/目录。
 */
const KIND_RANK: Readonly<Record<CleanupItemKind, number>> = {
  dispatch: 0,
  terminal: 1,
  env: 2,
  workspace: 3,
  'run-root': 4,
  'artifact-root': 5,
};

export type CleanupScope =
  | { readonly kind: 'full' }
  | { readonly kind: 'review'; readonly reviewId: string }
  | { readonly kind: 'claim'; readonly claimId: string };

export interface CleanupItemRow {
  readonly id: string;
  readonly kind: CleanupItemKind;
  readonly refId: string;
  readonly taskId: string;
  readonly expectedState: string;
  readonly status: 'pending' | 'done' | 'failed';
  readonly lastError: string | null;
}

export interface CleanupServiceDeps {
  readonly db: DatabaseSync;
  readonly config: GovConfig;
  readonly jj: JjPort;
  readonly env: EnvPort;
  readonly orca: OrcaSettlementPort;
  /** 单个清理外部步骤的 in-process 超时上限（清理无宿主 30s 信封约束，默认放宽）。 */
  readonly stepTimeoutMs?: number | undefined;
}

/** 台账行 id：(taskId, kind, refId) 确定性派生——重复登记被主键去重。 */
export function cleanupItemId(taskId: string, kind: CleanupItemKind, refId: string): string {
  return `gci_${sha256Hex(`${taskId}|${kind}|${refId}`)}`;
}

/** 要登记的一项资源；expectedState 不给时用这个 kind 的默认终态。 */
interface CleanupRef {
  readonly kind: CleanupItemKind;
  readonly refId: string;
  readonly expectedState?: string | undefined;
}

function expectedStateOf(ref: CleanupRef): string {
  return ref.expectedState ?? EXPECTED_STATE_BY_KIND[ref.kind];
}

function insertItem(db: DatabaseSync, taskId: string, ref: CleanupRef): boolean {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO cleanup_items
         (id, kind, ref_id, task_id, expected_state, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
    )
    .run(cleanupItemId(taskId, ref.kind, ref.refId), ref.kind, ref.refId, taskId, expectedStateOf(ref), now, now);
  return Number(result.changes) > 0;
}

// ---------------------------------------------------------------------------
// 资源清单推导（从库内事实出发，不信任意图事件载荷快照）
// ---------------------------------------------------------------------------

function workspaceEnvId(db: DatabaseSync, workspaceId: string | null): string | null {
  if (workspaceId === null) {
    return null;
  }
  const ws = db.prepare('SELECT env_instance_id FROM workspaces WHERE workspace_id = ?').get(workspaceId);
  return ws?.env_instance_id === null || ws?.env_instance_id === undefined ? null : String(ws.env_instance_id);
}

/**
 * 评审侧资源：评审派工 + 评审环境 + 评审工作区。评审者走命令路线时，gov 为它开的终端也
 * 算一项：句柄取自 review_created 事件。由 Orca 启动的评审者，终端随派工结算关闭。
 */
function reviewResourceRefs(
  db: DatabaseSync,
  taskId: string,
  reviewId: string,
): { dispatchId: string | null; govTerminal: string | null; envInstanceId: string | null; workspaceId: string | null } {
  const row = db
    .prepare('SELECT dispatch_id, workspace_id FROM reviews WHERE review_id = ?')
    .get(reviewId);
  if (row === undefined) {
    throw new GovError('E_REQUEST_INVALID', `评审不存在: ${reviewId}`);
  }
  const workspaceId = row.workspace_id === null ? null : String(row.workspace_id);
  return {
    dispatchId: row.dispatch_id === null ? null : String(row.dispatch_id),
    // 任务号只用来把 review_created 事件限定在这个任务里，不从别的表查它。
    govTerminal: reviewCommandTerminal(db, taskId, reviewId),
    workspaceId,
    envInstanceId: workspaceEnvId(db, workspaceId),
  };
}

/**
 * 认领侧资源：执行派工（终端同源）+ 开发环境 + 开发工作区。执行者走命令路线时，gov 为
 * 它开的终端也算一项：句柄取自步骤账本，账本里记着已经关掉的不再登记。认领没有派工号
 * 时（挂派工那一步结果不确定的认领）这一项照样登记，这种认领的终端在任务收尾时也关得掉。
 */
function claimResourceRefs(
  db: DatabaseSync,
  claimId: string,
): { dispatchId: string | null; terminalDispatch: string | null; govTerminal: string | null; envInstanceId: string | null; workspaceId: string | null } {
  const row = db
    .prepare('SELECT dispatch_id, workspace_id FROM claims WHERE claim_id = ?')
    .get(claimId);
  if (row === undefined) {
    throw new GovError('E_REQUEST_INVALID', `认领不存在: ${claimId}`);
  }
  const workspaceId = row.workspace_id === null ? null : String(row.workspace_id);
  const dispatchId = row.dispatch_id === null ? null : String(row.dispatch_id);
  const terminal = claimCommandTerminal(db, claimId);
  return {
    dispatchId,
    // terminal 项 refId 取派工 id：workerStop 是关闭 agent 终端的真实动作，
    // 终端句柄本身没有独立结算动词（T2.1 适配层口径）。
    terminalDispatch: dispatchId,
    govTerminal: terminal !== null && !terminal.closed ? terminal.handle : null,
    workspaceId,
    envInstanceId: workspaceEnvId(db, workspaceId),
  };
}

/** gov 用命令路线开的终端那一项；没有这样的终端时是空数组。 */
function govTerminalRef(handle: string | null): CleanupRef[] {
  return handle === null ? [] : [{ kind: 'terminal', refId: handle, expectedState: GOV_TERMINAL_EXPECTED_STATE }];
}

function taskCurrentOrLatestClaimId(db: DatabaseSync, taskId: string): string | null {
  const task = db.prepare('SELECT current_claim_id FROM tasks WHERE task_id = ?').get(taskId);
  if (task?.current_claim_id !== undefined && task.current_claim_id !== null) {
    return String(task.current_claim_id);
  }
  const latest = db
    .prepare('SELECT claim_id FROM claims WHERE task_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(taskId);
  return latest === undefined ? null : String(latest.claim_id);
}

/** 全量 = 认领侧 + 最新有效提交的最新一轮评审侧。 */
function fullResourceRefs(
  db: DatabaseSync,
  taskId: string,
): { claimId: string | null; reviewId: string | null } {
  const claimId = taskCurrentOrLatestClaimId(db, taskId);
  let reviewId: string | null = null;
  const row = db
    .prepare(
      `SELECT r.review_id FROM reviews r
         JOIN submissions s ON r.submission_id = s.submission_id
         JOIN claims c ON s.claim_id = c.claim_id
        WHERE c.task_id = ? ORDER BY r.rowid DESC LIMIT 1`,
    )
    .get(taskId);
  if (row !== undefined) {
    reviewId = String(row.review_id);
  }
  return { claimId, reviewId };
}

/**
 * research/experiment 派发 worker 的清理项（codex-loop iter1 HIGH）：来源/运行
 * 派发的 dispatchId 只落在 *_dispatched 事件里，不入 claims/reviews 行——全量
 * 枚举若不补扫事件，runCleanup 会在销毁 runRoot 前不 stop/release 仍在跑的
 * 采集/运行 worker。事件类型用字面量（judge.ts 同款先例，避免对 research/
 * experiments 模块的导入环）。workerStop/workerRelease 幂等（已结算视为成功），
 * 历史派发一并登记无重复副作用。
 */
function runSourceDispatchRefs(db: DatabaseSync, taskId: string): string[] {
  const rows = db
    .prepare(
      `SELECT payload_json FROM events
        WHERE task_id = ? AND type IN ('research_source_dispatched', 'experiment_run_dispatched')
        ORDER BY seq ASC`,
    )
    .all(taskId);
  const dispatchIds = new Set<string>();
  for (const row of rows) {
    try {
      const payload = JSON.parse(String(row.payload_json)) as { dispatchId?: unknown };
      if (typeof payload.dispatchId === 'string' && payload.dispatchId.length > 0) {
        dispatchIds.add(payload.dispatchId);
      }
    } catch {
      // 损坏行跳过：清理面以可解析账本为准。
    }
  }
  return [...dispatchIds];
}

// ---------------------------------------------------------------------------
// scheduleCleanup
// ---------------------------------------------------------------------------

export interface ScheduleCleanupResult {
  readonly taskId: string;
  readonly scope: CleanupScope;
  /** 本次新登记的台账行（重复登记返回空数组）。 */
  readonly newlyRegistered: readonly CleanupItemRow[];
}

/**
 * 直接登记资源台账（P1.1 起 claims 路径为 runRoot/artifactRoot 使用）：主键
 * (taskId, kind, refId) 确定性去重，重复登记幂等跳过；有新行时落
 * cleanup_scheduled 事件。与 scheduleCleanup 共用同一登记语义。
 */
export function registerCleanupItems(
  db: DatabaseSync,
  taskId: string,
  refs: ReadonlyArray<{ readonly kind: CleanupItemKind; readonly refId: string }>,
  actor: string,
): CleanupItemRow[] {
  return registerRefs(db, taskId, refs, actor, 'direct');
}

function registerRefs(
  db: DatabaseSync,
  taskId: string,
  refs: ReadonlyArray<CleanupRef>,
  actor: string,
  scopeLabel: string,
): CleanupItemRow[] {
  const newlyRegistered: CleanupItemRow[] = [];
  for (const ref of refs) {
    if (insertItem(db, taskId, ref)) {
      newlyRegistered.push({
        id: cleanupItemId(taskId, ref.kind, ref.refId),
        kind: ref.kind,
        refId: ref.refId,
        taskId,
        expectedState: expectedStateOf(ref),
        status: 'pending',
        lastError: null,
      });
    }
  }
  if (newlyRegistered.length > 0) {
    recordTaskEvent(db, taskId, CLEANUP_EVENT_TYPES.scheduled, actor, {
      scope: scopeLabel,
      items: newlyRegistered.map((item) => ({ id: item.id, kind: item.kind, refId: item.refId })),
    });
  }
  return newlyRegistered;
}

export function scheduleCleanup(
  deps: CleanupServiceDeps,
  taskId: string,
  scope: CleanupScope,
  actor: string,
): ScheduleCleanupResult {
  const db = deps.db;
  const task = db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(taskId);
  if (task === undefined) {
    throw new GovError('E_NOT_FOUND', `任务不存在: ${taskId}`);
  }

  const refs: CleanupRef[] = [];
  if (scope.kind === 'review') {
    const r = reviewResourceRefs(db, taskId, scope.reviewId);
    if (r.dispatchId !== null) refs.push({ kind: 'dispatch', refId: r.dispatchId });
    refs.push(...govTerminalRef(r.govTerminal));
    if (r.envInstanceId !== null) refs.push({ kind: 'env', refId: r.envInstanceId });
    if (r.workspaceId !== null) refs.push({ kind: 'workspace', refId: r.workspaceId });
  } else if (scope.kind === 'claim') {
    const c = claimResourceRefs(db, scope.claimId);
    if (c.dispatchId !== null) refs.push({ kind: 'dispatch', refId: c.dispatchId });
    if (c.terminalDispatch !== null) refs.push({ kind: 'terminal', refId: c.terminalDispatch });
    refs.push(...govTerminalRef(c.govTerminal));
    if (c.envInstanceId !== null) refs.push({ kind: 'env', refId: c.envInstanceId });
    if (c.workspaceId !== null) refs.push({ kind: 'workspace', refId: c.workspaceId });
  } else {
    const { claimId, reviewId } = fullResourceRefs(db, taskId);
    if (claimId !== null) {
      const c = claimResourceRefs(db, claimId);
      if (c.dispatchId !== null) refs.push({ kind: 'dispatch', refId: c.dispatchId });
      if (c.terminalDispatch !== null) refs.push({ kind: 'terminal', refId: c.terminalDispatch });
      refs.push(...govTerminalRef(c.govTerminal));
      if (c.envInstanceId !== null) refs.push({ kind: 'env', refId: c.envInstanceId });
      if (c.workspaceId !== null) refs.push({ kind: 'workspace', refId: c.workspaceId });
    }
    if (reviewId !== null) {
      const r = reviewResourceRefs(db, taskId, reviewId);
      if (r.dispatchId !== null) refs.push({ kind: 'dispatch', refId: r.dispatchId });
      refs.push(...govTerminalRef(r.govTerminal));
      if (r.envInstanceId !== null) refs.push({ kind: 'env', refId: r.envInstanceId });
      if (r.workspaceId !== null) refs.push({ kind: 'workspace', refId: r.workspaceId });
    }
    // 来源/运行派发 worker：dispatchId 只在事件里（claims/reviews 行不含），
    // 全量枚举必须补扫（codex-loop iter1）。
    for (const dispatchId of runSourceDispatchRefs(db, taskId)) {
      refs.push({ kind: 'dispatch', refId: dispatchId });
    }
  }

  const newlyRegistered = registerRefs(db, taskId, refs, actor, scope.kind);
  return { taskId, scope, newlyRegistered };
}

// ---------------------------------------------------------------------------
// runCleanup
// ---------------------------------------------------------------------------

export interface RunCleanupResult {
  readonly taskId: string;
  readonly total: number;
  readonly done: number;
  readonly failed: number;
  readonly pending: number;
  readonly items: readonly CleanupItemRow[];
}

export function cleanupItems(db: DatabaseSync, taskId: string): CleanupItemRow[] {
  return db
    .prepare(
      `SELECT id, kind, ref_id, task_id, expected_state, status, last_error
         FROM cleanup_items WHERE task_id = ?`,
    )
    .all(taskId)
    .map((row) => ({
      id: String(row.id),
      kind: row.kind as CleanupItemKind,
      refId: String(row.ref_id),
      taskId: String(row.task_id),
      expectedState: String(row.expected_state),
      status: row.status as 'pending' | 'done' | 'failed',
      lastError: row.last_error === null ? null : String(row.last_error),
    }))
    .sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || a.id.localeCompare(b.id));
}

function markItem(
  db: DatabaseSync,
  item: CleanupItemRow,
  status: 'done' | 'failed',
  lastError: string | null,
): CleanupItemRow {
  db.prepare('UPDATE cleanup_items SET status = ?, last_error = ?, updated_at = ? WHERE id = ?').run(
    status,
    lastError,
    new Date().toISOString(),
    item.id,
  );
  return { ...item, status, lastError };
}

function isArchived(db: DatabaseSync, taskId: string): boolean {
  return (
    db
      .prepare('SELECT 1 AS hit FROM events WHERE task_id = ? AND type = ? LIMIT 1')
      .get(taskId, ARCHIVED_EVENT_TYPE) !== undefined
  );
}

/**
 * 认领侧资源门控：归档完成 + 业务已到收尾面 + 无活动写入者。claim 仍 ACTIVE
 * 时由本流程就地结算（正常完成 → RELEASED，失败/取消/被替代 → FENCED）——
 * 写权限随派工停止与环境销毁在本轮收回。收尾面判定按 workType 分流：
 * engineering 看任务状态（终态或 MERGED/COMPLETED）；research/experiment 的
 * DONE/DECIDED/CANCELLED 是业务终态、不经 MERGED，以工作流状态为准。
 */
function enforceClaimGate(deps: CleanupServiceDeps, taskId: string, actor: string): void {
  const db = deps.db;
  const task = db.prepare('SELECT status, current_claim_id FROM tasks WHERE task_id = ?').get(taskId);
  if (task === undefined) {
    throw new GovError('E_NOT_FOUND', `任务不存在: ${taskId}`);
  }
  let releaseClaim: boolean;
  const workType = readTaskWorkType(db, taskId);
  if (workType === 'engineering') {
    const status = String(task.status);
    if (!['MERGED', 'COMPLETED', 'FAILED', 'CANCELLED', 'SUPERSEDED'].includes(status)) {
      throw new GovError(
        'E_CLEANUP_FAILED',
        `任务状态 ${status} 未到收尾面，不允许清理认领侧资源: ${taskId}`,
      );
    }
    releaseClaim = status === 'MERGED' || status === 'COMPLETED';
  } else {
    const wf = readWorkflowStatus(db, taskId);
    if (!['DONE', 'DECIDED', 'CANCELLED'].includes(wf.status)) {
      throw new GovError(
        'E_CLEANUP_FAILED',
        `工作流状态 ${wf.status} 未到业务终态(DONE/DECIDED/CANCELLED)，不允许清理认领侧资源: ${taskId}`,
      );
    }
    releaseClaim = wf.status === 'DONE' || wf.status === 'DECIDED';
  }
  if (!isArchived(db, taskId)) {
    throw new GovError('E_CLEANUP_FAILED', `归档未完成，拒绝清理认领侧资源（先 archive）: ${taskId}`);
  }
  const claimId = task.current_claim_id === null ? null : String(task.current_claim_id);
  if (claimId === null) {
    return;
  }
  const claim = db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claimId);
  if (claim === undefined || String(claim.status) !== 'ACTIVE') {
    return;
  }
  const next = releaseClaim ? 'RELEASED' : 'FENCED';
  applyClaimTransition(db, claimId, next);
  recordTaskEvent(db, taskId, CLEANUP_EVENT_TYPES.claimSettled, actor, { claimId, from: 'ACTIVE', to: next });
}

export async function runCleanup(
  deps: CleanupServiceDeps,
  input: { taskId: string; actor: string },
): Promise<RunCleanupResult> {
  const db = deps.db;
  const stepTimeoutMs = deps.stepTimeoutMs ?? 60_000;
  const task = db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(input.taskId);
  if (task === undefined) {
    throw new GovError('E_NOT_FOUND', `任务不存在: ${input.taskId}`);
  }

  const before = cleanupItems(db, input.taskId);
  if (before.length === 0) {
    return { taskId: input.taskId, total: 0, done: 0, failed: 0, pending: 0, items: [] };
  }

  // P1.2：research/experiment 的根目录项门控 + 归档前置（完成/取消均经
  // archive+cleanup，且 runRoot 只有归档成功后才可销毁）。工作流未到业务终态
  // （进行态或 PARKED——恢复需要资源在位）时拒绝执行根目录项。工程任务归档
  // 仍由 merges/children 完成链负责，此处零改动。归档失败 → run-root/
  // artifact-root 项 failed、全部目录保留、任务 cleanup_pending（重跑
  // runCleanup 即重试，幂等）；本轮跳过认领侧门控与其余项（其要求先归档）。
  const workType = readTaskWorkType(db, input.taskId);
  if (workType !== 'engineering' && before.some((item) => item.kind === 'run-root' || item.kind === 'artifact-root')) {
    const wf = readWorkflowStatus(db, input.taskId);
    if (!['DONE', 'DECIDED', 'CANCELLED'].includes(wf.status)) {
      throw new GovError(
        'E_CLEANUP_FAILED',
        `工作流状态 ${wf.status} 未到业务终态(DONE/DECIDED/CANCELLED)，拒绝清理根目录: ${input.taskId}`,
      );
    }
    if (!isArchived(db, input.taskId)) {
      try {
        archiveTask(deps, { taskId: input.taskId, actor: input.actor });
      } catch (err) {
        const message = `归档失败，全部目录保留: ${errorMessage(err)}`;
        const rootOutcomes: CleanupItemRow[] = [];
        for (const item of before.filter((row) => row.kind === 'run-root' || row.kind === 'artifact-root')) {
          rootOutcomes.push(markItem(db, item, 'failed', message));
          recordTaskEvent(db, input.taskId, CLEANUP_EVENT_TYPES.itemFailed, input.actor, {
            id: item.id,
            kind: item.kind,
            refId: item.refId,
            message,
            uncertain: false,
          });
        }
        db.prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE task_id = ?').run(
          CLEANUP_PENDING_REASON,
          new Date().toISOString(),
          input.taskId,
        );
        recordTaskEvent(db, input.taskId, CLEANUP_EVENT_TYPES.receipt, input.actor, {
          total: rootOutcomes.length,
          done: 0,
          failed: rootOutcomes.length,
          pending: 0,
          items: rootOutcomes.map((item) => ({
            kind: item.kind,
            refId: item.refId,
            expectedState: item.expectedState,
            status: item.status,
          })),
        });
        return {
          taskId: input.taskId,
          total: rootOutcomes.length,
          done: 0,
          failed: rootOutcomes.length,
          pending: 0,
          items: rootOutcomes,
        };
      }
    }
  }

  // 认领侧项存在时先过门控（评审侧资源销毁不依赖任务结局，无门控）。
  const claimId = taskCurrentOrLatestClaimId(db, input.taskId);
  const claimItemIds = new Set<string>();
  if (claimId !== null) {
    const c = claimResourceRefs(db, claimId);
    if (c.dispatchId !== null) {
      claimItemIds.add(cleanupItemId(input.taskId, 'dispatch', c.dispatchId));
      // terminal 与 dispatch 同源（claimResourceRefs），?? 仅收窄 null 类型。
      claimItemIds.add(cleanupItemId(input.taskId, 'terminal', c.terminalDispatch ?? c.dispatchId));
    }
    if (c.govTerminal !== null) claimItemIds.add(cleanupItemId(input.taskId, 'terminal', c.govTerminal));
    if (c.envInstanceId !== null) claimItemIds.add(cleanupItemId(input.taskId, 'env', c.envInstanceId));
    if (c.workspaceId !== null) claimItemIds.add(cleanupItemId(input.taskId, 'workspace', c.workspaceId));
  }
  if (before.some((item) => claimItemIds.has(item.id))) {
    enforceClaimGate(deps, input.taskId, input.actor);
  }

  const outcomes: CleanupItemRow[] = [];
  for (const item of before) {
    if (item.status === 'done') {
      outcomes.push(item);
      continue;
    }
    try {
      await executeItem(deps, item, stepTimeoutMs, input.actor);
      outcomes.push(markItem(db, item, 'done', null));
    } catch (err) {
      const message = errorMessage(err);
      const failed = markItem(db, item, 'failed', message);
      outcomes.push(failed);
      recordTaskEvent(db, input.taskId, CLEANUP_EVENT_TYPES.itemFailed, input.actor, {
        id: item.id,
        kind: item.kind,
        refId: item.refId,
        message,
        uncertain: err instanceof GovError && err.code === 'E_TIMEOUT',
      });
      // 单项失败不阻塞其他项（§8.6）：继续逐项执行。
    }
  }

  const failed = outcomes.filter((item) => item.status === 'failed').length;
  const done = outcomes.filter((item) => item.status === 'done').length;
  const pending = outcomes.filter((item) => item.status === 'pending').length;
  if (failed + pending > 0) {
    db.prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE task_id = ?').run(
      CLEANUP_PENDING_REASON,
      new Date().toISOString(),
      input.taskId,
    );
  } else {
    db.prepare(
      'UPDATE tasks SET blocked_reason = NULL, updated_at = ? WHERE task_id = ? AND blocked_reason = ?',
    ).run(new Date().toISOString(), input.taskId, CLEANUP_PENDING_REASON);
  }

  recordTaskEvent(db, input.taskId, CLEANUP_EVENT_TYPES.receipt, input.actor, {
    total: outcomes.length,
    done,
    failed,
    pending,
    items: outcomes.map((item) => ({
      kind: item.kind,
      refId: item.refId,
      expectedState: item.expectedState,
      status: item.status,
    })),
  });

  return { taskId: input.taskId, total: outcomes.length, done, failed, pending, items: outcomes };
}

/**
 * 单项执行：每项幂等（env.destroy 容器缺席视为成功；jj/orca 均幂等）。actor 只在关 gov 开的
 * 终端时用到：关掉之后要记事件。
 */
async function executeItem(
  deps: CleanupServiceDeps,
  item: CleanupItemRow,
  stepTimeoutMs: number,
  actor: string,
): Promise<void> {
  const db = deps.db;
  if (item.kind === 'run-root') {
    // runRoot 只有在归档成功后才可删除（task_archived 事件为真源）；未归档
    // 即 failed 转人工（cleanup_pending 可重试），目录保留。
    if (!isArchived(db, item.taskId)) {
      throw new GovError(
        'E_CLEANUP_FAILED',
        `runRoot 销毁前置归档未完成(先 archive), 目录保留: ${item.refId}`,
      );
    }
    // 临时区守卫同 prepareRunRoot：台账行异常时宁可残留也不误删异位目录；
    // 严格子目录口径——等于临时区根本身的 refId 同样拒绝（codex-loop iter1）。
    if (!isInsideTempArea(item.refId)) {
      throw new GovError(
        'E_CLEANUP_FAILED',
        `runRoot 不在系统临时区, 拒绝删除(转人工): ${item.refId}`,
      );
    }
    rmSync(item.refId, { recursive: true, force: true });
    return;
  }
  if (item.kind === 'artifact-root') {
    // artifactRoot 是交付目录：只归档（archiveTask 已随清理前置执行）和保留，
    // 任何清理路径不得删除，也不依赖 confirmMerge。
    return;
  }
  if (item.kind === 'dispatch') {
    // 挂在 gov 开的终端上的派工先关终端：这种派工还在运行时 worker-stop 停不掉，关掉终端
    // 它才结束。关不掉时这一项记失败，不去停一个停不掉的派工。
    const govTerminal = commandTerminalOfDispatch(db, item.taskId, item.refId);
    if (govTerminal !== null) {
      await closeGovTerminal(deps, item.taskId, govTerminal.handle, stepTimeoutMs, actor, item.refId);
    }
    // 已结算才 release；未结算先 stop。stop 本身幂等（已结算 → alreadySettled、
    // 无进程动作，T2.1 实测），故无条件先 stop 再 release，不猜状态枚举。
    await withStepTimeout(deps.orca.workerStop(item.refId), stepTimeoutMs, `cleanup_stop_${item.refId}`);
    const released = await withStepTimeout(deps.orca.workerRelease(item.refId), stepTimeoutMs, `cleanup_release_${item.refId}`);
    if (govTerminal !== null) {
      // 这种派工的释放回执是 retained、external_terminal，不是 released；别的 retained 不算完成。
      const problem = unusableReleaseReason(released.raw);
      if (problem !== null) {
        throw new GovError('E_CLEANUP_FAILED', `派工 ${item.refId} 没有释放完成: ${problem}`);
      }
    }
    return;
  }
  if (item.kind === 'terminal') {
    if (item.expectedState === GOV_TERMINAL_EXPECTED_STATE) {
      await closeGovTerminalItem(deps, item, stepTimeoutMs, actor);
      return;
    }
    await withStepTimeout(deps.orca.workerStop(item.refId), stepTimeoutMs, `cleanup_terminal_${item.refId}`);
    return;
  }
  if (item.kind === 'env' || item.kind === 'workspace') {
    assertGovTerminalSettled(db, item);
  }
  if (item.kind === 'env') {
    await withStepTimeout(deps.env.destroy(item.refId), stepTimeoutMs, `cleanup_destroy_${item.refId}`);
    db.prepare('UPDATE workspaces SET env_status = NULL WHERE env_instance_id = ?').run(item.refId);
    return;
  }
  assertEnvItemDone(db, item);
  // workspace：forget 注销（幂等：已注销的 "No workspace named" 视为完成）+ 目录删除。
  const ws = db
    .prepare('SELECT jj_workspace_name, host_path FROM workspaces WHERE workspace_id = ?')
    .get(item.refId);
  if (ws === undefined) {
    throw new GovError('E_CLEANUP_FAILED', `工作区行缺失，无法清理: ${item.refId}`);
  }
  const name = ws.jj_workspace_name === null ? null : String(ws.jj_workspace_name);
  if (name !== null) {
    try {
      await withStepTimeout(deps.jj.workspaceForget(name), stepTimeoutMs, `cleanup_forget_${name}`);
    } catch (err) {
      if (!/No workspace named/i.test(errorMessage(err))) {
        throw err;
      }
    }
  }
  const hostPath = ws.host_path === null ? null : String(ws.host_path);
  if (hostPath !== null) {
    const spec = loadDeclaredSpec(db, item.taskId, deps.config);
    const repo = deps.config.repos.find((r) => r.repoId === spec.repoId);
    const problem = await removeGovWorkspaceDir({ workspaceHostPath: hostPath, repoHostPath: repo?.hostPath ?? '' });
    if (problem !== null) {
      throw new GovError('E_CLEANUP_FAILED', `工作区目录没有删除: ${problem}`);
    }
  }
  db.prepare('UPDATE workspaces SET cleanup_status = ?, env_status = NULL WHERE workspace_id = ?').run(
    'released',
    item.refId,
  );
}

/**
 * 删除 gov 的工作区目录，守卫和删除放在一起。认领准备失败的回滚、认领释放、建评审失败的
 * 回收、任务收尾的工作区项、恢复面标记失败后的回收，原先各写一遍「拼出工作区根，再和工作区
 * 路径比前缀」，比不上就跳过删除，也不报错。配置里的仓库路径是符号链接时，拼出来的根和
 * realpath 之后的工作区路径对不上，目录就留下来了（2026-11-29 实测：/tmp 和 /private/tmp）。
 *
 * 比较之前先把拼出来的根换成真实路径；根还不存在时对仓库路径做，再拼上 .gov-workspaces。
 * 比较仍然不成立时不删，返回原因，调用方把它记进回滚错误，或者把清理项记成失败。
 *
 * 删除时容器卸载、挂载面的收尾可能还在写这个目录，rmSync 会报 ENOTEMPTY（集成实测一次、
 * 复跑即消失的瞬时形态）。只对这一种错误做有界等待，别的错误照抛；等满之后最后一次删除
 * 再失败就上抛，不静默吞掉。删掉了返回 null。容器本身还没有销毁时不归这里等：任务收尾的
 * 工作区项先看容器项有没有完成，见 assertEnvItemDone。
 */
export async function removeGovWorkspaceDir(input: {
  readonly workspaceHostPath: string;
  readonly repoHostPath: string;
}): Promise<string | null> {
  const joinedRoot = join(input.repoHostPath, '.gov-workspaces');
  let realRoot: string;
  try {
    realRoot = realpathSync(joinedRoot);
  } catch {
    try {
      realRoot = join(realpathSync(input.repoHostPath), '.gov-workspaces');
    } catch {
      return `找不到仓库目录，没法确认工作区在 gov 的工作区根下，没有删除: ${input.workspaceHostPath}（配置里的仓库路径是 ${input.repoHostPath}）`;
    }
  }
  if (input.workspaceHostPath !== realRoot && !input.workspaceHostPath.startsWith(`${realRoot}/`)) {
    return `工作区不在 gov 的工作区根下，没有删除: ${input.workspaceHostPath}（根是 ${realRoot}）`;
  }
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      rmSync(input.workspaceHostPath, { recursive: true, force: true });
      return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOTEMPTY') {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  rmSync(input.workspaceHostPath, { recursive: true, force: true });
  return null;
}

/** 装配进来的 Orca 端口没有关终端的方法时抛错：终端是 gov 开的，没有别的东西会关它。 */
function terminalPortOf(deps: CleanupServiceDeps, handle: string) {
  const port = asTerminalPort(deps.orca);
  if (port === null) {
    throw new GovError('E_CLEANUP_FAILED', `终端 ${handle} 是 gov 开的，但装配进来的 Orca 端口没有关终端的方法，终端没有关`);
  }
  return port;
}

/**
 * 派工项收尾时关掉它挂在下面的那个 gov 开的终端。关终端就是停这种派工：Orca 把 gov 开的
 * 终端看成外部的，不替调用方关，派工还在运行时 worker-stop 停不掉。关掉了终端，派工才
 * 变成失败、进程已退出，之后的 stop、release 才有回执。关不掉时这一项记失败。
 */
async function closeGovTerminal(
  deps: CleanupServiceDeps,
  taskId: string,
  handle: string,
  stepTimeoutMs: number,
  actor: string,
  dispatchId: string,
): Promise<void> {
  const closedNow = await closeGovTerminalOrThrow(deps, handle, stepTimeoutMs);
  recordTaskEvent(deps.db, taskId, CLEANUP_EVENT_TYPES.commandTerminalClosed, actor, {
    terminal: handle,
    dispatchId,
    ...(closedNow ? { closedBy: 'dispatch' } : { alreadyExited: true }),
  });
}

/**
 * gov 开的终端自己那一项。派工项已经把终端关掉时，这里读到的是已经退出，不用再动；终端
 * 上没有派工（挂派工那一步结果不确定的认领）或者派工项没关成时，由这一项来关。它自己
 * 关掉的时候才记事件。
 */
async function closeGovTerminalItem(
  deps: CleanupServiceDeps,
  item: CleanupItemRow,
  stepTimeoutMs: number,
  actor: string,
): Promise<void> {
  const closedNow = await closeGovTerminalOrThrow(deps, item.refId, stepTimeoutMs);
  if (!closedNow) {
    return;
  }
  recordTaskEvent(deps.db, item.taskId, CLEANUP_EVENT_TYPES.commandTerminalClosed, actor, {
    terminal: item.refId,
    closedBy: 'terminal',
  });
}

/** 返回这次是不是真的关了；终端已经退出时返回 false。 */
async function closeGovTerminalOrThrow(deps: CleanupServiceDeps, handle: string, stepTimeoutMs: number): Promise<boolean> {
  try {
    return await closeTerminalHandle(terminalPortOf(deps, handle), handle, stepTimeoutMs);
  } catch (err) {
    throw new GovError('E_CLEANUP_FAILED', `终端 ${handle} 没有关掉: ${errorMessage(err)}`);
  }
}

/**
 * 这一项容器或工作区所属的认领或评审，执行者是不是挂在 gov 开的终端上；是就给出那个终端。
 * 账本里记着认领的终端已经关掉时返回 null：那时不再登记终端项，也没有什么要等的。评审
 * 行上没有工作区号，或者这个认领没有走命令路线时，也是 null。
 */
function govTerminalOfResource(db: DatabaseSync, item: CleanupItemRow): { readonly handle: string } | null {
  const { kind, refId } = item;
  const workspaceId =
    kind === 'workspace' ? refId : (db.prepare('SELECT workspace_id FROM workspaces WHERE env_instance_id = ?').get(refId)?.workspace_id ?? null);
  if (workspaceId === null) {
    return null;
  }
  const claim = db.prepare('SELECT claim_id FROM claims WHERE workspace_id = ?').get(workspaceId);
  if (claim !== undefined) {
    const terminal = claimCommandTerminal(db, String(claim.claim_id));
    return terminal === null || terminal.closed ? null : { handle: terminal.handle };
  }
  const review = db.prepare('SELECT review_id FROM reviews WHERE workspace_id = ?').get(workspaceId);
  const handle = review === undefined ? null : reviewCommandTerminal(db, item.taskId, String(review.review_id));
  return handle === null ? null : { handle };
}

/**
 * 执行者挂在 gov 开的终端上时，它的容器和工作区要等终端那一项完成再动：终端还开着就是
 * 执行者还可能在里面跑，这时销毁容器、删工作区目录，执行者就在一个已经删掉的目录里干活。
 * 终端那一项没有登记，或者已经登记但是没有完成，这一项都记失败，下次重试。
 */
function assertGovTerminalSettled(db: DatabaseSync, item: CleanupItemRow): void {
  const govTerminal = govTerminalOfResource(db, item);
  if (govTerminal === null) {
    return;
  }
  const terminalItem = db
    .prepare('SELECT status FROM cleanup_items WHERE id = ?')
    .get(cleanupItemId(item.taskId, 'terminal', govTerminal.handle));
  if (terminalItem === undefined || String(terminalItem.status) !== 'done') {
    throw new GovError(
      'E_CLEANUP_FAILED',
      `执行者挂在 gov 开的终端 ${govTerminal.handle} 上，终端的清理项${terminalItem === undefined ? '还没有登记' : `是 ${String(terminalItem.status)}`}，` +
        `这时不${item.kind === 'env' ? '销毁容器' : '删除工作区目录'}: ${item.refId}`,
    );
  }
}

/**
 * 工作区项等它所属工作区的容器项完成再动。容器还在时这个目录删不掉：容器挂着它，rmSync 报
 * ENOTEMPTY，removeGovWorkspaceDir 的有界等待等满也还是失败。2026-11-30 的集成测试里，开发
 * 环境的销毁被注入失败，工作区项等满有界等待之后仍然以 ENOTEMPTY 失败。所以容器项不是 done 时，
 * 工作区项不注销工作区、不删目录，直接记失败，写明在等哪一项；下次重试时容器项完成了再往下做。
 * 这个工作区没有登记容器项时不设这道检查。命令路线和 --agent 路线共用这一段，检查对两条路线
 * 一样生效。
 */
function assertEnvItemDone(db: DatabaseSync, item: CleanupItemRow): void {
  const envInstanceId = workspaceEnvId(db, item.refId);
  if (envInstanceId === null) {
    return;
  }
  const envItemId = cleanupItemId(item.taskId, 'env', envInstanceId);
  const envItem = db.prepare('SELECT status FROM cleanup_items WHERE id = ?').get(envItemId);
  if (envItem === undefined || String(envItem.status) === 'done') {
    return;
  }
  throw new GovError(
    'E_CLEANUP_FAILED',
    `这个工作区的容器项还没有完成，工作区先不注销、目录也不删，等容器那一项完成后再试。` +
      `容器 ${envInstanceId} 的清理项 ${envItemId} 是 ${String(envItem.status)}。工作区: ${item.refId}`,
  );
}

// ---------------------------------------------------------------------------
// 意图事件消费者（触发点接线）
// ---------------------------------------------------------------------------

export interface ConsumeCleanupIntentsResult {
  readonly taskId: string;
  readonly consumed: number;
  readonly newlyRegistered: number;
}

/**
 * 消费任务的 cleanup_intent 事件并登记对应范围。幂等：台账主键去重使重复
 * 消费无副作用。reason 口径：task_failed/task_cancelled/task_superseded → 全量；
 * 其余（评审结论受理、中止、rebase 作废）→ 评审侧资源。
 */
export function consumeCleanupIntents(
  deps: CleanupServiceDeps,
  input: { taskId: string; actor: string },
): ConsumeCleanupIntentsResult {
  const db = deps.db;
  const rows = db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC')
    .all(input.taskId, 'cleanup_intent');
  let consumed = 0;
  let newlyRegistered = 0;
  for (const row of rows) {
    let payload: {
      reason?: unknown;
      claim?: { claimId?: unknown } | undefined;
      review?: { reviewId?: unknown } | undefined;
    };
    try {
      payload = JSON.parse(String(row.payload_json));
    } catch {
      continue;
    }
    const reason = typeof payload.reason === 'string' ? payload.reason : '';
    const reviewId = typeof payload.review?.reviewId === 'string' ? payload.review.reviewId : null;
    const claimId = typeof payload.claim?.claimId === 'string' ? payload.claim.claimId : null;
    let scope: CleanupScope | undefined;
    if (
      reason === 'task_failed' ||
      reason === 'task_cancelled' ||
      reason === 'task_superseded' ||
      // P1.2：工作流业务终态（DONE/DECIDED/CANCELLED）同样全量收尾。
      reason === 'workflow_terminal'
    ) {
      scope = { kind: 'full' };
    } else if (reviewId !== null) {
      scope = { kind: 'review', reviewId };
    } else if (claimId !== null) {
      scope = { kind: 'claim', claimId };
    }
    if (scope === undefined) {
      continue;
    }
    consumed += 1;
    newlyRegistered += scheduleCleanup(deps, input.taskId, scope, input.actor).newlyRegistered.length;
  }
  return { taskId: input.taskId, consumed, newlyRegistered };
}

// ---------------------------------------------------------------------------
// archiveTask
// ---------------------------------------------------------------------------

export interface ArchiveResult {
  readonly taskId: string;
  readonly dir: string;
  readonly fileCount: number;
  readonly evidenceCopied: number;
  readonly idempotentReplay: boolean;
}

/** 任务的全部回执快照（库内行 + 事件流 + 关联 operations 回执）。 */
function buildDbSnapshot(db: DatabaseSync, taskId: string): Record<string, unknown> {
  const rows = <T extends Record<string, unknown>>(sql: string) => db.prepare(sql).all(taskId) as T[];
  return {
    task: db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId),
    // claims 不带 token_hash：归档不落任何凭据哈希。
    claims: rows(
      'SELECT claim_id, task_id, dispatch_id, claimer_session, terminal_handle, workspace_id, status, created_at, updated_at FROM claims WHERE task_id = ?',
    ),
    workspaces: db
      .prepare(
        `SELECT w.* FROM workspaces w WHERE w.workspace_id IN (
           SELECT workspace_id FROM claims WHERE task_id = ?
           UNION
           SELECT r.workspace_id FROM reviews r
             JOIN submissions s ON r.submission_id = s.submission_id
             JOIN claims c ON s.claim_id = c.claim_id
            WHERE c.task_id = ? AND r.workspace_id IS NOT NULL
         )`,
      )
      .all(taskId, taskId),
    submissions: db
      .prepare(
        `SELECT s.* FROM submissions s JOIN claims c ON s.claim_id = c.claim_id WHERE c.task_id = ?`,
      )
      .all(taskId),
    reviews: db
      .prepare(
        `SELECT r.* FROM reviews r
           JOIN submissions s ON r.submission_id = s.submission_id
           JOIN claims c ON s.claim_id = c.claim_id
          WHERE c.task_id = ?`,
      )
      .all(taskId),
    findings: db
      .prepare(
        `SELECT f.* FROM findings f
           JOIN reviews r ON f.review_id = r.review_id
           JOIN submissions s ON r.submission_id = s.submission_id
           JOIN claims c ON s.claim_id = c.claim_id
          WHERE c.task_id = ?`,
      )
      .all(taskId),
    evidence: db
      .prepare(
        `SELECT e.* FROM evidence e
           JOIN reviews r ON e.review_id = r.review_id
           JOIN submissions s ON r.submission_id = s.submission_id
           JOIN claims c ON s.claim_id = c.claim_id
          WHERE c.task_id = ?`,
      )
      .all(taskId),
    merges: db
      .prepare(
        `SELECT m.* FROM merges m
           JOIN submissions s ON m.submission_id = s.submission_id
           JOIN claims c ON s.claim_id = c.claim_id
          WHERE c.task_id = ?`,
      )
      .all(taskId),
    events: db
      .prepare('SELECT seq, type, actor, payload_json, payload_hash, created_at FROM events WHERE task_id = ? ORDER BY seq ASC')
      .all(taskId),
    // P1.2 工作流档案（engineering 任务为 null/空数组，加法键不影响旧档）。
    workflowState:
      db.prepare('SELECT task_id, work_type, status, updated_at FROM workflow_states WHERE task_id = ?').get(taskId) ??
      null,
    workflowEvidence: db
      .prepare(
        'SELECT evidence_id, task_id, kind, payload_json, corrects_evidence_id, recorded_by, recorded_at FROM workflow_evidence WHERE task_id = ? ORDER BY rowid ASC',
      )
      .all(taskId),
    operatorExemptions: db
      .prepare(
        'SELECT exemption_id, task_id, gate, operator, reason, exempted_at FROM operator_exemptions WHERE task_id = ? ORDER BY rowid ASC',
      )
      .all(taskId),
  };
}

function buildOperationsSnapshot(db: DatabaseSync, taskId: string): unknown {
  const claimIds = (db.prepare('SELECT claim_id FROM claims WHERE task_id = ?').all(taskId) as Array<{ claim_id: string }>).map(
    (row) => String(row.claim_id),
  );
  const submissionIds = (
    db
      .prepare(
        'SELECT s.submission_id FROM submissions s JOIN claims c ON s.claim_id = c.claim_id WHERE c.task_id = ?',
      )
      .all(taskId) as Array<{ submission_id: string }>
  ).map((row) => String(row.submission_id));
  const rows: unknown[] = [];
  for (const claimId of claimIds) {
    rows.push(
      ...db
        .prepare("SELECT request_id, kind, status, current_step, receipt_json, error_code, created_at, updated_at FROM operations WHERE request_id LIKE ?")
        .all(`claim:${claimId}:%`),
    );
  }
  for (const submissionId of submissionIds) {
    rows.push(
      ...db
        .prepare("SELECT request_id, kind, status, current_step, receipt_json, error_code, created_at, updated_at FROM operations WHERE request_id LIKE ?")
        .all(`merge:${submissionId}:%`),
    );
  }
  return rows;
}

interface EvidenceCopyPlan {
  readonly criterionId: string;
  readonly path: string;
  readonly expectedHash: string | null;
}

/** 单个根目录的归档结果（P1.2）：源缺失如实记录，不伪造产物。 */
export interface ArchivedRoot {
  readonly source: string;
  readonly status: 'copied' | 'missing';
  readonly files: ReadonlyArray<{ readonly name: string; readonly bytes: number; readonly sha256: string }>;
}

/**
 * 递归复制一个根目录到归档目录 <label>/ 下，逐文件记 sha256（§13.8：读取时
 * 可复验）。目录缺失记 missing（archiveTask 对 missing 不视为失败——交付目录
 * 可能从未创建；事实进 manifest）。符号链接等非普通文件跳过。
 */
function archiveRootTree(
  dir: string,
  label: string,
  sourceRoot: string,
  written: Array<{ name: string; bytes: number; sha256: string }>,
): ArchivedRoot {
  const files: Array<{ name: string; bytes: number; sha256: string }> = [];
  try {
    if (!statSync(sourceRoot).isDirectory()) {
      return { source: sourceRoot, status: 'missing', files };
    }
  } catch {
    return { source: sourceRoot, status: 'missing', files };
  }
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(sourceRoot, rel), { withFileTypes: true })) {
      const relPath = rel === '' ? entry.name : join(rel, entry.name);
      if (entry.isDirectory()) {
        walk(relPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const content = readFileSync(join(sourceRoot, relPath));
      const name = `${label}/${relPath}`;
      mkdirSync(join(dir, label, rel), { recursive: true });
      writeFileSync(join(dir, name), content);
      const record = { name, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') };
      files.push(record);
      written.push(record);
    }
  };
  walk('');
  return { source: sourceRoot, status: 'copied', files };
}

/**
 * 归档：archiveRoot/<taskId>/ 下落任务书全文、库内回执快照、operations 回执与
 * evidence 产物（内容哈希校验后落盘；文件缺失/哈希不符如实记入 manifest，不伪造
 * 产物）。幂等：已归档（task_archived 事件为真源）直接回放。任何落盘失败 →
 * 任务置 cleanup_pending、不删任何资源，抛 E_ARCHIVE_FAILED。
 */
export function archiveTask(
  deps: CleanupServiceDeps,
  input: { taskId: string; actor: string },
): ArchiveResult {
  const db = deps.db;
  const task = db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(input.taskId);
  if (task === undefined) {
    throw new GovError('E_NOT_FOUND', `任务不存在: ${input.taskId}`);
  }
  if (isArchived(db, input.taskId)) {
    const dir = join(deps.config.archiveRoot, input.taskId);
    return { taskId: input.taskId, dir, fileCount: 0, evidenceCopied: 0, idempotentReplay: true };
  }

  try {
    const specAny = loadDeclaredSpecAny(db, input.taskId, deps.config);
    const dir = join(deps.config.archiveRoot, input.taskId);
    mkdirSync(dir, { recursive: true });
    const written: Array<{ name: string; bytes: number; sha256: string }> = [];
    const writeFile = (name: string, content: string): void => {
      writeFileSync(join(dir, name), content, 'utf8');
      written.push({ name, bytes: Buffer.byteLength(content, 'utf8'), sha256: sha256Hex(content) });
    };

    writeFile('task-spec.json', JSON.stringify(specAny, null, 2));
    writeFile('db-snapshot.json', JSON.stringify(buildDbSnapshot(db, input.taskId), null, 2));
    writeFile('operations.json', JSON.stringify(buildOperationsSnapshot(db, input.taskId), null, 2));

    // P1.2 分流：research/experiment 无工程验收标准与评审工作区，归档面是
    // v2 任务书 + 库内快照（含 workflow_evidence/operator_exemptions）+ 两个
    // 根目录的内容复制（runRoot 销毁前保全、artifactRoot 留档）。工程路径
    // 逐字保持（v2 engineering 经 asEngineeringSpec 投影后与 v1 同形）。
    if (workTypeOf(specAny) !== 'engineering') {
      const runSpec = asRunOrientedSpec(specAny);
      const roots = [
        archiveRootTree(dir, 'run-root', runSpec.runRoot, written),
        archiveRootTree(dir, 'artifact-root', runSpec.artifactRoot, written),
      ];
      const manifest = {
        taskId: input.taskId,
        archivedAt: new Date().toISOString(),
        workType: workTypeOf(specAny),
        files: written,
        roots,
      };
      const manifestJson = JSON.stringify(manifest, null, 2);
      writeFileSync(join(dir, 'archive-manifest.json'), manifestJson, 'utf8');
      recordTaskEvent(db, input.taskId, ARCHIVED_EVENT_TYPE, input.actor, {
        dir,
        fileCount: written.length + 1,
        manifestSha256: sha256Hex(manifestJson),
      });
      return {
        taskId: input.taskId,
        dir,
        fileCount: written.length + 1,
        evidenceCopied: roots.reduce((sum, root) => sum + root.files.length, 0),
        idempotentReplay: false,
      };
    }
    const spec = asEngineeringSpec(specAny);

    // evidence 产物：artifact 标准的期望哈希取该 criterion 最新评审证据行；
    // 候选来源按「归档先于清理」假设：开发工作区与评审工作区仍可能存在。
    const plans: EvidenceCopyPlan[] = spec.acceptanceCriteria
      .filter((c) => c.type === 'artifact')
      .map((c) => ({ criterionId: c.criterionId, path: c.config.path, expectedHash: null }))
      .map((plan) => {
        const row = db
          .prepare(
            `SELECT e.content_hash FROM evidence e
               JOIN reviews r ON e.review_id = r.review_id
               JOIN submissions s ON r.submission_id = s.submission_id
               JOIN claims cl ON s.claim_id = cl.claim_id
              WHERE cl.task_id = ? AND e.criterion_id = ?
              ORDER BY e.rowid DESC LIMIT 1`,
          )
          .get(input.taskId, plan.criterionId);
        return { ...plan, expectedHash: row?.content_hash === null || row?.content_hash === undefined ? null : String(row.content_hash) };
      });

    const wsRows = db
      .prepare(
        `SELECT w.host_path FROM workspaces w WHERE w.host_path IS NOT NULL AND w.workspace_id IN (
           SELECT workspace_id FROM claims WHERE task_id = ?
           UNION
           SELECT r.workspace_id FROM reviews r
             JOIN submissions s ON r.submission_id = s.submission_id
             JOIN claims c ON s.claim_id = c.claim_id
            WHERE c.task_id = ? AND r.workspace_id IS NOT NULL
         )`,
      )
      .all(input.taskId, input.taskId)
      .map((row) => String(row.host_path));
    const evidenceManifest: Array<Record<string, unknown>> = [];
    let evidenceCopied = 0;
    for (const plan of plans) {
      const record: Record<string, unknown> = {
        criterionId: plan.criterionId,
        path: plan.path,
        expectedHash: plan.expectedHash,
      };
      let copied = false;
      for (const hostPath of wsRows) {
        const candidate = join(hostPath, plan.path);
        let content: Buffer;
        try {
          content = readFileSync(candidate);
        } catch {
          continue;
        }
        const actualHash = createHash('sha256').update(content).digest('hex');
        if (plan.expectedHash !== null && actualHash !== plan.expectedHash) {
          record['status'] = 'hash_mismatch';
          record['source'] = candidate;
          break;
        }
        const destName = `evidence/${plan.criterionId}__${basename(plan.path)}`;
        mkdirSync(join(dir, 'evidence'), { recursive: true });
        writeFileSync(join(dir, destName), content);
        written.push({ name: destName, bytes: content.length, sha256: actualHash });
        record['status'] = 'copied';
        record['source'] = candidate;
        copied = true;
        break;
      }
      if (!copied && record['status'] === undefined) {
        record['status'] = 'missing';
      }
      if (record['status'] === 'copied') {
        evidenceCopied += 1;
      }
      evidenceManifest.push(record);
    }

    const manifest = {
      taskId: input.taskId,
      archivedAt: new Date().toISOString(),
      files: written,
      evidence: evidenceManifest,
    };
    const manifestJson = JSON.stringify(manifest, null, 2);
    writeFileSync(join(dir, 'archive-manifest.json'), manifestJson, 'utf8');

    recordTaskEvent(db, input.taskId, ARCHIVED_EVENT_TYPE, input.actor, {
      dir,
      fileCount: written.length + 1,
      manifestSha256: sha256Hex(manifestJson),
    });
    return {
      taskId: input.taskId,
      dir,
      fileCount: written.length + 1,
      evidenceCopied,
      idempotentReplay: false,
    };
  } catch (err) {
    // 归档失败不删任何资源：任务停在 cleanup_pending 等人工修复后重试。
    db.prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE task_id = ?').run(
      CLEANUP_PENDING_REASON,
      new Date().toISOString(),
      input.taskId,
    );
    recordTaskEvent(db, input.taskId, CLEANUP_EVENT_TYPES.archiveFailed, input.actor, {
      message: errorMessage(err),
    });
    throw new GovError('E_ARCHIVE_FAILED', `归档失败(资源保留，任务置 cleanup_pending): ${errorMessage(err)}`);
  }
}
