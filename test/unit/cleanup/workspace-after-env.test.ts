/**
 * 任务收尾时，工作区项等它所属工作区的容器项完成（cleanup.ts 的 assertEnvItemDone）。
 *
 * 容器还挂着工作区目录时目录删不掉：rmSync 报 ENOTEMPTY，有界等待等满也还是失败。2026-11-30
 * 的集成测试里，开发环境的销毁被注入失败，工作区项等满有界等待之后还是失败，原因是一条原始的
 * ENOTEMPTY。现在工作区项动手之前先看容器项的状态：
 * - 容器项是 done，或者这个工作区没有登记容器项：照常注销工作区、删除目录；
 * - 容器项不是 done：不注销、不删，直接记失败，写明在等哪一项，下次重试再往下做。
 *
 * 命令路线和 --agent 路线共用这一段。这里除了「容器项在上一轮完成」那一条走命令路线，其余都走
 * --agent 路线。
 */
import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { GovError } from '../../../src/domain/errors.ts';
import { applyTaskTransition } from '../../../src/state/task-machine.ts';
import { declareTask } from '../../../src/services/tasks.ts';
import { createClaimService } from '../../../src/services/claims.ts';
import {
  archiveTask,
  cleanupItemId,
  cleanupItems,
  CLEANUP_EVENT_TYPES,
  runCleanup,
  scheduleCleanup,
  type CleanupItemRow,
  type CleanupServiceDeps,
  type RunCleanupResult,
} from '../../../src/services/cleanup.ts';
import { READY_SCREEN, recordCalls, TerminalSettlementOrca } from '../command-launch/testing.ts';
import { createFakeHost, sampleSpec, type FakeHost } from '../claims/testing.ts';

const COMMAND = 'ckim --model k3.1-pro --effort high';

interface Harness {
  readonly host: FakeHost;
  readonly orca: TerminalSettlementOrca;
  /** 跨假端口的调用顺序，每行是「方法名:第一个参数」。 */
  readonly calls: string[];
  readonly cleanupDeps: CleanupServiceDeps;
}

function harness(): Harness {
  const host = createFakeHost({ stepTimeoutMs: 200 });
  const orca = new TerminalSettlementOrca();
  const calls: string[] = [];
  return {
    host,
    orca,
    calls,
    cleanupDeps: {
      db: host.db,
      config: host.config,
      jj: recordCalls(host.jj, ['workspaceForget'], calls),
      env: recordCalls(host.env, ['destroy'], calls),
      orca: recordCalls(orca, ['workerStop', 'workerRelease', 'terminalClose'], calls),
      stepTimeoutMs: 200,
    },
  };
}

/** 用给定的写法认领任务，派工是真实挂上去的；返回派工号。 */
async function claimWith(h: Harness, taskId: string, executor: unknown): Promise<string> {
  await declareTask(
    { db: h.host.db, config: h.host.config, orca: h.orca },
    { spec: { ...sampleSpec({ taskId }), agentPolicy: { executor, reviewer: 'claude' } }, session: 'cap-decl' },
  );
  h.orca.terminals.screens = [READY_SCREEN];
  const claim = await createClaimService({
    db: h.host.db,
    config: h.host.config,
    orca: h.orca,
    jj: h.host.jj,
    env: h.host.env,
    trustProvision: h.host.trust.provision,
    stepTimeoutMs: h.host.deps.stepTimeoutMs,
    commandReadyTimeoutMs: 200,
  }).claim('cap-coord', { taskId });
  return claim.dispatchId;
}

/** 取消任务，登记全量清理项，完成归档。 */
async function cancelAndSchedule(h: Harness, taskId: string): Promise<void> {
  applyTaskTransition(h.host.db, taskId, 'cancel', { actor: 'cap-op', payload: { reason: '测试：取消后收尾' } });
  scheduleCleanup(h.cleanupDeps, taskId, { kind: 'full' }, 'gov-op');
  await archiveTask(h.cleanupDeps, { taskId, actor: 'gov-op' });
}

/** 这个任务唯一的开发工作区：目录、jj 里的名字、工作区号。 */
function devWorkspace(h: Harness, taskId: string): { path: string; name: string; id: string } {
  const row = h.host.db
    .prepare('SELECT workspace_id, jj_workspace_name, host_path FROM workspaces WHERE workspace_id IN (SELECT workspace_id FROM claims WHERE task_id = ?)')
    .get(taskId);
  assert.ok(row !== undefined, '认领行上应有工作区');
  return { path: String(row.host_path), name: String(row.jj_workspace_name), id: String(row.workspace_id) };
}

function itemOf(receipt: RunCleanupResult, kind: CleanupItemRow['kind']): CleanupItemRow | undefined {
  return receipt.items.find((item) => item.kind === kind);
}

function events(db: DatabaseSync, taskId: string, type: string): Record<string, unknown>[] {
  return db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC')
    .all(taskId, type)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
}

/** 销毁容器和注销工作区这两类调用的先后。 */
function destroyAndForgetCalls(h: Harness): string[] {
  return h.calls.filter((entry) => entry.startsWith('destroy:') || entry.startsWith('workspaceForget:'));
}

test('容器项在这一轮销毁成功：工作区项随后注销工作区、删除目录', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-env-done';
  await claimWith(h, taskId, 'opencode');
  const ws = devWorkspace(h, taskId);
  await cancelAndSchedule(h, taskId);

  const receipt = await runCleanup(h.cleanupDeps, { taskId, actor: 'gov-op' });

  assert.equal(receipt.failed + receipt.pending, 0, JSON.stringify(receipt.items));
  assert.deepEqual(destroyAndForgetCalls(h), [`destroy:env-1`, `workspaceForget:${ws.name}`], '先销毁容器，再注销工作区');
  assert.equal(fs.existsSync(ws.path), false, '工作区目录已删除');
  assert.equal(String(h.host.db.prepare('SELECT cleanup_status FROM workspaces WHERE workspace_id = ?').get(ws.id)?.cleanup_status), 'released');
});

test('容器项在上一轮已经完成：这一轮只重试工作区项，不再销毁容器', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-env-done-earlier';
  await claimWith(h, taskId, { agent: 'claude', command: COMMAND });
  const ws = devWorkspace(h, taskId);
  await cancelAndSchedule(h, taskId);
  // 上一轮注销工作区失败：容器项完成，工作区项记失败。
  const originalForget = h.host.jj.workspaceForget.bind(h.host.jj);
  let failOnce = true;
  h.host.jj.workspaceForget = async (name: string) => {
    if (failOnce) {
      failOnce = false;
      throw new GovError('E_JJ_CALL_FAILED', '剧本注入的注销失败');
    }
    return originalForget(name);
  };

  const first = await runCleanup(h.cleanupDeps, { taskId, actor: 'gov-op' });

  assert.equal(first.failed, 1, JSON.stringify(first.items));
  assert.equal(itemOf(first, 'env')?.status, 'done', '容器项在上一轮完成');
  assert.equal(itemOf(first, 'workspace')?.status, 'failed', '工作区项在上一轮失败');
  assert.ok(fs.existsSync(ws.path), '上一轮没有删掉目录');

  h.calls.length = 0;
  const retry = await runCleanup(h.cleanupDeps, { taskId, actor: 'gov-op' });

  assert.equal(retry.failed + retry.pending, 0, JSON.stringify(retry.items));
  assert.deepEqual(destroyAndForgetCalls(h), [`workspaceForget:${ws.name}`], '这一轮只注销工作区，容器项已经完成，不再销毁');
  assert.equal(fs.existsSync(ws.path), false, '工作区目录已删除');
  assert.equal(String(h.host.db.prepare('SELECT cleanup_status FROM workspaces WHERE workspace_id = ?').get(ws.id)?.cleanup_status), 'released');
});

test('工作区没有登记容器项：工作区项照常注销工作区、删除目录', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-env-absent';
  await claimWith(h, taskId, 'opencode');
  const ws = devWorkspace(h, taskId);
  // 工作区行上没有容器号，登记清理项时就没有容器项。
  h.host.db.prepare('UPDATE workspaces SET env_instance_id = NULL WHERE workspace_id = ?').run(ws.id);
  await cancelAndSchedule(h, taskId);
  assert.deepEqual(
    cleanupItems(h.host.db, taskId).map((item) => item.kind),
    ['dispatch', 'terminal', 'workspace'],
    '没有登记容器项',
  );

  const receipt = await runCleanup(h.cleanupDeps, { taskId, actor: 'gov-op' });

  assert.equal(receipt.failed + receipt.pending, 0, JSON.stringify(receipt.items));
  assert.deepEqual(destroyAndForgetCalls(h), [`workspaceForget:${ws.name}`], '没有容器要销毁');
  assert.equal(fs.existsSync(ws.path), false, '工作区目录已删除');
  assert.equal(String(h.host.db.prepare('SELECT cleanup_status FROM workspaces WHERE workspace_id = ?').get(ws.id)?.cleanup_status), 'released');
});

test('工作区行上有容器号、台账里却没有容器项：工作区项照常注销工作区、删除目录', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-env-unregistered';
  await claimWith(h, taskId, 'opencode');
  const ws = devWorkspace(h, taskId);
  await cancelAndSchedule(h, taskId);
  // 现在的登记路径里，有容器号就一定登记容器项，造不出这种状态。登记之后把容器项那一行删掉。
  const envId = String(h.host.db.prepare('SELECT env_instance_id FROM workspaces WHERE workspace_id = ?').get(ws.id)?.env_instance_id);
  const deleted = h.host.db.prepare('DELETE FROM cleanup_items WHERE id = ?').run(cleanupItemId(taskId, 'env', envId));
  assert.equal(Number(deleted.changes), 1, '用例的前提：台账里原来登记着这个容器项');

  const receipt = await runCleanup(h.cleanupDeps, { taskId, actor: 'gov-op' });

  assert.equal(receipt.failed + receipt.pending, 0, JSON.stringify(receipt.items));
  assert.deepEqual(receipt.items.map((item) => item.kind), ['dispatch', 'terminal', 'workspace'], '台账里没有容器项');
  assert.deepEqual(destroyAndForgetCalls(h), [`workspaceForget:${ws.name}`], '没有容器项，不销毁容器');
  assert.equal(fs.existsSync(ws.path), false, '工作区目录已删除');
  assert.equal(String(h.host.db.prepare('SELECT cleanup_status FROM workspaces WHERE workspace_id = ?').get(ws.id)?.cleanup_status), 'released');
});

test('容器销毁失败：工作区项不注销、不删目录，记失败并写明在等哪一项；重试时补上', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-env-failed';
  const dispatchId = await claimWith(h, taskId, 'opencode');
  const ws = devWorkspace(h, taskId);
  await cancelAndSchedule(h, taskId);
  const env = h.host.env;
  const originalDestroy = env.destroy.bind(env);
  let failDestroy = true;
  env.destroy = async (envId: string) => {
    if (failDestroy) {
      throw new GovError('E_ENV_LIFECYCLE_FAILED', `剧本注入的销毁失败: ${envId}`);
    }
    return originalDestroy(envId);
  };

  const first = await runCleanup(h.cleanupDeps, { taskId, actor: 'gov-op' });

  // 容器项和工作区项失败。派工项和终端项和容器没有关系，照常完成。
  assert.deepEqual(
    first.items.filter((item) => item.status === 'failed').map((item) => [item.kind, item.refId]),
    [
      ['env', 'env-1'],
      ['workspace', ws.id],
    ],
    JSON.stringify(first.items),
  );
  assert.ok(h.calls.includes(`workerRelease:${dispatchId}`), '派工项照常释放');
  const envItemId = cleanupItemId(taskId, 'env', 'env-1');
  assert.equal(itemOf(first, 'env')?.id, envItemId, '用例的前提：容器项的编号');
  assert.match(String(itemOf(first, 'env')?.lastError), /剧本注入的销毁失败/);
  const message = String(itemOf(first, 'workspace')?.lastError);
  assert.ok(message.includes('这个工作区的容器项还没有完成，工作区先不注销、目录也不删，等容器那一项完成后再试'), message);
  assert.ok(message.includes(`容器 env-1 的清理项 ${envItemId} 是 failed`), message);
  assert.deepEqual(h.host.jj.workspaceForgetCalls, [], '工作区没有注销');
  assert.equal(fs.existsSync(ws.path), true, '目录没有删除');
  assert.equal(h.host.db.prepare('SELECT cleanup_status FROM workspaces WHERE workspace_id = ?').get(ws.id)?.cleanup_status, null, '没有记成已回收');
  assert.equal(h.host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason, 'cleanup_pending');
  const failed = events(h.host.db, taskId, CLEANUP_EVENT_TYPES.itemFailed);
  assert.deepEqual(
    failed.map((event) => [event['kind'], event['id']]),
    [
      ['env', envItemId],
      ['workspace', itemOf(first, 'workspace')?.id],
    ],
    JSON.stringify(failed),
  );
  assert.ok(String(failed[1]?.['message']).includes('等容器那一项完成后再试'), String(failed[1]?.['message']));

  // 容器能销毁了之后重试：先销毁容器，再注销工作区、删除目录。
  failDestroy = false;
  h.calls.length = 0;
  const retry = await runCleanup(h.cleanupDeps, { taskId, actor: 'gov-op' });

  assert.equal(retry.failed + retry.pending, 0, JSON.stringify(retry.items));
  assert.deepEqual(destroyAndForgetCalls(h), ['destroy:env-1', `workspaceForget:${ws.name}`]);
  assert.equal(fs.existsSync(ws.path), false, '工作区目录已删除');
  assert.equal(String(h.host.db.prepare('SELECT cleanup_status FROM workspaces WHERE workspace_id = ?').get(ws.id)?.cleanup_status), 'released');
  assert.equal(h.host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason, null);
});
