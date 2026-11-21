/**
 * P3.4 指标服务·对照实验试点（P3.2）重算单测：
 * 五指标/臂级切片/符号检验全部从 canonical runs.jsonl 逐行重算，并与
 * 落盘权威值（analysis-arm-slices.json、run-202611210452-final-summary.json）
 * 断言一致；幽灵/取消/预检探针行保留在 invalidSamples、不进分母；
 * 幽灵行混入 canonical 时配对完整性校验必须失败关闭。
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { computePilotEvaluation, exactTwoSidedSignP } from '../../../src/services/metrics.ts';
import { GovError } from '../../../src/domain/errors.ts';

const repoRoot = join(import.meta.dirname, '../../..');
const RECEIPTS = 'docs/pilots/experiment/receipts';

function experimentMetrics() {
  return computePilotEvaluation(repoRoot).experiment;
}

test('实验：canonical 分母 16 = 8 case × 2 臂，canonical 行数=批预算用量', () => {
  const metrics = experimentMetrics();
  assert.equal(metrics.runsTotal, 16);
  assert.equal(metrics.caseCount, 8);
  assert.equal(metrics.budget.usedRuns, 16);
  assert.ok(metrics.budget.usedRuns <= metrics.budget.maxRuns);
  assert.ok(metrics.batchWallSeconds <= 43200);
});

test('实验：五指标整体重算=judge 落盘口径（一次通过 16/16、返修 0、时延 37286.5、成本 128767.375、越界 0）', () => {
  const metrics = experimentMetrics();
  assert.equal(metrics.overall.firstPassRate, 1);
  assert.equal(metrics.overall.meanRepairRounds, 0);
  assert.equal(metrics.overall.meanLatencyMs, 37286.5);
  assert.equal(metrics.overall.meanCostTokens, 128767.375);
  assert.equal(metrics.overall.scopeViolationRate, 0);
  assert.equal(metrics.overall.missingEnvelopes, 0);
});

test('实验：臂级切片重算=analysis-arm-slices.json 落盘值（服务层另有逐字段比对失败关闭）', () => {
  const metrics = experimentMetrics();
  const deepseek = metrics.byArm.find((arm) => arm.armId === 'deepseek');
  const kimi = metrics.byArm.find((arm) => arm.armId === 'kimi-for-coding');
  assert.ok(deepseek !== undefined && kimi !== undefined);
  assert.equal(deepseek.validEnvelopes, 8);
  assert.equal(kimi.validEnvelopes, 8);
  assert.equal(deepseek.meanLatencyMs, 26679.875);
  assert.equal(deepseek.medianLatencyMs, 24380.5);
  assert.equal(kimi.meanLatencyMs, 47893.125);
  assert.equal(kimi.medianLatencyMs, 47042.0);
  assert.equal(deepseek.meanCostTokens, 128804.875);
  assert.equal(deepseek.medianCostTokens, 124629.0);
  assert.equal(kimi.meanCostTokens, 128729.875);
  assert.equal(kimi.medianCostTokens, 130480.0);
  assert.equal(deepseek.firstPassCount, 8);
  assert.equal(kimi.firstPassCount, 8);
  // 落盘值直接从原始分析产物读，双路径比对。
  const onDisk = JSON.parse(readFileSync(join(repoRoot, RECEIPTS, 'analysis-arm-slices.json'), 'utf8')) as {
    slices: { armId: string; meanLatencyMs: number; meanCostTokens: number }[];
  };
  for (const slice of onDisk.slices) {
    const mine = metrics.byArm.find((arm) => arm.armId === slice.armId);
    assert.ok(mine !== undefined);
    assert.equal(mine.meanLatencyMs, slice.meanLatencyMs);
    assert.equal(mine.meanCostTokens, slice.meanCostTokens);
  }
});

test('实验：符号检验重算=final-summary 权威值（时延 p=0.0703125、成本 p=0.7265625、三指标全平局机械 p=0.0078125）', () => {
  const metrics = experimentMetrics();
  const byMetric = new Map(metrics.pairedSignTests.map((result) => [result.metric, result]));
  const latency = byMetric.get('时延');
  const cost = byMetric.get('成本');
  assert.ok(latency !== undefined && cost !== undefined);
  assert.equal(latency.n, 8);
  assert.equal(latency.wPlus, 1);
  assert.equal(latency.wMinus, 7);
  assert.equal(latency.ties, 0);
  assert.equal(latency.allTies, false);
  assert.equal(latency.p, 0.0703125);
  assert.equal(cost.wPlus, 5);
  assert.equal(cost.wMinus, 3);
  assert.equal(cost.p, 0.7265625);
  for (const metric of ['一次通过率', '返修轮数', '越界率']) {
    const result = byMetric.get(metric);
    assert.ok(result !== undefined, metric);
    assert.equal(result.allTies, true, `${metric} 应全平局`);
    assert.equal(result.ties, 8);
    assert.equal(result.p, 0.0078125, `${metric} 钉死口径机械 p`);
  }
  // 与最终权威摘要逐位比对（该文件是 P3.4 的唯一读取入口）。
  const finalSummary = JSON.parse(
    readFileSync(join(repoRoot, RECEIPTS, 'run-202611210452-final-summary.json'), 'utf8'),
  ) as {
    signTests: Record<string, { wPlus?: number; ties?: number; p?: number; pinnedRuleMechanicalP?: number }>;
  };
  const disk = (metric: string): { wPlus?: number; ties?: number; p?: number; pinnedRuleMechanicalP?: number } => {
    const entry = finalSummary.signTests[metric];
    assert.ok(entry !== undefined, `final-summary 缺 ${metric}`);
    return entry;
  };
  const mine = (metric: string) => {
    const entry = byMetric.get(metric);
    assert.ok(entry !== undefined, `重算缺 ${metric}`);
    return entry;
  };
  assert.equal(disk('时延').p, mine('时延').p);
  assert.equal(disk('时延').wPlus, mine('时延').wPlus);
  assert.equal(disk('成本').p, mine('成本').p);
  assert.equal(disk('成本').wPlus, mine('成本').wPlus);
  assert.equal(disk('一次通过率').pinnedRuleMechanicalP, mine('一次通过率').p);
});

test('实验：精确二项算术独立锚点（分数直算，不依赖回执）', () => {
  // W=0: 2·C(8,0)/256=2/256；W=1: 2·9/256=18/256；W=5: 2·93/256=186/256；W=4 对称截断为 1。
  assert.equal(exactTwoSidedSignP(8, 0), 2 / 256);
  assert.equal(exactTwoSidedSignP(8, 1), 18 / 256);
  assert.equal(exactTwoSidedSignP(8, 5), 186 / 256);
  assert.equal(exactTwoSidedSignP(8, 4), 1);
  assert.equal(exactTwoSidedSignP(1, 0), 1);
  assert.throws(() => exactTwoSidedSignP(8, 9), GovError);
});

test('实验：无效样本保留——幽灵 5 行 + 取消 1 行 + 预检探针 43450 tok，均不进 canonical 分母', () => {
  const metrics = experimentMetrics();
  assert.equal(metrics.invalidSamples.ghostRunIds.length, 5);
  assert.ok(metrics.invalidSamples.ghostRunIds.every((runId) => runId.includes('-deepseek-') || runId.includes('-kimi-for-coding-')));
  assert.equal(metrics.invalidSamples.cancelledRunRows, 1);
  assert.equal(metrics.invalidSamples.preflightProbeTokens, 22331 + 21119);
  assert.equal(metrics.runsTotal, 16, '无效样本不得混入 canonical 分母');
});

test('实验：单一主要变量成立——两臂载体一致、每臂 wire 模型唯一、kimi 臂标签≠wire 模型（k3.1-pro）', () => {
  const metrics = experimentMetrics();
  assert.equal(metrics.singlePrimaryVariableHeld.carrierBalancedAcrossArms, true);
  assert.equal(metrics.singlePrimaryVariableHeld.wireModelConstantPerArm, true);
  const kimi = metrics.byArm.find((arm) => arm.armId === 'kimi-for-coding');
  assert.ok(kimi !== undefined);
  assert.equal(kimi.wireModels.length, 1);
  const kimiWire = kimi.wireModels[0];
  assert.ok(kimiWire !== undefined);
  assert.match(kimiWire, /^k3\.1-pro\[1m\]×8$/);
  const deepseek = metrics.byArm.find((arm) => arm.armId === 'deepseek');
  assert.ok(deepseek !== undefined);
  const deepseekWire = deepseek.wireModels[0];
  assert.ok(deepseekWire !== undefined);
  assert.match(deepseekWire, /^deepseek-v4\.1-flash\[1m\]×8$/);
});

test('实验：信封-逐 run meta 对账 16/16、验收输出全过、决定引用权威摘要', () => {
  const metrics = experimentMetrics();
  assert.equal(metrics.metaReconciled, 16);
  assert.equal(metrics.acceptanceOutputsPass, 16);
  assert.equal(metrics.decision.outcome, 'shelve');
  assert.match(metrics.decision.judgeId, /^judge-det-/);
  assert.equal(metrics.decision.supersededKeptUntouched, true);
});

test('实验：judge 输入投影缺口如实登记为缺数据面', () => {
  const metrics = experimentMetrics();
  assert.ok(metrics.missingFaces.some((face) => face.face === 'judge 输入投影' && face.kind === 'missing'));
});
