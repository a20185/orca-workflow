/**
 * 对照实验流程（P2.2）：experiment 任务的设计锁定/运行/评测/裁定循环服务。
 *
 * 运行边界（对应简报 Outputs/Accept rule）：
 * - declare/claim 实验处理入口：declareExperiment 校验 experiment 任务书后走
 *   既有 declareTask；claimExperiment 先驱动工作流 start（DECLARED→
 *   DESIGN_REVIEW）再走既有认领（runRoot 路径）——start 前置的重试不卡死
 *   语义与研究侧同型（P2.1 设计决策 2）。
 * - 实验设计锁定：lockDesign 只在 DESIGN_REVIEW 受理一次（幂等重放仅限逐字
 *   相同）；锁定内容＝任务书冻结面（基线 baseline、指标 metrics）＋变量矩阵
 *   （primaryVariable + 臂取值）、固定输入、样本策略与停止规则。运行中（RUNNING
 *   起）与终审退回后再锁定均拒绝——设计变更只能取消后以新任务声明。「一次只
 *   改一个主要变量」由设计形状结构性承载：臂只携带 (armId, isBaseline, value)，
 *   value 是 primaryVariable 的取值，固定输入是全设计共享的单列表——多变项
 *   漂移在该形状下不可表达（服务层再校验唯一基线与臂名唯一）。
 * - 运行派发必经 beforeRun 预算入口：BudgetCountLimits 由任务书解析后设置
 *   （maxRuns→派发上限、maxRunSeconds→单次运行截止、maxConcurrentRuns→并发
 *   等待门），不留默认值；超额回执按 usage 区分账本语义——已准入运行超限后
 *   的重复准入同样返回 parked（P0.3 评审 Minor 1 的 run 侧接线），
 *   usage.runDispatches>0 即「曾有准入」。并发满载是 E_BUDGET_EXCEEDED 等待
 *   信号（不改状态），与预算耗尽的 PARKED 收口分开。
 * - 停在检查点或超时：运行启动复用 withStepTimeout 与 operations 回执（幂等键
 *   experiment:<taskId>:run:<runId>:<n>，UNCERTAIN 语义沿用 operation-show/
 *   resume 恢复面——recovery.parseLinkage 的 experiment: 前缀接线与本任务同落）；
 *   运行持续输出经 recordRunProgress 检查点逐步落账，超限即停；单个运行卡住经
 *   stopRun/派发超时停止。三条路径都保留已完成证据（证据只增不改）并按
 *   budget_exhausted→PARKED 收口，不无限等待下一次派发。
 * - 评测与实现分离：evaluateRuns 只把冻结设计与运行回执的只读投影交给注入的
 *   JudgePort（评测通道 stageChannels['judge'] 与执行通道相同即拒）；评分以
 *   metric 证据只增落账、可重算复核（judge.ts 契约面）。
 * - 工作流迁移只经 applyWorkflowTransition（P1.2 六态机唯一真源）；实验终态
 *   DECIDED 不走 MERGED、不调 confirmMerge；采用（adopt）后转工程由编排层以
 *   新工程任务承接（本服务不自动创建）；阴性结论（reject）与失败/中止运行
 *   回执照常落证据，不静默丢弃。
 *
 * 本模块与 services/ 全目录同规禁止 import node:child_process；外部动作只经
 * 注入端口（OrcaMessagingPort.workerStop 等），单测以假端口逐段脚本化。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { GovConfig } from '../config.ts';
import { formatZodIssues, GovError } from '../domain/errors.ts';
import { normalizeAgentRole } from '../domain/task-spec.ts';
import { parseWorkflowEvidence } from '../domain/evidence.ts';
import type { WorkerStartReceipt } from '../adapters/orca.ts';
import {
  asRunOrientedSpec,
  parseTaskSpecAny,
  workTypeOf,
  type ExperimentSpec,
} from '../domain/workflow-spec.ts';
import { beginOperation, canonicalRequestHash, finalizeOperation } from '../operations.ts';
import type { ActionContext, ActionHandler } from '../api.ts';
import { declareTask, loadDeclaredSpecAny, readTaskWorkType } from './tasks.ts';
import { createClaimService, type ClaimInput, type ClaimResult } from './claims.ts';
import {
  createBudgetsService,
  type BudgetAdmission,
  type BudgetCountLimits,
  type BudgetUsage,
} from './budgets.ts';
import {
  appendWorkflowEvidence,
  applyWorkflowTransition,
  listWorkflowEvidence,
  readWorkflowStatus,
  type WorkflowTransitionResult,
} from './workflow-state.ts';
import { resolveStageAgentLaunch } from './model-channels.ts';
import { withStepTimeout } from './submissions.ts';
import { recordTaskEvent, sha256Hex } from './submissions.ts';
import {
  isUncertainOutcome,
  isWorkerStartReady,
  type EnvPort,
  type JjPort,
  type OrcaMessagingPort,
  type TrustProvision,
} from './ports.ts';
import type { ConcurrencyLimits } from './budgets.ts';
import {
  collectJudgeRuns,
  JUDGE_ALLOWED_STATUSES,
  recordJudgeResults,
  validateJudgeOutput,
  type JudgePort,
} from './judge.ts';

/** 实验生命周期审计事件（events 表自由 type；尝试计数真源）。 */
export const EXPERIMENT_EVENT_TYPES = {
  designLocked: 'experiment_design_locked',
  runDispatched: 'experiment_run_dispatched',
  runFailed: 'experiment_run_failed',
  runStopped: 'experiment_run_stopped',
  decisionRecorded: 'experiment_decision_recorded',
  reportRecorded: 'experiment_report_recorded',
} as const;

/** 运行派发的阶段名（operations.current_step 与回执 stage）。 */
const RUN_STAGE = 'run-start';

/**
 * 运行侧操作的停车理由：字节、任务墙钟与超时是运行侧事实。run_dispatch_limit
 * 是派发准入的门槛（beforeRun 已裁决），完成记录不因「额度已满」被拒——已准入
 * 运行的迟到产出仍要落账；source 侧理由与 experiment 任务无关
 * （experimentCountLimits 的 source 上限是 0 值失败关闭，compute 的 0×0 维度
 * 不计理由，此处再滤一层作双保险）。
 */
const RUN_SIDE_PARK_REASONS: ReadonlySet<string> = new Set(['evidence_bytes', 'task_wall_seconds', 'run_timeout']);

function runSideParkReason(usage: BudgetUsage): string | null {
  return usage.reasons.find((reason) => RUN_SIDE_PARK_REASONS.has(reason)) ?? null;
}

/**
 * 实验任务的派生预算上限（约束 4：任务书解析后设置，不留默认值）：maxRuns 直接
 * 成为运行派发上限，maxRunSeconds 成为单次运行截止（worker 令牌期限由 claims
 * 按 P1.1 口径取 min(maxWallSeconds, 配置上限)），maxConcurrentRuns 成为并发
 * 等待门；实验任务没有 source 派发，取 0（fail-closed——一旦出现 source 派发
 * 即计理由拒绝，而不是静默放行某个缺省值）。
 */
export function experimentCountLimits(spec: ExperimentSpec): BudgetCountLimits {
  return {
    maxSourceDispatches: 0,
    maxRunDispatches: spec.budget.maxRuns,
    runTimeoutSeconds: spec.budget.maxRunSeconds,
    maxConcurrentRuns: spec.budget.maxConcurrentRuns,
  };
}

// ---------------------------------------------------------------------------
// 实验设计（锁定后冻结）
// ---------------------------------------------------------------------------

/**
 * 设计输入形状：臂只携带 primaryVariable 的取值——「一次只改一个主要变量」由
 * 形状结构性承载（固定输入全设计共享，臂与臂之间只有 value 一个自由度）。
 */
export const experimentDesignInputSchema = z.strictObject({
  primaryVariable: z.string().min(1),
  fixedInputs: z.array(z.string().min(1)).min(1),
  sampleStrategy: z.string().min(1),
  stoppingRule: z.string().min(1),
  arms: z
    .array(
      z.strictObject({
        armId: z.string().min(1),
        isBaseline: z.boolean(),
        value: z.string().min(1),
      }),
    )
    .min(2),
});

export type ExperimentDesignInput = z.infer<typeof experimentDesignInputSchema>;

/** 锁定后的设计（任务书冻结面 + 设计输入的合成快照；锁定事件是真源）。 */
export interface LockedExperimentDesign {
  readonly baseline: string;
  readonly metrics: readonly string[];
  readonly primaryVariable: string;
  readonly fixedInputs: readonly string[];
  readonly sampleStrategy: string;
  readonly stoppingRule: string;
  readonly arms: readonly {
    readonly armId: string;
    readonly isBaseline: boolean;
    readonly value: string;
  }[];
}

export interface DesignLockReceipt {
  readonly taskId: string;
  readonly design: LockedExperimentDesign;
  readonly artifactPath: string;
  readonly replay: boolean;
}

const lockedDesignSchema = z.strictObject({
  baseline: z.string().min(1),
  metrics: z.array(z.string().min(1)).min(1),
  primaryVariable: z.string().min(1),
  fixedInputs: z.array(z.string().min(1)).min(1),
  sampleStrategy: z.string().min(1),
  stoppingRule: z.string().min(1),
  arms: z
    .array(
      z.strictObject({
        armId: z.string().min(1),
        isBaseline: z.boolean(),
        value: z.string().min(1),
      }),
    )
    .min(2),
});

function validateDesignArms(design: ExperimentDesignInput): void {
  const baselines = design.arms.filter((arm) => arm.isBaseline);
  if (baselines.length !== 1) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `设计必须恰好含一个基线臂(现行 ${baselines.length} 个): ${baselines.map((a) => a.armId).join(',') || '无'}`,
    );
  }
  const seen = new Set<string>();
  for (const arm of design.arms) {
    if (seen.has(arm.armId)) {
      throw new GovError('E_REQUEST_INVALID', `设计臂 armId 重复: ${arm.armId}`);
    }
    seen.add(arm.armId);
  }
}

function lockEventPayload(db: DatabaseSync, taskId: string): { design: unknown } | null {
  const row = db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq DESC LIMIT 1')
    .get(taskId, EXPERIMENT_EVENT_TYPES.designLocked);
  if (row === undefined) {
    return null;
  }
  try {
    const payload = JSON.parse(String(row.payload_json)) as { design?: unknown };
    return payload.design === undefined ? null : { design: payload.design };
  } catch {
    return null;
  }
}

/** 锁定设计读取（未锁定抛 E_REQUEST_INVALID；载荷漂移按未锁定拒绝）。 */
export function loadExperimentDesign(db: DatabaseSync, taskId: string): LockedExperimentDesign {
  const payload = lockEventPayload(db, taskId);
  if (payload === null) {
    throw new GovError('E_REQUEST_INVALID', `实验设计未锁定(先在 DESIGN_REVIEW 锁定设计): ${taskId}`);
  }
  const parsed = lockedDesignSchema.safeParse(payload.design);
  if (!parsed.success) {
    throw new GovError('E_REQUEST_INVALID', `锁定设计载荷漂移(以声明新任务收口): ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// 步骤回执账本（复用 operations 回执，键形 experiment:<taskId>:run:<id>:<n>）
// ---------------------------------------------------------------------------

interface RunLedger {
  begin(refs: Record<string, unknown>): string;
  confirm(operationId: string, refs: Record<string, unknown>): void;
  fail(operationId: string, code: string, message: string): void;
  uncertain(operationId: string, message: string): void;
}

function createRunLedger(db: DatabaseSync, taskId: string, runId: string, attempt: number): RunLedger {
  const requestId = `experiment:${taskId}:run:${runId}:${attempt}`;
  return {
    begin(refs) {
      const requestHash = canonicalRequestHash(requestId, 'experiment-run', refs);
      const result = beginOperation(db, { requestId, requestHash, kind: 'experiment-run' });
      if (result.type !== 'start') {
        throw new GovError('E_REQUEST_INVALID', `步骤账本 ${requestId} 非新开(${result.type})`);
      }
      // 启动前把 refs（含明文 armId）落 external_refs_json（codex-loop iter1）：
      // requestHash 只可验不可逆，UNCERTAIN 后收养面（recovery）要靠明文臂归属
      // 补写 adopted 事件，否则 collectJudgeRuns 的臂间切片永久丢该运行。
      db.prepare('UPDATE operations SET external_refs_json = ? WHERE operation_id = ?').run(
        JSON.stringify(refs),
        result.operationId,
      );
      db.prepare('UPDATE operations SET current_step = ? WHERE operation_id = ?').run(RUN_STAGE, result.operationId);
      return result.operationId;
    },
    confirm(operationId, refs) {
      finalizeOperation(db, operationId, 'CONFIRMED', {
        httpStatus: 200,
        body: { ok: true, stage: RUN_STAGE, refs },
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

function requireExperimentTask(db: DatabaseSync, taskId: string): void {
  if (readTaskWorkType(db, taskId) !== 'experiment') {
    throw new GovError('E_REQUEST_INVALID', `实验流程只适用 experiment 任务: ${taskId}`);
  }
}

function loadExperimentSpec(db: DatabaseSync, taskId: string, config: GovConfig): ExperimentSpec {
  const specAny = loadDeclaredSpecAny(db, taskId, config);
  if (workTypeOf(specAny) !== 'experiment') {
    throw new GovError('E_REQUEST_INVALID', `实验流程只适用 experiment 任务书: ${taskId}`);
  }
  return asRunOrientedSpec(specAny) as ExperimentSpec;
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
 * 该运行的既往派发尝试数：成功（dispatched）、确定失败（failed）与超时/
 * 停止（stopped，含 UNCERTAIN 结局）都算——尝试数取这些事件携带的 attempt
 * 最大值而非行数：同一次尝试可能落多条收尾事件（挂起 stopped + 恢复面收养
 * 的 adopted dispatched），按行计数会重复计账使重派跳号（P2.1 评审 I1 的
 * 口径在此基础上的修正）。崩溃窗口（账本已 begin、事件未落）不计入，仍走
 * operation-resume 人工恢复面。
 */
function countRunAttempts(db: DatabaseSync, taskId: string, runId: string): number {
  const types = [
    EXPERIMENT_EVENT_TYPES.runDispatched,
    EXPERIMENT_EVENT_TYPES.runFailed,
    EXPERIMENT_EVENT_TYPES.runStopped,
  ];
  const rows = db
    .prepare(
      `SELECT payload_json FROM events WHERE task_id = ? AND type IN (${types.map(() => '?').join(',')}) ORDER BY seq ASC`,
    )
    .all(taskId, ...types);
  let maxAttempt = 0;
  for (const eventRow of rows) {
    try {
      const payload = JSON.parse(String(eventRow.payload_json)) as { runId?: unknown; attempt?: unknown };
      if (payload.runId === runId && typeof payload.attempt === 'number') {
        maxAttempt = Math.max(maxAttempt, payload.attempt);
      }
    } catch {
      // 损坏行不计入：尝试数以可解析账本为准。
    }
  }
  return maxAttempt;
}

/**
 * 该 runId 的在飞派发（重复派发幂等门，codex-loop iter1 HIGH）：最近一次成功
 * 派发（dispatched 事件带 dispatchId）之后，同 attempt 未出现失败/停止收尾——
 * 此时同 runId 重复派发不得 attempt+1 再起 worker（replay 准入不耗配额，双
 * worker 会静默双跑）。stopRun 的 stopped 事件不带 attempt 号，但它停止的
 * 必然是该运行最近一次成功派发，无 attempt 即按「终止当前在飞」处理。
 */
function findInFlightRunAttempt(
  db: DatabaseSync,
  taskId: string,
  runId: string,
): { readonly attempt: number; readonly dispatchId: string; readonly armId: string | null } | null {
  const types = [
    EXPERIMENT_EVENT_TYPES.runDispatched,
    EXPERIMENT_EVENT_TYPES.runFailed,
    EXPERIMENT_EVENT_TYPES.runStopped,
  ];
  const rows = db
    .prepare(
      `SELECT type, payload_json FROM events WHERE task_id = ? AND type IN (${types.map(() => '?').join(',')}) ORDER BY seq ASC`,
    )
    .all(taskId, ...types);
  let inFlight: { readonly attempt: number; readonly dispatchId: string; readonly armId: string | null } | null = null;
  for (const eventRow of rows) {
    try {
      const payload = JSON.parse(String(eventRow.payload_json)) as {
        runId?: unknown;
        attempt?: unknown;
        dispatchId?: unknown;
        armId?: unknown;
      };
      if (payload.runId !== runId) {
        continue;
      }
      if (String(eventRow.type) === EXPERIMENT_EVENT_TYPES.runDispatched && typeof payload.dispatchId === 'string') {
        inFlight = {
          attempt: typeof payload.attempt === 'number' ? payload.attempt : 0,
          dispatchId: payload.dispatchId,
          armId: typeof payload.armId === 'string' ? payload.armId : null,
        };
        continue;
      }
      // failed/stopped 收尾：带 attempt 号的按号核对；无号（stopRun 路径）终止当前在飞。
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

/**
 * 在飞清零门的扫描面：已成功派发、且既无现行 run-receipt 又未被 failed/stopped
 * 结算的 runId 集合（用户终批 2026-11-22：缺考不进总分也不拦收尾→加在飞清零门）。
 * 已停止/确定失败而无回执的运行是「缺考」——judge 分母按 P3.2 投影口径不计，
 * 也不拦收尾；只有真正在飞（结果仍未落定）的运行阻止推进。
 *
 * 扫描面 = dispatched 事件集 ∪ 运行启动账本未终局行集 − 回执结算集（终批复核
 * 门漏口 HIGH）：runDispatched 事件在 workerStart 回执返回后才落账，worker 已
 * 启动、回执暂停返回（进程暂停/快照窗口）期间该事件尚不存在——单扫事件会把
 * 派发准入与推进检查之间撕开漏口：推进至 DECIDED 后回执恢复、派发成功，运行
 * 结果被终态 completeRun 拒收。启动账本（createRunLedger.begin 在 workerStart
 * 之前落的 experiment:<taskId>:run:<runId>:<attempt> 行）在窗口内已是未终局
 * 事实，并入扫描面封口；派发成功（CONFIRMED + dispatched 事件）或确定失败/
 * 超时收口（FAILED/UNCERTAIN + failed/stopped 事件，与账本终局同步落）后退出。
 */
function listInFlightRunIds(db: DatabaseSync, taskId: string): readonly string[] {
  const rows = db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ?')
    .all(taskId, EXPERIMENT_EVENT_TYPES.runDispatched);
  const dispatchedRunIds = new Set<string>();
  for (const eventRow of rows) {
    try {
      const payload = JSON.parse(String(eventRow.payload_json)) as { runId?: unknown };
      if (typeof payload.runId === 'string') {
        dispatchedRunIds.add(payload.runId);
      }
    } catch {
      // 损坏行跳过：以可解析账本为准。
    }
  }
  const requestIdPrefix = `experiment:${taskId}:run:`;
  const startRows = db
    .prepare(
      `SELECT request_id, external_refs_json FROM operations
        WHERE kind = 'experiment-run' AND status IN ('IN_FLIGHT', 'PREPARED')`,
    )
    .all() as Array<{ request_id: unknown; external_refs_json: unknown }>;
  const ledgerRunIds = new Set<string>();
  for (const row of startRows) {
    const requestId = String(row.request_id ?? '');
    if (!requestId.startsWith(requestIdPrefix)) {
      continue;
    }
    // runId 以启动时落的明文 refs 为准（与 recovery 收养面同源）；refs 损坏/缺失
    // 时按 requestId 形状退化解析（尾段 <runId>:<attempt>，attempt 为纯数字）。
    let runId: string | null = null;
    try {
      const refs = JSON.parse(String(row.external_refs_json)) as { runId?: unknown };
      if (typeof refs.runId === 'string') {
        runId = refs.runId;
      }
    } catch {
      // 落到 requestId 退化解析。
    }
    if (runId === null) {
      const rest = requestId.slice(requestIdPrefix.length);
      const lastColon = rest.lastIndexOf(':');
      runId = lastColon > 0 ? rest.slice(0, lastColon) : rest;
    }
    if (runId.length > 0) {
      ledgerRunIds.add(runId);
    }
  }
  const receiptRunIds = new Set(
    listWorkflowEvidence(db, taskId)
      .current.filter((row) => row.kind === 'run-receipt')
      .map((row) => (row.record as { runId?: unknown }).runId)
      .filter((runId): runId is string => typeof runId === 'string'),
  );
  const candidateRunIds = new Set<string>([...dispatchedRunIds, ...ledgerRunIds]);
  const inFlight: string[] = [];
  for (const runId of candidateRunIds) {
    // 回执结算集先行扣除；账本未终局行本身即在飞事实（failed/stopped 结算事件
    // 与账本终局同步落，未终局行不可能已有结算事件，无须再过事件在飞判定）；
    // 纯 dispatched 来源沿用事件流在飞判定（缺考口径不变）。
    if (receiptRunIds.has(runId)) {
      continue;
    }
    if (ledgerRunIds.has(runId) || findInFlightRunAttempt(db, taskId, runId) !== null) {
      inFlight.push(runId);
    }
  }
  return inFlight;
}

/** 在飞清零门：存在已派发/派发中未终局的运行即拒绝推进（不改任何状态）。 */
function assertNoInFlightRuns(db: DatabaseSync, taskId: string, what: string): void {
  const inFlight = listInFlightRunIds(db, taskId);
  if (inFlight.length > 0) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `${what}存在已派发/派发中未终局的运行(在飞 ${inFlight.join(',')})：先 completeRun 落回执或 stopRun 结算后再推进: ${taskId}`,
    );
  }
}

// ---------------------------------------------------------------------------
// 服务
// ---------------------------------------------------------------------------

export interface ExperimentHandlersDeps {
  readonly config: GovConfig;
  /** workerStop（运行停止）在消息扩展端口上；生产适配器结构性满足。 */
  readonly orca: OrcaMessagingPort;
  readonly jj: JjPort;
  readonly env: EnvPort;
  /** 独立评测端口（评测与实现分离）：缺省时 evaluateRuns 明确失败关闭。 */
  readonly judge?: JudgePort | undefined;
  readonly trustProvision?: TrustProvision | undefined;
  readonly stepTimeoutMs?: number | undefined;
  readonly concurrency?: ConcurrencyLimits | undefined;
  readonly workerTokenTtlCapSeconds?: number | undefined;
}

export interface ExperimentServiceDeps extends ExperimentHandlersDeps {
  readonly db: DatabaseSync;
  /** 时钟注入（单测控制任务墙钟/运行截止）；缺省真实时间。 */
  readonly now?: (() => Date) | undefined;
}

export type RunDispatchResult =
  | {
      readonly status: 'DISPATCHED';
      readonly runId: string;
      readonly armId: string;
      readonly dispatchId: string;
      readonly terminalHandle: string | null;
      readonly admission: BudgetAdmission;
      /** true = 同 runId 在飞派发的幂等回放（未新起 worker，codex-loop iter1）。 */
      readonly replay: boolean;
    }
  | {
      /** 预算拒绝（含已准入运行超限后的重复准入）：工作流已按 budget_exhausted 收口 PARKED。 */
      readonly status: 'PARKED';
      readonly runId: string;
      readonly admission: BudgetAdmission;
      readonly transition: WorkflowTransitionResult;
    }
  | {
      /** 派发超时（外部结果不确定）：账本 UNCERTAIN，工作流已 PARKED，不无限等待。 */
      readonly status: 'PARKED';
      readonly runId: string;
      readonly reason: 'run_start_timeout';
      readonly message: string;
      readonly transition: WorkflowTransitionResult;
    }
  | {
      /** 确定失败（可换 attempt 重派，不 park）。 */
      readonly status: 'FAILED';
      readonly runId: string;
      readonly code: string;
      readonly message: string;
    };

export interface ExperimentService {
  declareExperiment(input: { readonly spec: unknown; readonly session: string }): Promise<{ readonly taskId: string; readonly specHash: string; readonly orcaTaskId: string; readonly workType: 'experiment' }>;
  claimExperiment(coordinatorSession: string, input: ClaimInput): Promise<ClaimResult & { readonly workflow: { readonly status: string } }>;
  lockDesign(session: string, taskId: string, input: unknown): DesignLockReceipt;
  beginRuns(session: string, taskId: string): WorkflowTransitionResult;
  dispatchRun(session: string, input: { readonly taskId: string; readonly runId: string; readonly armId: string }): Promise<RunDispatchResult>;
  recordRunProgress(session: string, input: { readonly taskId: string; readonly runId: string; readonly bytes: number }): Promise<{ readonly status: 'CHECKPOINT' | 'PARKED'; readonly usage: BudgetUsage }>;
  completeRun(session: string, input: {
    readonly taskId: string;
    readonly runId: string;
    readonly summary: string;
    readonly outcome: 'completed' | 'failed' | 'aborted';
    readonly exitCode?: number | undefined;
    readonly contentHash?: string | undefined;
    readonly bytes: number;
  }): Promise<{ readonly status: 'RECORDED' | 'PARKED'; readonly evidenceId: string; readonly usage: BudgetUsage; readonly replay: boolean }>;
  stopRun(session: string, input: { readonly taskId: string; readonly runId: string; readonly reason: 'run_timeout' | 'run_stalled'; readonly note?: string | undefined }): Promise<{ readonly status: 'PARKED'; readonly dispatchId: string | null; readonly transition: WorkflowTransitionResult }>;
  beginEvaluation(session: string, taskId: string): WorkflowTransitionResult;
  evaluateRuns(session: string, input: { readonly taskId: string }): Promise<import('./judge.ts').JudgeRecordReceipt>;
  recordReport(session: string, taskId: string, input: { readonly markdown: string }): { readonly taskId: string; readonly artifactPath: string; readonly bytes: number; readonly contentHash: string };
  submitForReportReview(session: string, taskId: string): WorkflowTransitionResult;
  recordDecision(session: string, taskId: string, input: { readonly outcome: string; readonly rationale: string; readonly decidedBy?: string | undefined }): { readonly taskId: string; readonly outcome: 'adopt' | 'reject' | 'shelve'; readonly evidenceId: string };
  concludeReportReview(session: string, input: { readonly taskId: string; readonly verdict: 'accept' | 'reject' | 'rerun' | 'park' }): WorkflowTransitionResult;
  cancelExperiment(session: string, taskId: string): WorkflowTransitionResult;
  resumeExperiment(session: string, taskId: string): WorkflowTransitionResult;
}

/** 实验决定三值：adopt=采用（编排层新建工程任务承接）；阴性结论与搁置照留。 */
export const EXPERIMENT_DECISION_OUTCOMES = ['adopt', 'reject', 'shelve'] as const;
export type ExperimentDecisionOutcome = (typeof EXPERIMENT_DECISION_OUTCOMES)[number];

export function createExperimentService(deps: ExperimentServiceDeps): ExperimentService {
  const db = deps.db;
  const stepTimeoutMs = deps.stepTimeoutMs ?? 25_000;

  function budgetsFor(spec: ExperimentSpec): ReturnType<typeof createBudgetsService> {
    return createBudgetsService({
      db,
      config: deps.config,
      limits: experimentCountLimits(spec),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    });
  }

  /** 预算收口：进行态走 budget_exhausted→PARKED；已在 PARKED 则幂等跳过。 */
  function parkForBudget(
    session: string,
    taskId: string,
    detail: Record<string, unknown>,
  ): WorkflowTransitionResult {
    const { status } = readWorkflowStatus(db, taskId);
    if (status === 'PARKED') {
      return { workType: 'experiment', from: 'PARKED', to: 'PARKED', eventSeq: -1 };
    }
    return applyWorkflowTransition(db, taskId, 'budget_exhausted', { actor: session, payload: detail });
  }

  async function declareExperiment(input: { readonly spec: unknown; readonly session: string }) {
    const spec = parseTaskSpecAny(input.spec, deps.config);
    if (workTypeOf(spec) !== 'experiment') {
      throw new GovError('E_REQUEST_INVALID', `实验声明入口只接受 experiment 任务书: ${spec.taskId}`);
    }
    const result = await declareTask(
      { db, config: deps.config, orca: deps.orca },
      { spec: input.spec, session: input.session },
    );
    return { ...result, workType: 'experiment' as const };
  }

  async function claimExperiment(coordinatorSession: string, input: ClaimInput) {
    requireExperimentTask(db, input.taskId);
    // start 先于认领（研究侧同型）：认领确定失败后重试不被已翻转的工作流状态
    // 卡死；工作流先行进入 DESIGN_REVIEW 表达「设计评审已随认领开始」。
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
    if (result.workType !== 'experiment') {
      throw new GovError('E_REQUEST_INVALID', `认领结果不是 experiment 分支(内部不变量破坏): ${input.taskId}`);
    }
    return { ...result, workflow: { status: readWorkflowStatus(db, input.taskId).status } };
  }

  function lockDesign(session: string, taskId: string, input: unknown): DesignLockReceipt {
    requireExperimentTask(db, taskId);
    requireWorkflowStatus(db, taskId, ['DESIGN_REVIEW'], '实验设计锁定');
    const spec = loadExperimentSpec(db, taskId, deps.config);
    const parsed = experimentDesignInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new GovError('E_REQUEST_INVALID', `实验设计输入校验失败: ${formatZodIssues(parsed.error)}`);
    }
    validateDesignArms(parsed.data);
    const design: LockedExperimentDesign = {
      baseline: spec.baseline,
      metrics: spec.metrics,
      primaryVariable: parsed.data.primaryVariable,
      fixedInputs: parsed.data.fixedInputs,
      sampleStrategy: parsed.data.sampleStrategy,
      stoppingRule: parsed.data.stoppingRule,
      arms: parsed.data.arms,
    };
    const prior = lockEventPayload(db, taskId);
    if (prior !== null) {
      const priorDesign = JSON.stringify(prior.design);
      const currentDesign = JSON.stringify(design);
      if (priorDesign === currentDesign) {
        return {
          taskId,
          design,
          artifactPath: join(spec.artifactRoot, 'experiment', 'design.json'),
          replay: true,
        };
      }
      throw new GovError(
        'E_REQUEST_INVALID',
        `实验设计已锁定，不得修改(声明后冻结：基线/变量矩阵/指标/样本策略/停止规则)；如需变更设计，取消本任务后以新任务声明: ${taskId}`,
      );
    }
    const designDir = join(spec.artifactRoot, 'experiment');
    mkdirSync(designDir, { recursive: true });
    const artifactPath = join(designDir, 'design.json');
    writeFileSync(artifactPath, JSON.stringify(design, null, 2), 'utf8');
    recordEvent(db, taskId, EXPERIMENT_EVENT_TYPES.designLocked, session, { design });
    return { taskId, design, artifactPath, replay: false };
  }

  function beginRuns(session: string, taskId: string): WorkflowTransitionResult {
    requireExperimentTask(db, taskId);
    // 运行前置门槛：设计未锁定不得进入运行（缺变量矩阵/停止规则的运行无法对照）。
    loadExperimentDesign(db, taskId);
    // 起始状态收窄（终批复核门漏口 MEDIUM）：advance 是三个实验入口共用的通用
    // 事件，不限来源状态时 RUNNING 下误调 beginRuns 会直接走出 RUNNING→
    // BENCHMARKING，绕开 beginEvaluation 的在飞清零门。选「按入口限合法起始
    // 状态」而非「在迁移边内嵌在飞检查」：状态机层（workflow-profiles.ts）是
    // 纯数据纯函数不触库，账本扫描属服务层；且 advance 的三个实验入口各对应
    // 唯一合法来源边（本入口 DESIGN_REVIEW→RUNNING），收窄即封口，beginEvaluation
    // 成为 RUNNING→BENCHMARKING 的唯一入口。resume 回 DESIGN_REVIEW 后重入运行
    // 走同边，不受影响。
    requireWorkflowStatus(db, taskId, ['DESIGN_REVIEW'], '实验开始运行');
    return applyWorkflowTransition(db, taskId, 'advance', { actor: session });
  }

  async function dispatchRun(
    session: string,
    input: { readonly taskId: string; readonly runId: string; readonly armId: string },
  ): Promise<RunDispatchResult> {
    requireExperimentTask(db, input.taskId);
    if (input.runId.length === 0) {
      throw new GovError('E_REQUEST_INVALID', '缺少必填参数: runId');
    }
    if (input.armId.length === 0) {
      throw new GovError('E_REQUEST_INVALID', '缺少必填参数: armId');
    }
    requireWorkflowStatus(db, input.taskId, ['RUNNING'], '实验运行派发');
    // 运行臂必须在锁定设计内：臂外派发＝运行中修改实验设计，拒绝。
    const design = loadExperimentDesign(db, input.taskId);
    const arm = design.arms.find((candidate) => candidate.armId === input.armId);
    if (arm === undefined) {
      throw new GovError(
        'E_REQUEST_INVALID',
        `运行臂不在锁定设计内(设计臂 ${design.arms.map((a) => a.armId).join('/')}): ${input.armId}`,
      );
    }
    const spec = loadExperimentSpec(db, input.taskId, deps.config);
    const budgets = budgetsFor(spec);
    // 并发满载（maxConcurrentRuns）在 beforeRun 内抛 E_BUDGET_EXCEEDED 等待信号：
    // 不改状态、不 park，原样上抛交编排层在飞运行结束后重试（与跨任务并发同口径）。
    // armId 随准入落 runAdmitted 账（codex-loop iter1：在飞派发的臂归属可查）。
    const admission = await budgets.beforeRun({
      taskId: input.taskId,
      runId: input.runId,
      session,
      armId: input.armId,
    });
    if (!admission.admitted) {
      // 超额收口（含「已准入运行超限后的重复准入」——admission.usage.runDispatches
      // > 0 表示该账本曾有准入；不得误读为「从未准入」）。
      const transition = parkForBudget(session, input.taskId, {
        kind: 'run',
        runId: input.runId,
        armId: input.armId,
        reason: admission.reason,
        usage: {
          runDispatches: admission.usage.runDispatches,
          bytesUsed: admission.usage.bytesUsed,
          wallSecondsUsed: admission.usage.wallSecondsUsed,
        },
      });
      return { status: 'PARKED', runId: input.runId, admission, transition };
    }

    // 重复派发幂等门（codex-loop iter1 HIGH）：replay 准入且存在非终局 attempt
    // 时，幂等返回该在飞派发（不新起 worker、不 attempt+1）；换臂重派拒绝。
    const inFlight = findInFlightRunAttempt(db, input.taskId, input.runId);
    if (inFlight !== null) {
      if (inFlight.armId !== null && inFlight.armId !== input.armId) {
        throw new GovError(
          'E_REQUEST_INVALID',
          `run ${input.runId} 在飞 attempt ${inFlight.attempt} 属臂 ${inFlight.armId}，换臂重派拒绝(先 stopRun/completeRun 收尾该运行): ${input.taskId}`,
        );
      }
      return {
        status: 'DISPATCHED',
        runId: input.runId,
        armId: input.armId,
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

    // 运行工作目录在 runRoot 之下（过程数据；收尾随 run-root 销毁/归档）。
    const runDir = join(spec.runRoot, 'runs', input.runId);
    mkdirSync(runDir, { recursive: true });
    const worktree = `path:${runDir}`;
    // 运行阶段通道：stageChannels['runner'] 存在则经 settings 注入（P1.3 面）；
    // 没有通道时用执行者角色的 agent 名，任务书没写执行者时是默认的 omp。这里只取
    // agent 名：运行启动不传模型和推理强度，研究和实验任务书写了这两项会在登记时
    // 被拒绝（task-spec.ts 的 assertAgentRoleUsable），到不了这里。通道生效时 agent
    // 会被换成通道自己的，所以 runner 阶段也算执行者的对应阶段：执行者点名的 agent 不是
    // opencode、claude、codex 之一又声明了这个通道，同样在登记时被拒绝。
    const launch = resolveStageAgentLaunch(
      deps.config,
      normalizeAgentRole(spec.agentPolicy, 'executor').agent,
      spec.stageChannels['runner'],
    );
    const agent = launch.agent;

    const attempt = countRunAttempts(db, input.taskId, input.runId) + 1;
    const ledger = createRunLedger(db, input.taskId, input.runId, attempt);
    const opId = ledger.begin({
      task: String(orcaTaskId),
      worktree,
      agent,
      ...(launch.receipt !== undefined ? { channel: launch.receipt } : {}),
      runId: input.runId,
      armId: input.armId,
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
        'experiment_run_start',
      );
      receipt = started.raw;
    } catch (err) {
      const message = errorMessage(err);
      if (isUncertainOutcome(err)) {
        // 卡住/超时：停在检查点——账本 UNCERTAIN（operation-resume 是唯一恢复面），
        // 已完成证据保留，工作流按 budget_exhausted→PARKED 收口，不无限等待。
        ledger.uncertain(opId, message);
        recordEvent(db, input.taskId, EXPERIMENT_EVENT_TYPES.runStopped, session, {
          runId: input.runId,
          attempt,
          dispatchId: null,
          reason: 'run_start_timeout',
          stage: 'experiment_run_start',
          message,
        });
        const transition = parkForBudget(session, input.taskId, {
          kind: 'run',
          runId: input.runId,
          reason: 'run_start_timeout',
          message,
        });
        return { status: 'PARKED', runId: input.runId, reason: 'run_start_timeout', message, transition };
      }
      ledger.fail(opId, err instanceof GovError ? err.code : 'E_ORCA_CALL_FAILED', message);
      recordEvent(db, input.taskId, EXPERIMENT_EVENT_TYPES.runFailed, session, {
        runId: input.runId,
        attempt,
        armId: input.armId,
        code: err instanceof GovError ? err.code : 'E_ORCA_CALL_FAILED',
        message,
      });
      return {
        status: 'FAILED',
        runId: input.runId,
        code: err instanceof GovError ? err.code : 'E_ORCA_CALL_FAILED',
        message,
      };
    }

    if (!isWorkerStartReady(receipt)) {
      const stageNote = `state=${receipt.state}${receipt.failedStage !== undefined ? ` failedStage=${receipt.failedStage}` : ''}`;
      ledger.fail(opId, 'E_ORCA_CALL_FAILED', `运行 worker 启动失败(${stageNote})`);
      recordEvent(db, input.taskId, EXPERIMENT_EVENT_TYPES.runFailed, session, {
        runId: input.runId,
        attempt,
        armId: input.armId,
        code: 'E_ORCA_CALL_FAILED',
        state: receipt.state,
        failedStage: receipt.failedStage ?? null,
      });
      return { status: 'FAILED', runId: input.runId, code: 'E_ORCA_CALL_FAILED', message: stageNote };
    }

    // 两步落账的顺序（崩溃窗口封死，终验第二次复现）：dispatched 事件先落、
    // 账本 confirm 后落。两写之间同步无 await，但任一步失败/进程退出时顺序决定
    // 残留态——confirm 先行会留下「账本已终局(CONFIRMED)＋dispatched 事件不存在」，
    // 在飞清零门双漏（账本扫描面只认未终局行，事件扫描面只认事件）；事件先行把
    // 失败方向翻成 fail-closed：事件写失败→账本仍 IN_FLIGHT（在扫描面），confirm
    // 失败→事件已存在＋账本 IN_FLIGHT（双源都在扫描面）。open 账本行不锁死结算：
    // 回执先于账本源扣减，completeRun/stopRun 照常收口；开放行本身走
    // operation-resume 查明处置。选交换顺序而非同事务原子化：finalizeOperation
    // 与事件 INSERT 分属 operations/events 两模块且现有模式无事务包裹，为一次
    // 排序引入跨模块事务缝属过度工程。
    recordEvent(db, input.taskId, EXPERIMENT_EVENT_TYPES.runDispatched, session, {
      runId: input.runId,
      armId: input.armId,
      dispatchId: receipt.dispatchId,
      attempt,
      worktree,
      agent,
      ...(launch.receipt !== undefined ? { channelId: launch.receipt.channelId, settingsPath: launch.receipt.settingsPath } : {}),
    });
    ledger.confirm(opId, { dispatchId: receipt.dispatchId, state: receipt.state, runId: input.runId });
    return {
      status: 'DISPATCHED',
      runId: input.runId,
      armId: input.armId,
      dispatchId: receipt.dispatchId,
      terminalHandle: receipt.terminalHandle ?? null,
      admission,
      replay: false,
    };
  }

  async function recordRunProgress(
    session: string,
    input: { readonly taskId: string; readonly runId: string; readonly bytes: number },
  ): Promise<{ readonly status: 'CHECKPOINT' | 'PARKED'; readonly usage: BudgetUsage }> {
    requireExperimentTask(db, input.taskId);
    requireWorkflowStatus(db, input.taskId, ['RUNNING', 'PARKED'], '运行进度检查点');
    const spec = loadExperimentSpec(db, input.taskId, deps.config);
    const budgets = budgetsFor(spec);
    // 每次调用即一个进度检查点（append-only 用量事件，含累计字节数）；
    // 持续输出的运行在此处被截停：超限即收口 PARKED，已完成证据保留。
    await budgets.recordRunUsage({
      taskId: input.taskId,
      runId: input.runId,
      bytes: input.bytes,
      session,
    });
    const usage = budgets.isBudgetExceeded(input.taskId);
    const parkReason = runSideParkReason(usage);
    if (parkReason !== null) {
      parkForBudget(session, input.taskId, {
        kind: 'run',
        runId: input.runId,
        reason: parkReason,
        usage: { runDispatches: usage.runDispatches, bytesUsed: usage.bytesUsed, wallSecondsUsed: usage.wallSecondsUsed },
      });
      return { status: 'PARKED', usage };
    }
    return { status: 'CHECKPOINT', usage };
  }

  async function completeRun(
    session: string,
    input: {
      readonly taskId: string;
      readonly runId: string;
      readonly summary: string;
      readonly outcome: 'completed' | 'failed' | 'aborted';
      readonly exitCode?: number | undefined;
      readonly contentHash?: string | undefined;
      readonly bytes: number;
    },
  ): Promise<{ readonly status: 'RECORDED' | 'PARKED'; readonly evidenceId: string; readonly usage: BudgetUsage; readonly replay: boolean }> {
    requireExperimentTask(db, input.taskId);
    requireWorkflowStatus(db, input.taskId, ['RUNNING', 'PARKED'], '运行完成记录');
    if (!Number.isInteger(input.bytes) || input.bytes < 0) {
      throw new GovError('E_REQUEST_INVALID', `bytes 必须是非负整数: ${String(input.bytes)}`);
    }
    // 载荷形状先行：任何账（用量事件、运行结束回执、证据行）落库之前按冻结
    // schema 完整 parse——形状错误不留孤儿用量事件（P2.1 修复轮 Minor 残余的
    // 口径，实验侧从零起就按此序）。
    parseWorkflowEvidence({
      kind: 'run-receipt',
      summary: input.summary,
      runId: input.runId,
      outcome: input.outcome,
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
      ...(input.contentHash !== undefined ? { contentHash: input.contentHash } : {}),
    });
    const spec = loadExperimentSpec(db, input.taskId, deps.config);
    const budgets = budgetsFor(spec);
    // 终局幂等门（P2.2 评审 Minor B）：同一 runId 已有现行 run-receipt 时重放
    // 旧回执——不再落用量事件（重复完成不得双计字节）、不再追加证据行（不得
    // 污染 judge 的 run 分母）。结局字段（outcome/exitCode/contentHash）与既有
    // 回执冲突的重复完成按契约漂移拒绝；修正走证据 correctsEvidenceId 链。
    const prior = listWorkflowEvidence(db, input.taskId).current.find(
      (row) => row.kind === 'run-receipt' && (row.record as { runId?: unknown }).runId === input.runId,
    );
    if (prior !== undefined) {
      const priorRecord = prior.record as {
        readonly outcome: string;
        readonly exitCode?: number | undefined;
        readonly contentHash?: string | undefined;
      };
      if (
        priorRecord.outcome !== input.outcome ||
        priorRecord.exitCode !== input.exitCode ||
        priorRecord.contentHash !== input.contentHash
      ) {
        throw new GovError(
          'E_REQUEST_INVALID',
          `run ${input.runId} 已有结局回执(outcome=${priorRecord.outcome})，与之冲突的重复完成拒绝（修正走证据修正链): ${input.taskId}`,
        );
      }
      const replayUsage = budgets.isBudgetExceeded(input.taskId);
      const replayPark = runSideParkReason(replayUsage);
      if (replayPark !== null) {
        parkForBudget(session, input.taskId, {
          kind: 'run',
          runId: input.runId,
          reason: replayPark,
          replay: true,
          usage: { runDispatches: replayUsage.runDispatches, bytesUsed: replayUsage.bytesUsed, wallSecondsUsed: replayUsage.wallSecondsUsed },
        });
        return { status: 'PARKED', evidenceId: prior.evidenceId, usage: replayUsage, replay: true };
      }
      return { status: 'RECORDED', evidenceId: prior.evidenceId, usage: replayUsage, replay: true };
    }
    // 准入校验先行 + end=true：未准入 runId 拒且不落账；运行结束回执使截止
    // 不再参与超时判定（迟到产出照收）。
    await budgets.recordRunUsage({
      taskId: input.taskId,
      runId: input.runId,
      bytes: input.bytes,
      end: true,
      session,
    });
    const evidence = appendWorkflowEvidence(
      db,
      input.taskId,
      {
        kind: 'run-receipt',
        summary: input.summary,
        runId: input.runId,
        outcome: input.outcome,
        ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
        ...(input.contentHash !== undefined ? { contentHash: input.contentHash } : {}),
      },
      session,
    );
    const usage = budgets.isBudgetExceeded(input.taskId);
    const parkReason = runSideParkReason(usage);
    if (parkReason !== null) {
      parkForBudget(session, input.taskId, {
        kind: 'run',
        runId: input.runId,
        reason: parkReason,
        usage: { runDispatches: usage.runDispatches, bytesUsed: usage.bytesUsed, wallSecondsUsed: usage.wallSecondsUsed },
      });
      return { status: 'PARKED', evidenceId: evidence.evidenceId, usage, replay: false };
    }
    return { status: 'RECORDED', evidenceId: evidence.evidenceId, usage, replay: false };
  }

  async function stopRun(
    session: string,
    input: { readonly taskId: string; readonly runId: string; readonly reason: 'run_timeout' | 'run_stalled'; readonly note?: string | undefined },
  ): Promise<{ readonly status: 'PARKED'; readonly dispatchId: string | null; readonly transition: WorkflowTransitionResult }> {
    requireExperimentTask(db, input.taskId);
    // 受理 RUNNING 与 PARKED（P2.2 评审 Minor C 裁定：扩受理而非三步恢复）——
    // 把工作流推向 PARKED 的运行（预算超限/超时收口）仍可能持有活 worker，
    // 停止它不应要求先 resume 改状态再停车；已在 PARKED 时收口幂等跳过。
    requireWorkflowStatus(db, input.taskId, ['RUNNING', 'PARKED'], '运行停止');
    // 按 runId 定位该运行最近一次成功派发的 dispatchId（P2.1 评审 I3 教训）：
    // 多运行在飞时全局最近一条 dispatched 属于别的运行——不筛选会把 workerStop
    // 静默跳过、回执 dispatchId:null 失真。
    const rows = db
      .prepare(
        `SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC`,
      )
      .all(input.taskId, EXPERIMENT_EVENT_TYPES.runDispatched);
    let dispatchId: string | null = null;
    for (const eventRow of rows) {
      try {
        const payload = JSON.parse(String(eventRow.payload_json)) as { runId?: unknown; dispatchId?: unknown };
        if (payload.runId === input.runId && typeof payload.dispatchId === 'string') {
          dispatchId = payload.dispatchId;
        }
      } catch {
        // 损坏行跳过：以可解析账本里该运行最近一次派发为准。
      }
    }
    let stopError: string | null = null;
    if (dispatchId !== null) {
      // 尽力取消：外部停止失败不阻断收口（停止事实以事件+UNCERTAIN/FAILED 回执为准）。
      try {
        await withStepTimeout(deps.orca.workerStop(dispatchId), stepTimeoutMs, 'experiment_run_stop');
      } catch (err) {
        stopError = errorMessage(err);
      }
    }
    recordEvent(db, input.taskId, EXPERIMENT_EVENT_TYPES.runStopped, session, {
      runId: input.runId,
      dispatchId,
      reason: input.reason,
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(stopError !== null ? { stopError } : {}),
    });
    const transition = parkForBudget(session, input.taskId, {
      kind: 'run',
      runId: input.runId,
      reason: input.reason,
      ...(stopError !== null ? { stopError } : {}),
    });
    return { status: 'PARKED', dispatchId, transition };
  }

  function beginEvaluation(session: string, taskId: string): WorkflowTransitionResult {
    requireExperimentTask(db, taskId);
    // 在飞清零门（用户终批 2026-11-22：缺考不进总分也不拦收尾→加在飞清零门）：
    // RUNNING→BENCHMARKING 是评测分母成形点，judge 分母保持 P3.2「投影运行总数」
    // 口径不动——在飞运行的零清零由此推进门承载，而非改 judge 计数。
    if (readWorkflowStatus(db, taskId).status === 'RUNNING') {
      assertNoInFlightRuns(db, taskId, '进入基准评测前');
    }
    return applyWorkflowTransition(db, taskId, 'advance', { actor: session });
  }

  async function evaluateRuns(
    session: string,
    input: { readonly taskId: string },
  ): Promise<import('./judge.ts').JudgeRecordReceipt> {
    if (deps.judge === undefined) {
      throw new GovError(
        'E_ACTION_UNIMPLEMENTED',
        '评测通道未装配(judge 缺省)，evaluateRuns 明确未实现——生产试点接线时由装配注入独立 JudgePort',
      );
    }
    requireExperimentTask(db, input.taskId);
    requireWorkflowStatus(db, input.taskId, [...JUDGE_ALLOWED_STATUSES], '独立评测');
    const spec = loadExperimentSpec(db, input.taskId, deps.config);
    // 评测与实现分离的通道面：runner 与 judge 不得共用同一通道（都未配置时各自
    // 沿用 harness 缺省，分离仍由端口输入的只读投影结构性保证）。
    const runnerChannel = spec.stageChannels['runner'];
    const judgeChannel = spec.stageChannels['judge'];
    if (runnerChannel !== undefined && runnerChannel === judgeChannel) {
      throw new GovError(
        'E_REQUEST_INVALID',
        `评测通道与执行通道相同(${judgeChannel})，违反评测与实现分离: ${input.taskId}`,
      );
    }
    const design = loadExperimentDesign(db, input.taskId);
    const runs = collectJudgeRuns(db, input.taskId);
    if (runs.length === 0) {
      throw new GovError(
        'E_REQUEST_INVALID',
        `无现行运行回执可评(先记录 run-receipt 证据): ${input.taskId}`,
      );
    }
    // judge 只见冻结设计与运行回执的只读投影——实现通道的会话/认领/worker
    // 状态不进入评测输入（分离是结构性的）。
    const raw = await deps.judge.evaluate({ design, runs });
    const knownRunIds = new Set(runs.map((run) => run.runId));
    const output = validateJudgeOutput(design, raw, knownRunIds);
    return recordJudgeResults(db, {
      taskId: input.taskId,
      session,
      design,
      output,
      runsEvaluated: runs.length,
      ...(judgeChannel !== undefined ? { judgeChannel } : {}),
    });
  }

  function recordReport(
    session: string,
    taskId: string,
    input: { readonly markdown: string },
  ): { readonly taskId: string; readonly artifactPath: string; readonly bytes: number; readonly contentHash: string } {
    requireExperimentTask(db, taskId);
    requireWorkflowStatus(db, taskId, ['BENCHMARKING', 'REPORT_REVIEW'], '分析报告记录');
    if (input.markdown.trim().length === 0) {
      throw new GovError('E_REQUEST_INVALID', '分析报告正文不得为空');
    }
    const spec = loadExperimentSpec(db, taskId, deps.config);
    const reportDir = join(spec.artifactRoot, 'experiment');
    mkdirSync(reportDir, { recursive: true });
    const artifactPath = join(reportDir, 'report.md');
    writeFileSync(artifactPath, input.markdown, 'utf8');
    const bytes = Buffer.byteLength(input.markdown, 'utf8');
    const contentHash = sha256Hex(input.markdown);
    recordEvent(db, taskId, EXPERIMENT_EVENT_TYPES.reportRecorded, session, {
      artifactPath,
      bytes,
      contentHash,
    });
    return { taskId, artifactPath, bytes, contentHash };
  }

  function submitForReportReview(session: string, taskId: string): WorkflowTransitionResult {
    requireExperimentTask(db, taskId);
    // 起始状态收窄（同 beginRuns 的理由）：本入口唯一合法边是 BENCHMARKING→
    // REPORT_REVIEW；不限来源时从 RUNNING 经通用 advance 意外跨过评测段。
    requireWorkflowStatus(db, taskId, ['BENCHMARKING'], '实验送报告评审');
    return applyWorkflowTransition(db, taskId, 'advance', { actor: session });
  }

  function recordDecision(
    session: string,
    taskId: string,
    input: { readonly outcome: string; readonly rationale: string; readonly decidedBy?: string | undefined },
  ): { readonly taskId: string; readonly outcome: ExperimentDecisionOutcome; readonly evidenceId: string } {
    requireExperimentTask(db, taskId);
    requireWorkflowStatus(db, taskId, ['BENCHMARKING', 'REPORT_REVIEW'], '实验决定记录');
    if (!(EXPERIMENT_DECISION_OUTCOMES as readonly string[]).includes(input.outcome)) {
      throw new GovError(
        'E_REQUEST_INVALID',
        `实验决定 outcome 必须是 ${EXPERIMENT_DECISION_OUTCOMES.join('/')}: ${input.outcome}`,
      );
    }
    if (input.rationale.trim().length === 0) {
      throw new GovError('E_REQUEST_INVALID', '实验决定必须携带理由(rationale)');
    }
    const outcome = input.outcome as ExperimentDecisionOutcome;
    const row = appendWorkflowEvidence(
      db,
      taskId,
      {
        kind: 'decision',
        summary: `${outcome}: ${input.rationale}`,
        ...(input.decidedBy !== undefined ? { decidedBy: input.decidedBy } : {}),
      },
      session,
    );
    recordEvent(db, taskId, EXPERIMENT_EVENT_TYPES.decisionRecorded, session, {
      outcome,
      rationale: input.rationale,
      evidenceId: row.evidenceId,
      ...(input.decidedBy !== undefined ? { decidedBy: input.decidedBy } : {}),
      // 采用后转工程的承接方式（P1.2 裁定）：编排层读事件派生新工程任务；
      // 阴性结论（reject）与搁置（shelve）照常留档，不静默丢弃。
      ...(outcome === 'adopt' ? { nextStep: '由编排层新建工程任务承接（本流程不自动合并、不自动创建）' } : {}),
    });
    return { taskId, outcome, evidenceId: row.evidenceId };
  }

  function concludeReportReview(
    session: string,
    input: { readonly taskId: string; readonly verdict: 'accept' | 'reject' | 'rerun' | 'park' },
  ): WorkflowTransitionResult {
    requireExperimentTask(db, input.taskId);
    // 在飞清零门（用户终批 2026-11-22）：进 DECIDED 是实验收尾点，与 beginEvaluation
    // 同门双保险——正常路径在飞集已在 RUNNING→BENCHMARKING 清零，此处拦的是
    // 任何账本漂移下的漏网（拒绝/重跑/挂起不设此门，重跑本就回 RUNNING 补运行）。
    if (
      input.verdict === 'accept' &&
      readWorkflowStatus(db, input.taskId).status === 'REPORT_REVIEW'
    ) {
      assertNoInFlightRuns(db, input.taskId, '实验终审接受前');
    }
    // 接受门槛（现行 run-receipt+metric+decision 证据）在 applyWorkflowTransition
    // 内裁决（P1.2 NOT_READY + 操作员豁免）；退回设计、预算内重跑与挂起走各自
    // 合法边。实验终态不经 MERGED、不调 confirmMerge。
    const eventByVerdict = {
      accept: 'review_accept',
      reject: 'review_reject',
      rerun: 'rerun',
      park: 'park',
    } as const;
    return applyWorkflowTransition(db, input.taskId, eventByVerdict[input.verdict], {
      actor: session,
    });
  }

  function cancelExperiment(session: string, taskId: string): WorkflowTransitionResult {
    requireExperimentTask(db, taskId);
    // 工作流 cancel 联动任务状态机（P1.2 收口双层取消窗口）。
    return applyWorkflowTransition(db, taskId, 'cancel', { actor: session });
  }

  function resumeExperiment(session: string, taskId: string): WorkflowTransitionResult {
    requireExperimentTask(db, taskId);
    return applyWorkflowTransition(db, taskId, 'resume', { actor: session });
  }

  return {
    declareExperiment,
    claimExperiment,
    lockDesign,
    beginRuns,
    dispatchRun,
    recordRunProgress,
    completeRun,
    stopRun,
    beginEvaluation,
    evaluateRuns,
    recordReport,
    submitForReportReview,
    recordDecision,
    concludeReportReview,
    cancelExperiment,
    resumeExperiment,
  };
}

// ---------------------------------------------------------------------------
// api.ts 接线（实验 declare/claim/cancel 的处理入口；鉴权/幂等由信封处理）
// ---------------------------------------------------------------------------

const experimentClaimPayloadSchema = z.strictObject({
  taskId: z.string().min(1),
  retryOf: z.string().min(1).optional(),
});

const experimentCancelPayloadSchema = z.strictObject({
  taskId: z.string().min(1),
});

function buildService(deps: ExperimentHandlersDeps, ctx: ActionContext): ExperimentService {
  return createExperimentService({
    db: ctx.db,
    config: deps.config,
    orca: deps.orca,
    jj: deps.jj,
    env: deps.env,
    ...(deps.judge !== undefined ? { judge: deps.judge } : {}),
    ...(deps.trustProvision !== undefined ? { trustProvision: deps.trustProvision } : {}),
    ...(deps.stepTimeoutMs !== undefined ? { stepTimeoutMs: deps.stepTimeoutMs } : {}),
    ...(deps.concurrency !== undefined ? { concurrency: deps.concurrency } : {}),
    ...(deps.workerTokenTtlCapSeconds !== undefined
      ? { workerTokenTtlCapSeconds: deps.workerTokenTtlCapSeconds }
      : {}),
  });
}

export function createExperimentDeclareHandler(deps: ExperimentHandlersDeps): ActionHandler {
  return async (ctx: ActionContext) =>
    buildService(deps, ctx).declareExperiment({
      spec: ctx.payload,
      session: ctx.token.capabilityId,
    });
}

export function createExperimentClaimHandler(deps: ExperimentHandlersDeps): ActionHandler {
  return async (ctx: ActionContext) => {
    const parsed = experimentClaimPayloadSchema.safeParse(ctx.payload);
    if (!parsed.success) {
      throw new GovError('E_REQUEST_INVALID', `payload 校验失败(claim): ${formatZodIssues(parsed.error)}`);
    }
    return buildService(deps, ctx).claimExperiment(ctx.token.capabilityId, {
      taskId: parsed.data.taskId,
      ...(parsed.data.retryOf !== undefined ? { retryOf: parsed.data.retryOf } : {}),
    });
  };
}

export function createExperimentCancelHandler(deps: ExperimentHandlersDeps): ActionHandler {
  return async (ctx: ActionContext) => {
    const parsed = experimentCancelPayloadSchema.safeParse(ctx.payload);
    if (!parsed.success) {
      throw new GovError('E_REQUEST_INVALID', `payload 校验失败(cancel): ${formatZodIssues(parsed.error)}`);
    }
    return buildService(deps, ctx).cancelExperiment(ctx.token.capabilityId, parsed.data.taskId);
  };
}
