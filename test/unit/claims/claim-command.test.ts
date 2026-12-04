/**
 * 执行者走命令路线（任务书 executor 写了 command）的认领端单测（假端口，不启动任何 worker）：
 * - 走通：用和 --agent 路线同一个工作区选择器开终端，信任预置排在开终端之前，不核对安装
 *   名单，派工挂在终端上，不带 agent、模型、强度；
 * - 开出的终端句柄先记进步骤账本，再读画面；
 * - 就绪之前任何一步确定失败：先关终端，再回滚认领；不留认领行、工作区、容器、信任条目、令牌；
 * - 结果不确定（开终端超时、终端关不掉、挂派工超时）：认领置 UNCERTAIN，资源和终端不动；
 * - 等就绪之后把入口条件再判一遍：状态变了就关终端、回滚；
 * - 启动尝试用尽转人工；端口没有终端方法时在建任何资源之前拒绝；
 * - 请求时间不够：开终端之前不够就不开，挂派工之前不够就不挂。两种都回滚认领，不计入启动
 *   尝试，错误信息说明不是启动命令的问题；开了终端、等到最后没有就绪而等待时间比配置的时限
 *   短的，照记一次尝试，信息只报四个数（这次等了多久、配置的时限、请求上限、开终端之前用掉的
 *   时间），重试耗尽的通知只列每次各等了多久，不断言原因；
 * - 挂派工之前请求时间不够、关终端时步骤账本自己抛错：抛 E_CLAIM_UNCERTAIN 时认领也是
 *   UNCERTAIN；
 * - 带 retryOf 的认领不向 Orca 传 retryOf，gov 自己的账本和事件照旧记着重派关系；
 * - 不写 command 的角色不经过这条路。
 */
import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { applyTaskTransition } from '../../../src/state/task-machine.ts';
import { declareTask } from '../../../src/services/tasks.ts';
import { createClaimService, type ClaimService } from '../../../src/services/claims.ts';
import { claimCommandTerminal } from '../../../src/services/command-launch.ts';
import type { TrustProvision } from '../../../src/services/ports.ts';
import {
  commandNotExecutedScreen,
  FakeClock,
  orcaCallFailed,
  READY_SCREEN,
  recordCalls,
  SAFETY_CHECK_SCREEN,
  TerminalOrca,
} from '../command-launch/testing.ts';
import { createFakeHost, expectGovError, sampleSpec, type FakeHost } from './testing.ts';

const COMMAND = 'ckim --model k3.1-pro --effort high';

/** 让服务层按一个可以往前拨的时钟算请求剩余时间。 */
function useClock(t: TestContext, clock: FakeClock): void {
  t.mock.method(Date, 'now', () => clock.now);
}

/** 让建容器这一步用掉 elapsedMs 的请求时间，只在第一次调用时用。 */
function slowEnvCreate(t: TestContext, h: Harness, clock: FakeClock, elapsedMs: number): void {
  const create = h.host.env.create.bind(h.host.env);
  let slowed = false;
  t.mock.method(h.host.env, 'create', async (input: Parameters<typeof create>[0]) => {
    if (!slowed) {
      slowed = true;
      clock.advance(elapsedMs);
    }
    return create(input);
  });
}

interface Harness {
  readonly host: FakeHost;
  readonly orca: TerminalOrca;
  /** 跨假端口的调用顺序，每行是「方法名:第一个参数」。 */
  readonly calls: string[];
  /** 包了调用记录的端口，建服务时用它们。 */
  readonly orcaPort: TerminalOrca;
  readonly env: FakeHost['env'];
  readonly jj: FakeHost['jj'];
  readonly trustProvision: TrustProvision;
}

/** 真实迁移库加认领假件；Orca 换成带终端方法的假件，各端口的调用按先后记进 calls。 */
function harness(): Harness {
  const host = createFakeHost({ stepTimeoutMs: 200 });
  const orca = new TerminalOrca();
  const calls: string[] = [];
  const provision = host.trust.provision;
  const trustProvision: TrustProvision = async (workspaceRealPath) => {
    calls.push(`trust:${workspaceRealPath}`);
    return provision(workspaceRealPath);
  };
  return {
    host,
    orca,
    calls,
    orcaPort: recordCalls(orca, ['terminalCreate', 'terminalRead', 'terminalClose', 'workerStart', 'agentInstalled'], calls),
    env: recordCalls(host.env, ['create', 'destroy'], calls),
    jj: recordCalls(host.jj, ['workspaceAdd', 'workspaceForget'], calls),
    trustProvision,
  };
}

function service(
  h: Harness,
  extra: { readonly commandReadyTimeoutMs?: number; readonly commandRequestBudgetMs?: number } = {},
): ClaimService {
  return createClaimService({
    db: h.host.db,
    config: h.host.config,
    orca: h.orcaPort,
    jj: h.jj,
    env: h.env,
    trustProvision: h.trustProvision,
    stepTimeoutMs: h.host.deps.stepTimeoutMs,
    ...(extra.commandReadyTimeoutMs !== undefined ? { commandReadyTimeoutMs: extra.commandReadyTimeoutMs } : {}),
    ...(extra.commandRequestBudgetMs !== undefined ? { commandRequestBudgetMs: extra.commandRequestBudgetMs } : {}),
  });
}

function commandSpec(taskId: string): Record<string, unknown> {
  return {
    ...sampleSpec({ taskId }),
    agentPolicy: { executor: { agent: 'claude', command: COMMAND }, reviewer: 'claude' },
  };
}

async function declare(h: Harness, spec: Record<string, unknown>): Promise<string> {
  const declared = await declareTask({ db: h.host.db, config: h.host.config, orca: h.orcaPort }, { spec, session: 'cap-decl' });
  return declared.taskId;
}

function events(db: DatabaseSync, taskId: string, type: string): Record<string, unknown>[] {
  return db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC')
    .all(taskId, type)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
}

function latestClaim(db: DatabaseSync, taskId: string): { readonly claimId: string; readonly status: string } | undefined {
  const row = db.prepare('SELECT claim_id, status FROM claims WHERE task_id = ? ORDER BY rowid DESC LIMIT 1').get(taskId);
  return row === undefined ? undefined : { claimId: String(row.claim_id), status: String(row.status) };
}

/** 步骤账本里一步的状态和确认时的 refs；没有这一步时返回 undefined。 */
function ledgerOp(
  db: DatabaseSync,
  requestId: string,
): { readonly status: string; readonly refs: Record<string, unknown> } | undefined {
  const row = db.prepare('SELECT status, receipt_json FROM operations WHERE request_id = ?').get(requestId);
  if (row === undefined) {
    return undefined;
  }
  const refs = (JSON.parse(String(row.receipt_json)) as { body?: { refs?: unknown } }).body?.refs;
  return { status: String(row.status), refs: refs !== null && typeof refs === 'object' && !Array.isArray(refs) ? (refs as Record<string, unknown>) : {} };
}

function position(h: Harness, entry: string): number {
  const index = h.calls.indexOf(entry);
  assert.ok(index >= 0, `调用记录里应有 ${entry}，实际: ${h.calls.join(' → ')}`);
  return index;
}

/** 认领确定失败并回滚之后应当成立的事实。 */
function assertRolledBack(h: Harness, taskId: string): void {
  const { db } = h.host;
  assert.equal(latestClaim(db, taskId), undefined, '不留认领行');
  assert.equal(String(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status), 'DECLARED', '任务回到可认领');
  assert.equal(db.prepare('SELECT current_claim_id FROM tasks WHERE task_id = ?').get(taskId)?.current_claim_id, null);
  assert.equal(db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason, null);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM capabilities WHERE task_id = ?').get(taskId)?.c), 0, '没有签发令牌');
  assert.equal(h.host.env.createCalls.length, 1);
  assert.equal(h.host.env.destroyCalls.length, 1, '容器已销毁');
  assert.equal(h.host.trust.provisionCalls.length, 1);
  assert.equal(h.host.trust.cleanupCalls.length, 1, '信任条目已撤销');
  assert.deepEqual(h.host.jj.workspaceForgetCalls.length, 1, '工作区已注销');
  assert.equal(fs.existsSync(h.host.jj.createdDirs[0] ?? ''), false, '工作区目录已删除');
  const workspace = db.prepare('SELECT env_status, cleanup_status FROM workspaces').get();
  assert.equal(String(workspace?.cleanup_status), 'released', '工作区行记为已回收');
  assert.equal(workspace?.env_status ?? null, null, '容器确认销毁后 env_status 置空');
}

/** 认领结果不确定之后应当成立的事实：资源和终端都不动。 */
function assertKeptForManual(h: Harness, taskId: string): string {
  const claim = latestClaim(h.host.db, taskId);
  assert.ok(claim !== undefined, '认领行保留');
  assert.equal(claim.status, 'UNCERTAIN');
  assert.equal(h.host.env.destroyCalls.length, 0, '容器不销毁');
  assert.equal(h.host.trust.cleanupCalls.length, 0, '信任条目不撤销');
  assert.equal(h.host.jj.workspaceForgetCalls.length, 0, '工作区不注销');
  assert.equal(fs.existsSync(h.host.jj.createdDirs[0] ?? ''), true, '工作区目录保留');
  assert.equal(
    Number(h.host.db.prepare('SELECT COUNT(*) AS c FROM capabilities WHERE task_id = ?').get(taskId)?.c),
    0,
    '没有签发令牌',
  );
  return claim.claimId;
}

test('执行者写启动命令：在工作区里开终端、等就绪，把派工挂到终端上', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-ok'));
  h.orca.terminals.screens = [[], READY_SCREEN];

  // 等就绪的时限设短一点只是为了让两次读画面之间不用等一秒；生产里是 60 秒。
  const claim = await service(h, { commandReadyTimeoutMs: 200 }).claim('cap-coord', { taskId });

  assert.equal(claim.status, 'DISPATCHED');
  assert.ok(claim.workType === 'engineering');
  assert.equal(h.orca.agentCatalog.calls, 0, '命令路线不核对安装名单');
  assert.deepEqual(h.orca.terminals.createCalls, [
    { worktree: `path:${claim.workspace.hostPath}`, title: 'gov executor gt-cmd-ok', command: COMMAND },
  ]);
  // 假件把每次 workerStart 都记在 workerStartCalls 里；这一次不带 agent、模型、强度。
  assert.equal(h.orca.workerStartCalls.length, 1);
  assert.deepEqual(Object.keys(h.orca.workerStartCalls[0] ?? {}).sort(), ['task', 'worktree'], '没有 agent、model、effort');
  const orcaTaskId = String(h.host.db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(taskId)?.orca_task_id);
  assert.deepEqual(h.orca.terminalStarts, [{ task: orcaTaskId, worktree: `path:${claim.workspace.hostPath}`, terminal: 'term-1' }]);
  assert.deepEqual(h.orca.terminals.closeCalls, []);
  // 顺序：建工作区、建容器、预置信任，然后才开终端、读画面、挂派工。
  const order = ['workspaceAdd', 'create', 'trust', 'terminalCreate', 'terminalRead', 'workerStart'].map((prefix) =>
    h.calls.findIndex((entry) => entry.startsWith(prefix)),
  );
  assert.deepEqual(order, [...order].sort((a, b) => a - b), h.calls.join(' → '));
  assert.ok(order.every((index) => index >= 0), h.calls.join(' → '));

  // 步骤账本：终端句柄在 terminal-create 的确认回执里，命令原样记下。
  const created = ledgerOp(h.host.db, `claim:${claim.claimId}:terminal-create`);
  assert.equal(created?.status, 'CONFIRMED');
  assert.equal(created?.refs['terminal'], 'term-1');
  assert.equal(created?.refs['command'], COMMAND);
  assert.equal(created?.refs['worktree'], `path:${claim.workspace.hostPath}`);
  assert.equal(ledgerOp(h.host.db, `claim:${claim.claimId}:agent-ready`)?.status, 'CONFIRMED');
  assert.deepEqual(ledgerOp(h.host.db, `claim:${claim.claimId}:worker-start`)?.refs, {
    dispatchId: claim.dispatchId,
    terminalHandle: 'term-1',
    state: 'ready',
  });
  assert.deepEqual(claimCommandTerminal(h.host.db, claim.claimId), { handle: 'term-1', closed: false });
  assert.equal(
    String(h.host.db.prepare('SELECT terminal_handle FROM claims WHERE claim_id = ?').get(claim.claimId)?.terminal_handle),
    'term-1',
    '记下终端句柄，收尾时用',
  );

  const attempts = events(h.host.db, taskId, 'claim_worker_start');
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0], {
    claimId: claim.claimId,
    attempt: 1,
    agent: 'claude',
    command: COMMAND,
    launchTerminal: 'term-1',
    dispatchId: claim.dispatchId,
    state: 'ready',
    failedStage: null,
    retryOf: null,
  });
});

test('开出的终端句柄先记进步骤账本，再读画面', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-ledger-first'));
  h.orca.terminals.screens = [[], READY_SCREEN];
  h.orca.terminals.afterRead = () => {
    const { db } = h.host;
    const created = db
      .prepare("SELECT status, receipt_json FROM operations WHERE request_id LIKE 'claim:%:terminal-create'")
      .get();
    assert.ok(created !== undefined, '第一次读画面时 terminal-create 已经开单');
    const refs = (JSON.parse(String(created.receipt_json ?? 'null')) as { body?: { refs?: { terminal?: string } } } | null)?.body?.refs;
    assert.equal(created.status, 'CONFIRMED', '并且已经确认');
    assert.equal(refs?.terminal, 'term-1', '句柄已经落账');
    const waiting = db
      .prepare("SELECT status, current_step FROM operations WHERE request_id LIKE 'claim:%:agent-ready'")
      .get();
    assert.equal(waiting?.status, 'IN_FLIGHT', '等就绪这一步在等');
  };

  const claim = await service(h, { commandReadyTimeoutMs: 200 }).claim('cap-coord', { taskId });

  assert.equal(claim.status, 'DISPATCHED');
  assert.equal(h.orca.terminals.readCalls.length, 2, '钩子在两次读画面之后都执行了');
});

test('命令没有被执行：认失败，先关终端再回滚，不留任何东西', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-not-executed'));
  h.orca.terminals.screens = [commandNotExecutedScreen(COMMAND)];

  const err = await expectGovError(service(h).claim('cap-coord', { taskId }), 'E_CLAIM_PREP_FAILED', '命令路线启动失败(阶段 agent_ready, 已回滚');

  assert.ok(err.message.includes('命令没有被执行'), err.message);
  assert.ok(err.message.includes('「command not found」'), err.message);
  assert.ok(err.message.includes('别名不存在'), err.message);
  assert.ok(err.message.includes('启动提示'), err.message);
  assert.ok(err.message.includes('「ckim」'), err.message);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1'], '终端关掉');
  assert.ok(position(h, 'terminalClose:term-1') < position(h, 'destroy:env-1'), `先关终端再销毁容器: ${h.calls.join(' → ')}`);
  assert.equal(h.orca.workerStartCalls.length + h.orca.terminalStarts.length, 0, '没有挂派工');
  assert.equal(h.orca.terminals.screenReads.length, 1, '一读到就认出来，不再等');
  assertRolledBack(h, taskId);
  const attempts = events(h.host.db, taskId, 'claim_worker_start');
  assert.equal(attempts.length, 1, '这一次算一次 worker 启动尝试');
  assert.equal(attempts[0]?.['failedStage'], 'agent_ready');
  assert.equal(attempts[0]?.['dispatchId'], null);
  assert.equal(attempts[0]?.['state'], 'error');
  assert.equal(attempts[0]?.['errorCode'], 'E_CLAIM_PREP_FAILED');
  assert.equal(attempts[0]?.['command'], COMMAND);
  assert.deepEqual(events(h.host.db, taskId, 'claim_released').map((event) => event['stage']), ['agent_ready']);
});

test('停在安全确认上：认失败，错误信息说明是 gov 没有预置信任', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-safety'));
  h.orca.terminals.screens = [SAFETY_CHECK_SCREEN];

  const err = await expectGovError(service(h).claim('cap-coord', { taskId }), 'E_CLAIM_PREP_FAILED');

  assert.ok(err.message.includes('停在了安全确认上'), err.message);
  assert.ok(err.message.includes('Accessing workspace:'), err.message);
  assert.ok(err.message.includes('Quick safety check'), err.message);
  assert.ok(err.message.includes('没有预置信任'), err.message);
  assert.ok(err.message.includes('gov 自己的问题'), err.message);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assert.ok(position(h, 'terminalClose:term-1') < position(h, 'destroy:env-1'));
  assertRolledBack(h, taskId);
});

test('等到时限还判不出：按失败处理，写明命令没有在多少秒内启动', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-timeout'));
  h.orca.terminals.screens = [['➜  gt-probe git:(gt-probe)']];

  const err = await expectGovError(
    service(h, { commandReadyTimeoutMs: 120 }).claim('cap-coord', { taskId }),
    'E_CLAIM_PREP_FAILED',
  );

  assert.ok(err.message.includes('命令没有在 0.1 秒内启动一个 agent'), `按实际等的时间写: ${err.message}`);
  assert.ok(h.orca.terminals.readCalls.length >= 2, '判不出就接着读到时限');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assertRolledBack(h, taskId);
});

test('开终端失败（Orca 不认这个工作区）：什么都没开出来，回滚认领', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-create-failed'));
  h.orca.terminals.createError = orcaCallFailed('terminal create', 'Orca 报错 (terminal create): selector_not_found selector_not_found');

  const err = await expectGovError(service(h).claim('cap-coord', { taskId }), 'E_CLAIM_PREP_FAILED', '开终端失败');

  assert.ok(err.message.includes('selector_not_found'), err.message);
  assert.equal(h.orca.terminals.readCalls.length, 0);
  assert.deepEqual(h.orca.terminals.closeCalls, [], '没有终端可关');
  assertRolledBack(h, taskId);
  const attempts = events(h.host.db, taskId, 'claim_worker_start');
  assert.equal(attempts[0]?.['failedStage'], 'terminal_create');
  assert.equal(attempts[0]?.['errorCode'], 'E_ORCA_CALL_FAILED');
  assert.deepEqual(events(h.host.db, taskId, 'claim_released').map((event) => event['stage']), ['terminal_create']);
});

test('开终端这一步超时：结果不确定，认领置 UNCERTAIN，资源和终端都不动', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-create-hang'));
  h.orca.terminals.createHang = true;

  const err = await expectGovError(service(h).claim('cap-coord', { taskId }), 'E_CLAIM_UNCERTAIN', '命令路线启动结果不确定(阶段 terminal_create)');

  assert.ok(err.message.includes('没有拿到句柄'), err.message);
  assert.equal(h.orca.terminals.readCalls.length, 0);
  assert.deepEqual(h.orca.terminals.closeCalls, []);
  const claimId = assertKeptForManual(h, taskId);
  assert.equal(ledgerOp(h.host.db, `claim:${claimId}:terminal-create`)?.status, 'UNCERTAIN', '这一单留着，人可以查明后处置');
  assert.equal(ledgerOp(h.host.db, `claim:${claimId}:terminal-create`)?.refs['command'], undefined);
  assert.deepEqual(events(h.host.db, taskId, 'claim_uncertain').map((event) => [event['claimId'], event['stage']]), [[claimId, 'terminal_create']]);
});

test('就绪之前失败、终端又关不掉：认领置 UNCERTAIN，工作区不回滚', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-close-failed'));
  h.orca.terminals.screens = [commandNotExecutedScreen(COMMAND)];
  h.orca.terminals.closeError = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');

  const err = await expectGovError(service(h).claim('cap-coord', { taskId }), 'E_CLAIM_UNCERTAIN');

  assert.ok(err.message.includes('命令没有被执行'), err.message);
  assert.ok(err.message.includes('关终端 term-1 失败'), err.message);
  assert.ok(err.message.includes('runtime_down'), err.message);
  const claimId = assertKeptForManual(h, taskId);
  assert.equal(ledgerOp(h.host.db, `claim:${claimId}:terminal-close`)?.status, 'UNCERTAIN', '没关掉的那一单是结果不确定');
  assert.equal(ledgerOp(h.host.db, `claim:${claimId}:agent-ready`)?.status, 'FAILED');
  assert.deepEqual(claimCommandTerminal(h.host.db, claimId), { handle: 'term-1', closed: false });
});

test('等就绪期间任务被取消：关终端、回滚认领，报状态已经不能认领', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-cancelled-while-waiting'));
  h.orca.terminals.screens = [[], READY_SCREEN];
  h.orca.terminals.afterRead = (call) => {
    if (call === 1) {
      applyTaskTransition(h.host.db, taskId, 'cancel', { actor: 'cap-op', payload: { reason: '测试：等就绪期间取消' } });
    }
  };

  const err = await expectGovError(service(h, { commandReadyTimeoutMs: 200 }).claim('cap-coord', { taskId }), 'E_CLAIM_STATE_INVALID', '不可认领');

  assert.ok(err.message.includes('CANCELLED'), err.message);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1'], '就绪了也不挂派工，先关终端');
  assert.ok(position(h, 'terminalClose:term-1') < position(h, 'destroy:env-1'));
  assert.equal(h.orca.terminalStarts.length, 0, '没有挂派工');
  assert.equal(latestClaim(h.host.db, taskId), undefined, '认领行已回滚');
  assert.equal(h.host.env.destroyCalls.length, 1);
  assert.equal(String(h.host.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status), 'CANCELLED', '任务状态不动');
  assert.deepEqual(events(h.host.db, taskId, 'claim_released').map((event) => event['stage']), ['agent_ready']);
  assert.equal(events(h.host.db, taskId, 'claim_worker_start').length, 0, '状态变了不算启动失败，不消耗尝试次数');
});

test('等就绪期间转人工的阻塞原因生效：同样关终端、回滚', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-blocked-while-waiting'));
  h.orca.terminals.screens = [[], READY_SCREEN];
  h.orca.terminals.afterRead = (call) => {
    if (call === 1) {
      h.host.db.prepare('UPDATE tasks SET blocked_reason = ? WHERE task_id = ?').run('trust_gate', taskId);
    }
  };

  const err = await expectGovError(service(h, { commandReadyTimeoutMs: 200 }).claim('cap-coord', { taskId }), 'E_CLAIM_STATE_INVALID', '信任门首死');

  assert.ok(err.message.includes('retryOf'), err.message);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assert.equal(h.orca.terminalStarts.length, 0);
  assert.equal(latestClaim(h.host.db, taskId), undefined);
  assert.equal(h.host.env.destroyCalls.length, 1);
  assert.equal(
    String(h.host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason),
    'trust_gate',
    '阻塞原因是别处写下的，回滚不清它',
  );
});

test('挂派工确定失败：先关终端，再回滚认领', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-attach-failed'));
  h.orca.terminals.screens = [READY_SCREEN];
  h.orca.script.push({ kind: 'throw' });

  const err = await expectGovError(service(h).claim('cap-coord', { taskId }), 'E_CLAIM_PREP_FAILED', 'worker 启动失败(阶段 worker_start, 已回滚)');

  assert.ok(err.message.includes('剧本注入的确定失败'), err.message);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assert.ok(position(h, 'terminalClose:term-1') < position(h, 'destroy:env-1'), h.calls.join(' → '));
  assertRolledBack(h, taskId);
  const attempts = events(h.host.db, taskId, 'claim_worker_start');
  assert.equal(attempts[0]?.['state'], 'error');
  assert.equal(attempts[0]?.['launchTerminal'], 'term-1');
  assert.equal(attempts[0]?.['command'], COMMAND);
});

test('挂派工结果不确定：认领置 UNCERTAIN，终端不关', async (t) => {
  for (const entry of [{ kind: 'exec-timeout' as const }, { kind: 'hang' as const }]) {
    const h = harness();
    t.after(() => h.host.dispose());
    const taskId = await declare(h, commandSpec(`gt-cmd-attach-${entry.kind}`));
    h.orca.terminals.screens = [READY_SCREEN];
    h.orca.script.push(entry);

    await expectGovError(service(h).claim('cap-coord', { taskId }), 'E_CLAIM_UNCERTAIN', 'worker 启动结果不确定');

    assert.deepEqual(h.orca.terminals.closeCalls, [], `${entry.kind}: 派工可能已经挂上去，终端不关`);
    const claimId = assertKeptForManual(h, taskId);
    assert.equal(ledgerOp(h.host.db, `claim:${claimId}:worker-start`)?.status, 'UNCERTAIN');
    assert.deepEqual(claimCommandTerminal(h.host.db, claimId), { handle: 'term-1', closed: false }, '终端句柄在账本里，收尾时用');
  }
});

test('挂派工的回执是失败：先关终端，再回滚认领', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-receipt-failed'));
  h.orca.terminals.screens = [READY_SCREEN];
  h.orca.script.push({ kind: 'receipt-failed', failedStage: 'worktree_create' });

  const err = await expectGovError(service(h).claim('cap-coord', { taskId }), 'E_CLAIM_PREP_FAILED', '已回滚');

  assert.ok(err.message.includes('state=failed'), err.message);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assert.ok(position(h, 'terminalClose:term-1') < position(h, 'destroy:env-1'));
  assertRolledBack(h, taskId);
  assert.equal(events(h.host.db, taskId, 'claim_worker_start')[0]?.['state'], 'failed');
});

test('挂派工失败、终端又关不掉：认领置 UNCERTAIN，工作区不回滚', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-attach-failed-close-failed'));
  h.orca.terminals.screens = [READY_SCREEN];
  h.orca.script.push({ kind: 'throw' });
  h.orca.terminals.closeError = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');

  const err = await expectGovError(service(h).claim('cap-coord', { taskId }), 'E_CLAIM_UNCERTAIN', '关终端 term-1 失败');

  assert.ok(err.message.includes('runtime_down'), err.message);
  const claimId = assertKeptForManual(h, taskId);
  assert.equal(ledgerOp(h.host.db, `claim:${claimId}:worker-start`)?.status, 'FAILED');
  assert.equal(ledgerOp(h.host.db, `claim:${claimId}:terminal-close`)?.status, 'UNCERTAIN');
});

test('开终端连续失败到上限：转人工，任务记下 retry_exhausted', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-exhausted'));
  h.orca.terminals.createError = orcaCallFailed('terminal create', 'Orca 报错 (terminal create): selector_not_found selector_not_found');

  for (let attempt = 1; attempt <= 2; attempt++) {
    await expectGovError(service(h).claim('cap-coord', { taskId }), 'E_CLAIM_PREP_FAILED', '可重认领');
    assert.equal(h.host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason, null);
  }
  const err = await expectGovError(service(h).claim('cap-coord', { taskId }), 'E_CLAIM_RETRY_EXHAUSTED', '命令路线启动 3 次均失败');

  assert.equal(String(h.host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason), 'retry_exhausted');
  assert.equal(events(h.host.db, taskId, 'claim_worker_start').length, 3);
  assert.deepEqual(events(h.host.db, taskId, 'claim_released').map((event) => event['stage']), ['terminal_create', 'terminal_create', 'retry_exhausted']);
  assert.ok(
    events(h.host.db, taskId, 'notification_exception').some((event) => event['dedupeKey'] === `retry_exhausted:${taskId}`),
    '转人工的通知',
  );
  assert.equal(latestClaim(h.host.db, taskId), undefined);
  assert.equal(h.host.env.destroyCalls.length, 3);
});

test('装配进来的 Orca 端口没有终端方法：在建认领行和任何资源之前拒绝', async (t) => {
  const host = createFakeHost();
  t.after(() => host.dispose());
  const spec = commandSpec('gt-cmd-no-terminal-port');
  await declareTask({ db: host.db, config: host.config, orca: host.orca }, { spec, session: 'cap-decl' });
  const claims = createClaimService({
    db: host.db,
    config: host.config,
    orca: host.orca,
    jj: host.jj,
    env: host.env,
    trustProvision: host.trust.provision,
    stepTimeoutMs: host.deps.stepTimeoutMs,
  });

  await expectGovError(claims.claim('cap-coord', { taskId: 'gt-cmd-no-terminal-port' }), 'E_RUNTIME_UNSUPPORTED', '没有开终端、读画面、关终端的方法');

  assert.equal(Number(host.db.prepare('SELECT COUNT(*) AS c FROM claims').get()?.c), 0, '不留认领行');
  assert.equal(host.jj.workspaceAddCalls.length, 0, '不建工作区');
  assert.equal(host.env.createCalls.length, 0, '不建容器');
  assert.equal(host.orca.agentCatalog.calls, 0);
  assert.equal(events(host.db, 'gt-cmd-no-terminal-port', 'claim_worker_start').length, 0, '不消耗启动尝试次数');
});

test('和启动命令无关的 command not found 不算启动失败：等到时限才按超时处理', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-unrelated-not-found'));
  // 登录 shell 启动时自己报的，没找到的不是 ckim。
  h.orca.terminals.screens = [[`➜  gt-probe ${COMMAND}`, 'zsh: command not found: pyenv']];

  const err = await expectGovError(service(h, { commandReadyTimeoutMs: 200 }).claim('cap-coord', { taskId }), 'E_CLAIM_PREP_FAILED');

  assert.ok(err.message.includes('命令没有在 0.2 秒内启动一个 agent'), `不是立刻判失败: ${err.message}`);
  assert.ok(!err.message.includes('命令没有被执行'), err.message);
  assert.ok(err.message.includes('zsh: command not found: pyenv'), err.message);
  assert.ok(h.orca.terminals.screenReads.length >= 2, '读到时限');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assertRolledBack(h, taskId);
});

test('请求时间不够，开终端之前就不够：不开终端，回滚认领，不计入启动尝试', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const clock = new FakeClock();
  useClock(t, clock);
  const taskId = await declare(h, commandSpec('gt-cmd-budget-before-open'));
  h.orca.terminals.screens = [READY_SCREEN];
  // 建容器这一步用掉 14 秒：请求还剩 16 秒，到等就绪的最晚时刻只剩 3 秒，放不下开终端和等待。
  slowEnvCreate(t, h, clock, 14_000);

  const err = await expectGovError(
    service(h).claim('cap-coord', { taskId }),
    'E_CLAIM_PREP_FAILED',
    '命令路线没有启动(阶段 request_budget，已回滚，可重认领)',
  );

  assert.ok(err.message.includes('请求剩余时间不够，没有开终端'), err.message);
  assert.ok(err.message.includes('只剩 16 秒'), err.message);
  assert.ok(err.message.includes('这不是启动命令的问题，不计入启动尝试次数'), err.message);
  assert.deepEqual(h.orca.terminals.createCalls, [], '没有开终端');
  assert.equal(h.orca.terminals.readCalls.length, 0);
  assert.equal(h.orca.terminalStarts.length + h.orca.workerStartCalls.length, 0, '没有挂派工');
  assertRolledBack(h, taskId);
  assert.equal(events(h.host.db, taskId, 'claim_worker_start').length, 0, '不计入启动尝试');
  assert.deepEqual(events(h.host.db, taskId, 'claim_released').map((event) => event['stage']), ['request_budget']);
  assert.equal(events(h.host.db, taskId, 'claim_uncertain').length, 0);

  // 下一次请求时间充裕：同一个任务照常认领。请求时间不够没有留下任何痕迹。
  const claim = await service(h, { commandReadyTimeoutMs: 200 }).claim('cap-coord', { taskId });
  assert.equal(claim.status, 'DISPATCHED');
  assert.equal(events(h.host.db, taskId, 'claim_worker_start').length, 1);
});

test('请求时间不够，挂派工之前才不够：不挂派工，关终端，回滚认领，不计入启动尝试', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const clock = new FakeClock();
  useClock(t, clock);
  const taskId = await declare(h, commandSpec('gt-cmd-budget-before-attach'));
  h.orca.terminals.screens = [READY_SCREEN];
  h.orca.terminals.clock = clock;
  // 建容器用掉 11 秒，等就绪用掉 6.5 秒（实测 1.3 到 2.9 秒）：请求还剩 12.5 秒，少于挂派工的预留 13 秒。
  // 开终端之前到最晚时刻还剩 6 秒，放得下开终端和最少的等待，所以终端开得出来。
  slowEnvCreate(t, h, clock, 11_000);
  h.orca.terminals.readMs = 6_500;

  const err = await expectGovError(service(h).claim('cap-coord', { taskId }), 'E_CLAIM_PREP_FAILED', '请求剩余时间不够，没有挂派工');

  assert.ok(err.message.includes('不计入启动尝试次数'), err.message);
  assert.ok(err.message.includes('认领已回滚，可重认领'), err.message);
  assert.equal(h.orca.terminals.createCalls.length, 1, '终端开过');
  assert.equal(h.orca.terminalStarts.length + h.orca.workerStartCalls.length, 0, '没有挂派工');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1'], '不挂派工就把终端关掉');
  assert.ok(position(h, 'terminalClose:term-1') < position(h, 'destroy:env-1'), h.calls.join(' → '));
  assertRolledBack(h, taskId);
  assert.equal(events(h.host.db, taskId, 'claim_worker_start').length, 0, '不计入启动尝试');
  assert.deepEqual(events(h.host.db, taskId, 'claim_released').map((event) => event['stage']), ['request_budget']);
  const claimId = events(h.host.db, taskId, 'claim_released')[0]?.['claimId'];
  assert.equal(typeof claimId, 'string');
  assert.equal(ledgerOp(h.host.db, `claim:${String(claimId)}:agent-ready`)?.status, 'CONFIRMED', '等就绪这一步是成功的');
  assert.equal(ledgerOp(h.host.db, `claim:${String(claimId)}:terminal-close`)?.status, 'CONFIRMED');
  assert.equal(ledgerOp(h.host.db, `claim:${String(claimId)}:worker-start`), undefined, '挂派工这一步没有开单');
});

test('就绪比请求允许的慢：在请求时间之内按失败处理并回滚，不去等宿主超时', async (t) => {
  // 经宿主时单个请求 30 秒，其中 13 秒要留给挂派工。这里把请求上限设成 20 秒，效果相同：
  // 等就绪最多 7 秒。现有的 HTTP 夹具启动的是真实适配器，换不进假端口，所以直接调服务层。
  const h = harness();
  t.after(() => h.host.dispose());
  const clock = new FakeClock();
  useClock(t, clock);
  const taskId = await declare(h, commandSpec('gt-cmd-slow-ready'));
  h.orca.terminals.clock = clock;
  // 每次读画面过 8 秒，画面一直不是就绪的。
  h.orca.terminals.readMs = 8_000;
  h.orca.terminals.screens = [['➜  gt-probe git:(gt-probe)']];
  const requestStartedAt = clock.now;

  const err = await expectGovError(
    service(h, { commandRequestBudgetMs: 20_000 }).claim('cap-coord', { taskId }),
    'E_CLAIM_PREP_FAILED',
    '命令路线启动失败(阶段 agent_ready, 已回滚',
  );

  // 配置的时限是 60 秒，这次只等了 7 秒。这一次照记一次启动尝试，防止无限重试；信息里只报四个
  // 数，不说原因。
  assert.ok(err.message.includes('命令没有在 7 秒内启动一个 agent'), `等到最晚时刻为止: ${err.message}`);
  assert.ok(err.message.includes('这次等了 7 秒，配置的时限是 60 秒；本次请求的上限是 20 秒，开终端之前用掉了 0 秒'), err.message);
  assert.ok(!err.message.includes('是因为'), err.message);
  assert.ok(!err.message.includes('不能判断'), err.message);
  assert.equal(h.orca.terminals.screenReads.length, 1, '读一次就过了最晚时刻，不再等');
  assert.ok(clock.now - requestStartedAt < 20_000, '整个请求在上限之内结束，没有去等宿主超时');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1'], '终端关掉');
  assertRolledBack(h, taskId);
  const attempts = events(h.host.db, taskId, 'claim_worker_start');
  assert.equal(attempts.length, 1, '等到时限是启动失败，算一次尝试');
  assert.equal(attempts[0]?.['failedStage'], 'agent_ready');
  // 事件里记着等待的时间和开终端之前用掉的时间，重试耗尽的通知靠它列出每次各等了多久。
  assert.equal(attempts[0]?.['readyWaitTruncated'], true);
  assert.equal(attempts[0]?.['readyWaitMs'], 7_000);
  assert.equal(attempts[0]?.['readyTimeoutMs'], 60_000);
  assert.equal(attempts[0]?.['beforeOpenMs'], 0);
});

test('等到配置的时限才超时：事件里不带截短的事实，也不进重试耗尽的通知', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-timeout-not-truncated'));
  h.orca.terminals.screens = [['➜  gt-probe git:(gt-probe)']];

  const err = await expectGovError(
    service(h, { commandReadyTimeoutMs: 200 }).claim('cap-coord', { taskId }),
    'E_CLAIM_PREP_FAILED',
    '命令没有在 0.2 秒内启动一个 agent',
  );

  assert.ok(!err.message.includes('配置的上限'), err.message);
  const attempt = events(h.host.db, taskId, 'claim_worker_start')[0];
  assert.equal(attempt?.['readyWaitTruncated'], undefined);
  assert.equal(attempt?.['readyWaitMs'], undefined);
});

test('等就绪连续三次超时：转人工，通知里只列三次各等了多久，不断言原因', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const clock = new FakeClock();
  useClock(t, clock);
  const taskId = await declare(h, commandSpec('gt-cmd-truncated-exhausted'));
  h.orca.terminals.clock = clock;
  // 请求上限 20 秒时留给等就绪的是 7 秒；每次读画面过 8 秒，画面一直不是就绪的。
  h.orca.terminals.readMs = 8_000;
  h.orca.terminals.screens = [['➜  gt-probe git:(gt-probe)']];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await expectGovError(service(h, { commandRequestBudgetMs: 20_000 }).claim('cap-coord', { taskId }), 'E_CLAIM_PREP_FAILED', '可重认领');
    assert.equal(h.host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason, null);
  }
  const err = await expectGovError(
    service(h, { commandRequestBudgetMs: 20_000 }).claim('cap-coord', { taskId }),
    'E_CLAIM_RETRY_EXHAUSTED',
    '命令路线启动 3 次均失败',
  );

  assert.equal(String(h.host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason), 'retry_exhausted');
  assert.equal(events(h.host.db, taskId, 'claim_worker_start').length, 3, '每一次超时都算启动尝试，防止无限重试');
  // 转人工的通知和错误信息只列出三次各等了多久。不说原因：生产里每一次等就绪超时都属于这一种，
  // 其中也有命令真的起不来的那一种，说「不是命令的问题」会把人引到错误的方向。
  const notification = events(h.host.db, taskId, 'notification_exception').find((event) => event['dedupeKey'] === `retry_exhausted:${taskId}`);
  assert.ok(notification !== undefined, '转人工的通知');
  const detail = String(notification['detail']);
  assert.equal(detail, '3 次尝试均失败(上限 3)。其中 3 次等就绪各等了 7 秒、7 秒、7 秒');
  assert.ok(err.message.includes('其中 3 次等就绪各等了 7 秒、7 秒、7 秒'), err.message);
  assert.ok(!err.message.includes('不能判断'), err.message);
});

test('挂派工之前请求时间不够，关终端时步骤账本自己抛错：抛 E_CLAIM_UNCERTAIN，认领也是 UNCERTAIN', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const clock = new FakeClock();
  useClock(t, clock);
  const taskId = await declare(h, commandSpec('gt-cmd-ledger-error-on-close'));
  h.orca.terminals.screens = [READY_SCREEN];
  h.orca.terminals.clock = clock;
  // 让步骤账本的 terminal-close 一单写不进库：这是账本自己出错，不是终端关不掉。
  h.host.db.exec(
    "CREATE TRIGGER fail_terminal_close BEFORE INSERT ON operations WHEN NEW.request_id LIKE 'claim:%:terminal-close' " +
      "BEGIN SELECT RAISE(ABORT, '步骤账本写入失败（用例注入）'); END",
  );
  slowEnvCreate(t, h, clock, 11_000);
  h.orca.terminals.readMs = 6_500;

  const err = await expectGovError(service(h).claim('cap-coord', { taskId }), 'E_CLAIM_UNCERTAIN', '请求剩余时间不够，没有挂派工');

  assert.ok(err.message.includes('关终端 term-1 失败'), err.message);
  assert.ok(err.message.includes('步骤账本写入失败'), err.message);
  // 错误码和认领的状态对得上：抛的是结果不确定，认领就是 UNCERTAIN，资源保留，交人工。
  const claimId = assertKeptForManual(h, taskId);
  assert.deepEqual(events(h.host.db, taskId, 'claim_uncertain').map((event) => event['stage']), ['terminal_close']);
  assert.deepEqual(claimCommandTerminal(h.host.db, claimId), { handle: 'term-1', closed: false }, '终端句柄在账本里，人处置时找得到');
  assert.equal(events(h.host.db, taskId, 'claim_worker_start').length, 0, '不挂派工仍然不计入启动尝试');
});

test('带 retryOf 的认领走命令路线：不向 Orca 传 retryOf，gov 自己的账本和事件照旧记着重派关系', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, commandSpec('gt-cmd-retry-of'));
  h.orca.terminals.screens = [READY_SCREEN];

  const claim = await service(h, { commandReadyTimeoutMs: 200 }).claim('cap-coord', { taskId, retryOf: 'ctx_old_1' });

  assert.equal(claim.status, 'DISPATCHED');
  assert.ok(claim.workType === 'engineering');
  const orcaTaskId = String(h.host.db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(taskId)?.orca_task_id);
  assert.deepEqual(h.orca.terminalStarts, [{ task: orcaTaskId, worktree: `path:${claim.workspace.hostPath}`, terminal: 'term-1' }], '挂派工的参数里没有 retryOf');
  assert.equal(h.orca.workerStartCalls[0]?.retryOf, undefined);
  assert.equal(ledgerOp(h.host.db, `claim:${claim.claimId}:terminal-create`)?.refs['retryOf'], 'ctx_old_1', '步骤账本记着重派关系');
  assert.equal(events(h.host.db, taskId, 'claim_worker_start')[0]?.['retryOf'], 'ctx_old_1', '事件记着重派关系');
});

test('嵌套在别的请求里认领时，计时从外层请求开始算', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const clock = new FakeClock();
  useClock(t, clock);
  const taskId = await declare(h, commandSpec('gt-cmd-nested-timing'));
  h.orca.terminals.screens = [READY_SCREEN];
  // 外层请求（换发）在调到这里之前已经用掉 14 秒：结算旧派工、建新认领之前的事都算在请求里。
  const requestStartedAt = clock.now - 14_000;

  const err = await expectGovError(
    service(h).claim('cap-coord', { taskId }, { requestStartedAt }),
    'E_CLAIM_PREP_FAILED',
    '请求剩余时间不够，没有开终端',
  );

  assert.ok(err.message.includes('只剩 16 秒'), err.message);
  assert.equal(h.orca.terminals.createCalls.length, 0);
  assertRolledBack(h, taskId);

  // 不传外层的时刻：从进入认领开始算，请求时间充裕。
  const claim = await service(h, { commandReadyTimeoutMs: 200 }).claim('cap-coord', { taskId });
  assert.equal(claim.status, 'DISPATCHED');
});

test('执行者不写启动命令：还是 --agent 路线，终端方法一次都不调用', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = await declare(h, sampleSpec({ taskId: 'gt-cmd-agent-route' }));

  const claim = await service(h).claim('cap-coord', { taskId });

  assert.equal(claim.status, 'DISPATCHED');
  assert.equal(h.orca.terminals.createCalls.length + h.orca.terminals.readCalls.length + h.orca.terminals.closeCalls.length, 0);
  assert.equal(h.orca.terminalStarts.length, 0);
  assert.equal(h.orca.workerStartCalls.length, 1);
  assert.equal(h.orca.workerStartCalls[0]?.agent, 'opencode');
  assert.equal(h.orca.agentCatalog.calls, 1, '--agent 路线照旧核对安装名单');
  assert.equal(claimCommandTerminal(h.host.db, claim.claimId), null);
  assert.equal(ledgerOp(h.host.db, `claim:${claim.claimId}:terminal-create`), undefined);
  assert.equal(events(h.host.db, taskId, 'claim_worker_start')[0]?.['command'], undefined);
});
