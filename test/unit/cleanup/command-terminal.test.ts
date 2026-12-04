/**
 * 收尾时处理命令路线的派工和终端（cleanup.ts）。
 *
 * 派工挂在 gov 开的终端上时，Orca 停不掉它，关掉终端它才结束（2026-11-29 实测）。所以收尾
 * 的顺序是：派工项先关终端，再停派工，再释放派工。gov 开的终端另登记成一项 terminal（ref_id
 * 是终端句柄，期望终态 closed；原有的 terminal 项 ref_id 是派工号、期望终态 settled，做的还是
 * 停派工），执行时读到终端已经退出就按完成处理。执行者还可能在终端里跑着的时候，容器项和
 * 工作区项不动，等终端那一项完成。
 *
 * 假端口里派工和终端的关系照实测：挂在 gov 开的终端上的派工，终端还开着时 worker-stop 以错误
 * 返回；关掉终端之后停派工回 alreadySettled，释放回 retained、external_terminal。
 *
 * 用例：
 * - 执行者还在终端里运行时取消任务：派工项关终端、停、释放，容器和工作区随后回收，工作区
 *   目录删除；再跑一遍不重复；
 * - 执行者正常做完之后关终端，派工不会被记成失败；
 * - 释放失败、终端关不掉、端口没有关终端的方法：相应的项记失败，重试时补上；
 * - 释放回执不是预期的几种时派工项记失败；
 * - 认领没有派工号时终端项照样登记、照样关；评审者走命令路线时评审侧也是这个顺序；
 * - 回执事件里每一项带 expected_state；评审的认领行不在了，评审侧的项照样登记；
 * - 执行者走 --agent 路线：不登记这一项，不调 terminal close，也不记这条事件。
 */
import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { WorkerSettleReceipt, WorkerShowReceipt, WorkerStartReceipt } from '../../../src/adapters/orca.ts';
import { applyTaskTransition } from '../../../src/state/task-machine.ts';
import { declareTask } from '../../../src/services/tasks.ts';
import { createClaimService } from '../../../src/services/claims.ts';
import { createReviewService } from '../../../src/services/reviews.ts';
import {
  archiveTask,
  cleanupItems,
  CLEANUP_EVENT_TYPES,
  GOV_TERMINAL_EXPECTED_STATE,
  runCleanup,
  scheduleCleanup,
  type CleanupServiceDeps,
} from '../../../src/services/cleanup.ts';
import type { OrcaPort, OrcaSettlementPort, OrcaTerminalPort } from '../../../src/services/ports.ts';
import {
  commandNotExecutedScreen,
  ExternalDispatchSettlement,
  FakeTerminals,
  orcaCallFailed,
  READY_SCREEN,
  recordCalls,
  TerminalSettlementOrca,
} from '../command-launch/testing.ts';
import { createFakeHost, sampleSpec, type FakeHost } from '../claims/testing.ts';
import { createReviewHost, FakeReviewOrca, sampleReviewSpec, setupActiveTask, submitForReview, type ReviewHost } from '../reviews/testing.ts';

const COMMAND = 'ckim --model k3.1-pro --effort high';

interface Harness {
  readonly host: FakeHost;
  readonly orca: TerminalSettlementOrca;
  /** 跨假端口的调用顺序，每行是「方法名:第一个参数」。 */
  readonly calls: string[];
  readonly cleanupDeps: (orca?: CleanupServiceDeps['orca']) => CleanupServiceDeps;
}

function harness(): Harness {
  const host = createFakeHost({ stepTimeoutMs: 200 });
  const orca = new TerminalSettlementOrca();
  const calls: string[] = [];
  const tracedOrca = recordCalls(orca, ['workerStop', 'workerRelease', 'terminalClose'], calls);
  const env = recordCalls(host.env, ['destroy'], calls);
  const jj = recordCalls(host.jj, ['workspaceForget'], calls);
  return {
    host,
    orca,
    calls,
    cleanupDeps: (orcaPort = tracedOrca) => ({ db: host.db, config: host.config, jj, env, orca: orcaPort, stepTimeoutMs: 200 }),
  };
}

function claimsFor(h: Harness) {
  return createClaimService({
    db: h.host.db,
    config: h.host.config,
    orca: h.orca,
    jj: h.host.jj,
    env: h.host.env,
    trustProvision: h.host.trust.provision,
    stepTimeoutMs: h.host.deps.stepTimeoutMs,
    commandReadyTimeoutMs: 200,
  });
}

/**
 * 铺到「任务已取消、全量清理项已登记、归档已完成」，执行者用给定的写法认领过，派工是真实挂上去的。
 */
async function toCancelled(h: Harness, taskId: string, executor: unknown): Promise<{ claimId: string; dispatchId: string }> {
  await declareTask(
    { db: h.host.db, config: h.host.config, orca: h.orca },
    { spec: { ...sampleSpec({ taskId }), agentPolicy: { executor, reviewer: 'claude' } }, session: 'cap-decl' },
  );
  h.orca.terminals.screens = [READY_SCREEN];
  const claim = await claimsFor(h).claim('cap-coord', { taskId });
  return finishCancelled(h, taskId, claim.claimId, claim.dispatchId);
}

async function finishCancelled(h: Harness, taskId: string, claimId: string, dispatchId: string): Promise<{ claimId: string; dispatchId: string }> {
  applyTaskTransition(h.host.db, taskId, 'cancel', { actor: 'cap-op', payload: { reason: '测试：取消后收尾' } });
  const cleanupDeps = h.cleanupDeps();
  scheduleCleanup(cleanupDeps, taskId, { kind: 'full' }, 'gov-op');
  await archiveTask(cleanupDeps, { taskId, actor: 'gov-op' });
  return { claimId, dispatchId };
}

function events(db: DatabaseSync, taskId: string, type: string): Record<string, unknown>[] {
  return db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC')
    .all(taskId, type)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
}

/** 清理台账里登记的各项：[kind, refId, 期望终态]，按登记的先后。 */
function registeredItems(db: DatabaseSync, taskId: string): string[][] {
  return db
    .prepare('SELECT kind, ref_id, expected_state, created_at, rowid FROM cleanup_items WHERE task_id = ? ORDER BY rowid ASC')
    .all(taskId)
    .map((row) => [String(row.kind), String(row.ref_id), String(row.expected_state)]);
}

/** 一次收尾里外部调用的先后是不是按给出的顺序。 */
function assertCallOrder(h: Harness, expected: readonly string[]): void {
  const actual = h.calls.filter((entry) => expected.includes(entry));
  assert.deepEqual(actual, expected, `调用顺序: ${h.calls.join(' → ')}`);
}

/** 命令路线的认领登记的五项：派工、原有的终端项、gov 开的终端项、容器、工作区。 */
const COMMAND_ROUTE_KINDS = ['dispatch', 'terminal', 'terminal', 'env', 'workspace'];

test('收尾：执行者还在 gov 开的终端里运行时取消任务，派工项先关终端，再停、再释放，之后才回收容器和工作区', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-cmd-ok';
  const { dispatchId } = await toCancelled(h, taskId, { agent: 'claude', command: COMMAND });
  assert.equal(h.orca.workerStates.get(dispatchId), 'ready', '执行者还在运行');
  // 登记顺序：派工、原有的终端项（派工号，settled）、命令路线的终端项（句柄，closed）、容器、工作区。
  const registered = registeredItems(h.host.db, taskId);
  assert.deepEqual(registered.slice(0, 3), [
    ['dispatch', dispatchId, 'released'],
    ['terminal', dispatchId, 'settled'],
    ['terminal', 'term-1', GOV_TERMINAL_EXPECTED_STATE],
  ]);
  assert.deepEqual(registered.slice(3).map((item) => [item[0], item[2]]), [
    ['env', 'destroyed'],
    ['workspace', 'forgotten'],
  ]);
  const wsName = String(h.host.db.prepare('SELECT jj_workspace_name FROM workspaces').get()?.jj_workspace_name);
  const wsPath = h.host.jj.createdDirs[0] ?? '';

  const receipt = await runCleanup(h.cleanupDeps(), { taskId, actor: 'gov-op' });

  assert.equal(receipt.total, 5);
  assert.equal(receipt.failed + receipt.pending, 0, `清理项应全部 done: ${JSON.stringify(receipt.items)}`);
  // Orca 停不掉这种派工，所以先关终端。之后停派工、释放派工；原有的终端项再停一次（已经结算）；
  // 终端项读到已经退出，不再关；最后销毁容器、注销工作区。
  assertCallOrder(h, [
    'terminalClose:term-1',
    `workerStop:${dispatchId}`,
    `workerRelease:${dispatchId}`,
    `workerStop:${dispatchId}`,
    'destroy:env-1',
    `workspaceForget:${wsName}`,
  ]);
  assert.equal(h.orca.workerStates.get(dispatchId), 'failed');
  assert.deepEqual(h.orca.workerReleaseCalls, [dispatchId], '释放一次');
  assert.equal(cleanupItems(h.host.db, taskId).find((item) => item.refId === 'term-1')?.expectedState, GOV_TERMINAL_EXPECTED_STATE);
  assert.deepEqual(events(h.host.db, taskId, CLEANUP_EVENT_TYPES.commandTerminalClosed), [{ terminal: 'term-1', dispatchId, closedBy: 'dispatch' }]);
  assert.equal(fs.existsSync(wsPath), false, '工作区目录已删除');
  assert.equal(String(h.host.db.prepare('SELECT cleanup_status FROM workspaces').get()?.cleanup_status), 'released');
  assert.equal(h.orca.agentCatalog.calls, 0);
  assert.equal(h.host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason, null);
  // 回执事件里每一项带着期望终态，两种 terminal 项靠它分辨。
  const receiptEvent = events(h.host.db, taskId, CLEANUP_EVENT_TYPES.receipt).at(-1);
  assert.deepEqual(
    receiptEvent?.['items'],
    registered.map(([kind, refId, expectedState]) => ({ kind, refId, expectedState, status: 'done' })),
  );

  // 再跑一遍：各项已 done，直接跳过，不会再去关一次终端。
  const callsBefore = h.calls.length;
  const again = await runCleanup(h.cleanupDeps(), { taskId, actor: 'gov-op' });
  assert.equal(again.failed + again.pending, 0);
  assert.equal(h.calls.length, callsBefore, '没有新的外部调用');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
});

test('收尾：执行者正常做完之后关终端，派工不会被记成失败；释放回 retained 也算完成', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-cmd-succeeded';
  const { dispatchId } = await toCancelled(h, taskId, { agent: 'claude', command: COMMAND });
  // 执行者做完回报了，终端还开着。
  h.orca.workerStates.set(dispatchId, 'succeeded');

  const receipt = await runCleanup(h.cleanupDeps(), { taskId, actor: 'gov-op' });

  assert.equal(receipt.failed + receipt.pending, 0, JSON.stringify(receipt.items));
  assert.equal(h.orca.workerStates.get(dispatchId), 'succeeded', '关终端不改变已经结算的派工');
  assertCallOrder(h, ['terminalClose:term-1', `workerStop:${dispatchId}`, `workerRelease:${dispatchId}`, `workerStop:${dispatchId}`]);
});

test('收尾：释放派工失败时这一项记失败；终端已经关掉，其余各项照常完成；重试时补上释放', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-cmd-release-failed';
  const { dispatchId } = await toCancelled(h, taskId, { agent: 'claude', command: COMMAND });
  h.orca.failNextRelease = orcaCallFailed('worker-release', 'Orca 报错 (worker-release): runtime_down');

  const first = await runCleanup(h.cleanupDeps(), { taskId, actor: 'gov-op' });

  // 只有派工项失败。执行者已经随终端结束，所以原有的终端项、终端项、容器、工作区都完成。
  assert.equal(first.failed, 1, JSON.stringify(first.items));
  assert.equal(first.items.find((item) => item.status === 'failed')?.refId, dispatchId);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1'], '终端在释放之前已经关掉');
  assert.equal(String(h.host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason), 'cleanup_pending');
  const failed = events(h.host.db, taskId, CLEANUP_EVENT_TYPES.itemFailed);
  assert.deepEqual(failed.map((event) => [event['kind'], event['refId']]), [['dispatch', dispatchId]]);
  assert.ok(String(failed[0]?.['message']).includes('runtime_down'), String(failed[0]?.['message']));

  const retry = await runCleanup(h.cleanupDeps(), { taskId, actor: 'gov-op' });

  assert.equal(retry.failed + retry.pending, 0, JSON.stringify(retry.items));
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1'], '重试时不重复关终端');
  // 重试时派工项又跑了一遍：读到终端已经退出，不再关，事件里照实记 alreadyExited。
  assert.deepEqual(events(h.host.db, taskId, CLEANUP_EVENT_TYPES.commandTerminalClosed), [
    { terminal: 'term-1', dispatchId, closedBy: 'dispatch' },
    { terminal: 'term-1', dispatchId, alreadyExited: true },
  ]);
});

test('收尾：终端关不掉时派工项记失败，不去停一个停不掉的派工；容器和工作区也等着；重试时补上', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-cmd-close-failed';
  const { dispatchId } = await toCancelled(h, taskId, { agent: 'claude', command: COMMAND });
  const wsPath = h.host.jj.createdDirs[0] ?? '';
  const workspaceId = registeredItems(h.host.db, taskId).find((item) => item[0] === 'workspace')?.[1] ?? '';
  h.orca.terminals.closeError = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');

  const first = await runCleanup(h.cleanupDeps(), { taskId, actor: 'gov-op' });

  // 五项都失败：派工项关不掉终端；原有的终端项停不掉这个派工；终端项关不掉；容器和工作区要等
  // 终端那一项完成。
  assert.equal(first.failed, 5, JSON.stringify(first.items));
  assert.deepEqual(first.items.map((item) => item.kind), COMMAND_ROUTE_KINDS);
  // 派工项先去关终端，关不掉就没有往下停、释放。原有终端项那一次停派工排在它之后，也失败。
  assert.equal(h.calls[0], 'terminalClose:term-1', h.calls.join(' → '));
  assert.deepEqual(h.orca.workerStopCalls, [dispatchId], '只有原有终端项试过去停');
  assert.deepEqual(h.orca.workerReleaseCalls, [], '没有释放');
  assert.deepEqual(h.host.env.destroyCalls, [], '容器不销毁');
  assert.ok(fs.existsSync(wsPath), '工作区目录不删');
  const failed = events(h.host.db, taskId, CLEANUP_EVENT_TYPES.itemFailed);
  const messageOf = (kind: string, refId: string): string =>
    String(failed.find((event) => event['kind'] === kind && event['refId'] === refId)?.['message']);
  assert.ok(messageOf('dispatch', dispatchId).includes(`终端 term-1 没有关掉`), messageOf('dispatch', dispatchId));
  assert.ok(messageOf('terminal', 'term-1').includes('终端 term-1 没有关掉'), messageOf('terminal', 'term-1'));
  assert.ok(messageOf('env', 'env-1').includes('终端的清理项是 failed，这时不销毁容器'), messageOf('env', 'env-1'));
  assert.ok(messageOf('workspace', workspaceId).includes('这时不删除工作区目录'), messageOf('workspace', workspaceId));

  // Orca 恢复之后重试：关终端、停、释放，然后其余各项。
  h.orca.terminals.closeError = null;
  h.calls.length = 0;
  const retry = await runCleanup(h.cleanupDeps(), { taskId, actor: 'gov-op' });

  assert.equal(retry.failed + retry.pending, 0, JSON.stringify(retry.items));
  assertCallOrder(h, [
    'terminalClose:term-1',
    `workerStop:${dispatchId}`,
    `workerRelease:${dispatchId}`,
    `workerStop:${dispatchId}`,
    'destroy:env-1',
  ]);
  assert.equal(fs.existsSync(wsPath), false, '工作区目录已删除');
});

test('收尾：清理端口的 Orca 适配器没有关终端的方法，五项都记失败，原因里写着终端没有关', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-cmd-no-terminal-port';
  const { dispatchId } = await toCancelled(h, taskId, { agent: 'claude', command: COMMAND });
  const plain = new Proxy(h.orca, {
    get(target, property, receiver) {
      return property === 'terminalCreate' || property === 'terminalRead' || property === 'terminalClose'
        ? undefined
        : (Reflect.get(target, property, receiver) as unknown);
    },
  });

  const receipt = await runCleanup(h.cleanupDeps(plain), { taskId, actor: 'gov-op' });

  assert.equal(receipt.failed, 5, JSON.stringify(receipt.items));
  const failed = events(h.host.db, taskId, CLEANUP_EVENT_TYPES.itemFailed);
  const withoutMethod = failed.filter((event) => String(event['message']).includes('没有关终端的方法'));
  assert.deepEqual(
    withoutMethod.map((event) => [event['kind'], event['refId']]).sort(),
    [
      ['dispatch', dispatchId],
      ['terminal', 'term-1'],
    ],
    JSON.stringify(failed),
  );
  assert.ok(String(withoutMethod[0]?.['message']).includes('term-1'), '写明哪个终端没有关');
  assert.deepEqual(h.orca.terminals.closeCalls, []);
  assert.equal(String(h.host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason), 'cleanup_pending');
});

test('收尾：释放回执不是预期的几种时，派工项记失败并写明回执', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-cmd-release-unexpected';
  const { dispatchId } = await toCancelled(h, taskId, { agent: 'claude', command: COMMAND });
  const originalRelease = h.orca.workerRelease.bind(h.orca);
  let oddOnce = true;
  h.orca.workerRelease = async (dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> => {
    if (oddOnce) {
      oddOnce = false;
      h.orca.workerReleaseCalls.push(dispatch);
      return { ok: true, raw: { dispatchId: dispatch, state: 'retained', processAction: 'none' } };
    }
    return originalRelease(dispatch);
  };

  const first = await runCleanup(h.cleanupDeps(), { taskId, actor: 'gov-op' });

  assert.equal(first.failed, 1, JSON.stringify(first.items));
  const message = String(events(h.host.db, taskId, CLEANUP_EVENT_TYPES.itemFailed)[0]?.['message']);
  assert.ok(message.includes(`派工 ${dispatchId} 没有释放完成`), message);
  assert.ok(message.includes('释放回执是 retained，不是'), message);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1'], '终端已经关掉');

  const retry = await runCleanup(h.cleanupDeps(), { taskId, actor: 'gov-op' });
  assert.equal(retry.failed + retry.pending, 0, JSON.stringify(retry.items));
});

test('收尾：认领没有派工号时（挂派工那一步结果不确定），终端项照样登记、照样关', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-cmd-no-dispatch';
  await declareTask(
    { db: h.host.db, config: h.host.config, orca: h.orca },
    { spec: { ...sampleSpec({ taskId }), agentPolicy: { executor: { agent: 'claude', command: COMMAND }, reviewer: 'claude' } }, session: 'cap-decl' },
  );
  h.orca.terminals.screens = [READY_SCREEN];
  h.orca.script.push({ kind: 'exec-timeout' });
  await assert.rejects(claimsFor(h).claim('cap-coord', { taskId }), (err: unknown) => {
    return (err as { code?: string }).code === 'E_CLAIM_UNCERTAIN';
  });
  const claimId = String(h.host.db.prepare('SELECT claim_id FROM claims WHERE task_id = ?').get(taskId)?.claim_id);
  assert.equal(h.host.db.prepare('SELECT dispatch_id FROM claims WHERE claim_id = ?').get(claimId)?.dispatch_id ?? null, null, '认领没有派工号');
  await finishCancelled(h, taskId, claimId, '');

  // 没到 DISPATCHED 的认领，认领行上没有工作区号，原有的推导登记不出它的容器和工作区（改动前
  // 就是这样，这种认领的容器和工作区要等恢复面标记失败时回收）。终端靠步骤账本找得到。
  assert.deepEqual(registeredItems(h.host.db, taskId), [['terminal', 'term-1', GOV_TERMINAL_EXPECTED_STATE]], '只有命令路线的终端项');

  const receipt = await runCleanup(h.cleanupDeps(), { taskId, actor: 'gov-op' });

  assert.equal(receipt.failed + receipt.pending, 0, JSON.stringify(receipt.items));
  assert.deepEqual(h.calls, ['terminalClose:term-1'], '没有派工号要结束，直接关');
  assert.deepEqual(events(h.host.db, taskId, CLEANUP_EVENT_TYPES.commandTerminalClosed), [{ terminal: 'term-1', closedBy: 'terminal' }]);
});

test('收尾：终端已经退出（执行者做完之后有人关了它）：不再关，事件里记 alreadyExited', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-cmd-already-exited';
  const { dispatchId } = await toCancelled(h, taskId, { agent: 'claude', command: COMMAND });
  h.orca.workerStates.set(dispatchId, 'succeeded');
  h.orca.terminals.markExited('term-1');

  const receipt = await runCleanup(h.cleanupDeps(), { taskId, actor: 'gov-op' });

  assert.equal(receipt.failed + receipt.pending, 0, JSON.stringify(receipt.items));
  assert.deepEqual(h.orca.terminals.closeCalls, [], '已经退出的终端不再关');
  assert.deepEqual(events(h.host.db, taskId, CLEANUP_EVENT_TYPES.commandTerminalClosed), [{ terminal: 'term-1', dispatchId, alreadyExited: true }]);
});

test('收尾：执行者走 --agent 路线时不登记这一项，也不关终端', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-cmd-agent-route';
  const { dispatchId } = await toCancelled(h, taskId, 'opencode');

  assert.deepEqual(registeredItems(h.host.db, taskId).map((item) => [item[0], item[2]]), [
    ['dispatch', 'released'],
    ['terminal', 'settled'],
    ['env', 'destroyed'],
    ['workspace', 'forgotten'],
  ]);
  const receipt = await runCleanup(h.cleanupDeps(), { taskId, actor: 'gov-op' });

  assert.equal(receipt.total, 4, '清理项和改动前一样是四项');
  assert.equal(receipt.failed + receipt.pending, 0, JSON.stringify(receipt.items));
  assertCallOrder(h, [`workerStop:${dispatchId}`, `workerRelease:${dispatchId}`, `workerStop:${dispatchId}`]);
  assert.deepEqual(h.orca.terminals.closeCalls, []);
  assert.equal(h.orca.terminals.readCalls.length, 0, '也不读终端');
  assert.deepEqual(events(h.host.db, taskId, CLEANUP_EVENT_TYPES.commandTerminalClosed), []);
});

test('收尾：终端启动后 gov 没能确认就绪、终端也关不掉的认领，转人工后任务取消，终端在收尾时关掉', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-clean-cmd-close-failed-at-launch';
  await declareTask(
    { db: h.host.db, config: h.host.config, orca: h.orca },
    { spec: { ...sampleSpec({ taskId }), agentPolicy: { executor: { agent: 'claude', command: COMMAND }, reviewer: 'claude' } }, session: 'cap-decl' },
  );
  h.orca.terminals.screens = [commandNotExecutedScreen(COMMAND)];
  h.orca.terminals.closeError = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');
  await assert.rejects(claimsFor(h).claim('cap-coord', { taskId }), (err: unknown) => (err as { code?: string }).code === 'E_CLAIM_UNCERTAIN');
  const claimId = String(h.host.db.prepare('SELECT claim_id FROM claims WHERE task_id = ?').get(taskId)?.claim_id);
  assert.equal(String(h.host.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claimId)?.status), 'UNCERTAIN');
  await finishCancelled(h, taskId, claimId, '');

  // 启动时那次没关掉的单是结果不确定，不算关掉，所以这一项照常登记。没到 DISPATCHED 的认领，
  // 认领行上没有工作区号，原有的推导登记不出它的容器和工作区（改动前就是这样）；终端靠步骤
  // 账本找得到，所以登记得上。
  assert.deepEqual(registeredItems(h.host.db, taskId), [['terminal', 'term-1', GOV_TERMINAL_EXPECTED_STATE]]);
  // Orca 恢复之后收尾能关掉它。
  h.orca.terminals.closeError = null;
  const receipt = await runCleanup(h.cleanupDeps(), { taskId, actor: 'gov-op' });

  assert.equal(receipt.failed + receipt.pending, 0, JSON.stringify(receipt.items));
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1', 'term-1'], '启动时没关掉的那一次，加收尾这一次');
  assert.deepEqual(events(h.host.db, taskId, CLEANUP_EVENT_TYPES.commandTerminalClosed), [{ terminal: 'term-1', closedBy: 'terminal' }]);
});

// ---------------------------------------------------------------------------
// 评审侧
// ---------------------------------------------------------------------------

/** 评审工作区那一行的容器号。 */
function reviewEnvId(host: ReviewHost, workspaceId: string): string {
  const row = host.db.prepare('SELECT env_instance_id FROM workspaces WHERE workspace_id = ?').get(workspaceId);
  assert.ok(row !== undefined && row.env_instance_id !== null, `评审工作区行应有容器号: ${workspaceId}`);
  return String(row.env_instance_id);
}

/** 评审假件上加终端方法和结算动词，派工挂在 gov 开的终端上时的停和释放照实测表现。 */
class ReviewSettlementOrca extends FakeReviewOrca implements OrcaSettlementPort, OrcaTerminalPort {
  readonly terminals = new FakeTerminals();
  private readonly settlement = new ExternalDispatchSettlement(this.terminals);

  get workerReleaseCalls(): string[] {
    return this.settlement.releaseCalls;
  }

  terminalCreate(input: { readonly worktree: string; readonly title: string; readonly command: string }) {
    return this.terminals.terminalCreate(input);
  }

  terminalRead(input: { readonly terminal: string; readonly limit?: number | undefined }) {
    return this.terminals.terminalRead(input);
  }

  async terminalClose(terminal: string) {
    const closed = await this.terminals.terminalClose(terminal);
    this.settlement.settledByClose(terminal);
    return closed;
  }

  override async workerStart(
    input: Parameters<OrcaPort['workerStart']>[0],
  ): Promise<{ ok: true; raw: WorkerStartReceipt & { sessionId?: string } }> {
    const started = await super.workerStart({
      task: input.task,
      worktree: input.worktree,
      ...(input.agent !== undefined ? { agent: input.agent } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.terminal !== undefined ? { terminal: input.terminal } : {}),
      ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
      ...(input.repo !== undefined ? { repo: input.repo } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
    });
    if (input.terminal !== undefined && started.raw.state === 'ready') {
      this.settlement.attach(started.raw.dispatchId, input.terminal);
    }
    return input.terminal === undefined ? started : { ok: true, raw: { ...started.raw, terminal: input.terminal, terminalHandle: input.terminal } };
  }

  override async workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.workerStopCalls.push(dispatch);
    return this.settlement.workerStop(dispatch);
  }

  async workerShow(dispatch: string): Promise<{ ok: true; raw: WorkerShowReceipt }> {
    return { ok: true, raw: { dispatch: { id: dispatch, taskId: '', status: 'stopped' }, worker: { dispatchId: dispatch, state: this.settlement.showState(dispatch) } } };
  }

  async workerAbandon(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    return { ok: true, raw: { dispatchId: dispatch, state: 'abandoned', alreadySettled: true, processAction: 'none' } };
  }

  workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    return this.settlement.workerRelease(dispatch);
  }
}

/** 铺一个评审者走命令路线的评审会话，返回收尾要用的东西。 */
async function toReviewSession(taskId: string): Promise<{
  host: ReviewHost;
  orca: ReviewSettlementOrca;
  calls: string[];
  deps: CleanupServiceDeps;
  session: Awaited<ReturnType<ReturnType<typeof createReviewService>['onMergeReady']>>;
}> {
  const host = createReviewHost();
  const spec = {
    ...sampleReviewSpec({ taskId }),
    agentPolicy: { executor: 'opencode', reviewer: { agent: 'claude', command: COMMAND } },
  };
  const task = await setupActiveTask(host, spec);
  await submitForReview(host, task);
  const orca = new ReviewSettlementOrca();
  const calls: string[] = [];
  const traced = recordCalls(orca, ['workerStop', 'workerRelease', 'terminalClose'], calls);
  const env = recordCalls(host.env, ['destroy'], calls);
  const jj = recordCalls(host.jj, ['workspaceForget'], calls);
  orca.terminals.screens = [READY_SCREEN];
  const session = await createReviewService({
    db: host.db,
    config: host.config,
    orca: traced,
    jj: host.jj,
    env: host.env,
    stepTimeoutMs: 200,
    trustProvision: host.trust.provision,
    commandReadyTimeoutMs: 200,
  }).onMergeReady({ taskId, session: 'gov-poll' });
  assert.equal(orca.terminals.closeCalls.length, 0, '评审建成，终端留着给评审者用');
  return { host, orca, calls, deps: { db: host.db, config: host.config, jj, env, orca: traced, stepTimeoutMs: 200 }, session };
}

test('收尾：评审者走命令路线时，评审侧清理登记这个终端；派工项先关终端，再停、再释放，之后回收容器和工作区', async (t) => {
  const { host, orca, calls, deps, session } = await toReviewSession('gt-clean-rev-cmd');
  t.after(() => host.dispose());
  const taskId = 'gt-clean-rev-cmd';
  const wsPath = host.jj.createdDirs.at(-1) ?? '';
  const wsName = String(host.db.prepare('SELECT jj_workspace_name FROM workspaces WHERE workspace_id = ?').get(session.workspaceId)?.jj_workspace_name);

  const scheduled = scheduleCleanup(deps, taskId, { kind: 'review', reviewId: session.reviewId }, 'gov-op');

  assert.deepEqual(
    scheduled.newlyRegistered.map((item) => [item.kind, item.refId, item.expectedState]),
    [
      ['dispatch', session.dispatchId, 'released'],
      ['terminal', 'term-1', GOV_TERMINAL_EXPECTED_STATE],
      ['env', reviewEnvId(host, session.workspaceId), 'destroyed'],
      ['workspace', session.workspaceId, 'forgotten'],
    ],
  );
  const receipt = await runCleanup(deps, { taskId, actor: 'gov-op' });

  assert.equal(receipt.failed + receipt.pending, 0, JSON.stringify(receipt.items));
  assert.deepEqual(
    calls.filter((entry) => !entry.startsWith('workspaceForget:') || entry === `workspaceForget:${wsName}`).slice(0, 5),
    ['terminalClose:term-1', `workerStop:${session.dispatchId}`, `workerRelease:${session.dispatchId}`, `destroy:${reviewEnvId(host, session.workspaceId)}`, `workspaceForget:${wsName}`],
    '先关终端，再停派工、释放派工，然后销毁容器、注销工作区',
  );
  assert.equal(fs.existsSync(wsPath), false, '评审工作区目录已删除');
  assert.deepEqual(events(host.db, taskId, CLEANUP_EVENT_TYPES.commandTerminalClosed), [{ terminal: 'term-1', dispatchId: session.dispatchId, closedBy: 'dispatch' }]);
});

test('评审侧登记清理项：评审的认领行已经不在了，照样登记，不报「评审不存在」', async (t) => {
  const { host, deps, session } = await toReviewSession('gt-clean-rev-no-claim-row');
  t.after(() => host.dispose());
  const taskId = 'gt-clean-rev-no-claim-row';
  const claimId = String(host.db.prepare('SELECT claim_id FROM submissions WHERE submission_id = ?').get(session.submissionId)?.claim_id);
  // 外键约束不允许删认领行；这里关掉约束来造这种数据。
  host.db.exec('PRAGMA foreign_keys = OFF');
  host.db.prepare('DELETE FROM claims WHERE claim_id = ?').run(claimId);
  host.db.exec('PRAGMA foreign_keys = ON');

  const scheduled = scheduleCleanup(deps, taskId, { kind: 'review', reviewId: session.reviewId }, 'gov-op');

  assert.deepEqual(
    scheduled.newlyRegistered.map((item) => [item.kind, item.refId, item.expectedState]),
    [
      ['dispatch', session.dispatchId, 'released'],
      ['terminal', 'term-1', GOV_TERMINAL_EXPECTED_STATE],
      ['env', reviewEnvId(host, session.workspaceId), 'destroyed'],
      ['workspace', session.workspaceId, 'forgotten'],
    ],
  );
});
