/**
 * P2.1 研究流程服务单测：declare/claim 研究入口、来源派发预算入口、检查点/
 * 超时停止路径、PARKED 收口、五态迁移与「不经实验直接 DONE」的完整链路。
 * 假 Orca 端口逐段脚本化（ready/receipt-failed/hang），不触任何真实模型。
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { GovError } from '../../../src/domain/errors.ts';
import { researchCountLimits } from '../../../src/services/research.ts';
import { readWorkflowStatus } from '../../../src/services/workflow-state.ts';
import {
  createResearchHost,
  researchSpec,
  setupCollectingTask,
  type ResearchHost,
} from './testing.ts';
import { expectGovError } from '../claims/testing.ts';

const hosts: ResearchHost[] = [];

function host(): ResearchHost {
  const h = createResearchHost();
  hosts.push(h);
  return h;
}

function workflowStatus(h: ResearchHost, taskId: string): string {
  return readWorkflowStatus(h.db, taskId).status;
}

function events(h: ResearchHost, taskId: string, type: string): Record<string, unknown>[] {
  return h.db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC')
    .all(taskId, type)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
}

after(async () => {
  for (const h of hosts) {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// 入口：declare/claim 的研究处理路径
// ---------------------------------------------------------------------------

test('declareResearch + claimResearch：认领先驱动工作流 start，runRoot 路径成立', async () => {
  const h = host();
  const { taskId, claimId } = await setupCollectingTask(h);
  assert.ok(claimId.startsWith('gcl_'));
  assert.equal(workflowStatus(h, taskId), 'COLLECTING');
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

test('claimResearch 的 start 前置：认领确定失败后重试不被工作流状态卡死', async () => {
  const h = host();
  const spec = researchSpec(h.root, { artifactRoot: h.artifactRoot, taskId: 'gt-research-retry' });
  const service = h.service();
  await service.declareResearch({ spec, session: 'cap-d' });
  // 首次认领：worker 启动确定失败（回滚删认领行）；start 已先行翻转。
  h.orca.script.push({ kind: 'receipt-failed', failedStage: 'worktree_create' });
  await expectGovError(service.claimResearch('cap-c', { taskId: 'gt-research-retry' }), 'E_CLAIM_PREP_FAILED');
  assert.equal(workflowStatus(h, 'gt-research-retry'), 'COLLECTING');
  // 重试（默认 ready）：跳过 start（状态已非 DECLARED），认领成功；wf_start 仍只一条。
  const second = await service.claimResearch('cap-c', { taskId: 'gt-research-retry' });
  assert.equal(second.status, 'DISPATCHED');
  assert.equal(workflowStatus(h, 'gt-research-retry'), 'COLLECTING');
  assert.equal(events(h, 'gt-research-retry', 'wf_start').length, 1);
});

test('declareResearch/claimResearch 拒绝非 research 任务', async () => {
  const h = host();
  const { sampleSpec } = await import('../claims/testing.ts');
  const engineering = {
    ...sampleSpec({ taskId: 'gt-research-eng' }),
    schemaVersion: 2,
    workType: 'engineering',
    complexity: 'simple',
    stageChannels: {},
    riskLevel: 'low',
  };
  await expectGovError(
    h.service().declareResearch({ spec: engineering, session: 'cap-d' }),
    'E_REQUEST_INVALID',
    '研究声明入口只接受 research',
  );
});

// ---------------------------------------------------------------------------
// 来源派发：预算入口与账本语义
// ---------------------------------------------------------------------------

test('researchCountLimits：上限来自任务书（maxSources→派发上限），run 侧零值失败关闭', () => {
  const spec = researchSpec('x', { maxSources: 7 }) as { budget: { maxSources: number } };
  assert.deepEqual(researchCountLimits(spec as never), {
    maxSourceDispatches: 7,
    maxRunDispatches: 0,
    runTimeoutSeconds: 0,
  });
});

test('dispatchSource：经 beforeSource 准入，worker 以 runRoot 子目录启动，回执与事件落账', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h);
  const result = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-alpha' });
  if (result.status !== 'DISPATCHED') {
    assert.fail(`应 DISPATCHED: ${result.status}`);
  }
  assert.ok(result.admission.admitted);
  assert.equal(result.admission.replay, false);
  const start = h.orca.workerStartCalls.at(-1);
  assert.ok(start);
  assert.equal(start.worktree, `path:${path.join(h.root, 'run', 'sources', 'src-alpha')}`);
  assert.equal(start.agent, 'opencode');
  assert.ok(fs.existsSync(path.join(h.root, 'run', 'sources', 'src-alpha')));
  const op = h.db
    .prepare('SELECT status FROM operations WHERE request_id = ?')
    .get(`research:${taskId}:source:src-alpha:1`);
  assert.equal(String(op?.status), 'CONFIRMED');
  const dispatched = events(h, taskId, 'research_source_dispatched');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]?.['sourceId'], 'src-alpha');
});

test('dispatchSource：collector 阶段通道经 settings 注入（P1.3 采集通道消费面）', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, {
    taskId: 'gt-research-chan',
    stageChannels: { collector: 'chan-collect' },
  });
  const result = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-chan' });
  if (result.status !== 'DISPATCHED') {
    assert.fail(`应 DISPATCHED: ${result.status}`);
  }
  const start = h.orca.workerStartCalls.at(-1);
  assert.ok(start?.agent?.startsWith('claude --settings '));
  assert.ok(start?.agent?.endsWith('chan-collect.settings.json'));
  const dispatched = events(h, taskId, 'research_source_dispatched')[0];
  assert.equal(dispatched?.['channelId'], 'chan-collect');
});

test('来源数达 maxSources 后派发 → PARKED：保留证据、usage 可审', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-cap', maxSources: 1 });
  const first = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-1' });
  assert.equal(first.status, 'DISPATCHED');
  const second = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-2' });
  assert.equal(second.status, 'PARKED');
  assert.equal(workflowStatus(h, taskId), 'PARKED');
  assert.ok(events(h, taskId, 'wf_budget_exhausted').length >= 1);
  assert.ok(events(h, taskId, 'budget_parked').length >= 1);
  if (second.status === 'PARKED' && 'admission' in second && !second.admission.admitted) {
    assert.equal(second.admission.usage.sourceDispatches, 1);
    assert.equal(second.admission.reason, 'source_dispatch_limit');
  } else {
    assert.fail('parked 结果缺 admission 面');
  }
});

test('已准入来源超限后的重复准入返回 parked（非 admitted-replay）：usage 区分「曾有准入」', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-replay', maxSources: 1 });
  const first = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-1' });
  assert.equal(first.status, 'DISPATCHED');
  // 同一 sourceId 重派：额度已满 → parked（不是 replay 准入）；
  // usage.sourceDispatches=1 表明账本曾有准入，不得误读为「从未准入」。
  const replay = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-1' });
  assert.equal(replay.status, 'PARKED');
  if (replay.status === 'PARKED' && 'admission' in replay && !replay.admission.admitted) {
    assert.equal(replay.admission.usage.sourceDispatches, 1);
  } else {
    assert.fail('重派应 parked');
  }
  assert.equal(workflowStatus(h, taskId), 'PARKED');
  // 已完成证据保留：此前派发事实仍在账上。
  assert.equal(events(h, taskId, 'research_source_dispatched').length, 1);
});

test('任务墙钟超限 → 派发被拒并按 PARKED 收口（reason=task_wall_seconds）', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, {
    taskId: 'gt-research-wall',
    maxWallSeconds: 60,
    maxSources: 5,
  });
  const first = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-1' });
  assert.equal(first.status, 'DISPATCHED');
  h.clock.nowMs += 61_000;
  const second = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-2' });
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

test('来源启动挂起 → withStepTimeout 判不确定：账本 UNCERTAIN + PARKED，不无限等待', async () => {
  const h = createResearchHost({ stepTimeoutMs: 40 });
  hosts.push(h);
  // 剧本按调用序号消耗：script[0] 是认领 worker（ready），script[1] 是来源派发（挂起）。
  h.orca.script.push({ kind: 'ready' }, { kind: 'hang' });
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-hang' });
  const began = Date.now();
  const result = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-hang' });
  const elapsed = Date.now() - began;
  assert.ok(elapsed < 5_000, `不应无限等待(${elapsed}ms)`);
  assert.equal(result.status, 'PARKED');
  if (result.status === 'PARKED' && 'reason' in result) {
    assert.equal(result.reason, 'source_timeout');
  } else {
    assert.fail('挂起应按 source_timeout 收口');
  }
  const op = h.db
    .prepare('SELECT status, error_code FROM operations WHERE request_id = ?')
    .get(`research:${taskId}:source:src-hang:1`);
  assert.equal(String(op?.status), 'UNCERTAIN');
  assert.equal(String(op?.error_code), 'E_CLAIM_UNCERTAIN');
  assert.equal(workflowStatus(h, taskId), 'PARKED');
  assert.equal(events(h, taskId, 'research_source_stopped')[0]?.['reason'], 'source_timeout');
});

test('来源启动确定失败 → FAILED 不 park，换 attempt 可重派', async () => {
  const h = host();
  h.orca.script.push({ kind: 'ready' }, { kind: 'receipt-failed', failedStage: 'agent_readiness' });
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-fail' });
  const failed = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-f' });
  assert.equal(failed.status, 'FAILED');
  if (failed.status === 'FAILED') {
    assert.equal(failed.code, 'E_ORCA_CALL_FAILED');
  }
  assert.equal(workflowStatus(h, taskId), 'COLLECTING');
  const op = h.db
    .prepare('SELECT status FROM operations WHERE request_id = ?')
    .get(`research:${taskId}:source:src-f:1`);
  assert.equal(String(op?.status), 'FAILED');
  assert.equal(events(h, taskId, 'research_source_failed').length, 1);
  // 重派：新 attempt 账本键，默认 ready 成功。
  const retry = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-f' });
  assert.equal(retry.status, 'DISPATCHED');
  const op2 = h.db
    .prepare('SELECT status FROM operations WHERE request_id = ?')
    .get(`research:${taskId}:source:src-f:2`);
  assert.equal(String(op2?.status), 'CONFIRMED');
});

test('stopSource：卡住来源按 dispatch 停止 + PARKED；workerStop 失败不阻断收口', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-stop' });
  const dispatched = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-stall' });
  assert.equal(dispatched.status, 'DISPATCHED');
  h.orca.failNextWorkerStop = new GovError('E_ORCA_CALL_FAILED', '停止失败（尽力而为）');
  const stopped = await h.service().stopSource('cap-op', {
    taskId,
    sourceId: 'src-stall',
    reason: 'source_stalled',
    note: '终端无输出 30 分钟',
  });
  assert.equal(stopped.status, 'PARKED');
  if (dispatched.status === 'DISPATCHED') {
    assert.deepEqual(h.orca.workerStopCalls, [dispatched.dispatchId]);
  }
  const stoppedEvent = events(h, taskId, 'research_source_stopped')[0];
  assert.equal(stoppedEvent?.['reason'], 'source_stalled');
  assert.ok(typeof stoppedEvent?.['stopError'] === 'string');
  assert.equal(workflowStatus(h, taskId), 'PARKED');
});

test('在飞来源重复派发幂等：不新起 worker、不增 attempt（codex-loop iter1）', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-inflight' });
  const first = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-dup' });
  assert.equal(first.status, 'DISPATCHED');
  if (first.status !== 'DISPATCHED') {
    assert.fail('首派应成功');
  }
  const workerStartsBefore = h.orca.workerStartCalls.length;
  const again = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-dup' });
  assert.equal(again.status, 'DISPATCHED');
  if (again.status !== 'DISPATCHED') {
    assert.fail('重派应幂等 DISPATCHED');
  }
  assert.equal(again.replay, true);
  assert.equal(again.dispatchId, first.dispatchId);
  assert.equal(h.orca.workerStartCalls.length, workerStartsBefore, '不得新起采集 worker');
  assert.equal(
    h.db.prepare('SELECT COUNT(*) AS c FROM operations WHERE request_id = ?').get(`research:${taskId}:source:src-dup:2`)?.c,
    0,
    '不得新开 attempt=2 账本',
  );
});

// ---------------------------------------------------------------------------
// 崩溃窗口封死（codex-loop 终验第二次复现，与实验侧同型同修）：worker 启动成功
// 后 sourceDispatched 事件与账本 confirm 两步落账的顺序——事件先行。注错手段
// 为库面触发器（真实路径驱动）：两写同步无 await，只有在语句层注错才能把进程
// 退出的中间态钉进真实派发序列。
// ---------------------------------------------------------------------------

test('崩溃窗口（confirm 落账失败）：事件已落而账本留 IN_FLIGHT，重派幂等返回在飞派发、不起第二只 worker', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-confirm-crash' });
  const service = h.service();
  // 来源步骤账本的 confirm UPDATE 落账即失败——复现「sourceDispatched 事件已写、
  // confirm 永未落地」的进程退出残留态。
  h.db
    .prepare(
      `CREATE TRIGGER inj_src_confirm_crash BEFORE UPDATE ON operations
         WHEN NEW.status = 'CONFIRMED' AND OLD.request_id LIKE 'research:%:source:%'
         BEGIN SELECT RAISE(ABORT, 'injected-src-confirm-crash'); END`,
    )
    .run();
  await assert.rejects(
    service.dispatchSource('cap-c', { taskId, sourceId: 'src-crash' }),
    /injected-src-confirm-crash/,
  );
  h.db.prepare('DROP TRIGGER inj_src_confirm_crash').run();

  assert.equal(events(h, taskId, 'research_source_dispatched').length, 1, '事件先于 confirm 落账');
  assert.equal(
    String(h.db.prepare('SELECT status FROM operations WHERE request_id = ?').get(`research:${taskId}:source:src-crash:1`)?.status),
    'IN_FLIGHT',
    'confirm 失败后账本行保持未终局',
  );
  // 事件在账 ⇒ 幂等门判定在飞：重派返回该派发，不 attempt+1、不新起 worker。
  const workerStartsBefore = h.orca.workerStartCalls.length;
  const again = await service.dispatchSource('cap-c', { taskId, sourceId: 'src-crash' });
  if (again.status !== 'DISPATCHED') {
    assert.fail(`重派应幂等 DISPATCHED: ${String(again.status)}`);
  }
  assert.equal(again.replay, true);
  assert.equal(
    again.dispatchId,
    String(events(h, taskId, 'research_source_dispatched')[0]?.['dispatchId']),
  );
  assert.equal(h.orca.workerStartCalls.length, workerStartsBefore, '不得新起采集 worker');
  assert.equal(
    h.db.prepare('SELECT COUNT(*) AS c FROM operations WHERE request_id = ?').get(`research:${taskId}:source:src-crash:2`)?.c,
    0,
    '不得新开 attempt=2 账本',
  );
});

test('崩溃窗口（事件落账失败）：账本留 IN_FLIGHT 且事件不存在，重派撞 in_flight 账本被拒（fail-closed 不双跑）', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-event-crash' });
  const service = h.service();
  // sourceDispatched 事件 INSERT 即失败——旧序（confirm 先行）此处残留
  // CONFIRMED 行＋无事件＝幂等门漏判，重派会 attempt+1 静默双跑（本缺陷）；
  // 新序（事件先行）confirm 未执行，开放账本行使 beginOperation 拒绝同 attempt
  // 新开（in_flight）——宁可拒绝转 operation-resume，不可双跑。
  // CREATE TRIGGER 不接受绑定参数：taskId 是本测试常量，内联拼接。
  h.db.exec(
    `CREATE TRIGGER inj_src_event_crash BEFORE INSERT ON events
       WHEN NEW.type = 'research_source_dispatched' AND NEW.task_id = '${taskId}'
       BEGIN SELECT RAISE(ABORT, 'injected-src-event-crash'); END`,
  );
  await assert.rejects(
    service.dispatchSource('cap-c', { taskId, sourceId: 'src-crash' }),
    /injected-src-event-crash/,
  );
  h.db.prepare('DROP TRIGGER inj_src_event_crash').run();

  assert.equal(events(h, taskId, 'research_source_dispatched').length, 0, '事件未落账');
  assert.equal(
    String(h.db.prepare('SELECT status FROM operations WHERE request_id = ?').get(`research:${taskId}:source:src-crash:1`)?.status),
    'IN_FLIGHT',
    'confirm 在事件之后，未执行',
  );
  const workerStartsBefore = h.orca.workerStartCalls.length;
  await expectGovError(service.dispatchSource('cap-c', { taskId, sourceId: 'src-crash' }), 'E_REQUEST_INVALID', '非新开');
  assert.equal(events(h, taskId, 'research_source_dispatched').length, 0, '不得落 dispatched');
  assert.equal(h.orca.workerStartCalls.length, workerStartsBefore, '不得新起采集 worker');
});

test('stopSource 受理 PARKED：预算停车后仍可停掉在飞来源（照实验侧 Minor C 先例扩受理）', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, {
    taskId: 'gt-research-stop-parked',
    maxSourceBytes: 2_000,
  });
  const dispatched = await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-park' });
  assert.equal(dispatched.status, 'DISPATCHED');
  // 字节超限把工作流推向 PARKED（recordSourceProgress 超限 parkForBudget 不停 worker）。
  const cp = await h.service().recordSourceProgress('cap-e', { taskId, sourceId: 'src-park', bytes: 2_500 });
  assert.equal(cp.status, 'PARKED');
  assert.equal(workflowStatus(h, taskId), 'PARKED');
  // PARKED 态 stopSource 不再被状态门拒绝：采集进程可停，收口幂等。
  const stopped = await h.service().stopSource('cap-op', { taskId, sourceId: 'src-park', reason: 'source_stalled' });
  assert.equal(stopped.status, 'PARKED');
  if (dispatched.status === 'DISPATCHED') {
    assert.deepEqual(h.orca.workerStopCalls, [dispatched.dispatchId], '真实调 workerStop 停掉在飞采集');
  }
  assert.equal(events(h, taskId, 'research_source_stopped')[0]?.['reason'], 'source_stalled');
});

// ---------------------------------------------------------------------------
// 进度检查点与字节预算
// ---------------------------------------------------------------------------

test('recordSourceProgress：每次调用即检查点，字节超限即停并 PARKED', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, {
    taskId: 'gt-research-bytes',
    maxSourceBytes: 2_000,
  });
  await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-big' });
  const cp1 = await h.service().recordSourceProgress('cap-e', { taskId, sourceId: 'src-big', bytes: 1_500 });
  assert.equal(cp1.status, 'CHECKPOINT');
  const cp2 = await h.service().recordSourceProgress('cap-e', { taskId, sourceId: 'src-big', bytes: 900 });
  assert.equal(cp2.status, 'PARKED');
  assert.equal(cp2.usage.bytesUsed, 2_400);
  assert.equal(cp2.usage.bytesLimit, 2_000);
  assert.equal(cp2.usage.reasons.includes('evidence_bytes'), true);
  const checkpoints = h.db
    .prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'budget_source_usage'")
    .get(taskId);
  assert.equal(Number(checkpoints?.c), 2, '两次检查点各落一条 append-only 用量事件');
  assert.equal(workflowStatus(h, taskId), 'PARKED');
});

test('completeSource：证据先行（超限收口后事实记录仍在），字节上限来自 maxSourceBytes', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, {
    taskId: 'gt-research-complete',
    maxSourceBytes: 2_000,
  });
  await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-a' });
  const done = await h.service().completeSource('cap-e', {
    taskId,
    sourceId: 'src-a',
    summary: '官方文档：通道注入只接受绝对路径 settings',
    uri: 'https://example.com/docs/channel',
    bytes: 2_500,
  });
  assert.equal(done.status, 'PARKED');
  const row = h.db
    .prepare("SELECT evidence_id, kind, payload_json FROM workflow_evidence WHERE task_id = ?")
    .get(taskId);
  assert.ok(row, '超限收口后已完成来源证据仍在（只增不改）');
  const payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
  assert.equal(payload['kind'], 'source');
  assert.equal(payload['sourceBytes'], 2_500);
  assert.equal(workflowStatus(h, taskId), 'PARKED');
  const exhausted = events(h, taskId, 'wf_budget_exhausted')[0];
  assert.equal(
    (exhausted?.['detail'] as Record<string, unknown> | undefined)?.['reason'],
    'evidence_bytes',
  );
});

test('completeSource 正常路径：RECORDED + 来源清单可见', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-ok' });
  await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-ok' });
  const done = await h.service().completeSource('cap-e', {
    taskId,
    sourceId: 'src-ok',
    summary: '内部实验记录：v9 臂结果摘要',
    bytes: 120,
  });
  assert.equal(done.status, 'RECORDED');
  assert.equal(done.usage.bytesUsed, 120);
  assert.equal(workflowStatus(h, taskId), 'COLLECTING');
});

// ---------------------------------------------------------------------------
// 状态机：五态迁移、非法边、终态不经 MERGED
// ---------------------------------------------------------------------------

test('完整主线：两来源 → 分析 → 报告 → 决定 → DONE，不经实验不经合并', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-full', maxSources: 2 });
  const service = h.service();
  for (const sourceId of ['src-1', 'src-2']) {
    await service.dispatchSource('cap-c', { taskId, sourceId });
  }
  const done1 = await service.completeSource('cap-e', {
    taskId,
    sourceId: 'src-1',
    summary: '来源一事实',
    bytes: 100,
  });
  assert.equal(done1.status, 'RECORDED');
  const done2 = await service.completeSource('cap-e', {
    taskId,
    sourceId: 'src-2',
    summary: '来源二事实',
    bytes: 100,
  });
  assert.equal(done2.status, 'RECORDED');

  // 第三个来源：额度满 → PARKED 不适用（先走主线：直接进入分析）。
  await service.beginAnalysis('cap-e', taskId);
  assert.equal(workflowStatus(h, taskId), 'ANALYZING');

  const analysis = await service.recordAnalysis('cap-e', taskId, {
    topic: '通道注入安全性',
    claims: [
      { text: 'settings 只经 agent Command 注入', sourceEvidenceIds: [done1.evidenceId], unknown: false },
      { text: '旧版 Orca 对 --agent Command 的兼容行为', sourceEvidenceIds: [], unknown: true },
    ],
  });
  assert.equal(analysis.supportedCount, 1);
  assert.equal(analysis.unknownCount, 1);
  assert.ok(fs.existsSync(analysis.artifactPath));
  assert.ok(analysis.artifactPath.startsWith(h.artifactRoot));

  const report = await service.recordReport('cap-e', taskId, {
    kind: 'report',
    markdown: '# 研究报告\n\n结论：采纳绝对路径 settings 注入。\n',
  });
  assert.equal(report.kind, 'report');
  assert.ok(fs.existsSync(path.join(h.artifactRoot, 'research', 'report.md')));

  await service.submitForDecisionReview('cap-e', taskId);
  assert.equal(workflowStatus(h, taskId), 'DECISION_REVIEW');

  // 无决定证据时终审接受被 NOT_READY 拒绝（研究门槛只需 decision，无需实验回执）。
  await expectGovError(
    (async () => service.concludeDecisionReview('cap-r', { taskId, accept: true }))(),
    'E_REQUEST_INVALID',
    'NOT_READY',
  );

  const decision = await service.recordDecision('cap-e', taskId, {
    outcome: 'adopt',
    rationale: '失败关闭语义满足注入安全要求',
    decidedBy: 'review-board',
  });
  assert.equal(decision.outcome, 'adopt');

  const accepted = await service.concludeDecisionReview('cap-r', { taskId, accept: true });
  assert.equal(accepted.to, 'DONE');
  assert.equal(workflowStatus(h, taskId), 'DONE');
  // 终态不经 MERGED：无合并行、任务不在 MERGED，终态意图已发。
  const merges = h.db.prepare('SELECT COUNT(*) AS c FROM merges').get();
  assert.equal(Number(merges?.c), 0);
  const taskStatus = String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status);
  assert.notEqual(taskStatus, 'MERGED');
  assert.ok(events(h, taskId, 'cleanup_intent').length >= 1);
  // 证据面：两个 source + 一个 decision；无 run-receipt/metric（报告可不经过实验）。
  const kinds = h.db
    .prepare('SELECT kind FROM workflow_evidence WHERE task_id = ? ORDER BY rowid')
    .all(taskId)
    .map((row) => String(row.kind));
  assert.deepEqual(kinds, ['source', 'source', 'decision']);
});

test('终审退回：DECISION_REVIEW --review_reject--> ANALYZING', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-reject' });
  const service = h.service();
  await service.dispatchSource('cap-c', { taskId, sourceId: 'src-1' });
  await service.completeSource('cap-e', { taskId, sourceId: 'src-1', summary: '事实', bytes: 10 });
  await service.beginAnalysis('cap-e', taskId);
  await service.recordDecision('cap-e', taskId, { outcome: 'shelve', rationale: '证据不足' });
  await service.submitForDecisionReview('cap-e', taskId);
  const rejected = await service.concludeDecisionReview('cap-r', { taskId, accept: false });
  assert.equal(rejected.to, 'ANALYZING');
});

test('非法迁移拒绝：ANALYZING 下派发来源、终态后 resume', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-illegal' });
  const service = h.service();
  await service.beginAnalysis('cap-e', taskId);
  await expectGovError(
    service.dispatchSource('cap-c', { taskId, sourceId: 'src-late' }),
    'E_REQUEST_INVALID',
    '研究来源派发',
  );
  // 走到 DONE 后 resume 是非法边。
  await service.recordDecision('cap-e', taskId, { outcome: 'adopt', rationale: 'r' });
  await service.submitForDecisionReview('cap-e', taskId);
  await service.concludeDecisionReview('cap-e', { taskId, accept: true });
  assert.throws(() => service.resumeResearch('cap-op', taskId), (err: unknown) => {
    assert.ok(err instanceof GovError);
    assert.equal(err.code, 'E_TRANSITION_INVALID');
    return true;
  });
});

test('cancelResearch 双层收口：工作流 CANCELLED + 任务行 CANCELLED', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-cancel' });
  const cancelled = await h.service().cancelResearch('cap-op', taskId);
  assert.equal(cancelled.to, 'CANCELLED');
  assert.equal(workflowStatus(h, taskId), 'CANCELLED');
  const taskStatus = String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status);
  assert.equal(taskStatus, 'CANCELLED');
});

test('PARKED 后 resume 回 COLLECTING；迟到来源完成在 PARKED 仍留证据', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-resume', maxSources: 1 });
  const service = h.service();
  await service.dispatchSource('cap-c', { taskId, sourceId: 'src-only' });
  const over = await service.dispatchSource('cap-c', { taskId, sourceId: 'src-next' });
  assert.equal(over.status, 'PARKED');
  // 迟到完成：PARKED 状态仍记录来源事实（保留已完成证据优先）。
  const late = await service.completeSource('cap-e', {
    taskId,
    sourceId: 'src-only',
    summary: '迟到完成的事实记录',
    bytes: 50,
  });
  assert.equal(late.status, 'RECORDED');
  const resumed = await service.resumeResearch('cap-op', taskId);
  assert.equal(resumed.to, 'COLLECTING');
});

// ---------------------------------------------------------------------------
// 评审修复回归（I1/I2/I3）
// ---------------------------------------------------------------------------

test('I1：挂起（UNCERTAIN）尝试计入重试键——resume 后同 sourceId 重派不撞账本行', async () => {
  const h = createResearchHost({ stepTimeoutMs: 40 });
  hosts.push(h);
  // 剧本按调用序号消耗：认领 ready、首次派发挂起、重派 ready。
  h.orca.script.push({ kind: 'ready' }, { kind: 'hang' }, { kind: 'ready' });
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-uncertain-retry' });
  const service = h.service();
  const first = await service.dispatchSource('cap-c', { taskId, sourceId: 'src-u' });
  if (first.status !== 'PARKED' || !('reason' in first)) {
    assert.fail(`首次派发应按超时停车: ${JSON.stringify(first)}`);
  }
  assert.equal(first.reason, 'source_timeout');
  await service.resumeResearch('cap-op', taskId);
  // 未计 stopped 尝试时，重派会算出 attempt=1 撞上既有 UNCERTAIN 行（replay 拒绝）。
  const retry = await service.dispatchSource('cap-c', { taskId, sourceId: 'src-u' });
  if (retry.status !== 'DISPATCHED') {
    assert.fail(`重派应成功: ${JSON.stringify(retry)}`);
  }
  const op1 = h.db
    .prepare('SELECT status FROM operations WHERE request_id = ?')
    .get(`research:${taskId}:source:src-u:1`);
  const op2 = h.db
    .prepare('SELECT status FROM operations WHERE request_id = ?')
    .get(`research:${taskId}:source:src-u:2`);
  assert.equal(String(op1?.status), 'UNCERTAIN');
  assert.equal(String(op2?.status), 'CONFIRMED');
});

test('I2：completeSource 先准入后落证据——未准入来源被拒且不留幽灵证据行', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-ghost' });
  await expectGovError(
    h.service().completeSource('cap-e', {
      taskId,
      sourceId: 'src-never-dispatched',
      summary: '未经准入的完成',
      bytes: 10,
    }),
    'E_REQUEST_INVALID',
    '未经 beforeSource 准入',
  );
  const rows = h.db
    .prepare('SELECT COUNT(*) AS c FROM workflow_evidence WHERE task_id = ?')
    .get(taskId);
  assert.equal(Number(rows?.c), 0, '失败路径不得残留证据行');
});

test('I3：stopSource 按 sourceId 定位——多来源在飞时停非最新来源也真实调 workerStop', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-multi', maxSources: 3 });
  const service = h.service();
  const a = await service.dispatchSource('cap-c', { taskId, sourceId: 'src-a' });
  const b = await service.dispatchSource('cap-c', { taskId, sourceId: 'src-b' });
  if (a.status !== 'DISPATCHED' || b.status !== 'DISPATCHED') {
    assert.fail('两来源应都在飞');
  }
  // 全局最近一条 dispatched 属于 src-b：按 sourceId 定位才能停到 src-a。
  const stopped = await service.stopSource('cap-op', { taskId, sourceId: 'src-a', reason: 'source_stalled' });
  assert.equal(stopped.status, 'PARKED');
  assert.equal(stopped.dispatchId, a.dispatchId);
  assert.deepEqual(h.orca.workerStopCalls, [a.dispatchId]);
});

test('P2.1 修复轮 Minor 残余：已准入来源 + 非法载荷 → usage 事件零残留（形状先于落账）', async () => {
  const h = host();
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-research-shape' });
  await h.service().dispatchSource('cap-c', { taskId, sourceId: 'src-shape' });
  // 空 summary：证据 schema 在任何账落库前拒绝——不留无证据对应的用量事件。
  await expectGovError(
    h.service().completeSource('cap-e', {
      taskId,
      sourceId: 'src-shape',
      summary: '',
      bytes: 10,
    }),
    'E_REQUEST_INVALID',
  );
  const usageEvents = h.db
    .prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'budget_source_usage'")
    .get(taskId);
  assert.equal(Number(usageEvents?.c), 0, '形状失败不留孤儿用量事件');
  const evidenceRows = h.db
    .prepare('SELECT COUNT(*) AS c FROM workflow_evidence WHERE task_id = ?')
    .get(taskId);
  assert.equal(Number(evidenceRows?.c), 0, '形状失败不留证据行');
  // 合法载荷随后照常落账（拒绝不消耗准入）。
  const done = await h.service().completeSource('cap-e', {
    taskId,
    sourceId: 'src-shape',
    summary: '合法事实记录',
    bytes: 10,
  });
  assert.equal(done.status, 'RECORDED');
});
