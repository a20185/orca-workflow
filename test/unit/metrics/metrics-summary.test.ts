/**
 * P3.4 指标服务·汇总与落盘一致性单测（Verification gate 的落点）：
 * - computePilotEvaluation 从原始回执重算的完整输出 === docs/evaluation/
 *   metrics-summary.json 落盘值（deepEqual，逐字段）；
 * - summaryId 内容寻址稳定：同输入同 id；任一输入回执内容变动即变 id；
 * - 失败关闭：回执缺失/幽灵行混入 canonical/信封字段非法 → E_REQUEST_INVALID，
 *   不编造、不静默跳过。
 */
import { strict as assert } from 'node:assert';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { computePilotEvaluation, writeEvaluationSummary } from '../../../src/services/metrics.ts';
import { GovError } from '../../../src/domain/errors.ts';

const repoRoot = join(import.meta.dirname, '../../..');
const tempRoots: string[] = [];

after(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function tempRepoCopy(): string {
  const root = mkdtempSync(join(tmpdir(), 'p34-metrics-'));
  tempRoots.push(root);
  cpSync(join(repoRoot, 'docs/pilots'), join(root, 'docs/pilots'), { recursive: true });
  return root;
}

test('汇总：重算 === 落盘 metrics-summary.json（deepEqual 逐字段）', () => {
  const summaryPath = join(repoRoot, 'docs/evaluation/metrics-summary.json');
  assert.ok(existsSync(summaryPath), 'docs/evaluation/metrics-summary.json 必须已落盘');
  const onDisk = JSON.parse(readFileSync(summaryPath, 'utf8')) as unknown;
  const recomputed = computePilotEvaluation(repoRoot);
  assert.deepEqual(recomputed, onDisk);
});

test('汇总：summaryId 内容寻址——同输入稳定、输入变动即变', () => {
  const first = computePilotEvaluation(repoRoot);
  const second = computePilotEvaluation(repoRoot);
  assert.equal(first.summaryId, second.summaryId);
  assert.match(first.summaryId, /^metrics-p34-[0-9a-f]{16}$/);

  const tampered = tempRepoCopy();
  const sourcesPath = join(tampered, 'docs/pilots/research/sources.json');
  writeFileSync(sourcesPath, `${readFileSync(sourcesPath, 'utf8')}\n`, 'utf8');
  const changed = computePilotEvaluation(tampered);
  assert.notEqual(changed.summaryId, first.summaryId);
});

test('汇总：writeEvaluationSummary 产物与 computePilotEvaluation 逐字一致（幂等重生成）', () => {
  const temp = tempRepoCopy();
  writeEvaluationSummary(temp);
  const written = JSON.parse(readFileSync(join(temp, 'docs/evaluation/metrics-summary.json'), 'utf8')) as unknown;
  assert.deepEqual(written, computePilotEvaluation(temp));
  // 幂等：再写一次内容不变。
  writeEvaluationSummary(temp);
  assert.deepEqual(
    JSON.parse(readFileSync(join(temp, 'docs/evaluation/metrics-summary.json'), 'utf8')) as unknown,
    written,
  );
});

test('失败关闭：研究权威 summary 缺失 → E_REQUEST_INVALID', () => {
  const temp = tempRepoCopy();
  rmSync(join(temp, 'docs/pilots/research/receipts/run-202611210153-summary.json'));
  assert.throws(() => computePilotEvaluation(temp), (error: unknown) => {
    assert.ok(error instanceof GovError);
    assert.equal(error.code, 'E_REQUEST_INVALID');
    assert.match(error.message, /run-202611210153-summary/);
    return true;
  });
});

test('失败关闭：幽灵行混入 canonical runs.jsonl → 配对完整性校验抛错', () => {
  const temp = tempRepoCopy();
  const runsPath = join(temp, 'docs/pilots/experiment/receipts/runs.jsonl');
  // 复制 c01 deepseek 行并改成幽灵主题后缀形态（全 caseId runId）——P3.2 烟测门捕获的同一入侵形状。
  const lines = readFileSync(runsPath, 'utf8').trim().split('\n');
  const firstLine = lines[0];
  assert.ok(firstLine !== undefined);
  const ghost = JSON.parse(firstLine) as Record<string, unknown>;
  ghost.runId = 'c01-clamp-number-deepseek-a1';
  writeFileSync(runsPath, `${[...lines, JSON.stringify(ghost)].join('\n')}\n`, 'utf8');
  assert.throws(() => computePilotEvaluation(temp), (error: unknown) => {
    assert.ok(error instanceof GovError);
    assert.equal(error.code, 'E_REQUEST_INVALID');
    assert.match(error.message, /配对不完整/);
    return true;
  });
});

test('失败关闭：runs.jsonl 缺一行（7 case 配对）→ 抛错', () => {
  const temp = tempRepoCopy();
  const runsPath = join(temp, 'docs/pilots/experiment/receipts/runs.jsonl');
  const lines = readFileSync(runsPath, 'utf8').trim().split('\n');
  writeFileSync(runsPath, `${lines.slice(0, 14).join('\n')}\n`, 'utf8'); // 丢掉 c08 两行
  assert.throws(() => computePilotEvaluation(temp), (error: unknown) => {
    assert.ok(error instanceof GovError);
    assert.equal(error.code, 'E_REQUEST_INVALID');
    return true;
  });
});

test('失败关闭：runId 重复 → 抛错', () => {
  const temp = tempRepoCopy();
  const runsPath = join(temp, 'docs/pilots/experiment/receipts/runs.jsonl');
  const lines = readFileSync(runsPath, 'utf8').trim().split('\n');
  const line0 = lines[0];
  const line1 = lines[1];
  assert.ok(line0 !== undefined && line1 !== undefined);
  const duplicate = JSON.parse(line1) as Record<string, unknown>;
  duplicate.caseId = (JSON.parse(line0) as Record<string, unknown>).caseId;
  writeFileSync(runsPath, `${[...lines, JSON.stringify(duplicate)].join('\n')}\n`, 'utf8');
  assert.throws(() => computePilotEvaluation(temp), (error: unknown) => {
    assert.ok(error instanceof GovError);
    assert.equal(error.code, 'E_REQUEST_INVALID');
    assert.match(error.message, /runId 重复/);
    return true;
  });
});

test('失败关闭：工程段信封缺 modelUsage → 抛错', () => {
  const temp = tempRepoCopy();
  const rawPath = join(temp, 'docs/pilots/engineering/m2-submit-replay/receipts/deepseek-impl-20261121-raw.json');
  const raw = JSON.parse(readFileSync(rawPath, 'utf8')) as Record<string, unknown>;
  delete raw.modelUsage;
  writeFileSync(rawPath, `${JSON.stringify(raw)}\n`, 'utf8');
  assert.throws(() => computePilotEvaluation(temp), (error: unknown) => {
    assert.ok(error instanceof GovError);
    assert.equal(error.code, 'E_REQUEST_INVALID');
    assert.match(error.message, /modelUsage/);
    return true;
  });
});
