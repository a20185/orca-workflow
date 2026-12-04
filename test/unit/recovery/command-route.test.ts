/**
 * 执行者走命令路线时恢复面的单测（假端口，不启动任何 worker）：
 * - mid-prepare 续跑：在工作区里开终端、等就绪，再把派工挂到终端上；不核对安装名单；
 * - 等就绪之后把入口条件再判一遍：任务被取消就关终端、不往下走；
 * - 续跑的命令路线确定失败：终端关掉，认领保持 UNCERTAIN、已查明的资源保留；开终端结果
 *   不确定、或者终端没能关掉：认领同样保持 UNCERTAIN，人在 Orca 里关掉终端后可以标记失败；
 * - 换发认领：新认领同样走命令路线；等就绪期间状态变了就关终端、回滚新认领；不向 Orca
 *   传 retryOf；
 * - 结算挂在 gov 开的终端上的派工：先关终端，再停派工。Orca 停不掉这种派工，所以换发、作废、
 *   标记失败都是这个顺序，执行者还在运行也能换发；终端关不掉时停在原地；
 * - 标记失败后回收准备期资源：有派工的认领，终端在结算派工时已经关掉；没有派工的，回收完
 *   之后按步骤账本关终端；
 * - 终端几步归到恢复类别 claim-terminal：只能标记失败，不能确认完成。账本里有终端句柄时，
 *   任务名下有存活的派工也允许标记失败，终端由 gov 自己关；
 * - 请求时间不够时不记启动尝试；等到最后没有就绪而等待时间比配置的时限短的照记一次尝试，事件
 *   里记着等待的时间和开终端之前用掉的时间，到上限时错误信息只列出那几次各等了多久；
 * - 换发的入口：当前认领已经 FENCED、任务名下没有活着的认领时放行，隔离之后失败可以再换发
 *   一次；名下还有活着的认领时照旧拒绝；两条路线都有。隔离之后失败的错误信息写明恢复办法，
 *   已开工的任务和还在 DECLARED 的任务两个分支都写；
 * - 不写启动命令的认领走过同一条回收路径；
 * - 端口没有终端方法时，在改任何状态之前拒绝。
 */
import fs from 'node:fs';
import path from 'node:path';
import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import type { WorkerSettleReceipt } from '../../../src/adapters/orca.ts';
import { GovError } from '../../../src/domain/errors.ts';
import { applyClaimTransition } from '../../../src/state/claim-machine.ts';
import { applyTaskTransition } from '../../../src/state/task-machine.ts';
import { declareTask } from '../../../src/services/tasks.ts';
import { createClaimService } from '../../../src/services/claims.ts';
import { claimCommandTerminal, commandTerminalOfDispatch } from '../../../src/services/command-launch.ts';
import {
  createRecoveryService,
  type RecoveryService,
  type ResumeResult,
} from '../../../src/services/recovery.ts';
import {
  commandNotExecutedScreen,
  FakeClock,
  orcaCallFailed,
  READY_SCREEN,
  recordCalls,
  TerminalSettlementOrca,
} from '../command-launch/testing.ts';
import type { EnvFactsPort } from '../../../src/services/ports.ts';
import { createFakeHost, expectGovError, sampleSpec, FakeJj, type FakeHost } from '../claims/testing.ts';

const COMMAND = 'ckim --model k3.1-pro --effort high';

/** workspaceAdd 可注入一次结果不确定；workspaceList 返回摆放的清单。 */
class ListableJj extends FakeJj {
  failNextAddUncertain = false;
  listed: Array<{ readonly name: string; readonly path: string }> = [];

  override async workspaceAdd(input: { readonly name: string; readonly path: string; readonly rev?: string }): Promise<{ ok: true; name: string; path: string; opIds: string[] }> {
    if (this.failNextAddUncertain) {
      this.failNextAddUncertain = false;
      throw new GovError('E_TIMEOUT', '剧本注入的 workspace add 超时（结果不确定）');
    }
    return super.workspaceAdd(input);
  }

  async workspaceList(): Promise<{ ok: true; workspaces: Array<{ name: string; path: string }> }> {
    return { ok: true, workspaces: this.listed };
  }
}

interface Harness {
  readonly host: FakeHost;
  readonly orca: TerminalSettlementOrca;
  readonly jj: ListableJj;
  readonly claims: ReturnType<typeof createClaimService>;
  readonly recovery: (extra?: RecoveryOptions) => RecoveryService;
}

interface RecoveryOptions {
  readonly envFacts?: EnvFactsPort;
  /** 换一个 Orca 端口，例如包了调用记录的。 */
  readonly orca?: TerminalSettlementOrca;
  readonly commandRequestBudgetMs?: number;
  /** 等就绪的时限。缺省 200 毫秒；要造「等待被请求上限截短」时得让配置的时限比截短后的长。 */
  readonly commandReadyTimeoutMs?: number;
}

/** 真实迁移库加认领假件；Orca 用带终端方法和结算动词的假件，步骤时限放宽到能等出超时。 */
function harness(): Harness {
  const host = createFakeHost({ stepTimeoutMs: 200 });
  const orca = new TerminalSettlementOrca();
  const jj = new ListableJj();
  const deps = { db: host.db, config: host.config, orca, jj, env: host.env, trustProvision: host.trust.provision, stepTimeoutMs: host.deps.stepTimeoutMs };
  return {
    host,
    orca,
    jj,
    claims: createClaimService({ ...deps, commandReadyTimeoutMs: 200 }),
    // jj/env 以窄假件直连（spec-gate-and-channels.test.ts 同一做法）：本套测试的恢复路径
    // 只用得到 workspaceAdd、workspaceList、workspaceForget 和 create、destroy、setWritable。
    recovery: (extra = {}) =>
      createRecoveryService({
        ...deps,
        jj: jj as never,
        env: host.env as never,
        commandReadyTimeoutMs: 200,
        ...(extra.envFacts !== undefined ? { envFacts: extra.envFacts } : {}),
        ...(extra.orca !== undefined ? { orca: extra.orca } : {}),
        ...(extra.commandRequestBudgetMs !== undefined ? { commandRequestBudgetMs: extra.commandRequestBudgetMs } : {}),
        ...(extra.commandReadyTimeoutMs !== undefined ? { commandReadyTimeoutMs: extra.commandReadyTimeoutMs } : {}),
      }),
  };
}

function spec(taskId: string): Record<string, unknown> {
  return { ...sampleSpec({ taskId }), agentPolicy: { executor: { agent: 'claude', command: COMMAND }, reviewer: 'claude' } };
}

/** 按调用先后记下结算和关终端的日志，配一个用它建服务的 recovery。 */
function traced(h: Harness): { readonly log: string[]; readonly recovery: () => RecoveryService } {
  const log: string[] = [];
  const orca = recordCalls(h.orca, ['terminalRead', 'terminalClose', 'workerShow', 'workerStop', 'workerRelease'], log);
  return { log, recovery: () => h.recovery({ orca }) };
}

/** 让服务层按一个可以往前拨的时钟算请求剩余时间。 */
function useClock(t: TestContext, h: Harness, clock: FakeClock): void {
  t.mock.method(Date, 'now', () => clock.now);
  h.orca.terminals.clock = clock;
}

async function declare(h: Harness, taskId: string): Promise<void> {
  await declareTask({ db: h.host.db, config: h.host.config, orca: h.orca }, { spec: spec(taskId), session: 'cap-decl' });
}

/** 把任务铺成「工作区那一步结果不确定、认领 UNCERTAIN、任务 DECLARED」，并把查明面摆成工作区已存在。 */
async function toResumePoint(h: Harness, taskId: string): Promise<{ claimId: string; wsPath: string }> {
  await declare(h, taskId);
  h.jj.failNextAddUncertain = true;
  await expectGovError(h.claims.claim('cap-coord', { taskId }), 'E_CLAIM_UNCERTAIN');
  const claimId = String(h.host.db.prepare('SELECT claim_id FROM claims WHERE task_id = ?').get(taskId)?.claim_id);
  const wsPath = `${h.host.config.repos[0]?.hostPath ?? ''}/.gov-workspaces/gt-${taskId}-recovered`;
  h.jj.listed = [{ name: `gt-${taskId}-recovered`, path: wsPath }];
  // 查明面每次都会按任务列一遍派工；清单为零时会等三次、每次一秒。摆一个已停的派工进去，
  // 免得每条用例白等三秒；它不存活，不影响分类。
  h.orca.listedWorkers = [{ dispatchId: `disp-known-${taskId}`, taskId: orcaTaskId(h, taskId), state: 'stopped' }];
  return { claimId, wsPath };
}

function orcaTaskId(h: Harness, taskId: string): string {
  return String(h.host.db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(taskId)?.orca_task_id);
}

type Verified = Extract<ResumeResult, { readonly action: 'verify-external' }>;
type Disposition = Exclude<ResumeResult, { readonly action: 'verify-external' }>;

function operationIdOf(h: Harness, requestId: string): string {
  const operationId = String(h.host.db.prepare('SELECT operation_id FROM operations WHERE request_id = ?').get(requestId)?.operation_id);
  assert.ok(operationId !== undefined && operationId !== '', `步骤账本里应有 ${requestId}`);
  return operationId;
}

/** 对一步做一次查明（verify-external），回执之后处置时引用它。 */
async function verify(h: Harness, requestId: string, options: RecoveryOptions = {}): Promise<{ operationId: string; verified: Verified }> {
  const operationId = operationIdOf(h, requestId);
  const verified = (await h.recovery(options).operationResume({ operationId, action: 'verify-external', session: 'cap-op' })) as Verified;
  return { operationId, verified };
}

/** 引用一次查明回执做处置（confirm-done 或 mark-failed-retryable）。 */
async function dispose(
  h: Harness,
  checked: { operationId: string; verified: Verified },
  action: 'confirm-done' | 'mark-failed-retryable',
  options: RecoveryOptions = {},
): Promise<Disposition> {
  const result = await h
    .recovery(options)
    .operationResume({ operationId: checked.operationId, action, session: 'cap-op', verificationRef: checked.verified.verificationId });
  assert.ok(result.action === action, `处置动作应是 ${action}`);
  return result;
}

async function resumeOperation(
  h: Harness,
  requestId: string,
  action: 'confirm-done' | 'mark-failed-retryable',
  options: RecoveryOptions = {},
): Promise<Disposition> {
  return dispose(h, await verify(h, requestId, options), action, options);
}

function claimCount(h: Harness, taskId: string): number {
  return Number(h.host.db.prepare('SELECT COUNT(*) AS c FROM claims WHERE task_id = ?').get(taskId)?.c);
}

function currentClaimId(h: Harness, taskId: string): string | null {
  const value = h.host.db.prepare('SELECT current_claim_id FROM tasks WHERE task_id = ?').get(taskId)?.current_claim_id;
  return value === null || value === undefined ? null : String(value);
}

function taskStatusOf(h: Harness, taskId: string): string {
  return String(h.host.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status);
}

/** 这个任务里类型为 type 的事件的载荷，按先后排。 */
function eventsOf(h: Harness, taskId: string, type: string): Record<string, unknown>[] {
  return h.host.db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC')
    .all(taskId, type)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
}

/** 让建容器这一步每次都用掉 elapsedMs 的请求时间。 */
function slowEnvCreate(t: TestContext, h: Harness, clock: FakeClock, elapsedMs: number): void {
  const create = h.host.env.create.bind(h.host.env);
  t.mock.method(h.host.env, 'create', async (input: Parameters<typeof create>[0]) => {
    clock.advance(elapsedMs);
    return create(input);
  });
}

function claimStatus(h: Harness, claimId: string): string {
  return String(h.host.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claimId)?.status);
}

function attemptsOf(h: Harness, taskId: string, claimId: string): Record<string, unknown>[] {
  return h.host.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'claim_worker_start'")
    .all(taskId)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>)
    .filter((payload) => payload['claimId'] === claimId);
}

/** 没有终端方法的端口：在带终端的假件外面挡掉那三个方法，模拟只实现了结算端口的装配。 */
function withoutTerminalMethods<T extends object>(orca: T): T {
  return new Proxy(orca, {
    get(target, property, receiver) {
      return property === 'terminalCreate' || property === 'terminalRead' || property === 'terminalClose'
        ? undefined
        : (Reflect.get(target, property, receiver) as unknown);
    },
  });
}

// ---------------------------------------------------------------------------
// mid-prepare 续跑
// ---------------------------------------------------------------------------

test('续跑走命令路线：在已查明的工作区里开终端、等就绪，把派工挂到终端上', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-resume';
  const { claimId, wsPath } = await toResumePoint(h, taskId);
  h.orca.terminals.screens = [[], READY_SCREEN];

  const result = await resumeOperation(h, `claim:${claimId}:workspace`, 'confirm-done');

  assert.ok(result.action === 'confirm-done');
  assert.equal(h.orca.agentCatalog.calls, 0, '命令路线不核对安装名单');
  assert.deepEqual(h.orca.terminals.createCalls, [{ worktree: `path:${wsPath}`, title: `gov executor ${taskId}`, command: COMMAND }]);
  assert.equal(h.orca.terminalStarts.length, 1);
  assert.equal(h.orca.terminalStarts[0]?.terminal, 'term-1');
  assert.equal(h.orca.terminalStarts[0]?.worktree, `path:${wsPath}`);
  assert.equal(h.orca.workerStartCalls[0]?.agent, undefined, '不带 agent');
  assert.deepEqual(h.orca.terminals.closeCalls, []);
  assert.equal(claimStatus(h, claimId), 'ACTIVE');
  assert.deepEqual(claimCommandTerminal(h.host.db, claimId), { handle: 'term-1', closed: false });
  assert.equal(
    String(h.host.db.prepare('SELECT terminal_handle FROM claims WHERE claim_id = ?').get(claimId)?.terminal_handle),
    'term-1',
  );
  const attempt = attemptsOf(h, taskId, claimId).at(-1);
  assert.equal(attempt?.['command'], COMMAND);
  assert.equal(attempt?.['launchTerminal'], 'term-1');
  assert.equal(attempt?.['agent'], 'claude');
  // 续跑账本的键带 :resume:序号。
  const stages = h.host.db
    .prepare('SELECT request_id, status FROM operations WHERE request_id LIKE ? OR request_id LIKE ?')
    .all(`claim:${claimId}:terminal-%`, `claim:${claimId}:agent-ready%`)
    .map((row) => `${String(row.request_id).slice(`claim:${claimId}:`.length)}=${String(row.status)}`)
    .sort();
  assert.deepEqual(stages, ['agent-ready:resume:1=CONFIRMED', 'terminal-create:resume:1=CONFIRMED']);
});

test('续跑：等就绪期间任务被取消，关终端，不挂派工，认领保持 UNCERTAIN', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-resume-cancelled';
  const { claimId } = await toResumePoint(h, taskId);
  h.orca.terminals.screens = [[], READY_SCREEN];
  h.orca.terminals.afterRead = (call) => {
    if (call === 1) {
      applyTaskTransition(h.host.db, taskId, 'cancel', { actor: 'cap-op', payload: { reason: '测试：等就绪期间取消' } });
    }
  };

  await expectGovError(resumeOperation(h, `claim:${claimId}:workspace`, 'confirm-done'), 'E_RECOVERY_STATE_INVALID', '不可续跑准备');

  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assert.equal(h.orca.terminalStarts.length, 0, '没有挂派工');
  assert.equal(claimStatus(h, claimId), 'UNCERTAIN');
  assert.equal(h.host.env.setWritableCalls.length, 0, '没有切可写');
  assert.deepEqual(claimCommandTerminal(h.host.db, claimId), { handle: 'term-1', closed: true });
  assert.equal(attemptsOf(h, taskId, claimId).length, 0, '状态变了不算启动失败，不记尝试');
});

test('续跑：等就绪期间另一路处置了同一个操作，同样停下', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-resume-disposed';
  const { claimId } = await toResumePoint(h, taskId);
  h.orca.terminals.screens = [[], READY_SCREEN];
  const requestId = `claim:${claimId}:workspace`;
  h.orca.terminals.afterRead = (call) => {
    if (call === 1) {
      // 另一路把这个操作标记成失败（mark-failed 的处置记录）。
      const operationId = String(h.host.db.prepare('SELECT operation_id FROM operations WHERE request_id = ?').get(requestId)?.operation_id);
      h.host.db
        .prepare('INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(
          taskId,
          'recovery_marked_failed_retryable',
          'cap-op-2',
          JSON.stringify({ operationId, requestId: 'x', category: 'claim-workspace', summary: {} }),
          'hash',
          new Date().toISOString(),
        );
    }
  };

  await expectGovError(resumeOperation(h, requestId, 'confirm-done'), 'E_RECOVERY_STATE_INVALID', '操作已被另一路处置');

  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assert.equal(h.orca.terminalStarts.length, 0);
  assert.equal(h.host.env.setWritableCalls.length, 0);
  assert.deepEqual(claimCommandTerminal(h.host.db, claimId), { handle: 'term-1', closed: true });
});

test('续跑：命令没有被执行，关终端，认领保持 UNCERTAIN、资源保留', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-resume-not-executed';
  const { claimId } = await toResumePoint(h, taskId);
  h.orca.terminals.screens = [commandNotExecutedScreen(COMMAND)];

  await expectGovError(resumeOperation(h, `claim:${claimId}:workspace`, 'confirm-done'), 'E_CLAIM_PREP_FAILED', '续跑的命令路线启动失败(阶段 agent_ready，已查明资源保留，认领保持 UNCERTAIN 转人工)');

  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assert.equal(claimStatus(h, claimId), 'UNCERTAIN');
  assert.equal(h.host.env.destroyCalls.length, 0, '已查明的资源保留');
  assert.equal(String(h.host.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status), 'DECLARED');
  const attempt = attemptsOf(h, taskId, claimId).at(-1);
  assert.equal(attempt?.['failedStage'], 'agent_ready');
  assert.equal(attempt?.['command'], COMMAND);
});

test('续跑：开终端这一步结果不确定，认领保持 UNCERTAIN；终端这一步只能标记失败，之后回收已查明的资源', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-resume-create-hang';
  const { claimId } = await toResumePoint(h, taskId);
  h.orca.terminals.createHang = true;

  await expectGovError(resumeOperation(h, `claim:${claimId}:workspace`, 'confirm-done'), 'E_CLAIM_UNCERTAIN', '续跑的命令路线启动失败(阶段 terminal_create');

  assert.equal(claimStatus(h, claimId), 'UNCERTAIN');
  assert.deepEqual(h.orca.terminals.closeCalls, [], '没有拿到句柄，没有终端可关');
  const terminalOp = `claim:${claimId}:terminal-create:resume:1`;
  assert.equal(String(h.host.db.prepare('SELECT status FROM operations WHERE request_id = ?').get(terminalOp)?.status), 'UNCERTAIN');

  const checked = await verify(h, terminalOp);
  assert.equal(checked.verified.category, 'claim-terminal');
  assert.equal(checked.verified.classification, 'EXTERNAL_ABSENT');
  assert.ok(checked.verified.reason.includes('gov 查不到终端本身在不在'), checked.verified.reason);
  assert.ok(checked.verified.reason.includes('标记失败之前'), checked.verified.reason);
  // 没有句柄就没有能确认完成的事实：同一张查明回执只能用来标记失败。
  await expectGovError(dispose(h, checked, 'confirm-done'), 'E_RECOVERY_UNVERIFIED', '不可 confirm-done');

  const marked = await dispose(h, checked, 'mark-failed-retryable');
  assert.equal(claimStatus(h, claimId), 'FENCED');
  assert.deepEqual(h.orca.terminals.closeCalls, [], '没有拿到句柄，标记失败时也没有终端可关');
  assert.deepEqual((marked.summary as { cleanupErrors?: unknown }).cleanupErrors, []);
  // 续跑时建的工作区和容器也要回收：它们只在续跑账本里有记录，认领行还没记下工作区。
  assert.equal(h.host.env.createCalls.length, 1, '续跑时建过容器');
  assert.equal(h.host.env.destroyCalls.length, 1, '续跑时建的容器随标记失败回收');
  assert.equal(h.jj.workspaceForgetCalls.length, 1, '续跑时登记的工作区已注销');
  assert.equal(
    String(h.host.db.prepare('SELECT cleanup_status FROM workspaces').get()?.cleanup_status),
    'released',
  );
});

/**
 * 把任务铺成「建容器那一步结果不确定、认领 UNCERTAIN」。工作区行这时已经写入，续跑之后
 * 再失败时，标记失败能找到它，连同容器一起回收。
 */
async function toResumePointAtEnv(h: Harness, taskId: string): Promise<{ claimId: string; wsPath: string }> {
  await declare(h, taskId);
  h.host.env.failNextCreate = new GovError('E_TIMEOUT', '剧本注入的 env create 超时（结果不确定）');
  await expectGovError(h.claims.claim('cap-coord', { taskId }), 'E_CLAIM_UNCERTAIN');
  const claimId = String(h.host.db.prepare('SELECT claim_id FROM claims WHERE task_id = ?').get(taskId)?.claim_id);
  const wsPath = String(h.host.db.prepare('SELECT host_path FROM workspaces').get()?.host_path);
  h.orca.listedWorkers = [{ dispatchId: `disp-known-${taskId}`, taskId: orcaTaskId(h, taskId), state: 'stopped' }];
  return { claimId, wsPath };
}

/** 查明面的容器事实：按挂载面找得到续跑要用的那个容器。 */
const ENV_FOUND: EnvFactsPort = {
  exists: async () => true,
  findByWorkspace: async () => 'env-1',
};

test('续跑时终端没能关掉：人关掉它之后标记失败，gov 回收容器和工作区，并按账本再关一次终端', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-resume-then-mark-failed';
  const { claimId, wsPath } = await toResumePointAtEnv(h, taskId);
  const order: string[] = [];
  const env = h.host.env;
  const originalDestroy = env.destroy.bind(env);
  env.destroy = async (envId: string) => {
    order.push('destroy');
    return originalDestroy(envId);
  };
  const originalForget = h.jj.workspaceForget.bind(h.jj);
  h.jj.workspaceForget = async (name: string) => {
    order.push('workspaceForget');
    return originalForget(name);
  };
  const terminals = h.orca.terminals;
  const originalClose = terminals.terminalClose.bind(terminals);
  terminals.terminalClose = async (terminal: string) => {
    order.push('terminalClose');
    return originalClose(terminal);
  };
  h.orca.terminals.screens = [commandNotExecutedScreen(COMMAND)];
  h.orca.terminals.closeError = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');
  const envOp = `claim:${claimId}:env`;
  const envOperationId = operationIdOf(h, envOp);
  const envVerified = (await h.recovery({ envFacts: ENV_FOUND }).operationResume({
    operationId: envOperationId,
    action: 'verify-external',
    session: 'cap-op',
  })) as Verified;
  assert.equal(envVerified.classification, 'EXTERNAL_DONE');

  await expectGovError(
    h.recovery({ envFacts: ENV_FOUND }).operationResume({
      operationId: envOperationId,
      action: 'confirm-done',
      session: 'cap-op',
      verificationRef: envVerified.verificationId,
    }),
    'E_CLAIM_UNCERTAIN',
    '关终端 term-1 失败',
  );

  assert.equal(h.orca.terminals.createCalls[0]?.worktree, `path:${wsPath}`, '续跑在同一个工作区里开终端');
  assert.equal(claimStatus(h, claimId), 'UNCERTAIN');
  // 人在 Orca 里把终端关掉之后，对没关掉的那一单标记失败。记录从这一刻起算，前面那次是
  // 启动时没关掉的尝试。
  h.orca.terminals.closeError = null;
  const orderBeforeMarkFailed = order.length;
  const checked = await verify(h, `claim:${claimId}:terminal-close:resume:1`);
  assert.equal(checked.verified.category, 'claim-terminal');
  assert.equal(checked.verified.classification, 'EXTERNAL_ABSENT');
  const marked = await dispose(h, checked, 'mark-failed-retryable');

  assert.equal(claimStatus(h, claimId), 'FENCED');
  assert.deepEqual(order.slice(orderBeforeMarkFailed), ['destroy', 'workspaceForget', 'terminalClose'], '先回收容器和工作区，最后按账本关终端');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1', 'term-1'], '启动时没关掉，标记失败时又关了一次');
  assert.deepEqual((marked.summary as { cleanupErrors?: unknown }).cleanupErrors, []);
  assert.deepEqual(claimCommandTerminal(h.host.db, claimId), { handle: 'term-1', closed: true });
  assert.equal(String(h.host.db.prepare('SELECT status FROM operations WHERE request_id = ?').get(`claim:${claimId}:terminal-cleanup`)?.status), 'CONFIRMED');
});

test('续跑：终端没能关掉，认领保持 UNCERTAIN，那一单留着可以标记失败', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-resume-close-failed';
  const { claimId } = await toResumePoint(h, taskId);
  h.orca.terminals.screens = [commandNotExecutedScreen(COMMAND)];
  h.orca.terminals.closeError = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');

  const err = await expectGovError(resumeOperation(h, `claim:${claimId}:workspace`, 'confirm-done'), 'E_CLAIM_UNCERTAIN');

  assert.ok(err.message.includes('关终端 term-1 失败'), err.message);
  assert.equal(claimStatus(h, claimId), 'UNCERTAIN');
  assert.equal(h.host.env.destroyCalls.length, 0);
  assert.equal(String(h.host.db.prepare('SELECT status FROM operations WHERE request_id = ?').get(`claim:${claimId}:terminal-close:resume:1`)?.status), 'UNCERTAIN');
});

test('续跑：挂派工确定失败，先关终端；结果不确定时终端不关', async (t) => {
  const failed = harness();
  t.after(() => failed.host.dispose());
  const failedId = 'gt-rec-cmd-resume-attach-failed';
  const failedClaim = await toResumePoint(failed, failedId);
  failed.orca.terminals.screens = [READY_SCREEN];
  failed.orca.script.push({ kind: 'throw' });
  const err = await expectGovError(resumeOperation(failed, `claim:${failedClaim.claimId}:workspace`, 'confirm-done'), 'E_CLAIM_PREP_FAILED', '续跑失败(阶段 worker_start');
  assert.ok(err.message.includes('剧本注入的确定失败'), err.message);
  assert.deepEqual(failed.orca.terminals.closeCalls, ['term-1']);
  assert.equal(claimStatus(failed, failedClaim.claimId), 'UNCERTAIN');
  assert.equal(failed.host.env.setWritableCalls.length, 0);

  const uncertain = harness();
  t.after(() => uncertain.host.dispose());
  const uncertainId = 'gt-rec-cmd-resume-attach-uncertain';
  const uncertainClaim = await toResumePoint(uncertain, uncertainId);
  uncertain.orca.terminals.screens = [READY_SCREEN];
  uncertain.orca.script.push({ kind: 'exec-timeout' });
  await expectGovError(resumeOperation(uncertain, `claim:${uncertainClaim.claimId}:workspace`, 'confirm-done'), 'E_CLAIM_UNCERTAIN');
  assert.deepEqual(uncertain.orca.terminals.closeCalls, [], '派工可能已经挂上去，终端不关');
  assert.equal(claimStatus(uncertain, uncertainClaim.claimId), 'UNCERTAIN');
  assert.deepEqual(claimCommandTerminal(uncertain.host.db, uncertainClaim.claimId), { handle: 'term-1', closed: false });
});

test('续跑：请求时间不够时不记启动尝试，认领保持 UNCERTAIN、资源保留', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-resume-budget';
  const { claimId } = await toResumePoint(h, taskId);
  const clock = new FakeClock();
  useClock(t, h, clock);
  h.orca.terminals.screens = [READY_SCREEN];
  // 续跑里建容器这一步用掉 12 秒：到等就绪的最晚时刻只剩 5 秒，放不下开终端和等待（要 6 秒）。
  slowEnvCreate(t, h, clock, 12_000);

  const err = await expectGovError(resumeOperation(h, `claim:${claimId}:workspace`, 'confirm-done'), 'E_CLAIM_PREP_FAILED', '请求剩余时间不够，没有开终端');

  assert.ok(err.message.includes('不计入启动尝试次数'), err.message);
  assert.equal(h.orca.terminals.createCalls.length, 0, '没有开终端');
  assert.equal(attemptsOf(h, taskId, claimId).length, 0, '不记启动尝试');
  assert.equal(claimStatus(h, claimId), 'UNCERTAIN');
  assert.equal(h.host.env.destroyCalls.length, 0, '已查明的资源保留');
});

test('续跑：等到最后没有就绪而等待时间比配置的时限短，记一次启动尝试，信息只报数，事件记下等待和开终端之前用掉的时间', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-resume-truncated';
  const clock = new FakeClock();
  useClock(t, h, clock);
  const { claimId } = await toResumePoint(h, taskId);
  // 每次读画面过 9 秒，画面一直不是就绪的。续跑里建容器用掉 9 秒：到等就绪的最晚时刻还剩 8 秒。
  h.orca.terminals.screens = [['➜  gt-probe git:(gt-probe)']];
  h.orca.terminals.readMs = 9_000;
  slowEnvCreate(t, h, clock, 9_000);
  // 配置的时限用 60 秒（生产的数），8 秒才是这次实际等了的。
  const options: RecoveryOptions = { commandReadyTimeoutMs: 60_000 };

  const err = await expectGovError(
    resumeOperation(h, `claim:${claimId}:workspace`, 'confirm-done', options),
    'E_CLAIM_PREP_FAILED',
    '命令没有在 8 秒内启动一个 agent',
  );

  assert.ok(err.message.includes('这次等了 8 秒，配置的时限是 60 秒；本次请求的上限是 30 秒，开终端之前用掉了 9 秒'), err.message);
  assert.ok(!err.message.includes('是因为'), err.message);
  assert.equal(h.orca.terminals.screenReads.length, 1, '读一次就过了最晚时刻');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assert.equal(claimStatus(h, claimId), 'UNCERTAIN');
  assert.equal(h.host.env.destroyCalls.length, 0, '已查明的资源保留');
  const attempt = attemptsOf(h, taskId, claimId).at(-1);
  assert.equal(attempt?.['failedStage'], 'agent_ready');
  assert.equal(attempt?.['readyWaitTruncated'], true);
  assert.equal(attempt?.['readyWaitMs'], 8_000);
  assert.equal(attempt?.['readyTimeoutMs'], 60_000);
  assert.equal(attempt?.['beforeOpenMs'], 9_000, '开终端之前用掉的时间也记在事件里');
});

test('续跑：端口没有终端方法，在修复工作区行、建环境之前拒绝', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-resume-no-port';
  const { claimId } = await toResumePoint(h, taskId);
  const requestId = `claim:${claimId}:workspace`;
  const operationId = String(h.host.db.prepare('SELECT operation_id FROM operations WHERE request_id = ?').get(requestId)?.operation_id);
  const rec = createRecoveryService({
    db: h.host.db,
    config: h.host.config,
    orca: withoutTerminalMethods(h.orca),
    // 与 harness 里的直连相同：只用得到 workspaceList。
    jj: h.jj as never,
    env: h.host.env as never,
    trustProvision: h.host.trust.provision,
    stepTimeoutMs: h.host.deps.stepTimeoutMs,
  });
  const verified = (await rec.operationResume({ operationId, action: 'verify-external', session: 'cap-op' })) as Verified;

  await expectGovError(
    rec.operationResume({ operationId, action: 'confirm-done', session: 'cap-op', verificationRef: verified.verificationId }),
    'E_RUNTIME_UNSUPPORTED',
    '没有开终端、读画面、关终端的方法',
  );

  assert.equal(h.host.env.createCalls.length, 0, '没有建环境');
  assert.equal(claimStatus(h, claimId), 'UNCERTAIN');
  assert.equal(h.orca.terminals.createCalls.length, 0);
});

// ---------------------------------------------------------------------------
// 换发认领
// ---------------------------------------------------------------------------

/** 铺到 ACTIVE：执行者第一次认领就走命令路线。返回旧认领号和旧终端。 */
async function toActive(h: Harness, taskId: string): Promise<{ claimId: string; dispatchId: string }> {  await declare(h, taskId);
  h.orca.terminals.screens = [READY_SCREEN];
  const claim = await h.claims.claim('cap-coord', { taskId });
  await h.claims.accept({ taskId, claimId: claim.claimId, tokenClaimId: claim.claimId, session: 'cap-exec' });
  return { claimId: claim.claimId, dispatchId: claim.dispatchId };
}

test('换发认领走命令路线：新认领在它自己的工作区里开终端、等就绪，把派工挂到终端上', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace';
  const old = await toActive(h, taskId);

  const result = await h.recovery().replaceExecutor({ taskId, session: 'cap-op' });

  assert.notEqual(result.newClaimId, old.claimId);
  assert.equal(result.claimStatus, 'ACTIVE');
  assert.equal(claimStatus(h, old.claimId), 'FENCED');
  assert.equal(h.orca.agentCatalog.calls, 0, '命令路线不核对安装名单');
  assert.equal(h.orca.terminals.createCalls.length, 2, '第一次认领一个终端，换发又一个');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1'], '旧终端在结算旧派工时关掉，新终端挂着新派工');
  assert.equal(h.orca.terminalStarts.length, 2);
  assert.equal(h.orca.terminalStarts[1]?.terminal, 'term-2');
  assert.equal(h.orca.terminalStarts[1]?.retryOf, undefined, '不向 Orca 传 retryOf');
  assert.equal(h.orca.workerStartCalls[1]?.retryOf, undefined, '--agent 路线的参数里也没有');
  assert.equal(result.retryOf, old.dispatchId, '返回值记着重派关系');
  assert.equal(attemptOf(h, taskId, result.newClaimId)?.['retryOf'], old.dispatchId, '事件记着重派关系');
  assert.notEqual(h.orca.terminals.createCalls[1]?.worktree, h.orca.terminals.createCalls[0]?.worktree, '新认领有它自己的工作区');
  assert.equal(h.orca.terminals.createCalls[1]?.title, `gov executor ${taskId}`);
  assert.deepEqual(claimCommandTerminal(h.host.db, result.newClaimId), { handle: 'term-2', closed: false });
  assert.equal(claimCommandTerminal(h.host.db, old.claimId)?.handle, 'term-1');
  const attempt = attemptsOf(h, taskId, result.newClaimId).at(-1);
  assert.equal(attempt?.['launchTerminal'], 'term-2');
  assert.equal(attempt?.['command'], COMMAND);
});

function attemptOf(h: Harness, taskId: string, claimId: string): Record<string, unknown> | undefined {
  return attemptsOf(h, taskId, claimId).at(-1);
}

/** 铺到 ACTIVE：执行者走 --agent 路线，任务书的执行者不写启动命令。 */
async function toActiveAgentRoute(h: Harness, taskId: string): Promise<{ claimId: string; dispatchId: string }> {
  await declareTask(
    { db: h.host.db, config: h.host.config, orca: h.orca },
    { spec: { ...sampleSpec({ taskId }), agentPolicy: { executor: 'opencode', reviewer: 'claude' } }, session: 'cap-decl' },
  );
  const claim = await h.claims.claim('cap-coord', { taskId });
  await h.claims.accept({ taskId, claimId: claim.claimId, tokenClaimId: claim.claimId, session: 'cap-exec' });
  return { claimId: claim.claimId, dispatchId: claim.dispatchId };
}

test('换发：旧派工挂在 gov 开的终端上、执行者还在运行，也能换发；先关终端，再停派工', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-settle-order';
  const old = await toActive(h, taskId);
  assert.equal(h.orca.workerStates.get(old.dispatchId), 'ready', '执行者还在运行');
  const { log, recovery } = traced(h);

  const result = await recovery().replaceExecutor({ taskId, session: 'cap-op' });

  // Orca 停不掉挂在 gov 开的终端上的派工，关掉终端它才结束。所以不判活，先关终端。
  assert.ok(log.indexOf('terminalClose:term-1') >= 0, log.join(' → '));
  assert.ok(log.indexOf('terminalClose:term-1') < log.indexOf(`workerShow:${old.dispatchId}`), `先关终端，再看派工确实不活了: ${log.join(' → ')}`);
  assert.ok(log.indexOf(`workerShow:${old.dispatchId}`) < log.indexOf(`workerStop:${old.dispatchId}`), log.join(' → '));
  assert.equal(result.settlement?.via, 'terminal');
  assert.equal(result.settlement?.state, 'failed');
  assert.equal(result.settlement?.alreadySettled, true);
  assert.equal(h.orca.workerStates.get(old.dispatchId), 'failed');
  const settled = h.host.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'recovery_dispatch_settled'")
    .all(taskId)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
  assert.deepEqual(settled, [{ dispatchId: old.dispatchId, state: 'failed', alreadySettled: true, processAction: 'none', via: 'terminal' }]);
  assert.deepEqual(
    h.host.db
      .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'recovery_command_terminal_closed'")
      .all(taskId)
      .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>),
    [{ terminal: 'term-1', dispatchId: old.dispatchId, claimId: old.claimId, closedBy: 'settle' }],
    '事件里记着这次是结算时关掉的'
  );
  assert.deepEqual(h.orca.workerReleaseCalls, [], '释放留给任务收尾时的派工项，和 --agent 路线一样');
});

test('换发：旧派工的终端关不掉时停在原地，旧认领不动，可以重试', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-close-old-failed';
  const old = await toActive(h, taskId);
  h.orca.terminals.closeErrorNext = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');
  const { log, recovery } = traced(h);

  const err = await expectGovError(recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_RECOVERY_STATE_INVALID', '终端没有关掉');

  assert.ok(err.message.includes('term-1'), err.message);
  assert.ok(err.message.includes('runtime_down'), err.message);
  assert.ok(log.every((entry) => !entry.startsWith('workerStop:')), `不去停一个停不掉的派工: ${log.join(' → ')}`);
  assert.equal(claimStatus(h, old.claimId), 'ACTIVE', '旧认领没动');
  assert.equal(String(h.host.db.prepare('SELECT current_claim_id FROM tasks WHERE task_id = ?').get(taskId)?.current_claim_id), old.claimId);
  assert.equal(Number(h.host.db.prepare('SELECT COUNT(*) AS c FROM claims WHERE task_id = ?').get(taskId)?.c), 1, '没有新认领');
  assert.equal(String(h.host.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status), 'ACTIVE');
  assert.equal(h.orca.terminals.createCalls.length, 1, '没有开新终端');

  // Orca 恢复之后重试：这时关得掉，换发照常完成。
  const result = await recovery().replaceExecutor({ taskId, session: 'cap-op' });
  assert.equal(result.claimStatus, 'ACTIVE');
  assert.equal(claimStatus(h, old.claimId), 'FENCED');
});

test('换发：终端关掉之后 Orca 仍显示派工存活时拒绝，不改任何状态', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-still-alive';
  const old = await toActive(h, taskId);
  const originalClose = h.orca.terminalClose.bind(h.orca);
  h.orca.terminalClose = async (terminal: string) => {
    const closed = await originalClose(terminal);
    h.orca.workerStates.set(old.dispatchId, 'running');
    return closed;
  };

  await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_RECOVERY_WRITER_ALIVE', '仍显示派工存活');

  assert.equal(claimStatus(h, old.claimId), 'ACTIVE');
  assert.deepEqual(h.orca.workerStopCalls, [], '没有去停');
  assert.equal(h.orca.terminals.createCalls.length, 1);
});

test('换发：请求时间不够，没有开终端：新认领回滚，不记启动尝试', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-budget-before-open';
  const old = await toActive(h, taskId);
  const clock = new FakeClock();
  useClock(t, h, clock);
  h.orca.terminals.screens = [READY_SCREEN];
  // 结算旧派工时关终端用掉 12 秒（实测 2.5 秒，这里放慢），建新认领的容器又用掉 2 秒。
  h.orca.terminals.closeMs = 12_000;
  const create = h.host.env.create.bind(h.host.env);
  let slowed = false;
  t.mock.method(h.host.env, 'create', async (input: Parameters<typeof create>[0]) => {
    if (!slowed) {
      slowed = true;
      clock.advance(2_000);
    }
    return create(input);
  });
  const attemptsBefore = h.host.db.prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'claim_worker_start'").get(taskId)?.c;

  const err = await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_CLAIM_PREP_FAILED', '请求剩余时间不够，没有开终端');

  assert.ok(err.message.includes('不计入启动尝试次数'), err.message);
  assert.ok(err.message.includes('换发的命令路线启动失败(阶段 request_budget，已回滚)'), err.message);
  assert.equal(h.orca.terminals.createCalls.length, 1, '没有开新终端');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1'], '旧终端在结算旧派工时已经关掉');
  assert.equal(claimCount(h, taskId), 1, '新认领行已回滚');
  assert.equal(
    Number(h.host.db.prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'claim_worker_start'").get(taskId)?.c),
    Number(attemptsBefore),
    '不记启动尝试',
  );
  assert.equal(h.host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason, null);
  // 旧认领已经隔离，任务停在没有执行者的状态上。错误信息写明恢复办法。
  assert.equal(claimStatus(h, old.claimId), 'FENCED');
  assert.equal(taskStatusOf(h, taskId), 'ACTIVE');
  assert.ok(err.message.includes('旧认领已经隔离，任务现在没有执行者'), err.message);
  assert.ok(err.message.includes('再调用一次换发，或者取消任务'), err.message);
});

test('换发：挂派工之前请求时间不够：不挂派工，关终端，回滚新认领，不记启动尝试', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-budget-before-attach';
  const old = await toActive(h, taskId);
  const clock = new FakeClock();
  useClock(t, h, clock);
  h.orca.terminals.screens = [READY_SCREEN];
  // 结算旧派工、建资源用掉 11 秒，等就绪又用掉 6.5 秒：请求还剩 12.5 秒，少于挂派工的预留 13 秒。
  // 开终端之前到最晚时刻还剩 6 秒，放得下开终端和最少的等待，所以终端开得出来。
  h.orca.terminals.closeMs = 11_000;
  h.orca.terminals.readMs = 6_500;
  const attemptsBefore = h.host.db.prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'claim_worker_start'").get(taskId)?.c;

  const err = await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_CLAIM_PREP_FAILED', '请求剩余时间不够，没有挂派工');

  assert.ok(err.message.includes('不计入启动尝试次数'), err.message);
  assert.ok(err.message.includes('换发没有做，新认领已回滚'), err.message);
  assert.ok(err.message.includes('再调用一次换发，或者取消任务'), err.message);
  assert.equal(h.orca.terminals.createCalls.length, 2, '新终端开过');
  assert.equal(h.orca.terminalStarts.length, 1, '没有给新认领挂派工');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1', 'term-2'], '新终端关掉');
  assert.equal(claimCount(h, taskId), 1, '新认领行已回滚');
  assert.equal(
    Number(h.host.db.prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'claim_worker_start'").get(taskId)?.c),
    Number(attemptsBefore),
    '不记启动尝试',
  );
});

test('换发走 DECLARED 分支（嵌套认领）：计时从进入换发开始算', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-declared-budget';
  const old = await toActive(h, taskId);
  // 任务在 DECLARED、当前认领带着派工：直接改任务状态来铺（状态机里没有 ACTIVE 到 DECLARED 的边）。
  h.host.db.prepare("UPDATE tasks SET status = 'DECLARED' WHERE task_id = ?").run(taskId);
  const clock = new FakeClock();
  useClock(t, h, clock);
  h.orca.terminals.screens = [READY_SCREEN];
  // 结算旧派工时关终端用掉 14 秒。嵌套的认领如果从自己入口重新计时，就会以为请求时间还充裕。
  h.orca.terminals.closeMs = 14_000;

  const err = await expectGovError(
    h.recovery().replaceExecutor({ taskId, session: 'cap-op' }),
    'E_CLAIM_PREP_FAILED',
    '命令路线没有启动(阶段 request_budget，已回滚，可重认领)',
  );

  assert.ok(err.message.includes('请求剩余时间不够，没有开终端'), err.message);
  assert.equal(h.orca.terminals.createCalls.length, 1, '没有开新终端');
  assert.equal(claimCount(h, taskId), 1, '新认领已回滚，只剩旧认领那一行');
  assert.equal(claimStatus(h, old.claimId), 'FENCED');
  assert.equal(taskStatusOf(h, taskId), 'DECLARED');
  // 任务停在 DECLARED、当前认领已隔离、名下没有活着的认领：再调用一次换发，入口放行，接着换发。
  h.orca.terminals.closeMs = 0;
  h.orca.terminals.screens = [READY_SCREEN];
  const retried = await h.recovery().replaceExecutor({ taskId, session: 'cap-op' });

  assert.equal(retried.taskStatus, 'DECLARED');
  assert.equal(retried.retryOf, old.dispatchId, '重派关系仍指向旧认领的派工号');
  assert.equal(retried.settlement, null, '旧派工在上一次换发里结算过了');
  assert.equal(currentClaimId(h, taskId), retried.newClaimId);
  assert.deepEqual(h.orca.workerStopCalls, [old.dispatchId], '旧派工只结算过一次');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1'], '旧终端只关过一次');
  assert.equal(h.orca.terminals.createCalls.length, 2, '这一次开了新终端');
});

test('换发走 DECLARED 分支：嵌套的认领确定失败时，错误信息也写明恢复办法', async (t) => {
  // 评审第三轮次要 4：恢复办法原来只包着就地建新认领的那一个分支；任务在 DECLARED 时走的是嵌套
  // 调用认领，不经过它。
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-declared-recovery';
  const old = await toActive(h, taskId);
  h.host.db.prepare("UPDATE tasks SET status = 'DECLARED' WHERE task_id = ?").run(taskId);
  // 嵌套的认领开终端失败（工作区选择器不被 Orca 认），认领回滚。
  h.orca.terminals.createError = orcaCallFailed('terminal create', 'Orca 报错 (terminal create): selector_not_found');

  const err = await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_CLAIM_PREP_FAILED', '开终端失败');

  assert.ok(err.message.includes('旧认领已经隔离，任务现在没有执行者'), err.message);
  assert.ok(err.message.includes('恢复办法有两个：直接调用 claim（带原来的 retryOf），或者取消任务'), err.message);
  assert.equal(claimStatus(h, old.claimId), 'FENCED');
  assert.equal(claimCount(h, taskId), 1, '嵌套的认领已经回滚，名下没有活着的认领');
  assert.equal(taskStatusOf(h, taskId), 'DECLARED');

  // 写明的办法走得通：直接认领。
  h.orca.terminals.createError = null;
  h.orca.terminals.screens = [READY_SCREEN];
  const recovered = await h.claims.claim('cap-coord', { taskId, retryOf: old.dispatchId });
  assert.equal(recovered.status, 'DISPATCHED');
  assert.equal(currentClaimId(h, taskId), recovered.claimId);
});

test('换发：等就绪期间任务被取消，关终端、回滚新认领', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-cancelled';
  const old = await toActive(h, taskId);
  h.orca.terminals.screens = [[], READY_SCREEN];
  h.orca.terminals.afterRead = () => {
    if (h.orca.terminals.createCalls.length === 2) {
      applyTaskTransition(h.host.db, taskId, 'cancel', { actor: 'cap-op', payload: { reason: '测试：换发时等就绪期间取消' } });
    }
  };

  await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_RECOVERY_STATE_INVALID', '等待执行者就绪期间状态变了');

  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1', 'term-2'], '旧终端在结算时关掉，新认领的终端也关掉');
  assert.equal(h.orca.terminalStarts.length, 1, '新认领没有挂派工');
  assert.equal(Number(h.host.db.prepare('SELECT COUNT(*) AS c FROM claims WHERE task_id = ?').get(taskId)?.c), 1, '新认领行已删除');
  assert.equal(claimStatus(h, old.claimId), 'FENCED', '旧认领已经 FENCE，这是换发路径原有的行为');
  assert.equal(h.host.env.destroyCalls.length, 1, '新认领的容器已销毁');
});

test('换发：等就绪期间任务被取消、终端又关不掉，新认领置 UNCERTAIN，不回滚', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-cancelled-close-failed';
  const old = await toActive(h, taskId);
  h.orca.terminals.screens = [[], READY_SCREEN];
  h.orca.terminals.afterRead = () => {
    // 旧终端在结算旧派工时已经关掉了；这里让新认领的终端关不掉。
    if (h.orca.terminals.createCalls.length === 2) {
      h.orca.terminals.closeErrorNext = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');
      applyTaskTransition(h.host.db, taskId, 'cancel', { actor: 'cap-op', payload: { reason: '测试：换发时等就绪期间取消' } });
    }
  };

  const err = await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_CLAIM_UNCERTAIN', '又没能关掉');

  assert.ok(err.message.includes('term-2'), err.message);
  assert.ok(err.message.includes('等待执行者就绪期间状态变了'), err.message);
  const newClaimId = String(
    h.host.db.prepare("SELECT claim_id FROM claims WHERE task_id = ? AND status = 'UNCERTAIN'").get(taskId)?.claim_id,
  );
  assert.ok(newClaimId !== '', '新认领留着，没有回滚');
  assert.equal(h.orca.terminalStarts.length, 1, '新认领没有挂派工');
  assert.equal(h.host.env.destroyCalls.length, 0, '新认领的容器保留');
  assert.equal(
    String(h.host.db.prepare('SELECT status FROM operations WHERE request_id = ?').get(`claim:${newClaimId}:terminal-close`)?.status),
    'UNCERTAIN',
    '没关掉的那一单留着，人关掉终端之后可以对它标记失败',
  );
  assert.equal(claimStatus(h, old.claimId), 'FENCED');
});

test('换发：开终端结果不确定，新认领置 UNCERTAIN，资源保留', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-create-hang';
  const old = await toActive(h, taskId);
  h.orca.terminals.createHang = true;

  const err = await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_CLAIM_UNCERTAIN', '换发的命令路线启动结果不确定(阶段 terminal_create)');

  assert.ok(err.message.includes('新认领'), err.message);
  const newClaimId = String(
    h.host.db.prepare('SELECT claim_id FROM claims WHERE task_id = ? AND claim_id <> ?').get(taskId, old.claimId)?.claim_id,
  );
  assert.equal(claimStatus(h, newClaimId), 'UNCERTAIN');
  assert.equal(h.host.env.destroyCalls.length, 0, '新认领的资源保留');
  assert.equal(String(h.host.db.prepare('SELECT status FROM operations WHERE request_id = ?').get(`claim:${newClaimId}:terminal-create`)?.status), 'UNCERTAIN');
  assert.equal(claimStatus(h, old.claimId), 'FENCED');
});

test('换发：命令没有被执行，关终端、回滚新认领', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-not-executed';
  const old = await toActive(h, taskId);
  h.orca.terminals.screens = [commandNotExecutedScreen(COMMAND)];

  const err = await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_CLAIM_PREP_FAILED', '换发的命令路线启动失败(阶段 agent_ready，已回滚)');

  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1', 'term-2']);
  assert.equal(claimCount(h, taskId), 1);
  assert.equal(h.host.env.destroyCalls.length, 1);
  assert.equal(claimStatus(h, old.claimId), 'FENCED');
  // 旧认领已经隔离、新认领回滚：任务没有执行者。错误信息写明恢复办法。
  assert.equal(currentClaimId(h, taskId), old.claimId);
  assert.ok(err.message.includes('旧认领已经隔离，任务现在没有执行者'), err.message);
  assert.ok(err.message.includes('再调用一次换发，或者取消任务'), err.message);

  // 再换发一次：入口按「当前认领已隔离、名下没有活着的认领」放行，不结算，直接建新认领。
  h.orca.terminals.screens = [READY_SCREEN];
  const retried = await h.recovery().replaceExecutor({ taskId, session: 'cap-op' });

  assert.equal(retried.claimStatus, 'ACTIVE');
  assert.notEqual(retried.newClaimId, old.claimId);
  assert.equal(retried.retryOf, old.dispatchId, '返回值里的重派关系仍指向旧认领的派工号');
  assert.equal(retried.settlement, null, '旧派工在上一次换发里结算过了，这一次不结算');
  assert.equal(currentClaimId(h, taskId), retried.newClaimId);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1', 'term-2'], '旧终端不再关一次');
  assert.deepEqual(h.orca.workerStopCalls, [old.dispatchId], '旧派工只结算过一次');
  assert.equal(h.orca.terminals.createCalls.length, 3, '给新认领又开了一个终端');
  assert.equal(h.orca.terminalStarts.at(-1)?.retryOf, undefined, '重派仍然不向 Orca 传 retryOf');
  assert.equal(attemptOf(h, taskId, retried.newClaimId)?.['retryOf'], old.dispatchId, '事件记着重派关系');
  const released = eventsOf(h, taskId, 'claim_released').filter((event) => event['claimId'] === old.claimId);
  assert.equal(released.length, 2, '两次换发各记一条旧认领的 released 事件');
  assert.equal(released[0]?.['continuedAfterFailure'], undefined);
  assert.equal(released[1]?.['continuedAfterFailure'], true, '第二次是接着上一次失败的换发');
});

test('换发（--agent 路线）：隔离旧认领之后新执行者启动失败，任务没有执行者；再换发一次成功', async (t) => {
  // 这是原有的缺陷：换发先隔离旧认领、再建新认领，后一半失败时任务停在「没有执行者，也不能再
  // 换发」上。入口放宽之后两条路线都能再换发一次。
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-agent-replace-retry';
  const old = await toActiveAgentRoute(h, taskId);
  assert.equal(h.orca.terminals.createCalls.length, 0, '执行者走 --agent 路线');
  // 新执行者的 worker-start 确定失败。这时旧认领已经隔离，新认领回滚。剧本按第几次调用取：
  // 第一次是认领，第二次才是换发。
  h.orca.script.push({ kind: 'ready' }, { kind: 'throw' });

  const err = await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_CLAIM_PREP_FAILED', '换发 worker 启动失败(已回滚)');

  assert.ok(err.message.includes('旧认领已经隔离，任务现在没有执行者'), err.message);
  assert.ok(err.message.includes('再调用一次换发，或者取消任务'), err.message);
  assert.equal(claimStatus(h, old.claimId), 'FENCED');
  assert.equal(claimCount(h, taskId), 1, '新认领行已回滚');
  assert.equal(currentClaimId(h, taskId), old.claimId);
  assert.equal(taskStatusOf(h, taskId), 'ACTIVE');
  assert.equal(h.orca.workerStartCalls.length, 2, '除了认领那一次，只有换发里失败的那一次调用');

  const retried = await h.recovery().replaceExecutor({ taskId, session: 'cap-op' });

  assert.equal(retried.claimStatus, 'ACTIVE');
  assert.notEqual(retried.newClaimId, old.claimId);
  assert.equal(retried.retryOf, old.dispatchId, '重派关系仍指向旧认领的派工号');
  assert.equal(retried.settlement, null, '旧派工在上一次换发里结算过了，这一次不结算');
  assert.equal(currentClaimId(h, taskId), retried.newClaimId);
  assert.deepEqual(h.orca.workerStopCalls, [old.dispatchId], '旧派工只结算过一次');
  assert.equal(h.orca.workerStartCalls.at(-1)?.retryOf, old.dispatchId, '--agent 路线照旧向 Orca 传 retryOf');
  assert.equal(h.orca.workerStartCalls.length, 3, '再换发一次只多一次调用');
});

test('换发（--agent 路线）：新执行者启动后回执是失败，「已回滚，可再次替换」这句话现在是对的', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-agent-replace-receipt-failed';
  const old = await toActiveAgentRoute(h, taskId);
  h.orca.script.push({ kind: 'ready' }, { kind: 'receipt-failed', failedStage: 'worktree_create' });

  const err = await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_CLAIM_PREP_FAILED', '换发 worker 启动失败(state=failed');

  assert.ok(err.message.includes('已回滚，可再次替换'), err.message);
  assert.ok(err.message.includes('再调用一次换发，或者取消任务'), err.message);
  assert.equal(claimStatus(h, old.claimId), 'FENCED');

  const retried = await h.recovery().replaceExecutor({ taskId, session: 'cap-op' });
  assert.equal(retried.retryOf, old.dispatchId);
  assert.equal(currentClaimId(h, taskId), retried.newClaimId);
});

test('换发：新认领置了 UNCERTAIN 之后，任务名下还有活着的认领，再换发照旧拒绝', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-refused-live-claim';
  const old = await toActive(h, taskId);
  h.orca.terminals.screens = [commandNotExecutedScreen(COMMAND)];
  // 新认领的终端关不掉：新认领置 UNCERTAIN，资源保留，交人工。
  h.orca.terminals.afterRead = () => {
    if (h.orca.terminals.createCalls.length === 2) {
      h.orca.terminals.closeError = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');
    }
  };

  const err = await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_CLAIM_UNCERTAIN', '新认领置 UNCERTAIN 转人工');

  // 这种失败不加「再调用一次换发」：名下有活着的认领，换发进不去，要先在恢复面处置它。
  assert.ok(!err.message.includes('再调用一次换发'), err.message);
  assert.equal(claimStatus(h, old.claimId), 'FENCED');
  const newClaimId = String(
    h.host.db.prepare("SELECT claim_id FROM claims WHERE task_id = ? AND status = 'UNCERTAIN'").get(taskId)?.claim_id,
  );
  assert.ok(newClaimId !== '', '新认领留着');

  const refused = await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_RECOVERY_STATE_INVALID', '名下还有活着的认领');

  assert.ok(refused.message.includes(`${newClaimId}(UNCERTAIN)`), refused.message);
  assert.equal(h.orca.terminals.createCalls.length, 2, '被拒绝的换发没有开终端');
});

test('换发：当前认领已隔离、名下另有一个准备中的认领时，照旧拒绝', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-refused-preparing-claim';
  const old = await toActive(h, taskId);
  h.orca.terminals.screens = [commandNotExecutedScreen(COMMAND)];
  await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_CLAIM_PREP_FAILED', '换发的命令路线启动失败');
  // 另一路正在给同一个任务建认领（准备中）。
  h.host.db
    .prepare("INSERT INTO claims (claim_id, task_id, status, created_at, updated_at) VALUES ('gcl_other_preparing', ?, 'PREPARING', ?, ?)")
    .run(taskId, new Date().toISOString(), new Date().toISOString());
  assert.equal(claimStatus(h, old.claimId), 'FENCED');

  const refused = await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_RECOVERY_STATE_INVALID', '名下还有活着的认领');

  assert.ok(refused.message.includes('gcl_other_preparing(PREPARING)'), refused.message);
});

test('换发：等就绪连续超时，到上限时错误信息只列出那几次各等了多久', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-truncated-exhausted';
  await toActive(h, taskId);
  const clock = new FakeClock();
  useClock(t, h, clock);
  h.orca.terminals.screens = [['➜  gt-probe git:(gt-probe)']];
  // 每次读画面过 9 秒，画面一直不是就绪的。结算旧派工时关终端用掉 8 秒：到最晚时刻还剩 9 秒。
  h.orca.terminals.readMs = 9_000;
  h.orca.terminals.closeMs = 8_000;
  const options: RecoveryOptions = { commandReadyTimeoutMs: 60_000 };

  const first = await expectGovError(h.recovery(options).replaceExecutor({ taskId, session: 'cap-op' }), 'E_CLAIM_PREP_FAILED', '命令没有在 9 秒内启动一个 agent');

  // 第一次换发开终端之前用掉 8 秒（结算旧派工时关终端）。
  assert.ok(first.message.includes('这次等了 9 秒，配置的时限是 60 秒；本次请求的上限是 30 秒，开终端之前用掉了 8 秒'), first.message);
  assert.ok(first.message.includes('再调用一次换发，或者取消任务'), first.message);
  assert.equal(eventsOf(h, taskId, 'claim_worker_start').at(-1)?.['readyWaitTruncated'], true, '超时记一次启动尝试，事件里记下等待的时间和开终端之前用掉的时间');
  assert.equal(eventsOf(h, taskId, 'claim_worker_start').at(-1)?.['beforeOpenMs'], 8_000);

  // 旧认领已隔离、名下没有活着的认领：第二次换发进得去。这一次不用结算，到最晚时刻有 17 秒，
  // 等满 17 秒还是没有就绪（一次读画面过 20 秒）。
  h.orca.terminals.readMs = 20_000;
  const second = await expectGovError(h.recovery(options).replaceExecutor({ taskId, session: 'cap-op' }), 'E_CLAIM_PREP_FAILED', '命令没有在 17 秒内启动一个 agent');
  // 第二次不用结算，开终端之前没有用掉时间。
  assert.ok(second.message.includes('这次等了 17 秒，配置的时限是 60 秒；本次请求的上限是 30 秒，开终端之前用掉了 0 秒'), second.message);
  assert.equal(eventsOf(h, taskId, 'claim_worker_start').at(-1)?.['beforeOpenMs'], 0);

  // 第三次：启动尝试到了上限。错误信息只列出那两次各等了多久，不断言原因。
  const exhausted = await expectGovError(h.recovery(options).replaceExecutor({ taskId, session: 'cap-op' }), 'E_CLAIM_RETRY_EXHAUSTED', '同任务 worker 启动尝试已达上限 3');

  assert.ok(exhausted.message.includes('其中 2 次等就绪各等了 9 秒、17 秒'), exhausted.message);
  assert.ok(!exhausted.message.includes('不能判断'), exhausted.message);
  assert.ok(exhausted.message.includes('再调用换发也会被拒：取消任务，或者人工处理'), exhausted.message);
  const attempts = eventsOf(h, taskId, 'claim_worker_start');
  assert.equal(attempts.length, 3, '第一次认领 1 次，两次截短后超时各 1 次');
  assert.deepEqual(
    attempts.map((attempt) => attempt['readyWaitTruncated'] ?? false),
    [false, true, true],
  );
  assert.equal(h.orca.terminals.createCalls.length, 3, '被上限拒绝的这一次没有开终端');
});

test('换发：新认领的终端没能关掉，新认领置 UNCERTAIN', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-close-failed';
  const old = await toActive(h, taskId);
  h.orca.terminals.screens = [commandNotExecutedScreen(COMMAND)];
  // 旧终端在结算旧派工时关得掉；这里让新认领的终端关不掉。
  h.orca.terminals.afterRead = () => {
    if (h.orca.terminals.createCalls.length === 2) {
      h.orca.terminals.closeError = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');
    }
  };

  const err = await expectGovError(h.recovery().replaceExecutor({ taskId, session: 'cap-op' }), 'E_CLAIM_UNCERTAIN', '关终端 term-2 失败');

  assert.ok(err.message.includes('term-2'), err.message);
  const newClaimId = String(
    h.host.db.prepare("SELECT claim_id FROM claims WHERE task_id = ? AND status = 'UNCERTAIN'").get(taskId)?.claim_id,
  );
  assert.ok(newClaimId !== '', '新认领留着');
  assert.equal(claimStatus(h, newClaimId), 'UNCERTAIN');
  assert.equal(h.host.env.destroyCalls.length, 0, '新认领的资源保留');
  assert.equal(String(h.host.db.prepare('SELECT status FROM operations WHERE request_id = ?').get(`claim:${newClaimId}:terminal-close`)?.status), 'UNCERTAIN');
});

test('换发：端口没有终端方法，在结算旧派工、FENCE 旧认领之前拒绝', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-replace-no-port';
  const old = await toActive(h, taskId);
  const rec = createRecoveryService({
    db: h.host.db,
    config: h.host.config,
    orca: withoutTerminalMethods(h.orca),
    // 与 harness 里的直连相同：只用得到 workspaceAdd 等几个动词。
    jj: h.jj as never,
    env: h.host.env as never,
    trustProvision: h.host.trust.provision,
    stepTimeoutMs: h.host.deps.stepTimeoutMs,
  });

  await expectGovError(rec.replaceExecutor({ taskId, session: 'cap-op' }), 'E_RUNTIME_UNSUPPORTED', '没有开终端、读画面、关终端的方法');

  assert.equal(claimStatus(h, old.claimId), 'ACTIVE', '旧认领没动');
  assert.deepEqual(h.orca.workerStopCalls, [], '旧派工没停');
  assert.equal(String(h.host.db.prepare('SELECT current_claim_id FROM tasks WHERE task_id = ?').get(taskId)?.current_claim_id), old.claimId);
  assert.equal(h.orca.terminals.createCalls.length, 1);
});

// ---------------------------------------------------------------------------
// 标记失败后回收准备期资源
// ---------------------------------------------------------------------------

/** 挂派工这一步超时：认领 UNCERTAIN，终端开着，worker-start 那一单可以标记失败。 */
async function toUncertainAtWorkerStart(h: Harness, taskId: string): Promise<string> {
  await declare(h, taskId);
  h.orca.terminals.screens = [READY_SCREEN];
  h.orca.script.push({ kind: 'exec-timeout' });
  await expectGovError(h.claims.claim('cap-coord', { taskId }), 'E_CLAIM_UNCERTAIN');
  return String(h.host.db.prepare('SELECT claim_id FROM claims WHERE task_id = ?').get(taskId)?.claim_id);
}

test('标记失败后回收准备期资源：回收完之后，按步骤账本关掉命令路线的终端', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-mark-failed';
  const claimId = await toUncertainAtWorkerStart(h, taskId);
  assert.deepEqual(claimCommandTerminal(h.host.db, claimId), { handle: 'term-1', closed: false });
  const order: string[] = [];
  const env = h.host.env;
  const originalDestroy = env.destroy.bind(env);
  env.destroy = async (envId: string) => {
    order.push('destroy');
    return originalDestroy(envId);
  };
  const terminals = h.orca.terminals;
  const originalClose = terminals.terminalClose.bind(terminals);
  terminals.terminalClose = async (terminal: string) => {
    order.push('terminalClose');
    return originalClose(terminal);
  };

  const marked = await resumeOperation(h, `claim:${claimId}:worker-start`, 'mark-failed-retryable');

  assert.ok(marked.action === 'mark-failed-retryable');
  assert.equal(claimStatus(h, claimId), 'FENCED');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1'], '没有派工，查明面也确认了，终端关掉');
  assert.deepEqual(order, ['destroy', 'terminalClose'], '先回收准备期资源，最后关终端');
  assert.equal(h.jj.workspaceForgetCalls.length, 1, '工作区已注销');
  assert.deepEqual((marked.summary as { cleanupErrors?: unknown }).cleanupErrors, []);
  assert.deepEqual(claimCommandTerminal(h.host.db, claimId), { handle: 'term-1', closed: true }, '账本里记着已经关掉');
  assert.equal(String(h.host.db.prepare('SELECT status FROM operations WHERE request_id = ?').get(`claim:${claimId}:terminal-cleanup`)?.status), 'CONFIRMED');
});

test('标记失败：派工挂在 gov 开的终端上时，先关终端，再停派工，再释放', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-mark-failed-settle-order';
  const active = await toActive(h, taskId);
  assert.equal(h.orca.workerStates.get(active.dispatchId), 'ready', '执行者还在运行');
  // 认领带着派工进入结果不确定：把认领置 UNCERTAIN，并把终端这一步的一单摆成结果不确定。
  applyClaimTransition(h.host.db, active.claimId, 'UNCERTAIN');
  const requestId = `claim:${active.claimId}:agent-ready`;
  h.host.db.prepare('UPDATE operations SET status = ? WHERE request_id = ?').run('UNCERTAIN', requestId);
  const { log, recovery } = traced(h);

  const checked = await verify(h, requestId);
  assert.equal(checked.verified.category, 'claim-terminal', '等就绪这一步也归终端类');
  assert.equal(checked.verified.classification, 'EXTERNAL_ABSENT', '账本里有终端句柄，执行者还活着也允许标记失败');
  assert.ok(checked.verified.reason.includes('term-1'), checked.verified.reason);
  const marked = await recovery().operationResume({
    operationId: checked.operationId,
    action: 'mark-failed-retryable',
    session: 'cap-op',
    verificationRef: checked.verified.verificationId,
  });
  assert.ok(marked.action === 'mark-failed-retryable');

  assert.equal(claimStatus(h, active.claimId), 'FENCED');
  assert.ok(log.indexOf('terminalClose:term-1') < log.indexOf(`workerStop:${active.dispatchId}`), `先关终端再停派工: ${log.join(' → ')}`);
  assert.ok(log.indexOf(`workerStop:${active.dispatchId}`) < log.indexOf(`workerRelease:${active.dispatchId}`), `先停派工再释放: ${log.join(' → ')}`);
  assert.deepEqual((marked.summary as { settlement?: unknown }).settlement, {
    dispatchId: active.dispatchId,
    state: 'failed',
    alreadySettled: true,
    processAction: 'none',
    via: 'terminal',
  });
  assert.equal(h.orca.workerStates.get(active.dispatchId), 'failed');
  assert.deepEqual((marked.summary as { cleanupErrors?: unknown }).cleanupErrors, []);
});

test('标记失败：终端关不掉时不停派工、不改任何状态，下次还能标记失败', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-mark-failed-close-failed';
  const active = await toActive(h, taskId);
  applyClaimTransition(h.host.db, active.claimId, 'UNCERTAIN');
  const requestId = `claim:${active.claimId}:agent-ready`;
  h.host.db.prepare('UPDATE operations SET status = ? WHERE request_id = ?').run('UNCERTAIN', requestId);
  h.orca.terminals.closeErrorNext = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');
  const { log, recovery } = traced(h);
  const checked = await verify(h, requestId);

  const err = await expectGovError(
    recovery().operationResume({ operationId: checked.operationId, action: 'mark-failed-retryable', session: 'cap-op', verificationRef: checked.verified.verificationId }),
    'E_RECOVERY_STATE_INVALID',
    '终端没有关掉',
  );

  assert.ok(err.message.includes('term-1'), err.message);
  assert.ok(log.every((entry) => !entry.startsWith('workerStop:')), `不去停一个停不掉的派工: ${log.join(' → ')}`);
  assert.equal(claimStatus(h, active.claimId), 'UNCERTAIN', '没有处置');
  assert.equal(h.host.env.destroyCalls.length, 0);

  // 终端关得掉了：同一个查明回执再标记失败一次，照常完成。关终端这一步没有记进步骤账本，
  // 所以不会被「同一个键只能开一张单」挡住。
  h.orca.terminals.closeErrorNext = null;
  const marked = await recovery().operationResume({
    operationId: checked.operationId,
    action: 'mark-failed-retryable',
    session: 'cap-op',
    verificationRef: checked.verified.verificationId,
  });
  assert.ok(marked.action === 'mark-failed-retryable');
  assert.equal(claimStatus(h, active.claimId), 'FENCED');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1', 'term-1'], '第一次没关掉，第二次关掉');
});

test('标记失败：释放派工失败不挡住，留给任务收尾时的派工项', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-mark-failed-release-failed';
  const active = await toActive(h, taskId);
  applyClaimTransition(h.host.db, active.claimId, 'UNCERTAIN');
  const requestId = `claim:${active.claimId}:agent-ready`;
  h.host.db.prepare('UPDATE operations SET status = ? WHERE request_id = ?').run('UNCERTAIN', requestId);
  h.orca.failNextRelease = orcaCallFailed('worker-release', 'Orca 报错 (worker-release): runtime_down');

  const marked = await resumeOperation(h, requestId, 'mark-failed-retryable');

  assert.equal(claimStatus(h, active.claimId), 'FENCED');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1'], '终端在结算派工时已经关掉，执行者不会留着');
  assert.deepEqual(h.orca.workerStopCalls, [active.dispatchId]);
  assert.deepEqual(h.orca.workerReleaseCalls, [active.dispatchId], '释放试过一次');
  // 不阻断：认领照样 FENCED。释放失败记进返回的错误里，留给任务收尾时的派工项再拦。
  const errors = (marked.summary as { cleanupErrors?: unknown }).cleanupErrors;
  assert.ok(Array.isArray(errors) && errors.length === 1, `记下释放失败: ${JSON.stringify(errors)}`);
  assert.ok(String((errors as string[])[0]).includes(`派工 ${active.dispatchId} 释放失败`), String((errors as string[])[0]));
  assert.ok(String((errors as string[])[0]).includes('runtime_down'), String((errors as string[])[0]));
  assert.ok(String((errors as string[])[0]).includes('留给任务收尾时的派工项再拦'), String((errors as string[])[0]));
});

test('标记失败：释放的回执不是那几种时记进错误，不阻断，和收尾的派工项同一个判断', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-mark-failed-release-receipt-odd';
  const active = await toActive(h, taskId);
  applyClaimTransition(h.host.db, active.claimId, 'UNCERTAIN');
  const requestId = `claim:${active.claimId}:agent-ready`;
  h.host.db.prepare('UPDATE operations SET status = ? WHERE request_id = ?').run('UNCERTAIN', requestId);
  // Orca 回了 retained 却没有带原因：不算释放完成。
  h.orca.workerRelease = async (dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> => {
    h.orca.workerReleaseCalls.push(dispatch);
    return { ok: true, raw: { dispatchId: dispatch, state: 'retained', processAction: 'none' } };
  };

  const marked = await resumeOperation(h, requestId, 'mark-failed-retryable');

  assert.equal(claimStatus(h, active.claimId), 'FENCED', '不阻断');
  assert.deepEqual(h.orca.workerReleaseCalls, [active.dispatchId]);
  const errors = (marked.summary as { cleanupErrors?: unknown }).cleanupErrors;
  assert.ok(Array.isArray(errors) && errors.length === 1, `记下回执不对: ${JSON.stringify(errors)}`);
  assert.ok(String((errors as string[])[0]).includes(`派工 ${active.dispatchId} 没有释放完成: 释放回执是 retained，不是`), String((errors as string[])[0]));
  assert.ok(String((errors as string[])[0]).includes('留给任务收尾时的派工项再拦'), String((errors as string[])[0]));
});

test('标记失败：终端在结算之前已经退出，事件里记 alreadyExited，已经结算的派工不会被改成失败', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-mark-failed-already-exited';
  const active = await toActive(h, taskId);
  applyClaimTransition(h.host.db, active.claimId, 'UNCERTAIN');
  const requestId = `claim:${active.claimId}:agent-ready`;
  h.host.db.prepare('UPDATE operations SET status = ? WHERE request_id = ?').run('UNCERTAIN', requestId);
  // 执行者做完回报了，终端也已经被关掉。
  h.orca.workerStates.set(active.dispatchId, 'succeeded');
  h.orca.terminals.markExited('term-1');

  const marked = await resumeOperation(h, requestId, 'mark-failed-retryable');

  assert.equal(claimStatus(h, active.claimId), 'FENCED');
  assert.deepEqual(h.orca.terminals.closeCalls, [], '已经退出的终端不再关');
  assert.equal(h.orca.workerStates.get(active.dispatchId), 'succeeded');
  assert.deepEqual((marked.summary as { settlement?: unknown }).settlement, {
    dispatchId: active.dispatchId,
    state: 'succeeded',
    alreadySettled: true,
    processAction: 'none',
    via: 'terminal',
  });
  assert.deepEqual(eventsOf(h, taskId, 'recovery_command_terminal_closed'), [
    { terminal: 'term-1', dispatchId: active.dispatchId, claimId: active.claimId, alreadyExited: true },
  ]);
  assert.deepEqual((marked.summary as { cleanupErrors?: unknown }).cleanupErrors, []);
});

test('终端这一步的查明：账本里没有终端句柄时，任务名下有存活的派工就不能标记失败', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-terminal-live-no-handle';
  // 开终端这一步结果不确定：没有拿到句柄，gov 查不到终端，也不能关它。
  await declare(h, taskId);
  h.orca.terminals.createHang = true;
  await expectGovError(h.claims.claim('cap-coord', { taskId }), 'E_CLAIM_UNCERTAIN');
  const claimId = String(h.host.db.prepare('SELECT claim_id FROM claims WHERE task_id = ?').get(taskId)?.claim_id);
  h.orca.listedWorkers = [{ dispatchId: 'disp-live-1', taskId: orcaTaskId(h, taskId), state: 'running' }];

  const checked = await verify(h, `claim:${claimId}:terminal-create`);

  assert.equal(checked.verified.category, 'claim-terminal');
  assert.equal(checked.verified.classification, 'EXTERNAL_UNKNOWN');
  assert.ok(checked.verified.reason.includes('仍存活'), checked.verified.reason);
  await expectGovError(dispose(h, checked, 'mark-failed-retryable'), 'E_RECOVERY_UNVERIFIED', '不可 mark-failed-retryable');
  assert.equal(claimStatus(h, claimId), 'UNCERTAIN', '没有处置');
  assert.deepEqual(h.orca.terminals.closeCalls, []);

  // 没有存活的派工时可以标记失败，原因里提醒人先在 Orca 里确认终端已经关掉。
  h.orca.listedWorkers = [{ dispatchId: 'disp-live-1', taskId: orcaTaskId(h, taskId), state: 'stopped' }];
  const calm = await verify(h, `claim:${claimId}:terminal-create`);
  assert.equal(calm.verified.classification, 'EXTERNAL_ABSENT');
  assert.ok(calm.verified.reason.includes('gov 查不到终端本身在不在'), calm.verified.reason);
});

test('查找挂在 gov 开的终端上的派工：认领的看步骤账本，终端关掉了也照样找得到', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-cmd-terminal-of-dispatch';
  const active = await toActive(h, taskId);
  assert.deepEqual(commandTerminalOfDispatch(h.host.db, taskId, active.dispatchId), {
    handle: 'term-1',
    owner: { kind: 'claim', claimId: active.claimId },
  });
  assert.equal(commandTerminalOfDispatch(h.host.db, taskId, 'disp_never_seen'), null);
});

// ---------------------------------------------------------------------------
// 不写启动命令的认领走同一条回收路径
// ---------------------------------------------------------------------------

test('不写启动命令的认领：从 workspace 段续跑之后又被标记失败，续跑时建的工作区和容器也回收', async (t) => {
  const h = harness();
  t.after(() => h.host.dispose());
  const taskId = 'gt-rec-agent-resume-then-mark-failed';
  await declareTask(
    { db: h.host.db, config: h.host.config, orca: h.orca },
    { spec: { ...sampleSpec({ taskId }), agentPolicy: { executor: 'opencode', reviewer: 'claude' } }, session: 'cap-decl' },
  );
  // 第一次认领：建工作区那一步结果不确定。外部其实已经建好了。
  h.jj.failNextAddUncertain = true;
  await expectGovError(h.claims.claim('cap-coord', { taskId }), 'E_CLAIM_UNCERTAIN');
  const claimId = String(h.host.db.prepare('SELECT claim_id FROM claims WHERE task_id = ?').get(taskId)?.claim_id);
  const wsName = `gt-${taskId}-recovered`;
  const wsPath = `${h.host.config.repos[0]?.hostPath ?? ''}/.gov-workspaces/${wsName}`;
  fs.mkdirSync(wsPath, { recursive: true });
  fs.writeFileSync(path.join(wsPath, 'marker.txt'), 'x');
  h.jj.listed = [{ name: wsName, path: wsPath }];
  h.orca.listedWorkers = [{ dispatchId: `disp-known-${taskId}`, taskId: orcaTaskId(h, taskId), state: 'stopped' }];
  // 续跑：工作区行、容器都是续跑时建的；挂派工这一步结果不确定。
  h.orca.script.push({ kind: 'exec-timeout' });

  await expectGovError(resumeOperation(h, `claim:${claimId}:workspace`, 'confirm-done'), 'E_CLAIM_UNCERTAIN', '续跑结果不确定(阶段 worker_start)');

  assert.equal(h.orca.terminals.createCalls.length, 0, '不写启动命令，不开终端');
  assert.equal(h.host.env.createCalls.length, 1, '续跑时建了容器');
  assert.equal(String(h.host.db.prepare('SELECT workspace_id FROM claims WHERE claim_id = ?').get(claimId)?.workspace_id), 'null', '认领行还没记下工作区');
  assert.equal(fs.existsSync(path.join(wsPath, 'marker.txt')), true, '标记失败之前工作区目录还在');

  // 对续跑里挂派工那一单标记失败。认领行上没有工作区号，工作区行是按续跑账本里记的路径找回来的。
  // 查明面要确认任务名下没有派工：清单为零时它会等三次、每次一秒，所以这条用例要三秒。
  h.orca.listedWorkers = [];
  const marked = await resumeOperation(h, `claim:${claimId}:worker-start:resume:1`, 'mark-failed-retryable');

  assert.equal(claimStatus(h, claimId), 'FENCED');
  assert.deepEqual(h.host.env.destroyCalls, ['env-1'], '续跑时建的容器已销毁');
  assert.deepEqual(h.jj.workspaceForgetCalls, [wsName], '续跑时登记的工作区已注销');
  assert.equal(fs.existsSync(wsPath), false, '工作区目录已删除');
  const row = h.host.db.prepare('SELECT cleanup_status, env_status FROM workspaces').get();
  assert.equal(String(row?.cleanup_status), 'released', '工作区行记为已回收');
  assert.equal(row?.env_status ?? null, null, '容器确认销毁后 env_status 置空');
  assert.deepEqual((marked.summary as { cleanupErrors?: unknown }).cleanupErrors, []);
});
