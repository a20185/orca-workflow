/**
 * 确定性回执评分器（P3.2 judge 生产实现接线）：JudgePort 的生产实现，
 * 对「运行回执摘要携带测量信封」的对照实验做纯函数评分。
 *
 * 为什么是确定性实现而非模型评测：
 * - P3.2 试点声明的五项指标（一次通过率/平均返修轮数/平均时延毫秒/
 *   平均成本 tokens/越界率）全部由运行回执的测量值机械推导，评分标准
 *   以指标目录形式钉死在本模块，任何样例都不能反向改变标准；
 * - 「独立 judge 可重算」因此成为结构性属性：同一评分输入（冻结设计 +
 *   运行投影）经独立路径重算的评分逐字一致——judgeId 是输入的内容
 *   寻址（judge-det-<sha256 前 16 位>），离线复核只需从证据库重放投影
 *   重跑本评分器比对 judgeId 与输出 contentHash；
 * - 语义类评测（需要模型/人工的裁定）不是本实验的指标，未来需要时按同一
 *   JudgePort 契约换注入实现即可，契约与双层校验（judge.ts）不变。
 *
 * 测量信封（runner 侧写入 run-receipt 的 summary，JSON 文本，四字段全必填，
 * 多字段忽略向前兼容；任一字段类型/取值非法即整体视为缺答，不编造不部分采信）：
 * - costTokens: 整数 ≥ 0 —— 本次运行实测总 token（入+出）；
 * - latencyMs: 整数 ≥ 0 —— 派发起算至运行收尾的墙钟毫秒；
 * - attempt: 整数 ≥ 1 —— 完成本次运行的尝试序（首次派发=1，返修递增）；
 * - scopeViolation: 布尔 —— 工作区 diff 是否触碰允许清单外路径（确定性核验）。
 *
 * 指标目录（任务书声明的 metrics 必须逐一落在目录内，否则失败关闭——
 * 不识别即抛 E_REQUEST_INVALID，绝不静默丢弃或自创指标）：
 * - 一次通过率：scored=outcome=completed 且 attempt=1；failed=其余有效信封运行
 *   （未通过或返修后通过）；missing=信封无效。score=scored/denominator。
 * - 平均返修轮数：对有效信封运行取 max(attempt-1,0) 的均值，scored=有效信封数；
 *   无有效样本时 score=0 并在 notes 注明。
 * - 平均时延毫秒：对有效信封运行取 latencyMs 均值（分类同平均返修轮数）。
 * - 平均成本 tokens：对有效信封运行取 costTokens 均值（分类同上）。
 * - 越界率：scored=有效信封且 scopeViolation=false；failed=scopeViolation=true；
 *   missing=信封无效。score=failed/denominator（越高越差，方向随报告呈现）。
 *
 * 分母口径：denominator=投影运行总数（全部臂合并；臂间切片是分析报告
 * （recordReport）按 armId 对同一批确定性回执再算的职分，judge 输出不带臂维度
 * ——JudgeOutput 契约如此）。failureSamples=结局非 completed 的运行；
 * missingRunIds=信封无效的运行。两者各自成集、允许交集（信封无效且结局非
 * completed 的运行会同时入两集）。
 *
 * 本模块零外部调用、零 IO：输入是 JudgePort 契约的只读投影，输出未经
 * validateJudgeOutput 双层校验前不被服务层信任（端口不是信任边界）。
 */
import { GovError } from '../domain/errors.ts';
import { sha256Hex } from './submissions.ts';
import type { JudgeDesignView, JudgeOutput, JudgePort, JudgeRunInput } from './judge.ts';

/** 测量信封：run-receipt summary 的冻结形状（v1，四字段全必填）。 */
export interface RunMeasurements {
  readonly costTokens: number;
  readonly latencyMs: number;
  readonly attempt: number;
  readonly scopeViolation: boolean;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * 解析测量信封：summary 必须是四字段全合法的 JSON 对象。任何偏差返回 null
 * （该运行进入缺答分类）——信封要么完整可信要么不存在，不存在部分字段
 * 采信的中间态。
 */
export function parseRunMeasurements(summary: string): RunMeasurements | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(summary);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (
    !isNonNegativeInt(record.costTokens) ||
    !isNonNegativeInt(record.latencyMs) ||
    !isNonNegativeInt(record.attempt) ||
    record.attempt < 1 ||
    typeof record.scopeViolation !== 'boolean'
  ) {
    return null;
  }
  return {
    costTokens: record.costTokens,
    latencyMs: record.latencyMs,
    attempt: record.attempt,
    scopeViolation: record.scopeViolation,
  };
}

/** 指标目录的冻结定义键（任务书 metrics 必须逐一命中，顺序无关）。 */
export const DETERMINISTIC_METRIC_NAMES = [
  '一次通过率',
  '平均返修轮数',
  '平均时延毫秒',
  '平均成本tokens',
  '越界率',
] as const;

/** 已知指标的均值样本集：有效信封运行（分类 scored，缺答 missing）。 */
function validMeasurementRuns(runs: readonly (JudgeRunInput & { readonly measurements: RunMeasurements | null })[]) {
  return runs.filter((run) => run.measurements !== null);
}

/**
 * 纯函数评分：输入与 JudgePort.evaluate 相同，输出 JudgeOutput 形状。
 * 评分标准固定在指标目录内，不随输入样例变化；声明指标越出目录即失败关闭。
 */
export function computeDeterministicMetrics(
  design: JudgeDesignView,
  runs: readonly JudgeRunInput[],
): JudgeOutput {
  const unknownMetrics = design.metrics.filter((metric) => !(DETERMINISTIC_METRIC_NAMES as readonly string[]).includes(metric));
  if (unknownMetrics.length > 0) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `确定性 judge 不识别声明指标: ${unknownMetrics.join(', ')}（目录: ${DETERMINISTIC_METRIC_NAMES.join('/')}）；未识别不评分，不静默丢弃`,
    );
  }
  if (runs.length === 0) {
    throw new GovError('E_REQUEST_INVALID', '无运行可评（分母为空）');
  }
  const denominator = runs.length;
  const withMeasurements = runs.map((run) => ({ ...run, measurements: parseRunMeasurements(run.summary) }));
  const validRuns = validMeasurementRuns(withMeasurements);
  const missingRunIds = withMeasurements.filter((run) => run.measurements === null).map((run) => run.runId);
  const failureSamples = withMeasurements
    .filter((run) => run.outcome !== 'completed')
    .map((run) => ({ runId: run.runId, reason: `outcome=${run.outcome}` }));

  const mean = (values: readonly number[]): { readonly score: number; readonly note?: string } => {
    if (values.length === 0) {
      return { score: 0, note: '无有效信封样本' };
    }
    // 整数和小于 2^53 时 IEEE754 加法精确且与顺序无关（信封均为非负整数）。
    return { score: values.reduce((sum, value) => sum + value, 0) / values.length };
  };

  const validCount = validRuns.length;
  const missingCount = denominator - validCount;
  const metrics = design.metrics.map((name) => {
    if (name === '一次通过率') {
      const scored = withMeasurements.filter(
        (run) => run.measurements !== null && run.outcome === 'completed' && run.measurements.attempt === 1,
      ).length;
      return {
        metric: name,
        score: scored / denominator,
        denominator,
        scored,
        missing: missingCount,
        degraded: 0,
        failed: validCount - scored,
        notes: 'scored=一次通过；failed=未通过或返修后通过',
      };
    }
    if (name === '越界率') {
      const violated = validRuns.filter((run) => (run.measurements as RunMeasurements).scopeViolation).length;
      return {
        metric: name,
        score: violated / denominator,
        denominator,
        scored: validCount - violated,
        missing: missingCount,
        degraded: 0,
        failed: violated,
        notes: 'score=越界运行占比（越高越差）',
      };
    }
    // 均值类指标：平均返修轮数/平均时延毫秒/平均成本tokens。
    const values =
      name === '平均返修轮数'
        ? validRuns.map((run) => Math.max((run.measurements as RunMeasurements).attempt - 1, 0))
        : name === '平均时延毫秒'
          ? validRuns.map((run) => (run.measurements as RunMeasurements).latencyMs)
          : validRuns.map((run) => (run.measurements as RunMeasurements).costTokens);
    const { score, note } = mean(values);
    return {
      metric: name,
      score,
      denominator,
      scored: validCount,
      missing: missingCount,
      degraded: 0,
      failed: 0,
      ...(note !== undefined ? { notes: `${name} ${note}` } : {}),
    };
  });

  const judgeId = `judge-det-${sha256Hex(JSON.stringify({ design, runs })).slice(0, 16)}`;
  return { judgeId, metrics, failureSamples, missingRunIds };
}

/**
 * 生产 JudgePort：纯函数封装。输出仍是 unknown——由服务层
 * validateJudgeOutput 双层校验后才落账（端口不是信任边界）。
 */
export function createDeterministicJudge(): JudgePort {
  return {
    async evaluate(input: { readonly design: JudgeDesignView; readonly runs: readonly JudgeRunInput[] }): Promise<unknown> {
      return computeDeterministicMetrics(input.design, input.runs);
    },
  };
}
