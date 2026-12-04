/**
 * 完成操作恢复服务（T4.1，设计 §7.3/§13）。
 *
 * 四个恢复面：
 * 1. operationShow / operationResume——UNCERTAIN 操作的查明后恢复。铁律：
 *    结果不确定绝不自动重试；confirm-done / mark-failed-retryable 必须引用一次
 *    本操作的真实 verify-external 回执（E_RECOVERY_UNVERIFIED），且分类与动作
 *    一致（DONE 才可 confirm、ABSENT 才可 mark）；未经查明的 UNCERTAIN 一律不动。
 * 2. replaceExecutor——执行认领替换：先取旧 writer 退出证据（存活即
 *    E_RECOVERY_WRITER_ALIVE），结算回执落库后才 FENCE + 令牌吊销 + retry-of
 *    重派；REVIEW_REQUESTED 按 §13.14（取消并结算未开始评审、销毁评审资源、
 *    旧提交作废、回 ACTIVE）。旧提交/评审不转移：新认领的 submit 是新提交。
 * 3. supersedeTask——范围变化以新任务版本替代（declare 新任务 + 旧任务
 *    supersede→SUPERSEDED + 全量清理登记），不原地改旧任务书。
 * 4. recoverCoordinator——协调 Session 无状态：仅 orca.runUse 重绑并回报，
 *    gov 数据一律不动。
 *
 * 恢复的下游续跑只复用 T3.x 服务的既有幂等（completeTask 重入、claim 重走、
 * cleanup 逐项幂等），恢复自身不重复合并、不重复建 Session/环境；mid-prepare
 * 认领的 confirm-done 从「已查明的下一阶段」续跑，不重建已查明的资源。
 *
 * 与既有服务的两处结构适配（以既有为准，详见 phase 报告）：
 * - 认领状态机无 UNCERTAIN→DISPATCHED 出边：查明后的 mid-prepare 认领经
 *   UNCERTAIN→ACTIVE 恢复（setWritable 后），等价于补完 claim+accept 两步。
 * - 旧提交作废复用 task_rebase 事件的 supersededSubmissionIds 载体（唯一消费
 *   面 latestActiveSubmission 只读该事件类型），载荷注明 reason 以便审计。
 *
 * 命令路线（执行者角色写了启动命令）：续跑和换发两处重派先在工作区里开终端、等 agent
 * 就绪，再把派工挂到终端上，见 command-launch.ts。终端句柄记在认领的步骤账本里
 * （terminal-create 一步），这几步在恢复面归 claim-terminal 一类，只能标记失败。
 *
 * 挂在 gov 开的终端上的派工 Orca 停不掉，关掉终端它才结束（2026-11-29 实测）。所以结算
 * 派工（settleDispatchWithEvidence，标记失败、换发、作废、收口在飞评审都走它）先关终端，
 * 再停派工；账本里有终端句柄时，标记失败不再受「任务名下有存活的派工」的限制，终端由 gov
 * 自己关。重派走命令路线时不向 Orca 传 retryOf：旧派工这样结算之后 Orca 任务的状态是
 * ready，带 --retry-of 会被拒；gov 自己的步骤账本、事件和返回值照旧记着重派关系。
 *
 * 换发的入口放行两种情况（评审第二轮）：当前认领还活着，照旧先结算旧派工、再隔离旧认领；
 * 当前认领已经 FENCED、任务名下没有活着的认领，这是上一次换发隔离之后建新认领失败留下的，
 * 这时不结算、不再隔离，直接建新认领。名下还有活着的认领时照旧拒绝。
 *
 * 本模块与 services/ 全目录同规：禁止 import node:child_process，一切外部
 * 动作经注入端口；容器存在性经 EnvFactsPort（T2.3 适配器无只读动词）。
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { GovConfig } from '../config.ts';
import { formatZodIssues, GovError } from '../domain/errors.ts';
import { applyClaimTransition, type ClaimStatus } from '../state/claim-machine.ts';
import { applyTaskTransition } from '../state/task-machine.ts';
import { withTransaction } from '../db/database.ts';
import { beginOperation, canonicalRequestHash } from '../operations.ts';
import { issueToken } from '../auth.ts';
import type { WorkerStartReceipt } from '../adapters/orca.ts';
import {
  asTerminalPort,
  isUncertainOutcome,
  isTrustGateFailure,
  isWorkerStartReady,
  type EnvFactsPort,
  type EnvLifecyclePort,
  type JjFactsPort,
  type JjMergePort,
  type OrcaFactsPort,
  type OrcaSettlementPort,
  type OrcaTerminalPort,
  type TrustProvision,
} from './ports.ts';
import {
  createDefaultTrustProvision,
  prepareWorkspace,
  type PreparedWorkspace,
} from './workspaces.ts';
import { createStepLedger, CLAIM_EVENT_TYPES, WORKER_START_RETRY_LIMIT } from './claims.ts';
import { loadDeclaredSpec, loadDeclaredSpecAny } from './tasks.ts';
import { asEngineeringSpec } from '../domain/workflow-spec.ts';
import type { TaskSpec } from '../domain/task-spec.ts';
import { modelEffortFields, resolveRoleLaunch, type RoleLaunch } from './model-channels.ts';
import {
  attachBudget,
  claimCommandTerminal,
  closeClaimCommandTerminal,
  closeGovTerminal as closeTerminalHandle,
  COMMAND_LAUNCH_STAGES,
  commandReadyDeadlineMs,
  commandTerminalOfDispatch,
  commandTerminalTitle,
  confirmedLedgerRefs,
  describeTruncatedReadyWaits,
  openCommandTerminal,
  requireTerminalPort,
  resolveReadyTimeoutMs,
  resolveRequestBudgetMs,
  trustProvisionNote,
  truncatedReadyWaits,
  truncatedWaitEventFields,
  unusableReleaseReason,
  type CommandTerminal,
} from './command-launch.ts';
import { assertSpecGateForAccept } from './review-gates.ts';
import { RESEARCH_EVENT_TYPES } from './research.ts';
import { EXPERIMENT_EVENT_TYPES } from './experiments.ts';
import {
  errorMessage,
  lastKnownTargetCommit,
  latestActiveSubmission,
  recordCleanupIntent,
  recordTaskEvent,
  sha256Hex,
  supersededSubmissionIds,
  withStepTimeout,
} from './submissions.ts';
import { removeGovWorkspaceDir, runCleanup, scheduleCleanup, type CleanupServiceDeps } from './cleanup.ts';
import type { ActionContext, ActionHandler } from '../api.ts';

/** 恢复审计事件（自由 type；events.task_id 可空——无任务关联的验证也留档）。 */
export const RECOVERY_EVENT_TYPES = {
  verification: 'recovery_verification',
  confirmed: 'recovery_confirmed',
  markedFailed: 'recovery_marked_failed_retryable',
  dispatchSettled: 'recovery_dispatch_settled',
  /** 结算派工之前关掉了一个 gov 用命令路线开的终端。 */
  commandTerminalClosed: 'recovery_command_terminal_closed',
} as const;

/** verify-external 的外部事实三分类。 */
export type ExternalClassification = 'EXTERNAL_DONE' | 'EXTERNAL_ABSENT' | 'EXTERNAL_UNKNOWN';

/** worker 仍可能在外部干活的 state 集（与 lifecycle 集测口径一致）。 */
const LIVE_WORKER_STATES = new Set(['ready', 'running', 'pending', 'starting']);

/** 可以替换执行者的任务状态。入口和等待 Orca 之后各判一次。 */
const REPLACEABLE_TASK_STATUSES: readonly string[] = ['DECLARED', 'ACTIVE', 'CHANGES_REQUESTED', 'REVIEW_REQUESTED'];

/** 可以被替换掉的认领状态。 */
const REPLACEABLE_CLAIM_STATUSES: readonly string[] = ['DISPATCHED', 'ACTIVE', 'UNCERTAIN'];

/** 还没有终结的认领状态：认领状态机里 FENCED 和 RELEASED 是终态，其余的都还活着。 */
const LIVE_CLAIM_STATUSES: readonly string[] = ['PREPARING', ...REPLACEABLE_CLAIM_STATUSES];

/** replaceExecutor 入口处的事实：任务状态、当前认领及其状态、旧派工号。 */
interface ReplaceEntry {
  readonly status: string;
  readonly oldClaimId: string;
  readonly oldClaimStatus: string;
  readonly oldDispatchId: string | null;
  /**
   * 为真表示当前认领已经 FENCED：上一次换发隔离了它，随后建新认领失败，新认领回滚，任务停在
   * 「没有执行者」上。任务名下没有活着的认领时放行，这次不结算、不再隔离，直接建新认领。
   */
  readonly alreadyIsolated: boolean;
}

/**
 * 读取并检查 replaceExecutor 的入口条件，不满足就拒绝。只读。入口判一次；等待 Orca
 * 之后再判一次，并和入口的事实比较：等待期间执行者提交了、或者另一路换发已经做完，
 * 入口的事实就作废了，按作废的事实往下做会走错分支，或者去结算、FENCE 一个已经
 * FENCED 的认领。
 *
 * 当前认领已经 FENCED 时另有判断。这是原有的缺陷（评审第二轮的重要 2）：换发先隔离旧
 * 认领、再建新认领，后一半失败时新认领被删掉，任务还在，当前认领指向一个已经 FENCED 的
 * 认领。这时既不能再换发（这里拒绝），也不能认领（认领要求任务是 DECLARED），任务没有
 * 执行者，走不下去。所以放行一种情况：当前认领已经 FENCED，并且任务名下没有活着的认领。
 * 名下还有活着的认领时照旧拒绝，那种情况要先处置那个活着的认领。
 */
function requireReplaceable(db: DatabaseSync, taskId: string): ReplaceEntry {
  const task = db
    .prepare('SELECT status, orca_task_id, current_claim_id FROM tasks WHERE task_id = ?')
    .get(taskId);
  if (task === undefined) {
    throw new GovError('E_NOT_FOUND', `任务不存在: ${taskId}`);
  }
  const status = String(task.status);
  if (!REPLACEABLE_TASK_STATUSES.includes(status)) {
    throw new GovError(
      'E_RECOVERY_STATE_INVALID',
      `任务状态 ${status} 不可替换执行者(IN_REVIEW 先等结论或走 cancel；终态任务走 supersede 无意义): ${taskId}`,
    );
  }
  const oldClaimId = task.current_claim_id === null ? null : String(task.current_claim_id);
  if (oldClaimId === null) {
    throw new GovError('E_RECOVERY_STATE_INVALID', `任务无当前认领，无可替换执行者: ${taskId}`);
  }
  const oldClaim = db.prepare('SELECT status, dispatch_id FROM claims WHERE claim_id = ?').get(oldClaimId);
  if (oldClaim === undefined) {
    throw new GovError('E_NOT_FOUND', `认领不存在: ${oldClaimId}`);
  }
  const oldClaimStatus = String(oldClaim.status);
  const oldDispatchId = oldClaim.dispatch_id === null ? null : String(oldClaim.dispatch_id);
  if (oldClaimStatus === 'FENCED') {
    const live = db
      .prepare(
        `SELECT claim_id, status FROM claims WHERE task_id = ? AND status IN (${LIVE_CLAIM_STATUSES.map(() => '?').join(', ')}) ORDER BY rowid`,
      )
      .all(taskId, ...LIVE_CLAIM_STATUSES);
    if (live.length > 0) {
      throw new GovError(
        'E_RECOVERY_STATE_INVALID',
        `任务的当前认领已经隔离，名下还有活着的认领，不可替换: ${live
          .map((claim) => `${String(claim.claim_id)}(${String(claim.status)})`)
          .join('、')}(${taskId})`,
      );
    }
    return { status, oldClaimId, oldClaimStatus, oldDispatchId, alreadyIsolated: true };
  }
  if (!REPLACEABLE_CLAIM_STATUSES.includes(oldClaimStatus)) {
    throw new GovError(
      'E_RECOVERY_STATE_INVALID',
      `认领状态 ${oldClaimStatus} 不可替换(PREPARING 由 claim 调用方收口；RELEASED 已终结): ${oldClaimId}`,
    );
  }
  return { status, oldClaimId, oldClaimStatus, oldDispatchId, alreadyIsolated: false };
}

/** 结算类错误里可视为「派工已不在」的 Orca 错误码子串。 */
const DISPATCH_GONE_HINTS = ['not_found', 'dispatch_inactive'];

const VERIFICATION_ID_PREFIX = 'gvr_';
const CLAIM_ID_PREFIX = 'gcl_';
const MERGE_ID_PREFIX = 'gmg_';

export interface RecoveryDeps {
  readonly db: DatabaseSync;
  readonly config: GovConfig;
  readonly orca: OrcaSettlementPort & OrcaFactsPort;
  readonly jj: JjMergePort & JjFactsPort;
  readonly env: EnvLifecyclePort;
  /** 只读容器事实；缺席时 env 相关查明如实返回 EXTERNAL_UNKNOWN。 */
  readonly envFacts?: EnvFactsPort | undefined;
  /** worker 发现的 Run 归属范围（无回执派工只能按 Run+任务筛选）。 */
  readonly runId?: string | undefined;
  readonly trustProvision?: TrustProvision | undefined;
  readonly stepTimeoutMs?: number | undefined;
  /** 命令路线等 agent 就绪的时限，默认 60 秒；实际多久还受请求剩余时间限制（见 command-launch.ts）。 */
  readonly commandReadyTimeoutMs?: number | undefined;
  /**
   * 命令路线按请求剩余时间限制等就绪和挂派工的时长时，用的请求处理时间上限。默认是宿主的
   * 30 秒。不经宿主直接调用服务的调用方可以放宽。
   */
  readonly commandRequestBudgetMs?: number | undefined;
}

// ---------------------------------------------------------------------------
// 操作关联解析：request_id 前缀是 operations 与任务/认领的唯一稳定连线
// ---------------------------------------------------------------------------

export type OperationCategory =
  | 'claim-workspace'
  | 'claim-env'
  | 'claim-trust'
  | 'claim-terminal'
  | 'claim-worker-start'
  | 'claim-accept-writable'
  | 'merge-confirm'
  | 'research-source'
  | 'experiment-run'
  | 'envelope';

export interface OperationLinkage {
  readonly category: OperationCategory;
  readonly taskId: string | null;
  readonly claimId: string | null;
  readonly stage: string | null;
  readonly submissionId: string | null;
  /** research-source/experiment-run 操作的来源/运行标识与尝试号（其余类别缺省）。 */
  readonly runWorkerId?: string | undefined;
  readonly runAttempt?: number | undefined;
}

interface OperationRow {
  readonly operationId: string;
  readonly requestId: string;
  readonly kind: string;
  readonly status: string;
  readonly currentStep: string | null;
  readonly errorCode: string | null;
  readonly receipt: unknown;
  /** 启动前落账的明文 refs（experiment-run 携 armId；codex-loop iter1）。 */
  readonly externalRefs: Record<string, unknown> | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function loadOperation(db: DatabaseSync, operationId: string): OperationRow {
  const row = db
    .prepare(
      'SELECT operation_id, request_id, kind, status, current_step, error_code, receipt_json, external_refs_json, created_at, updated_at FROM operations WHERE operation_id = ?',
    )
    .get(operationId);
  if (row === undefined) {
    throw new GovError('E_NOT_FOUND', `操作不存在: ${operationId}`);
  }
  let receipt: unknown = null;
  if (row.receipt_json !== null) {
    try {
      receipt = JSON.parse(String(row.receipt_json));
    } catch {
      receipt = String(row.receipt_json);
    }
  }
  let externalRefs: Record<string, unknown> | null = null;
  if (row.external_refs_json !== null) {
    try {
      const parsed = JSON.parse(String(row.external_refs_json)) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        externalRefs = parsed as Record<string, unknown>;
      }
    } catch {
      externalRefs = null;
    }
  }
  return {
    operationId: String(row.operation_id),
    requestId: String(row.request_id),
    kind: String(row.kind),
    status: String(row.status),
    currentStep: row.current_step === null ? null : String(row.current_step),
    errorCode: row.error_code === null ? null : String(row.error_code),
    receipt,
    externalRefs,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/** 命令路线的终端几步（开终端、等就绪、两种关终端）在恢复面归同一类。 */
function isCommandTerminalStage(baseStage: string): boolean {
  return (Object.values(COMMAND_LAUNCH_STAGES) as readonly string[]).includes(baseStage);
}

function claimBaseStage(stage: string): string {
  // resume 续跑键形如 `env:resume:2`，映射回基础阶段。
  const base = stage.split(':resume:')[0] ?? stage;
  return base;
}

function parseLinkage(db: DatabaseSync, op: OperationRow): OperationLinkage {
  const claimMatch = /^claim:(gcl_[A-Za-z0-9_-]+):(.+)$/.exec(op.requestId);
  if (claimMatch !== null && op.kind === 'claim') {
    const claimId = claimMatch[1] as string;
    const stage = claimMatch[2] as string;
    const base = claimBaseStage(stage);
    const category: OperationCategory =
      base === 'workspace'
        ? 'claim-workspace'
        : base === 'env'
          ? 'claim-env'
          : base === 'trust'
            ? 'claim-trust'
            : isCommandTerminalStage(base)
              ? 'claim-terminal'
              : base === 'worker-start'
              ? 'claim-worker-start'
              : base.startsWith('accept-writable')
                ? 'claim-accept-writable'
                : 'envelope';
    const claim = db.prepare('SELECT task_id FROM claims WHERE claim_id = ?').get(claimId);
    return {
      category,
      claimId,
      stage,
      submissionId: null,
      taskId: claim === undefined ? null : String(claim.task_id),
    };
  }
  const mergeMatch = /^merge:(gsu_[A-Za-z0-9_-]+):\d+$/.exec(op.requestId);
  if (mergeMatch !== null) {
    const submissionId = mergeMatch[1] as string;
    const task = db
      .prepare(
        'SELECT c.task_id AS task_id FROM submissions s JOIN claims c ON s.claim_id = c.claim_id WHERE s.submission_id = ?',
      )
      .get(submissionId);
    return {
      category: 'merge-confirm',
      taskId: task === undefined ? null : String(task.task_id),
      claimId: null,
      stage: null,
      submissionId,
    };
  }
  // research/experiment 的派发步骤操作（P2.1 评审 I1 后半，P2.2 落地）：
  // research:<taskId>:source:<sourceId>:<n> / experiment:<taskId>:run:<runId>:<n>。
  // 归入专属操作类后 operation-show/resume 恢复面对这两类真实可达（此前落入
  // envelope 使 confirm/mark-failed 双拒，UNCERTAIN 步骤账本无法结算）。
  const runWorkMatch = /^(research|experiment):(.+):(source|run):([^:]+):(\d+)$/.exec(op.requestId);
  if (runWorkMatch !== null) {
    const flow = runWorkMatch[1] as 'research' | 'experiment';
    const expectedKind = flow === 'research' ? 'research-source' : 'experiment-run';
    if (op.kind === expectedKind) {
      const workerKind = runWorkMatch[3] as 'source' | 'run';
      return {
        category: flow === 'research' ? 'research-source' : 'experiment-run',
        taskId: runWorkMatch[2] as string,
        claimId: null,
        stage: `${workerKind}-start`,
        submissionId: null,
        runWorkerId: runWorkMatch[4] as string,
        runAttempt: Number(runWorkMatch[5]),
      };
    }
  }
  // 信封级操作（kind=动作名）：载荷不落库，无法机械连线任务——verify 如实
  // 返回 UNKNOWN 并引导按 claim:/merge: 前缀逐段查明。
  return { category: 'envelope', taskId: null, claimId: null, stage: null, submissionId: null };
}

// ---------------------------------------------------------------------------
// 外部事实（全部只读）
// ---------------------------------------------------------------------------

export interface DispatchFact {
  readonly dispatchId: string;
  readonly state: string;
  readonly terminalHandle: string | null;
}

export interface ExternalFacts {
  readonly workspace: { readonly name: string | null; readonly registered: boolean; readonly matches: number; readonly error: string | null } | null;
  readonly env: { readonly envInstanceId: string | null; readonly exists: boolean; readonly discovered: boolean; readonly error: string | null } | null;
  readonly trust: { readonly hostPath: string; readonly entryPresent: boolean; readonly error: string | null } | null;
  readonly dispatch: { readonly dispatches: readonly DispatchFact[]; readonly error: string | null } | null;
  readonly bookmark: { readonly bookmark: string; readonly current: string | null; readonly expected: string | null; readonly to: string | null; readonly error: string | null } | null;
  readonly envWritable: { readonly hostDir: string; readonly writable: boolean; readonly error: string | null } | null;
  /** claim-terminal：步骤账本里记着的、gov 为这个认领开的终端的句柄；没有这样的终端或是 null。 */
  readonly terminal: { readonly handle: string } | null;
}

function slugify(text: string): string {
  return text.replace(/[^A-Za-z0-9._-]/g, '-');
}

function workspacePrefix(taskId: string): string {
  return `gt-${slugify(taskId)}-`;
}

/** 步骤账本 CONFIRMED 回执里的 refs（workspace 阶段的 name/path 等持久真源）。 */
function ledgerRefs(db: DatabaseSync, requestId: string): Record<string, unknown> | null {
  const row = db.prepare('SELECT receipt_json FROM operations WHERE request_id = ?').get(requestId);
  if (row === undefined) {
    return null;
  }
  try {
    const refs = (JSON.parse(String(row.receipt_json)) as { body?: { refs?: unknown } }).body?.refs;
    if (refs !== null && typeof refs === 'object' && !Array.isArray(refs)) {
      return refs as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

interface ClaimContext {
  readonly claimId: string;
  readonly taskId: string;
  readonly claimStatus: ClaimStatus;
  readonly dispatchId: string | null;
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
  readonly workspaceHostPath: string | null;
  readonly envInstanceId: string | null;
}

/** 收集中的可变事实视图（gatherExternalFacts 内部装配，返回时即定型）。 */
type MutableExternalFacts = { -readonly [K in keyof ExternalFacts]: ExternalFacts[K] };

function loadClaimContext(db: DatabaseSync, claimId: string): ClaimContext {
  const claim = db
    .prepare('SELECT task_id, status, dispatch_id, workspace_id FROM claims WHERE claim_id = ?')
    .get(claimId);
  if (claim === undefined) {
    throw new GovError('E_NOT_FOUND', `认领不存在: ${claimId}`);
  }
  // 认领行只在 DISPATCHED 落 workspace_id；mid-prepare 认领从步骤账本回执取
  // workspaceId/name/path（workspace 阶段 CONFIRMED 后即有）。
  const ledgerWs = ledgerRefs(db, `claim:${claimId}:workspace`);
  const idFromLedger =
    typeof ledgerWs?.['workspaceId'] === 'string' ? (ledgerWs['workspaceId'] as string) : null;
  const nameFromLedger =
    typeof ledgerWs?.['name'] === 'string' ? (ledgerWs['name'] as string) : null;
  const pathFromLedger =
    typeof ledgerWs?.['path'] === 'string' ? (ledgerWs['path'] as string) : null;
  const workspaceId =
    claim.workspace_id === null ? idFromLedger : String(claim.workspace_id);
  const wsRow = db
    .prepare('SELECT jj_workspace_name, host_path, env_instance_id FROM workspaces WHERE workspace_id = ?')
    .get(workspaceId ?? '__none__');
  const rowWsName = wsRow?.jj_workspace_name;
  const rowWsPath = wsRow?.host_path;
  return {
    claimId,
    taskId: String(claim.task_id),
    claimStatus: claim.status as ClaimStatus,
    dispatchId: claim.dispatch_id === null ? null : String(claim.dispatch_id),
    workspaceId,
    workspaceName:
      rowWsName === null || rowWsName === undefined
        ? nameFromLedger
        : String(rowWsName),
    workspaceHostPath:
      rowWsPath === null || rowWsPath === undefined ? pathFromLedger : String(rowWsPath),
    envInstanceId:
      wsRow?.env_instance_id === null || wsRow?.env_instance_id === undefined
        ? null
        : String(wsRow.env_instance_id),
  };
}

/**
 * mid-prepare 续跑从 workspace 段恢复时，工作区行和容器是续跑时建的。认领行要到收尾那一步
 * 才记下工作区，账本里 workspace 一步也还没有确认回执，所以 loadClaimContext 找不到它们。
 * 续跑账本的 trust、env 两步确认后带着工作区路径和容器号，按它们把那一行找回来。
 */
function resumedWorkspaceRow(
  db: DatabaseSync,
  claimId: string,
): { readonly workspaceId: string; readonly workspaceName: string; readonly hostPath: string; readonly envInstanceId: string | null } | null {
  const refsOf = (stage: string): Record<string, unknown> | undefined =>
    confirmedLedgerRefs(db, `claim:${claimId}:${stage}:resume:`)[0];
  const hostPath = refsOf('trust')?.['hostPath'];
  const envInstanceId = refsOf('env')?.['envInstanceId'];
  const row =
    typeof hostPath === 'string'
      ? db.prepare('SELECT workspace_id, jj_workspace_name, host_path, env_instance_id FROM workspaces WHERE host_path = ?').get(hostPath)
      : typeof envInstanceId === 'string'
        ? db.prepare('SELECT workspace_id, jj_workspace_name, host_path, env_instance_id FROM workspaces WHERE env_instance_id = ?').get(envInstanceId)
        : undefined;
  if (row === undefined) {
    return null;
  }
  return {
    workspaceId: String(row.workspace_id),
    workspaceName: String(row.jj_workspace_name),
    hostPath: String(row.host_path),
    envInstanceId: row.env_instance_id === null ? null : String(row.env_instance_id),
  };
}

/** 已删除认领（确定失败回滚后）的历史操作：查明面降级为无认领事实。 */
function tryLoadClaimContext(db: DatabaseSync, claimId: string): ClaimContext | null {
  try {
    return loadClaimContext(db, claimId);
  } catch (err) {
    if (err instanceof GovError && err.code === 'E_NOT_FOUND') {
      return null;
    }
    throw err;
  }
}

async function gatherExternalFacts(
  deps: RecoveryDeps,
  db: DatabaseSync,
  linkage: OperationLinkage,
): Promise<ExternalFacts> {
  const stepTimeoutMs = deps.stepTimeoutMs ?? 25_000;
  const facts: MutableExternalFacts = {
    workspace: null,
    env: null,
    trust: null,
    dispatch: null,
    bookmark: null,
    envWritable: null,
    terminal: null,
  };

  let claim: ClaimContext | null = null;
  if (linkage.claimId !== null) {
    claim = tryLoadClaimContext(db, linkage.claimId);
  }
  const taskId = linkage.taskId ?? claim?.taskId ?? null;

  // 命令路线的终端句柄。有句柄 gov 就能自己关终端，claim-terminal 一类的查明据此放宽。
  if (claim !== null && linkage.category === 'claim-terminal') {
    const opened = claimCommandTerminal(db, claim.claimId);
    facts.terminal = opened === null ? null : { handle: opened.handle };
  }

  // workspace 事实（claim 链）：账本名精确命中 + 任务前缀扫描兜底（无回执时）。
  if (claim !== null) {
    const prefix = workspacePrefix(claim.taskId);
    try {
      const listed = await withStepTimeout(deps.jj.workspaceList(), stepTimeoutMs, 'facts_workspace_list');
      const entries = listed.workspaces;
      const known = claim.workspaceName;
      const matches = entries.filter((e) => e.name === known || e.name.startsWith(prefix));
      const unique = [...new Set(matches.map((e) => e.name))];
      facts.workspace = {
        name: unique.length === 1 ? (unique[0] as string) : known,
        registered: unique.length > 0,
        matches: unique.length,
        error: null,
      };
    } catch (err) {
      facts.workspace = { name: claim.workspaceName, registered: false, matches: 0, error: errorMessage(err) };
    }
  }

  // env 事实（claim 链）：行内 envInstanceId 优先；无回执时按挂载反查发现。
  if (claim !== null) {
    const hostPath = claim.workspaceHostPath;
    const taskDirRel = `${slugify(claim.claimId)}-w`;
    if (claim.envInstanceId !== null) {
      if (deps.envFacts === undefined) {
        facts.env = { envInstanceId: claim.envInstanceId, exists: false, discovered: false, error: 'envFacts 未注入，无法查明容器存在性' };
      } else {
        try {
          const exists = await withStepTimeout(deps.envFacts.exists(claim.envInstanceId), stepTimeoutMs, 'facts_env_exists');
          facts.env = { envInstanceId: claim.envInstanceId, exists, discovered: false, error: null };
        } catch (err) {
          facts.env = { envInstanceId: claim.envInstanceId, exists: false, discovered: false, error: errorMessage(err) };
        }
      }
    } else if (hostPath !== null) {
      if (deps.envFacts === undefined) {
        facts.env = { envInstanceId: null, exists: false, discovered: false, error: 'envFacts 未注入，无法按挂载发现容器' };
      } else {
        try {
          const found = await withStepTimeout(
            deps.envFacts.findByWorkspace(hostPath, taskDirRel),
            stepTimeoutMs,
            'facts_env_discover',
          );
          facts.env = {
            envInstanceId: found,
            exists: found !== null,
            discovered: found !== null,
            error: null,
          };
        } catch (err) {
          facts.env = { envInstanceId: null, exists: false, discovered: false, error: errorMessage(err) };
        }
      }
    } else {
      facts.env = { envInstanceId: null, exists: false, discovered: false, error: null };
    }
  }

  // trust 事实（claim 链）：宿主信任表条目（与 createDefaultTrustProvision 同一口径）。
  if (claim !== null && claim.workspaceHostPath !== null) {
    const hostPath = claim.workspaceHostPath;
    const configDir = process.env['CLAUDE_CONFIG_DIR'];
    const file = join(configDir !== undefined && configDir.length > 0 ? configDir : join(homedir(), '.claude'), '.claude.json');
    try {
      const doc = JSON.parse(await readFile(file, 'utf8')) as {
        projects?: Record<string, { hasTrustDialogAccepted?: unknown }>;
      };
      facts.trust = {
        hostPath,
        entryPresent: doc.projects?.[hostPath]?.hasTrustDialogAccepted === true,
        error: null,
      };
    } catch (err) {
      facts.trust = { hostPath, entryPresent: false, error: errorMessage(err) };
    }
  }

  // dispatch 事实（research-source/experiment-run，P2.2）：不确定派发步骤的
  // 查明面。任务名下可能同时存在认领 worker、其他来源/运行的派工与本步骤的
  // 孤儿派工——候选 = 未被认领账面占用 AND 归属断言包含本操作键（或无归属
  // 断言）的派工：1 个可判 DONE 收养、0 个判 ABSENT、多个判 UNKNOWN。
  if (
    (linkage.category === 'research-source' || linkage.category === 'experiment-run') &&
    taskId !== null
  ) {
    const orcaTaskId = db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(taskId)?.orca_task_id;
    if (orcaTaskId !== null && orcaTaskId !== undefined) {
      const accounted = new Set<string>();
      // dispatched 事件的归属断言：dispatchId → 事件 (sourceId|runId, attempt)
      // 确定性重构出的步骤账本键集合（createSourceLedger/createRunLedger 同式）。
      // N1（终验第四次 HIGH，experiment/research 双侧）：候选过滤不能只按
      // 「已入账」排除——开放账本的他操作派工仍留在任务级候选集，verify B 时
      // 会误收养 A 的活 worker（confirm-done 把 A 的 dispatchId 登记到 B、B 置
      // CONFIRMED），随后 verify A 时该 dispatch 又经 B 的新事件＋终结账本被计
      // 入账面 → A 误判 ABSENT → mark-failed-retryable 对活 worker 错误结算。
      // 归属键必须等于当前被验证操作的键：他操作的派工（开放账本或已终结）
      // 不进本操作候选；无归属断言（事件缺失/键不全）的派工留候选（fail-
      // closed，由 workerList 实查决定 DONE/ABSENT，宁可多一次 UNKNOWN 转人工）。
      const ownedKeys = new Map<string, Set<string>>();
      for (const type of ['claim_worker_start', 'research_source_dispatched', 'experiment_run_dispatched']) {
        const rows = db
          .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ?')
          .all(taskId, type);
        for (const row of rows) {
          try {
            const payload = JSON.parse(String(row.payload_json)) as {
              dispatchId?: unknown;
              sourceId?: unknown;
              runId?: unknown;
              attempt?: unknown;
            };
            if (typeof payload.dispatchId !== 'string' || payload.dispatchId.length === 0) {
              continue;
            }
            if (type === 'claim_worker_start') {
              // 认领尝试事件是认领链自己的账面（dab30f0 无条件入账裁定不变）；
              // 其换序残留（事件已落、worker-start 账本行开放）由认领恢复面
              // （claim-worker-start 类）处置，不进本派发步骤的候选判定。
              accounted.add(payload.dispatchId);
              continue;
            }
            // dispatched 事件即归属断言：声称该 dispatch 属于某步骤账本键。键
            // 重构式与 dab30f0 的确定性 join 相同，但断言不问该账本行终局——
            // 终局性由「被验证操作自身账本行必开放（requireResumableStatus 拒
            // 终态）」保证：含本键断言的派工就是本步骤候选（换序残留态的活
            // worker 自身照常留候选），纯他键断言（含已终结键）一律排除，同时
            // 覆盖旧「事件 join 终结账本才算入账」的排除面，且不受他操作误
            // 收养产生的双重断言污染（本键断言仍在，活 worker 不会被自己的
            // 步骤误判 ABSENT）。
            const isResearch = type === 'research_source_dispatched';
            const workerId = isResearch ? payload.sourceId : payload.runId;
            if (typeof workerId !== 'string' || workerId.length === 0 || typeof payload.attempt !== 'number') {
              // 键不全：无归属断言（fail-closed 留候选）。
              continue;
            }
            const stepKey = isResearch
              ? `research:${taskId}:source:${workerId}:${payload.attempt}`
              : `experiment:${taskId}:run:${workerId}:${payload.attempt}`;
            let keys = ownedKeys.get(payload.dispatchId);
            if (keys === undefined) {
              keys = new Set<string>();
              ownedKeys.set(payload.dispatchId, keys);
            }
            keys.add(stepKey);
          } catch {
            // 损坏行跳过：归属面以可解析事件为准（宁可多一次 UNKNOWN 转人工）。
          }
        }
      }
      // 本操作的归属键（与事件侧重构同式；parseLinkage 对这两类恒有 worker/
      // attempt，缺失属结构性不可达，届时退回仅认领排除的候选面）。
      const ownIsResearch = linkage.category === 'research-source';
      const ownWorkerId = linkage.runWorkerId;
      const ownAttempt = linkage.runAttempt;
      const ownKey =
        typeof ownWorkerId === 'string' && ownWorkerId.length > 0 && typeof ownAttempt === 'number'
          ? ownIsResearch
            ? `research:${taskId}:source:${ownWorkerId}:${ownAttempt}`
            : `experiment:${taskId}:run:${ownWorkerId}:${ownAttempt}`
          : null;
      try {
        const runScope = deps.runId !== undefined ? { run: deps.runId } : {};
        const byId = new Map<string, { dispatchId: string; state: string; terminalHandle: string | null }>();
        const collect = async (scope: { run?: string }): Promise<void> => {
          const listed = await withStepTimeout(deps.orca.workerList(scope), stepTimeoutMs, 'facts_worker_list_runwork');
          for (const w of (listed.raw.workers ?? []).filter((w) => w.taskId === String(orcaTaskId))) {
            byId.set(w.dispatchId, {
              dispatchId: w.dispatchId,
              state: w.workerState,
              terminalHandle: w.agentTerminalHandle ?? null,
            });
          }
        };
        await collect(runScope);
        if (byId.size === 0) {
          await collect({});
        }
        facts.dispatch = {
          dispatches: [...byId.values()].filter((d) => {
            if (accounted.has(d.dispatchId)) {
              return false;
            }
            if (ownKey === null) {
              return true;
            }
            const keys = ownedKeys.get(d.dispatchId);
            return keys === undefined || keys.has(ownKey);
          }),
          error: null,
        };
      } catch (err) {
        facts.dispatch = { dispatches: [], error: errorMessage(err) };
      }
    }
  }

  // dispatch 事实：认领行已知派工 → workerShow；无回执派工 → workerList 按任务发现。
  if (claim !== null && taskId !== null) {
    const orcaTaskId = db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(taskId)?.orca_task_id;
    if (claim.dispatchId !== null) {
      try {
        const shown = await withStepTimeout(deps.orca.workerShow(claim.dispatchId), stepTimeoutMs, 'facts_worker_show');
        facts.dispatch = {
          dispatches: [
            {
              dispatchId: claim.dispatchId,
              state: shown.raw.worker.state,
              terminalHandle: null,
            },
          ],
          error: null,
        };
      } catch (err) {
        facts.dispatch = { dispatches: [], error: errorMessage(err) };
      }
    } else if (orcaTaskId !== null && orcaTaskId !== undefined) {
      // 无回执派工只能靠清单发现。两个实证口径：清单对刚创建的派工有短暂可见
      // 性延迟（零命中时短暂重列）；并发会话会把共享协调终端重绑到别的 Run，
      // 派工落在当前绑定 Run 而非恢复层记录的 runId——发现面按「本 Run + 当前
      // 绑定」双清单并集，按任务归属过滤后仍为零才判 ABSENT。
      try {
        const runScope = deps.runId !== undefined ? { run: deps.runId } : {};
        const byId = new Map<string, { dispatchId: string; state: string; terminalHandle: string | null }>();
        const collect = async (scope: { run?: string }): Promise<void> => {
          const listed = await withStepTimeout(deps.orca.workerList(scope), stepTimeoutMs, 'facts_worker_list');
          for (const w of (listed.raw.workers ?? []).filter((w) => w.taskId === String(orcaTaskId))) {
            byId.set(w.dispatchId, {
              dispatchId: w.dispatchId,
              state: w.workerState,
              terminalHandle: w.agentTerminalHandle ?? null,
            });
          }
        };
        let mine: Array<{ dispatchId: string; state: string; terminalHandle: string | null }> = [];
        for (let attempt = 0; attempt < 3 && mine.length === 0; attempt++) {
          await collect(runScope);
          if (byId.size === 0) {
            await collect({});
          }
          mine = [...byId.values()];
          if (mine.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 1_000));
          }
        }
        facts.dispatch = { dispatches: mine, error: null };
      } catch (err) {
        facts.dispatch = { dispatches: [], error: errorMessage(err) };
      }
    }
  }

  // bookmark 事实（merge 链 + 顶层目标任务只读快照）。
  if (taskId !== null) {
    try {
      const spec = loadDeclaredSpec(db, taskId, deps.config);
      if (spec.target.kind === 'top-level') {
        const expected = lastKnownTargetCommit(db, taskId, spec.baseCommitId);
        let to: string | null = null;
        if (linkage.submissionId !== null) {
          const row = db.prepare('SELECT commit_id FROM submissions WHERE submission_id = ?').get(linkage.submissionId);
          to = row === undefined ? null : String(row.commit_id);
        }
        let current: string | null = null;
        let error: string | null = null;
        try {
          current = (await withStepTimeout(deps.jj.bookmarkCurrent(spec.target.bookmark), stepTimeoutMs, 'facts_bookmark')).commitId;
        } catch (err) {
          error = errorMessage(err);
        }
        facts.bookmark = { bookmark: spec.target.bookmark, current, expected, to, error };
      }
    } catch {
      // 任务书不可恢复（库内漂移）时 bookmark 事实缺席，分类自然落 UNKNOWN。
    }
  }

  // accept-writable 事实：宿主可写目录权限位（0000/0777 切换的可读投影）。
  if (claim !== null && linkage.category === 'claim-accept-writable' && claim.workspaceHostPath !== null) {
    const hostDir = join(claim.workspaceHostPath, `${slugify(claim.claimId)}-w`);
    try {
      const mode = statSync(hostDir).mode;
      facts.envWritable = { hostDir, writable: (mode & 0o200) !== 0, error: null };
    } catch (err) {
      facts.envWritable = { hostDir, writable: false, error: errorMessage(err) };
    }
  }

  return facts;
}

function classify(category: OperationCategory, facts: ExternalFacts): { classification: ExternalClassification; reason: string } {
  switch (category) {
    case 'claim-workspace': {
      const w = facts.workspace;
      if (w === null || w.error !== null) {
        return { classification: 'EXTERNAL_UNKNOWN', reason: w?.error ?? 'workspace 事实缺失' };
      }
      if (w.matches === 1 && w.registered) {
        return { classification: 'EXTERNAL_DONE', reason: `jj workspace 已注册: ${w.name}` };
      }
      if (w.matches === 0) {
        return { classification: 'EXTERNAL_ABSENT', reason: '任务前缀下无已注册 workspace' };
      }
      return { classification: 'EXTERNAL_UNKNOWN', reason: `任务前缀命中 ${w.matches} 个 workspace，无法唯一归属` };
    }
    case 'claim-env': {
      const e = facts.env;
      if (e === null || e.error !== null) {
        return { classification: 'EXTERNAL_UNKNOWN', reason: e?.error ?? 'env 事实缺失' };
      }
      return e.exists
        ? { classification: 'EXTERNAL_DONE', reason: `容器存在: ${e.envInstanceId}` }
        : { classification: 'EXTERNAL_ABSENT', reason: '按挂载面未发现容器' };
    }
    case 'claim-trust': {
      const t = facts.trust;
      if (t === null || t.error !== null) {
        return { classification: 'EXTERNAL_UNKNOWN', reason: t?.error ?? 'trust 事实缺失' };
      }
      return t.entryPresent
        ? { classification: 'EXTERNAL_DONE', reason: `信任条目存在: ${t.hostPath}` }
        : { classification: 'EXTERNAL_ABSENT', reason: `信任条目缺失: ${t.hostPath}` };
    }
    case 'claim-terminal': {
      // 终端这几步里只有开终端可能没有拿到句柄，所以没有能确认完成的办法，只判能不能标记失败。
      const opened = facts.terminal;
      if (opened !== null) {
        // 账本里有句柄：标记失败时 gov 自己关终端，挂在它上面的派工随之结束，然后再结算。
        // 不论任务名下有没有存活的派工都放行。
        return {
          classification: 'EXTERNAL_ABSENT',
          reason: `步骤账本里有 gov 为这个认领开的终端 ${opened.handle} 的句柄：标记失败时 gov 先关掉它，再结算派工`,
        };
      }
      // 没有句柄时 gov 查不到终端本身在不在，也不能关它。只能查任务名下有没有仍在存活的派工：
      // 有就不许标记失败；没有也要由人在 Orca 里确认终端已经关掉。
      const d = facts.dispatch;
      if (d === null || d.error !== null) {
        return { classification: 'EXTERNAL_UNKNOWN', reason: d?.error ?? 'dispatch 事实缺失' };
      }
      const live = d.dispatches.filter((dispatch) => LIVE_WORKER_STATES.has(dispatch.state));
      if (live.length > 0) {
        return {
          classification: 'EXTERNAL_UNKNOWN',
          reason: `任务名下有 ${live.length} 个派工仍存活(state=${live.map((dispatch) => dispatch.state).join('、')})，终端不能关`,
        };
      }
      return {
        classification: 'EXTERNAL_ABSENT',
        reason:
          '任务名下没有仍在存活的派工。终端这一步的结果不确定，gov 查不到终端本身在不在：' +
          '标记失败之前，先在 Orca 里确认它已经关掉（没有句柄时按操作记录的标题和工作区找）',
      };
    }
    case 'claim-worker-start': {
      const d = facts.dispatch;
      if (d === null || d.error !== null) {
        return { classification: 'EXTERNAL_UNKNOWN', reason: d?.error ?? 'dispatch 事实缺失' };
      }
      if (d.dispatches.length === 1) {
        const found = d.dispatches[0] as DispatchFact;
        return { classification: 'EXTERNAL_DONE', reason: `派工存在(state=${found.state}): ${found.dispatchId}` };
      }
      if (d.dispatches.length === 0) {
        return { classification: 'EXTERNAL_ABSENT', reason: '任务名下无派工' };
      }
      return { classification: 'EXTERNAL_UNKNOWN', reason: `任务名下命中 ${d.dispatches.length} 个派工，无法唯一归属` };
    }
    case 'claim-accept-writable': {
      const w = facts.envWritable;
      if (w === null || w.error !== null) {
        return { classification: 'EXTERNAL_UNKNOWN', reason: w?.error ?? 'writable 事实缺失' };
      }
      return w.writable
        ? { classification: 'EXTERNAL_DONE', reason: `可写区已开放写: ${w.hostDir}` }
        : { classification: 'EXTERNAL_ABSENT', reason: `可写区仍处只读: ${w.hostDir}` };
    }
    case 'merge-confirm': {
      const b = facts.bookmark;
      if (b === null || b.error !== null || b.current === null || b.to === null || b.expected === null) {
        return { classification: 'EXTERNAL_UNKNOWN', reason: b?.error ?? 'bookmark 事实缺失' };
      }
      if (b.current === b.to) {
        return { classification: 'EXTERNAL_DONE', reason: `bookmark 已在合并提交(${b.to})` };
      }
      if (b.current === b.expected) {
        return { classification: 'EXTERNAL_ABSENT', reason: `bookmark 仍在评审基线(${b.expected})，未移动` };
      }
      return {
        classification: 'EXTERNAL_UNKNOWN',
        reason: `bookmark 在第三处(${b.current}，基线 ${b.expected}，目标 ${b.to})，需人工判读`,
      };
    }
    case 'research-source':
    case 'experiment-run': {
      // dispatch 事实已在收集面按「认领账面排除＋归属断言含本操作键」过滤：
      // 余集是本步骤的孤儿派工候选（他操作的派工——开放账本或已终结——不进
      // 本候选，N1）。
      const d = facts.dispatch;
      if (d === null || d.error !== null) {
        return { classification: 'EXTERNAL_UNKNOWN', reason: d?.error ?? 'dispatch 事实缺失' };
      }
      if (d.dispatches.length === 1) {
        const found = d.dispatches[0] as DispatchFact;
        return { classification: 'EXTERNAL_DONE', reason: `归属本操作的派工存在(state=${found.state}): ${found.dispatchId}` };
      }
      if (d.dispatches.length === 0) {
        return { classification: 'EXTERNAL_ABSENT', reason: '任务名下无归属本操作的派工（外部启动未生效）' };
      }
      return {
        classification: 'EXTERNAL_UNKNOWN',
        reason: `任务名下有 ${d.dispatches.length} 个归属本操作或无归属断言的派工，无法唯一归属，需人工判读`,
      };
    }
    case 'envelope':
      return {
        classification: 'EXTERNAL_UNKNOWN',
        reason: '信封级操作无步骤账本连线；请以 operationShow 列出的 claim:/merge: 步骤操作逐段查明',
      };
  }
}

// ---------------------------------------------------------------------------
// 查明回执（verify-external 的持久化：verificationId 是 confirm/mark 的引用）
// ---------------------------------------------------------------------------

export interface VerificationRecord {
  readonly verificationId: string;
  readonly operationId: string;
  readonly classification: ExternalClassification;
  readonly reason: string;
  readonly facts: ExternalFacts;
  readonly checkedAt: string;
}

function findVerification(db: DatabaseSync, verificationId: string, operationId: string): VerificationRecord | undefined {
  const rows = db
    .prepare('SELECT payload_json FROM events WHERE type = ? ORDER BY seq ASC')
    .all(RECOVERY_EVENT_TYPES.verification);
  for (const row of rows) {
    try {
      const payload = JSON.parse(String(row.payload_json)) as {
        verificationId?: unknown;
        operationId?: unknown;
        classification?: unknown;
        reason?: unknown;
        facts?: unknown;
        checkedAt?: unknown;
      };
      if (payload.verificationId === verificationId && payload.operationId === operationId) {
        return {
          verificationId,
          operationId,
          classification: payload.classification as ExternalClassification,
          reason: typeof payload.reason === 'string' ? payload.reason : '',
          facts: (payload.facts ?? {}) as ExternalFacts,
          checkedAt: typeof payload.checkedAt === 'string' ? payload.checkedAt : '',
        };
      }
    } catch {
      // 损坏行跳过：引用不匹配任何合法回执即 E_RECOVERY_UNVERIFIED。
    }
  }
  return undefined;
}

function requireResumableStatus(op: OperationRow): void {
  if (op.status === 'CONFIRMED' || op.status === 'FAILED') {
    throw new GovError(
      'E_RECOVERY_STATE_INVALID',
      `操作已处终态 ${op.status}，无恢复对象: ${op.operationId}`,
    );
  }
  if (op.status !== 'UNCERTAIN' && op.status !== 'IN_FLIGHT' && op.status !== 'PREPARED') {
    throw new GovError('E_RECOVERY_STATE_INVALID', `操作状态 ${op.status} 不可恢复处置: ${op.operationId}`);
  }
}

function settleOperationStatus(db: DatabaseSync, operationId: string, status: 'CONFIRMED' | 'FAILED', step: string): void {
  db.prepare('UPDATE operations SET status = ?, current_step = ?, updated_at = ? WHERE operation_id = ?').run(
    status,
    `recovered:${step}`,
    new Date().toISOString(),
    operationId,
  );
}

/** 恢复处置结果回放（重复 confirm/mark 不重做副作用）。 */
function findDisposition(db: DatabaseSync, eventType: string, operationId: string): Record<string, unknown> | undefined {
  const rows = db.prepare('SELECT payload_json FROM events WHERE type = ?').all(eventType);
  for (const row of rows) {
    try {
      const payload = JSON.parse(String(row.payload_json)) as { operationId?: unknown };
      if (payload.operationId === operationId) {
        return payload as Record<string, unknown>;
      }
    } catch {
      // 损坏行跳过。
    }
  }
  return undefined;
}

/**
 * 操作还没有被任何一路处置：行仍在可恢复状态，也没有 confirm 或 mark-failed 的处置
 * 记录。confirm-done 的入口判过一次；入口之后有一段等待（核对执行者的安装名单），
 * 等待期间另一路可能对同一个操作做了处置，所以等待之后再判一次。只读，不改任何状态。
 */
function assertNotDisposed(db: DatabaseSync, op: OperationRow): void {
  requireResumableStatus(loadOperation(db, op.operationId));
  const confirmed = findDisposition(db, RECOVERY_EVENT_TYPES.confirmed, op.operationId);
  if (confirmed !== undefined) {
    throw new GovError(
      'E_RECOVERY_STATE_INVALID',
      `操作已被另一路处置(confirm-done)，不再续跑: ${op.operationId}`,
    );
  }
  if (findDisposition(db, RECOVERY_EVENT_TYPES.markedFailed, op.operationId) !== undefined) {
    throw new GovError(
      'E_RECOVERY_STATE_INVALID',
      `操作已被另一路处置(mark-failed-retryable)，不再续跑: ${op.operationId}`,
    );
  }
}

// ---------------------------------------------------------------------------
// mid-prepare 认领的续跑（confirm-done：不重建已查明的资源）
// ---------------------------------------------------------------------------

interface ResumeLedger {
  begin(stage: string, refs: Record<string, unknown>): string;
  confirm(operationId: string, stage: string, refs: Record<string, unknown>): void;
  fail(operationId: string, stage: string, code: string, message: string): void;
  uncertain(operationId: string, stage: string, message: string): void;
}

/** 续跑步骤账本：`claim:<claimId>:<stage>:resume:<N>`，与首跑键不冲突。 */
function createResumeLedger(db: DatabaseSync, claimId: string): ResumeLedger {
  const nextAttempt = (stage: string): number => {
    const prefix = `claim:${claimId}:${stage}:resume:`;
    const row = db
      .prepare('SELECT COUNT(*) AS c FROM operations WHERE substr(request_id, 1, ?) = ?')
      .get(prefix.length, prefix);
    return Number(row?.c ?? 0) + 1;
  };
  const begin = (stage: string, refs: Record<string, unknown>): string => {
    const requestId = `claim:${claimId}:${stage}:resume:${nextAttempt(stage)}`;
    const requestHash = canonicalRequestHash(requestId, 'claim', refs);
    const result = beginOperation(db, { requestId, requestHash, kind: 'claim' });
    if (result.type !== 'start') {
      throw new GovError('E_REQUEST_INVALID', `续跑账本 ${requestId} 非新开(${result.type})`);
    }
    db.prepare('UPDATE operations SET current_step = ? WHERE operation_id = ?').run(stage, result.operationId);
    return result.operationId;
  };
  const confirm = (operationId: string, stage: string, refs: Record<string, unknown>): void => {
    db.prepare('UPDATE operations SET status = ?, current_step = ?, receipt_json = ?, updated_at = ? WHERE operation_id = ?').run(
      'CONFIRMED',
      stage,
      JSON.stringify({ httpStatus: 200, body: { ok: true, stage, refs } }),
      new Date().toISOString(),
      operationId,
    );
  };
  const fail = (operationId: string, stage: string, code: string, message: string): void => {
    db.prepare('UPDATE operations SET status = ?, current_step = ?, receipt_json = ?, error_code = ?, updated_at = ? WHERE operation_id = ?').run(
      'FAILED',
      stage,
      JSON.stringify({ httpStatus: 400, body: { ok: false, error: { code, message } } }),
      code,
      new Date().toISOString(),
      operationId,
    );
  };
  const uncertain = (operationId: string, stage: string, message: string): void => {
    db.prepare('UPDATE operations SET status = ?, current_step = ?, receipt_json = ?, error_code = ?, updated_at = ? WHERE operation_id = ?').run(
      'UNCERTAIN',
      stage,
      JSON.stringify({ httpStatus: 504, body: { ok: false, error: { code: 'E_CLAIM_UNCERTAIN', message } } }),
      'E_CLAIM_UNCERTAIN',
      new Date().toISOString(),
      operationId,
    );
  };
  return { begin, confirm, fail, uncertain };
}

function countWorkerStartAttempts(db: DatabaseSync, taskId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = ?')
    .get(taskId, CLAIM_EVENT_TYPES.workerStartAttempt);
  return Number(row?.c ?? 0);
}

function countAcceptWritableSteps(db: DatabaseSync, claimId: string): number {
  const prefix = `claim:${claimId}:accept-writable:`;
  const row = db
    .prepare('SELECT COUNT(*) AS c FROM operations WHERE substr(request_id, 1, ?) = ?')
    .get(prefix.length, prefix);
  return Number(row?.c ?? 0);
}

export interface RecoveryService {
  operationShow(input: { readonly requestId: string }): Promise<OperationShowResult>;
  operationResume(input: ResumeInput): Promise<ResumeResult>;
  replaceExecutor(input: { readonly taskId: string; readonly session: string }): Promise<ReplaceExecutorResult>;
  supersedeTask(input: { readonly taskId: string; readonly newSpec: unknown; readonly session: string }): Promise<SupersedeTaskResult>;
  recoverCoordinator(input: { readonly runId: string; readonly session: string }): Promise<RecoverCoordinatorResult>;
}

// ---------------------------------------------------------------------------
// 结果形状
// ---------------------------------------------------------------------------

export interface OperationShowResult {
  readonly operation: OperationRow;
  readonly linkage: OperationLinkage;
  readonly task: {
    readonly taskId: string;
    readonly status: string;
    readonly blockedReason: string | null;
    readonly currentClaimId: string | null;
    readonly orcaTaskId: string | null;
  } | null;
  readonly claim: {
    readonly claimId: string;
    readonly status: ClaimStatus;
    readonly dispatchId: string | null;
    readonly workspaceId: string | null;
  } | null;
  readonly externalFacts: ExternalFacts;
}

export interface ResumeInput {
  readonly operationId: string;
  readonly action: 'verify-external' | 'confirm-done' | 'mark-failed-retryable';
  readonly verificationRef?: string | undefined;
  readonly session: string;
}

export type ResumeResult =
  | {
      readonly action: 'verify-external';
      readonly verificationId: string;
      readonly operationId: string;
      readonly category: OperationCategory;
      readonly classification: ExternalClassification;
      readonly reason: string;
      readonly facts: ExternalFacts;
      readonly checkedAt: string;
    }
  | {
      readonly action: 'confirm-done' | 'mark-failed-retryable';
      readonly operationId: string;
      readonly category: OperationCategory;
      readonly idempotentReplay: boolean;
      readonly summary: Record<string, unknown>;
    };

export interface DispatchSettlementOutcome {
  readonly dispatchId: string;
  readonly state: string;
  readonly alreadySettled: boolean | null;
  readonly processAction: string | null;
  /** terminal：先关掉派工挂着的 gov 终端，再停派工（命令路线）。 */
  readonly via: 'stop' | 'abandon' | 'gone' | 'terminal';
}

export interface ReplaceExecutorResult {
  readonly taskId: string;
  readonly taskStatus: string;
  readonly oldClaimId: string;
  readonly newClaimId: string;
  readonly newDispatchId: string;
  readonly retryOf: string | null;
  readonly settlement: DispatchSettlementOutcome | null;
  readonly reviewCancelled: { readonly reviewId: string; readonly resourcesDestroyed: number } | null;
  readonly voidedSubmissionIds: readonly string[];
  readonly scheduledCleanupItems: number;
  readonly executorToken: string;
  readonly executorCapabilityId: string;
  readonly claimStatus: 'DISPATCHED' | 'ACTIVE';
}

export interface SupersedeTaskResult {
  readonly oldTaskId: string;
  readonly newTaskId: string;
  readonly newSpecHash: string;
  readonly newOrcaTaskId: string;
  readonly oldTaskStatus: 'SUPERSEDED';
  readonly reviewCancelled: { readonly reviewId: string; readonly resourcesDestroyed: number } | null;
  readonly claimFenced: string | null;
  readonly scheduledCleanupItems: number;
}

export interface RecoverCoordinatorResult {
  readonly runId: string;
  readonly objective: string;
  // 桌面 11-10 更新后 run 系回执不再返回 coordinator_handle（双形态归一后仅旧形态提供）。
  readonly coordinatorHandle: string | undefined;
  readonly govDataUntouched: true;
}

// ---------------------------------------------------------------------------
// 服务实现
// ---------------------------------------------------------------------------

export function createRecoveryService(deps: RecoveryDeps): RecoveryService {
  const db = deps.db;
  const stepTimeoutMs = deps.stepTimeoutMs ?? 25_000;
  const trustProvision = deps.trustProvision ?? createDefaultTrustProvision();
  const commandRequestBudgetMs = resolveRequestBudgetMs(deps.commandRequestBudgetMs);

  function cleanupDeps(): CleanupServiceDeps {
    return {
      db,
      config: deps.config,
      jj: deps.jj,
      env: deps.env,
      orca: deps.orca,
      ...(deps.stepTimeoutMs !== undefined ? { stepTimeoutMs: deps.stepTimeoutMs } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // operationShow
  // -------------------------------------------------------------------------

  async function operationShow(input: { readonly requestId: string }): Promise<OperationShowResult> {
    const row = db
      .prepare(
        'SELECT operation_id FROM operations WHERE request_id = ?',
      )
      .get(input.requestId);
    if (row === undefined) {
      throw new GovError('E_NOT_FOUND', `操作不存在(requestId): ${input.requestId}`);
    }
    const op = loadOperation(db, String(row.operation_id));
    const linkage = parseLinkage(db, op);
    const facts = await gatherExternalFacts(deps, db, linkage);

    let task: OperationShowResult['task'] = null;
    if (linkage.taskId !== null) {
      const t = db
        .prepare('SELECT task_id, status, blocked_reason, current_claim_id, orca_task_id FROM tasks WHERE task_id = ?')
        .get(linkage.taskId);
      if (t !== undefined) {
        task = {
          taskId: String(t.task_id),
          status: String(t.status),
          blockedReason: t.blocked_reason === null ? null : String(t.blocked_reason),
          currentClaimId: t.current_claim_id === null ? null : String(t.current_claim_id),
          orcaTaskId: t.orca_task_id === null ? null : String(t.orca_task_id),
        };
      }
    }
    let claim: OperationShowResult['claim'] = null;
    if (linkage.claimId !== null) {
      const ctx = tryLoadClaimContext(db, linkage.claimId);
      if (ctx !== null) {
        claim = {
          claimId: ctx.claimId,
          status: ctx.claimStatus,
          dispatchId: ctx.dispatchId,
          workspaceId: ctx.workspaceId,
        };
      }
    }
    return { operation: op, linkage, task, claim, externalFacts: facts };
  }

  // -------------------------------------------------------------------------
  // operationResume
  // -------------------------------------------------------------------------

  async function operationResume(input: ResumeInput): Promise<ResumeResult> {
    // 命令路线要按请求剩余时间限制等就绪的时长，从进入这里起算。
    const requestStartedAt = Date.now();
    const op = loadOperation(db, input.operationId);
    const linkage = parseLinkage(db, op);

    if (input.action === 'verify-external') {
      requireResumableStatus(op);
      const facts = await gatherExternalFacts(deps, db, linkage);
      const { classification, reason } = classify(linkage.category, facts);
      const verificationId = VERIFICATION_ID_PREFIX + randomBytes(12).toString('base64url');
      const checkedAt = new Date().toISOString();
      const payload = {
        verificationId,
        operationId: op.operationId,
        requestId: op.requestId,
        category: linkage.category,
        classification,
        reason,
        facts,
        checkedAt,
      };
      const json = JSON.stringify(payload);
      db.prepare(
        'INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(linkage.taskId, RECOVERY_EVENT_TYPES.verification, input.session, json, sha256Hex(json), checkedAt);
      return {
        action: 'verify-external',
        verificationId,
        operationId: op.operationId,
        category: linkage.category,
        classification,
        reason,
        facts,
        checkedAt,
      };
    }

    if (input.action === 'confirm-done') {
      const prior = findDisposition(db, RECOVERY_EVENT_TYPES.confirmed, op.operationId);
      if (prior !== undefined) {
        return {
          action: 'confirm-done',
          operationId: op.operationId,
          category: linkage.category,
          idempotentReplay: true,
          summary: (prior['summary'] as Record<string, unknown>) ?? {},
        };
      }
      requireResumableStatus(op);
      const verification = requireVerification(op, input, 'confirm-done', 'EXTERNAL_DONE');
      const summary = await confirmDownstream(op, linkage, verification, requestStartedAt);
      settleOperationStatus(db, op.operationId, 'CONFIRMED', 'confirm-done');
      recordDisposition(RECOVERY_EVENT_TYPES.confirmed, op, linkage, input.session, summary);
      return { action: 'confirm-done', operationId: op.operationId, category: linkage.category, idempotentReplay: false, summary };
    }

    // mark-failed-retryable
    const prior = findDisposition(db, RECOVERY_EVENT_TYPES.markedFailed, op.operationId);
    if (prior !== undefined) {
      return {
        action: 'mark-failed-retryable',
        operationId: op.operationId,
        category: linkage.category,
        idempotentReplay: true,
        summary: (prior['summary'] as Record<string, unknown>) ?? {},
      };
    }
    requireResumableStatus(op);
    const verification = requireVerification(op, input, 'mark-failed-retryable', 'EXTERNAL_ABSENT');
    const summary = await markFailedDownstream(op, linkage, verification, input.session);
    settleOperationStatus(db, op.operationId, 'FAILED', 'mark-failed-retryable');
    recordDisposition(RECOVERY_EVENT_TYPES.markedFailed, op, linkage, input.session, summary);
    return { action: 'mark-failed-retryable', operationId: op.operationId, category: linkage.category, idempotentReplay: false, summary };
  }

  function requireVerification(
    op: OperationRow,
    input: ResumeInput,
    action: 'confirm-done' | 'mark-failed-retryable',
    expected: ExternalClassification,
  ): VerificationRecord {
    if (input.verificationRef === undefined || input.verificationRef.length === 0) {
      throw new GovError('E_RECOVERY_UNVERIFIED', `${action} 必须附带本操作的 verify-external 回执引用`);
    }
    const record = findVerification(db, input.verificationRef, op.operationId);
    if (record === undefined) {
      throw new GovError(
        'E_RECOVERY_UNVERIFIED',
        `查明回执不存在或不属于该操作(${input.verificationRef} / ${op.operationId})`,
      );
    }
    if (record.classification !== expected) {
      throw new GovError(
        'E_RECOVERY_UNVERIFIED',
        `查明结论为 ${record.classification}(${record.reason})，不可 ${action}(需 ${expected})`,
      );
    }
    return record;
  }

  function recordDisposition(
    type: string,
    op: OperationRow,
    linkage: OperationLinkage,
    session: string,
    summary: Record<string, unknown>,
  ): void {
    // task_id 可空：信封级等无任务关联的处置也留档（与查明回执同口径）。
    const json = JSON.stringify({ operationId: op.operationId, requestId: op.requestId, category: linkage.category, summary });
    db.prepare(
      'INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(linkage.taskId, type, session, json, sha256Hex(json), new Date().toISOString());
  }

  // -- confirm-done 的下游（分类必须已判 DONE；副作用绝不重复） -----------------

  async function confirmDownstream(
    op: OperationRow,
    linkage: OperationLinkage,
    verification: VerificationRecord,
    requestStartedAt: number,
  ): Promise<Record<string, unknown>> {
    if (linkage.category === 'merge-confirm') {
      return settleConfirmedMerge(linkage, verification);
    }
    if (linkage.category === 'research-source' || linkage.category === 'experiment-run') {
      return settleConfirmedRunWork(op, linkage, verification);
    }
    if (linkage.category === 'envelope') {
      throw new GovError(
        'E_RECOVERY_UNVERIFIED',
        '信封级操作无法机械连线外部事实（分类必为 UNKNOWN），请对 claim:/merge: 步骤操作逐段恢复',
      );
    }
    if (linkage.claimId === null || linkage.taskId === null) {
      throw new GovError('E_RECOVERY_STATE_INVALID', `认领链操作缺任务/认领关联: ${op.requestId}`);
    }
    const claim = loadClaimContext(db, linkage.claimId);
    if (claim.claimStatus !== 'UNCERTAIN') {
      throw new GovError(
        'E_RECOVERY_STATE_INVALID',
        `认领状态 ${claim.claimStatus} 不可查明恢复(须 UNCERTAIN): ${claim.claimId}`,
      );
    }
    switch (linkage.category) {
      case 'claim-workspace':
      case 'claim-env':
      case 'claim-trust':
        return resumePreparation(op, claim, linkage.category, verification, requestStartedAt);
      case 'claim-terminal':
        throw new GovError(
          'E_RECOVERY_UNVERIFIED',
          '终端这一步的结果不确定，没有可以确认完成的事实，不能续跑：请在 Orca 里确认终端已经关掉，再标记失败',
        );
      case 'claim-worker-start':
        return adoptDiscoveredDispatch(claim, verification);
      case 'claim-accept-writable':
        return resumeAcceptedClaim(claim);
      default:
        throw new GovError('E_RECOVERY_STATE_INVALID', `未知恢复类别: ${linkage.category}`);
    }
  }

  /**
   * 重派（续跑、换发）走命令路线失败时关掉 gov 开的终端。没有开过终端、或者已经关掉时
   * 返回 null，否则是没关掉的原因。结果记在步骤账本的 terminal-close 一步：没关掉时那一单
   * 是结果不确定，人到 Orca 里关掉终端之后可以对它标记失败。
   */
  async function closeCommandTerminal(terminal: CommandTerminal | undefined, reason: string): Promise<string | null> {
    if (terminal === undefined) {
      return null;
    }
    const closed = await terminal.close(reason);
    return closed.ok ? null : closed.message;
  }

  /**
   * mid-prepare 续跑：已查明资源不重建（workspace/env 按查明事实修复库内行），
   * 从下一阶段续跑 trust / worker-start，再补完 claim+accept 等价收尾
   * （setWritable → UNCERTAIN→ACTIVE → 任务 accept）。续跑中新不确定仍置回
   * UNCERTAIN 由人工再查明；确定失败保留已查明资源、认领留 UNCERTAIN 转人工。
   */
  async function resumePreparation(
    op: OperationRow,
    claim: ClaimContext,
    category: OperationCategory,
    verification: VerificationRecord,
    /** 请求进入服务层的时刻：命令路线按请求剩余时间限制等就绪和挂派工的时长。 */
    requestStartedAt: number,
  ): Promise<Record<string, unknown>> {
    const task = db.prepare('SELECT status, orca_task_id FROM tasks WHERE task_id = ?').get(claim.taskId);
    if (task === undefined) {
      throw new GovError('E_NOT_FOUND', `任务不存在: ${claim.taskId}`);
    }
    if (String(task.status) !== 'DECLARED') {
      throw new GovError(
        'E_RECOVERY_STATE_INVALID',
        `任务状态 ${String(task.status)} 不可续跑准备(须 DECLARED): ${claim.taskId}`,
      );
    }
    // 续跑重派不得丢执行者的 agent、模型、推理强度和 executor 阶段通道。角色解析
    // 含核对 agent 已安装，放在修复工作区行、建环境、预置信任之前，不满足即拒。
    const specAny = loadDeclaredSpecAny(db, claim.taskId, deps.config);
    const spec = asEngineeringSpec(specAny);
    const executorLaunch = await resolveRoleLaunch(deps.config, deps.orca, specAny, 'executor', stepTimeoutMs);
    // 命令路线要用的终端端口：装配进来的端口没有终端那几个方法时，在修复工作区行、建环境、
    // 预置信任之前就拒绝。执行者不写启动命令时用不到它。
    const command = executorLaunch.command;
    const terminalPort: OrcaTerminalPort | null = command !== undefined ? requireTerminalPort(deps.orca, 'executor') : null;

    /**
     * 续跑的入口条件，等 Orca 之后判一次，命令路线等终端里的 agent 就绪之后再判一次。
     * 只看任务状态不够：另一路对同一个操作做了 mark-failed-retryable 时，认领已 FENCED、
     * 操作已 FAILED，任务状态不变，继续做会给一个已 FENCED 的认领预置信任、启动 worker，
     * 最后才在认领状态迁移那一步报错，留下的资源没有清理登记。
     */
    function assertResumableNow(): void {
      const resumedStatus = String(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(claim.taskId)?.status);
      if (resumedStatus !== 'DECLARED') {
        throw new GovError(
          'E_RECOVERY_STATE_INVALID',
          `任务状态 ${resumedStatus} 不可续跑准备(须 DECLARED): ${claim.taskId}`,
        );
      }
      assertNotDisposed(db, op);
      const claimStatusNow = loadClaimContext(db, claim.claimId).claimStatus;
      if (claimStatusNow !== 'UNCERTAIN') {
        throw new GovError(
          'E_RECOVERY_STATE_INVALID',
          `认领状态 ${claimStatusNow} 不是结果不确定(须 UNCERTAIN)，不再续跑: ${claim.claimId}`,
        );
      }
    }
    assertResumableNow();
    const repo = deps.config.repos.find((r) => r.repoId === spec.repoId);
    if (repo === undefined) {
      throw new GovError('E_REPO_NOT_CONFIGURED', `repoId 未在配置中: ${spec.repoId}`);
    }
    const wsRoot = join(repo.hostPath, '.gov-workspaces');
    const ledger = createResumeLedger(db, claim.claimId);
    const taskDirRel = `${slugify(claim.claimId)}-w`;

    // 库内工作区行修复：workspace 阶段查明时行尚未写入；env 阶段查明时行已在。
    let workspaceId = claim.workspaceId;
    let hostPath = claim.workspaceHostPath;
    let jjName = claim.workspaceName;
    if (category === 'claim-workspace') {
      const w = verification.facts.workspace;
      if (w === null || !w.registered || w.name === null) {
        throw new GovError('E_RECOVERY_UNVERIFIED', 'workspace 查明事实缺失，拒绝续跑');
      }
      jjName = w.name;
      const listed = await deps.jj.workspaceList();
      const entry = listed.workspaces.find((e) => e.name === jjName);
      hostPath = entry?.path ?? hostPath;
      workspaceId = `gws_${randomBytes(12).toString('base64url')}`;
      db.prepare(
        'INSERT INTO workspaces (workspace_id, jj_workspace_name, host_path, base_commit_id) VALUES (?, ?, ?, ?)',
      ).run(workspaceId, jjName, hostPath, spec.baseCommitId);
    }

    // env 阶段：查明存在 → 把发现的容器写回工作区行；未到该阶段 → 真实续跑创建。
    if (hostPath === null) {
      throw new GovError('E_RECOVERY_STATE_INVALID', `认领缺工作区路径，无法续跑: ${claim.claimId}`);
    }
    let envInstanceId = claim.envInstanceId;
    if (category === 'claim-env') {
      const e = verification.facts.env;
      if (e === null || e.envInstanceId === null) {
        throw new GovError('E_RECOVERY_UNVERIFIED', 'env 查明事实缺失，拒绝续跑');
      }
      envInstanceId = e.envInstanceId;
      db.prepare('UPDATE workspaces SET env_instance_id = ?, env_status = ? WHERE workspace_id = ?').run(
        envInstanceId,
        'running',
        workspaceId,
      );
    } else if (category === 'claim-workspace' && workspaceId !== null) {
      const envOp = ledger.begin('env', { workspaceId, taskDirRel });
      try {
        mkdirSync(join(hostPath, taskDirRel), { recursive: true });
        const created = await withStepTimeout(
          deps.env.create({ workspaceHostPath: hostPath, taskDirRel }),
          stepTimeoutMs,
          'resume_env_create',
        );
        envInstanceId = created.envInstanceId;
        db.prepare('UPDATE workspaces SET env_instance_id = ?, env_status = ? WHERE workspace_id = ?').run(
          envInstanceId,
          'running',
          workspaceId,
        );
        ledger.confirm(envOp, 'env', { envInstanceId, taskDirRel });
      } catch (err) {
        return resumeStageFailure(ledger, envOp, 'env', claim, err, 'env');
      }
    }

    // trust 阶段：查明条目存在 → 跳过；否则幂等续跑（已信任不写盘）。
    if (category !== 'claim-trust') {
      const trustOp = ledger.begin('trust', { workspaceId, hostPath });
      try {
        await withStepTimeout(trustProvision(hostPath), stepTimeoutMs, 'resume_trust');
        ledger.confirm(trustOp, 'trust', { hostPath });
      } catch (err) {
        return resumeStageFailure(ledger, trustOp, 'trust', claim, err, 'trust');
      }
    }

    // worker-start：同任务尝试上限沿用 T3.1 口径；成功回执补记尝试事件。
    const attemptsBefore = countWorkerStartAttempts(db, claim.taskId);
    if (attemptsBefore >= WORKER_START_RETRY_LIMIT) {
      throw new GovError(
        'E_CLAIM_RETRY_EXHAUSTED',
        `同任务 worker 启动尝试已达上限 ${WORKER_START_RETRY_LIMIT}，转人工: ${claim.taskId}${truncatedWaitNote(claim.taskId)}`,
      );
    }
    const attempt = attemptsBefore + 1;

    // 命令路线（执行者角色写了启动命令）：在工作区里开终端，等 agent 就绪。信任在上面几步
    // 已经预置或者查明存在，排在开终端之前。——
    // 等就绪最迟的时刻和挂派工的时限都从请求进入的时刻起算，中途做过的事占的时间算在里面。
    const readyDeadlineMs = commandReadyDeadlineMs(requestStartedAt, commandRequestBudgetMs);
    let attachStepTimeoutMs = stepTimeoutMs;
    let commandTerminal: CommandTerminal | undefined;
    if (command !== undefined && terminalPort !== null) {
      const opened = await openCommandTerminal(
        {
          orca: terminalPort,
          ledger,
          stepTimeoutMs,
          readyTimeoutMs: resolveReadyTimeoutMs(deps.commandReadyTimeoutMs),
          readyDeadlineMs,
          requestStartedAt,
        },
        {
          worktree: `path:${hostPath}`,
          command,
          title: commandTerminalTitle('executor', claim.taskId),
          trustNote: trustProvisionNote(trustProvision),
          refs: { taskId: claim.taskId, attempt, resumedFrom: category },
        },
      );
      if (!opened.ok) {
        // 请求时间不够不是启动命令的问题，不记启动尝试；别的失败照记。
        if (!opened.budget) {
          recordTaskEvent(db, claim.taskId, CLAIM_EVENT_TYPES.workerStartAttempt, 'recovery', {
            claimId: claim.claimId,
            attempt,
            agent: executorLaunch.agent,
            command,
            dispatchId: null,
            state: 'error',
            failedStage: opened.stage,
            retryOf: null,
            errorCode: opened.code,
            ...truncatedWaitEventFields(opened),
          });
        }
        // 认领本来就保持 UNCERTAIN、已查明的资源保留。结果不确定的那一步（开终端，或者没
        // 能关掉的终端）在步骤账本里也是结果不确定，人处置完终端再对它标记失败。
        throw new GovError(
          opened.uncertain ? 'E_CLAIM_UNCERTAIN' : 'E_CLAIM_PREP_FAILED',
          `续跑的命令路线启动失败(阶段 ${opened.stage}，已查明资源保留，认领保持 UNCERTAIN 转人工): ${opened.message}`,
        );
      }
      const readyTerminal = opened.terminal;
      commandTerminal = readyTerminal;
      // 等就绪期间状态可能变了，把入口条件同步地再判一遍；变了就关终端，不往下走。
      try {
        assertResumableNow();
      } catch (err) {
        const closeError = await closeCommandTerminal(readyTerminal, 'state_changed');
        throw closeError === null
          ? err
          : new GovError(
              'E_CLAIM_UNCERTAIN',
              `${errorMessage(err)}；终端 ${readyTerminal.handle} 没能关掉(${closeError})，它可能还开着`,
            );
      }
      // 挂派工之前看请求剩余时间，不够就不挂：这时去挂，做完多半在宿主回超时之后，执行者
      // 起来了而令牌没人拿得到。不挂就不算启动尝试。
      const budget = attachBudget(readyDeadlineMs, stepTimeoutMs);
      if (!budget.ok) {
        const closeError = await closeCommandTerminal(readyTerminal, 'request_budget');
        throw closeError === null
          ? new GovError(
              'E_CLAIM_PREP_FAILED',
              `${budget.message}。已查明的资源保留，认领保持 UNCERTAIN，下次续跑时请求时间充裕就能挂上`,
            )
          : new GovError(
              'E_CLAIM_UNCERTAIN',
              `${budget.message}；终端 ${readyTerminal.handle} 没能关掉(${closeError})，它可能还开着`,
            );
      }
      attachStepTimeoutMs = budget.stepTimeoutMs;
    }
    /** claim_worker_start 事件里命令路线才有的两个键：命令原样，和 gov 为这次启动开的终端。 */
    const commandEventFields =
      command !== undefined && commandTerminal !== undefined
        ? { command, launchTerminal: commandTerminal.handle }
        : {};

    const wsOp = ledger.begin('worker-start', {
      task: String(task.orca_task_id),
      worktree: `path:${hostPath}`,
      // 命令路线把派工挂到已经就绪的终端上；这时没有 agent、通道，模型和强度写在命令里。
      ...(commandTerminal !== undefined
        ? { terminal: commandTerminal.handle, command }
        : {
            agent: executorLaunch.agent,
            ...(executorLaunch.receipt !== undefined ? { channel: executorLaunch.receipt } : {}),
          }),
      attempt,
      resumedFrom: category,
    });
    let receipt: WorkerStartReceipt;
    try {
      const started = await withStepTimeout(
        commandTerminal !== undefined
          ? deps.orca.workerStart({
              task: String(task.orca_task_id),
              worktree: `path:${hostPath}`,
              terminal: commandTerminal.handle,
            })
          : deps.orca.workerStart({
              task: String(task.orca_task_id),
              worktree: `path:${hostPath}`,
              agent: executorLaunch.agent,
              ...modelEffortFields(executorLaunch),
            }),
        // 挂派工做完得越晚，结果越可能被宿主丢掉，所以命令路线这一步不超过请求剩下的时间。
        attachStepTimeoutMs,
        'resume_worker_start',
      );
      receipt = started.raw;
    } catch (err) {
      recordTaskEvent(db, claim.taskId, CLAIM_EVENT_TYPES.workerStartAttempt, 'recovery', {
        claimId: claim.claimId,
        attempt,
        agent: executorLaunch.agent,
        ...modelEffortFields(executorLaunch),
        ...commandEventFields,
        ...(executorLaunch.receipt !== undefined
          ? { channelId: executorLaunch.receipt.channelId, settingsPath: executorLaunch.receipt.settingsPath }
          : {}),
        dispatchId: null,
        state: 'error',
        failedStage: null,
        retryOf: null,
        errorCode: err instanceof GovError ? err.code : 'E_CLAIM_PREP_FAILED',
      });
      // 命令路线确定失败时先关终端；结果不确定时不关，派工可能已经挂上去并在运行。
      const closeError = isUncertainOutcome(err) ? null : await closeCommandTerminal(commandTerminal, 'resume_worker_start_failed');
      return resumeStageFailure(
        ledger,
        wsOp,
        'worker-start',
        claim,
        err,
        'worker_start',
        closeError === null ? undefined : `终端没能关掉(${closeError})，它可能还开着`,
      );
    }
    recordTaskEvent(db, claim.taskId, CLAIM_EVENT_TYPES.workerStartAttempt, 'recovery', {
      claimId: claim.claimId,
      attempt,
      agent: executorLaunch.agent,
      ...modelEffortFields(executorLaunch),
      ...commandEventFields,
      ...(executorLaunch.receipt !== undefined
        ? { channelId: executorLaunch.receipt.channelId, settingsPath: executorLaunch.receipt.settingsPath }
        : {}),
      dispatchId: receipt.dispatchId,
      state: receipt.state,
      failedStage: receipt.failedStage ?? null,
      retryOf: null,
    });
    if (!isWorkerStartReady(receipt)) {
      const note = `state=${receipt.state}${receipt.failedStage !== undefined ? ` failedStage=${receipt.failedStage}` : ''}`;
      ledger.fail(wsOp, 'worker-start', 'E_CLAIM_PREP_FAILED', `续跑 worker 启动失败(${note})`);
      // 命令路线：派工没挂上，终端用不上了，关掉它；关不掉时随错误一起报出去。
      const closeError = await closeCommandTerminal(commandTerminal, 'resume_worker_not_ready');
      if (isTrustGateFailure(receipt)) {
        db.prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE task_id = ?').run(
          'trust_gate',
          new Date().toISOString(),
          claim.taskId,
        );
      }
      // 认领留 UNCERTAIN：已查明的资源不销毁（人工证实过），处置走 mark-failed 或再次查明。
      throw new GovError(
        'E_CLAIM_PREP_FAILED',
        `续跑 worker 启动失败(${note})，认领保持 UNCERTAIN 转人工${closeError === null ? '' : `；终端没能关掉(${closeError})，它可能还开着`}`,
      );
    }
    ledger.confirm(wsOp, 'worker-start', {
      dispatchId: receipt.dispatchId,
      terminalHandle: receipt.terminalHandle ?? null,
      state: receipt.state,
    });

    return finalizeResumedClaim(claim, {
      dispatchId: receipt.dispatchId,
      terminalHandle: receipt.terminalHandle ?? null,
      workspaceId,
      envInstanceId: envInstanceId ?? '',
    });
  }

  /**
   * 续跑阶段失败：不确定回 UNCERTAIN（人工再查明）；确定失败保留资源转人工。note 是要
   * 随错误一起报出去的补充，例如命令路线的终端没能关掉。
   */
  function resumeStageFailure(
    ledger: ResumeLedger,
    operationId: string,
    stage: string,
    claim: ClaimContext,
    err: unknown,
    stepName: string,
    note?: string | undefined,
  ): never {
    const message = errorMessage(err);
    if (isUncertainOutcome(err)) {
      ledger.uncertain(operationId, stage, message);
      throw new GovError('E_CLAIM_UNCERTAIN', `续跑结果不确定(阶段 ${stepName})，认领保持 UNCERTAIN: ${message}`);
    }
    ledger.fail(operationId, stage, err instanceof GovError ? err.code : 'E_CLAIM_PREP_FAILED', message);
    throw new GovError(
      'E_CLAIM_PREP_FAILED',
      `续跑失败(阶段 ${stepName}，已查明资源保留，认领保持 UNCERTAIN 转人工): ${message}${note === undefined ? '' : `；${note}`}`,
    );
  }

  /** 查明派工收养：无回执但外部已 ready 的派工直接补齐账面并恢复执行。 */
  async function adoptDiscoveredDispatch(
    claim: ClaimContext,
    verification: VerificationRecord,
  ): Promise<Record<string, unknown>> {
    const d = verification.facts.dispatch;
    const found = d?.dispatches[0];
    if (d === null || d.dispatches.length !== 1 || found === undefined) {
      throw new GovError('E_RECOVERY_UNVERIFIED', 'dispatch 查明事实非唯一，拒绝收养');
    }
    const attempts = countWorkerStartAttempts(db, claim.taskId);
    if (attempts >= WORKER_START_RETRY_LIMIT) {
      throw new GovError(
        'E_CLAIM_RETRY_EXHAUSTED',
        `同任务 worker 启动尝试已达上限 ${WORKER_START_RETRY_LIMIT}，转人工: ${claim.taskId}`,
      );
    }
    // codex-loop iter2 HIGH：规格门前移到 claim_worker_start 计数之前——iter1
    // 把门留在 finalizeResumedClaim 内，NOT_READY 抛错时下方的事件已追加：每次
    // 拒绝消耗一次尝试计数却不形成收养（计数 1 两次拒后即 3），补豁免后重试
    // 被上方 E_CLAIM_RETRY_EXHAUSTED 拒，认领滞留 UNCERTAIN，幂等收养被破坏。
    // 门是纯读（不落任何事件），先行拒绝零计数消耗。
    assertSpecGateForAccept(db, claim.taskId, deps.config);
    recordTaskEvent(db, claim.taskId, CLAIM_EVENT_TYPES.workerStartAttempt, 'recovery', {
      claimId: claim.claimId,
      attempt: countWorkerStartAttempts(db, claim.taskId) + 1,
      dispatchId: found.dispatchId,
      state: found.state,
      failedStage: null,
      retryOf: null,
      adopted: true,
    });
    const ctx = loadClaimContext(db, claim.claimId);
    return finalizeResumedClaim(claim, {
      dispatchId: found.dispatchId,
      terminalHandle: found.terminalHandle,
      workspaceId: ctx.workspaceId,
      envInstanceId: ctx.envInstanceId ?? '',
    });
  }

  /** accept-writable 查明已可写：UNCERTAIN→ACTIVE + 任务 accept（原地恢复）。 */
  async function resumeAcceptedClaim(claim: ClaimContext): Promise<Record<string, unknown>> {
    const task = db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(claim.taskId);
    if (task === undefined || String(task.status) !== 'DECLARED') {
      throw new GovError(
        'E_RECOVERY_STATE_INVALID',
        `任务状态 ${String(task?.status ?? '?')} 与 accept 恢复不符(须 DECLARED): ${claim.taskId}`,
      );
    }
    const transition = applyTaskTransition(db, claim.taskId, 'accept', {
      actor: 'recovery',
      payload: { claimId: claim.claimId, recovered: true },
    });
    applyClaimTransition(db, claim.claimId, 'ACTIVE');
    return {
      claimId: claim.claimId,
      claimStatus: 'ACTIVE',
      taskStatus: transition.to,
      recovered: 'accept-writable',
    };
  }

  /** 补完 claim+accept 等价收尾：切可写（幂等 chmod）→ 认领 ACTIVE → 任务 accept。 */
  async function finalizeResumedClaim(
    claim: ClaimContext,
    facts: {
      readonly dispatchId: string;
      readonly terminalHandle: string | null;
      readonly workspaceId: string | null;
      readonly envInstanceId: string;
    },
  ): Promise<Record<string, unknown>> {
    const task = db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(claim.taskId);
    if (task === undefined || String(task.status) !== 'DECLARED') {
      throw new GovError(
        'E_RECOVERY_STATE_INVALID',
        `任务状态 ${String(task?.status ?? '?')} 不可收尾续跑(须 DECLARED): ${claim.taskId}`,
      );
    }
    const spec = loadDeclaredSpec(db, claim.taskId, deps.config);

    // P2.3-I1（codex-loop iter1 兑现）：accept 等价路径与正常 accept 同门——
    // mid-prepare 崩溃恰落 claim↔accept 无门窗口，恢复收尾若不钉规格门，
    // v2 medium/high 可经 UNCERTAIN→ACTIVE 绕过「READY 结论或操作员豁免」。
    // 豁免由操作员经既有 API 落 operator_exemptions（recordSpecGateExemption），
    // 此处只消费该事实（claims.ts:816 先例），不代操作员制造豁免。
    assertSpecGateForAccept(db, claim.taskId, deps.config);

    const stage = `accept-writable:${countAcceptWritableSteps(db, claim.claimId) + 1}`;
    const ledger = createStepLedger(db, claim.claimId);
    const opId = ledger.begin(stage, { claimId: claim.claimId, envInstanceId: facts.envInstanceId, resumed: true });
    try {
      await withStepTimeout(deps.env.setWritable(facts.envInstanceId), stepTimeoutMs, stage);
    } catch (err) {
      const message = errorMessage(err);
      if (isUncertainOutcome(err)) {
        ledger.uncertain(opId, stage, message);
        throw new GovError('E_CLAIM_UNCERTAIN', `续跑切可写结果不确定: ${message}`);
      }
      ledger.fail(opId, stage, 'E_ENV_SWITCH_FAILED', message);
      throw new GovError('E_ENV_SWITCH_FAILED', `续跑切可写失败(认领保持 UNCERTAIN 转人工): ${message}`);
    }
    ledger.confirm(opId, stage, { envInstanceId: facts.envInstanceId });

    const issued = withTransaction(db, (tx) => {
      applyClaimTransition(tx, claim.claimId, 'ACTIVE');
      const token = issueToken(tx, {
        role: 'executor',
        taskId: claim.taskId,
        claimId: claim.claimId,
        ttlSeconds: spec.budget.maxWallSeconds,
      });
      tx.prepare(
        'UPDATE claims SET dispatch_id = ?, terminal_handle = ?, token_hash = ?, workspace_id = ?, updated_at = ? WHERE claim_id = ?',
      ).run(facts.dispatchId, facts.terminalHandle, sha256Hex(token.token), facts.workspaceId, new Date().toISOString(), claim.claimId);
      tx.prepare('UPDATE tasks SET current_claim_id = ?, blocked_reason = NULL, updated_at = ? WHERE task_id = ?').run(
        claim.claimId,
        new Date().toISOString(),
        claim.taskId,
      );
      return token;
    });
    const transition = applyTaskTransition(db, claim.taskId, 'accept', {
      actor: 'recovery',
      payload: { claimId: claim.claimId, recovered: true },
    });
    return {
      claimId: claim.claimId,
      claimStatus: 'ACTIVE',
      taskStatus: transition.to,
      dispatchId: facts.dispatchId,
      envInstanceId: facts.envInstanceId,
      executorToken: issued.token,
      executorCapabilityId: issued.capabilityId,
    };
  }

  /** 合并查明 DONE：只补账（merges 行 + 任务 MERGED），绝不二次移动 bookmark。 */
  function settleConfirmedMerge(
    linkage: OperationLinkage,
    verification: VerificationRecord,
  ): Record<string, unknown> {
    if (linkage.taskId === null || linkage.submissionId === null) {
      throw new GovError('E_RECOVERY_STATE_INVALID', '合并操作缺任务/提交关联');
    }
    const b = verification.facts.bookmark;
    if (b === null || b.current === null || b.to === null || b.current !== b.to) {
      throw new GovError('E_RECOVERY_UNVERIFIED', 'bookmark 查明事实与合并提交不一致，拒绝补账');
    }
    const task = db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(linkage.taskId);
    if (task === undefined) {
      throw new GovError('E_NOT_FOUND', `任务不存在: ${linkage.taskId}`);
    }
    if (String(task.status) === 'MERGED') {
      return { taskId: linkage.taskId, taskStatus: 'MERGED', idempotentReplay: true };
    }
    if (String(task.status) !== 'APPROVED') {
      throw new GovError(
        'E_RECOVERY_STATE_INVALID',
        `任务状态 ${String(task.status)} 不可合并补账(须 APPROVED): ${linkage.taskId}`,
      );
    }
    const mergeId = MERGE_ID_PREFIX + randomBytes(12).toString('base64url');
    const confirmedAt = new Date().toISOString();
    try {
      db.prepare(
        `INSERT INTO merges (merge_id, submission_id, target_bookmark, expected_target_commit, result_commit, confirmed_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(mergeId, linkage.submissionId, b.bookmark, b.expected ?? b.current, b.to, confirmedAt);
    } catch (err) {
      if (!errorMessage(err).includes('UNIQUE')) {
        throw err;
      }
      // 崩断重入：合并行已存在则复用。
    }
    db.prepare('UPDATE tasks SET merged_commit_id = ?, updated_at = ? WHERE task_id = ?').run(b.to, confirmedAt, linkage.taskId);
    applyTaskTransition(db, linkage.taskId, 'merge_confirmed', {
      actor: 'recovery',
      payload: { mergeId, submissionId: linkage.submissionId, bookmark: b.bookmark, from: b.expected ?? b.current, to: b.to, recovered: true },
    });
    db.prepare('UPDATE tasks SET blocked_reason = NULL, updated_at = ? WHERE task_id = ? AND blocked_reason = ?').run(
      new Date().toISOString(),
      linkage.taskId,
      'merge_uncertain',
    );
    return { taskId: linkage.taskId, taskStatus: 'MERGED', mergeId, bookmarkMovedAgain: false };
  }

  /**
   * 派发步骤查明 DONE（P2.1 评审 I1 后半，P2.2 落地）：外部 worker 已就绪但
   * 首跑未收到回执——补齐账面（落步骤成功事件，携带查明 dispatchId 与
   * adopted 标记），此后停止/臂归属/尝试计数都能按事件真源工作。不驱动工作流
   * （若任务已因超时停车，由操作员 resume 后继续；账面收养先于状态恢复）。
   */
  function settleConfirmedRunWork(
    op: OperationRow,
    linkage: OperationLinkage,
    verification: VerificationRecord,
  ): Record<string, unknown> {
    if (linkage.taskId === null || linkage.runWorkerId === undefined || linkage.runAttempt === undefined) {
      throw new GovError('E_RECOVERY_STATE_INVALID', `派发步骤操作缺任务/来源运行/尝试关联: ${op.requestId}`);
    }
    const d = verification.facts.dispatch;
    const found = d?.dispatches[0];
    if (d === null || d.dispatches.length !== 1 || found === undefined) {
      throw new GovError('E_RECOVERY_UNVERIFIED', '查明派工非唯一，拒绝收养账面');
    }
    const isResearch = linkage.category === 'research-source';
    const eventType = isResearch ? RESEARCH_EVENT_TYPES.sourceDispatched : EXPERIMENT_EVENT_TYPES.runDispatched;
    // 臂归属从启动前账本取（codex-loop iter1）：UNCERTAIN 后 armId 只有
    // external_refs_json 里有明文——收养事件不补写，collectJudgeRuns 的臂间
    // 切片会永久丢该运行（judge.ts 以本事件为 runId→armId 的真源）。
    const adoptedArmId = !isResearch && typeof op.externalRefs?.['armId'] === 'string'
      ? (op.externalRefs['armId'] as string)
      : null;
    recordTaskEvent(db, linkage.taskId, eventType, 'recovery', {
      ...(isResearch ? { sourceId: linkage.runWorkerId } : { runId: linkage.runWorkerId }),
      ...(adoptedArmId !== null ? { armId: adoptedArmId } : {}),
      dispatchId: found.dispatchId,
      attempt: linkage.runAttempt,
      state: found.state,
      adopted: true,
      recoveredOperationId: op.operationId,
    });
    return {
      taskId: linkage.taskId,
      ...(isResearch ? { sourceId: linkage.runWorkerId } : { runId: linkage.runWorkerId }),
      dispatchId: found.dispatchId,
      state: found.state,
      adopted: true,
      nextStep: '账面已收养；若工作流已 PARKED，先 resume 再继续（后续重派走新 attempt）',
    };
  }

  /**
   * 派发步骤查明 ABSENT：外部启动未生效——落步骤失败事件（计入该来源/运行的
   * 尝试计数，重派自动递增账本键），不动认领（派发步骤与任务认领是两条账）。
   */
  function markRunWorkFailed(
    op: OperationRow,
    linkage: OperationLinkage,
    verification: VerificationRecord,
    session: string,
  ): Record<string, unknown> {
    if (linkage.taskId === null || linkage.runWorkerId === undefined || linkage.runAttempt === undefined) {
      throw new GovError('E_RECOVERY_STATE_INVALID', `派发步骤操作缺任务/来源运行/尝试关联: ${op.requestId}`);
    }
    const isResearch = linkage.category === 'research-source';
    const eventType = isResearch ? RESEARCH_EVENT_TYPES.sourceFailed : EXPERIMENT_EVENT_TYPES.runFailed;
    recordTaskEvent(db, linkage.taskId, eventType, session, {
      ...(isResearch ? { sourceId: linkage.runWorkerId } : { runId: linkage.runWorkerId }),
      attempt: linkage.runAttempt,
      code: 'E_RECOVERY_MARKED_FAILED',
      message: `查明 ABSENT：外部启动未生效(${verification.reason})`,
      recoveredOperationId: op.operationId,
    });
    return {
      taskId: linkage.taskId,
      ...(isResearch ? { sourceId: linkage.runWorkerId } : { runId: linkage.runWorkerId }),
      disposition: 'failed-retryable',
      retry: '该来源/运行换新 attempt 重派（dispatchSource/dispatchRun 按事件自动递增计数）',
    };
  }

  // -- mark-failed-retryable 的下游（分类必须已判 ABSENT） ---------------------

  async function markFailedDownstream(
    op: OperationRow,
    linkage: OperationLinkage,
    verification: VerificationRecord,
    session: string,
  ): Promise<Record<string, unknown>> {
    if (linkage.category === 'merge-confirm') {
      if (linkage.taskId === null) {
        throw new GovError('E_RECOVERY_STATE_INVALID', '合并操作缺任务关联');
      }
      db.prepare('UPDATE tasks SET blocked_reason = NULL, updated_at = ? WHERE task_id = ? AND blocked_reason = ?').run(
        new Date().toISOString(),
        linkage.taskId,
        'merge_uncertain',
      );
      return {
        taskId: linkage.taskId,
        disposition: 'merge_uncertain_cleared',
        retry: '换新 requestId 重走 completeTask（confirmMerge 自动递增 attempt 键）',
      };
    }
    if (linkage.category === 'research-source' || linkage.category === 'experiment-run') {
      return markRunWorkFailed(op, linkage, verification, session);
    }
    if (linkage.category === 'envelope') {
      throw new GovError(
        'E_RECOVERY_UNVERIFIED',
        '信封级操作无法机械连线外部事实（分类必为 UNKNOWN），请对 claim:/merge: 步骤操作逐段恢复',
      );
    }
    if (linkage.claimId === null || linkage.taskId === null) {
      throw new GovError('E_RECOVERY_STATE_INVALID', `认领链操作缺任务/认领关联: ${op.requestId}`);
    }
    const claim = loadClaimContext(db, linkage.claimId);
    if (claim.claimStatus !== 'UNCERTAIN') {
      throw new GovError(
        'E_RECOVERY_STATE_INVALID',
        `认领状态 ${claim.claimStatus} 不可标记失败(须 UNCERTAIN): ${claim.claimId}`,
      );
    }

    // 旧 writer 结算纪律：DISPATCHED 后中断的认领可能持有派工（accept-writable 场景）。
    // 派工挂在 gov 开的终端上时，结算先关终端（这就是停它）、再停派工，之后才是这里的释放。
    let settlement: DispatchSettlementOutcome | null = null;
    const releaseProblems: string[] = [];
    if (claim.dispatchId !== null) {
      settlement = await settleDispatchWithEvidence(linkage.taskId, claim.dispatchId, session);
      // 结算后即释放派工台账（cleanup 的 dispatch 项动作同款；失败不阻断 FENCE）。挂在 gov 开的
      // 终端上的派工要看回执，判断和 cleanup 的派工项是同一个：回执不是 released、already_released，
      // 也不是 retained 加 external_terminal 或 ownership_transferred 时不算释放完成。释放失败和
      // 回执不对都记下来，留给任务收尾时的派工项再拦。
      try {
        const released = await withStepTimeout(deps.orca.workerRelease(claim.dispatchId), stepTimeoutMs, 'recovery_worker_release');
        if (settlement.via === 'terminal') {
          const problem = unusableReleaseReason(released.raw);
          if (problem !== null) {
            releaseProblems.push(`派工 ${claim.dispatchId} 没有释放完成: ${problem}。留给任务收尾时的派工项再拦`);
          }
        }
      } catch (err) {
        // 释放失败由清理台账兜底：认领侧资源在任务收尾清理时再执行 dispatch 项。
        if (settlement.via === 'terminal') {
          releaseProblems.push(`派工 ${claim.dispatchId} 释放失败: ${errorMessage(err)}。留给任务收尾时的派工项再拦`);
        }
      }
    }

    applyClaimTransition(db, claim.claimId, 'FENCED');
    const revoked = db
      .prepare('UPDATE capabilities SET revoked_at = ? WHERE claim_id = ? AND revoked_at IS NULL')
      .run(new Date().toISOString(), claim.claimId);
    recordTaskEvent(db, linkage.taskId, CLAIM_EVENT_TYPES.released, session, {
      claimId: claim.claimId,
      stage: 'recovery_marked_failed',
      fenced: true,
      revokedCapabilities: Number(revoked.changes),
      verificationId: verification.verificationId,
    });

    // 已存在的准备资源直接回收（查明为 ABSENT 的那一段本就无外部资源）。释放派工的问题
    // 一并报出来，不阻断：认领照样 FENCED。
    const cleanupErrors = [...(await cleanupPreparedResources(claim)), ...releaseProblems];
    return {
      claimId: claim.claimId,
      disposition: 'FENCED',
      revokedCapabilities: Number(revoked.changes),
      settlement,
      cleanupErrors,
      retry: '任务回可认领面后换新 requestId 重走 claim',
    };
  }

  /**
   * 准备期资源的直接回收：env 销毁 + jj 注销 + 目录删除，出错的原因放进返回值。
   *
   * 目录的守卫和删除都在 removeGovWorkspaceDir 里：以前各处拿配置里的仓库路径拼出根再比
   * 前缀，配置里的路径带符号链接时比不上，目录就悄悄留下来，这一项也不报错。
   *
   * 命令路线为这个认领开过终端时：认领行上有派工的，终端已经在结算派工之前关掉；没有派工
   * 的（挂在终端那一步结果不确定），账本里记着终端没关时就按账本关掉，关不掉的原因放进
   * 返回值，那一单在账本里是结果不确定。
   */
  async function cleanupPreparedResources(claim: ClaimContext): Promise<string[]> {
    const errors: string[] = [];
    const ctx = loadClaimContext(db, claim.claimId);
    const resumedRow = ctx.workspaceId === null ? resumedWorkspaceRow(db, claim.claimId) : null;
    const envInstanceId = ctx.envInstanceId ?? resumedRow?.envInstanceId ?? null;
    const workspaceName = ctx.workspaceName ?? resumedRow?.workspaceName ?? null;
    const workspaceHostPath = ctx.workspaceHostPath ?? resumedRow?.hostPath ?? null;
    const workspaceId = ctx.workspaceId ?? resumedRow?.workspaceId ?? null;
    let envSettled = false;
    if (envInstanceId !== null) {
      try {
        await withStepTimeout(deps.env.destroy(envInstanceId), stepTimeoutMs, 'recovery_destroy_env');
        envSettled = true;
      } catch (err) {
        errors.push(`env.destroy(${envInstanceId}): ${errorMessage(err)}`);
      }
    }
    if (workspaceName !== null) {
      try {
        await withStepTimeout(deps.jj.workspaceForget(workspaceName), stepTimeoutMs, 'recovery_forget_ws');
      } catch (err) {
        if (!/No workspace named/i.test(errorMessage(err))) {
          errors.push(`jj.workspaceForget(${workspaceName}): ${errorMessage(err)}`);
        }
      }
    }
    if (workspaceHostPath !== null) {
      const spec = loadDeclaredSpec(db, claim.taskId, deps.config);
      const repo = deps.config.repos.find((r) => r.repoId === spec.repoId);
      try {
        const problem = await removeGovWorkspaceDir({ workspaceHostPath, repoHostPath: repo?.hostPath ?? '' });
        if (problem !== null) {
          errors.push(problem);
        }
      } catch (err) {
        errors.push(`工作区目录 ${workspaceHostPath} 没有删除: ${errorMessage(err)}`);
      }
    }
    if (workspaceId !== null) {
      db.prepare('UPDATE workspaces SET env_status = ?, cleanup_status = ? WHERE workspace_id = ?').run(
        envSettled ? null : envInstanceId === null ? null : 'uncertain',
        'released',
        workspaceId,
      );
    }
    const terminal = claimCommandTerminal(db, claim.claimId);
    if (terminal !== null && !terminal.closed && ctx.dispatchId === null) {
      const port = asTerminalPort(deps.orca);
      const closeError =
        port === null
          ? '装配进来的 Orca 端口没有关终端的方法'
          : await closeClaimCommandTerminal(
              { db, ledger: createStepLedger(db, claim.claimId), orca: port, stepTimeoutMs },
              claim.claimId,
            );
      if (closeError !== null) {
        errors.push(`terminalClose(${terminal.handle}): ${closeError}`);
      }
    }
    return errors;
  }

  // -------------------------------------------------------------------------
  // 派工结算（替换/作废共用）：先判活，再取结算回执；无回执不重派
  // -------------------------------------------------------------------------

  /**
   * 重试耗尽的错误信息后面的一句。这个任务的启动尝试里有开了终端、等到最后没有就绪而等待
   * 时间比配置的时限短的，就列出有几次、各等了多久。只列时间，不断言原因。
   */
  function truncatedWaitNote(taskId: string): string {
    const note = describeTruncatedReadyWaits(truncatedReadyWaits(db, taskId));
    return note === null ? '' : `。${note}`;
  }

  /** worker 仍存活即拒绝——旧 writer 未结算前不得动认领。挂在 gov 开的终端上的派工不走这里，见 settleOldWriter。 */
  async function assertWriterNotAlive(taskId: string, dispatchId: string): Promise<void> {
    try {
      const shown = await withStepTimeout(deps.orca.workerShow(dispatchId), stepTimeoutMs, 'recovery_writer_show');
      if (LIVE_WORKER_STATES.has(shown.raw.worker.state)) {
        throw new GovError(
          'E_RECOVERY_WRITER_ALIVE',
          `旧 writer 仍存活(worker.state=${shown.raw.worker.state})，先结算再替换: ${dispatchId}`,
        );
      }
    } catch (err) {
      if (err instanceof GovError && err.code === 'E_RECOVERY_WRITER_ALIVE') {
        throw err;
      }
      // workerShow 本身失败：判活无结论，交结算段以回执为准。
    }
  }

  /**
   * 结算旧派工，替换执行者和作废任务用：先判活，再取结算回执（无回执不重派）。挂在 gov 开的
   * 终端上的派工例外：执行者在终端里跑着是常态，关掉终端就是停它，所以不判活，直接去结算。
   */
  async function settleOldWriter(taskId: string, dispatchId: string, session: string): Promise<DispatchSettlementOutcome> {
    if (commandTerminalOfDispatch(db, taskId, dispatchId) === null) {
      await assertWriterNotAlive(taskId, dispatchId);
    }
    return settleDispatchWithEvidence(taskId, dispatchId, session);
  }

  /**
   * 取一个派工的结算回执；没有回执就抛错，调用方不往下走。标记失败、换发、作废、收口在飞
   * 评审都走这里。
   *
   * 挂在 gov 开的终端上的派工（命令路线）先关终端。Orca 把 gov 开的终端看成外部的：这种派工
   * 还在运行时 worker-stop 停不掉，Orca 回结果不确定并以错误返回，执行者照常运行；关掉终端
   * 它才结束，状态变成失败、进程已退出（2026-11-29 实测，Orca 1.4.280）。所以顺序是关终端、
   * 确认它确实不活了、再停派工。
   *
   * 关不掉终端就抛错。调用方都把结算放在改状态之前，所以这时什么都没改，可以重试。这里关
   * 终端不记步骤账本：账本的键一个认领一个阶段只开得出一张单，关失败一次之后就没法再记，
   * 重试会被账本拒掉。记成任务事件。
   */
  async function settleDispatchWithEvidence(
    taskId: string,
    dispatchId: string,
    session: string,
  ): Promise<DispatchSettlementOutcome> {
    const govTerminal = commandTerminalOfDispatch(db, taskId, dispatchId);
    if (govTerminal === null) {
      return stopWithEvidence(taskId, dispatchId, session, 'stop');
    }
    const port = asTerminalPort(deps.orca);
    if (port === null) {
      throw new GovError(
        'E_RECOVERY_STATE_INVALID',
        `派工 ${dispatchId} 挂在 gov 开的终端 ${govTerminal.handle} 上，要先关掉终端才能结算，可是装配进来的 Orca 端口没有关终端的方法。派工没有结算`,
      );
    }
    let closedNow: boolean;
    try {
      closedNow = await closeTerminalHandle(port, govTerminal.handle, stepTimeoutMs);
    } catch (err) {
      throw new GovError(
        'E_RECOVERY_STATE_INVALID',
        `派工 ${dispatchId} 挂在 gov 开的终端 ${govTerminal.handle} 上，要先关掉终端才能结算，终端没有关掉: ${errorMessage(err)}。派工没有结算`,
      );
    }
    recordTaskEvent(db, taskId, RECOVERY_EVENT_TYPES.commandTerminalClosed, session, {
      terminal: govTerminal.handle,
      dispatchId,
      ...(govTerminal.owner.kind === 'claim' ? { claimId: govTerminal.owner.claimId } : { reviewId: govTerminal.owner.reviewId }),
      // 和收尾的那条事件一样，分清这次是 gov 关掉的，还是读到的时候终端已经退出。
      ...(closedNow ? { closedBy: 'settle' } : { alreadyExited: true }),
    });
    try {
      const shown = await withStepTimeout(deps.orca.workerShow(dispatchId), stepTimeoutMs, 'recovery_writer_show');
      if (LIVE_WORKER_STATES.has(shown.raw.worker.state)) {
        throw new GovError(
          'E_RECOVERY_WRITER_ALIVE',
          `终端 ${govTerminal.handle} 已经关掉，Orca 仍显示派工存活(worker.state=${shown.raw.worker.state})，先结算再继续: ${dispatchId}`,
        );
      }
    } catch (err) {
      if (err instanceof GovError && err.code === 'E_RECOVERY_WRITER_ALIVE') {
        throw err;
      }
      // workerShow 本身失败：判活无结论，交下面的结算以回执为准。
    }
    return stopWithEvidence(taskId, dispatchId, session, 'terminal');
  }

  /**
   * 停派工并取回执。停的结果不确定时要有正面的退出证据才改成放弃；派工已经不在了按 gone 算。
   * stoppedVia 是停成功时回执里的 via：直接停是 stop，前面先关过终端是 terminal。
   */
  async function stopWithEvidence(
    taskId: string,
    dispatchId: string,
    session: string,
    stoppedVia: 'stop' | 'terminal',
  ): Promise<DispatchSettlementOutcome> {
    try {
      const stopped = await withStepTimeout(deps.orca.workerStop(dispatchId), stepTimeoutMs, 'recovery_worker_stop');
      const receipt: DispatchSettlementOutcome = {
        dispatchId,
        state: stopped.raw.state,
        alreadySettled: stopped.raw.alreadySettled ?? null,
        processAction: stopped.raw.processAction ?? null,
        via: stoppedVia,
      };
      recordTaskEvent(db, taskId, RECOVERY_EVENT_TYPES.dispatchSettled, session, { ...receipt });
      return receipt;
    } catch (err) {
      const message = errorMessage(err);
      if (isUncertainOutcome(err)) {
        // 正面退出证据才可 abandon：workerShow 显示已非运行（merges.ts 同口径）。
        try {
          const shown = await withStepTimeout(deps.orca.workerShow(dispatchId), stepTimeoutMs, 'recovery_worker_show');
          if (shown.raw.worker.state !== 'running' && !LIVE_WORKER_STATES.has(shown.raw.worker.state)) {
            const abandoned = await withStepTimeout(deps.orca.workerAbandon(dispatchId), stepTimeoutMs, 'recovery_worker_abandon');
            const receipt: DispatchSettlementOutcome = {
              dispatchId,
              state: abandoned.raw.state,
              alreadySettled: abandoned.raw.alreadySettled ?? null,
              processAction: abandoned.raw.processAction ?? null,
              via: 'abandon',
            };
            recordTaskEvent(db, taskId, RECOVERY_EVENT_TYPES.dispatchSettled, session, { ...receipt });
            return receipt;
          }
        } catch (evidenceErr) {
          throw new GovError(
            'E_RECOVERY_STATE_INVALID',
            `派工结算无回执且退出证据不可得(stop: ${message}; evidence: ${errorMessage(evidenceErr)})，拒绝继续`,
          );
        }
        throw new GovError(
          'E_RECOVERY_STATE_INVALID',
          `派工结算无回执且 worker 显示仍存活(${dispatchId})，拒绝继续`,
        );
      }
      const orcaCode = (err as { detail?: { orcaErrorCode?: string } } | null)?.detail?.orcaErrorCode ?? '';
      if (DISPATCH_GONE_HINTS.some((hint) => orcaCode.includes(hint) || message.includes(hint))) {
        const receipt: DispatchSettlementOutcome = {
          dispatchId,
          state: 'gone',
          alreadySettled: null,
          processAction: null,
          via: 'gone',
        };
        recordTaskEvent(db, taskId, RECOVERY_EVENT_TYPES.dispatchSettled, session, { ...receipt });
        return receipt;
      }
      throw err instanceof GovError
        ? err
        : new GovError('E_RECOVERY_STATE_INVALID', `派工结算失败(${dispatchId}): ${message}`);
    }
  }

  // -------------------------------------------------------------------------
  // §13.14：REVIEW_REQUESTED 上的替换/作废先收口在飞评审
  // -------------------------------------------------------------------------

  async function cancelOpenReview(
    taskId: string,
    session: string,
    reason: 'executor_replaced' | 'task_superseded',
  ): Promise<{ readonly reviewId: string; readonly resourcesDestroyed: number } | null> {
    const submission = latestActiveSubmission(db, taskId);
    if (submission === undefined) {
      return null;
    }
    const row = db
      .prepare(
        'SELECT review_id, verdict, dispatch_id, workspace_id FROM reviews WHERE submission_id = ? ORDER BY rowid DESC LIMIT 1',
      )
      .get(submission.submissionId);
    if (row === undefined) {
      return null;
    }
    const reviewId = String(row.review_id);
    // 已出结论的评审不是「未开始评审」；已作废（review_aborted/superseded 事件
    // 点名该 reviewId）的也不重收口——与 reviews.isReviewDead 同口径。
    let dead = false;
    for (const type of ['review_aborted', 'review_superseded']) {
      const rows = db
        .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ?')
        .all(taskId, type);
      dead ||= rows.some((r) => {
        try {
          const payload = JSON.parse(String(r.payload_json)) as { reviewId?: unknown; oldReviewId?: unknown };
          return payload.reviewId === reviewId || payload.oldReviewId === reviewId;
        } catch {
          return false;
        }
      });
      if (dead) {
        break;
      }
    }
    if (String(row.verdict) !== 'aborted' || dead) {
      return null;
    }
    const dispatchId = row.dispatch_id === null ? null : String(row.dispatch_id);
    if (dispatchId !== null) {
      // 未开始评审的派工先结算（结算失败即中止收口，不留活评审员）。
      await settleDispatchWithEvidence(taskId, dispatchId, session);
    }
    recordTaskEvent(db, taskId, 'review_aborted', session, { reviewId, reason });
    const workspaceId = row.workspace_id === null ? null : String(row.workspace_id);
    let envInstanceId: string | null = null;
    if (workspaceId !== null) {
      const ws = db.prepare('SELECT env_instance_id FROM workspaces WHERE workspace_id = ?').get(workspaceId);
      envInstanceId = ws?.env_instance_id === null || ws?.env_instance_id === undefined ? null : String(ws.env_instance_id);
    }
    recordCleanupIntent(db, taskId, session, {
      reason,
      review: { reviewId, workspaceId, envInstanceId, dispatchId },
    });
    scheduleCleanup(cleanupDeps(), taskId, { kind: 'review', reviewId }, session);
    // runCleanup 逐项幂等：此处只会执行评审侧登记项；若任务同时挂着未决的认领侧
    // 项，收尾门（enforceClaimGate）会如实抛 E_CLEANUP_FAILED 交人工——§13.14
    // 场景（首轮评审在飞）不出现该并列。
    const run = await runCleanup(cleanupDeps(), { taskId, actor: session });
    return { reviewId, resourcesDestroyed: run.done };
  }

  /** 旧提交作废：复用 task_rebase 的 supersededSubmissionIds 载体（注明 reason）。 */
  function voidSubmissions(taskId: string, session: string, reason: string): readonly string[] {
    const rows = db
      .prepare(
        `SELECT s.submission_id AS sid FROM submissions s JOIN claims c ON s.claim_id = c.claim_id WHERE c.task_id = ?`,
      )
      .all(taskId);
    const superseded = supersededSubmissionIds(db, taskId);
    const ids = rows.map((r) => String(r.sid)).filter((sid) => !superseded.has(sid));
    if (ids.length === 0) {
      return [];
    }
    const spec = loadDeclaredSpec(db, taskId, deps.config);
    const newBase = lastKnownTargetCommit(db, taskId, spec.baseCommitId);
    recordTaskEvent(db, taskId, 'task_rebase', session, {
      reason,
      newBase,
      supersededSubmissionIds: ids,
    });
    return ids;
  }

  // -------------------------------------------------------------------------
  // replaceExecutor
  // -------------------------------------------------------------------------

  /** dispatchReplacementClaim 的确定性前置：由 replaceExecutor 在任何状态变更
   * 之前解析并传入（codex-loop iter2 fail-fast，见调用侧注释）。 */
  interface ReplacementDispatchPre {
    readonly spec: TaskSpec;
    readonly executorLaunch: RoleLaunch;
    readonly repoHostPath: string;
    /** 执行者写了启动命令时有值：命令路线要用的终端端口。 */
    readonly terminalPort: OrcaTerminalPort | null;
    /** 请求进入 replaceExecutor 的时刻：命令路线按请求剩余时间限制等就绪和挂派工的时长。 */
    readonly requestStartedAt: number;
  }

  async function replaceExecutor(input: { readonly taskId: string; readonly session: string }): Promise<ReplaceExecutorResult> {
    // 命令路线要按请求剩余时间限制等就绪的时长，从进入这里起算。
    const requestStartedAt = Date.now();
    const entry = requireReplaceable(db, input.taskId);

    // codex-loop iter2 HIGH fail-fast：重派的确定性前置（executor 角色解析，含通道
    // 与 agent 安装核对；就地换发另有工程投影与 repoId 校验）必须在任何状态变更
    // （取消在飞评审/FENCE 旧认领/撤销令牌）之前完成——iter1 把通道解析留在
    // dispatchReplacementClaim 内、FENCE 之后执行：settings 缺失时新认领未建而旧
    // 认领已 FENCED，修复 settings 后重试被上面的认领状态门拒
    // （E_RECOVERY_STATE_INVALID），流程死锁。
    // 口径照 claims.claim 先例（claims.ts 阶段通道解析）：通道解析先于认领行与
    // 任何资源、不消耗 worker 启动尝试。DECLARED 分支由 claims.claim 按任务分型
    // 自行建资源，此处只做角色 fail-fast；工程投影/repo 是 dispatchReplacementClaim
    // 自己的前置，随通道一并前移。入口放行「当前认领已隔离、名下没有活着的认领」之后（评审
    // 第二轮），这种失败可以再调用一次换发接着换发；fail-fast 仍然放在隔离之前，为的是不
    // 白白关掉一个还在干活的执行者。
    const replacementSpecAny = loadDeclaredSpecAny(db, input.taskId, deps.config);
    const replacementLaunch = await resolveRoleLaunch(
      deps.config,
      deps.orca,
      replacementSpecAny,
      'executor',
      stepTimeoutMs,
    );
    // 等待 Orca 期间状态可能变了：执行者提交了、任务被取消、另一路换发已经做完。下一步
    // 就是结算旧派工、FENCE 旧认领，所以把入口条件重读一遍，任务状态、当前认领、认领
    // 状态三样都和进入时一致才继续。后面的分支用这里读到的状态。
    const current = requireReplaceable(db, input.taskId);
    if (
      current.status !== entry.status ||
      current.oldClaimId !== entry.oldClaimId ||
      current.oldClaimStatus !== entry.oldClaimStatus
    ) {
      throw new GovError(
        'E_RECOVERY_STATE_INVALID',
        `等待安装名单期间状态变了，不换发: 任务状态 ${entry.status} 变成 ${current.status}，当前认领 ${entry.oldClaimId} 变成 ${current.oldClaimId}，认领状态 ${entry.oldClaimStatus} 变成 ${current.oldClaimStatus}(${input.taskId})`,
      );
    }
    // 命令路线要用的终端端口：装配进来的端口没有终端那几个方法时，在结算旧派工、FENCE 旧
    // 认领之前就拒绝，和角色解析的 fail-fast 放在一起。
    const command = replacementLaunch.command;
    const terminalPort: OrcaTerminalPort | null = command !== undefined ? requireTerminalPort(deps.orca, 'executor') : null;

    const { status, oldClaimId, oldDispatchId, alreadyIsolated } = current;
    let replacementPre: ReplacementDispatchPre | null = null;
    if (status !== 'DECLARED') {
      const spec = asEngineeringSpec(replacementSpecAny);
      const repo = deps.config.repos.find((r) => r.repoId === spec.repoId);
      if (repo === undefined) {
        throw new GovError('E_REPO_NOT_CONFIGURED', `repoId 未在配置中: ${spec.repoId}`);
      }
      replacementPre = { spec, executorLaunch: replacementLaunch, repoHostPath: repo.hostPath, terminalPort, requestStartedAt };
    }

    // 门：旧 writer 存活即拒绝；随后取结算回执（无回执不重派）。挂在 gov 开的终端上的派工
    // 不判活，关终端就是停它，见 settleOldWriter。旧认领已经隔离过的，它的派工在上一次换发里
    // 结算过了，不再结算。
    let settlement: DispatchSettlementOutcome | null = null;
    if (oldDispatchId !== null && !alreadyIsolated) {
      settlement = await settleOldWriter(input.taskId, oldDispatchId, input.session);
    }

    // §13.14：REVIEW_REQUESTED 先取消并结算未开始评审、作废旧提交、回 ACTIVE。
    let reviewCancelled: ReplaceExecutorResult['reviewCancelled'] = null;
    let voided: readonly string[] = [];
    if (status === 'REVIEW_REQUESTED') {
      reviewCancelled = await cancelOpenReview(input.taskId, input.session, 'executor_replaced');
      voided = voidSubmissions(input.taskId, input.session, 'executor_replaced');
      applyTaskTransition(db, input.taskId, 'executor_replaced', {
        actor: input.session,
        payload: { oldClaimId, settlement, reviewCancelled: reviewCancelled?.reviewId ?? null },
      });
    }

    // 旧认领已经隔离过时不再迁移认领状态：FENCED 是终态，没有出边。下面两件事是幂等的，
    // 每次都做：撤销旧认领的令牌，登记旧认领的清理项。
    if (!alreadyIsolated) {
      applyClaimTransition(db, oldClaimId, 'FENCED');
    }
    const revoked = db
      .prepare('UPDATE capabilities SET revoked_at = ? WHERE claim_id = ? AND revoked_at IS NULL')
      .run(new Date().toISOString(), oldClaimId);
    recordTaskEvent(db, input.taskId, CLAIM_EVENT_TYPES.released, input.session, {
      claimId: oldClaimId,
      stage: 'executor_replaced',
      fenced: true,
      revokedCapabilities: Number(revoked.changes),
      // 上一次换发隔离了旧认领、建新认领失败，这一次是接着换发。
      ...(alreadyIsolated ? { continuedAfterFailure: true } : {}),
    });
    // 旧认领资源登记清理（任务未到收尾面时由台账挂起，收尾时执行；登记过就不再登记）。
    const scheduled = scheduleCleanup(cleanupDeps(), input.taskId, { kind: 'claim', claimId: oldClaimId }, input.session);

    // 重派必须走 retry-of：DECLARED 走既有 claim 服务；已开工任务就地换发新认领。这里说的
    // 是 gov 自己记的重派关系；走命令路线时不向 Orca 传 retryOf，见 dispatchReplacementClaim。
    // DECLARED 分支里 claims.claim 会再查一次安装名单：它为了让并发准入检查到写入
    // 认领行之间不等待，把名单查询放在准入检查之前，没法复用上面的结果。第二次查询
    // 失败时（Orca 恰好不可达、查询超时、agent 刚被卸载），旧认领已经 FENCE、令牌
    // 已撤销，错误原样抛出：任务停在 DECLARED，current_claim_id 仍指向已 FENCED 的旧
    // 认领，没有新认领。恢复办法有两个：协调会话直接再调用 claim（带原来的 retryOf，
    // FENCED 的认领不算存活认领，claim 不受影响），或者再调用一次 replace-executor，
    // 入口会按「当前认领已隔离、名下没有活着的认领」放行。
    if (status === 'DECLARED') {
      const { createClaimService } = await import('./claims.ts');
      const claimService = createClaimService({
        db,
        config: deps.config,
        orca: deps.orca,
        jj: deps.jj,
        env: deps.env,
        trustProvision,
        ...(deps.stepTimeoutMs !== undefined ? { stepTimeoutMs: deps.stepTimeoutMs } : {}),
      });
      let claimed: Awaited<ReturnType<typeof claimService.claim>>;
      try {
        // 计时从进入 replaceExecutor 的时刻起算：上面结算旧派工用掉的时间也算在这次请求里。
        claimed = await claimService.claim(
          input.session,
          {
            taskId: input.taskId,
            ...(oldDispatchId !== null ? { retryOf: oldDispatchId } : {}),
          },
          { requestStartedAt },
        );
      } catch (err) {
        throw replaceFailureWithRecovery(err, input.taskId, '直接调用 claim（带原来的 retryOf）');
      }
      return {
        taskId: input.taskId,
        taskStatus: 'DECLARED',
        oldClaimId,
        newClaimId: claimed.claimId,
        newDispatchId: claimed.dispatchId,
        retryOf: oldDispatchId,
        settlement,
        reviewCancelled,
        voidedSubmissionIds: voided,
        scheduledCleanupItems: scheduled.newlyRegistered.length,
        executorToken: claimed.executorToken,
        executorCapabilityId: claimed.executorCapabilityId,
        claimStatus: 'DISPATCHED',
      };
    }

    if (replacementPre === null) {
      // 结构性不可达：非 DECLARED 分支的 pre 已在前置 fail-fast 段解析（上方
      // status !== 'DECLARED' 判定与这里的 else 分支同一状态事实）。
      throw new GovError('E_RECOVERY_STATE_INVALID', `换发前置未解析(状态 ${status}): ${input.taskId}`);
    }
    // 换发把任务状态迁走之后（REVIEW_REQUESTED 先回 ACTIVE）的状态：命令路线等执行者就绪之后要和它一致。
    const replaceTargetStatus = String(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(input.taskId)?.status);
    let replacement: Awaited<ReturnType<typeof dispatchReplacementClaim>>;
    try {
      replacement = await dispatchReplacementClaim(
        input.taskId,
        input.session,
        oldDispatchId,
        replacementPre,
        replaceTargetStatus,
      );
    } catch (err) {
      throw replaceFailureWithRecovery(err, input.taskId, '再调用一次换发');
    }
    return {
      taskId: input.taskId,
      taskStatus: String(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(input.taskId)?.status),
      oldClaimId,
      newClaimId: replacement.claimId,
      newDispatchId: replacement.dispatchId,
      retryOf: oldDispatchId,
      settlement,
      reviewCancelled,
      voidedSubmissionIds: voided,
      scheduledCleanupItems: scheduled.newlyRegistered.length,
      executorToken: replacement.executorToken,
      executorCapabilityId: replacement.executorCapabilityId,
      claimStatus: 'ACTIVE',
    };
  }

  /**
   * 换发在隔离旧认领之后建新认领失败时，给错误信息补上恢复办法。这时旧认领已经 FENCED，任务
   * 没有执行者。新认领确定失败、已经回滚的，有办法接着做；不想做了就取消任务。接着做的办法
   * 两个分支不一样，由调用处传进来（retryHint）：已开工的任务就地建新认领，入口放行了「当前
   * 认领已隔离、名下没有活着的认领」，再调用一次换发就行；任务还在 DECLARED 时走的是嵌套调用
   * 认领那一个分支，直接调用认领就行，它同样可以再调用一次换发。两个分支的调用处都要经过这里。
   *
   * 三种情况不加这句：新认领置了 UNCERTAIN 的，任务名下还有活着的认领，要先在恢复面处置它；
   * 启动尝试到了上限的，再启动也会被拒；任务自己已经不在可替换的状态，比如等就绪期间被取消
   * 了。
   */
  function replaceFailureWithRecovery(err: unknown, taskId: string, retryHint: string): unknown {
    if (!(err instanceof GovError) || err.code === 'E_CLAIM_UNCERTAIN') {
      return err;
    }
    const status = String(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status);
    if (!REPLACEABLE_TASK_STATUSES.includes(status)) {
      return err;
    }
    const hint =
      err.code === 'E_CLAIM_RETRY_EXHAUSTED'
        ? '旧认领已经隔离，任务现在没有执行者；启动尝试已经到了上限，再调用换发也会被拒：取消任务，或者人工处理'
        : `旧认领已经隔离，任务现在没有执行者。恢复办法有两个：${retryHint}，或者取消任务`;
    return new GovError(err.code, `${err.message}。${hint}`);
  }

  /**
   * 已开工任务的换发认领：T3.1 claim() 的 DECLARED 门不放行 ACTIVE/
   * CHANGES_REQUESTED，故在此以同一口径重建（prepareWorkspace + workerStart
   * retry-of + setWritable → 认领 ACTIVE），任务状态不动。
   *
   * P1.3-I（codex-loop iter1 兑现）：换发重派解析 executor 阶段通道（此前裸
   * agentPolicy.executor，v2 任务换发丢通道）。codex-loop iter2 起该解析随
   * pre 参数由 replaceExecutor 在任何状态变更之前完成（见调用侧 fail-fast 注
   * 释）；本函数不再自行解析，只消费前置结果。
   */
  async function dispatchReplacementClaim(
    taskId: string,
    session: string,
    retryOf: string | null,
    pre: ReplacementDispatchPre,
    /** 调用时的任务状态：命令路线等执行者就绪之后要和它一致。 */
    expectedTaskStatus: string,
  ): Promise<{
    readonly claimId: string;
    readonly dispatchId: string;
    readonly terminalHandle: string | null;
    readonly executorToken: string;
    readonly executorCapabilityId: string;
  }> {
    const task = db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(taskId);
    if (task === undefined || task.orca_task_id === null) {
      throw new GovError('E_RECOVERY_STATE_INVALID', `任务尚未完成 Orca 登记: ${taskId}`);
    }
    const attemptsBefore = countWorkerStartAttempts(db, taskId);
    if (attemptsBefore >= WORKER_START_RETRY_LIMIT) {
      throw new GovError(
        'E_CLAIM_RETRY_EXHAUSTED',
        `同任务 worker 启动尝试已达上限 ${WORKER_START_RETRY_LIMIT}，转人工: ${taskId}${truncatedWaitNote(taskId)}`,
      );
    }
    const { spec, executorLaunch, repoHostPath, terminalPort, requestStartedAt } = pre;
    const command = executorLaunch.command;

    const claimId = CLAIM_ID_PREFIX + randomBytes(12).toString('base64url');
    const now = new Date().toISOString();
    db.prepare('INSERT INTO claims (claim_id, task_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(
      claimId,
      taskId,
      'PREPARING',
      now,
      now,
    );
    const ledger = createStepLedger(db, claimId);

    let prepared: PreparedWorkspace | undefined;
    try {
      prepared = await prepareWorkspace(
        { db, jj: deps.jj, env: deps.env, config: deps.config, trustProvision, ledger },
        { claimId, spec, repoHostPath },
      );
    } catch (err) {
      if (err instanceof GovError && err.code === 'E_CLAIM_UNCERTAIN') {
        applyClaimTransition(db, claimId, 'UNCERTAIN');
        recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.uncertain, session, { claimId, stage: 'replace_prepare' });
        throw err;
      }
      const rollbackErrors: string[] = [];
      if (prepared !== undefined) {
        await prepared.cleanup(rollbackErrors);
      }
      recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.released, session, { claimId, stage: 'replace_prepare', rollbackErrors });
      db.prepare('DELETE FROM claims WHERE claim_id = ?').run(claimId);
      throw err;
    }

    const attempt = attemptsBefore + 1;
    // 上面准备资源失败时已经抛出，走到这里工作区一定建好了；命令路线的几个内部函数要用它。
    const replacementWorkspace = prepared;

    /** 换发的新认领确定失败时回收它的工作区和容器、删掉认领行，回滚中出的错记进 released 事件。 */
    async function discardReplacementClaim(stage: string): Promise<void> {
      const rollbackErrors: string[] = [];
      await replacementWorkspace.cleanup(rollbackErrors);
      recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.released, session, { claimId, stage, rollbackErrors });
      db.prepare('DELETE FROM claims WHERE claim_id = ?').run(claimId);
    }

    /**
     * 命令路线的终端没能关掉：终端可能还开着，这个认领不能回滚。把它置 UNCERTAIN，工作区
     * 和容器保留；没关掉的那一单在步骤账本里是结果不确定，人关掉终端后对它标记失败。
     */
    function terminalNotClosed(terminal: CommandTerminal, closeError: string, cause: string): GovError {
      applyClaimTransition(db, claimId, 'UNCERTAIN');
      recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.uncertain, session, { claimId, stage: 'terminal_close' });
      return new GovError(
        'E_CLAIM_UNCERTAIN',
        `换发失败(${cause})，命令路线的终端 ${terminal.handle} 又没能关掉(${closeError})，它可能还开着。` +
          `新认领 ${claimId} 置 UNCERTAIN 转人工，它的工作区和容器保留`,
      );
    }

    // 等就绪最迟的时刻和挂派工的时限都从进入 replaceExecutor 的时刻起算，结算旧派工、建新
    // 认领的资源用掉的时间算在里面。
    const readyDeadlineMs = commandReadyDeadlineMs(requestStartedAt, commandRequestBudgetMs);
    let attachStepTimeoutMs = stepTimeoutMs;
    // 命令路线（执行者角色写了启动命令）：在新认领的工作区里开终端，等 agent 就绪。信任
    // 是准备资源那一步的最后一步，排在开终端之前。——
    let commandTerminal: CommandTerminal | undefined;
    if (command !== undefined && terminalPort !== null) {
      const opened = await openCommandTerminal(
        {
          orca: terminalPort,
          ledger,
          stepTimeoutMs,
          readyTimeoutMs: resolveReadyTimeoutMs(deps.commandReadyTimeoutMs),
          readyDeadlineMs,
          requestStartedAt,
        },
        {
          worktree: `path:${prepared.hostPath}`,
          command,
          title: commandTerminalTitle('executor', taskId),
          trustNote: trustProvisionNote(trustProvision),
          refs: { taskId, attempt, retryOf },
        },
      );
      if (!opened.ok) {
        // 请求时间不够、没有开终端或没有等到最晚时刻的，不是启动命令的问题，不记启动尝试；别的
        // 失败照记；等到最后没有就绪而等待时间比配置的时限短的那种，带着等待的时间和开终端之前用掉的时间。
        if (!opened.budget) {
          recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.workerStartAttempt, session, {
            claimId,
            attempt,
            agent: executorLaunch.agent,
            command,
            dispatchId: null,
            state: 'error',
            failedStage: opened.stage,
            retryOf,
            errorCode: opened.code,
            ...truncatedWaitEventFields(opened),
          });
        }
        if (opened.uncertain) {
          // 终端可能开出来了却没有拿到句柄，或者没能关掉：新认领不能回滚，资源保留。
          applyClaimTransition(db, claimId, 'UNCERTAIN');
          recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.uncertain, session, { claimId, stage: opened.stage });
          throw new GovError(
            'E_CLAIM_UNCERTAIN',
            `换发的命令路线启动结果不确定(阶段 ${opened.stage})，新认领置 UNCERTAIN 转人工，它的工作区和容器保留: ${opened.message}`,
          );
        }
        await discardReplacementClaim(opened.stage);
        throw new GovError(
          'E_CLAIM_PREP_FAILED',
          `换发的命令路线启动失败(阶段 ${opened.stage}，已回滚): ${opened.message}`,
        );
      }
      const readyTerminal = opened.terminal;
      commandTerminal = readyTerminal;
      // 等就绪期间任务可能被取消或被替代，新认领行也可能被别的路动过。任务状态和调用时
      // 不一致，或者新认领已不是 PREPARING，就关终端、回滚新认领，不往下走。
      const statusAfterWait = String(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status);
      const claimStatusAfterWait = String(db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claimId)?.status);
      if (statusAfterWait !== expectedTaskStatus || claimStatusAfterWait !== 'PREPARING') {
        const stateChanged = `任务状态 ${expectedTaskStatus} 变成 ${statusAfterWait}，新认领状态 ${claimStatusAfterWait}`;
        const closeResult = await readyTerminal.close('state_changed');
        if (!closeResult.ok) {
          // 关不掉终端就不能回滚新认领：工作区还在被那个终端使用。
          throw terminalNotClosed(readyTerminal, closeResult.message, `等待执行者就绪期间状态变了(${stateChanged})`);
        }
        await discardReplacementClaim('replace_agent_ready');
        throw new GovError('E_RECOVERY_STATE_INVALID', `等待执行者就绪期间状态变了，不换发: ${stateChanged}(${taskId})`);
      }
      // 挂派工之前看请求剩余时间，不够就不挂：这时去挂，做完多半在宿主回超时之后，执行者
      // 起来了而令牌没人拿得到。不挂就不算启动尝试；新认领回滚，任务还是可以再换发。
      const budget = attachBudget(readyDeadlineMs, stepTimeoutMs);
      if (!budget.ok) {
        const closeError = await closeCommandTerminal(readyTerminal, 'request_budget');
        if (closeError !== null) {
          throw terminalNotClosed(readyTerminal, closeError, '请求剩余时间不够，没有挂派工');
        }
        await discardReplacementClaim('request_budget');
        // 恢复办法由 replaceFailureWithRecovery 补在后面。
        throw new GovError('E_CLAIM_PREP_FAILED', `${budget.message}。换发没有做，新认领已回滚`);
      }
      attachStepTimeoutMs = budget.stepTimeoutMs;
    }
    /** claim_worker_start 事件里命令路线才有的两个键：命令原样，和 gov 为这次启动开的终端。 */
    const commandEventFields =
      command !== undefined && commandTerminal !== undefined
        ? { command, launchTerminal: commandTerminal.handle }
        : {};

    const wsOp = ledger.begin('worker-start', {
      task: String(task.orca_task_id),
      worktree: `path:${prepared.hostPath}`,
      // 命令路线把派工挂到已经就绪的终端上；这时没有 agent、通道，模型和强度写在命令里。
      ...(commandTerminal !== undefined
        ? { terminal: commandTerminal.handle, command }
        : {
            agent: executorLaunch.agent,
            ...(executorLaunch.receipt !== undefined ? { channel: executorLaunch.receipt } : {}),
          }),
      retryOf,
      attempt,
    });
    let receipt: WorkerStartReceipt;
    try {
      const started = await withStepTimeout(
        commandTerminal !== undefined
          ? deps.orca.workerStart({
              task: String(task.orca_task_id),
              worktree: `path:${prepared.hostPath}`,
              // 不传 retryOf。旧派工在 gov 开的终端上，结算它时先关了终端，之后 Orca 任务的状态
              // 是 ready，带上 --retry-of 会被拒（2026-11-29 实测 task_not_startable）。重派关系
              // 记在 gov 自己的步骤账本、事件和返回值里。
              terminal: commandTerminal.handle,
            })
          : deps.orca.workerStart({
              task: String(task.orca_task_id),
              worktree: `path:${prepared.hostPath}`,
              agent: executorLaunch.agent,
              ...modelEffortFields(executorLaunch),
              ...(retryOf !== null ? { retryOf } : {}),
            }),
        // 挂派工做完得越晚，结果越可能被宿主丢掉，所以命令路线这一步不超过请求剩下的时间。
        attachStepTimeoutMs,
        'replace_worker_start',
      );
      receipt = started.raw;
    } catch (err) {
      const code = err instanceof GovError ? err.code : 'E_CLAIM_PREP_FAILED';
      const message = errorMessage(err);
      recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.workerStartAttempt, session, {
        claimId,
        attempt,
        agent: executorLaunch.agent,
        ...modelEffortFields(executorLaunch),
        ...commandEventFields,
        ...(executorLaunch.receipt !== undefined
          ? { channelId: executorLaunch.receipt.channelId, settingsPath: executorLaunch.receipt.settingsPath }
          : {}),
        dispatchId: null,
        state: 'error',
        failedStage: null,
        retryOf,
        errorCode: code,
      });
      if (isUncertainOutcome(err)) {
        ledger.uncertain(wsOp, 'worker_start', message);
        applyClaimTransition(db, claimId, 'UNCERTAIN');
        recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.uncertain, session, { claimId, stage: 'replace_worker_start' });
        throw new GovError('E_CLAIM_UNCERTAIN', `换发 worker 启动结果不确定: ${message}`);
      }
      ledger.fail(wsOp, 'worker_start', code, message);
      // 命令路线先关终端，再回滚新认领。
      const closeError = await closeCommandTerminal(commandTerminal, 'replace_worker_start_failed');
      if (commandTerminal !== undefined && closeError !== null) {
        throw terminalNotClosed(commandTerminal, closeError, `换发 worker 启动失败: ${message}`);
      }
      const rollbackErrors: string[] = [];
      await prepared.cleanup(rollbackErrors);
      recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.released, session, { claimId, stage: 'replace_worker_start', rollbackErrors });
      db.prepare('DELETE FROM claims WHERE claim_id = ?').run(claimId);
      throw new GovError('E_CLAIM_PREP_FAILED', `换发 worker 启动失败(已回滚): ${message}`);
    }
    recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.workerStartAttempt, session, {
      claimId,
      attempt,
      agent: executorLaunch.agent,
      ...modelEffortFields(executorLaunch),
      ...commandEventFields,
      ...(executorLaunch.receipt !== undefined
        ? { channelId: executorLaunch.receipt.channelId, settingsPath: executorLaunch.receipt.settingsPath }
        : {}),
      dispatchId: receipt.dispatchId,
      state: receipt.state,
      failedStage: receipt.failedStage ?? null,
      retryOf,
    });
    if (!isWorkerStartReady(receipt)) {
      const note = `state=${receipt.state}${receipt.failedStage !== undefined ? ` failedStage=${receipt.failedStage}` : ''}`;
      ledger.fail(wsOp, 'worker_start', 'E_CLAIM_PREP_FAILED', `换发 worker 启动失败(${note})`);
      // 命令路线先关终端，再回滚新认领。
      const closeError = await closeCommandTerminal(commandTerminal, 'replace_worker_not_ready');
      if (commandTerminal !== undefined && closeError !== null) {
        throw terminalNotClosed(commandTerminal, closeError, `换发 worker 启动失败: ${note}`);
      }
      const rollbackErrors: string[] = [];
      await prepared.cleanup(rollbackErrors);
      recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.released, session, { claimId, stage: 'replace_worker_start', rollbackErrors });
      db.prepare('DELETE FROM claims WHERE claim_id = ?').run(claimId);
      if (isTrustGateFailure(receipt)) {
        db.prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE task_id = ?').run(
          'trust_gate',
          new Date().toISOString(),
          taskId,
        );
      }
      throw new GovError('E_CLAIM_PREP_FAILED', `换发 worker 启动失败(${note}，已回滚，可再次替换)`);
    }
    ledger.confirm(wsOp, 'worker-start', {
      dispatchId: receipt.dispatchId,
      terminalHandle: receipt.terminalHandle ?? null,
      state: receipt.state,
    });

    const issued = withTransaction(db, (tx) => {
      applyClaimTransition(tx, claimId, 'DISPATCHED');
      const token = issueToken(tx, {
        role: 'executor',
        taskId,
        claimId,
        ttlSeconds: spec.budget.maxWallSeconds,
      });
      tx.prepare(
        'UPDATE claims SET dispatch_id = ?, terminal_handle = ?, claimer_session = ?, token_hash = ?, workspace_id = ?, updated_at = ? WHERE claim_id = ?',
      ).run(receipt.dispatchId, receipt.terminalHandle ?? null, session, sha256Hex(token.token), prepared.workspaceId, new Date().toISOString(), claimId);
      tx.prepare('UPDATE tasks SET current_claim_id = ?, updated_at = ? WHERE task_id = ?').run(claimId, new Date().toISOString(), taskId);
      return token;
    });

    // 已开工任务的换发认领直达 ACTIVE（accept 的 DECLARED 门不可用，等价补完）。
    // P2.3-I1（codex-loop iter1 兑现）：等价 accept 与正常 accept 同门——写权限
    // 切换前钉规格门（claims.ts:816 先例），豁免消费既有 operator_exemptions。
    assertSpecGateForAccept(db, taskId, deps.config);
    const stage = `accept-writable:${countAcceptWritableSteps(db, claimId) + 1}`;
    const acceptOp = ledger.begin(stage, { claimId, envInstanceId: prepared.envInstanceId, replaced: true });
    try {
      await withStepTimeout(deps.env.setWritable(prepared.envInstanceId), stepTimeoutMs, stage);
    } catch (err) {
      const message = errorMessage(err);
      if (isUncertainOutcome(err)) {
        ledger.uncertain(acceptOp, stage, message);
        applyClaimTransition(db, claimId, 'UNCERTAIN');
        recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.uncertain, session, { claimId, stage });
        throw new GovError('E_CLAIM_UNCERTAIN', `换发切可写结果不确定: ${message}`);
      }
      ledger.fail(acceptOp, stage, 'E_ENV_SWITCH_FAILED', message);
      applyClaimTransition(db, claimId, 'UNCERTAIN');
      recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.uncertain, session, { claimId, stage });
      throw new GovError('E_ENV_SWITCH_FAILED', `换发切可写失败(认领已置 UNCERTAIN 转人工): ${message}`);
    }
    ledger.confirm(acceptOp, stage, { envInstanceId: prepared.envInstanceId });
    applyClaimTransition(db, claimId, 'ACTIVE');

    return {
      claimId,
      dispatchId: receipt.dispatchId,
      terminalHandle: receipt.terminalHandle ?? null,
      executorToken: issued.token,
      executorCapabilityId: issued.capabilityId,
    };
  }

  // -------------------------------------------------------------------------
  // supersedeTask
  // -------------------------------------------------------------------------

  async function supersedeTask(input: {
    readonly taskId: string;
    readonly newSpec: unknown;
    readonly session: string;
  }): Promise<SupersedeTaskResult> {
    const task = db.prepare('SELECT status, current_claim_id FROM tasks WHERE task_id = ?').get(input.taskId);
    if (task === undefined) {
      throw new GovError('E_NOT_FOUND', `任务不存在: ${input.taskId}`);
    }
    const status = String(task.status);
    if (['COMPLETED', 'FAILED', 'CANCELLED', 'SUPERSEDED'].includes(status)) {
      throw new GovError('E_RECOVERY_STATE_INVALID', `任务已处终态 ${status}，无替代对象: ${input.taskId}`);
    }
    if (status === 'WAITING_CHILD') {
      // 状态机无 WAITING_CHILD→SUPERSEDED 出边（父子任务归 T4.2），先回 ACTIVE 再替代。
      throw new GovError(
        'E_RECOVERY_STATE_INVALID',
        `WAITING_CHILD 的替代归父子任务收口(T4.2)，当前不可直接替代: ${input.taskId}`,
      );
    }
    if (status === 'APPROVED' || status === 'MERGED') {
      throw new GovError(
        'E_RECOVERY_STATE_INVALID',
        `任务状态 ${status} 已过签核/合并面，走正常完成或 cancel，不走替代: ${input.taskId}`,
      );
    }

    // 新任务版本经 declare（全量校验 + Orca 登记）；范围变化即新版本，不原地改。
    const newSpecPeek = input.newSpec as { taskId?: unknown } | null;
    if (newSpecPeek !== null && typeof newSpecPeek === 'object' && newSpecPeek.taskId === input.taskId) {
      throw new GovError('E_REQUEST_INVALID', `新任务版本必须使用新 taskId(与旧任务同 id): ${input.taskId}`);
    }
    const { declareTask } = await import('./tasks.ts');
    const declared = await declareTask({ db, config: deps.config, orca: deps.orca }, {
      spec: input.newSpec,
      session: input.session,
    });
    if (declared.taskId === input.taskId) {
      throw new GovError('E_REQUEST_INVALID', `新任务版本必须使用新 taskId(与旧任务同 id): ${input.taskId}`);
    }

    // REVIEW_REQUESTED / IN_REVIEW：先取消并结算评审，再迁移。
    let reviewCancelled: SupersedeTaskResult['reviewCancelled'] = null;
    if (status === 'REVIEW_REQUESTED' || status === 'IN_REVIEW') {
      reviewCancelled = await cancelOpenReview(input.taskId, input.session, 'task_superseded');
    }

    // 旧 writer 结算 + 认领 FENCED + 令牌吊销（替代后不得留活写入者）。
    const claimId = task.current_claim_id === null ? null : String(task.current_claim_id);
    let claimFenced: string | null = null;
    if (claimId !== null) {
      const claim = db.prepare('SELECT status, dispatch_id FROM claims WHERE claim_id = ?').get(claimId);
      const claimStatus = claim === undefined ? null : String(claim.status);
      if (claimStatus !== null && ['DISPATCHED', 'ACTIVE', 'UNCERTAIN'].includes(claimStatus)) {
        const dispatchId = claim?.dispatch_id === null || claim?.dispatch_id === undefined ? null : String(claim.dispatch_id);
        if (dispatchId !== null) {
          await settleOldWriter(input.taskId, dispatchId, input.session);
        }
        if (claimStatus === 'PREPARING') {
          applyClaimTransition(db, claimId, 'UNCERTAIN');
        }
        applyClaimTransition(db, claimId, 'FENCED');
        db.prepare('UPDATE capabilities SET revoked_at = ? WHERE claim_id = ? AND revoked_at IS NULL').run(
          new Date().toISOString(),
          claimId,
        );
        claimFenced = claimId;
      }
    }

    applyTaskTransition(db, input.taskId, 'supersede', {
      actor: input.session,
      payload: { newTaskId: declared.taskId, reviewCancelled: reviewCancelled?.reviewId ?? null, claimFenced },
    });
    recordCleanupIntent(db, input.taskId, input.session, { reason: 'task_superseded' });
    const scheduled = scheduleCleanup(cleanupDeps(), input.taskId, { kind: 'full' }, input.session);
    return {
      oldTaskId: input.taskId,
      newTaskId: declared.taskId,
      newSpecHash: declared.specHash,
      newOrcaTaskId: declared.orcaTaskId,
      oldTaskStatus: 'SUPERSEDED',
      reviewCancelled,
      claimFenced,
      scheduledCleanupItems: scheduled.newlyRegistered.length,
    };
  }

  // -------------------------------------------------------------------------
  // recoverCoordinator
  // -------------------------------------------------------------------------

  async function recoverCoordinator(input: {
    readonly runId: string;
    readonly session: string;
  }): Promise<RecoverCoordinatorResult> {
    // 协调会话无状态：只重绑 Run 并回报事实，gov 数据一律不动（不落事件）。
    const bound = await withStepTimeout(deps.orca.runUse(input.runId), stepTimeoutMs, 'recovery_run_use');
    return {
      runId: bound.raw.run.id,
      objective: bound.raw.run.objective,
      coordinatorHandle: bound.raw.run.coordinator_handle,
      govDataUntouched: true,
    };
  }

  return { operationShow, operationResume, replaceExecutor, supersedeTask, recoverCoordinator };
}

// ---------------------------------------------------------------------------
// api.ts 接线（operation-show / operation-resume；operator 令牌动作）
// ---------------------------------------------------------------------------

const operationShowPayloadSchema = z.strictObject({
  requestId: z.string().min(1),
});

const operationResumePayloadSchema = z.strictObject({
  operationId: z.string().min(1),
  action: z.enum(['verify-external', 'confirm-done', 'mark-failed-retryable']),
  verificationRef: z.string().min(1).optional(),
});

export interface RecoveryHandlersDeps {
  readonly config: GovConfig;
  readonly orca: OrcaSettlementPort & OrcaFactsPort;
  readonly jj: JjMergePort & JjFactsPort;
  readonly env: EnvLifecyclePort;
  readonly envFacts?: EnvFactsPort | undefined;
  readonly runId?: string | undefined;
  readonly trustProvision?: TrustProvision | undefined;
  readonly stepTimeoutMs?: number | undefined;
  /** 命令路线等就绪的时限（见 RecoveryDeps.commandReadyTimeoutMs）。 */
  readonly commandReadyTimeoutMs?: number | undefined;
}

function buildService(deps: RecoveryHandlersDeps, ctx: ActionContext) {
  return createRecoveryService({
    db: ctx.db,
    config: deps.config,
    orca: deps.orca,
    jj: deps.jj,
    env: deps.env,
    ...(deps.envFacts !== undefined ? { envFacts: deps.envFacts } : {}),
    ...(deps.runId !== undefined ? { runId: deps.runId } : {}),
    ...(deps.trustProvision !== undefined ? { trustProvision: deps.trustProvision } : {}),
    ...(deps.stepTimeoutMs !== undefined ? { stepTimeoutMs: deps.stepTimeoutMs } : {}),
    ...(deps.commandReadyTimeoutMs !== undefined ? { commandReadyTimeoutMs: deps.commandReadyTimeoutMs } : {}),
  });
}

export function createOperationShowHandler(deps: RecoveryHandlersDeps): ActionHandler {
  return async (ctx: ActionContext) => {
    const parsed = operationShowPayloadSchema.safeParse(ctx.payload);
    if (!parsed.success) {
      throw new GovError('E_REQUEST_INVALID', `payload 校验失败(operation-show): ${formatZodIssues(parsed.error)}`);
    }
    return buildService(deps, ctx).operationShow({ requestId: parsed.data.requestId });
  };
}

export function createOperationResumeHandler(deps: RecoveryHandlersDeps): ActionHandler {
  return async (ctx: ActionContext) => {
    const parsed = operationResumePayloadSchema.safeParse(ctx.payload);
    if (!parsed.success) {
      throw new GovError('E_REQUEST_INVALID', `payload 校验失败(operation-resume): ${formatZodIssues(parsed.error)}`);
    }
    return buildService(deps, ctx).operationResume({
      operationId: parsed.data.operationId,
      action: parsed.data.action,
      ...(parsed.data.verificationRef !== undefined ? { verificationRef: parsed.data.verificationRef } : {}),
      session: ctx.token.capabilityId,
    });
  };
}
