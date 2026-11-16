/**
 * P1.1 runRoot/artifactRoot 清理台账边界单测：
 * - 认领链登记的 run-root(destroy)/artifact-root(retain) 项进入 runCleanup 时，
 *   执行语义在 P1.2 接入前显式拒绝（E_CLEANUP_FAILED 转人工），不落入 workspace
 *   分支被误报，也不删除任何目录（artifactRoot 的「不得被普通清理删除」）；
 * - 登记幂等（同 taskId/kind/refId 重复登记不新增行）。
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { createFakeHost } from '../claims/testing.ts';
import { cleanupItems, registerCleanupItems, runCleanup } from '../../../src/services/cleanup.ts';
import type { WorkerSettleReceipt, WorkerShowReceipt } from '../../../src/adapters/orca.ts';
import type { OrcaSettlementPort } from '../../../src/services/ports.ts';

/** 任何方法被调用即失败：run-root/artifact-root 项必须在端口调用前被显式拒绝。 */
class UncalledSettlementOrca implements OrcaSettlementPort {
  private forbid(name: string): never {
    throw new Error(`清理边界测试不应调用 orca.${name}（run-root/artifact-root 应在端口调用前被拒）`);
  }
  taskCreate(): never {
    return this.forbid('taskCreate');
  }
  workerStart(): never {
    return this.forbid('workerStart');
  }
  workerStop(): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    return this.forbid('workerStop');
  }
  workerShow(): Promise<{ ok: true; raw: WorkerShowReceipt }> {
    return this.forbid('workerShow');
  }
  workerAbandon(): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    return this.forbid('workerAbandon');
  }
  workerRelease(): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    return this.forbid('workerRelease');
  }
  sendToDispatch(): Promise<{ ok: true; raw: unknown }> {
    return this.forbid('sendToDispatch');
  }
}

function seedTask(db: DatabaseSync, taskId: string): void {
  db.prepare(
    "INSERT INTO tasks (task_id, spec_hash, status, target_json, declared_session, created_at, updated_at) VALUES (?, 'h', 'FAILED', ?, 'test', ?, ?)",
  ).run(taskId, JSON.stringify({ kind: 'worktype', workType: 'research' }), new Date().toISOString(), new Date().toISOString());
}

test('run-root/artifact-root 项：P1.2 前执行被显式拒绝，目录不被删除，任务置 cleanup_pending', async () => {
  const h = createFakeHost();
  const runRoot = join(tmpdir(), 'gov-cleanup-boundary-run');
  const artifactRoot = join(homedir(), '.gov-cleanup-boundary-artifact');
  fs.mkdirSync(runRoot, { recursive: true });
  fs.mkdirSync(artifactRoot, { recursive: true });
  try {
    const taskId = 'gt-cleanup-boundary';
    seedTask(h.db, taskId);
    registerCleanupItems(
      h.db,
      taskId,
      [
        { kind: 'run-root', refId: runRoot },
        { kind: 'artifact-root', refId: artifactRoot },
      ],
      'test-actor',
    );
    // 重复登记幂等（主键确定性派生去重）。
    registerCleanupItems(h.db, taskId, [{ kind: 'run-root', refId: runRoot }], 'test-actor');
    assert.equal(cleanupItems(h.db, taskId).length, 2);

    const result = await runCleanup(
      { db: h.db, config: h.config, jj: h.jj, env: h.env, orca: new UncalledSettlementOrca() },
      { taskId, actor: 'test-actor' },
    );
    assert.equal(result.failed, 2, '两类目录项均应 failed（执行语义 P1.2 接入）');
    assert.ok(result.items.every((item) => item.status === 'failed'));
    assert.ok(result.items.every((item) => (item.lastError ?? '').includes('P1.2')));
    assert.equal(fs.existsSync(runRoot), true, 'runRoot 不得在本阶段被删除');
    assert.equal(fs.existsSync(artifactRoot), true, 'artifactRoot 不得被普通清理删除');
    assert.equal(
      String(h.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason),
      'cleanup_pending',
    );
  } finally {
    h.dispose();
    fs.rmSync(runRoot, { recursive: true, force: true });
    fs.rmSync(artifactRoot, { recursive: true, force: true });
  }
});
