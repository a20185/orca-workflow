/**
 * P2.2 恢复面单测（控制器登记项：P2.1 评审 I1 后半）：research:/experiment:
 * 前缀的派发步骤操作不再归 envelope——operation-show 可连线、verify-external
 * 按「任务名下未人账派工」分类（排除认领 worker 与其他已人账派发）、
 * confirm-done 收养账面（adopted 事件计入尝试计数）、mark-failed-retryable
 * 落步骤失败事件（重派自动递增 attempt 键）。
 */
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import {
  createRecoveryService,
  type RecoveryService,
  type ResumeResult,
} from '../../../src/services/recovery.ts';
import { createResearchService, type ResearchService } from '../../../src/services/research.ts';
import { collectJudgeRuns } from '../../../src/services/judge.ts';
import { createExperimentService, type ExperimentService } from '../../../src/services/experiments.ts';
import { researchSpec } from '../research/testing.ts';
import { createExperimentHost, experimentSpec, validDesign, type ExperimentHost } from './testing.ts';
import { expectGovError } from '../claims/testing.ts';

type VerificationView = Extract<ResumeResult, { readonly action: 'verify-external' }>;
type DispositionView = Extract<ResumeResult, { readonly action: 'confirm-done' | 'mark-failed-retryable' }>;

function asVerification(result: ResumeResult): VerificationView {
  assert.equal(result.action, 'verify-external');
  return result as VerificationView;
}

function asDisposition(result: ResumeResult): DispositionView {
  assert.ok(result.action === 'confirm-done' || result.action === 'mark-failed-retryable');
  return result as DispositionView;
}

const hosts: ExperimentHost[] = [];

function host(stepTimeoutMs = 40): ExperimentHost {
  const h = createExperimentHost({ stepTimeoutMs });
  hosts.push(h);
  return h;
}

function operationIdOf(db: DatabaseSync, requestId: string): string {
  const row = db.prepare('SELECT operation_id FROM operations WHERE request_id = ?').get(requestId);
  assert.ok(row, `操作行应存在: ${requestId}`);
  return String(row.operation_id);
}

function operationStatus(db: DatabaseSync, requestId: string): string {
  return String(db.prepare('SELECT status FROM operations WHERE request_id = ?').get(requestId)?.status);
}

function recovery(h: ExperimentHost): RecoveryService {
  return createRecoveryService({
    db: h.db,
    config: h.config,
    // research-source/experiment-run 查明面只触 workerList；其余动词在这些
    // 类别上结构性不可达，以真端口注入（FakeExperimentOrca 全动词可用）。
    orca: h.orca,
    jj: {
      workspaceAdd: async () => ({ ok: true, name: 'n', path: '/tmp/n', opIds: [] }),
      workspaceForget: async () => ({ ok: true, name: 'n', opIds: [] }),
      workspaceList: async () => ({ ok: true, workspaces: [] }),
    } as never,
    env: h.deps.env as never,
    stepTimeoutMs: h.deps.stepTimeoutMs,
  });
}

function setListedWorkers(
  h: ExperimentHost,
  taskId: string,
  dispatches: readonly { readonly dispatchId: string; readonly state: string }[],
): void {
  const orcaTaskId = String(h.db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(taskId)?.orca_task_id);
  h.orca.listedWorkers = dispatches.map((d) => ({ dispatchId: d.dispatchId, taskId: orcaTaskId, state: d.state }));
}

function claimDispatchId(h: ExperimentHost, taskId: string): string {
  const rows = h.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'claim_worker_start'")
    .all(taskId);
  const ids = rows
    .map((row) => (JSON.parse(String(row.payload_json)) as { dispatchId?: unknown }).dispatchId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  assert.equal(ids.length, 1, '认领 worker 派工恰好一条');
  return ids[0] as string;
}

after(async () => {
  for (const h of hosts) {
    h.dispose();
  }
});

async function hangResearchSource(h: ExperimentHost): Promise<{ service: ResearchService; taskId: string }> {
  const service = createResearchService({
    db: h.db,
    config: h.config,
    orca: h.orca,
    jj: h.deps.jj,
    env: h.deps.env,
    stepTimeoutMs: h.deps.stepTimeoutMs,
    now: () => new Date(h.clock.nowMs),
  });
  const spec = researchSpec(h.root, { artifactRoot: h.artifactRoot, taskId: 'gt-recovery-research' });
  await service.declareResearch({ spec, session: 'cap-d' });
  // 剧本按调用序号消耗：script[0]=认领 worker（ready），script[1]=来源派发（挂起）。
  h.orca.script.push({ kind: 'ready' }, { kind: 'hang' });
  await service.claimResearch('cap-c', { taskId: 'gt-recovery-research' });
  const result = await service.dispatchSource('cap-c', {
    taskId: 'gt-recovery-research',
    sourceId: 'src-uncertain',
  });
  assert.equal(result.status, 'PARKED', '挂起来源应停车');
  return { service, taskId: 'gt-recovery-research' };
}

test('research: 前缀归 research-source 操作类（不再 envelope）：show 可连线任务', async () => {
  const h = host();
  const { taskId } = await hangResearchSource(h);
  const requestId = `research:${taskId}:source:src-uncertain:1`;
  assert.equal(operationStatus(h.db, requestId), 'UNCERTAIN');
  const shown = await recovery(h).operationShow({ requestId });
  assert.equal(shown.linkage.category, 'research-source');
  assert.equal(shown.linkage.taskId, taskId);
  assert.equal(shown.linkage.runWorkerId, 'src-uncertain');
  assert.equal(shown.linkage.runAttempt, 1);
});

test('research-source verify-external：排除认领 worker 与已人账派工，孤儿派工判 DONE', async () => {
  const h = host();
  const { taskId } = await hangResearchSource(h);
  const claimDispatch = claimDispatchId(h, taskId);
  // 任务名下三个派工：认领 worker（claim_worker_start 已人账）、另一来源的
  // 已人账派发、本步骤的孤儿派工——只有孤儿应参与分类。
  h.db
    .prepare(
      "INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, 'research_source_dispatched', 'cap-c', ?, 'x', ?)",
    )
    .run(
      taskId,
      JSON.stringify({ sourceId: 'src-other', dispatchId: 'disp-other-source', attempt: 1 }),
      new Date().toISOString(),
    );
  const orphan = 'disp-orphan-r1';
  setListedWorkers(h, taskId, [
    { dispatchId: claimDispatch, state: 'running' },
    { dispatchId: 'disp-other-source', state: 'ready' },
    { dispatchId: orphan, state: 'ready' },
  ]);
  const requestId = `research:${taskId}:source:src-uncertain:1`;
  const verified = asVerification(
    await recovery(h).operationResume({
      operationId: operationIdOf(h.db, requestId),
      action: 'verify-external',
      session: 'cap-op',
    }),
  );
  assert.equal(verified.classification, 'EXTERNAL_DONE');
  assert.ok(verified.reason.includes(orphan));
});

test('research-source confirm-done：收养账面（adopted 事件计入尝试计数），同 sourceId 重派递增 attempt', async () => {
  const h = host();
  const { service, taskId } = await hangResearchSource(h);
  const rec = recovery(h);
  const requestId = `research:${taskId}:source:src-uncertain:1`;
  const operationId = operationIdOf(h.db, requestId);
  const orphan = 'disp-orphan-r2';
  setListedWorkers(h, taskId, [{ dispatchId: orphan, state: 'ready' }]);
  const verified = asVerification(
    await rec.operationResume({ operationId, action: 'verify-external', session: 'cap-op' }),
  );
  assert.equal(verified.classification, 'EXTERNAL_DONE');

  // confirm 前置：必须引用本操作的 verify-external 回执。
  await expectGovError(
    rec.operationResume({ operationId, action: 'confirm-done', session: 'cap-op' }),
    'E_RECOVERY_UNVERIFIED',
  );
  const confirmed = asDisposition(
    await rec.operationResume({
      operationId,
      action: 'confirm-done',
      session: 'cap-op',
      verificationRef: verified.verificationId,
    }),
  );
  assert.equal(confirmed.idempotentReplay, false);
  const summary = confirmed.summary as { dispatchId?: string; adopted?: boolean };
  assert.equal(summary.dispatchId, orphan);
  assert.equal(summary.adopted, true);
  assert.equal(operationStatus(h.db, requestId), 'CONFIRMED');
  const adopted = h.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'research_source_dispatched'")
    .all(taskId)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
  assert.equal(adopted.length, 1);
  assert.equal(adopted[0]?.['adopted'], true);
  assert.equal(adopted[0]?.['attempt'], 1);
  assert.equal(adopted[0]?.['dispatchId'], orphan);

  // resume 后同 sourceId 重派（codex-loop iter1）：收养的在飞派发未收尾——
  // 重复派发幂等返回该派发（不新起 worker、不开 attempt=2 账本）。
  await service.resumeResearch('cap-op', taskId);
  const replay = await service.dispatchSource('cap-c', { taskId, sourceId: 'src-uncertain' });
  assert.equal(replay.status, 'DISPATCHED');
  if (replay.status === 'DISPATCHED') {
    assert.equal(replay.replay, true, '在飞派发的重复准入是幂等回放');
    assert.equal(replay.dispatchId, orphan);
  }
  assert.equal(operationStatus(h.db, `research:${taskId}:source:src-uncertain:2`), 'undefined');

  // 收尾（stopSource 落 stopped 事件）后重派：在飞派发已终局，新账本键 attempt=2。
  await service.stopSource('cap-op', { taskId, sourceId: 'src-uncertain', reason: 'source_stalled' });
  await service.resumeResearch('cap-op', taskId);
  h.orca.script.push({ kind: 'ready' });
  const retry = await service.dispatchSource('cap-c', { taskId, sourceId: 'src-uncertain' });
  assert.equal(retry.status, 'DISPATCHED');
  if (retry.status === 'DISPATCHED') {
    assert.equal(retry.replay, false);
  }
  assert.equal(operationStatus(h.db, `research:${taskId}:source:src-uncertain:2`), 'CONFIRMED');
});

test('research-source mark-failed-retryable：ABSENT 落步骤失败事件，重派走新 attempt', async () => {
  const h = host();
  const { service, taskId } = await hangResearchSource(h);
  const rec = recovery(h);
  const requestId = `research:${taskId}:source:src-uncertain:1`;
  const operationId = operationIdOf(h.db, requestId);
  // 只剩认领 worker（已人账）：未人账派工为零 → ABSENT。
  setListedWorkers(h, taskId, [{ dispatchId: claimDispatchId(h, taskId), state: 'running' }]);
  const verified = asVerification(
    await rec.operationResume({ operationId, action: 'verify-external', session: 'cap-op' }),
  );
  assert.equal(verified.classification, 'EXTERNAL_ABSENT');
  await expectGovError(
    rec.operationResume({
      operationId,
      action: 'confirm-done',
      session: 'cap-op',
      verificationRef: verified.verificationId,
    }),
    'E_RECOVERY_UNVERIFIED',
    '不可 confirm-done',
  );
  const marked = asDisposition(
    await rec.operationResume({
      operationId,
      action: 'mark-failed-retryable',
      session: 'cap-op',
      verificationRef: verified.verificationId,
    }),
  );
  const summary = marked.summary as { disposition?: string };
  assert.equal(summary.disposition, 'failed-retryable');
  assert.equal(operationStatus(h.db, requestId), 'FAILED');
  const failed = h.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'research_source_failed'")
    .all(taskId)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.['attempt'], 1);
  await service.resumeResearch('cap-op', taskId);
  h.orca.script.push({ kind: 'ready' });
  const retry = await service.dispatchSource('cap-c', { taskId, sourceId: 'src-uncertain' });
  assert.equal(retry.status, 'DISPATCHED');
  assert.equal(operationStatus(h.db, `research:${taskId}:source:src-uncertain:2`), 'CONFIRMED');
});

test('research-source 多个未人账派工 → UNKNOWN（无法唯一归属，转人工）', async () => {
  const h = host();
  const { taskId } = await hangResearchSource(h);
  setListedWorkers(h, taskId, [
    { dispatchId: 'disp-orphan-a', state: 'ready' },
    { dispatchId: 'disp-orphan-b', state: 'ready' },
  ]);
  const requestId = `research:${taskId}:source:src-uncertain:1`;
  const verified = asVerification(
    await recovery(h).operationResume({
      operationId: operationIdOf(h.db, requestId),
      action: 'verify-external',
      session: 'cap-op',
    }),
  );
  assert.equal(verified.classification, 'EXTERNAL_UNKNOWN');
  assert.ok(verified.reason.includes('2'));
});

// ---------------------------------------------------------------------------
// experiment: 前缀同型接线
// ---------------------------------------------------------------------------

async function hangExperimentRun(h: ExperimentHost): Promise<{ service: ExperimentService; taskId: string }> {
  const service = h.service();
  const spec = experimentSpec(h.root, {
    artifactRoot: h.artifactRoot,
    taskId: 'gt-recovery-experiment',
  });
  await service.declareExperiment({ spec, session: 'cap-d' });
  // 剧本按调用序号消耗：script[0]=认领 worker（ready），script[1]=运行派发（挂起）。
  h.orca.script.push({ kind: 'ready' }, { kind: 'hang' });
  await service.claimExperiment('cap-c', { taskId: 'gt-recovery-experiment' });
  await service.lockDesign('cap-c', 'gt-recovery-experiment', validDesign());
  await service.beginRuns('cap-c', 'gt-recovery-experiment');
  const result = await service.dispatchRun('cap-c', {
    taskId: 'gt-recovery-experiment',
    runId: 'run-uncertain',
    armId: 'baseline',
  });
  assert.equal(result.status, 'PARKED', '挂起运行应停车');
  return { service, taskId: 'gt-recovery-experiment' };
}

test('experiment: 前缀归 experiment-run 操作类：show 连线、孤儿判 DONE、confirm 收养、重派递增', async () => {
  const h = host();
  const { service, taskId } = await hangExperimentRun(h);
  const rec = recovery(h);
  const requestId = `experiment:${taskId}:run:run-uncertain:1`;
  assert.equal(operationStatus(h.db, requestId), 'UNCERTAIN');
  const shown = await rec.operationShow({ requestId });
  assert.equal(shown.linkage.category, 'experiment-run');
  assert.equal(shown.linkage.runWorkerId, 'run-uncertain');

  const orphan = 'disp-orphan-e1';
  setListedWorkers(h, taskId, [{ dispatchId: orphan, state: 'ready' }]);
  const verified = asVerification(
    await rec.operationResume({
      operationId: operationIdOf(h.db, requestId),
      action: 'verify-external',
      session: 'cap-op',
    }),
  );
  assert.equal(verified.classification, 'EXTERNAL_DONE');
  const confirmedRaw = await rec.operationResume({
    operationId: operationIdOf(h.db, requestId),
    action: 'confirm-done',
    session: 'cap-op',
    verificationRef: verified.verificationId,
  });
  const confirmed = asDisposition(confirmedRaw);
  const summary = confirmed.summary as { dispatchId?: string; adopted?: boolean };
  assert.equal(summary.dispatchId, orphan);
  assert.equal(summary.adopted, true);
  const adopted = h.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'experiment_run_dispatched'")
    .all(taskId)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
  assert.equal(adopted[0]?.['runId'], 'run-uncertain');
  assert.equal(adopted[0]?.['adopted'], true);
  assert.equal(adopted[0]?.['attempt'], 1);
  // 臂归属随收养事件补写（codex-loop iter1）：armId 从启动前账本（external_
  // refs_json）取明文，collectJudgeRuns 的臂间切片不再永久丢该运行。
  assert.equal(adopted[0]?.['armId'], 'baseline');
  const opRefs = h.db
    .prepare('SELECT external_refs_json FROM operations WHERE request_id = ?')
    .get(requestId);
  const refs = JSON.parse(String(opRefs?.external_refs_json)) as Record<string, unknown>;
  assert.equal(refs['armId'], 'baseline', '启动前账本已落明文 armId');
  await service.completeRun('cap-e', {
    taskId,
    runId: 'run-uncertain',
    summary: '被收养运行的完成回执',
    outcome: 'completed',
    bytes: 10,
  });
  const judged = collectJudgeRuns(h.db, taskId);
  assert.equal(judged.length, 1);
  assert.equal(judged[0]?.armId, 'baseline', '收养运行进入 judge 投影时臂归属不丢');

  // resume → DESIGN_REVIEW → advance（锁定设计存续）→ 同 runId 重派（codex-loop
  // iter1）：收养的在飞派发未收尾，重复派发幂等返回（不新起 worker、不开 :2）。
  await service.resumeExperiment('cap-op', taskId);
  await service.beginRuns('cap-op', taskId);
  const replay = await service.dispatchRun('cap-c', { taskId, runId: 'run-uncertain', armId: 'baseline' });
  assert.equal(replay.status, 'DISPATCHED');
  if (replay.status === 'DISPATCHED') {
    assert.equal(replay.replay, true, '在飞派发的重复准入是幂等回放');
    assert.equal(replay.dispatchId, orphan);
  }
  assert.equal(operationStatus(h.db, `experiment:${taskId}:run:run-uncertain:2`), 'undefined');

  // 换臂重派拒绝：在飞 attempt 属 baseline，variant 臂不得无检查换臂。
  await expectGovError(
    service.dispatchRun('cap-c', { taskId, runId: 'run-uncertain', armId: 'variant-a' }),
    'E_REQUEST_INVALID',
    '换臂',
  );

  // 收尾（stopRun 落 stopped 事件）后重派：在飞派发已终局，新账本键 attempt=2。
  await service.stopRun('cap-op', { taskId, runId: 'run-uncertain', reason: 'run_stalled' });
  await service.resumeExperiment('cap-op', taskId);
  await service.beginRuns('cap-op', taskId);
  h.orca.script.push({ kind: 'ready' });
  const retry = await service.dispatchRun('cap-c', { taskId, runId: 'run-uncertain', armId: 'baseline' });
  assert.equal(retry.status, 'DISPATCHED');
  if (retry.status === 'DISPATCHED') {
    assert.equal(retry.replay, false);
  }
  assert.equal(operationStatus(h.db, `experiment:${taskId}:run:run-uncertain:2`), 'CONFIRMED');
});

test('experiment-run mark-failed-retryable：ABSENT 落失败事件，重派走新 attempt', async () => {
  const h = host();
  const { service, taskId } = await hangExperimentRun(h);
  const rec = recovery(h);
  const requestId = `experiment:${taskId}:run:run-uncertain:1`;
  const operationId = operationIdOf(h.db, requestId);
  setListedWorkers(h, taskId, []);
  const verified = asVerification(
    await rec.operationResume({ operationId, action: 'verify-external', session: 'cap-op' }),
  );
  assert.equal(verified.classification, 'EXTERNAL_ABSENT');
  const marked = asDisposition(
    await rec.operationResume({
      operationId,
      action: 'mark-failed-retryable',
      session: 'cap-op',
      verificationRef: verified.verificationId,
    }),
  );
  assert.equal((marked.summary as { disposition?: string }).disposition, 'failed-retryable');
  assert.equal(operationStatus(h.db, requestId), 'FAILED');
  const failed = h.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'experiment_run_failed'")
    .all(taskId)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
  assert.equal(failed[0]?.['runId'], 'run-uncertain');
  assert.equal(failed[0]?.['attempt'], 1);
  await service.resumeExperiment('cap-op', taskId);
  await service.beginRuns('cap-op', taskId);
  h.orca.script.push({ kind: 'ready' });
  const retry = await service.dispatchRun('cap-c', { taskId, runId: 'run-uncertain', armId: 'baseline' });
  assert.equal(retry.status, 'DISPATCHED');
  assert.equal(operationStatus(h.db, `experiment:${taskId}:run:run-uncertain:2`), 'CONFIRMED');
});
