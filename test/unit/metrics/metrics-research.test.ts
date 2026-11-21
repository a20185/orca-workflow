/**
 * P3.4 指标服务·研究试点（P3.1）重算单测：
 * 全部数值从 docs/pilots/research/ 原始回执机械重算，并与落盘权威值
 * （0153 summary 的 claimsTotal/unknownClaims）断言一致；
 * 阴性样本（quota-wall 中断代 / 13 源全败代）必须原样保留；
 * 缺数据面（成本/时延/wire 模型）如实标注，不代填。
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { computePilotEvaluation } from '../../../src/services/metrics.ts';

const repoRoot = join(import.meta.dirname, '../../..');

test('研究：计划/采集成功率 13/13，预算三项全在界内', () => {
  const { research } = computePilotEvaluation(repoRoot);
  assert.equal(research.plannedSources, 13);
  assert.equal(research.recordedSources, 13);
  assert.equal(research.successRate, 1);
  assert.ok(research.sourceBytesTotal <= research.budget.maxSourceBytes, `字节预算越界: ${research.sourceBytesTotal}`);
  assert.ok(research.wallSeconds <= research.budget.maxWallSeconds, `墙钟预算越界: ${research.wallSeconds}`);
  assert.equal(research.budget.maxSources, 16);
});

test('研究：主张重算=落盘权威值（63 总 / 8 unknown / 55 有据）', () => {
  const { research } = computePilotEvaluation(repoRoot);
  assert.equal(research.claimsTotal, 63);
  assert.equal(research.unknownClaims, 8);
  assert.equal(research.sourcedClaims, 55);
  // 落盘值直接从原始 summary 读（不经服务层），两路径独立比对。
  const summary = JSON.parse(
    readFileSync(join(repoRoot, 'docs/pilots/research/receipts/run-202611210153-summary.json'), 'utf8'),
  ) as { claimsTotal: number; unknownClaims: number };
  assert.equal(research.claimsTotal, summary.claimsTotal);
  assert.equal(research.unknownClaims, summary.unknownClaims);
});

test('研究：主张-来源双向互查干净（无悬挂引用、无未被引用来源）', () => {
  const { research } = computePilotEvaluation(repoRoot);
  assert.deepEqual(research.danglingClaimRefs, []);
  assert.deepEqual(research.unreferencedEvidenceIds, []);
});

test('研究：一次通过 12/13（burr-durable 一次重令），平均返修 1/13', () => {
  const { research } = computePilotEvaluation(repoRoot);
  assert.equal(research.redispatchedSources.length, 1);
  const redispatch = research.redispatchedSources[0];
  assert.ok(redispatch !== undefined);
  assert.match(redispatch.sourceId, /^burr-durable/);
  assert.equal(research.firstPassRate, 12 / 13);
  assert.equal(research.meanRepairRounds, 1 / 13);
});

test('研究：阴性样本保留——0142 quota-wall 中断 13 源 pending，r-0147 全败 13 源 shelve', () => {
  const { research } = computePilotEvaluation(repoRoot);
  assert.equal(research.negativeSamples.quotaWallInterruption.pendingSources, 13);
  assert.equal(research.negativeSamples.quotaWallInterruption.stamp, '202611210142');
  assert.equal(research.negativeSamples.failedDispatchRun.failedSources, 13);
  assert.equal(research.negativeSamples.failedDispatchRun.decision, 'shelve');
});

test('研究：缺数据面如实标注（成本/时延/wire 模型 missing，越界 not-applicable）', () => {
  const { research } = computePilotEvaluation(repoRoot);
  const faces = new Map(research.missingFaces.map((face) => [face.face, face.kind]));
  assert.equal(faces.get('成本'), 'missing');
  assert.equal(faces.get('时延'), 'missing');
  assert.equal(faces.get('wire 模型'), 'missing');
  assert.equal(faces.get('越界率'), 'not-applicable');
});

test('研究：证据件齐全 + 原始件不可离线重验（P3.1 评审遗留限制如实登记）', () => {
  const { research } = computePilotEvaluation(repoRoot);
  assert.ok(research.evidenceFiles.every((file) => file.present));
  assert.equal(research.offlineRevalidatable, false);
});
