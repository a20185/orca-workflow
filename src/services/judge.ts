/**
 * 独立评测（P2.2）：实验 judge 的契约面、输出校验与评分证据落账。
 *
 * 评测与实现分离（简报 Accept rule）的落地点：
 * - JudgePort 是唯一评测入口：输入是冻结的设计快照 + 运行回执的只读投影
 *   （design + runs），不携带实现通道的会话、认领、worker 或任何运行时状态——
 *   分离是结构性的，judge 拿不到也就复用不了实现面；
 * - judge 输出先过形状 schema，再过语义交叉校验（指标必须逐一命中预先声明
 *   指标、分母四分类不缺不溢、样本 runId 必须真实存在），不合格即拒——
 *   分母、缺答、降级、失败样本齐全是验收线，不是可选项；
 * - 评分以 metric 证据落账（只增不改）：同名指标的复算沿修正链追加
 *   （correctsEvidenceId 引用现行记录），原始 judge 输出全文落
 *   experiment_judge_recorded 事件，可离线重算复核。
 *
 * 分层：本模块只提供契约与纯函数（校验、投影、落账）；工作流门、通道分离
 * 校验与设计装载由 experiments 服务编排——避免 services 内部循环依赖。
 * 本模块零外部调用：真正的评测执行（模型或人工）由注入的 JudgePort 承载，
 * 生产装配未注入时 experiments 服务明确失败关闭（E_ACTION_UNIMPLEMENTED）。
 */
import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { GovError } from '../domain/errors.ts';
import { appendWorkflowEvidence, listWorkflowEvidence } from './workflow-state.ts';
import { recordTaskEvent, sha256Hex } from './submissions.ts';

/** judge 评测记录的事件 type（events 表自由 type）。 */
export const JUDGE_EVENT_TYPES = {
  judgeRecorded: 'experiment_judge_recorded',
} as const;

/** 评测允许的工作流状态：BENCHMARKING 主场；REPORT_REVIEW 允许补评（终审材料）。 */
export const JUDGE_ALLOWED_STATUSES = ['BENCHMARKING', 'REPORT_REVIEW'] as const;

/** judge 侧的设计投影：与 experiments 的锁定设计同形（结构耦合是有意的——
 *  评测对象就是锁定设计本身；此处独立声明避免 services 循环 import）。 */
export interface JudgeDesignView {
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

/** 传给 judge 的运行投影：运行回执证据 × 派发账本（runId → 臂）的只读合并。 */
export interface JudgeRunInput {
  readonly runId: string;
  readonly armId: string | null;
  readonly outcome: 'completed' | 'failed' | 'aborted';
  readonly summary: string;
  readonly exitCode: number | null;
  readonly contentHash: string | null;
}

/**
 * 评测端口：生产侧由独立评测通道（模型/人工）实现；测试注入确定性假件。
 * 返回 unknown——输出必须经 validateJudgeOutput 才可信（端口不是信任边界）。
 */
export interface JudgePort {
  evaluate(input: {
    readonly design: JudgeDesignView;
    readonly runs: readonly JudgeRunInput[];
  }): Promise<unknown>;
}

export interface JudgeMetricResult {
  readonly metric: string;
  readonly score: number;
  readonly denominator: number;
  readonly scored: number;
  readonly missing: number;
  readonly degraded: number;
  readonly failed: number;
  readonly notes?: string | undefined;
}

export interface JudgeOutput {
  readonly judgeId: string;
  readonly metrics: readonly JudgeMetricResult[];
  readonly failureSamples: readonly { readonly runId: string; readonly reason: string }[];
  readonly missingRunIds: readonly string[];
}

const judgeMetricResultSchema = z.strictObject({
  metric: z.string().min(1),
  score: z.number().finite(),
  denominator: z.number().int().min(1),
  scored: z.number().int().min(0),
  missing: z.number().int().min(0),
  degraded: z.number().int().min(0),
  failed: z.number().int().min(0),
  notes: z.string().optional(),
});

const judgeOutputSchema = z.strictObject({
  judgeId: z.string().min(1),
  metrics: z.array(judgeMetricResultSchema).min(1),
  failureSamples: z.array(
    z.strictObject({ runId: z.string().min(1), reason: z.string().min(1) }),
  ),
  missingRunIds: z.array(z.string().min(1)),
});

/**
 * judge 输出的双层校验：先形状（zod strict），再语义交叉——
 * 指标集必须与预先声明指标逐一相等（不得缺项、不得夹带未声明指标）；
 * 每条指标 scored+missing+degraded+failed === denominator（四分类齐全不溢出）；
 * 失败样本与缺答运行的 runId 必须来自本任务现行运行回执。
 */
export function validateJudgeOutput(
  design: JudgeDesignView,
  output: unknown,
  knownRunIds: ReadonlySet<string>,
): JudgeOutput {
  const parsed = judgeOutputSchema.safeParse(output);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new GovError('E_REQUEST_INVALID', `judge 输出形状不合格: ${issues}`);
  }
  const declared = new Set(design.metrics);
  const produced = new Set(parsed.data.metrics.map((metric) => metric.metric));
  const missing = [...declared].filter((metric) => !produced.has(metric));
  const extra = [...produced].filter((metric) => !declared.has(metric));
  if (missing.length > 0 || extra.length > 0) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `judge 指标必须逐一命中预先声明指标(缺 ${missing.join(',') || '无'}; 多 ${extra.join(',') || '无'})`,
    );
  }
  for (const metric of parsed.data.metrics) {
    const classified = metric.scored + metric.missing + metric.degraded + metric.failed;
    if (classified !== metric.denominator) {
      throw new GovError(
        'E_REQUEST_INVALID',
        `指标 ${metric.metric} 分母不符: scored+missing+degraded+failed=${classified} ≠ denominator=${metric.denominator}`,
      );
    }
  }
  for (const sample of [...parsed.data.failureSamples.map((s) => s.runId), ...parsed.data.missingRunIds]) {
    if (!knownRunIds.has(sample)) {
      throw new GovError('E_REQUEST_INVALID', `judge 样本引用了不存在的运行回执: ${sample}`);
    }
  }
  return parsed.data;
}

/** 指标计分的摘要文本（分母/缺答/降级/失败样本随证据可读，事件留全量结构）。 */
export function metricSummary(metric: JudgeMetricResult): string {
  return [
    `score=${metric.score}`,
    `denominator=${metric.denominator}`,
    `scored=${metric.scored}/missing=${metric.missing}/degraded=${metric.degraded}/failed=${metric.failed}`,
    ...(metric.notes !== undefined ? [metric.notes] : []),
  ].join(' ');
}

/** 运行投影：现行 run-receipt 证据 × 派发账本（runId → armId，最近一次为准）。 */
export function collectJudgeRuns(db: DatabaseSync, taskId: string): JudgeRunInput[] {
  const receipts = listWorkflowEvidence(db, taskId).current.filter((row) => row.kind === 'run-receipt');
  const armByRun = new Map<string, string>();
  const rows = db
    .prepare(
      `SELECT payload_json FROM events WHERE task_id = ? AND type = 'experiment_run_dispatched' ORDER BY seq ASC`,
    )
    .all(taskId);
  for (const row of rows) {
    try {
      const payload = JSON.parse(String(row.payload_json)) as { runId?: unknown; armId?: unknown };
      if (typeof payload.runId === 'string' && typeof payload.armId === 'string') {
        armByRun.set(payload.runId, payload.armId);
      }
    } catch {
      // 损坏行跳过：臂归属以可解析账本为准（无臂信息仍可评，armId=null）。
    }
  }
  return receipts.map((row) => {
    const record = row.record as {
      runId?: unknown;
      outcome?: unknown;
      summary?: unknown;
      exitCode?: unknown;
      contentHash?: unknown;
    };
    return {
      runId: typeof record.runId === 'string' ? record.runId : '',
      armId: armByRun.get(typeof record.runId === 'string' ? record.runId : '') ?? null,
      outcome: record.outcome === 'failed' || record.outcome === 'aborted' ? record.outcome : 'completed',
      summary: typeof record.summary === 'string' ? record.summary : '',
      exitCode: typeof record.exitCode === 'number' ? record.exitCode : null,
      contentHash: typeof record.contentHash === 'string' ? record.contentHash : null,
    };
  });
}

export interface JudgeRecordReceipt {
  readonly judgeId: string;
  readonly runsEvaluated: number;
  readonly metricEvidenceIds: readonly string[];
  readonly correctedEvidenceIds: readonly string[];
}

/**
 * 评分证据落账：每个指标一条 metric 证据（同名指标的既有现行记录沿修正链
 * 追加——只增不改、可重算复核），judge 全量输出（评分、分母、缺答、降级、
 * 失败样本）落 experiment_judge_recorded 事件。
 */
export function recordJudgeResults(
  db: DatabaseSync,
  input: {
    readonly taskId: string;
    readonly session: string;
    readonly design: JudgeDesignView;
    readonly output: JudgeOutput;
    readonly runsEvaluated: number;
    readonly judgeChannel?: string | undefined;
  },
): JudgeRecordReceipt {
  const currentMetrics = new Map(
    listWorkflowEvidence(db, input.taskId)
      .current.filter((row) => row.kind === 'metric')
      .map((row) => [(row.record as { name?: unknown }).name ?? '', row.evidenceId]),
  );
  const metricEvidenceIds: string[] = [];
  const correctedEvidenceIds: string[] = [];
  for (const metric of input.output.metrics) {
    const corrects = currentMetrics.get(metric.metric);
    const row = appendWorkflowEvidence(
      db,
      input.taskId,
      {
        kind: 'metric',
        summary: metricSummary(metric),
        name: metric.metric,
        value: metric.score,
        ...(corrects !== undefined ? { correctsEvidenceId: corrects } : {}),
      },
      input.session,
    );
    metricEvidenceIds.push(row.evidenceId);
    if (corrects !== undefined) {
      correctedEvidenceIds.push(corrects);
    }
  }
  recordTaskEvent(db, input.taskId, JUDGE_EVENT_TYPES.judgeRecorded, input.session, {
    judgeId: input.output.judgeId,
    runsEvaluated: input.runsEvaluated,
    metrics: input.output.metrics,
    failureSamples: input.output.failureSamples,
    missingRunIds: input.output.missingRunIds,
    metricEvidenceIds,
    correctedEvidenceIds,
    ...(input.judgeChannel !== undefined ? { judgeChannel: input.judgeChannel } : {}),
    contentHash: sha256Hex(JSON.stringify(input.output)),
  });
  return {
    judgeId: input.output.judgeId,
    runsEvaluated: input.runsEvaluated,
    metricEvidenceIds,
    correctedEvidenceIds,
  };
}
