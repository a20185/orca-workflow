/**
 * P2.2 实验流程服务单测：declare/claim 实验入口、设计锁定纪律（声明后冻结、
 * 一次只改一个主要变量）、运行派发的 beforeRun 预算入口（次数/并发/墙钟/字节）、
 * 检查点/超时停止路径、PARKED 收口、六态迁移与「不经合并直接 DECIDED」的
 * 完整链路。假 Orca 端口逐段脚本化（ready/receipt-failed/hang），不触真实模型。
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { GovError } from '../../../src/domain/errors.ts';
import { experimentCountLimits } from '../../../src/services/experiments.ts';
import { readWorkflowStatus } from '../../../src/services/workflow-state.ts';
import {
  createExperimentHost,
  experimentSpec,
  setupDesignReviewTask,
  setupRunningTask,
  validDesign,
  type ExperimentHost,
} from './testing.ts';
import { expectGovError } from '../claims/testing.ts';

const hosts: ExperimentHost[] = [];

function host(): ExperimentHost {
  const h = createExperimentHost();
  hosts.push(h);
  return h;
}

function workflowStatus(h: ExperimentHost, taskId: string): string {
  return readWorkflowStatus(h.db, taskId).status;
}

function events(h: ExperimentHost, taskId: string, type: string): Record<string, unknown>[] {
  return h.db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC')
    .all(taskId, type)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
}


/** 同步 GovError 断言（lockDesign/beginRuns 等同步入口；expectGovError 只吃 Promise）。 */
function expectGovThrow(fn: () => unknown, code: string, messageNeedle?: string): GovError {
  let threw: unknown;
  try {
    fn();
  } catch (err) {
    threw = err;
  }
  if (!(threw instanceof GovError)) {
    throw new Error(`预期 GovError(${code})，实际: ${String(threw)}`);
  }
  if (threw.code !== code) {
    throw new Error(`预期错误码 ${code}，实际 ${threw.code}: ${threw.message}`);
  }
  if (messageNeedle !== undefined && !threw.message.includes(messageNeedle)) {
    throw new Error(`错误 message 不含 "${messageNeedle}": ${threw.message}`);
  }
  return threw;
}

after(async () => {
  for (const h of hosts) {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// 入口：declare/claim 的实验处理路径
// ---------------------------------------------------------------------------

test('declareExperiment + claimExperiment：认领先驱动工作流 start，进入 DESIGN_REVIEW', async () => {
  const h = host();
  const { taskId, claimId } = await setupDesignReviewTask(h);
  assert.ok(claimId.startsWith('gcl_'));
  assert.equal(workflowStatus(h, taskId), 'DESIGN_REVIEW');
  assert.equal(events(h, taskId, 'wf_start').length, 1);
  // runRoot/artifactRoot 已建并登记清理台账（run-root=destroy、artifact-root=retain）。
  assert.ok(fs.existsSync(path.join(h.root, 'run')));
  assert.ok(fs.existsSync(h.artifactRoot));
  const kinds = h.db
    .prepare('SELECT kind FROM cleanup_items WHERE task_id = ? ORDER BY kind')
    .all(taskId)
    .map((row) => String(row.kind))
    .sort();
  assert.deepEqual(kinds, ['artifact-root', 'run-root']);
});

test('claimExperiment 的 start 前置：认领确定失败后重试不被工作流状态卡死', async () => {
  const h = host();
  const spec = experimentSpec(h.root, { artifactRoot: h.artifactRoot, taskId: 'gt-experiment-retry' });
  const service = h.service();
  await service.declareExperiment({ spec, session: 'cap-d' });
  // 首次认领：worker 启动确定失败（回滚删认领行）；start 已先行翻转。
  h.orca.script.push({ kind: 'receipt-failed', failedStage: 'worktree_create' });
  await expectGovError(service.claimExperiment('cap-c', { taskId: 'gt-experiment-retry' }), 'E_CLAIM_PREP_FAILED');
  assert.equal(workflowStatus(h, 'gt-experiment-retry'), 'DESIGN_REVIEW');
  // 重试（默认 ready）：跳过 start（状态已非 DECLARED），认领成功；wf_start 仍只一条。
  const second = await service.claimExperiment('cap-c', { taskId: 'gt-experiment-retry' });
  assert.equal(second.status, 'DISPATCHED');
  assert.equal(events(h, 'gt-experiment-retry', 'wf_start').length, 1);
});

test('declareExperiment 拒绝非 experiment 任务书', async () => {
  const h = host();
  const { sampleSpec } = await import('../claims/testing.ts');
  const engineering = {
    ...sampleSpec({ taskId: 'gt-experiment-eng' }),
    schemaVersion: 2,
    workType: 'engineering',
    complexity: 'simple',
    stageChannels: {},
    riskLevel: 'low',
  };
  await expectGovError(
    h.service().declareExperiment({ spec: engineering, session: 'cap-d' }),
    'E_REQUEST_INVALID',
    '实验声明入口只接受 experiment',
  );
});

// ---------------------------------------------------------------------------
// 设计锁定：声明后冻结；一次只改一个主要变量
// ---------------------------------------------------------------------------

test('experimentCountLimits：上限来自任务书（maxRuns/maxRunSeconds/maxConcurrentRuns），source 侧零值失败关闭', () => {
  const spec = experimentSpec('x', { maxRuns: 5, maxConcurrentRuns: 2, maxRunSeconds: 900 }) as {
    budget: { maxRuns: number; maxConcurrentRuns: number; maxRunSeconds: number };
  };
  assert.deepEqual(experimentCountLimits(spec as never), {
    maxSourceDispatches: 0,
    maxRunDispatches: 5,
    runTimeoutSeconds: 900,
    maxConcurrentRuns: 2,
  });
});

test('lockDesign：合法设计落锁定事件与交付物；beginRuns 后可进入 RUNNING', async () => {
  const h = host();
  const { taskId } = await setupDesignReviewTask(h);
  const receipt = await h.service().lockDesign('cap-c', taskId, validDesign());
  assert.equal(receipt.replay, false);
  assert.ok(fs.existsSync(receipt.artifactPath));
  assert.ok(receipt.artifactPath.startsWith(h.artifactRoot));
  const locked = events(h, taskId, 'experiment_design_locked');
  assert.equal(locked.length, 1);
  const design = locked[0]?.['design'] as Record<string, unknown>;
  assert.equal(design['baseline'], '现行 v1 提示词组装');
  assert.deepEqual(design['metrics'], ['任务成功率', 'schema 合法率']);
  const advanced = await h.service().beginRuns('cap-c', taskId);
  assert.equal(advanced.to, 'RUNNING');
});

test('lockDesign 校验：非唯一基线臂/臂名重复/形状非法拒绝', async () => {
  const h = host();
  const { taskId } = await setupDesignReviewTask(h, { taskId: 'gt-experiment-design-bad' });
  const twoBaselines = {
    ...validDesign(),
    arms: [
      { armId: 'b1', isBaseline: true, value: 'x' },
      { armId: 'b2', isBaseline: true, value: 'y' },
    ],
  };
  expectGovThrow(() => h.service().lockDesign('cap-c', taskId, twoBaselines), 'E_REQUEST_INVALID', '恰好含一个基线臂');
  const duplicateArms = {
    ...validDesign(),
    arms: [
      { armId: 'same', isBaseline: true, value: 'x' },
      { armId: 'same', isBaseline: false, value: 'y' },
    ],
  };
  expectGovThrow(() => h.service().lockDesign('cap-c', taskId, duplicateArms), 'E_REQUEST_INVALID', 'armId 重复');
  expectGovThrow(
    () => h.service().lockDesign('cap-c', taskId, { ...validDesign(), sampleStrategy: '' }),
    'E_REQUEST_INVALID',
    '实验设计输入校验失败',
  );
  assert.equal(events(h, taskId, 'experiment_design_locked').length, 0, '失败路径零残留');
});

test('设计一经锁定不得修改：同设计幂等重放，异设计拒绝，RUNNING 起再锁定拒绝', async () => {
  const h = host();
  const { taskId } = await setupDesignReviewTask(h, { taskId: 'gt-experiment-freeze' });
  const service = h.service();
  await service.lockDesign('cap-c', taskId, validDesign());
  const replay = await service.lockDesign('cap-c', taskId, validDesign());
  assert.equal(replay.replay, true);
  const changed = {
    ...validDesign(),
    arms: [
      { armId: 'baseline', isBaseline: true, value: '现行 v1 组装' },
      { armId: 'variant-b', isBaseline: false, value: 'v3 组装' },
    ],
  };
  expectGovThrow(() => service.lockDesign('cap-c', taskId, changed), 'E_REQUEST_INVALID', '不得修改');
  await service.beginRuns('cap-c', taskId);
  expectGovThrow(
    () => service.lockDesign('cap-c', taskId, validDesign()),
    'E_REQUEST_INVALID',
    '不可用(允许 DESIGN_REVIEW)',
  );
});

test('beginRuns 未锁定设计拒绝（缺变量矩阵/停止规则的运行无法对照）', async () => {
  const h = host();
  const { taskId } = await setupDesignReviewTask(h, { taskId: 'gt-experiment-nodesign' });
  expectGovThrow(() => h.service().beginRuns('cap-c', taskId), 'E_REQUEST_INVALID', '实验设计未锁定');
  assert.equal(workflowStatus(h, taskId), 'DESIGN_REVIEW');
});

// ---------------------------------------------------------------------------
// 运行派发：预算入口与账本语义
// ---------------------------------------------------------------------------

test('dispatchRun：经 beforeRun 准入，worker 以 runRoot 子目录启动，回执与事件落账（含臂归属）', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-dispatch' });
  const result = await h.service().dispatchRun('cap-c', { taskId, runId: 'run-alpha', armId: 'baseline' });
  if (result.status !== 'DISPATCHED') {
    assert.fail(`应 DISPATCHED: ${result.status}`);
  }
  assert.ok(result.admission.admitted);
  assert.equal(result.admission.replay, false);
  const start = h.orca.workerStartCalls.at(-1);
  assert.ok(start);
  assert.equal(start.worktree, `path:${path.join(h.root, 'run', 'runs', 'run-alpha')}`);
  assert.equal(start.agent, 'opencode');
  assert.ok(fs.existsSync(path.join(h.root, 'run', 'runs', 'run-alpha')));
  const op = h.db
    .prepare('SELECT status FROM operations WHERE request_id = ?')
    .get(`experiment:${taskId}:run:run-alpha:1`);
  assert.equal(String(op?.status), 'CONFIRMED');
  const dispatched = events(h, taskId, 'experiment_run_dispatched');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]?.['armId'], 'baseline');
  assert.equal(dispatched[0]?.['runId'], 'run-alpha');
});

test('dispatchRun：臂不在锁定设计内拒绝（运行中不得修改实验设计）', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-armgate' });
  await expectGovError(
    h.service().dispatchRun('cap-c', { taskId, runId: 'run-x', armId: 'arm-not-in-design' }),
    'E_REQUEST_INVALID',
    '不在锁定设计内',
  );
});

test('dispatchRun：runner 阶段通道经 settings 注入（P1.3 运行通道消费面）', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, {
    taskId: 'gt-experiment-chan',
    stageChannels: { runner: 'chan-run' },
  });
  const result = await h.service().dispatchRun('cap-c', { taskId, runId: 'run-chan', armId: 'baseline' });
  if (result.status !== 'DISPATCHED') {
    assert.fail(`应 DISPATCHED: ${result.status}`);
  }
  const start = h.orca.workerStartCalls.at(-1);
  assert.ok(start?.agent?.startsWith('claude --settings '));
  assert.ok(start?.agent?.endsWith('chan-run.settings.json'));
  const dispatched = events(h, taskId, 'experiment_run_dispatched')[0];
  assert.equal(dispatched?.['channelId'], 'chan-run');
});

test('运行数达 maxRuns 后派发 → PARKED：保留证据、usage 可审（run 侧的 Minor 1 接线）', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-cap', maxRuns: 1 });
  const first = await h.service().dispatchRun('cap-c', { taskId, runId: 'run-1', armId: 'baseline' });
  assert.equal(first.status, 'DISPATCHED');
  const second = await h.service().dispatchRun('cap-c', { taskId, runId: 'run-2', armId: 'variant-a' });
  assert.equal(second.status, 'PARKED');
  assert.equal(workflowStatus(h, taskId), 'PARKED');
  assert.ok(events(h, taskId, 'wf_budget_exhausted').length >= 1);
  assert.ok(events(h, taskId, 'budget_parked').length >= 1);
  if (second.status === 'PARKED' && 'admission' in second && !second.admission.admitted) {
    assert.equal(second.admission.usage.runDispatches, 1, 'usage.runDispatches>0 表明「曾有准入」');
    assert.equal(second.admission.reason, 'run_dispatch_limit');
  } else {
    assert.fail('parked 结果缺 admission 面');
  }
  // 已完成证据保留：此前派发事实仍在账上。
  assert.equal(events(h, taskId, 'experiment_run_dispatched').length, 1);
});

test('已准入运行超限后的重复准入返回 parked（非 admitted-replay）', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-replay', maxRuns: 1 });
  const first = await h.service().dispatchRun('cap-c', { taskId, runId: 'run-1', armId: 'baseline' });
  assert.equal(first.status, 'DISPATCHED');
  const replay = await h.service().dispatchRun('cap-c', { taskId, runId: 'run-1', armId: 'baseline' });
  assert.equal(replay.status, 'PARKED');
  if (replay.status === 'PARKED' && 'admission' in replay && !replay.admission.admitted) {
    assert.equal(replay.admission.usage.runDispatches, 1);
  } else {
    assert.fail('重派应 parked');
  }
});

test('在飞运行重复派发幂等：不新起 worker、不增 attempt；换臂重派拒绝（codex-loop iter1）', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-inflight', maxRuns: 3 });
  const service = h.service();
  const first = await service.dispatchRun('cap-c', { taskId, runId: 'run-dup', armId: 'baseline' });
  assert.equal(first.status, 'DISPATCHED');
  if (first.status !== 'DISPATCHED') {
    assert.fail('首派应成功');
  }
  const workerStartsBefore = h.orca.workerStartCalls.length;

  // 同 runId 同臂重派：replay 准入在飞 → 幂等返回既有 dispatchId，不起第二个
  // worker（此前 attempt+1 再派发，双 worker 不耗配额静默双跑）。
  const again = await service.dispatchRun('cap-c', { taskId, runId: 'run-dup', armId: 'baseline' });
  assert.equal(again.status, 'DISPATCHED');
  if (again.status !== 'DISPATCHED') {
    assert.fail('重派应幂等 DISPATCHED');
  }
  assert.equal(again.replay, true);
  assert.equal(again.dispatchId, first.dispatchId);
  assert.equal(h.orca.workerStartCalls.length, workerStartsBefore, '不得新起 worker');
  assert.equal(
    h.db.prepare('SELECT COUNT(*) AS c FROM operations WHERE request_id = ?').get(`experiment:${taskId}:run:run-dup:2`)?.c,
    0,
    '不得新开 attempt=2 账本',
  );

  // 换臂重派：在飞 attempt 属 baseline，无检查换臂被拒。
  await expectGovError(
    service.dispatchRun('cap-c', { taskId, runId: 'run-dup', armId: 'variant-a' }),
    'E_REQUEST_INVALID',
    '换臂',
  );
  assert.equal(h.orca.workerStartCalls.length, workerStartsBefore, '换臂拒绝同样不起 worker');

  // runAdmitted 载荷带臂：预算账本的臂归属可查（codex-loop iter1）。
  const admitted = h.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'budget_run_admitted'")
    .all(taskId)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
  assert.equal(admitted[0]?.['runId'], 'run-dup');
  assert.equal(admitted[0]?.['armId'], 'baseline');
});

test('maxConcurrentRuns 满载：E_BUDGET_EXCEEDED 等待信号（不改状态不停车），运行结束后可派', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-conc', maxConcurrentRuns: 1 });
  const service = h.service();
  const first = await service.dispatchRun('cap-c', { taskId, runId: 'run-1', armId: 'baseline' });
  assert.equal(first.status, 'DISPATCHED');
  await expectGovError(
    service.dispatchRun('cap-c', { taskId, runId: 'run-2', armId: 'variant-a' }),
    'E_BUDGET_EXCEEDED',
    '并发运行已达上限',
  );
  assert.equal(workflowStatus(h, taskId), 'RUNNING', '等待信号不改工作流状态');
  assert.equal(events(h, taskId, 'budget_parked').length, 0, '并发满载不落停派事件');
  // run-1 落回执（end）后槽位释放：run-2 正常准入。
  await service.completeRun('cap-e', {
    taskId,
    runId: 'run-1',
    summary: '基线运行完成',
    outcome: 'completed',
    bytes: 100,
  });
  const second = await service.dispatchRun('cap-c', { taskId, runId: 'run-2', armId: 'variant-a' });
  assert.equal(second.status, 'DISPATCHED');
});

test('任务墙钟超限 → 派发被拒并按 PARKED 收口（reason=task_wall_seconds）', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, {
    taskId: 'gt-experiment-wall',
    maxWallSeconds: 60,
    maxRuns: 5,
  });
  const first = await h.service().dispatchRun('cap-c', { taskId, runId: 'run-1', armId: 'baseline' });
  assert.equal(first.status, 'DISPATCHED');
  h.clock.nowMs += 61_000;
  const second = await h.service().dispatchRun('cap-c', { taskId, runId: 'run-2', armId: 'variant-a' });
  assert.equal(second.status, 'PARKED');
  if (second.status === 'PARKED' && 'admission' in second && !second.admission.admitted) {
    assert.equal(second.admission.reason, 'task_wall_seconds');
    assert.ok(second.admission.usage.wallSecondsUsed >= 60);
  } else {
    assert.fail('墙钟超限应 parked');
  }
  assert.equal(workflowStatus(h, taskId), 'PARKED');
});

// ---------------------------------------------------------------------------
// 卡住/超时：停在检查点或超时处，保留证据，PARKED 收口
// ---------------------------------------------------------------------------

test('运行启动挂起 → withStepTimeout 判不确定：账本 UNCERTAIN + PARKED，不无限等待', async () => {
  const h = createExperimentHost({ stepTimeoutMs: 40 });
  hosts.push(h);
  // 剧本按调用序号消耗：script[0] 是认领 worker（ready），script[1] 是运行派发（挂起）。
  h.orca.script.push({ kind: 'ready' }, { kind: 'hang' });
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-hang' });
  const began = Date.now();
  const result = await h.service().dispatchRun('cap-c', { taskId, runId: 'run-hang', armId: 'baseline' });
  const elapsed = Date.now() - began;
  assert.ok(elapsed < 5_000, `不应无限等待(${elapsed}ms)`);
  assert.equal(result.status, 'PARKED');
  if (result.status === 'PARKED' && 'reason' in result) {
    assert.equal(result.reason, 'run_start_timeout');
  } else {
    assert.fail('挂起应按 run_start_timeout 收口');
  }
  const op = h.db
    .prepare('SELECT status, error_code FROM operations WHERE request_id = ?')
    .get(`experiment:${taskId}:run:run-hang:1`);
  assert.equal(String(op?.status), 'UNCERTAIN');
  assert.equal(String(op?.error_code), 'E_CLAIM_UNCERTAIN');
  assert.equal(workflowStatus(h, taskId), 'PARKED');
  assert.equal(events(h, taskId, 'experiment_run_stopped')[0]?.['reason'], 'run_start_timeout');
});

test('运行启动确定失败 → FAILED 不 park，换 attempt 可重派（stopped 尝试计入重试键）', async () => {
  const h = host();
  h.orca.script.push({ kind: 'ready' }, { kind: 'receipt-failed', failedStage: 'agent_readiness' });
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-fail' });
  const failed = await h.service().dispatchRun('cap-c', { taskId, runId: 'run-f', armId: 'baseline' });
  assert.equal(failed.status, 'FAILED');
  if (failed.status === 'FAILED') {
    assert.equal(failed.code, 'E_ORCA_CALL_FAILED');
  }
  assert.equal(workflowStatus(h, taskId), 'RUNNING');
  const op = h.db
    .prepare('SELECT status FROM operations WHERE request_id = ?')
    .get(`experiment:${taskId}:run:run-f:1`);
  assert.equal(String(op?.status), 'FAILED');
  assert.equal(events(h, taskId, 'experiment_run_failed').length, 1);
  // 重派：新 attempt 账本键，默认 ready 成功。
  const retry = await h.service().dispatchRun('cap-c', { taskId, runId: 'run-f', armId: 'baseline' });
  assert.equal(retry.status, 'DISPATCHED');
  const op2 = h.db
    .prepare('SELECT status FROM operations WHERE request_id = ?')
    .get(`experiment:${taskId}:run:run-f:2`);
  assert.equal(String(op2?.status), 'CONFIRMED');
});

test('挂起（UNCERTAIN）尝试计入重试键：resume 后同 runId 重派不撞账本行', async () => {
  const h = createExperimentHost({ stepTimeoutMs: 40 });
  hosts.push(h);
  h.orca.script.push({ kind: 'ready' }, { kind: 'hang' }, { kind: 'ready' });
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-uncertain-retry' });
  const service = h.service();
  const first = await service.dispatchRun('cap-c', { taskId, runId: 'run-u', armId: 'baseline' });
  if (first.status !== 'PARKED' || !('reason' in first)) {
    assert.fail(`首次派发应按超时停车: ${JSON.stringify(first)}`);
  }
  await service.resumeExperiment('cap-op', taskId);
  await service.beginRuns('cap-op', taskId);
  const retry = await service.dispatchRun('cap-c', { taskId, runId: 'run-u', armId: 'baseline' });
  if (retry.status !== 'DISPATCHED') {
    assert.fail(`重派应成功: ${JSON.stringify(retry)}`);
  }
  const op1 = h.db
    .prepare('SELECT status FROM operations WHERE request_id = ?')
    .get(`experiment:${taskId}:run:run-u:1`);
  const op2 = h.db
    .prepare('SELECT status FROM operations WHERE request_id = ?')
    .get(`experiment:${taskId}:run:run-u:2`);
  assert.equal(String(op1?.status), 'UNCERTAIN');
  assert.equal(String(op2?.status), 'CONFIRMED');
});

test('stopRun：卡住运行按 dispatch 停止 + PARKED；workerStop 失败不阻断收口', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-stop' });
  const dispatched = await h.service().dispatchRun('cap-c', { taskId, runId: 'run-stall', armId: 'baseline' });
  assert.equal(dispatched.status, 'DISPATCHED');
  h.orca.failNextWorkerStop = new GovError('E_ORCA_CALL_FAILED', '停止失败（尽力而为）');
  const stopped = await h.service().stopRun('cap-op', {
    taskId,
    runId: 'run-stall',
    reason: 'run_stalled',
    note: '终端无输出 30 分钟',
  });
  assert.equal(stopped.status, 'PARKED');
  if (dispatched.status === 'DISPATCHED') {
    assert.deepEqual(h.orca.workerStopCalls, [dispatched.dispatchId]);
  }
  const stoppedEvent = events(h, taskId, 'experiment_run_stopped')[0];
  assert.equal(stoppedEvent?.['reason'], 'run_stalled');
  assert.ok(typeof stoppedEvent?.['stopError'] === 'string');
  assert.equal(workflowStatus(h, taskId), 'PARKED');
});

test('stopRun 按 runId 定位：多运行在飞时停非最新运行也真实调 workerStop（I3 教训）', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-multistop', maxConcurrentRuns: 2 });
  const service = h.service();
  const a = await service.dispatchRun('cap-c', { taskId, runId: 'run-a', armId: 'baseline' });
  const b = await service.dispatchRun('cap-c', { taskId, runId: 'run-b', armId: 'variant-a' });
  if (a.status !== 'DISPATCHED' || b.status !== 'DISPATCHED') {
    assert.fail('两运行应都在飞');
  }
  const stopped = await service.stopRun('cap-op', { taskId, runId: 'run-a', reason: 'run_stalled' });
  assert.equal(stopped.status, 'PARKED');
  assert.equal(stopped.dispatchId, a.dispatchId);
  assert.deepEqual(h.orca.workerStopCalls, [a.dispatchId]);
});

// ---------------------------------------------------------------------------
// 进度检查点、字节预算与运行回执
// ---------------------------------------------------------------------------

test('recordRunProgress：每次调用即检查点，字节超限即停并 PARKED', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, {
    taskId: 'gt-experiment-bytes',
    maxEvidenceBytes: 2_000,
  });
  await h.service().dispatchRun('cap-c', { taskId, runId: 'run-big', armId: 'baseline' });
  const cp1 = await h.service().recordRunProgress('cap-e', { taskId, runId: 'run-big', bytes: 1_500 });
  assert.equal(cp1.status, 'CHECKPOINT');
  const cp2 = await h.service().recordRunProgress('cap-e', { taskId, runId: 'run-big', bytes: 900 });
  assert.equal(cp2.status, 'PARKED');
  assert.equal(cp2.usage.bytesUsed, 2_400);
  assert.equal(cp2.usage.bytesLimit, 2_000);
  assert.equal(cp2.usage.reasons.includes('evidence_bytes'), true);
  const checkpoints = h.db
    .prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'budget_run_usage'")
    .get(taskId);
  assert.equal(Number(checkpoints?.c), 2, '两次检查点各落一条 append-only 用量事件');
  assert.equal(workflowStatus(h, taskId), 'PARKED');
});

test('单次运行截止（maxRunSeconds）越过：进度检查点按 run_timeout 收口', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, {
    taskId: 'gt-experiment-rundeadline',
    maxRunSeconds: 60,
  });
  await h.service().dispatchRun('cap-c', { taskId, runId: 'run-d', armId: 'baseline' });
  h.clock.nowMs += 61_000;
  const cp = await h.service().recordRunProgress('cap-e', { taskId, runId: 'run-d', bytes: 10 });
  assert.equal(cp.status, 'PARKED');
  assert.equal(cp.usage.reasons.includes('run_timeout'), true);
  assert.ok(cp.usage.timedOutRuns.includes('run-d'));
  assert.equal(workflowStatus(h, taskId), 'PARKED');
});

test('completeRun：载荷形状先行（非法 summary 零账残留）、未准入拒绝零残留', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-shape' });
  const service = h.service();
  await service.dispatchRun('cap-c', { taskId, runId: 'run-s', armId: 'baseline' });
  // 空 summary：任何账落库前拒绝（无孤儿用量事件）。
  await expectGovError(
    service.completeRun('cap-e', { taskId, runId: 'run-s', summary: '', outcome: 'completed', bytes: 10 }),
    'E_REQUEST_INVALID',
  );
  assert.equal(
    Number(h.db.prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'budget_run_usage'").get(taskId)?.c),
    0,
    '形状失败不留用量事件',
  );
  // 未准入 runId：准入校验拒绝且零残留。
  await expectGovError(
    service.completeRun('cap-e', {
      taskId,
      runId: 'run-never-dispatched',
      summary: '未准入',
      outcome: 'completed',
      bytes: 10,
    }),
    'E_REQUEST_INVALID',
    '未经 beforeRun 准入',
  );
  assert.equal(
    Number(h.db.prepare('SELECT COUNT(*) AS c FROM workflow_evidence WHERE task_id = ?').get(taskId)?.c),
    0,
    '失败路径不得残留证据行',
  );
});

test('completeRun 正常路径：run-receipt 证据落账（含失败结局），结束运行不再计超时', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, {
    taskId: 'gt-experiment-complete',
    maxRunSeconds: 60,
  });
  const service = h.service();
  await service.dispatchRun('cap-c', { taskId, runId: 'run-ok', armId: 'baseline' });
  await service.dispatchRun('cap-c', { taskId, runId: 'run-bad', armId: 'variant-a' });
  const ok = await service.completeRun('cap-e', {
    taskId,
    runId: 'run-ok',
    summary: '基线臂 40 例全部出结果',
    outcome: 'completed',
    exitCode: 0,
    bytes: 120,
  });
  assert.equal(ok.status, 'RECORDED');
  assert.equal(ok.usage.bytesUsed, 120);
  // 失败结局照常落 run-receipt（阴性/失败样本不静默丢弃）。
  const bad = await service.completeRun('cap-e', {
    taskId,
    runId: 'run-bad',
    summary: '变体臂第 22 例起截断',
    outcome: 'failed',
    exitCode: 1,
    bytes: 80,
  });
  assert.equal(bad.status, 'RECORDED');
  const kinds = h.db
    .prepare('SELECT kind, payload_json FROM workflow_evidence WHERE task_id = ? ORDER BY rowid')
    .all(taskId)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
  assert.deepEqual(kinds.map((record) => record['outcome']), ['completed', 'failed']);
  // 已结束的运行越过截止不再计超时：时钟越过 run-ok 的 60s 截止后，对其
  // 记进度检查点不触发 run_timeout 停车（end 已结算截止）。
  h.clock.nowMs += 61_000;
  const lateCp = await service.recordRunProgress('cap-e', { taskId, runId: 'run-ok', bytes: 5 });
  assert.equal(lateCp.status, 'CHECKPOINT');
  assert.equal(workflowStatus(h, taskId), 'RUNNING');
});

test('PARKED 后 resume 回 DESIGN_REVIEW：设计仍锁定，advance 可再入 RUNNING；迟到运行完成在 PARKED 仍留证据', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-resume', maxRuns: 1 });
  const service = h.service();
  await service.dispatchRun('cap-c', { taskId, runId: 'run-only', armId: 'baseline' });
  const over = await service.dispatchRun('cap-c', { taskId, runId: 'run-next', armId: 'variant-a' });
  assert.equal(over.status, 'PARKED');
  // 迟到完成：PARKED 状态仍记录运行回执（保留已完成证据优先）。
  const late = await service.completeRun('cap-e', {
    taskId,
    runId: 'run-only',
    summary: '迟到完成的运行回执',
    outcome: 'completed',
    bytes: 50,
  });
  assert.equal(late.status, 'RECORDED');
  const resumed = await service.resumeExperiment('cap-op', taskId);
  assert.equal(resumed.to, 'DESIGN_REVIEW');
  // 设计锁定跨 resume 存续：重入运行不需（也不得）重新锁定。
  const again = await service.beginRuns('cap-op', taskId);
  assert.equal(again.to, 'RUNNING');
});

// ---------------------------------------------------------------------------
// 状态机：六态迁移、终审四 verdict、终态不经 MERGED
// ---------------------------------------------------------------------------

test('完整主线：设计→双臂运行→评测→报告→决定→DECIDED，不经合并不自动转工程', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-full' });
  const service = h.service();
  for (const [runId, armId] of [
    ['run-b', 'baseline'],
    ['run-v', 'variant-a'],
  ] as const) {
    await service.dispatchRun('cap-c', { taskId, runId, armId });
    await service.completeRun('cap-e', {
      taskId,
      runId,
      summary: `${armId} 臂运行回执`,
      outcome: 'completed',
      bytes: 100,
    });
  }
  await service.beginEvaluation('cap-e', taskId);
  assert.equal(workflowStatus(h, taskId), 'BENCHMARKING');

  // 评测（假 judge）：输入只见设计 + 运行投影；评分落 metric 证据。
  const judged = await service.evaluateRuns('cap-judge', { taskId });
  assert.equal(judged.runsEvaluated, 2);
  assert.equal(judged.metricEvidenceIds.length, 2);
  const judgeInputs = h.judge.inputs[0];
  assert.ok(judgeInputs);
  const design = judgeInputs.design as { metrics: readonly string[]; arms: readonly { armId: string }[] };
  assert.deepEqual(design.metrics, ['任务成功率', 'schema 合法率']);
  const runs = judgeInputs.runs as readonly { runId: string; armId: string | null }[];
  assert.deepEqual(
    runs.map((run) => [run.runId, run.armId]).sort(),
    [['run-b', 'baseline'], ['run-v', 'variant-a']],
  );

  const report = await service.recordReport('cap-e', taskId, {
    markdown: '# 实验分析报告\n\n结论：变体臂在 schema 合法率上无增益。\n',
  });
  assert.ok(fs.existsSync(path.join(h.artifactRoot, 'experiment', 'report.md')));
  assert.ok(report.contentHash.length === 64);

  await service.submitForReportReview('cap-e', taskId);
  assert.equal(workflowStatus(h, taskId), 'REPORT_REVIEW');

  // 无决定证据时终审接受被 NOT_READY 拒绝（实验门槛＝run-receipt+metric+decision）。
  await expectGovError(
    (async () => service.concludeReportReview('cap-r', { taskId, verdict: 'accept' }))(),
    'E_REQUEST_INVALID',
    'NOT_READY',
  );

  const decision = await service.recordDecision('cap-e', taskId, {
    outcome: 'reject',
    rationale: '变体臂无增益，保留现行组装（阴性结论留档）',
    decidedBy: 'review-board',
  });
  assert.equal(decision.outcome, 'reject');

  const accepted = await service.concludeReportReview('cap-r', { taskId, verdict: 'accept' });
  assert.equal(accepted.to, 'DECIDED');
  assert.equal(workflowStatus(h, taskId), 'DECIDED');
  // 终态不经 MERGED：无合并行、任务不在 MERGED，终态意图已发。
  const merges = h.db.prepare('SELECT COUNT(*) AS c FROM merges').get();
  assert.equal(Number(merges?.c), 0);
  const taskStatus = String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status);
  assert.notEqual(taskStatus, 'MERGED');
  assert.ok(events(h, taskId, 'cleanup_intent').length >= 1);
  // 证据面：两个 run-receipt + 两条 metric + 一条 decision。
  const kinds = h.db
    .prepare('SELECT kind FROM workflow_evidence WHERE task_id = ? ORDER BY rowid')
    .all(taskId)
    .map((row) => String(row.kind));
  assert.deepEqual(kinds, ['run-receipt', 'run-receipt', 'metric', 'metric', 'decision']);
});

test('终审退回：review_reject 回 DESIGN_REVIEW，设计锁定存续可直接重入运行', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-verdicts' });
  const service = h.service();
  await service.dispatchRun('cap-c', { taskId, runId: 'run-b', armId: 'baseline' });
  await service.completeRun('cap-e', { taskId, runId: 'run-b', summary: '回执', outcome: 'completed', bytes: 10 });
  await service.beginEvaluation('cap-e', taskId);
  await service.evaluateRuns('cap-judge', { taskId });
  await service.recordDecision('cap-e', taskId, { outcome: 'shelve', rationale: '证据不足，搁置待补' });
  await service.submitForReportReview('cap-e', taskId);
  const rejected = await service.concludeReportReview('cap-r', { taskId, verdict: 'reject' });
  assert.equal(rejected.to, 'DESIGN_REVIEW');
  // 设计锁定存续：直接 advance 重入运行（同一锁定设计换新运行续跑）。
  const rerunFromDesign = await service.beginRuns('cap-c', taskId);
  assert.equal(rerunFromDesign.to, 'RUNNING');
});

test('终审 rerun/park 边：REPORT_REVIEW --rerun--> RUNNING、--park--> PARKED', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-rerun' });
  const service = h.service();
  await service.dispatchRun('cap-c', { taskId, runId: 'run-b', armId: 'baseline' });
  await service.completeRun('cap-e', { taskId, runId: 'run-b', summary: '回执', outcome: 'completed', bytes: 10 });
  await service.beginEvaluation('cap-e', taskId);
  await service.evaluateRuns('cap-judge', { taskId });
  await service.submitForReportReview('cap-e', taskId);
  const rerun = await service.concludeReportReview('cap-r', { taskId, verdict: 'rerun' });
  assert.equal(rerun.to, 'RUNNING');
  // 重跑后再次送审，验证 park 挂起边。
  await service.dispatchRun('cap-c', { taskId, runId: 'run-b2', armId: 'variant-a' });
  await service.completeRun('cap-e', { taskId, runId: 'run-b2', summary: '重跑回执', outcome: 'completed', bytes: 10 });
  await service.beginEvaluation('cap-e', taskId);
  await service.evaluateRuns('cap-judge', { taskId });
  await service.submitForReportReview('cap-e', taskId);
  const parked = await service.concludeReportReview('cap-r', { taskId, verdict: 'park' });
  assert.equal(parked.to, 'PARKED');
});

test('cancelExperiment 双层收口：工作流 CANCELLED + 任务行 CANCELLED', async () => {
  const h = host();
  const { taskId } = await setupDesignReviewTask(h, { taskId: 'gt-experiment-cancel' });
  const cancelled = await h.service().cancelExperiment('cap-op', taskId);
  assert.equal(cancelled.to, 'CANCELLED');
  assert.equal(workflowStatus(h, taskId), 'CANCELLED');
  const taskStatus = String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status);
  assert.equal(taskStatus, 'CANCELLED');
});

test('非法迁移拒绝：DESIGN_REVIEW 下派发运行、终态后 resume', async () => {
  const h = host();
  const { taskId } = await setupDesignReviewTask(h, { taskId: 'gt-experiment-illegal' });
  const service = h.service();
  await service.lockDesign('cap-c', taskId, validDesign());
  await expectGovError(
    service.dispatchRun('cap-c', { taskId, runId: 'run-early', armId: 'baseline' }),
    'E_REQUEST_INVALID',
    '实验运行派发',
  );
  await service.beginRuns('cap-c', taskId);
  await service.cancelExperiment('cap-op', taskId);
  assert.throws(() => service.resumeExperiment('cap-op', taskId), (err: unknown) => {
    assert.ok(err instanceof GovError);
    assert.equal(err.code, 'E_TRANSITION_INVALID');
    return true;
  });
});

test('Minor B：completeRun 终局幂等门——同 runId 重复完成重放旧回执，不双计字节、不追加 run-receipt', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-complete-replay' });
  const service = h.service();
  await service.dispatchRun('cap-c', { taskId, runId: 'run-once', armId: 'baseline' });
  const first = await service.completeRun('cap-e', {
    taskId,
    runId: 'run-once',
    summary: '基线臂完成',
    outcome: 'completed',
    exitCode: 0,
    bytes: 100,
  });
  assert.equal(first.replay, false);
  assert.equal(first.usage.bytesUsed, 100);

  // 相同结局的重复完成：重放旧回执，字节不双计、证据行不追加（judge 分母不受污染）。
  const replay = await service.completeRun('cap-e', {
    taskId,
    runId: 'run-once',
    summary: '基线臂完成（重发）',
    outcome: 'completed',
    exitCode: 0,
    bytes: 100,
  });
  assert.equal(replay.replay, true);
  assert.equal(replay.evidenceId, first.evidenceId);
  assert.equal(replay.usage.bytesUsed, 100, '重复完成不双计字节');
  assert.equal(
    Number(
      h.db
        .prepare("SELECT COUNT(*) AS c FROM workflow_evidence WHERE task_id = ? AND kind = 'run-receipt'")
        .get(taskId)?.c,
    ),
    1,
    'run-receipt 只有一行',
  );

  // 结局冲突（completed → failed）的重复完成按契约漂移拒绝；修正走证据修正链。
  await expectGovError(
    service.completeRun('cap-e', {
      taskId,
      runId: 'run-once',
      summary: '翻案',
      outcome: 'failed',
      exitCode: 1,
      bytes: 100,
    }),
    'E_REQUEST_INVALID',
    '冲突',
  );
});

test('Minor C：stopRun 受理 PARKED——预算停车后仍可停掉在飞 worker，收口幂等', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, {
    taskId: 'gt-experiment-stop-parked',
    maxEvidenceBytes: 1_024,
  });
  const service = h.service();
  const dispatched = await service.dispatchRun('cap-c', { taskId, runId: 'run-park', armId: 'baseline' });
  if (dispatched.status !== 'DISPATCHED') {
    assert.fail('运行应已派发');
  }
  // 字节超限把工作流推进 PARKED（运行侧事实），worker 仍在飞。
  const cp = await service.recordRunProgress('cap-e', { taskId, runId: 'run-park', bytes: 2_000 });
  assert.equal(cp.status, 'PARKED');
  assert.equal(workflowStatus(h, taskId), 'PARKED');

  const stopped = await service.stopRun('cap-op', { taskId, runId: 'run-park', reason: 'run_timeout' });
  assert.equal(stopped.status, 'PARKED');
  assert.equal(stopped.dispatchId, dispatched.dispatchId);
  assert.deepEqual(h.orca.workerStopCalls, [dispatched.dispatchId], 'PARKED 下停止真实触达 workerStop');
  const stoppedEvents = events(h, taskId, 'experiment_run_stopped');
  assert.equal(stoppedEvents[stoppedEvents.length - 1]?.['reason'], 'run_timeout');
  assert.equal(workflowStatus(h, taskId), 'PARKED', '已在 PARKED 时收口幂等（不重复迁移）');
});

// ---------------------------------------------------------------------------
// 在飞清零门（用户终批 2026-11-22：缺考不进总分也不拦收尾→加在飞清零门）
// ---------------------------------------------------------------------------

test('在飞清零门：2 派仅 1 完成时 advance 进 BENCHMARKING 被拒；2/2 完成后放行', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-inflight-gate' });
  const service = h.service();
  await service.dispatchRun('cap-c', { taskId, runId: 'run-settled', armId: 'baseline' });
  await service.dispatchRun('cap-c', { taskId, runId: 'run-flying', armId: 'variant-a' });
  await service.completeRun('cap-e', {
    taskId,
    runId: 'run-settled',
    summary: '已完成运行的回执',
    outcome: 'completed',
    bytes: 10,
  });
  expectGovThrow(() => service.beginEvaluation('cap-e', taskId), 'E_REQUEST_INVALID', '在飞 run-flying');
  assert.equal(workflowStatus(h, taskId), 'RUNNING', '拒绝不改工作流状态');
  // 第二个运行落回执后在飞清零：advance 放行。
  await service.completeRun('cap-e', {
    taskId,
    runId: 'run-flying',
    summary: '迟到运行的回执',
    outcome: 'completed',
    bytes: 10,
  });
  const advanced = await service.beginEvaluation('cap-e', taskId);
  assert.equal(advanced.to, 'BENCHMARKING');
});

test('在飞清零门的缺考口径：已 stopRun 结算（无回执）的运行不拦收尾', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-absent-gate' });
  const service = h.service();
  await service.dispatchRun('cap-c', { taskId, runId: 'run-b', armId: 'baseline' });
  await service.completeRun('cap-e', { taskId, runId: 'run-b', summary: '回执', outcome: 'completed', bytes: 10 });
  await service.dispatchRun('cap-c', { taskId, runId: 'run-stalled', armId: 'variant-a' });
  // 卡住运行被停止：无 run-receipt（缺考，不进 judge 分母），也不拦收尾。
  await service.stopRun('cap-op', { taskId, runId: 'run-stalled', reason: 'run_stalled' });
  await service.resumeExperiment('cap-op', taskId);
  await service.beginRuns('cap-op', taskId);
  const advanced = await service.beginEvaluation('cap-e', taskId);
  assert.equal(advanced.to, 'BENCHMARKING', '缺考运行不拦推进');
});

test('在飞清零门（DECIDED 双保险）：REPORT_REVIEW 下出现账外在飞派发时终审接受被拒，reject 不受此门', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-decided-gate' });
  const service = h.service();
  await service.dispatchRun('cap-c', { taskId, runId: 'run-b', armId: 'baseline' });
  await service.completeRun('cap-e', { taskId, runId: 'run-b', summary: '回执', outcome: 'completed', bytes: 10 });
  await service.beginEvaluation('cap-e', taskId);
  await service.evaluateRuns('cap-judge', { taskId });
  await service.recordDecision('cap-e', taskId, { outcome: 'reject', rationale: '无增益' });
  await service.submitForReportReview('cap-e', taskId);
  assert.equal(workflowStatus(h, taskId), 'REPORT_REVIEW');
  // 正常路径在飞集已在 RUNNING→BENCHMARKING 清零，此门拦的是账本漂移漏网——
  // 以派发事件行手术直达（与 final-gate 绑定漂移例同口径的库面手术）。
  const phantom = JSON.stringify({ runId: 'run-phantom', armId: 'variant-a', dispatchId: 'disp-phantom', attempt: 1 });
  h.db
    .prepare(
      'INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(taskId, 'experiment_run_dispatched', 'cap-c', phantom, '0'.repeat(64), new Date().toISOString());

  expectGovThrow(
    () => service.concludeReportReview('cap-r', { taskId, verdict: 'accept' }),
    'E_REQUEST_INVALID',
    '在飞 run-phantom',
  );
  assert.equal(workflowStatus(h, taskId), 'REPORT_REVIEW', '拒绝不改工作流状态');
  // 退回不受此门（review_reject 回 DESIGN_REVIEW 是合法出路）。
  const rejected = await service.concludeReportReview('cap-r', { taskId, verdict: 'reject' });
  assert.equal(rejected.to, 'DESIGN_REVIEW');
});

// ---------------------------------------------------------------------------
// 终批复核门漏口（2026-11-22 收官轮）：派发暂停窗口扫描面 / 入口来源收窄
// ---------------------------------------------------------------------------

/** 有界自旋等待（setImmediate 轮询直至条件成立；超 spins 上限即失败）。 */
async function until(cond: () => boolean, spins = 200): Promise<void> {
  for (let i = 0; i < spins && !cond(); i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(cond(), 'until 条件未满足（超自旋上限）');
}

/** 该任务未终局的运行启动账本行数（kind=experiment-run 且 IN_FLIGHT/PREPARED）。 */
function openStartLedgerRows(h: ExperimentHost, taskId: string): number {
  const prefix = `experiment:${taskId}:run:`;
  const rows = h.db
    .prepare(
      `SELECT request_id FROM operations WHERE kind = 'experiment-run' AND status IN ('IN_FLIGHT', 'PREPARED')`,
    )
    .all() as Array<{ request_id: unknown }>;
  return rows.filter((row) => String(row.request_id ?? '').startsWith(prefix)).length;
}

test('在飞清零门（派发暂停窗口 HIGH）：workerStart 回执暂停期间 dispatched 未落账，beginEvaluation 仍被拒；恢复后派发收尾不受损', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-start-window' });
  const service = h.service();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.orca.nextWorkerStartGate = { promise: gate, release };

  const pending = service.dispatchRun('cap-c', { taskId, runId: 'run-window', armId: 'baseline' });
  // 等派发真正进入暂停窗口：启动账本行已落（begin 先于 workerStart）、
  // runDispatched 事件未落（事件在回执返回后）——正是单扫事件集的漏口面。
  await until(() => openStartLedgerRows(h, taskId) === 1);
  assert.equal(events(h, taskId, 'experiment_run_dispatched').length, 0, '窗口内 dispatched 事件尚未落账');

  expectGovThrow(() => service.beginEvaluation('cap-e', taskId), 'E_REQUEST_INVALID', '在飞 run-window');
  assert.equal(workflowStatus(h, taskId), 'RUNNING', '拒绝不改工作流状态');

  release!();
  const dispatched = await pending;
  assert.equal(dispatched.status, 'DISPATCHED', '窗口关闭后回执恢复、派发正常收尾');
  await service.completeRun('cap-e', {
    taskId,
    runId: 'run-window',
    summary: '暂停窗口运行的回执',
    outcome: 'completed',
    bytes: 10,
  });
  const advanced = await service.beginEvaluation('cap-e', taskId);
  assert.equal(advanced.to, 'BENCHMARKING', '回执落账后在飞清零、门放行');
});

// ---------------------------------------------------------------------------
// 崩溃窗口封死（codex-loop 终验第二次复现）：worker 启动成功后 dispatched 事件
// 与账本 confirm 两步落账的顺序——事件先行，任一步失败的残留态都在扫描面内。
// 注错手段为库面触发器（真实路径驱动，非库面手术）：两写同步无 await，只有
// 在语句层注错才能把进程退出的中间态钉进真实派发序列。
// ---------------------------------------------------------------------------

test('崩溃窗口（confirm 落账失败）：事件已落而账本留 IN_FLIGHT，beginEvaluation 仍拒；回执后照常放行', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-confirm-crash' });
  const service = h.service();
  // 实验运行账本的 confirm UPDATE 落账即失败——复现「dispatched 事件已写、
  // confirm 永未落地」的进程退出残留态（fail-closed 方向的另一半）。
  h.db
    .prepare(
      `CREATE TRIGGER inj_confirm_crash BEFORE UPDATE ON operations
         WHEN NEW.status = 'CONFIRMED' AND OLD.request_id LIKE 'experiment:%:run:%'
         BEGIN SELECT RAISE(ABORT, 'injected-confirm-crash'); END`,
    )
    .run();
  await assert.rejects(
    service.dispatchRun('cap-c', { taskId, runId: 'run-crash', armId: 'baseline' }),
    /injected-confirm-crash/,
  );
  h.db.prepare('DROP TRIGGER inj_confirm_crash').run();

  // 残留态双源都在扫描面：dispatched 事件存在＋账本行未终局。
  assert.equal(events(h, taskId, 'experiment_run_dispatched').length, 1, '事件先于 confirm 落账');
  assert.equal(
    String(h.db.prepare('SELECT status FROM operations WHERE request_id = ?').get(`experiment:${taskId}:run:run-crash:1`)?.status),
    'IN_FLIGHT',
    'confirm 失败后账本行保持未终局',
  );
  expectGovThrow(() => service.beginEvaluation('cap-e', taskId), 'E_REQUEST_INVALID', '在飞 run-crash');
  assert.equal(workflowStatus(h, taskId), 'RUNNING', '拒绝不改工作流状态');

  // fail-closed 不锁死：回执先于账本源扣减，completeRun 照常收口、门放行。
  await service.completeRun('cap-e', {
    taskId,
    runId: 'run-crash',
    summary: '崩溃窗口运行的回执',
    outcome: 'completed',
    bytes: 10,
  });
  const advanced = await service.beginEvaluation('cap-e', taskId);
  assert.equal(advanced.to, 'BENCHMARKING', '开放账本行不拦回执结算');
});

test('崩溃窗口（事件落账失败）：账本留 IN_FLIGHT 且事件不存在，仍被启动账本面拦下（旧序即双漏口）', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-event-crash' });
  const service = h.service();
  // runDispatched 事件 INSERT 即失败——复现「worker 已启动、事件永未落账」。
  // 旧序（confirm 先行）此处残留 CONFIRMED 行＋无事件＝在飞门双漏（本缺陷）；
  // 新序（事件先行）confirm 未执行，账本行留在扫描面。
  // CREATE TRIGGER 不接受绑定参数：taskId 是本测试常量，内联拼接。
  h.db.exec(
    `CREATE TRIGGER inj_event_crash BEFORE INSERT ON events
       WHEN NEW.type = 'experiment_run_dispatched' AND NEW.task_id = '${taskId}'
       BEGIN SELECT RAISE(ABORT, 'injected-event-crash'); END`,
  );
  await assert.rejects(
    service.dispatchRun('cap-c', { taskId, runId: 'run-crash', armId: 'variant-a' }),
    /injected-event-crash/,
  );
  h.db.prepare('DROP TRIGGER inj_event_crash').run();

  assert.equal(events(h, taskId, 'experiment_run_dispatched').length, 0, '事件未落账');
  assert.equal(
    String(h.db.prepare('SELECT status FROM operations WHERE request_id = ?').get(`experiment:${taskId}:run:run-crash:1`)?.status),
    'IN_FLIGHT',
    'confirm 在事件之后，未执行',
  );
  expectGovThrow(() => service.beginEvaluation('cap-e', taskId), 'E_REQUEST_INVALID', '在飞 run-crash');
  assert.equal(workflowStatus(h, taskId), 'RUNNING', '拒绝不改工作流状态');
});

test('在飞清零门（DECIDED 双保险·启动账本面）：REPORT_REVIEW 下出现未终局启动账本行时终审接受被拒', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-decided-start-ledger' });
  const service = h.service();
  await service.dispatchRun('cap-c', { taskId, runId: 'run-b', armId: 'baseline' });
  await service.completeRun('cap-e', { taskId, runId: 'run-b', summary: '回执', outcome: 'completed', bytes: 10 });
  await service.beginEvaluation('cap-e', taskId);
  await service.evaluateRuns('cap-judge', { taskId });
  await service.recordDecision('cap-e', taskId, { outcome: 'reject', rationale: '无增益' });
  await service.submitForReportReview('cap-e', taskId);
  assert.equal(workflowStatus(h, taskId), 'REPORT_REVIEW');
  // 与 dispatched 漂移例同口径的库面手术：注入 createRunLedger.begin 形状的
  // 未终局启动账本行（进程暂停在 workerStart 等待中的持久痕迹）。
  const now = new Date().toISOString();
  h.db
    .prepare(
      `INSERT INTO operations
         (operation_id, request_id, request_hash, kind, status, current_step, external_refs_json, receipt_json, error_code, created_at, updated_at)
       VALUES (?, ?, ?, 'experiment-run', 'IN_FLIGHT', 'run-start', ?, NULL, NULL, ?, ?)`,
    )
    .run(
      'gop_phantom_start',
      `experiment:${taskId}:run:run-phantom-start:1`,
      '0'.repeat(64),
      JSON.stringify({ runId: 'run-phantom-start', armId: 'variant-a', attempt: 1 }),
      now,
      now,
    );

  expectGovThrow(
    () => service.concludeReportReview('cap-r', { taskId, verdict: 'accept' }),
    'E_REQUEST_INVALID',
    '在飞 run-phantom-start',
  );
  assert.equal(workflowStatus(h, taskId), 'REPORT_REVIEW', '拒绝不改工作流状态');
});

test('在飞清零门（入口收窄 MEDIUM）：在飞运行存在时 beginRuns/submitForReportReview 两条通用 advance 替代路径均被拒，不得绕开 RUNNING→BENCHMARKING 门', async () => {
  const h = host();
  const { taskId } = await setupRunningTask(h, { taskId: 'gt-experiment-entry-narrow' });
  const service = h.service();
  await service.dispatchRun('cap-c', { taskId, runId: 'run-flying', armId: 'baseline' });
  // 正门：在飞清零门拒。
  expectGovThrow(() => service.beginEvaluation('cap-e', taskId), 'E_REQUEST_INVALID', '在飞 run-flying');
  // 替代路径一：beginRuns 不限来源状态时从 RUNNING 走通用 advance 即
  // RUNNING→BENCHMARKING，清零门被绕开；收窄到 DESIGN_REVIEW 后按来源状态拒。
  expectGovThrow(() => service.beginRuns('cap-c', taskId), 'E_REQUEST_INVALID', '实验开始运行');
  // 替代路径二：submitForReportReview 同型（BENCHMARKING 起才受理）。
  expectGovThrow(() => service.submitForReportReview('cap-e', taskId), 'E_REQUEST_INVALID', '实验送报告评审');
  assert.equal(workflowStatus(h, taskId), 'RUNNING', '两条替代路径都不改工作流状态');
  // 收窄不伤主线：运行收尾→正门放行→BENCHMARKING 下送审照常。
  await service.completeRun('cap-e', { taskId, runId: 'run-flying', summary: '回执', outcome: 'completed', bytes: 10 });
  const advanced = await service.beginEvaluation('cap-e', taskId);
  assert.equal(advanced.to, 'BENCHMARKING');
  const submitted = await service.submitForReportReview('cap-e', taskId);
  assert.equal(submitted.to, 'REPORT_REVIEW');
});
