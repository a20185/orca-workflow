/**
 * 认领与接受服务（T3.1 claim/accept，设计 §8.1）。
 *
 * claim 严格顺序：保留认领（claims 行 PREPARING，部分唯一索引挡并发）→ jj
 * workspace → 一次性环境 → 宿主信任预置 → worker 启动（同任务尝试上限 3）→
 * DISPATCHED + executor 令牌。每步经 StepLedger 落 operations 回执（确定性
 * 幂等键 claim:<claimId>:<stage>），外部结果不确定（超时/进程被杀）置认领
 * UNCERTAIN 并阻断第二认领，确定失败则删认领行、清理资源、可重认领。
 *
 * 适配记录（相对简报字面）：claims 表无 blocked_reason/重试计数控列（T1.2
 * 迁移已冻结、不归本任务改动）——blockedReason 落 tasks.blocked_reason，
 * worker 启动尝试计数以 events 行（claim_worker_start）为真源。
 *
 * 命令路线（执行者角色写了启动命令）：第 5 步之前先在工作区里开终端、等 agent 就绪，
 * 再把派工挂到这个终端上，见 command-launch.ts。开出来的终端句柄先记进步骤账本再往下走；
 * 挂派工之前任何一步确定失败，都先关终端再回滚认领。不写启动命令的角色不经过这条路。
 *
 * 本模块与 services/ 全目录禁止 import node:child_process：一切外部动作经
 * 注入端口（ports.ts），单测以假适配器逐段中断。
 */
import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { GovConfig } from '../config.ts';
import { formatZodIssues, GovError } from '../domain/errors.ts';
import type { TaskSpec } from '../domain/task-spec.ts';
import {
  asEngineeringSpec,
  asRunOrientedSpec,
  type RunOrientedSpec,
  type TaskSpecAny,
  type WorkType,
  workTypeOf,
} from '../domain/workflow-spec.ts';
import { applyClaimTransition, type ClaimStatus } from '../state/claim-machine.ts';
import { applyTaskTransition } from '../state/task-machine.ts';
import { withTransaction } from '../db/database.ts';
import { beginOperation, canonicalRequestHash, finalizeOperation } from '../operations.ts';
import { issueToken } from '../auth.ts';
import {
  PROMPT_SET_HASH_EVENT_TYPE,
  PROMPT_SET_VERSION,
  PROMPT_SET_V2_VERSION,
  promptSetHash,
  promptSetV2Hash,
} from '../prompts/prompt-set.ts';
import {
  modelEffortFields,
  resolveRoleLaunch,
  type ChannelReceipt,
  type RoleLaunch,
} from './model-channels.ts';
import type { WorkerStartReceipt } from '../adapters/orca.ts';
import {
  isTrustGateFailure,
  isUncertainOutcome,
  isWorkerStartReady,
  type EnvPort,
  type JjPort,
  type OrcaPort,
  type OrcaTerminalPort,
  type TrustProvision,
} from './ports.ts';
import {
  attachBudget,
  commandReadyDeadlineMs,
  commandTerminalTitle,
  describeTruncatedReadyWaits,
  openCommandTerminal,
  requireTerminalPort,
  resolveReadyTimeoutMs,
  resolveRequestBudgetMs,
  trustProvisionNote,
  truncatedReadyWaits,
  truncatedWaitEventFields,
  type CommandLaunchStage,
  type CommandTerminal,
  type OpenCommandTerminalFailure,
  type TruncatedWaitEventFields,
} from './command-launch.ts';
import {
  createDefaultTrustProvision,
  prepareRunRoot,
  prepareWorkspace,
  type StepLedger,
} from './workspaces.ts';
import { loadDeclaredSpec, loadDeclaredSpecAny, readTaskWorkType } from './tasks.ts';
import { assertTaskClaimAdmission, type ConcurrencyLimits } from './budgets.ts';
import { recordExceptionNotification } from './status.ts';
import { assertSpecGateForAccept } from './review-gates.ts';
import type { ActionContext, ActionHandler } from '../api.ts';

/** 同任务 worker 启动尝试上限（T2.1 实测口径）。 */
export const WORKER_START_RETRY_LIMIT = 3;

export const TRUST_GATE_BLOCKED_REASON = 'trust_gate';
export const RETRY_EXHAUSTED_BLOCKED_REASON = 'retry_exhausted';
export const WRITABLE_SWITCH_BLOCKED_REASON = 'writable_switch_failed';

/** 认领生命周期审计事件（事件表无外键约束的自由 type；也是尝试计数的真源）。 */
export const CLAIM_EVENT_TYPES = {
  workerStartAttempt: 'claim_worker_start',
  released: 'claim_released',
  uncertain: 'claim_uncertain',
} as const;

const CLAIM_ID_PREFIX = 'gcl_';

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// 步骤回执账本
// ---------------------------------------------------------------------------

/**
 * 把认领的每个外部步骤写进 operations 表：requestId = claim:<claimId>:<stage>
 * （accept 阶段带尝试序号），requestHash 由步骤引用计算——确定性幂等键使
 * 人工经 operation-resume 处置时有逐段可查的回执。
 */
export function createStepLedger(db: DatabaseSync, claimId: string): StepLedger {
  const begin = (stage: string, refs: Record<string, unknown>): string => {
    const requestId = `claim:${claimId}:${stage}`;
    const requestHash = canonicalRequestHash(requestId, 'claim', refs);
    const result = beginOperation(db, { requestId, requestHash, kind: 'claim' });
    if (result.type !== 'start') {
      throw new GovError('E_REQUEST_INVALID', `步骤账本 ${requestId} 非新开(${result.type})`);
    }
    db.prepare('UPDATE operations SET current_step = ? WHERE operation_id = ?').run(stage, result.operationId);
    return result.operationId;
  };
  const confirm = (operationId: string, stage: string, refs: Record<string, unknown>): void => {
    finalizeOperation(db, operationId, 'CONFIRMED', {
      httpStatus: 200,
      body: { ok: true, stage, refs },
    });
  };
  const fail = (operationId: string, stage: string, code: string, message: string): void => {
    finalizeOperation(
      db,
      operationId,
      'FAILED',
      { httpStatus: 400, body: { ok: false, error: { code, message } } },
      code,
    );
  };
  const uncertain = (operationId: string, stage: string, message: string): void => {
    finalizeOperation(
      db,
      operationId,
      'UNCERTAIN',
      { httpStatus: 504, body: { ok: false, error: { code: 'E_CLAIM_UNCERTAIN', message } } },
      'E_CLAIM_UNCERTAIN',
    );
  };
  return { begin, confirm, fail, uncertain };
}

function recordTaskEvent(
  db: DatabaseSync,
  taskId: string,
  type: string,
  actor: string,
  payload: unknown,
): void {
  const json = JSON.stringify(payload);
  db.prepare(
    'INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(taskId, type, actor, json, sha256Hex(json), new Date().toISOString());
}

/** 同任务 worker 启动尝试数（含确定失败、信任门与不确定结局——每次调用都是一次尝试）。 */
function countWorkerStartAttempts(db: DatabaseSync, taskId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = ?')
    .get(taskId, CLAIM_EVENT_TYPES.workerStartAttempt);
  return Number(row?.c ?? 0);
}

/** 通道回执的审计载荷字段（无通道时为空对象，attempt 事件 payload 保持 v1 兼容形状）。 */
function channelReceiptPayload(
  receipt: ChannelReceipt | undefined,
): { readonly channelId?: string; readonly settingsPath?: string } {
  if (receipt === undefined) {
    return {};
  }
  return { channelId: receipt.channelId, settingsPath: receipt.settingsPath };
}

/**
 * 任务级墙钟预算门（P1.1 research/experiment）：锚点 = 最早的 worker 启动尝试
 * 事件（首次认领时无事件即 now），maxWallSeconds 是任务级总预算（区别于单次
 * 运行的 maxRunSeconds）。超限在创建任何认领资源之前拒绝——E_BUDGET_EXCEEDED
 * 是等待/停止信号，不改治理状态、不自动重试。返回锚定截止时刻供令牌签发。
 */
function runWallDeadlineMs(db: DatabaseSync, taskId: string, maxWallSeconds: number): number {
  const row = db
    .prepare('SELECT created_at FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC LIMIT 1')
    .get(taskId, CLAIM_EVENT_TYPES.workerStartAttempt);
  const anchorMs = row === undefined ? Date.now() : Date.parse(String(row.created_at));
  const deadlineMs = anchorMs + maxWallSeconds * 1000;
  if (Date.now() >= deadlineMs) {
    throw new GovError(
      'E_BUDGET_EXCEEDED',
      `任务级墙钟预算已耗尽(maxWallSeconds=${maxWallSeconds})，停止派发且不自动重试: ${taskId}`,
    );
  }
  return deadlineMs;
}

/**
 * worker 令牌期限（P1.1 research/experiment）：剩余墙钟与配置上限取小。重派/
 * 恢复沿用同一锚定截止（锚点 + maxWallSeconds 即首次签发的到期时刻），缺失
 * 期限不可能到达本函数——maxWallSeconds 是 v2 schema 必填字段。
 */
function runTokenTtlSeconds(deadlineMs: number, capSeconds: number | undefined): number {
  const remainingSeconds = Math.max(1, Math.ceil((deadlineMs - Date.now()) / 1000));
  return capSeconds === undefined ? remainingSeconds : Math.min(remainingSeconds, capSeconds);
}

// ---------------------------------------------------------------------------
// 服务
// ---------------------------------------------------------------------------

export interface ClaimInput {
  readonly taskId: string;
  /** 信任门恢复后的重派：上一失败的 Orca dispatchId。 */
  readonly retryOf?: string | undefined;
}

/** 认领准备资源的统一回滚面（工程 workspace 与 research/experiment runRoot 同构）。 */
interface CleanupCapable {
  cleanup(errors: string[]): Promise<void>;
}

export interface ClaimResultBase {
  readonly claimId: string;
  readonly taskId: string;
  readonly status: 'DISPATCHED';
  readonly dispatchId: string;
  readonly terminalHandle: string | null;
  /** executor 明文令牌，仅此一次返回（库中只落 sha256；回执经 deepMaskGovTokens 遮蔽）。 */
  readonly executorToken: string;
  readonly executorCapabilityId: string;
  readonly executorTokenExpiresAt: string | null;
}

export type ClaimResult = ClaimResultBase &
  (
    | {
        /** engineering：jj workspace + 一次性执行环境（现状路径）。 */
        readonly workType: 'engineering';
        readonly workspace: {
          readonly workspaceId: string;
          readonly hostPath: string;
          readonly taskDirRel: string;
        };
      }
    | {
        /** research/experiment：runRoot 启动（无代码工作区/容器）。 */
        readonly workType: 'research' | 'experiment';
        readonly runRoot: string;
        readonly artifactRoot: string;
      }
  );

export interface AcceptInput {
  readonly taskId: string;
  readonly claimId: string;
  /** 令牌绑定的认领（executor 令牌签发时绑定 claimId）；必须与 claimId 一致。 */
  readonly tokenClaimId: string | null;
  readonly session: string;
}

export type AcceptResult = {
  readonly taskId: string;
  readonly claimId: string;
  readonly status: 'ACTIVE';
  readonly taskStatus: string;
} & (
  | {
      readonly workType: 'engineering';
      readonly workspace: {
        readonly hostPath: string;
        readonly taskDirRel: string;
        /** 只写 ownedPaths 的提示（声明任务书的持久真源）。 */
        readonly ownedPaths: readonly string[];
      };
    }
  | {
      /** research/experiment：accept 即翻状态（无容器写权限切换步骤）。 */
      readonly workType: 'research' | 'experiment';
      readonly runRoot: string;
      readonly artifactRoot: string;
    }
);

export interface ClaimView {
  readonly claimId: string;
  readonly taskId: string;
  readonly status: ClaimStatus;
  readonly dispatchId: string | null;
  readonly claimerSession: string | null;
  readonly terminalHandle: string | null;
  readonly workspaceId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ClaimServiceDeps {
  readonly db: DatabaseSync;
  readonly config: GovConfig;
  readonly orca: OrcaPort;
  readonly jj: JjPort;
  readonly env: EnvPort;
  readonly trustProvision?: TrustProvision | undefined;
  /**
   * 单个外部步骤的 in-process 超时上限。默认 25s，必须小于宿主 30s 处理上限：
   * 保证「判超时 → 置认领/账本 UNCERTAIN」发生在进程内，而不是被宿主信封
   * 超时抢先杀死后只留下 PREPARING 认领行。
   */
  readonly stepTimeoutMs?: number | undefined;
  /**
   * T6.2 任务并发准入（§11.2 两活动任务）：生产装配注入后，claim 在派发前
   * 检查活动任务数，达到上限抛 E_BUDGET_EXCEEDED（等待信号，不改状态）。
   * 服务直连（测试子流程 / 编排内部复用）缺省不设门；编排层新增派发路径时
   * 必须经携带本项的生产 deps 构造服务。
   */
  readonly concurrency?: ConcurrencyLimits | undefined;
  /**
   * P1.1 worker 令牌期限配置上限：research/experiment 的令牌有效期取
   * min(剩余任务墙钟, 本上限)；缺省不另设限（仍恒为有限值——maxWallSeconds
   * 是 v2 schema 必填字段，缺失期限在 schema 层即被拒，不存在永不过期路径）。
   */
  readonly workerTokenTtlCapSeconds?: number | undefined;
  /**
   * 命令路线等 agent 就绪的时限，默认 60 秒（command-launch.ts 的 COMMAND_READY_TIMEOUT_MS）。
   * 实际等多久还受本次请求剩余时间限制，见那里的 openCommandTerminal。
   */
  readonly commandReadyTimeoutMs?: number | undefined;
  /**
   * 命令路线按请求剩余时间限制等就绪和挂派工的时长时，用的请求处理时间上限。默认是宿主的
   * 30 秒（command-launch.ts 的 REQUEST_BUDGET_MS）。不经宿主直接调用服务的调用方可以放宽。
   */
  readonly commandRequestBudgetMs?: number | undefined;
}

export interface ClaimService {
  claim(
    coordinatorSession: string,
    input: ClaimInput,
    /** 嵌套在别的请求里调用时（换发的 DECLARED 分支）传入外层请求开始的时刻，见实现处的说明。 */
    timing?: { readonly requestStartedAt: number },
  ): Promise<ClaimResult>;
  accept(input: AcceptInput): Promise<AcceptResult>;
  /** 历史认领查询（含 RELEASED/UNCERTAIN 终态与活动态）；纯库读，同步返回。 */
  listClaims(taskId: string): ClaimView[];
}

function withStepTimeout<T>(promise: Promise<T>, ms: number, stage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new GovError('E_TIMEOUT', `外部步骤超时(${stage}, ${ms}ms)`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function createClaimService(deps: ClaimServiceDeps): ClaimService {
  const db = deps.db;
  const stepTimeoutMs = deps.stepTimeoutMs ?? 25_000;
  const trustProvision = deps.trustProvision ?? createDefaultTrustProvision();
  const commandRequestBudgetMs = resolveRequestBudgetMs(deps.commandRequestBudgetMs);

  /** 确定失败的认领收尾：清理已建资源 → 记 claim_released 事件 → 删认领行。 */
  async function releaseClaim(
    claimId: string,
    taskId: string,
    session: string,
    stage: string,
    prepared: CleanupCapable | undefined,
  ): Promise<void> {
    const rollbackErrors: string[] = [];
    if (prepared !== undefined) {
      await prepared.cleanup(rollbackErrors);
    }
    recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.released, session, { claimId, stage, rollbackErrors });
    // 认领从未 DISPATCHED，current_claim_id 不应指向它；防御性清一次再删行。
    db.prepare('UPDATE tasks SET current_claim_id = NULL WHERE current_claim_id = ?').run(claimId);
    db.prepare('DELETE FROM claims WHERE claim_id = ?').run(claimId);
  }

  /** 外部结果不确定：认领置 UNCERTAIN（DISPATCHED/PREPARING 均有合法出边），可带 blockedReason。 */
  function markClaimUncertain(
    claimId: string,
    taskId: string,
    session: string,
    stage: string,
    blockedReason?: string,
  ): void {
    const now = new Date().toISOString();
    withTransaction(db, (tx) => {
      applyClaimTransition(tx, claimId, 'UNCERTAIN');
      tx.prepare('UPDATE claims SET updated_at = ? WHERE claim_id = ?').run(now, claimId);
      if (blockedReason !== undefined) {
        tx.prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE task_id = ?').run(
          blockedReason,
          now,
          taskId,
        );
      }
    });
    recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.uncertain, session, { claimId, stage, blockedReason: blockedReason ?? null });
    if (blockedReason !== undefined) {
      // 异常通知（§11.2）：带可执行下一步；按 (原因, 认领) 幂等去重。
      recordExceptionNotification(db, {
        taskId,
        session,
        dedupeKey: `${blockedReason}:${claimId}`,
        subject: `认领转人工(${blockedReason})`,
        detail: `阶段 ${stage} 结果不确定，认领 ${claimId} 已置 UNCERTAIN`,
      });
    }
  }

  function recordWorkerStartAttempt(
    taskId: string,
    session: string,
    payload: {
      readonly claimId: string;
      readonly attempt: number;
      /** 审计：本次派发实际使用的 agent 值（agent 名或 agent Command）。 */
      readonly agent: string;
      /** 角色写了模型与推理强度时才带这两个键。 */
      readonly model?: string;
      readonly effort?: string;
      /**
       * 命令路线才有：任务书写的启动命令原样记下；launchTerminal 是 gov 为这次启动开的
       * 终端，派工挂不上时还没有。
       */
      readonly command?: string;
      readonly launchTerminal?: string;
      readonly dispatchId: string | null;
      readonly state: string;
      readonly failedStage: string | null;
      readonly retryOf: string | null;
      readonly errorCode?: string;
      readonly channelId?: string;
      readonly settingsPath?: string;
    } & Partial<TruncatedWaitEventFields>,
  ): void {
    // 后半段是开了终端、等到最后没有就绪而等待时间比配置的时限短的那次尝试才带的四个键，见
    // command-launch.ts 的 truncatedWaitEventFields。重试耗尽的通知靠它列出那几次各等了多久。
    recordTaskEvent(db, taskId, CLAIM_EVENT_TYPES.workerStartAttempt, session, payload);
  }

  /**
   * 认领的同步前置检查，返回 Orca 任务号和已有的启动尝试数。写认领行之前必须紧挨
   * 着调用一次：检查和写入之间只要出现一次等待（例如等 Orca），等待期间任务被
   * 取消、被别的认领占先、或者转人工的阻塞原因生效，检查结果就作废了，而随后
   * 建起的工作区和 worker 没有任何登记能收住。认领开头先调用一次，是为了让明显
   * 不可认领的任务不必等 Orca。
   *
   * ownClaimId 用在认领行已经写入之后的复查（命令路线等终端里的 agent 就绪之后）：
   * 这一个认领自己就是活着的，算别的认领占先时要把它排除。
   */
  function requireClaimable(
    input: ClaimInput,
    ownClaimId?: string,
  ): { readonly orcaTaskId: string; readonly attemptsBefore: number } {
    const task = db
      .prepare('SELECT task_id, status, orca_task_id, blocked_reason FROM tasks WHERE task_id = ?')
      .get(input.taskId);
    if (task === undefined) {
      throw new GovError('E_NOT_FOUND', `任务不存在: ${input.taskId}`);
    }
    if (String(task.status) !== 'DECLARED') {
      throw new GovError('E_CLAIM_STATE_INVALID', `任务状态 ${String(task.status)} 不可认领(须 DECLARED): ${input.taskId}`);
    }
    if (task.orca_task_id === null) {
      throw new GovError('E_CLAIM_STATE_INVALID', `任务尚未完成 Orca 登记(先重试 declare): ${input.taskId}`);
    }
    const attemptsBefore = countWorkerStartAttempts(db, input.taskId);
    if (attemptsBefore >= WORKER_START_RETRY_LIMIT) {
      throw new GovError(
        'E_CLAIM_RETRY_EXHAUSTED',
        `同任务 worker 启动尝试已达上限 ${WORKER_START_RETRY_LIMIT}，转人工: ${input.taskId}`,
      );
    }
    if (String(task.blocked_reason ?? '') === TRUST_GATE_BLOCKED_REASON && input.retryOf === undefined) {
      throw new GovError(
        'E_CLAIM_STATE_INVALID',
        `信任门首死待人工处置: ${input.taskId} 需在 UI 信任工作区后携带 retryOf 重派`,
      );
    }
    const live =
      ownClaimId === undefined
        ? db.prepare("SELECT claim_id, status FROM claims WHERE task_id = ? AND status NOT IN ('RELEASED','FENCED')").get(input.taskId)
        : db
            .prepare(
              "SELECT claim_id, status FROM claims WHERE task_id = ? AND claim_id <> ? AND status NOT IN ('RELEASED','FENCED')",
            )
            .get(input.taskId, ownClaimId);
    if (live !== undefined) {
      throw new GovError(
        'E_CLAIM_EXISTS',
        `任务已有未终结认领: ${String(live.claim_id)}(${String(live.status)})`,
      );
    }
    return { orcaTaskId: String(task.orca_task_id), attemptsBefore };
  }

  async function claim(
    coordinatorSession: string,
    input: ClaimInput,
    timing?: { readonly requestStartedAt: number },
  ): Promise<ClaimResult> {
    // 命令路线要按请求剩余时间限制等就绪和挂派工的时长，从请求进入这里起算。换发的 DECLARED
    // 分支嵌套调用这里时传外层的时刻：前面结算旧派工用掉的时间也是这次请求的。
    const requestStartedAt = timing?.requestStartedAt ?? Date.now();
    requireClaimable(input);

    // T6.2 并发准入的提前检查：达到上限即等待（E_BUDGET_EXCEEDED），不自动换模型，
    // 不改状态。放在读任务书和查询 Orca 之前，等待中的协调会话每次轮询都不会打到
    // 适配器。它只是提前拒绝，不能代替下面写入认领行之前的那一次检查。
    if (deps.concurrency !== undefined) {
      assertTaskClaimAdmission(db, input.taskId, deps.concurrency);
    }

    // 任务书从声明事件恢复（tasks 表无 spec 载荷列，见文件头适配记录）。
    // P1.1 起按 workType 分支：engineering（v1 与 v2 同一管线）走原 workspace
    // 路径；research/experiment 走 runRoot 路径（无代码工作区/容器/信任预置）。
    // P1.3 起联合读取一次：v2 专属字段（stageChannels/complexity）供阶段通道
    // 解析与 v2 材料指纹使用；工程视图投影照旧供 workspace 管线。
    const specAny: TaskSpecAny = loadDeclaredSpecAny(db, input.taskId, deps.config);
    const workType: WorkType = workTypeOf(specAny);

    // 执行者角色解析（复查结构性规则、阶段通道、核对 agent 已安装）在创建认领行与
    // 任何资源之前：任一项不满足都是确定失败，拒绝派发（不消耗 worker 启动尝试
    // 次数）。
    const executorLaunch: RoleLaunch = await resolveRoleLaunch(
      deps.config,
      deps.orca,
      specAny,
      'executor',
      stepTimeoutMs,
    );

    // 命令路线要用的终端端口：装配进来的端口没有终端那几个方法时，在建认领行和任何资源
    // 之前就拒绝。不写启动命令的角色用不到它。
    const command = executorLaunch.command;
    const terminalPort: OrcaTerminalPort | null = command !== undefined ? requireTerminalPort(deps.orca, 'executor') : null;

    // 等 Orca 期间状态可能变了，以这里的最新状态为准。
    const ready = requireClaimable(input);

    // T6.2 并发准入的权威检查：在创建任何资源（认领行/workspace/env/派工）之前检查
    // 活动任务数。活动任务数按认领行统计，PREPARING 也算；从这里到写入认领行之间
    // 不得出现任何 await，否则两个同时到达的认领会各自通过检查、再各自写入，上限
    // 失效。所以安装名单查询排在它之前。
    if (deps.concurrency !== undefined) {
      assertTaskClaimAdmission(db, input.taskId, deps.concurrency);
    }
    type ClaimPlan =
      | { readonly kind: 'engineering'; readonly spec: TaskSpec; readonly repoHostPath: string }
      | { readonly kind: 'run'; readonly spec: RunOrientedSpec; readonly wallDeadlineMs: number };
    let plan: ClaimPlan;
    if (workType === 'engineering') {
      const spec = asEngineeringSpec(specAny);
      const repo = deps.config.repos.find((r) => r.repoId === spec.repoId);
      if (repo === undefined) {
        throw new GovError('E_REPO_NOT_CONFIGURED', `repoId 未在配置中: ${spec.repoId}`);
      }
      plan = { kind: 'engineering', spec, repoHostPath: repo.hostPath };
    } else {
      const spec = asRunOrientedSpec(specAny);
      // 墙钟预算门在创建认领行与任何目录之前：超限 = 等待信号（不改状态、不重试）。
      plan = {
        kind: 'run',
        spec,
        wallDeadlineMs: runWallDeadlineMs(db, input.taskId, spec.budget.maxWallSeconds),
      };
    }

    const claimId = CLAIM_ID_PREFIX + randomBytes(12).toString('base64url');
    const now = new Date().toISOString();
    try {
      withTransaction(db, (tx) => {
        tx.prepare(
          'INSERT INTO claims (claim_id, task_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        ).run(claimId, input.taskId, 'PREPARING', now, now);
      });
    } catch (err) {
      // 并发第二认领：T1.2 部分唯一索引是最终裁决（先查后插只是友好路径）。
      if (errorMessage(err).includes('UNIQUE')) {
        throw new GovError('E_CLAIM_EXISTS', `并发认领被唯一约束拒绝: ${input.taskId}`);
      }
      throw err;
    }

    const ledger = createStepLedger(db, claimId);

    // —— 第 2–4 步：engineering 为 workspace → env → trust（确定失败在内部回滚并
    // 抛阶段错误）；research/experiment 为 runRoot/artifactRoot 创建与清理登记 ——
    let prepared: CleanupCapable | undefined;
    let worktreeSelector: string | undefined;
    let executorAgent: string | undefined;
    let preparedWorkspaceView:
      | { readonly workspaceId: string; readonly hostPath: string; readonly taskDirRel: string }
      | undefined;
    try {
      if (plan.kind === 'engineering') {
        const ws = await prepareWorkspace(
          { db, jj: deps.jj, env: deps.env, config: deps.config, trustProvision, ledger },
          { claimId, spec: plan.spec, repoHostPath: plan.repoHostPath },
        );
        prepared = ws;
        worktreeSelector = `path:${ws.hostPath}`;
        executorAgent = executorLaunch.agent;
        preparedWorkspaceView = { workspaceId: ws.workspaceId, hostPath: ws.hostPath, taskDirRel: ws.taskDirRel };
      } else {
        const rr = await prepareRunRoot(
          { db, ledger },
          {
            taskId: input.taskId,
            runRoot: plan.spec.runRoot,
            artifactRoot: plan.spec.artifactRoot,
            actor: coordinatorSession,
          },
        );
        prepared = rr;
        // worker 以 runRoot 启动（工作目录与证据根目录）；claims 不再只接受 hostPath。
        worktreeSelector = `path:${rr.runRoot}`;
        executorAgent = executorLaunch.agent;
      }
    } catch (err) {
      if (err instanceof GovError && err.code === 'E_CLAIM_UNCERTAIN') {
        // 准备资源不清理（外部可能仍在建），认领 UNCERTAIN 阻断第二认领。
        markClaimUncertain(claimId, input.taskId, coordinatorSession, 'prepare');
        throw err;
      }
      await releaseClaim(claimId, input.taskId, coordinatorSession, 'prepare', undefined);
      throw err;
    }
    if (worktreeSelector === undefined || executorAgent === undefined) {
      throw new GovError('E_CLAIM_PREP_FAILED', '认领准备回执缺失（内部不变量破坏）');
    }
    const attempt = ready.attemptsBefore + 1;

    /**
     * 命令路线在认领成功之前要回收终端时调用。关不掉就不能回滚：工作区还在被那个终端
     * 使用。这时认领置 UNCERTAIN，终端句柄在步骤账本里，等人关掉它再处置。
     *
     * 关终端这一步自己抛了错（多半是步骤账本开单写库出错）也算没关掉：这时终端有没有关
     * 不确定，同样置 UNCERTAIN。抛出来的错误码和认领的状态始终对得上：E_CLAIM_UNCERTAIN
     * 只在认领已经是 UNCERTAIN 时抛。
     */
    async function closeCommandTerminal(terminal: CommandTerminal, reason: string): Promise<void> {
      let failure: string;
      try {
        const closed = await terminal.close(reason);
        if (closed.ok) {
          return;
        }
        failure = closed.message;
      } catch (err) {
        failure = errorMessage(err);
      }
      markClaimUncertain(claimId, input.taskId, coordinatorSession, 'terminal_close');
      throw new GovError('E_CLAIM_UNCERTAIN', `关终端 ${terminal.handle} 失败，它可能还开着，认领的资源保留: ${failure}`);
    }

    /**
     * 开终端、等就绪这两步没有走通。结果不确定（包括终端没能关掉）：认领置 UNCERTAIN，
     * 已建的资源和终端都不动。因为请求时间不够而没有开终端、没有等就绪：终端已经不在了，
     * 回滚认领，不记启动尝试，这不算命令的失败。别的确定失败：终端已经不在了，这一次记作
     * 一次 worker 启动尝试，回滚认领；尝试次数用尽时转人工，和 worker 启动失败是同一条规矩。
     *
     * 开了终端、等到最后没有就绪而等待时间比配置的时限短的，属于后面这一种：照记一次尝试，
     * 否则会无限重试。信息只报数（这次等了多久、配置的时限、请求上限、开终端之前用掉了多少），
     * 事件记下等待的时间和开终端之前用掉的时间，重试耗尽的通知和错误信息里只列出那几次各等了
     * 多久。都不说原因：生产里每一次等就绪超时都是这一种，其中也有命令真的起不来的那一种。
     */
    async function failCommandLaunch(stage: CommandLaunchStage, failure: OpenCommandTerminalFailure): Promise<never> {
      if (failure.uncertain) {
        markClaimUncertain(claimId, input.taskId, coordinatorSession, stage);
        throw new GovError('E_CLAIM_UNCERTAIN', `命令路线启动结果不确定(阶段 ${stage}): ${failure.message}`);
      }
      if (failure.budget) {
        await releaseClaim(claimId, input.taskId, coordinatorSession, stage, prepared);
        throw new GovError('E_CLAIM_PREP_FAILED', `命令路线没有启动(阶段 ${stage}，已回滚，可重认领): ${failure.message}`);
      }
      recordWorkerStartAttempt(input.taskId, coordinatorSession, {
        claimId,
        attempt,
        agent: executorLaunch.agent,
        ...(command !== undefined ? { command } : {}),
        dispatchId: null,
        state: 'error',
        failedStage: stage,
        retryOf: input.retryOf ?? null,
        errorCode: failure.code,
        ...truncatedWaitEventFields(failure),
      });
      const attemptsAfter = countWorkerStartAttempts(db, input.taskId);
      if (attemptsAfter >= WORKER_START_RETRY_LIMIT) {
        const truncatedNote = describeTruncatedReadyWaits(truncatedReadyWaits(db, input.taskId));
        const explanation = truncatedNote === null ? '' : `。${truncatedNote}`;
        db.prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE task_id = ?').run(
          RETRY_EXHAUSTED_BLOCKED_REASON,
          new Date().toISOString(),
          input.taskId,
        );
        recordExceptionNotification(db, {
          taskId: input.taskId,
          session: coordinatorSession,
          dedupeKey: `${RETRY_EXHAUSTED_BLOCKED_REASON}:${input.taskId}`,
          subject: '命令路线启动重试耗尽',
          detail: `${attemptsAfter} 次尝试均失败(上限 ${WORKER_START_RETRY_LIMIT})${explanation}`,
        });
        await releaseClaim(claimId, input.taskId, coordinatorSession, 'retry_exhausted', prepared);
        throw new GovError(
          'E_CLAIM_RETRY_EXHAUSTED',
          `命令路线启动 ${attemptsAfter} 次均失败(上限 ${WORKER_START_RETRY_LIMIT})，转人工: ${input.taskId}${explanation}`,
        );
      }
      await releaseClaim(claimId, input.taskId, coordinatorSession, stage, prepared);
      throw new GovError('E_CLAIM_PREP_FAILED', `命令路线启动失败(阶段 ${stage}, 已回滚，可重认领): ${failure.message}`);
    }

    // —— 命令路线（执行者角色写了启动命令）：在工作区里开终端，等 agent 就绪。信任预置
    // 是上面准备资源的最后一步，已经排在开终端之前。——
    // 等就绪最迟的时刻和挂派工的时限都从请求进入这里起算，建工作区、容器用掉的时间算在里面。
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
          worktree: worktreeSelector,
          command,
          title: commandTerminalTitle('executor', input.taskId),
          trustNote: trustProvisionNote(trustProvision),
          refs: { taskId: input.taskId, attempt, retryOf: input.retryOf ?? null },
        },
      );
      if (!opened.ok) {
        return failCommandLaunch(opened.stage, opened);
      }
      const readyTerminal = opened.terminal;
      commandTerminal = readyTerminal;
      // 等就绪期间状态可能变了：任务被取消、被别的认领占先，或者转人工的阻塞原因生效。
      // 和等 Orca 名单之后的规矩一样，把入口条件同步地再判一遍；变了就关终端、回滚认领。
      // 并发准入不再判：活动名额在写入认领行之前已经查过，这一个认领自己就占着一个。
      try {
        requireClaimable(input, claimId);
      } catch (err) {
        await closeCommandTerminal(readyTerminal, 'state_changed');
        await releaseClaim(claimId, input.taskId, coordinatorSession, 'agent_ready', prepared);
        throw err;
      }
      // 挂派工之前看请求剩余时间，不够就不挂：这时去挂，做完多半在宿主回超时之后，执行者
      // 起来了而令牌没人拿得到。不挂就不算启动尝试。
      const budget = attachBudget(readyDeadlineMs, stepTimeoutMs);
      if (!budget.ok) {
        try {
          await closeCommandTerminal(readyTerminal, 'request_budget');
        } catch (err) {
          // 关不掉终端：closeCommandTerminal 已经把认领置 UNCERTAIN，这里只把原因并进信息。
          throw new GovError('E_CLAIM_UNCERTAIN', `${budget.message}。${errorMessage(err)}`);
        }
        await releaseClaim(claimId, input.taskId, coordinatorSession, 'request_budget', prepared);
        throw new GovError('E_CLAIM_PREP_FAILED', `${budget.message}，认领已回滚，可重认领`);
      }
      attachStepTimeoutMs = budget.stepTimeoutMs;
    }

    // —— 第 5 步：worker 启动（同任务尝试计数；信任门首死不盲重试）——
    const wsOp = ledger.begin('worker-start', {
      task: ready.orcaTaskId,
      worktree: worktreeSelector,
      // 命令路线把派工挂到已经就绪的终端上；这时没有 agent、通道，模型和强度写在命令里。
      ...(commandTerminal !== undefined
        ? { terminal: commandTerminal.handle, command }
        : {
            agent: executorAgent,
            ...(executorLaunch.receipt !== undefined ? { channel: executorLaunch.receipt } : {}),
          }),
      retryOf: input.retryOf ?? null,
      attempt,
    });
    /** claim_worker_start 事件里命令路线才有的两个键：命令原样，和 gov 为这次启动开的终端。 */
    const commandEventFields =
      command !== undefined && commandTerminal !== undefined
        ? { command, launchTerminal: commandTerminal.handle }
        : {};
    let receipt: WorkerStartReceipt;
    try {
      const started = await withStepTimeout(
        commandTerminal !== undefined
          ? deps.orca.workerStart({
              task: ready.orcaTaskId,
              worktree: worktreeSelector,
              // 不传 retryOf。重派时旧派工在 gov 开的终端上，结算它先关了终端，之后 Orca 任务的
              // 状态是 ready，带上 --retry-of 会被拒（2026-11-29 实测 task_not_startable）。重派
              // 关系记在 gov 自己的步骤账本、事件和返回值里。
              terminal: commandTerminal.handle,
              // Run 钉扎（P1.1 串扰防护）：配置声明了 orcaRunId 即显式携带。
              ...(deps.config.orcaRunId !== undefined ? { run: deps.config.orcaRunId } : {}),
            })
          : deps.orca.workerStart({
              task: ready.orcaTaskId,
              worktree: worktreeSelector,
              agent: executorAgent,
              ...modelEffortFields(executorLaunch),
              ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
              // Run 钉扎（P1.1 串扰防护）：配置声明了 orcaRunId 即显式携带。
              ...(deps.config.orcaRunId !== undefined ? { run: deps.config.orcaRunId } : {}),
            }),
        // 挂派工做完得越晚，结果越可能被宿主丢掉，所以命令路线这一步不超过请求剩下的时间。
        attachStepTimeoutMs,
        'worker_start',
      );
      receipt = started.raw;
    } catch (err) {
      const code = err instanceof GovError ? err.code : 'E_CLAIM_PREP_FAILED';
      const message = errorMessage(err);
      recordWorkerStartAttempt(input.taskId, coordinatorSession, {
        claimId,
        attempt,
        agent: executorAgent,
        ...modelEffortFields(executorLaunch),
        ...commandEventFields,
        dispatchId: null,
        state: 'error',
        failedStage: null,
        retryOf: input.retryOf ?? null,
        errorCode: code,
        ...(channelReceiptPayload(executorLaunch.receipt)),
      });
      if (isUncertainOutcome(err)) {
        // 命令路线这时不关终端：派工可能已经挂上去并在运行，终端句柄在步骤账本里，等人查明后处置。
        ledger.uncertain(wsOp, 'worker_start', message);
        markClaimUncertain(claimId, input.taskId, coordinatorSession, 'worker_start');
        throw new GovError('E_CLAIM_UNCERTAIN', `worker 启动结果不确定: ${message}`);
      }
      ledger.fail(wsOp, 'worker_start', code, message);
      // 命令路线先关终端，再回滚认领。
      if (commandTerminal !== undefined) {
        await closeCommandTerminal(commandTerminal, 'worker_start_failed');
      }
      await releaseClaim(claimId, input.taskId, coordinatorSession, 'worker_start', prepared);
      throw new GovError('E_CLAIM_PREP_FAILED', `worker 启动失败(阶段 worker_start, 已回滚): ${message}`);
    }
    recordWorkerStartAttempt(input.taskId, coordinatorSession, {
      claimId,
      attempt,
      agent: executorAgent,
      ...modelEffortFields(executorLaunch),
      ...commandEventFields,
      dispatchId: receipt.dispatchId,
      state: receipt.state,
      failedStage: receipt.failedStage ?? null,
      retryOf: input.retryOf ?? null,
      ...(channelReceiptPayload(executorLaunch.receipt)),
    });
    if (!isWorkerStartReady(receipt)) {
      const stageNote = `state=${receipt.state}${receipt.failedStage !== undefined ? ` failedStage=${receipt.failedStage}` : ''}`;
      if (isTrustGateFailure(receipt)) {
        ledger.fail(wsOp, 'worker_start', 'E_CLAIM_PREP_FAILED', `信任门首死(${stageNote})`);
        db.prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE task_id = ?').run(
          TRUST_GATE_BLOCKED_REASON,
          new Date().toISOString(),
          input.taskId,
        );
        recordExceptionNotification(db, {
          taskId: input.taskId,
          session: coordinatorSession,
          dedupeKey: `${TRUST_GATE_BLOCKED_REASON}:${claimId}`,
          subject: 'worker 启动信任门首死',
          detail: stageNote,
        });
        if (commandTerminal !== undefined) {
          await closeCommandTerminal(commandTerminal, 'trust_gate');
        }
        await releaseClaim(claimId, input.taskId, coordinatorSession, 'trust_gate', prepared);
        throw new GovError(
          'E_CLAIM_PREP_FAILED',
          `worker 启动信任门首死(${stageNote}): 需人工在 UI 信任工作区后以 retryOf 重派`,
        );
      }
      ledger.fail(wsOp, 'worker_start', 'E_CLAIM_PREP_FAILED', `worker 启动失败(${stageNote})`);
      if (commandTerminal !== undefined) {
        await closeCommandTerminal(commandTerminal, 'worker_not_ready');
      }
      const attemptsAfter = countWorkerStartAttempts(db, input.taskId);
      if (attemptsAfter >= WORKER_START_RETRY_LIMIT) {
        db.prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE task_id = ?').run(
          RETRY_EXHAUSTED_BLOCKED_REASON,
          new Date().toISOString(),
          input.taskId,
        );
        recordExceptionNotification(db, {
          taskId: input.taskId,
          session: coordinatorSession,
          dedupeKey: `${RETRY_EXHAUSTED_BLOCKED_REASON}:${input.taskId}`,
          subject: 'worker 启动重试耗尽',
          detail: `${attemptsAfter} 次尝试均失败(上限 ${WORKER_START_RETRY_LIMIT})`,
        });
        await releaseClaim(claimId, input.taskId, coordinatorSession, 'retry_exhausted', prepared);
        throw new GovError(
          'E_CLAIM_RETRY_EXHAUSTED',
          `worker 启动 ${attemptsAfter} 次均失败(上限 ${WORKER_START_RETRY_LIMIT})，转人工: ${input.taskId}`,
        );
      }
      await releaseClaim(claimId, input.taskId, coordinatorSession, 'worker_start', prepared);
      throw new GovError('E_CLAIM_PREP_FAILED', `worker 启动失败(${stageNote}, 已回滚，可重认领)`);
    }
    ledger.confirm(wsOp, 'worker-start', {
      dispatchId: receipt.dispatchId,
      terminalHandle: receipt.terminalHandle ?? null,
      state: receipt.state,
    });

    // —— 第 6 步：DISPATCHED + executor 令牌（原子提交）——
    // 令牌期限：engineering 沿用任务书 maxWallSeconds（v1 语义）；research/
    // experiment 取 min(剩余任务墙钟, 配置上限)，重派沿用同一锚定截止。
    const tokenTtlSeconds =
      plan.kind === 'engineering'
        ? plan.spec.budget.maxWallSeconds
        : runTokenTtlSeconds(plan.wallDeadlineMs, deps.workerTokenTtlCapSeconds);
    const dispatchedAt = new Date().toISOString();
    const issued = withTransaction(db, (tx) => {
      applyClaimTransition(tx, claimId, 'DISPATCHED');
      const token = issueToken(tx, {
        role: 'executor',
        taskId: input.taskId,
        claimId,
        ttlSeconds: tokenTtlSeconds,
      });
      tx.prepare(
        'UPDATE claims SET dispatch_id = ?, terminal_handle = ?, claimer_session = ?, token_hash = ?, workspace_id = ?, updated_at = ? WHERE claim_id = ?',
      ).run(
        receipt.dispatchId,
        receipt.terminalHandle ?? null,
        coordinatorSession,
        sha256Hex(token.token),
        preparedWorkspaceView === undefined ? null : preparedWorkspaceView.workspaceId,
        dispatchedAt,
        claimId,
      );
      tx.prepare('UPDATE tasks SET current_claim_id = ?, blocked_reason = NULL, updated_at = ? WHERE task_id = ?').run(
        claimId,
        dispatchedAt,
        input.taskId,
      );
      return token;
    });

    // T5.3 装配点：认领成功即冻结该认领使用的角色材料指纹（事件为审计真源）。
    // P1.3 起 v2 任务按 workType profile 记录 v2 材料集指纹（独立版本与 hash）；
    // v1 任务逐字保持原事件形状（版本 1 + 根目录四模板 hash）。
    const promptEventPayload =
      specAny.schemaVersion === 2
        ? {
            claimId,
            role: 'executor',
            promptSetVersion: PROMPT_SET_V2_VERSION,
            promptSetHash: promptSetV2Hash(workType),
            profile: workType,
            complexity: specAny.complexity,
          }
        : {
            claimId,
            role: 'executor',
            promptSetVersion: PROMPT_SET_VERSION,
            promptSetHash: promptSetHash(),
          };
    recordTaskEvent(db, input.taskId, PROMPT_SET_HASH_EVENT_TYPE, coordinatorSession, promptEventPayload);

    if (plan.kind === 'engineering') {
      const view = preparedWorkspaceView;
      if (view === undefined) {
        throw new GovError('E_CLAIM_PREP_FAILED', '工程工作区回执缺失（内部不变量破坏）');
      }
      return {
        claimId,
        taskId: input.taskId,
        status: 'DISPATCHED',
        dispatchId: receipt.dispatchId,
        terminalHandle: receipt.terminalHandle ?? null,
        workType: 'engineering' as const,
        workspace: view,
        executorToken: issued.token,
        executorCapabilityId: issued.capabilityId,
        executorTokenExpiresAt: issued.expiresAt,
      };
    }
    return {
      claimId,
      taskId: input.taskId,
      status: 'DISPATCHED',
      dispatchId: receipt.dispatchId,
      terminalHandle: receipt.terminalHandle ?? null,
      workType: plan.spec.workType,
      runRoot: plan.spec.runRoot,
      artifactRoot: plan.spec.artifactRoot,
      executorToken: issued.token,
      executorCapabilityId: issued.capabilityId,
      executorTokenExpiresAt: issued.expiresAt,
    };
  }

  function countPriorAcceptSteps(claimId: string): number {
    const prefix = `claim:${claimId}:accept-writable:`;
    const row = db
      .prepare('SELECT COUNT(*) AS c FROM operations WHERE substr(request_id, 1, ?) = ?')
      .get(prefix.length, prefix);
    return Number(row?.c ?? 0);
  }

  async function accept(input: AcceptInput): Promise<AcceptResult> {
    if (input.tokenClaimId === null || input.tokenClaimId !== input.claimId) {
      throw new GovError(
        'E_CLAIM_STATE_INVALID',
        `令牌未绑定该认领(令牌绑定 ${input.tokenClaimId ?? '无'}, 请求 ${input.claimId})`,
      );
    }
    const task = db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(input.taskId);
    if (task === undefined) {
      throw new GovError('E_NOT_FOUND', `任务不存在: ${input.taskId}`);
    }
    if (String(task.status) !== 'DECLARED') {
      throw new GovError('E_CLAIM_STATE_INVALID', `任务状态 ${String(task.status)} 不可接受(须 DECLARED): ${input.taskId}`);
    }
    const claim = db
      .prepare('SELECT task_id, status, workspace_id FROM claims WHERE claim_id = ?')
      .get(input.claimId);
    if (claim === undefined) {
      throw new GovError('E_NOT_FOUND', `认领不存在: ${input.claimId}`);
    }
    if (String(claim.task_id) !== input.taskId) {
      throw new GovError('E_CLAIM_STATE_INVALID', `认领不属于该任务: ${input.claimId}`);
    }
    if (String(claim.status) !== 'DISPATCHED') {
      throw new GovError('E_CLAIM_STATE_INVALID', `认领状态 ${String(claim.status)} 不可接受(须 DISPATCHED): ${input.claimId}`);
    }
    // P1.1 分支：research/experiment 认领不绑定代码工作区与容器（runRoot 即工作
    // 目录，天然可写），accept 不做工程工作区校验与写权限切换，直接翻状态。
    if (readTaskWorkType(db, input.taskId) !== 'engineering') {
      applyClaimTransition(db, input.claimId, 'ACTIVE');
      const transition = applyTaskTransition(db, input.taskId, 'accept', {
        actor: input.session,
        payload: { claimId: input.claimId },
      });
      const spec = asRunOrientedSpec(loadDeclaredSpecAny(db, input.taskId, deps.config));
      return {
        taskId: input.taskId,
        claimId: input.claimId,
        status: 'ACTIVE' as const,
        taskStatus: transition.to,
        workType: spec.workType,
        runRoot: spec.runRoot,
        artifactRoot: spec.artifactRoot,
      };
    }
    // P2.3 规格门（仅 v2 engineering medium/high）：规格评审 READY 或操作员豁免
    // 缺一不可——NOT_READY/缺失且未豁免时在写权限切换与账本开单之前拒绝；
    // low/v1 逐字保持原 accept/写权限路径（不要求实现前规格回执）。
    assertSpecGateForAccept(db, input.taskId, deps.config);
    if (claim.workspace_id === null) {
      throw new GovError('E_CLAIM_STATE_INVALID', `认领未绑定工作区: ${input.claimId}`);
    }
    const workspace = db
      .prepare('SELECT host_path, env_instance_id FROM workspaces WHERE workspace_id = ?')
      .get(String(claim.workspace_id));
    if (workspace === undefined || workspace.env_instance_id === null) {
      throw new GovError('E_CLAIM_STATE_INVALID', `认领缺执行环境: ${input.claimId}`);
    }
    const envInstanceId = String(workspace.env_instance_id);

    // 写权限切换是外部副作用：落 step 回执（尝试序号使人工处置后可重试 accept）。
    const ledger = createStepLedger(db, input.claimId);
    const stage = `accept-writable:${countPriorAcceptSteps(input.claimId) + 1}`;
    const opId = ledger.begin(stage, { claimId: input.claimId, envInstanceId });
    try {
      await withStepTimeout(deps.env.setWritable(envInstanceId), stepTimeoutMs, stage);
    } catch (err) {
      const message = errorMessage(err);
      if (isUncertainOutcome(err)) {
        ledger.uncertain(opId, stage, message);
        await attemptReadonlyFallback(envInstanceId);
        markClaimUncertain(input.claimId, input.taskId, input.session, stage, WRITABLE_SWITCH_BLOCKED_REASON);
        throw new GovError('E_CLAIM_UNCERTAIN', `切可写结果不确定: ${message}`);
      }
      ledger.fail(opId, stage, 'E_ENV_SWITCH_FAILED', message);
      // 切换失败回退并转人工：显式回退只读（适配器内部已回退 0000，此处双保险），
      // 认领置 UNCERTAIN——worker 可能已在运行，写权限状态存疑时绝不能留在 DISPATCHED。
      await attemptReadonlyFallback(envInstanceId);
      markClaimUncertain(input.claimId, input.taskId, input.session, stage, WRITABLE_SWITCH_BLOCKED_REASON);
      throw new GovError(
        'E_ENV_SWITCH_FAILED',
        `切可写失败(认领已置 UNCERTAIN 转人工): ${message}`,
      );
    }
    ledger.confirm(opId, stage, { envInstanceId });

    // 先翻认领再翻任务（两个状态机各自原子）：单写入者纪律下无中间窗口。
    applyClaimTransition(db, input.claimId, 'ACTIVE');
    const transition = applyTaskTransition(db, input.taskId, 'accept', {
      actor: input.session,
      payload: { claimId: input.claimId },
    });

    const spec = loadDeclaredSpec(db, input.taskId, deps.config);
    // 可写子目录名不在 workspaces 表列中，以 env 步骤回执为持久真源。
    const envStep = db
      .prepare('SELECT receipt_json FROM operations WHERE request_id = ?')
      .get(`claim:${input.claimId}:env`);
    let taskDirRel = '';
    if (envStep !== undefined) {
      try {
        const refs = (
          JSON.parse(String(envStep.receipt_json)) as {
            body?: { refs?: { taskDirRel?: unknown } };
          }
        ).body?.refs;
        if (typeof refs?.taskDirRel === 'string') {
          taskDirRel = refs.taskDirRel;
        }
      } catch {
        // 回执损坏时提示退化为空，不影响已完成的 accept。
      }
    }
    return {
      taskId: input.taskId,
      claimId: input.claimId,
      status: 'ACTIVE',
      taskStatus: transition.to,
      workType: 'engineering' as const,
      workspace: {
        hostPath: String(workspace.host_path),
        taskDirRel,
        ownedPaths: spec.ownedPaths,
      },
    };
  }

  /** 切换失败后的只读回退：尽力而为，失败不掩盖原始错误。 */
  async function attemptReadonlyFallback(envInstanceId: string): Promise<void> {
    try {
      await withStepTimeout(deps.env.setReadonly(envInstanceId), stepTimeoutMs, 'accept-fallback');
    } catch {
      // 回退失败时认领同样落 UNCERTAIN；此处不抛出，保留原始切换错误给调用方。
    }
  }

  function listClaims(taskId: string): ClaimView[] {
    const rows = db
      .prepare(
        `SELECT claim_id, task_id, status, dispatch_id, claimer_session, terminal_handle, workspace_id, created_at, updated_at
           FROM claims WHERE task_id = ? ORDER BY created_at ASC, claim_id ASC`,
      )
      .all(taskId);
    return rows.map((row) => ({
      claimId: String(row.claim_id),
      taskId: String(row.task_id),
      status: row.status as ClaimStatus,
      dispatchId: row.dispatch_id === null ? null : String(row.dispatch_id),
      claimerSession: row.claimer_session === null ? null : String(row.claimer_session),
      terminalHandle: row.terminal_handle === null ? null : String(row.terminal_handle),
      workspaceId: row.workspace_id === null ? null : String(row.workspace_id),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  }

  return { claim, accept, listClaims };
}

// ---------------------------------------------------------------------------
// api.ts 接线（鉴权/幂等由 T1.3 信封处理；此处只做载荷解析与服务调用）
// ---------------------------------------------------------------------------

const claimPayloadSchema = z.strictObject({
  taskId: z.string().min(1),
  retryOf: z.string().min(1).optional(),
});

const acceptPayloadSchema = z.strictObject({
  taskId: z.string().min(1),
  claimId: z.string().min(1).optional(),
});

export interface ClaimHandlersDeps {
  readonly config: GovConfig;
  readonly orca: OrcaPort;
  readonly jj: JjPort;
  readonly env: EnvPort;
  readonly trustProvision?: TrustProvision | undefined;
  readonly stepTimeoutMs?: number | undefined;
  /** T6.2 任务并发准入；生产装配注入（见 ClaimServiceDeps.concurrency）。 */
  readonly concurrency?: ConcurrencyLimits | undefined;
  /** P1.1 worker 令牌期限配置上限（见 ClaimServiceDeps.workerTokenTtlCapSeconds）。 */
  readonly workerTokenTtlCapSeconds?: number | undefined;
  /** 命令路线等就绪的时限（见 ClaimServiceDeps.commandReadyTimeoutMs）。 */
  readonly commandReadyTimeoutMs?: number | undefined;
}

function buildService(deps: ClaimHandlersDeps, ctx: ActionContext): ClaimService {
  return createClaimService({
    db: ctx.db,
    config: deps.config,
    orca: deps.orca,
    jj: deps.jj,
    env: deps.env,
    ...(deps.trustProvision !== undefined ? { trustProvision: deps.trustProvision } : {}),
    ...(deps.stepTimeoutMs !== undefined ? { stepTimeoutMs: deps.stepTimeoutMs } : {}),
    ...(deps.concurrency !== undefined ? { concurrency: deps.concurrency } : {}),
    ...(deps.workerTokenTtlCapSeconds !== undefined
      ? { workerTokenTtlCapSeconds: deps.workerTokenTtlCapSeconds }
      : {}),
    ...(deps.commandReadyTimeoutMs !== undefined ? { commandReadyTimeoutMs: deps.commandReadyTimeoutMs } : {}),
  });
}

export function createClaimHandler(deps: ClaimHandlersDeps): ActionHandler {
  return async (ctx: ActionContext) => {
    const parsed = claimPayloadSchema.safeParse(ctx.payload);
    if (!parsed.success) {
      throw new GovError('E_REQUEST_INVALID', `payload 校验失败(claim): ${formatZodIssues(parsed.error)}`);
    }
    const input: ClaimInput = {
      taskId: parsed.data.taskId,
      ...(parsed.data.retryOf !== undefined ? { retryOf: parsed.data.retryOf } : {}),
    };
    return buildService(deps, ctx).claim(ctx.token.capabilityId, input);
  };
}

export function createAcceptHandler(deps: ClaimHandlersDeps): ActionHandler {
  return async (ctx: ActionContext) => {
    const parsed = acceptPayloadSchema.safeParse(ctx.payload);
    if (!parsed.success) {
      throw new GovError('E_REQUEST_INVALID', `payload 校验失败(accept): ${formatZodIssues(parsed.error)}`);
    }
    const claimId = parsed.data.claimId ?? ctx.token.claimId ?? '';
    return buildService(deps, ctx).accept({
      taskId: parsed.data.taskId,
      claimId,
      tokenClaimId: ctx.token.claimId,
      session: ctx.token.capabilityId,
    });
  };
}
