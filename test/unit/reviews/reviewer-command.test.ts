/**
 * 评审者走命令路线（任务书 reviewer 写了 command）的单测（假端口，不启动任何 worker）：
 * - 走通：先给评审工作区预置信任，再开终端、等就绪，把派工挂到终端上；不核对安装名单；
 *   review_created 事件记下命令和终端句柄，收尾时按它关终端；
 * - 终端几步记成 review_command_terminal 事件，拿到句柄就落一行；
 * - 就绪之前确定失败：先关终端，再回收评审的工作区、容器、信任条目；停在安全确认上时说出
 *   信任预置写到了哪个文件；
 * - 结果不确定，或者终端没能关掉：评审资源不回收，交人工，信息里写明留下了什么；
 * - 等就绪期间任务状态变了、或者另一路已经建好同一提交的评审：关终端、回收这一路的资源；
 * - 候选评审者被拒换人时，先关被拒候选的终端，再停派工、释放派工，再给下一个候选开新的。
 *   派工挂在 gov 开的终端上，Orca 停不掉，所以是这个顺序；
 * - 评审者挂派工被 Orca 以 task_not_startable 拒绝时，信息写明原因；
 * - 请求时间不够：不给下一个候选开终端、不挂派工，按失败回收评审资源。按实测的几段，默认
 *   30 秒的请求里第一个候选被拒之后，第二个候选等不起；请求上限够宽时才换得成人；
 * - 端口没有终端方法时，在暂停开发环境之前拒绝；评审者不写命令时还是 --agent 路线。
 *
 * 假端口里派工和终端的关系照 2026-11-29 的实测：挂在 gov 开的终端上的派工，终端还开着时
 * worker-stop 以错误返回；关掉终端之后停派工回 alreadySettled，释放回 retained。
 */
import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import type { WorkerSettleReceipt, WorkerStartReceipt } from '../../../src/adapters/orca.ts';
import { applyTaskTransition } from '../../../src/state/task-machine.ts';
import { createReviewService, type ReviewService } from '../../../src/services/reviews.ts';
import { reviewCommandTerminal } from '../../../src/services/command-launch.ts';
import type { OrcaPort, OrcaTerminalPort, TrustProvision } from '../../../src/services/ports.ts';
import {
  commandNotExecutedScreen,
  ExternalDispatchSettlement,
  FakeClock,
  FakeTerminals,
  orcaCallFailed,
  orcaExecTimeout,
  orcaTaskNotStartable,
  READY_SCREEN,
  recordCalls,
  SAFETY_CHECK_SCREEN,
} from '../command-launch/testing.ts';
import {
  createReviewHost,
  DECLARER_SESSION,
  expectGovError,
  sampleReviewSpec,
  setupActiveTask,
  submitForReview,
  taskEvents,
  taskStatus,
  FakeReviewOrca,
  type ReviewHost,
} from './testing.ts';

const COMMAND = 'ckim --model k3.1-pro --effort high';

type TerminalCreateInput = { readonly worktree: string; readonly title: string; readonly command: string };
type TerminalReadInput = { readonly terminal: string; readonly limit?: number | undefined };

/**
 * 评审假件上加终端方法；挂终端的派工可以指定评审者身份、注入失败。派工挂在 gov 开的终端上
 * 时的停和释放照实测表现。
 */
class TerminalReviewOrca extends FakeReviewOrca implements OrcaTerminalPort {
  readonly terminals = new FakeTerminals();
  readonly terminalStarts: Array<{ readonly task: string; readonly worktree: string; readonly terminal: string }> = [];
  /** 挂终端的派工依次用的评审者身份；用完后是新身份，不命中禁任。 */
  readonly terminalIdentities: string[] = [];
  failTerminalStart: Error | null = null;
  /** 挂派工永远不返回，交给服务层的步骤时限判结果不确定。 */
  hangTerminalStart = false;
  /** 设了之后，挂派工成功一次让时钟前进 attachMs 毫秒。 */
  clock: FakeClock | null = null;
  attachMs = 0;
  private readonly settlement = new ExternalDispatchSettlement(this.terminals);

  get workerReleaseCalls(): string[] {
    return this.settlement.releaseCalls;
  }

  get failNextRelease(): Error | null {
    return this.settlement.failNextRelease;
  }

  set failNextRelease(error: Error | null) {
    this.settlement.failNextRelease = error;
  }

  terminalCreate(input: TerminalCreateInput): ReturnType<OrcaTerminalPort['terminalCreate']> {
    return this.terminals.terminalCreate(input);
  }

  terminalRead(input: TerminalReadInput): ReturnType<OrcaTerminalPort['terminalRead']> {
    return this.terminals.terminalRead(input);
  }

  override async workerStart(
    input: Parameters<OrcaPort['workerStart']>[0],
  ): Promise<{ ok: true; raw: WorkerStartReceipt & { sessionId?: string } }> {
    // 父类的入参类型不带 | undefined（exactOptionalPropertyTypes），这里按它重新拼一遍。
    const baseInput = {
      task: input.task,
      worktree: input.worktree,
      ...(input.agent !== undefined ? { agent: input.agent } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.terminal !== undefined ? { terminal: input.terminal } : {}),
      ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
      ...(input.repo !== undefined ? { repo: input.repo } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
    };
    if (input.terminal === undefined) {
      return super.workerStart(baseInput);
    }
    this.terminalStarts.push({ task: input.task, worktree: input.worktree, terminal: input.terminal });
    if (this.failTerminalStart !== null) {
      throw this.failTerminalStart;
    }
    if (this.hangTerminalStart) {
      return new Promise<{ ok: true; raw: WorkerStartReceipt & { sessionId?: string } }>(() => {});
    }
    const started = await super.workerStart(baseInput);
    this.settlement.attach(started.raw.dispatchId, input.terminal);
    this.clock?.advance(this.attachMs);
    const scripted = this.terminalIdentities.shift();
    return {
      ok: true,
      raw: {
        ...started.raw,
        terminal: input.terminal,
        terminalHandle: input.terminal,
        ...(scripted !== undefined ? { sessionId: scripted } : {}),
      },
    };
  }

  async terminalClose(terminal: string): ReturnType<OrcaTerminalPort['terminalClose']> {
    const closed = await this.terminals.terminalClose(terminal);
    this.settlement.settledByClose(terminal);
    return closed;
  }

  override workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.workerStopCalls.push(dispatch);
    return this.settlement.workerStop(dispatch);
  }

  workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    return this.settlement.workerRelease(dispatch);
  }
}

interface ReviewServiceOptions {
  readonly stepTimeoutMs?: number;
  readonly commandReadyTimeoutMs?: number;
  /** 命令路线按请求剩余时间限制等就绪和挂派工的时长时用的上限，缺省是宿主的 30 秒。 */
  readonly commandRequestBudgetMs?: number;
  /** 让信任预置说出它写哪个文件，测「停在安全确认上」的错误信息。 */
  readonly trustConfigFile?: string;
}

interface Harness {
  readonly host: ReviewHost;
  readonly orca: TerminalReviewOrca;
  readonly taskId: string;
  readonly submissionId: string;
  /** 跨假端口的调用顺序，每行是「方法名:第一个参数」。 */
  readonly calls: string[];
  readonly reviews: (extra?: ReviewServiceOptions) => ReviewService;
}

/** 铺到 REVIEW_REQUESTED：执行者走 --agent 路线，评审者写了启动命令。 */
async function toReviewRequested(taskId: string, reviewer: unknown = { agent: 'claude', command: COMMAND }): Promise<Harness> {
  const host = createReviewHost();
  const spec = { ...sampleReviewSpec({ taskId }), agentPolicy: { executor: 'opencode', reviewer } };
  const task = await setupActiveTask(host, spec);
  const submission = await submitForReview(host, task);
  const orca = new TerminalReviewOrca();
  const calls: string[] = [];
  const provision = host.trust.provision;
  const trustProvision: TrustProvision = async (workspaceRealPath) => {
    calls.push(`trust:${workspaceRealPath}`);
    return provision(workspaceRealPath);
  };
  const env = recordCalls(host.env, ['suspend', 'destroy'], calls);
  const jj = recordCalls(host.jj, ['workspaceAdd', 'workspaceForget'], calls);
  const orcaPort = recordCalls(orca, ['terminalCreate', 'terminalRead', 'terminalClose', 'workerStart', 'workerStop', 'workerRelease'], calls);
  return {
    host,
    orca,
    taskId,
    submissionId: submission.submissionId,
    calls,
    reviews: (extra = {}) =>
      createReviewService({
        db: host.db,
        config: host.config,
        orca: orcaPort,
        jj,
        env,
        trustProvision:
          extra.trustConfigFile === undefined ? trustProvision : Object.assign(trustProvision, { configFile: () => extra.trustConfigFile as string }),
        stepTimeoutMs: extra.stepTimeoutMs ?? host.stepTimeoutMs,
        ...(extra.commandReadyTimeoutMs !== undefined ? { commandReadyTimeoutMs: extra.commandReadyTimeoutMs } : {}),
        ...(extra.commandRequestBudgetMs !== undefined ? { commandRequestBudgetMs: extra.commandRequestBudgetMs } : {}),
      }),
  };
}

/** 这一轮建评审新加的评审工作区目录。 */
function reviewWorkspacePath(h: Harness): string {
  const dirs = h.host.jj.createdDirs;
  return dirs.at(-1) ?? '';
}

function reviewRows(db: DatabaseSync, submissionId: string): string[] {
  return db
    .prepare('SELECT review_id FROM reviews WHERE submission_id = ?')
    .all(submissionId)
    .map((row) => String(row.review_id));
}

/** 等就绪的第一次读画面之后，由 hook 改库里的状态。 */
function onFirstRead(h: Harness, hook: () => void): void {
  h.orca.terminals.afterRead = (call) => {
    if (call === 1) {
      hook();
    }
  };
}

/** 另一路为同一个提交建好的评审行：结论未出。 */
function insertRacedReview(h: Harness): void {
  h.host.db
    .prepare(
      "INSERT INTO reviews (review_id, submission_id, dispatch_id, reviewer_session, workspace_id, verdict, created_at) VALUES ('grv_other', ?, NULL, 'sess-other', NULL, 'aborted', ?)",
    )
    .run(h.submissionId, new Date().toISOString());
}

/** 让服务层按一个可以往前拨的时钟算请求剩余时间。 */
function useClock(t: TestContext, h: Harness, clock: FakeClock): void {
  t.mock.method(Date, 'now', () => clock.now);
  h.orca.terminals.clock = clock;
  h.orca.clock = clock;
}

/** 让建评审容器这一步用掉 elapsedMs 的请求时间。 */
function slowReviewEnvCreate(t: TestContext, h: Harness, clock: FakeClock, elapsedMs: number): void {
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

/** 按实测的几段给假时钟定步长：开终端 0.3 秒，等就绪 1.4 秒，挂派工 8.4 秒，关终端 2.5 秒。 */
function measuredPace(h: Harness): void {
  h.orca.terminals.createMs = 300;
  h.orca.terminals.readMs = 1_400;
  h.orca.terminals.closeMs = 2_500;
  h.orca.attachMs = 8_400;
}

/** 建评审确定失败、这一路的评审资源已经回收之后应当成立的事实。 */
function assertReviewRolledBack(h: Harness): void {
  assert.deepEqual(reviewRows(h.host.db, h.submissionId), [], '不留评审行');
  assert.equal(h.host.env.destroyCalls.length, 1, '评审的容器已销毁');
  assert.equal(h.host.jj.workspaceForgetCalls.length, 1, '评审工作区已注销');
  assert.equal(fs.existsSync(reviewWorkspacePath(h)), false, '评审工作区目录已删除');
  assert.deepEqual(h.host.trust.cleanupCalls, [reviewWorkspacePath(h)], '只为评审工作区预置的那条信任已撤销');
  assert.equal(h.host.env.resumeCalls.length, 0, '开发环境仍暂停');
}

/** 建评审结果不确定之后应当成立的事实：这一路的评审资源都不动。 */
function assertReviewKept(h: Harness): void {
  assert.deepEqual(reviewRows(h.host.db, h.submissionId), []);
  assert.equal(h.host.env.destroyCalls.length, 0, '评审的容器不销毁');
  assert.equal(h.host.jj.workspaceForgetCalls.length, 0, '评审工作区不注销');
  assert.equal(fs.existsSync(reviewWorkspacePath(h)), true, '评审工作区目录保留');
  assert.deepEqual(h.host.trust.cleanupCalls, [], '信任条目不撤销');
}

function firstIndex(h: Harness, prefix: string): number {
  const index = h.calls.findIndex((entry) => entry.startsWith(prefix));
  assert.ok(index >= 0, `调用记录里应有 ${prefix} 开头的一项，实际: ${h.calls.join(' → ')}`);
  return index;
}

/** 调用记录里第 n 次（从 1 数）以 prefix 开头的调用排在第几项。 */
function nthIndex(h: Harness, prefix: string, n: number): number {
  let seen = 0;
  const index = h.calls.findIndex((entry) => {
    if (entry.startsWith(prefix)) {
      seen += 1;
    }
    return seen === n;
  });
  assert.ok(index >= 0, `调用记录里应有第 ${n} 次 ${prefix} 开头的调用，实际: ${h.calls.join(' → ')}`);
  return index;
}

test('评审者写启动命令：先预置信任，再开终端、等就绪，把派工挂到终端上', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-ok');
  t.after(() => h.host.dispose());
  h.orca.terminals.screens = [[], READY_SCREEN];

  const session = await h.reviews({ commandReadyTimeoutMs: 200 }).onMergeReady({ taskId: h.taskId, session: 'gov-poll' });

  const reviewWsPath = reviewWorkspacePath(h);
  assert.equal(h.orca.agentCatalog.calls, 0, '命令路线不核对安装名单');
  assert.deepEqual(h.orca.terminals.createCalls, [{ worktree: `path:${reviewWsPath}`, title: `gov reviewer ${h.taskId}`, command: COMMAND }]);
  assert.equal(h.orca.terminalStarts.length, 1);
  assert.equal(h.orca.terminalStarts[0]?.terminal, 'term-1');
  assert.equal(h.orca.terminalStarts[0]?.worktree, `path:${reviewWsPath}`);
  assert.deepEqual(Object.keys(h.orca.workerStartCalls[0] ?? {}).sort(), ['task', 'worktree'], '不带 agent、模型、强度');
  assert.deepEqual(h.orca.terminals.closeCalls, []);
  assert.deepEqual(h.orca.workerStopCalls, [], '选中的评审者不停');
  assert.deepEqual(h.orca.workerReleaseCalls, [], '也不释放');
  assert.deepEqual(h.host.trust.provisionCalls.slice(-1), [reviewWsPath], '给评审工作区预置了信任');
  // 顺序：评审工作区建好之后，先预置信任，再开终端。
  assert.ok(firstIndex(h, 'trust:') > firstIndex(h, 'workspaceAdd:'), h.calls.join(' → '));
  assert.ok(firstIndex(h, 'terminalCreate:') > firstIndex(h, 'trust:'), `信任预置排在开终端之前: ${h.calls.join(' → ')}`);
  assert.deepEqual(h.host.trust.cleanupCalls, [], '评审建成，信任条目留着');

  const created = taskEvents(h.host, h.taskId, 'review_created')[0];
  assert.equal(created?.['dispatchId'], session.dispatchId);
  assert.equal(created?.['agent'], 'claude');
  assert.equal(created?.['command'], COMMAND);
  assert.equal(created?.['launchTerminal'], 'term-1');
  assert.equal(created?.['model'], undefined);
  assert.equal(created?.['effort'], undefined);
  assert.equal(reviewCommandTerminal(h.host.db, h.taskId, session.reviewId), 'term-1');
  const terminalEvents = taskEvents(h.host, h.taskId, 'review_command_terminal');
  assert.deepEqual(
    terminalEvents.map((event) => [event['reviewId'], event['status'], event['stage']]),
    [
      [session.reviewId, 'IN_FLIGHT', 'terminal-create'],
      [session.reviewId, 'CONFIRMED', 'terminal-create'],
      [session.reviewId, 'IN_FLIGHT', 'agent-ready'],
      [session.reviewId, 'CONFIRMED', 'agent-ready'],
    ],
  );
  assert.equal(
    (terminalEvents[1]?.['refs'] as { terminal?: unknown; command?: unknown } | undefined)?.terminal,
    'term-1',
    '确认记录里带着终端句柄',
  );
  assert.equal(taskStatus(h.host, h.taskId), 'REVIEW_REQUESTED');
});

test('命令没有被执行：先关终端，再回收评审资源', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-not-executed');
  t.after(() => h.host.dispose());
  h.orca.terminals.screens = [commandNotExecutedScreen(COMMAND)];

  const err = await expectGovError(
    h.reviews().onMergeReady({ taskId: h.taskId, session: 'gov-poll' }),
    'E_CLAIM_PREP_FAILED',
    '评审者启动失败(阶段 agent_ready)',
  );

  assert.ok(err.message.includes('命令没有被执行'), err.message);
  assert.ok(err.message.includes('「ckim」'), err.message);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assert.ok(firstIndex(h, 'terminalClose:term-1') < firstIndex(h, 'destroy:'), `先关终端再销毁容器: ${h.calls.join(' → ')}`);
  assert.equal(h.orca.terminalStarts.length, 0, '没有挂派工');
  assertReviewRolledBack(h);
});

test('停在安全确认上：说明是 gov 没有预置信任，并说出信任预置写到了哪个文件', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-safety');
  t.after(() => h.host.dispose());
  h.orca.terminals.screens = [SAFETY_CHECK_SCREEN];
  const configFile = '/Users/someone/.claude/.claude.json';

  const err = await expectGovError(h.reviews({ trustConfigFile: configFile }).onMergeReady({ taskId: h.taskId, session: 'gov-poll' }), 'E_CLAIM_PREP_FAILED');

  assert.ok(err.message.includes('停在了安全确认上'), err.message);
  assert.ok(err.message.includes('gov 自己的问题'), err.message);
  assert.ok(err.message.includes(`gov 把这个工作区的信任预置写到了 ${configFile}`), err.message);
  assert.ok(err.message.includes('和启动命令起的 Claude Code 读的配置文件是不是同一个'), err.message);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assertReviewRolledBack(h);
});

test('开终端这一步结果不确定：评审资源不回收，交人工', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-create-hang');
  t.after(() => h.host.dispose());
  h.orca.terminals.createHang = true;

  const err = await expectGovError(
    h.reviews({ stepTimeoutMs: 200 }).onMergeReady({ taskId: h.taskId, session: 'gov-poll' }),
    'E_CLEANUP_FAILED',
    '评审者启动结果不确定(阶段 terminal_create)',
  );

  assert.ok(err.message.includes('没有回收'), err.message);
  assert.ok(err.message.includes(reviewWorkspacePath(h)), '写明留下的是哪个工作区');
  assert.deepEqual(h.orca.terminals.closeCalls, []);
  assertReviewKept(h);
  assert.deepEqual(
    taskEvents(h.host, h.taskId, 'review_command_terminal').map((event) => [event['status'], event['stage']]),
    [
      ['IN_FLIGHT', 'terminal-create'],
      ['UNCERTAIN', 'terminal-create'],
    ],
  );
});

test('就绪之前失败、终端又关不掉：评审资源不回收，交人工', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-close-failed');
  t.after(() => h.host.dispose());
  h.orca.terminals.screens = [commandNotExecutedScreen(COMMAND)];
  h.orca.terminals.closeError = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');

  const err = await expectGovError(
    h.reviews().onMergeReady({ taskId: h.taskId, session: 'gov-poll' }),
    'E_CLEANUP_FAILED',
    '关终端 term-1 失败',
  );

  assert.ok(err.message.includes('评审者启动结果不确定(阶段 agent_ready)'), err.message);
  assert.ok(err.message.includes('需要人工处理'), err.message);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1'], '关过一次，没关掉');
  assertReviewKept(h);
  assert.deepEqual(
    taskEvents(h.host, h.taskId, 'review_command_terminal').filter((event) => event['stage'] === 'terminal-close').map((event) => event['status']),
    ['IN_FLIGHT', 'UNCERTAIN'],
  );
});

test('等就绪期间任务被取消：关终端、回收这一路的资源，不建评审', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-cancelled');
  t.after(() => h.host.dispose());
  h.orca.terminals.screens = [[], READY_SCREEN];
  onFirstRead(h, () => {
    applyTaskTransition(h.host.db, h.taskId, 'cancel', { actor: 'cap-op', payload: { reason: '测试：等就绪期间取消' } });
  });

  const err = await expectGovError(
    h.reviews({ commandReadyTimeoutMs: 200 }).onMergeReady({ taskId: h.taskId, session: 'gov-poll' }),
    'E_REQUEST_INVALID',
    '任务状态在等评审者就绪期间发生变化',
  );

  assert.ok(err.message.includes('REVIEW_REQUESTED 变成 CANCELLED'), err.message);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assert.equal(h.orca.terminalStarts.length, 0);
  assertReviewRolledBack(h);
  assert.equal(taskStatus(h.host, h.taskId), 'CANCELLED');
});

test('等就绪期间另一路建好了同一提交的评审：关终端、回收这一路的资源，返回已有的评审', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-raced');
  t.after(() => h.host.dispose());
  h.orca.terminals.screens = [[], READY_SCREEN];
  onFirstRead(h, () => insertRacedReview(h));

  const session = await h.reviews({ commandReadyTimeoutMs: 200 }).onMergeReady({ taskId: h.taskId, session: 'gov-poll' });

  assert.equal(session.reviewId, 'grv_other');
  assert.equal(session.idempotentReplay, true);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assert.equal(h.orca.terminalStarts.length, 0, '不再给这一路挂评审者');
  assert.deepEqual(reviewRows(h.host.db, h.submissionId), ['grv_other'], '只有另一路的那一个评审');
  assert.equal(h.host.env.destroyCalls.length, 1, '这一路的评审容器已销毁');
  assert.equal(h.host.jj.workspaceForgetCalls.length, 1, '这一路的评审工作区已注销');
  assert.equal(fs.existsSync(reviewWorkspacePath(h)), false, '这一路的评审工作区目录已删除');
});

test('等就绪期间另一路建好了评审、终端又关不掉：这一路的资源不回收', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-raced-close-failed');
  t.after(() => h.host.dispose());
  h.orca.terminals.screens = [[], READY_SCREEN];
  h.orca.terminals.closeError = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');
  onFirstRead(h, () => insertRacedReview(h));

  await expectGovError(
    h.reviews({ commandReadyTimeoutMs: 200 }).onMergeReady({ taskId: h.taskId, session: 'gov-poll' }),
    'E_CLEANUP_FAILED',
    '又没能关掉',
  );

  assert.deepEqual(reviewRows(h.host.db, h.submissionId), ['grv_other'], '另一路的评审不受影响');
  assert.equal(h.host.env.destroyCalls.length, 0);
  assert.equal(h.host.jj.workspaceForgetCalls.length, 0);
});

test('挂派工确定失败：先关终端，再回收评审资源', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-attach-failed');
  t.after(() => h.host.dispose());
  h.orca.terminals.screens = [READY_SCREEN];
  h.orca.failTerminalStart = orcaCallFailed('worker-start', '剧本注入的确定失败');

  await expectGovError(h.reviews().onMergeReady({ taskId: h.taskId, session: 'gov-poll' }), 'E_ORCA_CALL_FAILED', '剧本注入的确定失败');

  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assert.ok(firstIndex(h, 'terminalClose:term-1') < firstIndex(h, 'destroy:'), h.calls.join(' → '));
  assertReviewRolledBack(h);
});

test('挂派工结果不确定：评审资源不回收，终端不关，错误码不变，信息写明留下了什么', async (t) => {
  const cases = [
    { name: '适配器的进程被超时杀死', code: 'E_ORCA_CALL_FAILED', setup: (h: Harness) => (h.orca.failTerminalStart = orcaExecTimeout('worker-start', '剧本注入的 exec 超时')) },
    {
      name: '步骤时限先到',
      code: 'E_TIMEOUT',
      setup: (h: Harness) => {
        h.orca.hangTerminalStart = true;
      },
      stepTimeoutMs: 50,
    },
  ];
  for (const { name, code, setup, stepTimeoutMs } of cases) {
    const h = await toReviewRequested(`gt-rev-cmd-attach-uncertain-${code}`);
    t.after(() => h.host.dispose());
    h.orca.terminals.screens = [READY_SCREEN];
    setup(h);

    const err = await expectGovError(
      h.reviews(stepTimeoutMs === undefined ? {} : { stepTimeoutMs }).onMergeReady({ taskId: h.taskId, session: 'gov-poll' }),
      code,
    );

    assert.ok(err.message.includes(reviewWorkspacePath(h)), `${name}: 写明评审工作区: ${err.message}`);
    assert.ok(/env-\d+/.test(err.message), `${name}: 写明容器: ${err.message}`);
    assert.ok(err.message.includes('term-1'), `${name}: 写明终端: ${err.message}`);
    assert.ok(err.message.includes('都没有回收，需要人工处理'), `${name}: ${err.message}`);
    assert.deepEqual(h.orca.terminals.closeCalls, [], `${name}: 派工可能已经挂上去，终端不关`);
    assertReviewKept(h);
  }
});

test('评审者挂派工被 Orca 拒绝（task_not_startable）：错误码和原始输出不变，信息写明原因', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-task-not-startable');
  t.after(() => h.host.dispose());
  h.orca.terminals.screens = [READY_SCREEN];
  const orcaTaskId = String(h.host.db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(h.taskId)?.orca_task_id);
  h.orca.failTerminalStart = orcaTaskNotStartable(orcaTaskId);

  const err = await expectGovError(
    h.reviews().onMergeReady({ taskId: h.taskId, session: 'gov-poll' }),
    'E_ORCA_CALL_FAILED',
    '执行者的派工还没有结算，Orca 不允许在同一个任务上再派评审者',
  );

  assert.ok(err.message.includes('task_not_startable'), `原始输出还在: ${err.message}`);
  assert.ok(err.message.includes('only a ready Task can start'), err.message);
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assertReviewRolledBack(h);
});

test('候选评审者被拒换人：先关被拒候选的终端，再停派工、释放派工，下一个候选用新开的终端', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-rejected');
  t.after(() => h.host.dispose());
  h.orca.terminals.screens = [READY_SCREEN];
  // 第一个候选的身份是声明者，命中身份禁任；第二个候选是新身份。
  h.orca.terminalIdentities.push(DECLARER_SESSION);

  const session = await h.reviews().onMergeReady({ taskId: h.taskId, session: 'gov-poll' });

  assert.equal(h.orca.terminals.createCalls.length, 2, '给两个候选各开了一个终端');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1'], '被拒候选的终端关掉，选中的那个留着');
  // 派工挂在 gov 开的终端上，Orca 停不掉，关掉终端它才结束。所以先关终端，再停，再释放。
  assert.deepEqual(h.orca.workerStopCalls, ['disp-1'], '被拒候选的派工停掉');
  assert.deepEqual(h.orca.workerReleaseCalls, ['disp-1'], '并且释放');
  assert.ok(firstIndex(h, 'terminalClose:term-1') < firstIndex(h, 'workerStop:disp-1'), `先关终端再停派工: ${h.calls.join(' → ')}`);
  assert.ok(firstIndex(h, 'workerStop:disp-1') < firstIndex(h, 'workerRelease:disp-1'), `先停派工再释放: ${h.calls.join(' → ')}`);
  assert.ok(firstIndex(h, 'workerRelease:disp-1') < nthIndex(h, 'terminalCreate:', 2), `释放被拒候选发生在给下一个候选开终端之前: ${h.calls.join(' → ')}`);
  assert.equal(h.orca.terminalStarts.map((started) => started.terminal).join(','), 'term-1,term-2');
  const rejected = taskEvents(h.host, h.taskId, 'reviewer_rejected')[0];
  assert.equal(rejected?.['rule'], 'declarer');
  assert.equal(rejected?.['dispatchId'], 'disp-1');
  assert.equal(rejected?.['launchTerminal'], 'term-1');
  assert.equal(rejected?.['settlementErrors'], undefined, '停和释放都成功，没有要留档的错误');
  assert.equal(taskEvents(h.host, h.taskId, 'review_created')[0]?.['launchTerminal'], 'term-2', '评审会话记的是选中的那个终端');
  assert.equal(reviewCommandTerminal(h.host.db, h.taskId, session.reviewId), 'term-2');
  assert.equal(session.reviewerSession !== DECLARER_SESSION, true);
  assert.deepEqual(h.host.trust.provisionCalls.slice(-1), [reviewWorkspacePath(h)]);
  assert.equal(h.host.trust.provisionCalls.filter((path) => path === reviewWorkspacePath(h)).length, 1, '信任只预置一次');
});

test('被拒候选释放失败：失败原因记进 reviewer_rejected 事件，不挡住换人', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-rejected-release-failed');
  t.after(() => h.host.dispose());
  h.orca.terminals.screens = [READY_SCREEN];
  h.orca.terminalIdentities.push(DECLARER_SESSION);
  h.orca.failNextRelease = orcaCallFailed('orchestration worker-release', 'Orca 报错 (orchestration worker-release): runtime_down');

  const session = await h.reviews().onMergeReady({ taskId: h.taskId, session: 'gov-poll' });

  assert.equal(session.reviewerSession !== DECLARER_SESSION, true, '换人照常进行');
  assert.deepEqual(taskEvents(h.host, h.taskId, 'reviewer_rejected')[0]?.['settlementErrors'], [
    'workerRelease(disp-1): Orca 报错 (orchestration worker-release): runtime_down',
  ]);
});

test('被拒候选的终端关不掉：先记下 reviewer_rejected 事件，再报资源没有回收，不去停停不掉的派工', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-rejected-close-failed');
  t.after(() => h.host.dispose());
  h.orca.terminals.screens = [READY_SCREEN];
  h.orca.terminalIdentities.push(DECLARER_SESSION);
  h.orca.terminals.closeErrorNext = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');

  const err = await expectGovError(h.reviews().onMergeReady({ taskId: h.taskId, session: 'gov-poll' }), 'E_CLEANUP_FAILED', '又没能关掉');

  assert.ok(err.message.includes('终端 term-1'), err.message);
  assert.ok(err.message.includes(reviewWorkspacePath(h)), err.message);
  const rejected = taskEvents(h.host, h.taskId, 'reviewer_rejected')[0];
  assert.equal(rejected?.['rule'], 'declarer', '拒绝这件事先记下来');
  assert.equal(rejected?.['launchTerminal'], 'term-1');
  assert.ok(String(rejected?.['terminalCloseFailed']).includes('runtime_down'));
  assert.deepEqual(h.orca.workerStopCalls, [], '终端还开着，派工停不掉，不去停');
  assert.deepEqual(h.orca.workerReleaseCalls, []);
  assert.deepEqual(h.orca.terminals.createCalls.length, 1, '没有给下一个候选开终端');
  assertReviewKept(h);
});

test('挂派工之前请求时间不够：不挂派工，关终端，回收评审资源', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-budget-before-attach');
  t.after(() => h.host.dispose());
  const clock = new FakeClock();
  useClock(t, h, clock);
  h.orca.terminals.screens = [READY_SCREEN];
  // 建评审容器用掉 11 秒，等就绪用掉 6.5 秒：请求还剩 12.5 秒，少于挂派工的预留 13 秒。
  // 开终端之前到最晚时刻还剩 6 秒，放得下开终端和最少的等待，所以终端开得出来。
  slowReviewEnvCreate(t, h, clock, 11_000);
  h.orca.terminals.readMs = 6_500;

  const err = await expectGovError(h.reviews().onMergeReady({ taskId: h.taskId, session: 'gov-poll' }), 'E_CLAIM_PREP_FAILED', '请求剩余时间不够，没有挂派工');

  assert.ok(err.message.includes('不计入启动尝试次数'), err.message);
  assert.ok(err.message.includes('这一轮评审没有建成，评审资源已经回收'), err.message);
  assert.equal(h.orca.terminals.createCalls.length, 1, '终端开过');
  assert.equal(h.orca.terminalStarts.length, 0, '没有挂派工');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assert.deepEqual(h.orca.workerStopCalls, [], '没有派工可停');
  assertReviewRolledBack(h);
  assert.equal(taskStatus(h.host, h.taskId), 'REVIEW_REQUESTED', '任务状态不动，下次轮询会再建');
});

test('评审者被拒换人时请求时间已经不够：不给下一个候选开终端，回收评审资源并说明原因', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-second-candidate-budget');
  t.after(() => h.host.dispose());
  const clock = new FakeClock();
  useClock(t, h, clock);
  h.orca.terminals.screens = [READY_SCREEN];
  h.orca.terminalIdentities.push(DECLARER_SESSION);
  measuredPace(h);
  // 建评审容器再用掉 6 秒。第一个候选走完（开终端、等就绪、挂派工、关终端）请求已经用掉 18.6 秒，
  // 到等就绪的最晚时刻已经过了。
  slowReviewEnvCreate(t, h, clock, 6_000);

  const err = await expectGovError(
    h.reviews({ commandReadyTimeoutMs: 60_000 }).onMergeReady({ taskId: h.taskId, session: 'gov-poll' }),
    'E_CLAIM_PREP_FAILED',
    '评审者启动失败(阶段 request_budget)',
  );

  assert.ok(err.message.includes('请求剩余时间不够，没有开终端'), err.message);
  assert.equal(h.orca.terminals.createCalls.length, 1, '没有给第二个候选开终端');
  assert.deepEqual(h.orca.terminals.closeCalls, ['term-1']);
  assert.deepEqual(h.orca.workerReleaseCalls, ['disp-1'], '被拒候选已经停掉并释放');
  assert.equal(taskEvents(h.host, h.taskId, 'reviewer_rejected').length, 1, '第一个候选被拒这件事记下了');
  assertReviewRolledBack(h);
});

test('评审者被拒换人：按实测的几段，默认 30 秒的请求里第二个候选等不起，按请求时间不够失败', async (t) => {
  // 第一个候选走完（开终端 0.3、等就绪 1.4、挂派工 8.4、关终端 2.5 秒）请求用掉 12.6 秒，到等
  // 就绪的最晚时刻只剩 4.4 秒，放不下开终端和最少的等待（6 秒）。
  const h = await toReviewRequested('gt-rev-cmd-second-candidate-default-budget');
  t.after(() => h.host.dispose());
  const clock = new FakeClock();
  useClock(t, h, clock);
  h.orca.terminals.screens = [READY_SCREEN];
  h.orca.terminalIdentities.push(DECLARER_SESSION);
  measuredPace(h);

  const err = await expectGovError(
    h.reviews({ commandReadyTimeoutMs: 60_000 }).onMergeReady({ taskId: h.taskId, session: 'gov-poll' }),
    'E_CLAIM_PREP_FAILED',
    '评审者启动失败(阶段 request_budget)',
  );

  assert.ok(err.message.includes('请求剩余时间不够，没有开终端'), err.message);
  assert.equal(h.orca.terminals.createCalls.length, 1, '没有给第二个候选开终端');
  assert.deepEqual(h.orca.workerReleaseCalls, ['disp-1'], '被拒候选已经停掉并释放');
  assertReviewRolledBack(h);
});

test('评审者被拒换人：请求上限够宽时，第二个候选照常挂上', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-second-candidate-ok');
  t.after(() => h.host.dispose());
  const clock = new FakeClock();
  useClock(t, h, clock);
  h.orca.terminals.screens = [READY_SCREEN];
  h.orca.terminalIdentities.push(DECLARER_SESSION);
  const requestStartedAt = clock.now;
  measuredPace(h);

  const session = await h.reviews({ commandReadyTimeoutMs: 60_000, commandRequestBudgetMs: 45_000 }).onMergeReady({ taskId: h.taskId, session: 'gov-poll' });

  assert.equal(h.orca.terminals.createCalls.length, 2);
  assert.equal(session.reviewId.length > 0, true);
  assert.ok(clock.now - requestStartedAt < 30_000, `两个候选一共用掉 ${(clock.now - requestStartedAt) / 1000} 秒`);
});

test('装配进来的 Orca 端口没有终端方法：在暂停开发环境、建评审资源之前拒绝', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-no-terminal-port');
  t.after(() => h.host.dispose());
  const plain = createReviewService({
    db: h.host.db,
    config: h.host.config,
    orca: h.host.orca,
    jj: h.host.jj,
    env: h.host.env,
    stepTimeoutMs: h.host.stepTimeoutMs,
  });

  await expectGovError(plain.onMergeReady({ taskId: h.taskId, session: 'gov-poll' }), 'E_RUNTIME_UNSUPPORTED', '没有开终端、读画面、关终端的方法');

  assert.equal(h.host.env.suspendCalls.length, 0, '开发环境没有暂停');
  assert.equal(h.host.jj.workspaceAddCalls.length, 1, '只有认领时建的那个工作区');
  assert.deepEqual(reviewRows(h.host.db, h.submissionId), []);
  assert.equal(taskStatus(h.host, h.taskId), 'REVIEW_REQUESTED');
});

test('端口只承诺消息面、没有释放派工的方法：被拒候选只停不释放，原因记进事件', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-no-release');
  t.after(() => h.host.dispose());
  h.orca.terminals.screens = [READY_SCREEN];
  h.orca.terminalIdentities.push(DECLARER_SESSION);
  // 评审服务允许端口没有 workerRelease：只承诺消息面的端口就是这样。这里把假端口上的这个方法挡掉。
  const noRelease = new Proxy(h.orca, {
    get(target, property, receiver) {
      return property === 'workerRelease' ? undefined : Reflect.get(target, property, receiver);
    },
  });
  const withoutRelease = createReviewService({
    db: h.host.db,
    config: h.host.config,
    orca: noRelease,
    jj: h.host.jj,
    env: h.host.env,
    // 这条用例测的是端口缺少释放方法，和超时无关。步骤超时沿用夹具的 50 毫秒时，机器负载高
    // 的那几秒里预置信任这一步会超时失败，2026-11-30 整套单元测试里出现过一次，单独重跑 5 次
    // 都通过。所以这里放宽，免得四套测试每一轮开头的 check 偶发失败。
    stepTimeoutMs: 5_000,
  });

  await withoutRelease.onMergeReady({ taskId: h.taskId, session: 'gov-poll' });

  assert.deepEqual(h.orca.workerStopCalls, ['disp-1']);
  assert.deepEqual(h.orca.workerReleaseCalls, []);
  assert.deepEqual(taskEvents(h.host, h.taskId, 'reviewer_rejected')[0]?.['settlementErrors'], [
    'workerRelease(disp-1): 装配进来的 Orca 端口没有释放派工的方法',
  ]);
});

test('评审者不写启动命令：还是 --agent 路线，不预置信任，终端方法一次都不调用', async (t) => {
  const h = await toReviewRequested('gt-rev-cmd-agent-route', 'codex');
  t.after(() => h.host.dispose());

  const session = await h.reviews().onMergeReady({ taskId: h.taskId, session: 'gov-poll' });

  assert.equal(h.orca.terminals.createCalls.length + h.orca.terminals.readCalls.length + h.orca.terminals.closeCalls.length, 0);
  assert.equal(h.orca.terminalStarts.length, 0);
  assert.equal(h.orca.workerStartCalls[0]?.agent, 'codex');
  assert.equal(h.orca.agentCatalog.calls, 1, '--agent 路线照旧核对安装名单');
  assert.deepEqual(h.host.trust.provisionCalls.length, 1, '只有认领时预置的那一次');
  assert.equal(taskEvents(h.host, h.taskId, 'review_command_terminal').length, 0);
  assert.equal(taskEvents(h.host, h.taskId, 'review_created')[0]?.['launchTerminal'], undefined);
  assert.equal(reviewCommandTerminal(h.host.db, h.taskId, session.reviewId), null);
});
