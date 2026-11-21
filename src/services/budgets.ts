/**
 * T6.2 并行预算与派发准入（设计 §11.2）。
 *
 * 两类预算共用本模块：
 * 1. 跨任务并发：两个活动任务、一个活动评审。达到上限时任务保持等待，不自动
 *    更换模型或供应商——由 claims/reviews 服务在派发前调用本模块的准入断言
 *    强制（构建并发与供应商请求上限按既定裁定延后，不在本模块实现）。
 * 2. 任务级来源/运行预算（beforeSource/beforeRun，供 P2.1 研究 / P2.2 实验
 *    接入）：次数、字节之外还检查任务级 wallSeconds 与 run-level 超时；超限
 *    进入 PARKED（budget_parked 事件为持久真源），不自动重试，不产生新的
 *    source/run worker。执行中用量经 recordSourceUsage/recordRunUsage 结算，
 *    覆盖进行中的来源/运行而不只派发前检查。
 *
 * 预算账本落在 events 表（自由 type，同 claim_worker_start 先例）：T1.2 迁移
 * 已冻结、不为本任务新增表列。本模块与 services/ 全目录同规禁止
 * import node:child_process。
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { GovError } from '../domain/errors.ts';
import type { GovConfig } from '../config.ts';
import type { TaskSpecAny } from '../domain/workflow-spec.ts';
import { loadDeclaredSpecAny } from './tasks.ts';

/** 设计 §11.2 跨任务预算常量：两个活动任务、一个活动评审。 */
export const MAX_ACTIVE_TASKS = 2;
export const MAX_ACTIVE_REVIEWS = 1;

export interface ConcurrencyLimits {
  readonly maxActiveTasks: number;
  readonly maxActiveReviews: number;
}

/** 生产口径（§11.2 钉死值）；生产装配（server.ts）注入，服务直连不设门。 */
export const PRODUCTION_CONCURRENCY_LIMITS: ConcurrencyLimits = {
  maxActiveTasks: MAX_ACTIVE_TASKS,
  maxActiveReviews: MAX_ACTIVE_REVIEWS,
};

// ---------------------------------------------------------------------------
// 跨任务并发准入（claims.claim / reviews.createReviewSession 派发前调用）
// ---------------------------------------------------------------------------

/**
 * 活动任务数：有存活认领（PREPARING/DISPATCHED/ACTIVE/UNCERTAIN）的任务数。
 * UNCERTAIN 认领占着未查明的外部资源，保守计入；每任务至多一行存活认领
 * （部分唯一索引），行数即任务数。
 */
export function countActiveTasks(db: DatabaseSync): number {
  const row = db
    .prepare("SELECT COUNT(DISTINCT task_id) AS c FROM claims WHERE status NOT IN ('RELEASED','FENCED')")
    .get();
  return Number(row?.c ?? 0);
}

/**
 * 活动评审数：处于 IN_REVIEW 的任务数——只有「实际有评审 session 在跑」才占用
 * 评审并发位（codex-loop iter1 HIGH）。排队中的 REVIEW_REQUESTED 不计入：submit
 * 先把任务翻进 REVIEW_REQUESTED，两任务先后 submit 时若按 REVIEW_REQUESTED 计数，
 * 生产 maxActiveReviews=1 下 createReviewSession 互把对方计满，双双 E_BUDGET_EXCEEDED
 * 永久互锁（排队态无评审 session，没有自出口）。excludeTaskId 供该任务自身的
 * 评审创建/接受路径排除自己（防御性自排除，两个状态下自身均不在 IN_REVIEW）。
 *
 * codex-loop iter2 口径补全：REVIEW_REQUESTED 且已建评审 session 的任务同样不
 * 计入本计数（计数只认 IN_REVIEW 状态），但 createReviewSession 与 reviewAccept
 * 双门合围——session 已建、任务尚未 accept 时另一任务可建 session，可第一个
 * accept 进 IN_REVIEW；其后任何任务的 accept 都被 assertReviewAcceptAdmission
 * 拦住，IN_REVIEW 恒不超过 maxActiveReviews（iter1 只堵创建门时，两任务依次
 * 建评审、依次 accept 可同时 IN_REVIEW 突破上限）。
 *
 * codex-loop iter3 口径补全（取消不提前释放）：cancel 路径只翻 CANCELLED +
 * 登记清理意图，在飞评审 worker 的 stop/结算由 T3.3 清理执行器完成——只认
 * IN_REVIEW 会让名额在 worker 实际停止前释放，另一任务 accept 即超发。补计：
 * CANCELLED 且其**最新评审行**（与 fullResourceRefs/consumeCleanupIntents 的
 * 收尾范围同源，按 rowid 取最新）带派工、且该派工的 dispatch 清理项未到
 * done（含未登记——登记即消费 cleanup_intent）。
 * 释放通道 = runCleanup 执行 dispatch 项置 done；派工行状态 failed 同样不
 * 释放（fail-closed，清理可重试）。非取消路径不补计：结论落地即按 iter2 口径
 * 释放，评审位与 worker 拆卸的先后与既有收尾语义一致。
 *
 * codex-loop iter5 口径补全（占位不看 verdict 值）：reviewSubmit 先落结论行
 * 再做任务迁移（两段独立事务，reviews.ts）；等待结审快照期间任务被取消时，
 * 结论行已写 approved/changes_requested 而 approve/reject 迁移在 CANCELLED 上
 * 抛 E_TRANSITION_INVALID 滞留——若占位以 verdict='aborted' 为必要条件，该
 * 竞态会把仍占着派工 worker 的名额提前释放。占位判定因此不依赖 verdict 值：
 * 上述三个条件（CANCELLED + 最新评审行带派工 + 派工清理未 done）即占位，
 * aborted/approved/其他一致对待；释放仍只走真实清理链路。
 */
export function countActiveReviews(db: DatabaseSync, excludeTaskId?: string): number {
  const excludeParams = excludeTaskId === undefined ? [] : [excludeTaskId];
  const inReview = db
    .prepare(
      `SELECT COUNT(*) AS c FROM tasks WHERE status = 'IN_REVIEW'${
        excludeTaskId === undefined ? '' : ' AND task_id <> ?'
      }`,
    )
    .get(...excludeParams);
  const cancelledInFlight = db
    .prepare(
      `SELECT COUNT(*) AS c
         FROM tasks t
         JOIN reviews r
           ON r.rowid = (SELECT MAX(r2.rowid) FROM reviews r2
                           JOIN submissions s2 ON s2.submission_id = r2.submission_id
                           JOIN claims c2 ON s2.claim_id = c2.claim_id
                          WHERE c2.task_id = t.task_id)
        WHERE t.status = 'CANCELLED'
          AND r.dispatch_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM cleanup_items ci
                            WHERE ci.task_id = t.task_id
                              AND ci.kind = 'dispatch'
                              AND ci.ref_id = r.dispatch_id
                              AND ci.status = 'done')${
            excludeTaskId === undefined ? '' : ' AND t.task_id <> ?'
          }`,
    )
    .get(...excludeParams);
  return Number(inReview?.c ?? 0) + Number(cancelledInFlight?.c ?? 0);
}

/**
 * claim 派发准入：达到活动任务上限时抛 E_BUDGET_EXCEEDED 作为「等待」信号——
 * 不改任何治理状态、不换模型；调用方（编排层）稍后重试。
 */
export function assertTaskClaimAdmission(db: DatabaseSync, taskId: string, limits: ConcurrencyLimits): void {
  const active = countActiveTasks(db);
  if (active >= limits.maxActiveTasks) {
    throw new GovError(
      'E_BUDGET_EXCEEDED',
      `活动任务已达上限 ${limits.maxActiveTasks}(现行 ${active})，任务 ${taskId} 保持等待：有空位后重试 claim；达到预算时等待，不自动更换模型或供应商`,
    );
  }
}

/** 评审创建准入：达到一个活动评审上限时等待在审评审出结论，语义同上。 */
export function assertReviewAdmission(db: DatabaseSync, taskId: string, limits: ConcurrencyLimits): void {
  const active = countActiveReviews(db, taskId);
  if (active >= limits.maxActiveReviews) {
    throw new GovError(
      'E_BUDGET_EXCEEDED',
      `活动评审已达上限 ${limits.maxActiveReviews}(现行 ${active})，任务 ${taskId} 的评审创建保持等待：待在审评审出结论后重试；不自动更换评审者`,
    );
  }
}

/**
 * 评审接受准入（codex-loop iter2 HIGH）：reviewAccept 把任务翻进 IN_REVIEW 前
 * 检查同一上限。计数不含「已建 session 未 accept」的任务（见 countActiveReviews
 * 口径注），故创建门放行的第二个评审 session 会在本门等待——两门合围保证
 * IN_REVIEW 任务数恒不超过 maxActiveReviews。拒绝是等待信号：任务保持
 * REVIEW_REQUESTED（评审 session 仍在），待在审评审出结论后重试 accept。
 */
export function assertReviewAcceptAdmission(db: DatabaseSync, taskId: string, limits: ConcurrencyLimits): void {
  const active = countActiveReviews(db, taskId);
  if (active >= limits.maxActiveReviews) {
    throw new GovError(
      'E_BUDGET_EXCEEDED',
      `活动评审已达上限 ${limits.maxActiveReviews}(现行 ${active})，任务 ${taskId} 的评审接受保持等待：待在审评审出结论后重试 accept；不自动更换评审者`,
    );
  }
}

// ---------------------------------------------------------------------------
// 任务级来源/运行预算账本（events 自由 type）
// ---------------------------------------------------------------------------

export const BUDGET_EVENT_TYPES = {
  sourceAdmitted: 'budget_source_admitted',
  runAdmitted: 'budget_run_admitted',
  sourceUsage: 'budget_source_usage',
  runUsage: 'budget_run_usage',
  runEnded: 'budget_run_ended',
  runTimeoutCancelled: 'budget_run_timeout_cancelled',
  parked: 'budget_parked',
} as const;

export type BudgetParkedReason =
  | 'task_wall_seconds'
  | 'evidence_bytes'
  | 'source_dispatch_limit'
  | 'run_dispatch_limit'
  | 'run_timeout';

/**
 * 派生次数与 run 超时上限不在冻结的任务书 schema 内（P2 接入时按角色定值）。
 * maxConcurrentRuns（P2.2 实验侧消费）：在飞运行数的并发上限；达到时 beforeRun
 * 抛 E_BUDGET_EXCEEDED 作为「等待」信号（同跨任务并发口径），不落停派、不改状态。
 */
export interface BudgetCountLimits {
  readonly maxSourceDispatches: number;
  readonly maxRunDispatches: number;
  readonly runTimeoutSeconds: number;
  readonly maxConcurrentRuns?: number | undefined;
}

export interface BudgetUsage {
  readonly taskId: string;
  /** 首次准入时刻（任务预算墙钟起点）；无任何准入时为 null。 */
  readonly startedAt: string | null;
  readonly wallSecondsUsed: number;
  readonly wallSecondsLimit: number;
  readonly sourceDispatches: number;
  readonly runDispatches: number;
  readonly bytesUsed: number;
  readonly bytesLimit: number;
  /** 已派发、未结束且未超时的运行。 */
  readonly activeRuns: readonly string[];
  /** 截止已过（含已记取消回执）的运行。 */
  readonly timedOutRuns: readonly string[];
  readonly exceeded: boolean;
  readonly reasons: readonly BudgetParkedReason[];
}

export type BudgetAdmission =
  | {
      readonly admitted: true;
      readonly kind: 'source';
      readonly taskId: string;
      readonly sourceId: string;
      /** 同 sourceId 重复准入：不重复计数、不重复落账。 */
      readonly replay: boolean;
      readonly startedAt: string;
    }
  | {
      readonly admitted: true;
      readonly kind: 'run';
      readonly taskId: string;
      readonly runId: string;
      readonly replay: boolean;
      readonly startedAt: string;
      readonly deadlineAt: string;
    }
  | {
      readonly admitted: false;
      readonly parked: true;
      readonly kind: 'source' | 'run';
      readonly taskId: string;
      readonly reason: BudgetParkedReason;
      readonly nextStep: string;
      readonly usage: BudgetUsage;
    };

export interface BudgetsServiceDeps {
  readonly db: DatabaseSync;
  readonly config: GovConfig;
  readonly limits: BudgetCountLimits;
  /** 时钟注入（单测控制墙钟/截止）；缺省真实时间。 */
  readonly now?: (() => Date) | undefined;
}

export interface BudgetsService {
  beforeSource(input: { readonly taskId: string; readonly sourceId: string; readonly session: string }): Promise<BudgetAdmission>;
  beforeRun(input: {
    readonly taskId: string;
    readonly runId: string;
    readonly session: string;
    /** 实验臂（codex-loop iter1）：随 runAdmitted 载荷落账，供在飞派发的臂归属核对。 */
    readonly armId?: string | undefined;
  }): Promise<BudgetAdmission>;
  recordSourceUsage(input: {
    readonly taskId: string;
    readonly sourceId: string;
    readonly bytes: number;
    readonly session: string;
  }): Promise<{ readonly taskId: string; readonly bytesUsed: number; readonly bytesLimit: number; readonly exceeded: boolean }>;
  recordRunUsage(input: {
    readonly taskId: string;
    readonly runId: string;
    readonly bytes?: number | undefined;
    /** true = 运行结束（此后截止不再参与超时判定）。 */
    readonly end?: boolean | undefined;
    readonly session: string;
  }): Promise<{ readonly taskId: string; readonly bytesUsed: number; readonly bytesLimit: number; readonly exceeded: boolean }>;
  /** 超时取消回执：给截止已过且未结束的运行落取消事实（幂等，每运行一次）。 */
  settleRunTimeouts(input: { readonly taskId: string; readonly session: string }): Promise<{ readonly cancelled: readonly string[] }>;
  /** 纯查询：不写任何事件；执行中（未结束）用量与超时运行一并计入。 */
  isBudgetExceeded(taskId: string): BudgetUsage;
}

interface BudgetEventRow {
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

/** compute 的内部形态：对外视图裁掉运行账本明细。 */
interface UsageSnapshot extends BudgetUsage {
  readonly runs: ReadonlyMap<string, { readonly deadlineMs: number; readonly ended: boolean; readonly cancelled: boolean }>;
}

function publicUsage(snapshot: UsageSnapshot): BudgetUsage {
  const { runs: _runs, ...usage } = snapshot;
  void _runs;
  return usage;
}

const PARKED_NEXT_STEPS: Readonly<Record<BudgetParkedReason, string>> = {
  task_wall_seconds:
    '任务执行时间已达 maxWallSeconds：保留既有证据，任务按 PARKED 收口；如需继续，由人工以新任务版本提高预算后替代，不自动重试',
  evidence_bytes:
    '来源/运行产物字节已达 maxEvidenceBytes：保留既有证据，任务按 PARKED 收口；由人工决定归档证据并以新任务版本继续',
  source_dispatch_limit:
    '来源派发次数已达上限：保留既有证据，任务按 PARKED 收口；由人工评估是否以新任务版本继续',
  run_dispatch_limit:
    '运行派发次数已达上限：保留既有证据，任务按 PARKED 收口；由人工评估是否以新任务版本继续',
  run_timeout:
    '存在超时未结算的运行（取消回执已落账）：任务按 PARKED 收口；由人工核对运行产物后决定后续，不自动重试',
};

function recordBudgetEvent(
  db: DatabaseSync,
  taskId: string,
  type: string,
  actor: string,
  payload: Record<string, unknown>,
  now: Date,
): void {
  const json = JSON.stringify(payload);
  db.prepare(
    'INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(taskId, type, actor, json, createHash('sha256').update(json, 'utf8').digest('hex'), now.toISOString());
}

function loadBudgetEvents(db: DatabaseSync, taskId: string): BudgetEventRow[] {
  const types = Object.values(BUDGET_EVENT_TYPES) as readonly string[];
  const placeholders = types.map(() => '?').join(',');
  const rows = db
    .prepare(`SELECT type, payload_json, created_at FROM events WHERE task_id = ? AND type IN (${placeholders}) ORDER BY seq ASC`)
    .all(taskId, ...types);
  const events: BudgetEventRow[] = [];
  for (const row of rows) {
    try {
      events.push({
        type: String(row.type),
        payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
        createdAt: String(row.created_at),
      });
    } catch {
      // 损坏行跳过：预算判定以可解析账本为准（同 events 读取先例）。
    }
  }
  return events;
}

function requireTaskExists(db: DatabaseSync, taskId: string): void {
  const row = db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(taskId);
  if (row === undefined) {
    throw new GovError('E_NOT_FOUND', `任务不存在: ${taskId}`);
  }
}

function requireNonNegativeIntBytes(bytes: number): void {
  if (!Number.isInteger(bytes) || bytes < 0) {
    throw new GovError('E_REQUEST_INVALID', `bytes 必须是非负整数: ${bytes}`);
  }
}

export function createBudgetsService(deps: BudgetsServiceDeps): BudgetsService {
  const db = deps.db;
  const now = (): Date => (deps.now !== undefined ? deps.now() : new Date());

  interface RunLedger {
    readonly deadlineMs: number;
    ended: boolean;
    cancelled: boolean;
  }

  /**
   * 按类型的预算面（P2.1 起联合读取，P1.1 疑虑 3 的归属落实）：engineering
   * （v1 与 v2）沿用 maxEvidenceBytes；research 的字节上限是任务书冻结的
   * maxSourceBytes；experiment 沿用 maxEvidenceBytes（maxRuns/maxRunSeconds/
   * maxConcurrentRuns 的派发侧消费归 P2.2）。墙钟字段三类同名直传。
   */
  function loadBudgetFace(taskId: string): { readonly maxWallSeconds: number; readonly maxEvidenceBytes: number } {
    const specAny: TaskSpecAny = loadDeclaredSpecAny(db, taskId, deps.config);
    if (specAny.schemaVersion === 2 && specAny.workType === 'research') {
      return {
        maxWallSeconds: specAny.budget.maxWallSeconds,
        maxEvidenceBytes: specAny.budget.maxSourceBytes,
      };
    }
    if (specAny.schemaVersion === 2 && specAny.workType === 'experiment') {
      return {
        maxWallSeconds: specAny.budget.maxWallSeconds,
        maxEvidenceBytes: specAny.budget.maxEvidenceBytes,
      };
    }
    // 剩余分支：v1 或 v2 engineering——预算字段同名同义，直传。
    return { maxWallSeconds: specAny.budget.maxWallSeconds, maxEvidenceBytes: specAny.budget.maxEvidenceBytes };
  }

  function compute(taskId: string, nowMs: number): UsageSnapshot {
    const budgetFace = loadBudgetFace(taskId);
    const events = loadBudgetEvents(db, taskId);
    const sources = new Set<string>();
    const runs = new Map<string, RunLedger>();
    let bytesUsed = 0;
    let startedAt: string | null = null;
    for (const event of events) {
      if (startedAt === null) {
        startedAt = event.createdAt;
      }
      const id = typeof event.payload['sourceId'] === 'string' ? event.payload['sourceId'] : undefined;
      const runId = typeof event.payload['runId'] === 'string' ? event.payload['runId'] : undefined;
      switch (event.type) {
        case BUDGET_EVENT_TYPES.sourceAdmitted:
          if (id !== undefined) {
            sources.add(id);
          }
          break;
        case BUDGET_EVENT_TYPES.runAdmitted:
          if (runId !== undefined) {
            runs.set(runId, {
              deadlineMs: Number(event.payload['deadlineMs']),
              ended: false,
              cancelled: false,
            });
          }
          break;
        case BUDGET_EVENT_TYPES.sourceUsage:
        case BUDGET_EVENT_TYPES.runUsage:
          bytesUsed += Number(event.payload['bytes'] ?? 0);
          break;
        case BUDGET_EVENT_TYPES.runEnded:
          if (runId !== undefined) {
            const run = runs.get(runId);
            if (run !== undefined) {
              run.ended = true;
            }
          }
          break;
        case BUDGET_EVENT_TYPES.runTimeoutCancelled:
          if (runId !== undefined) {
            const run = runs.get(runId);
            if (run !== undefined) {
              run.cancelled = true;
            }
          }
          break;
        default:
          // budget_parked：非用量事实，不参与聚合。
          break;
      }
    }
    const wallSecondsUsed = startedAt === null ? 0 : Math.max(0, (nowMs - Date.parse(startedAt)) / 1000);
    const activeRuns: string[] = [];
    const timedOutRuns: string[] = [];
    for (const [runId, run] of runs) {
      if (run.ended) {
        continue;
      }
      if (run.cancelled || nowMs >= run.deadlineMs) {
        timedOutRuns.push(runId);
      } else {
        activeRuns.push(runId);
      }
    }
    const reasons: BudgetParkedReason[] = [];
    if (wallSecondsUsed >= budgetFace.maxWallSeconds) {
      reasons.push('task_wall_seconds');
    }
    if (bytesUsed >= budgetFace.maxEvidenceBytes) {
      reasons.push('evidence_bytes');
    }
    // 0 上限 × 0 计数＝该类派发在本任务结构性缺席（research 无 run / experiment
    // 无 source），不计理由——否则健康任务的回执面 usage.exceeded 恒真、reasons
    // 恒带幻影维度（P2.1 评审 Minor 4，P2.2 接线时登记修复）。0 上限一旦出现
    // 该类派发仍计理由：fail-closed 语义不变（未经接线方消费的越界派发即超限）。
    if (
      (deps.limits.maxSourceDispatches > 0 || sources.size > 0) &&
      sources.size >= deps.limits.maxSourceDispatches
    ) {
      reasons.push('source_dispatch_limit');
    }
    if (
      (deps.limits.maxRunDispatches > 0 || runs.size > 0) &&
      runs.size >= deps.limits.maxRunDispatches
    ) {
      reasons.push('run_dispatch_limit');
    }
    if (timedOutRuns.length > 0) {
      reasons.push('run_timeout');
    }
    return {
      taskId,
      startedAt,
      wallSecondsUsed,
      wallSecondsLimit: budgetFace.maxWallSeconds,
      sourceDispatches: sources.size,
      runDispatches: runs.size,
      bytesUsed,
      bytesLimit: budgetFace.maxEvidenceBytes,
      activeRuns,
      timedOutRuns,
      exceeded: reasons.length > 0,
      reasons,
      runs,
    };
  }

  /** 停派落账：同一 (kind, reason) 只记首条（后续拒绝可由首条+账本推导）。 */
  function recordParked(
    taskId: string,
    kind: 'source' | 'run',
    reason: BudgetParkedReason,
    session: string,
    usage: BudgetUsage,
  ): void {
    const existing = loadBudgetEvents(db, taskId).some(
      (event) =>
        event.type === BUDGET_EVENT_TYPES.parked &&
        event.payload['kind'] === kind &&
        event.payload['reason'] === reason,
    );
    if (existing) {
      return;
    }
    recordBudgetEvent(
      db,
      taskId,
      BUDGET_EVENT_TYPES.parked,
      session,
      {
        kind,
        reason,
        nextStep: PARKED_NEXT_STEPS[reason],
        usage: {
          wallSecondsUsed: usage.wallSecondsUsed,
          bytesUsed: usage.bytesUsed,
          sourceDispatches: usage.sourceDispatches,
          runDispatches: usage.runDispatches,
          timedOutRuns: usage.timedOutRuns,
        },
      },
      now(),
    );
  }

  async function settleRunTimeouts(input: { readonly taskId: string; readonly session: string }): Promise<{
    readonly cancelled: readonly string[];
  }> {
    requireTaskExists(db, input.taskId);
    const at = now();
    const snapshot = compute(input.taskId, at.getTime());
    const cancelled: string[] = [];
    for (const runId of snapshot.timedOutRuns) {
      const run = snapshot.runs.get(runId);
      if (run === undefined || run.cancelled) {
        continue;
      }
      recordBudgetEvent(
        db,
        input.taskId,
        BUDGET_EVENT_TYPES.runTimeoutCancelled,
        input.session,
        { runId, deadlineAt: new Date(run.deadlineMs).toISOString(), cancelledAt: at.toISOString() },
        at,
      );
      cancelled.push(runId);
    }
    return { cancelled };
  }

  function admit(
    kind: 'source' | 'run',
    input: { readonly taskId: string; readonly session: string },
    workerId: string,
    armId?: string | undefined,
  ): BudgetAdmission {
    requireTaskExists(db, input.taskId);
    const at = now();
    const snapshot = compute(input.taskId, at.getTime());
    // 各自的次数上限不互相牵制（研究任务无 run、实验任务无 source 是常态）；
    // 墙钟/字节/超时是任务级事实，两类派发共同遵守。
    const reason = snapshot.reasons.find((r) => (kind === 'source' ? r !== 'run_dispatch_limit' : r !== 'source_dispatch_limit'));
    if (reason !== undefined) {
      recordParked(input.taskId, kind, reason, input.session, snapshot);
      return {
        admitted: false,
        parked: true,
        kind,
        taskId: input.taskId,
        reason,
        nextStep: PARKED_NEXT_STEPS[reason],
        usage: publicUsage(snapshot),
      };
    }
    const startedAt = snapshot.startedAt ?? at.toISOString();
    if (kind === 'source') {
      const replay = loadBudgetEvents(db, input.taskId).some(
        (event) => event.type === BUDGET_EVENT_TYPES.sourceAdmitted && event.payload['sourceId'] === workerId,
      );
      if (!replay) {
        recordBudgetEvent(db, input.taskId, BUDGET_EVENT_TYPES.sourceAdmitted, input.session, {
          sourceId: workerId,
          at: at.toISOString(),
        }, at);
      }
      return { admitted: true, kind: 'source', taskId: input.taskId, sourceId: workerId, replay, startedAt };
    }
    const prior = loadBudgetEvents(db, input.taskId).find(
      (event) => event.type === BUDGET_EVENT_TYPES.runAdmitted && event.payload['runId'] === workerId,
    );
    if (prior !== undefined) {
      const priorDeadline = Number(prior.payload['deadlineMs']);
      return {
        admitted: true,
        kind: 'run',
        taskId: input.taskId,
        runId: workerId,
        replay: true,
        startedAt,
        deadlineAt: new Date(priorDeadline).toISOString(),
      };
    }
    // 并发运行门（新 runId 才检查；已准入 run 的重入是回放，不占新槽位）：
    // 满载是暂时性调度事实而非预算耗尽——抛 E_BUDGET_EXCEEDED 等待信号（同
    // assertTaskClaimAdmission 口径），不落 budget_parked、不改任何治理状态。
    if (
      deps.limits.maxConcurrentRuns !== undefined &&
      snapshot.activeRuns.length >= deps.limits.maxConcurrentRuns
    ) {
      throw new GovError(
        'E_BUDGET_EXCEEDED',
        `并发运行已达上限 ${deps.limits.maxConcurrentRuns}(在飞 ${snapshot.activeRuns.length}: ${snapshot.activeRuns.join(', ') || '无'})，等待在飞运行结束(记 run 回执)后重试派发；不改状态、不自动重试`,
      );
    }
    const deadlineMs = at.getTime() + deps.limits.runTimeoutSeconds * 1000;
    recordBudgetEvent(db, input.taskId, BUDGET_EVENT_TYPES.runAdmitted, input.session, {
      runId: workerId,
      // 臂随准入落账（codex-loop iter1）：在飞派发的臂归属以此可查，换臂重派在
      // 服务层按下落事件核对，预算账本不再只有 runId。
      ...(armId !== undefined ? { armId } : {}),
      at: at.toISOString(),
      deadlineMs,
      deadlineAt: new Date(deadlineMs).toISOString(),
      timeoutSeconds: deps.limits.runTimeoutSeconds,
    }, at);
    return {
      admitted: true,
      kind: 'run',
      taskId: input.taskId,
      runId: workerId,
      replay: false,
      startedAt,
      deadlineAt: new Date(deadlineMs).toISOString(),
    };
  }

  async function beforeSource(input: { readonly taskId: string; readonly sourceId: string; readonly session: string }): Promise<BudgetAdmission> {
    requireNonEmptyWorkerId(input.sourceId, 'sourceId');
    await settleRunTimeouts({ taskId: input.taskId, session: input.session });
    return admit('source', input, input.sourceId);
  }

  async function beforeRun(input: {
    readonly taskId: string;
    readonly runId: string;
    readonly session: string;
    readonly armId?: string | undefined;
  }): Promise<BudgetAdmission> {
    requireNonEmptyWorkerId(input.runId, 'runId');
    await settleRunTimeouts({ taskId: input.taskId, session: input.session });
    return admit('run', input, input.runId, input.armId);
  }

  function recordUsage(
    taskId: string,
    workerId: string,
    kind: 'source' | 'run',
    bytes: number | undefined,
    session: string,
  ): { readonly taskId: string; readonly bytesUsed: number; readonly bytesLimit: number; readonly exceeded: boolean } {
    requireTaskExists(db, taskId);
    requireNonEmptyWorkerId(workerId, kind === 'source' ? 'sourceId' : 'runId');
    if (bytes !== undefined) {
      requireNonNegativeIntBytes(bytes);
    }
    const events = loadBudgetEvents(db, taskId);
    const admittedType = kind === 'source' ? BUDGET_EVENT_TYPES.sourceAdmitted : BUDGET_EVENT_TYPES.runAdmitted;
    if (!events.some((event) => event.type === admittedType && (event.payload['sourceId'] === workerId || event.payload['runId'] === workerId))) {
      throw new GovError('E_REQUEST_INVALID', `${kind === 'source' ? '来源' : '运行'}未经 before${kind === 'source' ? 'Source' : 'Run'} 准入: ${workerId}`);
    }
    const at = now();
    if (bytes !== undefined && bytes > 0) {
      const totalAfter = events
        .filter((event) => event.type === BUDGET_EVENT_TYPES.sourceUsage || event.type === BUDGET_EVENT_TYPES.runUsage)
        .reduce((sum, event) => sum + Number(event.payload['bytes'] ?? 0), 0) + bytes;
      recordBudgetEvent(
        db,
        taskId,
        kind === 'source' ? BUDGET_EVENT_TYPES.sourceUsage : BUDGET_EVENT_TYPES.runUsage,
        session,
        kind === 'source' ? { sourceId: workerId, bytes, totalBytes: totalAfter } : { runId: workerId, bytes, totalBytes: totalAfter },
        at,
      );
    }
    const snapshot = compute(taskId, at.getTime());
    return {
      taskId,
      bytesUsed: snapshot.bytesUsed,
      bytesLimit: snapshot.bytesLimit,
      exceeded: snapshot.exceeded,
    };
  }

  async function recordSourceUsage(input: {
    readonly taskId: string;
    readonly sourceId: string;
    readonly bytes: number;
    readonly session: string;
  }): Promise<{ readonly taskId: string; readonly bytesUsed: number; readonly bytesLimit: number; readonly exceeded: boolean }> {
    return recordUsage(input.taskId, input.sourceId, 'source', input.bytes, input.session);
  }

  async function recordRunUsage(input: {
    readonly taskId: string;
    readonly runId: string;
    readonly bytes?: number | undefined;
    readonly end?: boolean | undefined;
    readonly session: string;
  }): Promise<{ readonly taskId: string; readonly bytesUsed: number; readonly bytesLimit: number; readonly exceeded: boolean }> {
    const result = recordUsage(input.taskId, input.runId, 'run', input.bytes, input.session);
    if (input.end === true) {
      const ended = loadBudgetEvents(db, input.taskId).some(
        (event) => event.type === BUDGET_EVENT_TYPES.runEnded && event.payload['runId'] === input.runId,
      );
      if (!ended) {
        recordBudgetEvent(
          db,
          input.taskId,
          BUDGET_EVENT_TYPES.runEnded,
          input.session,
          { runId: input.runId, at: now().toISOString() },
          now(),
        );
      }
    }
    return result;
  }

  function isBudgetExceeded(taskId: string): BudgetUsage {
    requireTaskExists(db, taskId);
    return publicUsage(compute(taskId, now().getTime()));
  }

  return { beforeSource, beforeRun, recordSourceUsage, recordRunUsage, settleRunTimeouts, isBudgetExceeded };
}

function requireNonEmptyWorkerId(workerId: string, name: string): void {
  if (workerId.length === 0) {
    throw new GovError('E_REQUEST_INVALID', `缺少必填参数: ${name}`);
  }
}
