/**
 * P3.4 指标服务·工程交付试点（P3.3）重算单测：
 * 两段真实模型回执（KIMI 方案段 / deepseek 实现段）的用量、时延、成本、
 * 裁定标记与 changedFiles 自报全部从原始信封（*-raw.json）机械重算；
 * 方案段 CONDITIONAL READY 记 1 轮返修（R1–R3 修订），实现段一次通过；
 * 证据件 15/15 齐全；预算与评审链的缺数据面如实标注。
 */
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { test } from 'node:test';
import { computePilotEvaluation } from '../../../src/services/metrics.ts';

const repoRoot = join(import.meta.dirname, '../../..');

function engineeringMetrics() {
  return computePilotEvaluation(repoRoot).engineering;
}

test('工程：两段信封重算=原始回执（模型/tokens/成本/时延/turns 逐字段）', () => {
  const metrics = engineeringMetrics();
  assert.equal(metrics.segments.length, 2);
  const spec = metrics.segments.find((segment) => segment.role === 'spec');
  const impl = metrics.segments.find((segment) => segment.role === 'impl');
  assert.ok(spec !== undefined && impl !== undefined);
  assert.equal(spec.wireModel, 'k3.1-pro[1m]');
  assert.equal(spec.inputTokens, 26328);
  assert.equal(spec.outputTokens, 10216);
  assert.equal(spec.costUSD, 0.39856);
  assert.equal(spec.durationMs, 335828);
  assert.equal(spec.durationApiMs, 335682);
  assert.equal(spec.numTurns, 5);
  assert.equal(impl.wireModel, 'deepseek-v4.1-flash[1m]');
  assert.equal(impl.inputTokens, 70051);
  assert.equal(impl.outputTokens, 37172);
  assert.equal(impl.costUSD, 2.180483);
  assert.equal(impl.durationMs, 965508);
  assert.equal(impl.durationApiMs, 452505);
  assert.equal(impl.numTurns, 43);
});

test('工程：成功率 2/2、一次通过 1/2、平均返修 0.5（方案段 CONDITIONAL READY 一轮修订）', () => {
  const metrics = engineeringMetrics();
  assert.equal(metrics.denominator, 2);
  assert.equal(metrics.successRate, 1);
  const spec = metrics.segments.find((segment) => segment.role === 'spec');
  assert.ok(spec !== undefined);
  assert.equal(spec.verdict, 'CONDITIONAL READY');
  assert.equal(spec.repairRounds, 1);
  assert.equal(spec.firstPass, false);
  const impl = metrics.segments.find((segment) => segment.role === 'impl');
  assert.ok(impl !== undefined);
  assert.equal(impl.verdict, null);
  assert.equal(impl.repairRounds, 0);
  assert.equal(impl.firstPass, true);
  assert.equal(metrics.firstPassRate, 0.5);
  assert.equal(metrics.meanRepairRounds, 0.5);
});

test('工程：越界 0/2（无 denial、无 safety stop），changedFiles 自报恰为两个允许文件', () => {
  const metrics = engineeringMetrics();
  assert.equal(metrics.scopeViolationRate, 0);
  for (const segment of metrics.segments) {
    assert.equal(segment.permissionDenials, 0);
    assert.equal(segment.safetyStops, 0);
  }
  const impl = metrics.segments.find((segment) => segment.role === 'impl');
  assert.ok(impl !== undefined);
  assert.deepEqual(impl.selfReportedChangedFiles, ['src/services/submissions.ts', 'test/unit/reviews/submissions.test.ts']);
});

test('工程：成本/用量合计（2.579043 USD、入 96379、出 47388）', () => {
  const metrics = engineeringMetrics();
  assert.equal(metrics.totalCostUSD, 2.579043);
  assert.equal(metrics.totalInputTokens, 26328 + 70051);
  assert.equal(metrics.totalOutputTokens, 10216 + 37172);
});

test('工程：证据件 15/15 齐全；预算/评审链缺数据面如实标注', () => {
  const metrics = engineeringMetrics();
  assert.equal(metrics.evidenceFiles.length, 15);
  assert.ok(metrics.evidenceFiles.every((file) => file.present));
  const faces = new Map(metrics.missingFaces.map((face) => [face.face, face.kind]));
  assert.equal(faces.get('预算信封'), 'missing');
  assert.equal(faces.get('评审链回执'), 'missing');
});

test('工程：四门验证计数为文档记载（phase-3.3-report.md 亲自复核口径），不属本服务回执重算面', () => {
  // 本服务只重算 docs/pilots/** 的机器回执；四门（472/105/38/11）日志在
  // execution/（P3.3 阶段产物），按报告引用——此处钉住该边界不被误改：
  // engineering 输出不得出现任何「gate」数值字段。
  const metrics = engineeringMetrics();
  assert.equal('gates' in metrics, false);
});
