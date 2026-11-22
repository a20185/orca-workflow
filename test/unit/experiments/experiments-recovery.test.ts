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
  // 已人账派发（事件 join 到已终结账本行才算入账）、本步骤的孤儿派工——
  // 只有孤儿应参与分类。
  h.db
    .prepare(
      "INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, 'research_source_dispatched', 'cap-c', ?, 'x', ?)",
    )
    .run(
      taskId,
      JSON.stringify({ sourceId: 'src-other', dispatchId: 'disp-other-source', attempt: 1 }),
      new Date().toISOString(),
    );
  const settledAt = new Date().toISOString();
  h.db
    .prepare(
      `INSERT INTO operations
         (operation_id, request_id, request_hash, kind, status, current_step, external_refs_json, receipt_json, error_code, created_at, updated_at)
       VALUES ('gop_other_source', ?, ?, 'research-source', 'CONFIRMED', 'settled', NULL, NULL, NULL, ?, ?)`,
    )
    .run(`research:${taskId}:source:src-other:1`, '0'.repeat(64), settledAt, settledAt);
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

// ---------------------------------------------------------------------------
// 换序残留态（codex-loop 终验第三次 HIGH F1）：dispatched 事件先落、账本
// confirm 后落（e6a243f）——两写之间中断留下「事件已存在＋账本行开放」。
// accounted 必须按「事件 join 已终结账本行」入账：无差别计入会把本步骤的
// 活 worker 自身排除出候选，无其他孤儿时候选空 → 误判 ABSENT →
// mark-failed-retryable 对活 worker 错误结算（不停 worker，同 ID 重派双启动）。
// ---------------------------------------------------------------------------

/** 已人账派发的完整账面（事件＋CONFIRMED 账本行），用于钉「join 终结行才入账」。 */
function seedSettledDispatch(
  h: ExperimentHost,
  taskId: string,
  input: { readonly flow: 'research' | 'experiment'; readonly workerId: string; readonly dispatchId: string },
): void {
  const kind = input.flow === 'research' ? 'source' : 'run';
  h.db
    .prepare(
      "INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, 'cap-c', ?, 'x', ?)",
    )
    .run(
      taskId,
      input.flow === 'research' ? 'research_source_dispatched' : 'experiment_run_dispatched',
      JSON.stringify({
        ...(input.flow === 'research' ? { sourceId: input.workerId } : { runId: input.workerId }),
        dispatchId: input.dispatchId,
        attempt: 1,
      }),
      new Date().toISOString(),
    );
  const settledAt = new Date().toISOString();
  h.db
    .prepare(
      `INSERT INTO operations
         (operation_id, request_id, request_hash, kind, status, current_step, external_refs_json, receipt_json, error_code, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'CONFIRMED', 'settled', NULL, NULL, NULL, ?, ?)`,
    )
    .run(
      `gop_${input.dispatchId}`,
      `${input.flow}:${taskId}:${kind}:${input.workerId}:1`,
      '0'.repeat(64),
      input.flow === 'research' ? 'research-source' : 'experiment-run',
      settledAt,
      settledAt,
    );
}

/** 残留态断言：dispatched 事件已存在＋步骤账本行停留 IN_FLIGHT（confirm 未落地）。 */
function assertSwapResidue(h: ExperimentHost, taskId: string, eventType: string, requestId: string, dispatchId: string): void {
  assert.equal(operationStatus(h.db, requestId), 'IN_FLIGHT', 'confirm 未落地，账本行开放');
  const rows = h.db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ?')
    .all(taskId, eventType)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
  const mine = rows.filter((payload) => payload['dispatchId'] === dispatchId);
  assert.equal(mine.length, 1, 'dispatched 事件已先于 confirm 落账');
  assert.equal(mine[0]?.['attempt'], 1);
}

/** 触发器让步骤账本的 confirm UPDATE 落库即崩——真实派发路径复现换序中断。 */
async function crashOnConfirm(h: ExperimentHost, requestIdPattern: string, dispatch: () => Promise<unknown>): Promise<void> {
  h.db.exec(
    `CREATE TRIGGER inj_confirm_crash BEFORE UPDATE ON operations
       WHEN NEW.status = 'CONFIRMED' AND OLD.request_id LIKE '${requestIdPattern}'
       BEGIN SELECT RAISE(ABORT, 'injected-confirm-crash'); END`,
  );
  try {
    await assert.rejects(dispatch(), /injected-confirm-crash/);
  } finally {
    h.db.prepare('DROP TRIGGER inj_confirm_crash').run();
  }
}

async function crashConfirmExperimentRun(h: ExperimentHost): Promise<{ taskId: string; requestId: string; liveDispatch: string }> {
  const service = h.service();
  const taskId = 'gt-recovery-experiment-swap';
  const liveDispatch = 'disp-live-run';
  const spec = experimentSpec(h.root, { artifactRoot: h.artifactRoot, taskId });
  await service.declareExperiment({ spec, session: 'cap-d' });
  // 剧本按调用序号消耗：script[0]=认领 worker，script[1]=运行派发（成功后 confirm 崩）。
  h.orca.script.push({ kind: 'ready' }, { kind: 'ready', dispatchId: liveDispatch });
  await service.claimExperiment('cap-c', { taskId });
  await service.lockDesign('cap-c', taskId, validDesign());
  await service.beginRuns('cap-c', taskId);
  await crashOnConfirm(h, 'experiment:%:run:%', () =>
    service.dispatchRun('cap-c', { taskId, runId: 'run-swap', armId: 'baseline' }),
  );
  const requestId = `experiment:${taskId}:run:run-swap:1`;
  assertSwapResidue(h, taskId, 'experiment_run_dispatched', requestId, liveDispatch);
  return { taskId, requestId, liveDispatch };
}

async function crashConfirmResearchSource(h: ExperimentHost): Promise<{ taskId: string; requestId: string; liveDispatch: string }> {
  const service = createResearchService({
    db: h.db,
    config: h.config,
    orca: h.orca,
    jj: h.deps.jj,
    env: h.deps.env,
    stepTimeoutMs: h.deps.stepTimeoutMs,
    now: () => new Date(h.clock.nowMs),
  });
  const taskId = 'gt-recovery-research-swap';
  const liveDispatch = 'disp-live-src';
  const spec = researchSpec(h.root, { artifactRoot: h.artifactRoot, taskId });
  await service.declareResearch({ spec, session: 'cap-d' });
  h.orca.script.push({ kind: 'ready' }, { kind: 'ready', dispatchId: liveDispatch });
  await service.claimResearch('cap-c', { taskId });
  await crashOnConfirm(h, 'research:%:source:%', () =>
    service.dispatchSource('cap-c', { taskId, sourceId: 'src-swap' }),
  );
  const requestId = `research:${taskId}:source:src-swap:1`;
  assertSwapResidue(h, taskId, 'research_source_dispatched', requestId, liveDispatch);
  return { taskId, requestId, liveDispatch };
}

function eventCount(h: ExperimentHost, taskId: string, type: string): number {
  return Number(h.db.prepare('SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = ?').get(taskId, type)?.c);
}

test('experiment-run 换序残留态：事件＋开放账本的活 worker 留候选 → DONE 收养，不再误判 ABSENT 错误结算', async () => {
  const h = host();
  const { taskId, requestId, liveDispatch } = await crashConfirmExperimentRun(h);
  const rec = recovery(h);
  const operationId = operationIdOf(h.db, requestId);
  // 三态齐备的排除面：认领 worker（认领事件）、已人账派发（事件＋终结账本行）、
  // 本步骤残留态活 worker（事件＋开放账本行）——只有残留态进候选。
  seedSettledDispatch(h, taskId, { flow: 'experiment', workerId: 'run-other', dispatchId: 'disp-other-run' });
  setListedWorkers(h, taskId, [
    { dispatchId: claimDispatchId(h, taskId), state: 'running' },
    { dispatchId: 'disp-other-run', state: 'ready' },
    { dispatchId: liveDispatch, state: 'ready' },
  ]);
  const verified = asVerification(
    await rec.operationResume({ operationId, action: 'verify-external', session: 'cap-op' }),
  );
  assert.equal(verified.classification, 'EXTERNAL_DONE', verified.reason);
  assert.ok(verified.reason.includes(liveDispatch));
  const confirmed = asDisposition(
    await rec.operationResume({
      operationId,
      action: 'confirm-done',
      session: 'cap-op',
      verificationRef: verified.verificationId,
    }),
  );
  const summary = confirmed.summary as { dispatchId?: string; adopted?: boolean };
  assert.equal(summary.dispatchId, liveDispatch);
  assert.equal(summary.adopted, true);
  assert.equal(operationStatus(h.db, requestId), 'CONFIRMED', 'confirm-done 正确收尾');
  assert.equal(eventCount(h, taskId, 'experiment_run_failed'), 0, '活 worker 未被 mark-failed-retryable 错误结算');
});

test('experiment-run 换序残留态：workerList 确无该派工 → 仍判 ABSENT → mark-failed-retryable 正常结算', async () => {
  const h = host();
  const { taskId, requestId } = await crashConfirmExperimentRun(h);
  const rec = recovery(h);
  const operationId = operationIdOf(h.db, requestId);
  // 清单上只有认领 worker 与已人账派发：残留态派工外部确实未存活 → 候选空。
  seedSettledDispatch(h, taskId, { flow: 'experiment', workerId: 'run-other', dispatchId: 'disp-other-run' });
  setListedWorkers(h, taskId, [
    { dispatchId: claimDispatchId(h, taskId), state: 'running' },
    { dispatchId: 'disp-other-run', state: 'ready' },
  ]);
  const verified = asVerification(
    await rec.operationResume({ operationId, action: 'verify-external', session: 'cap-op' }),
  );
  assert.equal(verified.classification, 'EXTERNAL_ABSENT', verified.reason);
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
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.['runId'], 'run-swap');
  assert.equal(failed[0]?.['attempt'], 1);
});

test('research-source 换序残留态：事件＋开放账本的活 worker 留候选 → DONE 收养，不再误判 ABSENT 错误结算', async () => {
  const h = host();
  const { taskId, requestId, liveDispatch } = await crashConfirmResearchSource(h);
  const rec = recovery(h);
  const operationId = operationIdOf(h.db, requestId);
  setListedWorkers(h, taskId, [
    { dispatchId: claimDispatchId(h, taskId), state: 'running' },
    { dispatchId: liveDispatch, state: 'ready' },
  ]);
  const verified = asVerification(
    await rec.operationResume({ operationId, action: 'verify-external', session: 'cap-op' }),
  );
  assert.equal(verified.classification, 'EXTERNAL_DONE', verified.reason);
  assert.ok(verified.reason.includes(liveDispatch));
  const confirmed = asDisposition(
    await rec.operationResume({
      operationId,
      action: 'confirm-done',
      session: 'cap-op',
      verificationRef: verified.verificationId,
    }),
  );
  const summary = confirmed.summary as { dispatchId?: string; adopted?: boolean };
  assert.equal(summary.dispatchId, liveDispatch);
  assert.equal(summary.adopted, true);
  assert.equal(operationStatus(h.db, requestId), 'CONFIRMED', 'confirm-done 正确收尾');
  assert.equal(eventCount(h, taskId, 'research_source_failed'), 0, '活 worker 未被 mark-failed-retryable 错误结算');
});

test('research-source 换序残留态：workerList 确无该派工 → 仍判 ABSENT → mark-failed-retryable 正常结算', async () => {
  const h = host();
  const { taskId, requestId } = await crashConfirmResearchSource(h);
  const rec = recovery(h);
  const operationId = operationIdOf(h.db, requestId);
  // 清单上只剩认领 worker：残留态派工外部确实未存活 → 候选空。
  setListedWorkers(h, taskId, [{ dispatchId: claimDispatchId(h, taskId), state: 'running' }]);
  const verified = asVerification(
    await rec.operationResume({ operationId, action: 'verify-external', session: 'cap-op' }),
  );
  assert.equal(verified.classification, 'EXTERNAL_ABSENT', verified.reason);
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
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'research_source_failed'")
    .all(taskId)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.['sourceId'], 'src-swap');
  assert.equal(failed[0]?.['attempt'], 1);
});
