/**
 * P1.2 runRoot/artifactRoot 清理执行单测（原 P1.1 边界测试的执行语义版）：
 * - 全量收尾链：工作流终态 → cleanup_intent → runCleanup 前置归档（含两根目录
 *   内容复制与哈希清单）→ runRoot 归档成功后销毁、artifactRoot 只保留不删 →
 *   认领 RELEASED（DONE）/FENCED（CANCELLED）→ 幂等重跑无重复副作用；
 * - 归档失败：全部目录保留、根项 failed、任务 cleanup_pending；修复后重跑
 *   可恢复（cleanup_pending 可重试）；
 * - 越界守卫：台账 refId 不在临时区的 run-root 拒绝删除（宁可残留）；
 * - PARKED（非业务终态）清理认领侧资源被拒；
 * - 登记幂等（同 taskId/kind/refId 重复登记不新增行）。
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFakeHost, declareSampleTask, type FakeHost } from '../claims/testing.ts';
import { FakeOrca } from '../claims/testing.ts';
import {
  archiveTask,
  cleanupItems,
  consumeCleanupIntents,
  registerCleanupItems,
  runCleanup,
} from '../../../src/services/cleanup.ts';
import type { WorkerSettleReceipt, WorkerShowReceipt } from '../../../src/adapters/orca.ts';
import type { OrcaSettlementPort } from '../../../src/services/ports.ts';
import { GovError } from '../../../src/domain/errors.ts';
import {
  appendWorkflowEvidence,
  applyWorkflowTransition,
} from '../../../src/services/workflow-state.ts';
import { createClaimService } from '../../../src/services/claims.ts';

/** 结算面可用的假 Orca：dispatch 项需要 workerStop/workerRelease 幂等回执。 */
class SettleOrca extends FakeOrca implements OrcaSettlementPort {
  readonly workerStopCalls: string[] = [];
  readonly workerReleaseCalls: string[] = [];
  private readonly settleReceipt = (dispatch: string): WorkerSettleReceipt => ({
    dispatchId: dispatch,
    state: 'settled',
    alreadySettled: true,
    processAction: 'none',
  });

  async workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.workerStopCalls.push(dispatch);
    return { ok: true, raw: this.settleReceipt(dispatch) };
  }

  async workerShow(dispatch: string): Promise<{ ok: true; raw: WorkerShowReceipt }> {
    throw new Error(`本测试不应调用 workerShow: ${dispatch}`);
  }

  async workerAbandon(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    throw new Error(`本测试不应调用 workerAbandon: ${dispatch}`);
  }

  async workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.workerReleaseCalls.push(dispatch);
    return { ok: true, raw: this.settleReceipt(dispatch) };
  }

  async sendToDispatch(): Promise<{ ok: true; raw: unknown }> {
    throw new Error('本测试不应调用 sendToDispatch');
  }
}

function researchSpec(taskId: string, runRoot: string, artifactRoot: string): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId,
    problem: '调研多模型路由实践',
    inScope: ['模型路由'],
    outOfScope: ['实现'],
    nonGoals: ['不写代码'],
    workType: 'research',
    complexity: 'simple',
    stageChannels: { collect: 'chan-a' },
    sourceScope: ['官方文档'],
    runRoot,
    artifactRoot,
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxSources: 20, maxSourceBytes: 10_000_000, maxWallSeconds: 3_600 },
  };
}

interface SeededRun {
  readonly host: FakeHost;
  readonly orca: SettleOrca;
  readonly taskId: string;
  readonly runRoot: string;
  readonly artifactRoot: string;
}

/** 声明 + 认领 + 接受 + 工作流推进到 DECISION_REVIEW，并写入交付产物。 */
async function seedResearchAtDecisionReview(taskId: string): Promise<SeededRun> {
  const host = createFakeHost();
  const orca = new SettleOrca();
  const runRoot = join(tmpdir(), `gov-p12-run-${taskId}`);
  const artifactRoot = join(homedir(), `.gov-p12-artifact-${taskId}`);
  await declareSampleTask(host, researchSpec(taskId, runRoot, artifactRoot));
  const claimService = createClaimService({
    db: host.db,
    config: host.config,
    orca,
    jj: host.jj,
    env: host.env,
    trustProvision: host.trust.provision,
    stepTimeoutMs: host.deps.stepTimeoutMs,
  });
  const claim = await claimService.claim('cap-coord', { taskId });
  await claimService.accept({ taskId, claimId: claim.claimId, tokenClaimId: claim.claimId, session: 'cap-exec' });
  applyWorkflowTransition(host.db, taskId, 'start');
  applyWorkflowTransition(host.db, taskId, 'advance');
  applyWorkflowTransition(host.db, taskId, 'advance');
  fs.writeFileSync(join(runRoot, 'scratch.log'), 'run scratch', 'utf8');
  fs.writeFileSync(join(artifactRoot, 'report.md'), '# 交付报告', 'utf8');
  return { host, orca, taskId, runRoot, artifactRoot };
}

function cleanupDirs(run: SeededRun): void {
  run.host.dispose();
  fs.rmSync(run.runRoot, { recursive: true, force: true });
  fs.rmSync(run.artifactRoot, { recursive: true, force: true });
}

function cleanupDeps(run: SeededRun, orcaOverride?: SettleOrca) {
  return {
    db: run.host.db,
    config: run.host.config,
    jj: run.host.jj,
    env: run.host.env,
    orca: orcaOverride ?? run.orca,
  };
}

test('登记幂等：同 taskId/kind/refId 重复登记不新增行', async () => {
  const run = await seedResearchAtDecisionReview('gt-p12-idem');
  try {
    const before = cleanupItems(run.host.db, run.taskId).length;
    registerCleanupItems(
      run.host.db,
      run.taskId,
      [
        { kind: 'run-root', refId: run.runRoot },
        { kind: 'artifact-root', refId: run.artifactRoot },
      ],
      'test-actor',
    );
    assert.equal(cleanupItems(run.host.db, run.taskId).length, before, '重复登记零新增');
  } finally {
    cleanupDirs(run);
  }
});

test('DONE 全量收尾：前置归档→runRoot 销毁/artifactRoot 保留→认领 RELEASED→重跑幂等', async () => {
  const run = await seedResearchAtDecisionReview('gt-p12-done');
  try {
    appendWorkflowEvidence(run.host.db, run.taskId, { kind: 'decision', summary: '结论：采用方案 B' }, 'exec');
    applyWorkflowTransition(run.host.db, run.taskId, 'review_accept');
    assert.equal(
      run.host.db
        .prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'cleanup_intent'")
        .get(run.taskId)?.c,
      1,
      '终态应发 cleanup_intent',
    );

    const consumed = consumeCleanupIntents(cleanupDeps(run), { taskId: run.taskId, actor: 'test' });
    assert.ok(consumed.consumed >= 1, 'workflow_terminal 意图应被消费为全量范围');
    const result = await runCleanup(cleanupDeps(run), { taskId: run.taskId, actor: 'test' });
    assert.equal(result.failed, 0, JSON.stringify(result.items.map((i) => [i.kind, i.lastError])));
    assert.equal(result.done, result.total);

    // runRoot 已删；artifactRoot 保留。
    assert.equal(fs.existsSync(run.runRoot), false, 'runRoot 归档成功后销毁');
    assert.equal(fs.existsSync(run.artifactRoot), true, 'artifactRoot 只归档保留，不删除');

    // 台账全 done；任务不挂 cleanup_pending；认领 RELEASED（DONE = 正常完成）。
    for (const item of cleanupItems(run.host.db, run.taskId)) {
      assert.equal(item.status, 'done', `${item.kind} 应 done`);
    }
    assert.notEqual(
      run.host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(run.taskId)?.blocked_reason,
      'cleanup_pending',
    );
    const claimStatus = run.host.db.prepare('SELECT status FROM claims WHERE task_id = ?').get(run.taskId)?.status;
    assert.equal(String(claimStatus), 'RELEASED');

    // 归档产物：两根目录内容复制 + 哈希清单 + 工作流证据进库快照。
    const dir = join(run.host.config.archiveRoot, run.taskId);
    const manifest = JSON.parse(fs.readFileSync(join(dir, 'archive-manifest.json'), 'utf8')) as {
      roots: Array<{ status: string; files: Array<{ name: string; sha256: string }> }>;
    };
    assert.deepEqual(
      manifest.roots.map((root) => root.files.map((file) => file.name)),
      [['run-root/scratch.log'], ['artifact-root/report.md']],
    );
    assert.ok(fs.existsSync(join(dir, 'run-root', 'scratch.log')));
    assert.ok(fs.existsSync(join(dir, 'artifact-root', 'report.md')));
    const snapshot = JSON.parse(fs.readFileSync(join(dir, 'db-snapshot.json'), 'utf8')) as {
      workflowState: { status: string };
      workflowEvidence: unknown[];
    };
    assert.equal(snapshot.workflowState.status, 'DONE');
    assert.equal(snapshot.workflowEvidence.length, 1);

    // 幂等重跑：done 项跳过，端口不重复调用，目录状态不变。
    const stopsBefore = run.orca.workerStopCalls.length;
    const releasesBefore = run.orca.workerReleaseCalls.length;
    const rerun = await runCleanup(cleanupDeps(run), { taskId: run.taskId, actor: 'test' });
    assert.equal(rerun.failed, 0);
    assert.equal(run.orca.workerStopCalls.length, stopsBefore, '重复恢复不产生重复副作用（端口零新调用）');
    assert.equal(run.orca.workerReleaseCalls.length, releasesBefore);
    assert.equal(fs.existsSync(run.artifactRoot), true);
  } finally {
    cleanupDirs(run);
  }
});

test('CANCELLED 收尾：认领 FENCED、任务状态联动 CANCELLED', async () => {
  const run = await seedResearchAtDecisionReview('gt-p12-cancel');
  try {
    applyWorkflowTransition(run.host.db, run.taskId, 'cancel', { actor: 'op' });
    assert.equal(
      String(run.host.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(run.taskId)?.status),
      'CANCELLED',
    );
    consumeCleanupIntents(cleanupDeps(run), { taskId: run.taskId, actor: 'test' });
    const result = await runCleanup(cleanupDeps(run), { taskId: run.taskId, actor: 'test' });
    assert.equal(result.failed, 0);
    assert.equal(String(run.host.db.prepare('SELECT status FROM claims WHERE task_id = ?').get(run.taskId)?.status), 'FENCED');
    assert.equal(fs.existsSync(run.runRoot), false);
    assert.equal(fs.existsSync(run.artifactRoot), true);
  } finally {
    cleanupDirs(run);
  }
});

test('取消带活来源 worker：全量枚举补扫 dispatched 事件，清理回执含该 worker 的 stop/release（codex-loop iter1）', async () => {
  const run = await seedResearchAtDecisionReview('gt-p12-liveworker');
  try {
    // 来源派发的 dispatchId 只在事件里（不入 claims/reviews 行）——直接落一条
    // dispatched 事件模拟在飞采集 worker（experiments-recovery 同款先例）。
    const sourceDispatch = 'disp-source-live-1';
    run.host.db
      .prepare(
        "INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, 'research_source_dispatched', 'cap-c', ?, 'x', ?)",
      )
      .run(
        run.taskId,
        JSON.stringify({ sourceId: 'src-live', dispatchId: sourceDispatch, attempt: 1 }),
        new Date().toISOString(),
      );

    applyWorkflowTransition(run.host.db, run.taskId, 'cancel', { actor: 'op' });
    consumeCleanupIntents(cleanupDeps(run), { taskId: run.taskId, actor: 'test' });
    // 全量枚举必须已把来源派工登记为 dispatch 清理项（旧口径只认领+评审资源）。
    const items = cleanupItems(run.host.db, run.taskId);
    assert.ok(
      items.some((item) => item.kind === 'dispatch' && item.refId === sourceDispatch),
      '来源派工应进入清理台账',
    );
    const result = await runCleanup(cleanupDeps(run), { taskId: run.taskId, actor: 'test' });
    assert.equal(result.failed, 0, JSON.stringify(result.items.map((i) => [i.kind, i.lastError])));
    const receiptItem = result.items.find((item) => item.kind === 'dispatch' && item.refId === sourceDispatch);
    assert.equal(receiptItem?.status, 'done');
    assert.ok(run.orca.workerStopCalls.includes(sourceDispatch), '在飞采集 worker 被 stop');
    assert.ok(run.orca.workerReleaseCalls.includes(sourceDispatch), '在飞采集 worker 被 release');
    assert.equal(fs.existsSync(run.runRoot), false, 'runRoot 仍在 worker 结算后销毁');
  } finally {
    cleanupDirs(run);
  }
});

test('归档失败：全部目录保留、根项 failed、任务 cleanup_pending；修复后重跑恢复', async () => {
  const run = await seedResearchAtDecisionReview('gt-p12-archfail');
  try {
    appendWorkflowEvidence(run.host.db, run.taskId, { kind: 'decision', summary: '结论' }, 'exec');
    applyWorkflowTransition(run.host.db, run.taskId, 'review_accept');

    // 制造归档失败：archiveRoot 路径被一个普通文件占据（mkdir ENOTDIR）。
    consumeCleanupIntents(cleanupDeps(run), { taskId: run.taskId, actor: 'test' });
    fs.rmSync(run.host.config.archiveRoot, { recursive: true, force: true });
    fs.writeFileSync(run.host.config.archiveRoot, 'not a dir', 'utf8');
    const failed = await runCleanup(cleanupDeps(run), { taskId: run.taskId, actor: 'test' });
    assert.equal(failed.failed, 2, 'run-root/artifact-root 两项均 failed');
    assert.ok(failed.items.every((item) => (item.lastError ?? '').includes('归档失败')));
    assert.equal(fs.existsSync(run.runRoot), true, '归档失败保留全部目录');
    assert.equal(fs.existsSync(run.artifactRoot), true);
    assert.equal(
      String(run.host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(run.taskId)?.blocked_reason),
      'cleanup_pending',
    );

    // 修复阻塞 → 重跑恢复（cleanup_pending 可重试）。
    fs.rmSync(run.host.config.archiveRoot, { force: true });
    const retried = await runCleanup(cleanupDeps(run), { taskId: run.taskId, actor: 'test' });
    assert.equal(retried.failed, 0, JSON.stringify(retried.items.map((i) => [i.kind, i.lastError])));
    assert.equal(fs.existsSync(run.runRoot), false);
    assert.equal(fs.existsSync(run.artifactRoot), true);
    assert.notEqual(
      run.host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(run.taskId)?.blocked_reason,
      'cleanup_pending',
    );
  } finally {
    cleanupDirs(run);
  }
});

test('越界守卫：runRoot 台账 refId 不在临时区时拒绝删除（宁可残留）', async () => {
  const run = await seedResearchAtDecisionReview('gt-p12-escape');
  try {
    appendWorkflowEvidence(run.host.db, run.taskId, { kind: 'decision', summary: '结论' }, 'exec');
    applyWorkflowTransition(run.host.db, run.taskId, 'review_accept');

    // 归档先行成功，再手工登记一条越界 run-root（模拟台账行被篡改/错写）。
    archiveTask(cleanupDeps(run), { taskId: run.taskId, actor: 'test' });
    const outside = join(homedir(), `.gov-p12-outside-${run.taskId}`);
    fs.mkdirSync(outside, { recursive: true });
    registerCleanupItems(run.host.db, run.taskId, [{ kind: 'run-root', refId: outside }], 'test');

    const result = await runCleanup(cleanupDeps(run), { taskId: run.taskId, actor: 'test' });
    const escapeItem = result.items.find((item) => item.refId === outside);
    assert.equal(escapeItem?.status, 'failed');
    assert.ok((escapeItem?.lastError ?? '').includes('不在系统临时区'));
    assert.equal(fs.existsSync(outside), true, '越界目录不得被删除');
    assert.equal(fs.existsSync(run.artifactRoot), true);
    fs.rmSync(outside, { recursive: true, force: true });
  } finally {
    cleanupDirs(run);
  }
});

test('PARKED 非业务终态：认领侧清理被拒（恢复需要资源在位）', async () => {
  const run = await seedResearchAtDecisionReview('gt-p12-parked');
  try {
    applyWorkflowTransition(run.host.db, run.taskId, 'budget_exhausted');
    let threw: unknown;
    try {
      await runCleanup(cleanupDeps(run), { taskId: run.taskId, actor: 'test' });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof GovError, `预期 GovError，实际: ${String(threw)}`);
    assert.equal((threw as GovError).code, 'E_CLEANUP_FAILED');
    assert.ok((threw as GovError).message.includes('PARKED'));
    assert.equal(fs.existsSync(run.runRoot), true, 'PARKED 期间 runRoot 保留');
    assert.equal(fs.existsSync(run.artifactRoot), true);
  } finally {
    cleanupDirs(run);
  }
});
