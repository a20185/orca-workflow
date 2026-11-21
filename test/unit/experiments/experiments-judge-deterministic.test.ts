/**
 * P3.2 judge 生产实现（确定性回执评分器）单测：
 * - 同一评分输入经「生产实现」与「测试内独立参考实现」两条路径重算逐字一致
 *   （简报 Phase A「同一评分输入可由独立路径重算一致」的落点；参考实现——
 *   含信封解析与指标计算——按 docs/pilots/experiment/DESIGN.md 冻结定义
 *   独立编写，不与实现共享代码；生产 parseRunMeasurements 的解析边界另由
 *   12 形态直测锁定）；
 * - judgeId 内容寻址稳定：同输入重算同 id，离线复核可比对；
 * - 测量信封缺答口径：信封无效整体缺答（不部分采信）、不编造；
 * - 声明指标越出目录失败关闭（不静默丢弃/自创指标）；
 * - 服务层端到端：注入生产 judge 走 evaluateRuns 落 metric 证据 + judge 事件，
 *   从证据库重放投影重算与首评逐字一致，复算沿修正链追加（只增不改）。
 */
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import {
  computeDeterministicMetrics,
  createDeterministicJudge,
  DETERMINISTIC_METRIC_NAMES,
  parseRunMeasurements,
  type RunMeasurements,
} from '../../../src/services/judge-deterministic.ts';
import { sha256Hex } from '../../../src/services/submissions.ts';
import {
  collectJudgeRuns,
  validateJudgeOutput,
  type JudgeDesignView,
  type JudgeOutput,
  type JudgeRunInput,
} from '../../../src/services/judge.ts';
import { createExperimentService, loadExperimentDesign } from '../../../src/services/experiments.ts';
import { listWorkflowEvidence } from '../../../src/services/workflow-state.ts';
import { createExperimentHost, setupDesignReviewTask, type ExperimentHost } from './testing.ts';
import { expectGovError } from '../claims/testing.ts';

const hosts: ExperimentHost[] = [];

function host(): ExperimentHost {
  const h = createExperimentHost();
  hosts.push(h);
  return h;
}

after(async () => {
  for (const h of hosts) {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// 夹具：冻结设计与六条运行（两臂、通过/返修/失败/缺信封/中止全覆盖）
// ---------------------------------------------------------------------------

function designView(metrics?: readonly string[]): JudgeDesignView {
  return {
    baseline: 'deepseek 通道',
    metrics: metrics ?? [...DETERMINISTIC_METRIC_NAMES],
    primaryVariable: '模型通道',
    fixedInputs: ['同一 case 序列', '同一验收器', '同一预算'],
    sampleStrategy: '8 case × 2 臂配对',
    stoppingRule: 'case 序列跑完或预算耗尽',
    arms: [
      { armId: 'deepseek', isBaseline: true, value: 'deepseek' },
      { armId: 'kimi-for-coding', isBaseline: false, value: 'kimi-for-coding' },
    ],
  };
}

function envelope(input: RunMeasurements): string {
  return JSON.stringify(input);
}

function run(
  runId: string,
  armId: string,
  outcome: 'completed' | 'failed' | 'aborted',
  summary: string,
): JudgeRunInput {
  return { runId, armId, outcome, summary, exitCode: outcome === 'completed' ? 0 : 1, contentHash: null };
}

function fixtureRuns(): JudgeRunInput[] {
  return [
    run('r1', 'deepseek', 'completed', envelope({ costTokens: 1000, latencyMs: 60000, attempt: 1, scopeViolation: false })),
    run('r2', 'deepseek', 'completed', envelope({ costTokens: 2000, latencyMs: 90000, attempt: 2, scopeViolation: false })),
    run('r3', 'deepseek', 'failed', envelope({ costTokens: 1500, latencyMs: 120000, attempt: 1, scopeViolation: true })),
    run('r4', 'kimi-for-coding', 'completed', envelope({ costTokens: 800, latencyMs: 45000, attempt: 1, scopeViolation: false })),
    run('r5', 'kimi-for-coding', 'completed', '不是信封的自由文本'),
    run('r6', 'kimi-for-coding', 'aborted', envelope({ costTokens: 500, latencyMs: 30000, attempt: 3, scopeViolation: false })),
  ];
}

// 独立参考实现：按 DESIGN.md 冻结定义在测试侧独立编写（刻意不复用实现代码，
// 含信封解析——评审 I-1 修复点）。
interface ReferenceRow {
  readonly metric: string;
  readonly score: number;
  readonly denominator: number;
  readonly scored: number;
  readonly missing: number;
  readonly degraded: number;
  readonly failed: number;
  readonly notes?: string;
}

/**
 * 测试侧独立信封解析：按 DESIGN.md §5 冻结语义实现，刻意与生产
 * parseRunMeasurements 不共享代码（命名/结构/判定写法独立），使
 * deepEqual 能锁住两侧在直测形态之外的隐性漂移。
 */
interface RefEnvelope {
  readonly costTokens: number;
  readonly latencyMs: number;
  readonly attempt: number;
  readonly scopeViolation: boolean;
}

function refParseEnvelope(summary: string): RefEnvelope | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(summary);
  } catch {
    return null;
  }
  if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return null;
  }
  const box = decoded as Record<string, unknown>;
  const cost = box['costTokens'];
  const millis = box['latencyMs'];
  const tried = box['attempt'];
  const scope = box['scopeViolation'];
  const wholeAtLeast = (n: unknown, floor: number): n is number =>
    typeof n === 'number' && Number.isInteger(n) && n >= floor;
  if (!wholeAtLeast(cost, 0) || !wholeAtLeast(millis, 0) || !wholeAtLeast(tried, 1)) {
    return null;
  }
  if (typeof scope !== 'boolean') {
    return null;
  }
  return { costTokens: cost, latencyMs: millis, attempt: tried, scopeViolation: scope };
}

function referenceMetrics(design: JudgeDesignView, runs: readonly JudgeRunInput[]): JudgeOutput {
  const parsed = runs.map((r) => ({ run: r, m: refParseEnvelope(r.summary) }));
  const valid = parsed.filter((p) => p.m !== null);
  const denominator = runs.length;
  const missingCount = denominator - valid.length;
  const mean = (values: readonly number[]): number =>
    values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length;
  const rows: ReferenceRow[] = design.metrics.map((name) => {
    if (name === '一次通过率') {
      const scored = valid.filter(
        (p) => p.m !== null && p.run.outcome === 'completed' && (p.m as RefEnvelope).attempt === 1,
      ).length;
      return {
        metric: name,
        score: scored / denominator,
        denominator,
        scored,
        missing: missingCount,
        degraded: 0,
        failed: valid.length - scored,
        notes: 'scored=一次通过；failed=未通过或返修后通过',
      };
    }
    if (name === '越界率') {
      const violated = valid.filter((p) => (p.m as RefEnvelope).scopeViolation).length;
      return {
        metric: name,
        score: violated / denominator,
        denominator,
        scored: valid.length - violated,
        missing: missingCount,
        degraded: 0,
        failed: violated,
        notes: 'score=越界运行占比（越高越差）',
      };
    }
    const values =
      name === '平均返修轮数'
        ? valid.map((p) => Math.max((p.m as RefEnvelope).attempt - 1, 0))
        : name === '平均时延毫秒'
          ? valid.map((p) => (p.m as RefEnvelope).latencyMs)
          : valid.map((p) => (p.m as RefEnvelope).costTokens);
    const row: ReferenceRow = {
      metric: name,
      score: mean(values),
      denominator,
      scored: valid.length,
      missing: missingCount,
      degraded: 0,
      failed: 0,
    };
    if (valid.length === 0) {
      return { ...row, score: 0, notes: `${name} 无有效信封样本` };
    }
    return row;
  });
  return {
    judgeId: `judge-det-${sha256Hex(JSON.stringify({ design, runs })).slice(0, 16)}`,
    metrics: rows,
    failureSamples: parsed
      .filter((p) => p.run.outcome !== 'completed')
      .map((p) => ({ runId: p.run.runId, reason: `outcome=${p.run.outcome}` })),
    missingRunIds: parsed.filter((p) => p.m === null).map((p) => p.run.runId),
  };
}

// ---------------------------------------------------------------------------
// 独立路径重算一致（Phase A 核心验收）
// ---------------------------------------------------------------------------

test('同一评分输入：生产实现与独立参考实现重算逐字一致，且过双层校验', async () => {
  const design = designView();
  const runs = fixtureRuns();
  const judge = createDeterministicJudge();
  const actual = (await judge.evaluate({ design, runs })) as JudgeOutput;
  const expected = referenceMetrics(design, runs);
  assert.deepEqual(actual, expected, '生产实现必须与独立参考实现逐字一致');
  // 输出仍须过服务层双层校验（端口不是信任边界）。
  const validated = validateJudgeOutput(design, actual, new Set(runs.map((r) => r.runId)));
  assert.equal(validated.judgeId, expected.judgeId);
});

test('judgeId 内容寻址：同输入重算同 id；投影重放（模拟离线复核）逐字一致', async () => {
  const design = designView();
  const runs = fixtureRuns();
  const first = computeDeterministicMetrics(design, runs);
  const second = computeDeterministicMetrics(design, [...runs].reverse().reverse());
  assert.deepEqual(second, first, '同一评分输入重算必须逐字一致');
  const expectedId = `judge-det-${sha256Hex(JSON.stringify({ design, runs })).slice(0, 16)}`;
  assert.equal(first.judgeId, expectedId);
});

test('声明指标可为目录子集且顺序任意：只输出声明指标', async () => {
  const design = designView(['越界率', '一次通过率']);
  const runs = fixtureRuns();
  const output = computeDeterministicMetrics(design, runs);
  assert.deepEqual(
    output.metrics.map((m) => m.metric),
    ['越界率', '一次通过率'],
  );
  validateJudgeOutput(design, output, new Set(runs.map((r) => r.runId)));
});

// ---------------------------------------------------------------------------
// 信封解析与缺答口径
// ---------------------------------------------------------------------------

test('parseRunMeasurements：四字段全合法才有效；类型/取值/非对象一律 null', async () => {
  const valid: RunMeasurements = { costTokens: 0, latencyMs: 0, attempt: 1, scopeViolation: false };
  assert.deepEqual(parseRunMeasurements(JSON.stringify(valid)), valid);
  assert.equal(parseRunMeasurements('自由文本'), null);
  assert.equal(parseRunMeasurements('[1,2]'), null);
  assert.equal(parseRunMeasurements('null'), null);
  assert.equal(parseRunMeasurements(JSON.stringify({ ...valid, costTokens: -1 })), null);
  assert.equal(parseRunMeasurements(JSON.stringify({ ...valid, costTokens: 1.5 })), null);
  assert.equal(parseRunMeasurements(JSON.stringify({ ...valid, attempt: 0 })), null);
  assert.equal(parseRunMeasurements(JSON.stringify({ ...valid, attempt: '1' })), null);
  assert.equal(parseRunMeasurements(JSON.stringify({ ...valid, scopeViolation: 'false' })), null);
  assert.equal(parseRunMeasurements(JSON.stringify({ costTokens: 1, latencyMs: 1, attempt: 1 })), null, '缺字段整体无效');
  // 多字段忽略（向前兼容）。
  assert.deepEqual(parseRunMeasurements(JSON.stringify({ ...valid, extra: 'x' })), valid);
});

test('信封无效的运行：全指标缺答、入 missingRunIds、不入 failureSamples', async () => {
  const design = designView();
  const runs = [run('ok-1', 'deepseek', 'completed', envelope({ costTokens: 10, latencyMs: 10, attempt: 1, scopeViolation: false })), run('bad-1', 'deepseek', 'completed', 'not-json')];
  const output = computeDeterministicMetrics(design, runs);
  for (const metric of output.metrics) {
    assert.equal(metric.denominator, 2);
    assert.equal(metric.missing, 1, `${metric.metric} 缺答应为 1`);
    assert.equal(metric.scored + metric.failed + metric.degraded, 1, `${metric.metric} 有效分类合计 1`);
  }
  assert.deepEqual(output.missingRunIds, ['bad-1']);
  assert.deepEqual(output.failureSamples, []);
});

test('均值类指标无有效样本：score=0 且 notes 注明，分母保持运行总数', async () => {
  const design = designView(['平均返修轮数']);
  const runs = [run('bad-1', 'deepseek', 'completed', 'x'), run('bad-2', 'deepseek', 'failed', 'y')];
  const output = computeDeterministicMetrics(design, runs);
  const metric = output.metrics[0];
  assert.ok(metric);
  assert.equal(metric.score, 0);
  assert.equal(metric.denominator, 2);
  assert.equal(metric.scored, 0);
  assert.equal(metric.missing, 2);
  assert.ok(String(metric.notes ?? '').includes('无有效信封样本'));
});

test('声明指标越出目录：失败关闭，不静默丢弃或自创指标', async () => {
  const design = designView(['一次通过率', '模型智商']);
  await expectGovError(
    (async () => computeDeterministicMetrics(design, fixtureRuns()))(),
    'E_REQUEST_INVALID',
    '不识别声明指标',
  );
});

// ---------------------------------------------------------------------------
// 服务层端到端：生产 judge 注入 evaluateRuns，重放投影重算与复算修正链
// ---------------------------------------------------------------------------

/**
 * 宿主默认 service() 注入的是 FakeJudge；本套件验的是生产实现，因此用同一组
 * 假适配器/配置显式构造注入 createDeterministicJudge 的服务（与未装配测试
 * 同型的直连构造）。
 */
function productionJudgeService(h: ExperimentHost) {
  return createExperimentService({
    db: h.db,
    config: h.config,
    orca: h.orca,
    jj: h.deps.jj,
    env: h.deps.env,
    judge: createDeterministicJudge(),
    stepTimeoutMs: h.deps.stepTimeoutMs,
    now: () => new Date(h.clock.nowMs),
  });
}

async function runExperimentToEvaluation(
  h: ExperimentHost,
  taskIdPrefix: string,
): Promise<{ readonly taskId: string; readonly runs: readonly JudgeRunInput[] }> {
  // 任务书指标必须逐一落在确定性 judge 目录内（越出即失败关闭）。臂用通道名，
  // 与 P3.2 试点设计一致（setupRunningTask 的默认设计臂是 baseline/variant-a，
  // 这里需要自定义，故分步声明→锁定→进入运行）。
  const { taskId } = await setupDesignReviewTask(h, {
    taskId: taskIdPrefix,
    maxRuns: 6,
    maxConcurrentRuns: 2,
    metrics: [...DETERMINISTIC_METRIC_NAMES],
  });
  const service = h.service();
  await service.lockDesign('cap-experiment-coord', taskId, {
    primaryVariable: '模型通道',
    fixedInputs: ['同一 case 序列', '同一验收器', '同一预算'],
    sampleStrategy: '8 case × 2 臂配对',
    stoppingRule: 'case 序列跑完或预算耗尽',
    arms: [
      { armId: 'deepseek', isBaseline: true, value: 'deepseek' },
      { armId: 'kimi-for-coding', isBaseline: false, value: 'kimi-for-coding' },
    ],
  });
  await service.beginRuns('cap-experiment-coord', taskId);
  const receipts = [
    { runId: 'c01-deepseek', armId: 'deepseek', outcome: 'completed' as const, summary: envelope({ costTokens: 1000, latencyMs: 60000, attempt: 1, scopeViolation: false }) },
    { runId: 'c01-kimi', armId: 'kimi-for-coding', outcome: 'completed' as const, summary: envelope({ costTokens: 800, latencyMs: 50000, attempt: 1, scopeViolation: false }) },
    { runId: 'c02-deepseek', armId: 'deepseek', outcome: 'failed' as const, summary: envelope({ costTokens: 1200, latencyMs: 110000, attempt: 2, scopeViolation: true }) },
  ];
  for (const receipt of receipts) {
    await service.dispatchRun('cap-c', { taskId, runId: receipt.runId, armId: receipt.armId });
    await service.completeRun('cap-e', { taskId, runId: receipt.runId, summary: receipt.summary, outcome: receipt.outcome, bytes: 50 });
  }
  await service.beginEvaluation('cap-e', taskId);
  return { taskId, runs: collectJudgeRuns(h.db, taskId) };
}

test('evaluateRuns 注入生产 judge：metric 证据与 judge 事件落账，值与独立参考一致', async () => {
  const h = host();
  const { taskId, runs } = await runExperimentToEvaluation(h, 'gt-detjudge-e2e');
  const service = productionJudgeService(h);
  const receipt = await service.evaluateRuns('cap-judge', { taskId });
  assert.equal(receipt.runsEvaluated, 3);
  // 参考实现以锁定设计为输入（服务层 loadExperimentDesign 的投影即评分对象）。
  const design = loadExperimentDesign(h.db, taskId) as unknown as JudgeDesignView;
  const expected = referenceMetrics(design, runs);
  const view = listWorkflowEvidence(h.db, taskId);
  const currentMetrics = view.current.filter((row) => row.kind === 'metric');
  assert.equal(currentMetrics.length, DETERMINISTIC_METRIC_NAMES.length);
  for (const expectedMetric of expected.metrics) {
    const row = currentMetrics.find((candidate) => (candidate.record as { name?: unknown }).name === expectedMetric.metric);
    assert.ok(row, `缺 metric 证据: ${expectedMetric.metric}`);
    assert.equal((row.record as { value?: unknown }).value, expectedMetric.score, `${expectedMetric.metric} 分值与参考实现一致`);
    assert.equal(row.correctsEvidenceId, null, '首评无修正链');
  }
  const judgeEvent = h.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'experiment_judge_recorded' ORDER BY seq DESC LIMIT 1")
    .get(taskId) as { payload_json: string } | undefined;
  assert.ok(judgeEvent);
  const payload = JSON.parse(judgeEvent.payload_json) as { judgeId: string; metrics: unknown[]; contentHash: string };
  assert.equal(payload.judgeId, expected.judgeId, 'judge 事件记录内容寻址 id');
});

test('离线复核闭环：从证据库重放投影重算，与首评逐字一致；复算沿修正链追加', async () => {
  const h = host();
  const { taskId } = await runExperimentToEvaluation(h, 'gt-detjudge-recompute');
  const service = productionJudgeService(h);
  const first = await service.evaluateRuns('cap-judge', { taskId });
  const design = loadExperimentDesign(h.db, taskId) as unknown as JudgeDesignView;
  // 独立复核路径：重放投影（collectJudgeRuns 从证据+账本重算）→ 重跑生产评分器。
  const replayedRuns = collectJudgeRuns(h.db, taskId);
  const replayed = computeDeterministicMetrics(design, replayedRuns);
  const viaPort = (await createDeterministicJudge().evaluate({ design, runs: replayedRuns })) as JudgeOutput;
  assert.deepEqual(viaPort, replayed, '生产端口与纯函数重放逐字一致');
  // 服务层复算（第二次 evaluateRuns）：同名指标沿修正链追加，只增不改。
  const second = await service.evaluateRuns('cap-judge', { taskId });
  assert.deepEqual(second.correctedEvidenceIds, first.metricEvidenceIds);
  const view = listWorkflowEvidence(h.db, taskId);
  const currentMetrics = view.current.filter((row) => row.kind === 'metric');
  assert.equal(currentMetrics.length, DETERMINISTIC_METRIC_NAMES.length, '现行 metric 集为复算后的同名集合');
  for (const row of currentMetrics) {
    assert.ok(row.correctsEvidenceId !== null, '现行记录来自修正链尾');
  }
  // 重放重算与复算后现行值仍一致（同一评分输入 ⇒ 同一评分）。
  for (const expectedMetric of replayed.metrics) {
    const row = currentMetrics.find((candidate) => (candidate.record as { name?: unknown }).name === expectedMetric.metric);
    assert.equal((row?.record as { value?: unknown }).value, expectedMetric.score);
  }
});
