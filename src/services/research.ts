/**
 * 探索型研究流程（P2.1）：research 任务的采集/分析/决策循环服务。
 *
 * 运行边界（对应简报 Outputs/Accept rule）：
 * - declare/claim 研究处理入口：declareResearch 校验 research 任务书后走既有
 *   declareTask；claimResearch 先驱动工作流 start（DECLARED→COLLECTING）再走
 *   既有认领（runRoot 路径）——start 前置使「认领失败后重试」不被已翻转的
 *   工作流状态卡死（重试时状态已是 COLLECTING，跳过 start）。
 * - 来源派发必经 beforeSource 预算入口：BudgetCountLimits 由任务书解析后设置
 *   （maxSources→派发上限），不留默认值；超额回执按 usage 区分账本语义——
 *   已准入来源超限后的重复准入同样返回 parked（P0.3 评审 Minor 1），
 *   usage.sourceDispatches>0 即「曾有准入」，不得误读为「从未准入」。
 * - 停在检查点或超时：来源启动复用 withStepTimeout（services 层既有单步超时）
 *   与 operations 回执（确定性幂等键 research:<taskId>:source:<sourceId>:<n>，
 *   UNCERTAIN 语义沿用 operation-show/resume 恢复面，不新建第二套恢复机制）；
 *   来源持续输出（字节）经 recordSourceUsage 检查点逐步落账，超限即停；
 *   单个来源卡住经 stopSource/派发超时停止。两条路径都保留已完成证据
 *   （证据只增不改）并按 budget_exhausted→PARKED 收口，不无限等待下一次派发。
 * - 工作流迁移只经 applyWorkflowTransition（P1.2 五态机唯一真源）；研究终态
 *   不走 MERGED、不调 confirmMerge——DONE 由 review_accept 达成，门槛只需
 *   现行 decision 证据（报告可不经过实验直接结束）。
 *
 * 本模块与 services/ 全目录同规禁止 import node:child_process；外部动作只经
 * 注入端口（OrcaMessagingPort.workerStop 等），单测以假端口逐段脚本化。
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { GovConfig } from '../config.ts';
import { formatZodIssues, GovError } from '../domain/errors.ts';
import { normalizeAgentRole } from '../domain/task-spec.ts';
import type { WorkerStartReceipt } from '../adapters/orca.ts';
import {
  asRunOrientedSpec,
  parseTaskSpecAny,
  workTypeOf,
  type ResearchSpec,
} from '../domain/workflow-spec.ts';
import { beginOperation, canonicalRequestHash, finalizeOperation } from '../operations.ts';
import { parseWorkflowEvidence } from '../domain/evidence.ts';
import type { ActionContext, ActionHandler } from '../api.ts';
import { declareTask, loadDeclaredSpecAny, readTaskWorkType } from './tasks.ts';
import { createClaimService, type ClaimInput, type ClaimResult } from './claims.ts';
import {
  createBudgetsService,
  type BudgetAdmission,
  type BudgetCountLimits,
  type BudgetUsage,
} from './budgets.ts';
import { applyWorkflowTransition, readWorkflowStatus, type WorkflowTransitionResult } from './workflow-state.ts';
import { resolveStageAgentLaunch } from './model-channels.ts';
import { withStepTimeout } from './submissions.ts';
import { isUncertainOutcome, isWorkerStartReady, type EnvPort, type JjPort, type OrcaMessagingPort, type TrustProvision } from './ports.ts';
import type { ConcurrencyLimits } from './budgets.ts';
import {
  appendResearchSource,
  recordResearchAnalysis,
  recordResearchDecision,
  recordResearchReport,
  type ResearchAnalysisNote,
  type ResearchDecisionInput,
} from './research-evidence.ts';

/** 来源派发生命周期审计事件（events 表自由 type；尝试计数真源）。 */
export const RESEARCH_EVENT_TYPES = {
  sourceDispatched: 'research_source_dispatched',
  sourceFailed: 'research_source_failed',
  sourceStopped: 'research_source_stopped',
} as const;

/** 研究来源派发的阶段名（operations.current_step 与回执 stage）。 */
const SOURCE_STAGE = 'source-start';

/**
 * 来源侧操作（完成/进度检查点）的停车理由：只有字节与任务墙钟是采集侧事实。
 * source_dispatch_limit 是派发准入的门槛（dispatchSource 已裁决），完成记录
 * 不因「额度已满」被拒——已准入来源的迟到产出仍要落账；run 侧理由与
 * research 任务无关（researchCountLimits 的 run 上限是 0 值失败关闭，
 * compute 会把它计入任务级 exceeded，来源侧须滤除）。
 */
const SOURCE_SIDE_PARK_REASONS: ReadonlySet<string> = new Set(['evidence_bytes', 'task_wall_seconds']);

function sourceSideParkReason(usage: BudgetUsage): string | null {
  return usage.reasons.find((reason) => SOURCE_SIDE_PARK_REASONS.has(reason)) ?? null;
}

/**
 * 研究任务的派生预算上限（简报约束：任务书解析后设置，不留默认值）：
 * maxSources 直接成为来源派发上限；研究任务没有 run 派发，两项 run 上限取
 * 0（fail-closed——任何 run 准入立即被拒，而不是静默放行某个缺省值）。
 */
export function researchCountLimits(spec: ResearchSpec): BudgetCountLimits {
  return {
    maxSourceDispatches: spec.budget.maxSources,
    maxRunDispatches: 0,
    runTimeoutSeconds: 0,
  };
}

// ---------------------------------------------------------------------------
// 步骤回执账本（复用 operations 回执，键形 research:<taskId>:source:<id>:<n>）
// ---------------------------------------------------------------------------

interface SourceLedger {
  begin(refs: Record<string, unknown>): string;
  confirm(operationId: string, refs: Record<string, unknown>): void;
  fail(operationId: string, code: string, message: string): void;
  uncertain(operationId: string, message: string): void;
}

function createSourceLedger(db: DatabaseSync, taskId: string, sourceId: string, attempt: number): SourceLedger {
  const requestId = `research:${taskId}:source:${sourceId}:${attempt}`;
  return {
    begin(refs) {
      const requestHash = canonicalRequestHash(requestId, 'research-source', refs);
      const result = beginOperation(db, { requestId, requestHash, kind: 'research-source' });
      if (result.type !== 'start') {
        throw new GovError('E_REQUEST_INVALID', `步骤账本 ${requestId} 非新开(${result.type})`);
      }
      db.prepare('UPDATE operations SET current_step = ? WHERE operation_id = ?').run(SOURCE_STAGE, result.operationId);
      return result.operationId;
    },
    confirm(operationId, refs) {
      finalizeOperation(db, operationId, 'CONFIRMED', {
        httpStatus: 200,
        body: { ok: true, stage: SOURCE_STAGE, refs },
      });
    },
    fail(operationId, code, message) {
      finalizeOperation(
        db,
        operationId,
        'FAILED',
        { httpStatus: 400, body: { ok: false, error: { code, message } } },
        code,
      );
    },
    uncertain(operationId, message) {
      finalizeOperation(
        db,
        operationId,
        'UNCERTAIN',
        { httpStatus: 504, body: { ok: false, error: { code: 'E_CLAIM_UNCERTAIN', message } } },
        'E_CLAIM_UNCERTAIN',
      );
    },
  };
}

function recordEvent(
  db: DatabaseSync,
  taskId: string,
  type: string,
  actor: string,
  payload: Record<string, unknown>,
): void {
  const json = JSON.stringify(payload);
  db.prepare(
    'INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(taskId, type, actor, json, createHash('sha256').update(json, 'utf8').digest('hex'), new Date().toISOString());
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function requireResearchTask(db: DatabaseSync, taskId: string): void {
  if (readTaskWorkType(db, taskId) !== 'research') {
    throw new GovError('E_REQUEST_INVALID', `研究流程只适用 research 任务: ${taskId}`);
  }
}

function loadResearchSpec(db: DatabaseSync, taskId: string, config: GovConfig): ResearchSpec {
  const specAny = loadDeclaredSpecAny(db, taskId, config);
  if (workTypeOf(specAny) !== 'research') {
    throw new GovError('E_REQUEST_INVALID', `研究流程只适用 research 任务书: ${taskId}`);
  }
  return asRunOrientedSpec(specAny) as ResearchSpec;
}

function requireWorkflowStatus(db: DatabaseSync, taskId: string, allowed: readonly string[], what: string): string {
  const { status } = readWorkflowStatus(db, taskId);
  if (!allowed.includes(status)) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `${what} 在工作流状态 ${status} 不可用(允许 ${allowed.join('/')}): ${taskId}`,
    );
  }
  return status;
}

/**
 * 该来源的既往派发尝试数：成功（dispatched）、确定失败（failed）与超时/
 * 停止（stopped，含 UNCERTAIN 结局）都算——尝试数取这些事件携带的 attempt
 * 最大值而非行数：同一次尝试可能落多条收尾事件（挂起 stopped + 恢复面收养的
 * adopted dispatched），按行计数会重复计账使重派跳号。崩溃窗口（账本已 begin、
 * 事件未落）不计入，仍走 operation-resume 人工恢复面。
 */
function countSourceAttempts(db: DatabaseSync, taskId: string, sourceId: string): number {
  const types = [
    RESEARCH_EVENT_TYPES.sourceDispatched,
    RESEARCH_EVENT_TYPES.sourceFailed,
    RESEARCH_EVENT_TYPES.sourceStopped,
  ];
  const rows = db
    .prepare(
      `SELECT payload_json FROM events WHERE task_id = ? AND type IN (${types.map(() => '?').join(',')}) ORDER BY seq ASC`,
    )
    .all(taskId, ...types);
  let maxAttempt = 0;
  for (const eventRow of rows) {
    try {
      const payload = JSON.parse(String(eventRow.payload_json)) as { sourceId?: unknown; attempt?: unknown };
      if (payload.sourceId === sourceId && typeof payload.attempt === 'number') {
        maxAttempt = Math.max(maxAttempt, payload.attempt);
      }
    } catch {
      // 损坏行不计入：尝试数以可解析账本为准。
    }
  }
  return maxAttempt;
}

/**
 * 该 sourceId 的在飞派发（重复派发幂等门，与实验侧 findInFlightRunAttempt 同型，
 * codex-loop iter1）：最近一次成功派发之后未出现失败/停止收尾——同 sourceId
 * 重复派发幂等返回该在飞派发，不 attempt+1 再起采集 worker（replay 准入不耗
 * 配额，双 worker 会静默双跑）。stopSource 的 stopped 事件不带 attempt 号，
 * 但它停止的必然是该来源最近一次成功派发，无 attempt 即按「终止当前在飞」处理。
 */
function findInFlightSourceAttempt(
  db: DatabaseSync,
  taskId: string,
  sourceId: string,
): { readonly attempt: number; readonly dispatchId: string } | null {
  const types = [
    RESEARCH_EVENT_TYPES.sourceDispatched,
    RESEARCH_EVENT_TYPES.sourceFailed,
    RESEARCH_EVENT_TYPES.sourceStopped,
  ];
  const rows = db
    .prepare(
      `SELECT type, payload_json FROM events WHERE task_id = ? AND type IN (${types.map(() => '?').join(',')}) ORDER BY seq ASC`,
    )
    .all(taskId, ...types);
  let inFlight: { readonly attempt: number; readonly dispatchId: string } | null = null;
  for (const eventRow of rows) {
    try {
      const payload = JSON.parse(String(eventRow.payload_json)) as {
        sourceId?: unknown;
        attempt?: unknown;
        dispatchId?: unknown;
      };
      if (payload.sourceId !== sourceId) {
        continue;
      }
      if (String(eventRow.type) === RESEARCH_EVENT_TYPES.sourceDispatched && typeof payload.dispatchId === 'string') {
        inFlight = {
          attempt: typeof payload.attempt === 'number' ? payload.attempt : 0,
          dispatchId: payload.dispatchId,
        };
        continue;
      }
      if (inFlight === null) {
        continue;
      }
      if (
        payload.attempt === undefined ||
        (typeof payload.attempt === 'number' && payload.attempt === inFlight.attempt)
      ) {
        inFlight = null;
      }
    } catch {
      // 损坏行跳过：在飞判定以可解析账本为准。
    }
  }
  return inFlight;
}

// ---------------------------------------------------------------------------
// 服务
// ---------------------------------------------------------------------------

export interface ResearchHandlersDeps {
  readonly config: GovConfig;
  /** workerStop（来源停止）在消息扩展端口上；生产适配器结构性满足。 */
  readonly orca: OrcaMessagingPort;
  readonly jj: JjPort;
  readonly env: EnvPort;
  readonly trustProvision?: TrustProvision | undefined;
  readonly stepTimeoutMs?: number | undefined;
  readonly concurrency?: ConcurrencyLimits | undefined;
  readonly workerTokenTtlCapSeconds?: number | undefined;
}

export interface ResearchServiceDeps extends ResearchHandlersDeps {
  readonly db: DatabaseSync;
  /** 时钟注入（单测控制任务墙钟/预算判定）；缺省真实时间。 */
  readonly now?: (() => Date) | undefined;
}

export type SourceDispatchResult =
  | {
      readonly status: 'DISPATCHED';
      readonly sourceId: string;
      readonly dispatchId: string;
      readonly terminalHandle: string | null;
      readonly admission: BudgetAdmission;
      /** true = 同 sourceId 在飞派发的幂等回放（未新起 worker，codex-loop iter1）。 */
      readonly replay: boolean;
    }
  | {
      /** 预算拒绝（含已准入来源超限后的重复准入）：工作流已按 budget_exhausted 收口 PARKED。 */
      readonly status: 'PARKED';
      readonly sourceId: string;
      readonly admission: BudgetAdmission;
      readonly transition: WorkflowTransitionResult;
    }
  | {
      /** 派发超时（外部结果不确定）：账本 UNCERTAIN，工作流已 PARKED，不无限等待。 */
      readonly status: 'PARKED';
      readonly sourceId: string;
      readonly reason: 'source_timeout';
      readonly message: string;
      readonly transition: WorkflowTransitionResult;
    }
  | {
      /** 确定失败（可换 attempt 重派，不 park）。 */
      readonly status: 'FAILED';
      readonly sourceId: string;
      readonly code: string;
      readonly message: string;
    };

export interface ResearchService {
  declareResearch(input: { readonly spec: unknown; readonly session: string }): Promise<{ readonly taskId: string; readonly specHash: string; readonly orcaTaskId: string; readonly workType: 'research' }>;
  claimResearch(coordinatorSession: string, input: ClaimInput): Promise<ClaimResult & { readonly workflow: { readonly status: string } }>;
  dispatchSource(session: string, input: { readonly taskId: string; readonly sourceId: string; readonly agent?: string | undefined }): Promise<SourceDispatchResult>;
  completeSource(session: string, input: {
    readonly taskId: string;
    readonly sourceId: string;
    readonly summary: string;
    readonly uri?: string | undefined;
    readonly contentHash?: string | undefined;
    readonly bytes: number;
  }): Promise<{ readonly status: 'RECORDED' | 'PARKED'; readonly evidenceId: string; readonly usage: BudgetUsage }>;
  recordSourceProgress(session: string, input: { readonly taskId: string; readonly sourceId: string; readonly bytes: number }): Promise<{ readonly status: 'CHECKPOINT' | 'PARKED'; readonly usage: BudgetUsage }>;
  stopSource(session: string, input: { readonly taskId: string; readonly sourceId: string; readonly reason: 'source_timeout' | 'source_stalled'; readonly note?: string | undefined }): Promise<{ readonly status: 'PARKED'; readonly dispatchId: string | null; readonly transition: WorkflowTransitionResult }>;
  beginAnalysis(session: string, taskId: string): WorkflowTransitionResult;
  recordAnalysis(session: string, taskId: string, note: ResearchAnalysisNote): ReturnType<typeof recordResearchAnalysis>;
  recordReport(session: string, taskId: string, input: { readonly kind: string; readonly markdown: string }): ReturnType<typeof recordResearchReport>;
  submitForDecisionReview(session: string, taskId: string): WorkflowTransitionResult;
  recordDecision(session: string, taskId: string, input: ResearchDecisionInput): ReturnType<typeof recordResearchDecision>;
  concludeDecisionReview(session: string, input: { readonly taskId: string; readonly accept: boolean }): WorkflowTransitionResult;
  cancelResearch(session: string, taskId: string): WorkflowTransitionResult;
  resumeResearch(session: string, taskId: string): WorkflowTransitionResult;
}

export function createResearchService(deps: ResearchServiceDeps): ResearchService {
  const db = deps.db;
  const stepTimeoutMs = deps.stepTimeoutMs ?? 25_000;

  function budgetsFor(spec: ResearchSpec): ReturnType<typeof createBudgetsService> {
    return createBudgetsService({
      db,
      config: deps.config,
      limits: researchCountLimits(spec),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    });
  }

  /** 预算收口：COLLECTING 走 budget_exhausted→PARKED；已在 PARKED 则幂等跳过。 */
  function parkForBudget(
    session: string,
    taskId: string,
    detail: Record<string, unknown>,
  ): WorkflowTransitionResult {
    const { status } = readWorkflowStatus(db, taskId);
    if (status === 'PARKED') {
      return { workType: 'research', from: 'PARKED', to: 'PARKED', eventSeq: -1 };
    }
    return applyWorkflowTransition(db, taskId, 'budget_exhausted', { actor: session, payload: detail });
  }

  async function declareResearch(input: { readonly spec: unknown; readonly session: string }) {
    const spec = parseTaskSpecAny(input.spec, deps.config);
    if (workTypeOf(spec) !== 'research') {
      throw new GovError('E_REQUEST_INVALID', `研究声明入口只接受 research 任务书: ${spec.taskId}`);
    }
    const result = await declareTask(
      { db, config: deps.config, orca: deps.orca },
      { spec: input.spec, session: input.session },
    );
    return { ...result, workType: 'research' as const };
  }

  async function claimResearch(coordinatorSession: string, input: ClaimInput) {
    requireResearchTask(db, input.taskId);
    // start 先于认领：认领确定失败后重试不被已翻转的工作流状态卡死（重试时
    // 状态非 DECLARED 即跳过 start）；工作流先行进入 COLLECTING 表达「采集已
    // 随派发开始」，与任务行 DECLARED→(认领/接受) 的任务机互不重叠。
    if (readWorkflowStatus(db, input.taskId).status === 'DECLARED') {
      applyWorkflowTransition(db, input.taskId, 'start', { actor: coordinatorSession });
    }
    const claimService = createClaimService({
      db,
      config: deps.config,
      orca: deps.orca,
      jj: deps.jj,
      env: deps.env,
      ...(deps.trustProvision !== undefined ? { trustProvision: deps.trustProvision } : {}),
      ...(deps.concurrency !== undefined ? { concurrency: deps.concurrency } : {}),
      ...(deps.workerTokenTtlCapSeconds !== undefined
        ? { workerTokenTtlCapSeconds: deps.workerTokenTtlCapSeconds }
        : {}),
    });
    const result = await claimService.claim(coordinatorSession, input);
    if (result.workType !== 'research') {
      throw new GovError('E_REQUEST_INVALID', `认领结果不是 research 分支(内部不变量破坏): ${input.taskId}`);
    }
    return { ...result, workflow: { status: readWorkflowStatus(db, input.taskId).status } };
  }

  async function dispatchSource(
    session: string,
    input: { readonly taskId: string; readonly sourceId: string; readonly agent?: string | undefined },
  ): Promise<SourceDispatchResult> {
    requireResearchTask(db, input.taskId);
    if (input.sourceId.length === 0) {
      throw new GovError('E_REQUEST_INVALID', '缺少必填参数: sourceId');
    }
    requireWorkflowStatus(db, input.taskId, ['COLLECTING'], '研究来源派发');
    const spec = loadResearchSpec(db, input.taskId, deps.config);
    const budgets = budgetsFor(spec);
    const admission = await budgets.beforeSource({ taskId: input.taskId, sourceId: input.sourceId, session });
    if (!admission.admitted) {
      // 超额收口（含「已准入来源超限后的重复准入」——admission.usage.sourceDispatches
      // > 0 表示该账本曾有准入，证据面保留原样；不得误读为「从未准入」）。
      const transition = parkForBudget(session, input.taskId, {
        kind: 'source',
        sourceId: input.sourceId,
        reason: admission.reason,
        usage: {
          sourceDispatches: admission.usage.sourceDispatches,
          bytesUsed: admission.usage.bytesUsed,
          wallSecondsUsed: admission.usage.wallSecondsUsed,
        },
      });
      return { status: 'PARKED', sourceId: input.sourceId, admission, transition };
    }

    // 重复派发幂等门（codex-loop iter1 HIGH）：replay 准入且存在非终局 attempt
    // 时，幂等返回该在飞派发（不新起 worker、不 attempt+1）。
    const inFlight = findInFlightSourceAttempt(db, input.taskId, input.sourceId);
    if (inFlight !== null) {
      return {
        status: 'DISPATCHED',
        sourceId: input.sourceId,
        dispatchId: inFlight.dispatchId,
        terminalHandle: null,
        admission,
        replay: true,
      };
    }

    const task = db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(input.taskId);
    const orcaTaskId = task === undefined ? null : task.orca_task_id;
    if (orcaTaskId === null) {
      throw new GovError('E_REQUEST_INVALID', `任务尚未完成 Orca 登记(先重试 declare): ${input.taskId}`);
    }

    // 来源工作目录在 runRoot 之下（过程数据；收尾随 run-root 销毁/归档）。
    const sourceDir = join(spec.runRoot, 'sources', input.sourceId);
    mkdirSync(sourceDir, { recursive: true });
    const worktree = `path:${sourceDir}`;
    // 采集阶段通道：stageChannels['collector'] 存在则经 settings 注入（P1.3 面）；
    // 没有通道时用执行者角色的 agent 名，任务书没写执行者时是默认的 omp。这里只取
    // agent 名：采集启动不传模型和推理强度，研究和实验任务书写了这两项会在登记时
    // 被拒绝（task-spec.ts 的 assertAgentRoleUsable），到不了这里。通道生效时 agent
    // 会被换成通道自己的，所以 collector 阶段也算执行者的对应阶段：执行者点名的 agent 不是
    // opencode、claude、codex 之一又声明了这个通道，同样在登记时被拒绝。
    const launch = resolveStageAgentLaunch(
      deps.config,
      normalizeAgentRole(spec.agentPolicy, 'executor').agent,
      spec.stageChannels['collector'],
    );
    const agent = input.agent ?? launch.agent;

    const attempt = countSourceAttempts(db, input.taskId, input.sourceId) + 1;
    const ledger = createSourceLedger(db, input.taskId, input.sourceId, attempt);
    const opId = ledger.begin({
      task: String(orcaTaskId),
      worktree,
      agent,
      ...(launch.receipt !== undefined ? { channel: launch.receipt } : {}),
      sourceId: input.sourceId,
      attempt,
    });

    let receipt: WorkerStartReceipt;
    try {
      const started = await withStepTimeout(
        deps.orca.workerStart({
          task: String(orcaTaskId),
          worktree,
          agent,
          // Run 钉扎（P1.3 面）：配置声明了 orcaRunId 即显式携带。
          ...(deps.config.orcaRunId !== undefined ? { run: deps.config.orcaRunId } : {}),
        }),
        stepTimeoutMs,
        'research_source_start',
      );
      receipt = started.raw;
    } catch (err) {
      const message = errorMessage(err);
      if (isUncertainOutcome(err)) {
        // 卡住/超时：停在检查点——账本 UNCERTAIN（operation-resume 是唯一恢复面），
        // 已完成证据保留，工作流按 budget_exhausted→PARKED 收口，不无限等待。
        ledger.uncertain(opId, message);
        recordEvent(db, input.taskId, RESEARCH_EVENT_TYPES.sourceStopped, session, {
          sourceId: input.sourceId,
          attempt,
          dispatchId: null,
          reason: 'source_timeout',
          stage: 'research_source_start',
          message,
        });
        const transition = parkForBudget(session, input.taskId, {
          kind: 'source',
          sourceId: input.sourceId,
          reason: 'source_timeout',
          message,
        });
        return { status: 'PARKED', sourceId: input.sourceId, reason: 'source_timeout', message, transition };
      }
      ledger.fail(opId, err instanceof GovError ? err.code : 'E_ORCA_CALL_FAILED', message);
      recordEvent(db, input.taskId, RESEARCH_EVENT_TYPES.sourceFailed, session, {
        sourceId: input.sourceId,
        attempt,
        code: err instanceof GovError ? err.code : 'E_ORCA_CALL_FAILED',
        message,
      });
      return {
        status: 'FAILED',
        sourceId: input.sourceId,
        code: err instanceof GovError ? err.code : 'E_ORCA_CALL_FAILED',
        message,
      };
    }

    if (!isWorkerStartReady(receipt)) {
      const stageNote = `state=${receipt.state}${receipt.failedStage !== undefined ? ` failedStage=${receipt.failedStage}` : ''}`;
      ledger.fail(opId, 'E_ORCA_CALL_FAILED', `来源 worker 启动失败(${stageNote})`);
      recordEvent(db, input.taskId, RESEARCH_EVENT_TYPES.sourceFailed, session, {
        sourceId: input.sourceId,
        attempt,
        code: 'E_ORCA_CALL_FAILED',
        state: receipt.state,
        failedStage: receipt.failedStage ?? null,
      });
      return { status: 'FAILED', sourceId: input.sourceId, code: 'E_ORCA_CALL_FAILED', message: stageNote };
    }

    // 两步落账的顺序（崩溃窗口封死，与实验侧 dispatchRun 同型同修）：dispatched
    // 事件先落、账本 confirm 后落。confirm 先行时两写之间失败/退出会留下
    // 「账本已终局(CONFIRMED)＋dispatched 事件不存在」——findInFlightSourceAttempt
    // 幂等门只认事件，漏判后同 sourceId 重派会 attempt+1 静默再起采集 worker（双跑）。
    // 事件先行把失败方向翻成 fail-closed：事件写失败→账本仍 IN_FLIGHT，重派撞
    // beginOperation in_flight 被拒（操作员走 operation-resume）；confirm 失败→
    // 事件已存在，重派幂等返回该在飞派发，不起第二只 worker。
    recordEvent(db, input.taskId, RESEARCH_EVENT_TYPES.sourceDispatched, session, {
      sourceId: input.sourceId,
      dispatchId: receipt.dispatchId,
      attempt,
      worktree,
      agent,
      ...(launch.receipt !== undefined ? { channelId: launch.receipt.channelId, settingsPath: launch.receipt.settingsPath } : {}),
    });
    ledger.confirm(opId, { dispatchId: receipt.dispatchId, state: receipt.state, sourceId: input.sourceId });
    return {
      status: 'DISPATCHED',
      sourceId: input.sourceId,
      dispatchId: receipt.dispatchId,
      terminalHandle: receipt.terminalHandle ?? null,
      admission,
      replay: false,
    };
  }

  async function completeSource(
    session: string,
    input: {
      readonly taskId: string;
      readonly sourceId: string;
      readonly summary: string;
      readonly uri?: string | undefined;
      readonly contentHash?: string | undefined;
      readonly bytes: number;
    },
  ): Promise<{ readonly status: 'RECORDED' | 'PARKED'; readonly evidenceId: string; readonly usage: BudgetUsage }> {
    requireResearchTask(db, input.taskId);
    requireWorkflowStatus(db, input.taskId, ['COLLECTING', 'PARKED'], '来源完成记录');
    if (!Number.isInteger(input.bytes) || input.bytes < 0) {
      throw new GovError('E_REQUEST_INVALID', `bytes 必须是非负整数: ${String(input.bytes)}`);
    }
    // 载荷形状先行（P2.1 评审修复轮的 Minor 残余）：先把待落证据按冻结 schema
    // 完整 parse 一遍——空 summary/非法 contentHash 等形状错误在任何账（用量
    // 事件、证据行）落库之前拒绝，不留无证据对应的孤儿用量事件。
    parseWorkflowEvidence({
      kind: 'source',
      summary: input.summary,
      ...(input.uri !== undefined ? { uri: input.uri } : {}),
      ...(input.contentHash !== undefined ? { contentHash: input.contentHash } : {}),
      sourceBytes: input.bytes,
    });
    const spec = loadResearchSpec(db, input.taskId, deps.config);
    const budgets = budgetsFor(spec);
    // 准入校验先行（评审 I2）：recordSourceUsage 对未准入 sourceId 抛
    // E_REQUEST_INVALID 且不落任何账——先于证据落库，未准入来源不得在证据面
    // 留下无门记录；随后证据仍先于停车判定落库（预算超限收口时事实保留）。
    await budgets.recordSourceUsage({
      taskId: input.taskId,
      sourceId: input.sourceId,
      bytes: input.bytes,
      session,
    });
    const evidence = appendResearchSource(
      db,
      input.taskId,
      {
        summary: input.summary,
        ...(input.uri !== undefined ? { uri: input.uri } : {}),
        ...(input.contentHash !== undefined ? { contentHash: input.contentHash } : {}),
        sourceBytes: input.bytes,
      },
      session,
    );
    const usage = budgets.isBudgetExceeded(input.taskId);
    const parkReason = sourceSideParkReason(usage);
    if (parkReason !== null) {
      parkForBudget(session, input.taskId, {
        kind: 'source',
        sourceId: input.sourceId,
        reason: parkReason,
        usage: { sourceDispatches: usage.sourceDispatches, bytesUsed: usage.bytesUsed, wallSecondsUsed: usage.wallSecondsUsed },
      });
      return { status: 'PARKED', evidenceId: evidence.evidenceId, usage };
    }
    return { status: 'RECORDED', evidenceId: evidence.evidenceId, usage };
  }

  async function recordSourceProgress(
    session: string,
    input: { readonly taskId: string; readonly sourceId: string; readonly bytes: number },
  ): Promise<{ readonly status: 'CHECKPOINT' | 'PARKED'; readonly usage: BudgetUsage }> {
    requireResearchTask(db, input.taskId);
    requireWorkflowStatus(db, input.taskId, ['COLLECTING', 'PARKED'], '来源进度检查点');
    const spec = loadResearchSpec(db, input.taskId, deps.config);
    const budgets = budgetsFor(spec);
    // 每次调用即一个进度检查点（append-only 用量事件，含累计字节数）；
    // 持续输出的来源在此处被截停：超限即收口 PARKED，已完成证据保留。
    await budgets.recordSourceUsage({
      taskId: input.taskId,
      sourceId: input.sourceId,
      bytes: input.bytes,
      session,
    });
    const usage = budgets.isBudgetExceeded(input.taskId);
    const parkReason = sourceSideParkReason(usage);
    if (parkReason !== null) {
      parkForBudget(session, input.taskId, {
        kind: 'source',
        sourceId: input.sourceId,
        reason: parkReason,
        usage: { sourceDispatches: usage.sourceDispatches, bytesUsed: usage.bytesUsed, wallSecondsUsed: usage.wallSecondsUsed },
      });
      return { status: 'PARKED', usage };
    }
    return { status: 'CHECKPOINT', usage };
  }

  async function stopSource(
    session: string,
    input: { readonly taskId: string; readonly sourceId: string; readonly reason: 'source_timeout' | 'source_stalled'; readonly note?: string | undefined },
  ): Promise<{ readonly status: 'PARKED'; readonly dispatchId: string | null; readonly transition: WorkflowTransitionResult }> {
    requireResearchTask(db, input.taskId);
    // 受理 COLLECTING 与 PARKED（照实验侧 stopRun 已裁定先例——P2.2 评审 Minor C：
    // 扩受理而非三步恢复）：recordSourceProgress 超限 parkForBudget 不停 worker，
    // PARKED 后 stopSource 被拒会让采集进程无法停止；已在 PARKED 时收口幂等跳过。
    requireWorkflowStatus(db, input.taskId, ['COLLECTING', 'PARKED'], '来源停止');
    // 按 sourceId 定位该来源最近一次成功派发的 dispatchId（评审 I3）：
    // 多来源在飞时全局最近一条 dispatched 属于别的来源——不筛选会把 workerStop
    // 静默跳过、回执 dispatchId:null 失真。
    const rows = db
      .prepare(
        `SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC`,
      )
      .all(input.taskId, RESEARCH_EVENT_TYPES.sourceDispatched);
    let dispatchId: string | null = null;
    for (const eventRow of rows) {
      try {
        const payload = JSON.parse(String(eventRow.payload_json)) as { sourceId?: unknown; dispatchId?: unknown };
        if (payload.sourceId === input.sourceId && typeof payload.dispatchId === 'string') {
          dispatchId = payload.dispatchId;
        }
      } catch {
        // 损坏行跳过：以可解析账本里该来源最近一次派发为准。
      }
    }
    let stopError: string | null = null;
    if (dispatchId !== null) {
      // 尽力取消：外部停止失败不阻断收口（停止事实以事件+UNCERTAIN/FAILED 回执为准）。
      try {
        await withStepTimeout(deps.orca.workerStop(dispatchId), stepTimeoutMs, 'research_source_stop');
      } catch (err) {
        stopError = errorMessage(err);
      }
    }
    recordEvent(db, input.taskId, RESEARCH_EVENT_TYPES.sourceStopped, session, {
      sourceId: input.sourceId,
      dispatchId,
      reason: input.reason,
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(stopError !== null ? { stopError } : {}),
    });
    const transition = parkForBudget(session, input.taskId, {
      kind: 'source',
      sourceId: input.sourceId,
      reason: input.reason,
      ...(stopError !== null ? { stopError } : {}),
    });
    return { status: 'PARKED', dispatchId, transition };
  }

  function beginAnalysis(session: string, taskId: string): WorkflowTransitionResult {
    requireResearchTask(db, taskId);
    return applyWorkflowTransition(db, taskId, 'advance', { actor: session });
  }

  function submitForDecisionReview(session: string, taskId: string): WorkflowTransitionResult {
    requireResearchTask(db, taskId);
    return applyWorkflowTransition(db, taskId, 'advance', { actor: session });
  }

  function concludeDecisionReview(
    session: string,
    input: { readonly taskId: string; readonly accept: boolean },
  ): WorkflowTransitionResult {
    requireResearchTask(db, input.taskId);
    // 接受门槛（现行 decision 证据/豁免）在 applyWorkflowTransition 内裁决；
    // 拒绝退回 ANALYZING。研究终态不经 MERGED、不调 confirmMerge。
    return applyWorkflowTransition(db, input.taskId, input.accept ? 'review_accept' : 'review_reject', {
      actor: session,
    });
  }

  function cancelResearch(session: string, taskId: string): WorkflowTransitionResult {
    requireResearchTask(db, taskId);
    // 工作流 cancel 联动任务状态机（P1.2 收口双层取消窗口）。
    return applyWorkflowTransition(db, taskId, 'cancel', { actor: session });
  }

  function resumeResearch(session: string, taskId: string): WorkflowTransitionResult {
    requireResearchTask(db, taskId);
    return applyWorkflowTransition(db, taskId, 'resume', { actor: session });
  }

  return {
    declareResearch,
    claimResearch,
    dispatchSource,
    completeSource,
    recordSourceProgress,
    stopSource,
    beginAnalysis,
    recordAnalysis: (session, taskId, note) =>
      recordResearchAnalysis({ db, config: deps.config }, taskId, note, session),
    recordReport: (session, taskId, input) =>
      recordResearchReport({ db, config: deps.config }, taskId, input, session),
    submitForDecisionReview,
    recordDecision: (session, taskId, input) => recordResearchDecision(db, taskId, input, session),
    concludeDecisionReview,
    cancelResearch,
    resumeResearch,
  };
}

// ---------------------------------------------------------------------------
// api.ts 接线（研究 declare/claim/cancel 的处理入口；鉴权/幂等由信封处理）
// ---------------------------------------------------------------------------

const researchClaimPayloadSchema = z.strictObject({
  taskId: z.string().min(1),
  retryOf: z.string().min(1).optional(),
});

const researchCancelPayloadSchema = z.strictObject({
  taskId: z.string().min(1),
});

function buildService(deps: ResearchHandlersDeps, ctx: ActionContext): ResearchService {
  return createResearchService({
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
  });
}

export function createResearchDeclareHandler(deps: ResearchHandlersDeps): ActionHandler {
  return async (ctx: ActionContext) =>
    buildService(deps, ctx).declareResearch({
      spec: ctx.payload,
      session: ctx.token.capabilityId,
    });
}

export function createResearchClaimHandler(deps: ResearchHandlersDeps): ActionHandler {
  return async (ctx: ActionContext) => {
    const parsed = researchClaimPayloadSchema.safeParse(ctx.payload);
    if (!parsed.success) {
      throw new GovError('E_REQUEST_INVALID', `payload 校验失败(claim): ${formatZodIssues(parsed.error)}`);
    }
    return buildService(deps, ctx).claimResearch(ctx.token.capabilityId, {
      taskId: parsed.data.taskId,
      ...(parsed.data.retryOf !== undefined ? { retryOf: parsed.data.retryOf } : {}),
    });
  };
}

export function createResearchCancelHandler(deps: ResearchHandlersDeps): ActionHandler {
  return async (ctx: ActionContext) => {
    const parsed = researchCancelPayloadSchema.safeParse(ctx.payload);
    if (!parsed.success) {
      throw new GovError('E_REQUEST_INVALID', `payload 校验失败(cancel): ${formatZodIssues(parsed.error)}`);
    }
    return buildService(deps, ctx).cancelResearch(ctx.token.capabilityId, parsed.data.taskId);
  };
}
