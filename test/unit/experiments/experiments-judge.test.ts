/**
 * P2.2 独立评测单测：judge 输出的双层校验（形状/指标命中/分母四分类/样本
 * runId）、评测与实现分离（通道相同拒绝、judge 只见只读投影）、复算的修正链
 * 落账与失败关闭（未装配 judge 明确未实现）。
 */
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { createExperimentService, type ExperimentService } from '../../../src/services/experiments.ts';
import { listWorkflowEvidence } from '../../../src/services/workflow-state.ts';
import { validateJudgeOutput, type JudgeDesignView } from '../../../src/services/judge.ts';
import { createExperimentHost, setupRunningTask, type ExperimentHost } from './testing.ts';
import { expectGovError } from '../claims/testing.ts';

const hosts: ExperimentHost[] = [];

function host(): ExperimentHost {
  const h = createExperimentHost();
  hosts.push(h);
  return h;
}

function designView(): JudgeDesignView {
  return {
    baseline: '现行 v1 提示词组装',
    metrics: ['任务成功率', 'schema 合法率'],
    primaryVariable: '提示词组装策略',
    fixedInputs: ['同一冻结 fixture 集'],
    sampleStrategy: '冻结回放集',
    stoppingRule: 'maxRuns 用尽即停',
    arms: [
      { armId: 'baseline', isBaseline: true, value: 'v1' },
      { armId: 'variant-a', isBaseline: false, value: 'v2' },
    ],
  };
}

interface MetricRow {
  readonly metric: string;
  readonly score: number;
  readonly denominator: number;
  readonly scored: number;
  readonly missing: number;
  readonly degraded: number;
  readonly failed: number;
}

function validOutput(): { judgeId: string; metrics: MetricRow[]; failureSamples: { runId: string; reason: string }[]; missingRunIds: string[] } {
  return {
    judgeId: 'judge-1',
    metrics: [
      { metric: '任务成功率', score: 1, denominator: 2, scored: 1, missing: 0, degraded: 0, failed: 1 },
      { metric: 'schema 合法率', score: 2, denominator: 2, scored: 2, missing: 0, degraded: 0, failed: 0 },
    ],
    failureSamples: [{ runId: 'run-b', reason: 'outcome=failed' }],
    missingRunIds: [],
  };
}

after(async () => {
  for (const h of hosts) {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// validateJudgeOutput：形状与语义交叉
// ---------------------------------------------------------------------------

test('validateJudgeOutput：合法输出通过；形状非法拒绝', async () => {
  const design = designView();
  const output = validateJudgeOutput(design, validOutput(), new Set(['run-b']));
  assert.equal(output.judgeId, 'judge-1');
  await expectGovError(
    (async () => validateJudgeOutput(design, { ...validOutput(), metrics: [] }, new Set()))(),
    'E_REQUEST_INVALID',
    '形状不合格',
  );
});

test('validateJudgeOutput：指标缺项/夹带未声明指标拒绝（预先声明指标）', async () => {
  const design = designView();
  const base = validOutput();
  const missing = { ...base, metrics: [base.metrics[0] as MetricRow] };
  await expectGovError(
    (async () => validateJudgeOutput(design, missing, new Set()))(),
    'E_REQUEST_INVALID',
    '逐一命中预先声明指标',
  );
  const extra = {
    ...base,
    metrics: [
      ...base.metrics,
      { metric: '自创指标', score: 1, denominator: 1, scored: 1, missing: 0, degraded: 0, failed: 0 },
    ],
  };
  await expectGovError(
    (async () => validateJudgeOutput(design, extra, new Set()))(),
    'E_REQUEST_INVALID',
    '逐一命中预先声明指标',
  );
});

test('validateJudgeOutput：分母四分类不齐/溢出拒绝；幽灵 runId 拒绝', async () => {
  const design = designView();
  const base = validOutput();
  const overflow = {
    ...base,
    metrics: base.metrics.map((metric, i) => (i === 0 ? { ...metric, scored: 2 } : metric)),
  };
  await expectGovError(
    (async () => validateJudgeOutput(design, overflow, new Set()))(),
    'E_REQUEST_INVALID',
    '分母不符',
  );
  const ghost = { ...base, missingRunIds: ['run-ghost'] };
  await expectGovError(
    (async () => validateJudgeOutput(design, ghost, new Set(['run-b'])))(),
    'E_REQUEST_INVALID',
    '不存在的运行回执',
  );
});

// ---------------------------------------------------------------------------
// 服务面：分离纪律与落账
// ---------------------------------------------------------------------------

async function runningWithTwoRuns(h: ExperimentHost, taskIdPrefix: string): Promise<{ service: ExperimentService; taskId: string }> {
  const { taskId } = await setupRunningTask(h, { taskId: taskIdPrefix, maxRuns: 3, maxConcurrentRuns: 2 });
  const service = h.service();
  for (const [runId, armId, outcome] of [
    ['run-b', 'baseline', 'completed'],
    ['run-v', 'variant-a', 'failed'],
  ] as const) {
    await service.dispatchRun('cap-c', { taskId, runId, armId });
    await service.completeRun('cap-e', { taskId, runId, summary: `${armId} 回执`, outcome, bytes: 50 });
  }
  return { service, taskId };
}

test('evaluateRuns：judge 只见设计与运行投影（无实现通道状态），评分与失败样本落 metric 证据', async () => {
  const h = host();
  const { service, taskId } = await runningWithTwoRuns(h, 'gt-experiment-judge-ok');
  await service.beginEvaluation('cap-e', taskId);
  const receipt = await service.evaluateRuns('cap-judge', { taskId });
  assert.equal(receipt.runsEvaluated, 2);
  assert.deepEqual(receipt.correctedEvidenceIds, [], '首评无被修正记录');
  // judge 输入只读投影：两条 (runId, armId, outcome)，无认领/worker 字段。
  const input = h.judge.inputs[0];
  assert.ok(input);
  const runs = input.runs as readonly Record<string, unknown>[];
  assert.equal(runs.length, 2);
  for (const run of runs) {
    assert.deepEqual(Object.keys(run).sort(), ['armId', 'contentHash', 'exitCode', 'outcome', 'runId', 'summary']);
  }
  // 失败样本进入事件（阴性/失败样本不静默丢弃）。
  const judgeEvents = h.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'experiment_judge_recorded'")
    .all(taskId)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
  assert.equal(judgeEvents.length, 1);
  const failureSamples = judgeEvents[0]?.['failureSamples'] as { runId: string }[];
  assert.deepEqual(failureSamples.map((s) => s.runId), ['run-v']);
});

test('evaluateRuns 复算：同名指标沿修正链追加（只增不改、可重算复核）', async () => {
  const h = host();
  const { service, taskId } = await runningWithTwoRuns(h, 'gt-experiment-judge-recompute');
  // 第三条运行在进入评测前补齐（运行派发只在 RUNNING 受理）。
  await service.dispatchRun('cap-c', { taskId, runId: 'run-b2', armId: 'baseline' });
  await service.completeRun('cap-e', { taskId, runId: 'run-b2', summary: '补跑回执', outcome: 'completed', bytes: 30 });
  await service.beginEvaluation('cap-e', taskId);
  const first = await service.evaluateRuns('cap-judge', { taskId });
  h.judge.script.push({
    judgeId: 'judge-2',
    metrics: [
      { metric: '任务成功率', score: 2, denominator: 3, scored: 2, missing: 0, degraded: 0, failed: 1 },
      { metric: 'schema 合法率', score: 3, denominator: 3, scored: 3, missing: 0, degraded: 0, failed: 0 },
    ],
    failureSamples: [{ runId: 'run-v', reason: 'outcome=failed' }],
    missingRunIds: [],
  });
  const second = await service.evaluateRuns('cap-judge', { taskId });
  assert.deepEqual(second.correctedEvidenceIds, first.metricEvidenceIds);
  // 现行 metric 集只有复算后的两条；被修正记录仍在历史（只增不改）。
  const view = listWorkflowEvidence(h.db, taskId);
  const currentMetrics = view.current.filter((row) => row.kind === 'metric');
  assert.equal(currentMetrics.length, 2);
  const historyMetrics = view.history.filter((row) => row.kind === 'metric');
  assert.equal(historyMetrics.length, 4);
  for (const row of currentMetrics) {
    assert.ok(row.correctsEvidenceId !== null, '现行记录来自修正链尾');
  }
});

test('evaluateRuns：评测通道与执行通道相同拒绝（评测与实现分离）', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, {
    taskId: 'gt-experiment-samechannel',
    stageChannels: { runner: 'chan-run', judge: 'chan-run' },
  });
  const service = h.service();
  await service.dispatchRun('cap-c', { taskId, runId: 'run-b', armId: 'baseline' });
  await service.completeRun('cap-e', { taskId, runId: 'run-b', summary: '回执', outcome: 'completed', bytes: 10 });
  await service.beginEvaluation('cap-e', taskId);
  await expectGovError(
    service.evaluateRuns('cap-judge', { taskId }),
    'E_REQUEST_INVALID',
    '违反评测与实现分离',
  );
});

test('evaluateRuns 状态门与空运行面：BENCHMARKING/REPORT_REVIEW 之外拒绝；无回执拒绝', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-judge-gate' });
  const service = h.service();
  await expectGovError(
    service.evaluateRuns('cap-judge', { taskId }),
    'E_REQUEST_INVALID',
    '不可用(允许 BENCHMARKING/REPORT_REVIEW)',
  );
  await service.beginEvaluation('cap-e', taskId);
  await expectGovError(service.evaluateRuns('cap-judge', { taskId }), 'E_REQUEST_INVALID', '无现行运行回执可评');
});

test('evaluateRuns：judge 未装配明确未实现（失败关闭，不静默假评测）', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-nojudge' });
  const service = createExperimentService({
    db: h.db,
    config: h.config,
    orca: h.orca,
    jj: h.deps.jj,
    env: h.deps.env,
    stepTimeoutMs: h.deps.stepTimeoutMs,
    now: () => new Date(h.clock.nowMs),
  });
  await expectGovError(service.evaluateRuns('cap-judge', { taskId }), 'E_ACTION_UNIMPLEMENTED', '评测通道未装配');
});

test('design 锁定与 judge 投影同形：锁定的设计即评测对象（含任务书基线与指标回显）', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-designecho' });
  const locked = h.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'experiment_design_locked'")
    .all(taskId)
    .map((row) => JSON.parse(String(row.payload_json)) as { design: Record<string, unknown> });
  assert.equal(locked.length, 1);
  const design = locked[0]?.design;
  assert.equal(design?.['baseline'], '现行 v1 提示词组装');
  assert.deepEqual(design?.['metrics'], ['任务成功率', 'schema 合法率']);
  assert.deepEqual(
    (design?.['arms'] as { armId: string }[]).map((arm) => arm.armId),
    ['baseline', 'variant-a'],
  );
});
