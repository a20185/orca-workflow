/**
 * 命令路线的真实集成测试（fail-loud：Orca / jj / Docker 不可用直接红）。
 *
 * 运行记录（日志在 .gov/issues/gt-20261127-role-command/evidence/）：
 * - 2026-11-29 08:55 第一轮（Orca 1.4.280）：①通过，②③停在与真实 Orca 不符的做法上，④停在工作区
 *   目录没有被删；
 * - 15:45 按评审第一轮改过之后（1.4.280）：①②③通过，④停在一条范围写宽了的断言上；
 * - 15:48 四条全过。直接调服务层、请求预算换成生产 30 秒的仓库外探针副本里，①②通过，③四次里
 *   三次通过，失败的那一次是等就绪的时间被请求上限截短后超时；
 * - 20:59 按评审第二轮改过之后（Orca 1.4.282）：①③④通过。②停在「等评审者自己回报」上，等满
 *   5 分钟超时，因为评审者不回报，见下面②的说明。②中途退出之后，收尾钩子对评审派工调停止命令
 *   时 Orca 回了错误；钩子后面的步骤照常做完，没有残留；
 * - 21:24 按 20:59 的结果改过之后（Orca 1.4.282）：五条全过，退出码 0，没有残留。②里 gov 的派工
 *   项关掉空闲的评审者的终端之后，紧接着的停止命令走通了；①b 量到执行者做完回报之后 3 秒，Orca
 *   报的活动是 idle。日志是 evidence/command-route-20261129-2124.log。
 *
 * 任务书的角色写一条启动命令时，gov 在工作区里开终端、把命令敲进去、等 agent 就绪，再把派工挂到
 * 这个终端上。五个用例（design.md「验证门」第二段）：
 * ① 执行者用一条带别名的命令真实启动一次；任务取消时 gov 自己收尾一个还挂在终端上的派工，
 *    测试不先去停它；
 * ①b 执行者经 gov 的流程做完回报，Orca 的活动回到空闲，这是验收标准 C2 的后半句；之后 gov 收尾
 *    时关掉还开着的终端，已经结算的派工不被改成失败；
 * ② 评审者走一次。评审者要等协调者发评审指令，不回报；收尾时 gov 关掉它的终端；
 * ③ 重派执行者时再走一次，真的走到 gov 的 replaceExecutor：旧执行者还挂着就能换发；
 * ④ 别名不存在：失败关闭，不留终端、工作区、容器。
 *
 * 真实启动用的命令是 FIXTURE_COMMAND_LAUNCH，一个只在用户登录 shell 里有的别名。换一台机器、换一个
 * 人就多半没有，这时 ①、①b、②、③ 会失败；explainLaunchFailure 把「命令没有被执行」和别的原因
 * 分开报。
 * ④ 不依赖这个别名，哪台机器都能跑。
 *
 * 放置翻译见 fixture.ts 的文件头适配 4、5：终端和派工都在仓库里另建的嵌套 git 工作树里，不在 gov 的
 * 工作区里（Orca 的 path: 选择器不认 gov 的 jj 工作区，是早就有的发现 A）；评审者的派工挂在夹具另建的
 * 一个 Orca 任务上（Orca 一个任务同时只能有一个活着的派工，是发现 G）。
 *
 * 资源边界：临时 colocated 仓 + 临时 gov 库 + 临时 Run + 一次性容器 + 嵌套 git 工作树；结束回基准。
 *
 * 和派工、终端有关的几条实测（2026-11-29，Orca 1.4.280，evidence/command-route-lifecycle.md）：
 * - 挂在 gov 开的终端上、还在运行的派工，worker-stop 停不掉，Orca 回结果不确定；关掉终端它才结束。
 *   所以结束这种派工一律先关终端，再停、再释放；
 * - 已经 succeeded 的派工关终端不会被改成失败；
 * - 派工刚生成时处在 starting，停它会报 dispatch_inactive，所以关了终端之后仍要等它离开启动阶段；
 * - worker 回报时如果还有没读的消息，Orca 会另起后续派工并可能把终端的归属转给它（这种情况下的
 *   关终端还没有测到），所以收尾先处理后续派工，再处理原派工，最后读终端状态核对它确实退出。
 *   结算回执不说明终端有没有关。
 * 每个用例结束和整个文件的收尾都核对：这个任务名下的派工在 Orca 里都不再活动。
 */
import * as fs from 'node:fs';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import type { GovConfig } from '../../../src/config.ts';
import { GovError } from '../../../src/domain/errors.ts';
import { DEFAULT_ORCA_PATH, OrcaAdapterError, type WorkerListReceipt } from '../../../src/adapters/orca.ts';
import type { TrustProvision } from '../../../src/services/ports.ts';
import { createClaimService, type ClaimResult } from '../../../src/services/claims.ts';
import { createRecoveryService, type ReplaceExecutorResult } from '../../../src/services/recovery.ts';
import { createReviewService, type ReviewSessionResult } from '../../../src/services/reviews.ts';
import { createSubmissionService, isSubmitAccepted } from '../../../src/services/submissions.ts';
import { declareTask } from '../../../src/services/tasks.ts';
import { manualApprove } from '../../../src/services/evidence.ts';
import {
  archiveTask,
  consumeCleanupIntents,
  runCleanup,
  scheduleCleanup,
  type CleanupServiceDeps,
} from '../../../src/services/cleanup.ts';
import { RecoveryOrca, recoveryJj } from '../recovery/fixture.ts';
import {
  buildRail,
  createSharedContext,
  envExists,
  execJj,
  expectGovError,
  FIXTURE_COMMAND_LAUNCH,
  COORD_SESSION,
  DECLARER_SESSION,
  EXEC_SESSION,
  OPERATOR_SESSION,
  sha256,
  teardownRails,
  taskEvents,
  taskStatus,
  type Rail,
  type SharedContext,
} from './fixture.ts';

const execFileAsync = promisify(execFile);
const shared: SharedContext = await createSharedContext();

/** 终端实际所在的嵌套工作树由夹具预置信任；gov 这边的信任预置空转，不写宿主配置。 */
const noOpTrust: TrustProvision = async () => ({ cleanup: async () => {} });

/** 仍在工作的派工状态，和 recovery.ts 的 LIVE_WORKER_STATES 相同。 */
const ACTIVE_WORKER_STATES = new Set(['ready', 'running', 'pending', 'starting']);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 一次启动的三个号：步骤账本、事件、派工都按它们查。 */
interface Launched {
  readonly claimId: string;
  readonly dispatchId: string;
  readonly terminalHandle: string | null;
}

function commandSpec(rail: Rail, roles: { readonly executor?: unknown; readonly reviewer?: unknown }): Record<string, unknown> {
  return {
    ...rail.spec,
    agentPolicy: { executor: roles.executor ?? 'opencode', reviewer: roles.reviewer ?? 'claude' },
  };
}

const COMMAND_ROLE = { agent: 'claude', command: FIXTURE_COMMAND_LAUNCH };

/**
 * 命令路线按请求剩余时间限制等就绪和挂派工的时长，默认按宿主单个请求 30 秒算。这里直接调用
 * 服务，不经宿主，没有那 30 秒；建工作区和容器还要花时间，按 30 秒算会动不动就报请求时间不够。
 * 用例①会把四段各用了多久打出来，经宿主的 30 秒够不够，看那一行。
 *
 * 服务拿到的是这个数，启动失败时 explainLaunchFailure 报的也是这个数，两处必须是同一个值。
 * 仓库外的探针副本要换预算时，把它作为参数传给 claimsFor、recoveryFor 和 explainLaunchFailure，
 * 不要只改一处：21:08 的探针日志里出现过「请求上限设的是 300 秒」，那一次设的是 20 秒。
 */
const REQUEST_BUDGET_MS = 300_000;

function claimsFor(rail: Rail, requestBudgetMs: number = REQUEST_BUDGET_MS) {
  return createClaimService({
    db: shared.db,
    config: rail.config,
    orca: rail.orca,
    jj: rail.jj,
    env: shared.env,
    trustProvision: noOpTrust,
    stepTimeoutMs: 120_000,
    commandRequestBudgetMs: requestBudgetMs,
  });
}

function recoveryFor(rail: Rail, requestBudgetMs: number = REQUEST_BUDGET_MS) {
  return createRecoveryService({
    db: shared.db,
    config: rail.config,
    orca: new RecoveryOrca(rail.orca, shared.orcaReal),
    jj: recoveryJj(rail),
    env: shared.env,
    runId: shared.runId,
    trustProvision: noOpTrust,
    stepTimeoutMs: 120_000,
    commandRequestBudgetMs: requestBudgetMs,
  });
}

function cleanupDepsFor(rail: Rail, config: GovConfig = rail.config): CleanupServiceDeps {
  return { db: shared.db, config, jj: rail.jj, env: shared.env, orca: rail.orca, stepTimeoutMs: 120_000 };
}

async function declare(rail: Rail, spec: Record<string, unknown>): Promise<void> {
  await declareTask({ db: shared.db, config: rail.config, orca: rail.orca }, { spec, session: DECLARER_SESSION });
}

async function jjWorkspaceNames(rail: Rail): Promise<string[]> {
  const { stdout } = await execJj(rail.repoDir, ['workspace', 'list', '-T', 'name ++ "\\n"']);
  return stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

function workspaceRow(sharedContext: SharedContext, workspaceId: string | null): { host_path: string; env_instance_id: string | null } | undefined {
  if (workspaceId === null) {
    return undefined;
  }
  const row = sharedContext.db.prepare('SELECT host_path, env_instance_id FROM workspaces WHERE workspace_id = ?').get(workspaceId);
  return row === undefined
    ? undefined
    : { host_path: String(row.host_path), env_instance_id: row.env_instance_id === null ? null : String(row.env_instance_id) };
}

/**
 * 命令路线靠用户登录 shell 里的别名 cglm。别名不在时 gov 报的是「命令没有被执行」，读的人要能
 * 一眼看出这是环境里没有别名，不是 gov 的缺陷；别的失败原样抛出。
 *
 * requestBudgetMs 是这次调用实际用的请求上限，传给服务的那个数。报请求时间不够时原样写出来。
 */
function explainLaunchFailure(err: unknown, requestBudgetMs: number = REQUEST_BUDGET_MS): unknown {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('命令没有被执行')) {
    return new Error(
      '启动命令没有被执行，这条用例验证不了命令路线。多半是这台机器的登录 shell 里没有别名：命令是'
        + `「${FIXTURE_COMMAND_LAUNCH}」，别名只在建这条用例的用户的登录 shell 里有，换机器或换人就没有。`
        + '另一种可能是新开的 shell 停在了启动提示上，吃掉了命令的第一个字符。两种都不是 gov 的缺陷；'
        + `只验证失败关闭请跑用例 ④。gov 报的原文: ${message}`,
      { cause: err },
    );
  }
  if (message.includes('秒内启动一个 agent')) {
    return new Error(
      '终端开出来了，命令也没有报找不到，可是没有在时限内启动一个 agent。可能的原因：别名在，但它起来的不是 '
        + 'Claude Code，就绪判断只认它的状态栏；或者它启动得比时限慢。gov 报的原文: ' + message,
      { cause: err },
    );
  }
  if (message.includes('请求剩余时间不够')) {
    return new Error(
      `请求时间不够，gov 没有走命令路线。这里直接调用服务，这次调用用的请求上限是 ${requestBudgetMs / 1000} 秒，`
        + '用满了说明建工作区、建容器或者某一次 Orca 调用卡住了。gov 报的原文: ' + message,
      { cause: err },
    );
  }
  return err;
}

/**
 * 一次认领里四段各用了多久，从步骤账本的时间戳算：准备（建工作区、容器、信任预置）、开终端、
 * 等就绪、挂派工。等就绪那一段另带账本确认时记下的 waitedMs。
 */
function launchDurations(claimId: string): { readonly prepareMs: number; readonly openMs: number; readonly readyMs: number; readonly attachMs: number; readonly totalMs: number; readonly waitedMs: number | null } {
  const step = (stage: string): { readonly createdAt: number; readonly updatedAt: number; readonly refs: Record<string, unknown> } => {
    const row = shared.db
      .prepare('SELECT created_at, updated_at, receipt_json FROM operations WHERE request_id = ?')
      .get(`claim:${claimId}:${stage}`);
    assert.ok(row !== undefined, `步骤账本里应有 ${stage} 一步`);
    const refs = (JSON.parse(String(row.receipt_json ?? 'null')) as { body?: { refs?: unknown } } | null)?.body?.refs;
    return {
      createdAt: new Date(String(row.created_at)).getTime(),
      updatedAt: new Date(String(row.updated_at)).getTime(),
      refs: refs !== null && typeof refs === 'object' && !Array.isArray(refs) ? (refs as Record<string, unknown>) : {},
    };
  };
  const workspace = step('workspace');
  const create = step('terminal-create');
  const ready = step('agent-ready');
  const start = step('worker-start');
  const waitedMs = ready.refs['waitedMs'];
  return {
    prepareMs: create.createdAt - workspace.createdAt,
    openMs: create.updatedAt - create.createdAt,
    readyMs: ready.updatedAt - ready.createdAt,
    attachMs: start.updatedAt - start.createdAt,
    totalMs: start.updatedAt - workspace.createdAt,
    waitedMs: typeof waitedMs === 'number' ? waitedMs : null,
  };
}

function describeDurations(durations: ReturnType<typeof launchDurations>): string {
  const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} 秒`;
  return (
    `准备 ${seconds(durations.prepareMs)}，开终端 ${seconds(durations.openMs)}，等就绪 ${seconds(durations.readyMs)}`
    + `（账本记的等待 ${durations.waitedMs === null ? '没有记' : seconds(durations.waitedMs)}），挂派工 ${seconds(durations.attachMs)}；`
    + `从建工作区到挂上派工共 ${seconds(durations.totalMs)}`
  );
}

/** 一个终端此刻的状态，读一次。 */
async function terminalStatus(terminal: string): Promise<string | undefined> {
  const read = await shared.orcaReal.terminalRead({ terminal, limit: 5 });
  const status: unknown = read.raw.terminal.status;
  return typeof status === 'string' ? status : undefined;
}

/** 等一个终端退出，最多等 10 秒；返回最后一次读到的状态。 */
async function waitTerminalExited(terminal: string): Promise<string | undefined> {
  let status: string | undefined;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    status = await terminalStatus(terminal);
    if (status === 'exited') {
      break;
    }
    await sleep(500);
  }
  return status;
}

/** 等派工离开活动状态，最多 5 分钟；每 3 秒查一次。返回最终的状态、阶段和查了多少秒。 */
async function waitWorkerSettled(dispatch: string): Promise<{ state: string; stage: string | null; seconds: number }> {
  const startedAt = Date.now();
  for (;;) {
    const worker = (await shared.orcaReal.workerShow(dispatch)).raw.worker;
    if (!ACTIVE_WORKER_STATES.has(worker.state)) {
      return {
        state: worker.state,
        stage: typeof worker.stage === 'string' ? worker.stage : null,
        seconds: Math.round((Date.now() - startedAt) / 1000),
      };
    }
    if (Date.now() - startedAt > 300_000) {
      throw new Error(`等待派工做完回报超时(state=${worker.state}): ${dispatch}`);
    }
    await sleep(3_000);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Orca 给一个派工报的活动（working、idle、done）。适配层解析后的 worker-show 回执只带 state、
 * stage、lastError，没有 activity，验收标准 C2 的后半句却要看它，所以这里直接读 Orca 命令行的
 * 回执。可执行文件的路径用适配器的缺省值，和 shared.orcaReal 调的是同一个命令。回执不是预期的
 * 形状时返回 null。
 */
async function orcaActivityOf(dispatch: string): Promise<string | null> {
  const { stdout } = await execFileAsync(
    DEFAULT_ORCA_PATH,
    ['orchestration', 'worker-show', '--dispatch', dispatch, '--json'],
    { timeout: 60_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
  );
  const envelope: unknown = JSON.parse(stdout);
  const result: unknown = isPlainObject(envelope) ? envelope['result'] : undefined;
  if (!isPlainObject(envelope) || envelope['ok'] !== true || !isPlainObject(result)) {
    return null;
  }
  const activity = result['activity'];
  return typeof activity === 'string' ? activity : null;
}

/**
 * 等 Orca 报的派工活动离开 working，最多等 60 秒；每 3 秒查一次。做完之后见到的是 idle 或 done。
 * 不等不行：实测执行者做完回报之后，状态先变成 succeeded，活动要再过几秒才从 working 变成
 * idle（2026-11-27 实验九：第 35 秒还是 working，第 45 秒是 idle）。
 */
async function waitOrcaActivityIdle(dispatch: string): Promise<{ activity: string; seconds: number }> {
  const startedAt = Date.now();
  for (;;) {
    const activity = await orcaActivityOf(dispatch);
    if (activity === 'idle' || activity === 'done') {
      return { activity, seconds: Math.round((Date.now() - startedAt) / 1000) };
    }
    if (Date.now() - startedAt > 60_000) {
      throw new Error(`等满 60 秒，派工 ${dispatch} 在 Orca 里的活动还是 ${activity ?? '没有报'}，没有回到空闲}`);
    }
    await sleep(3_000);
  }
}

function isInactive(err: unknown): boolean {
  return err instanceof OrcaAdapterError && (err.detail.orcaErrorCode === 'dispatch_inactive' || /cannot stop from starting/.test(err.message));
}

/** Orca 派工清单里的一行。 */
type ListedWorker = NonNullable<WorkerListReceipt['workers']>[number];

/**
 * 一条派工挂在哪个 gov 开的终端上；不是挂在 gov 开的终端上的返回 undefined。两处找：夹具自己记的
 * 「派工号到终端」对照，和 Orca 派工清单里的终端句柄。评审者的派工挂在夹具另建的 Orca 任务下，
 * 夹具的对照里照样有它。
 */
function govTerminalOf(rail: Rail, dispatch: string, listed: readonly ListedWorker[]): string | undefined {
  const handle =
    rail.orca.terminalOfDispatch(dispatch)
    ?? listed.find((worker) => worker.dispatchId === dispatch)?.agentTerminalHandle
    ?? undefined;
  return handle !== undefined && rail.orca.terminalHandles.includes(handle) ? handle : undefined;
}

/** 等派工离开活动状态，最多等 10 秒；每 500 毫秒查一次。 */
async function waitDispatchNotActive(dispatch: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const state = (await shared.orcaReal.workerShow(dispatch)).raw.worker.state;
    if (!ACTIVE_WORKER_STATES.has(state)) {
      return;
    }
    await sleep(500);
  }
}

/** 停一个派工。刚生成的派工处在启动中，Orca 不让停，等它离开启动阶段再停；等待合计上限 90 秒。 */
async function stopPastStart(dispatch: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await shared.orcaReal.workerStop(dispatch);
      return;
    } catch (err) {
      const stillStarting = err instanceof OrcaAdapterError && /cannot stop from starting/.test(err.message);
      if (!stillStarting) {
        throw err;
      }
      if (attempt >= 180) {
        throw new Error(`等满 90 秒，派工 ${dispatch} 还在启动中，没有停下: ${err.message}`, { cause: err });
      }
      await sleep(500);
    }
  }
}

/**
 * 结束一条派工，收尾钩子里每一条派工都走这里，用例中途失败留下的评审派工也一样。
 *
 * 先查它挂在哪个终端上。挂在 gov 开的终端上的，Orca 停不掉它，要先关终端；关掉之后要等：等终端
 * 退出，等派工不再活动，然后才停派工。20:59 那一轮运行里，用例②中途超时退出，评审派工留到钩子
 * 里，钩子对它的停止命令被 Orca 拒绝，回的是 stop_unknown、「The worker terminal is external; no
 * terminal was closed」。这里把两种可能都挡住：没有认出它挂在 gov 开的终端上；关终端的效果没有
 * 来得及生效。读到的终端已经退出的不再关。
 */
async function endDispatch(rail: Rail, dispatch: string, listed: readonly ListedWorker[]): Promise<void> {
  const handle = govTerminalOf(rail, dispatch, listed);
  if (handle === undefined) {
    await stopPastStart(dispatch);
    return;
  }
  if ((await terminalStatus(handle)) !== 'exited') {
    await shared.orcaReal.terminalClose(handle);
  }
  const terminalState = await waitTerminalExited(handle);
  if (terminalState !== 'exited') {
    throw new Error(`终端 ${handle} 关掉之后没有退出，最后一次读到的状态是 ${String(terminalState)}；派工 ${dispatch} 没有停`);
  }
  // 等 Orca 把这个派工记成已结束。10 秒后它还在活动状态，就照常交给停止命令：还在启动中的，停止
  // 命令会接着等；别的状态停止命令会报错，错误交上去。
  await waitDispatchNotActive(dispatch);
  await stopPastStart(dispatch);
}

/**
 * 把这一条 rail 上的派工都结束并释放：先后续派工（它可能持有终端），再原派工。每一条都先关终端、
 * 等退出，再停；全部停过之后再逐条释放。Orca 的后续派工只在 worker 回报时还有没读的消息才会
 * 出现，所以列出来几个就处理几个。
 *
 * 一条派工上出的错不挡住后面的派工，也不挡住钩子后面的步骤：错误收集起来交给钩子，由钩子和
 * 别的错误一起报。
 */
async function settleDispatches(rail: Rail): Promise<unknown[]> {
  const errors: unknown[] = [];
  const known = rail.orca.realStarts;
  let listed: readonly ListedWorker[] = [];
  try {
    listed = (await shared.orcaReal.workerList({ run: shared.runId })).raw.workers ?? [];
  } catch (err) {
    errors.push(err);
  }
  const followUps = listed.map((worker) => worker.dispatchId).filter((id) => !known.includes(id));
  const order = [...followUps, ...known];
  for (const dispatch of order) {
    try {
      await endDispatch(rail, dispatch, listed);
    } catch (err) {
      if (!isInactive(err)) {
        errors.push(err);
      }
    }
  }
  for (const dispatch of order) {
    await shared.orcaReal.workerRelease(dispatch).catch((err: unknown) => {
      if (!isInactive(err)) {
        errors.push(err);
      }
    });
  }
  return errors;
}

/**
 * 验收标准 C2 的另一半：收尾之后，这个任务名下真实启动过的派工在 Orca 里都不再活动。派工释放
 * 后留在 Orca 的表里是 retained（挂在 gov 开的终端上的派工释放回的就是它），不要求它消失。
 * 每个派工结算后的样子打到标准错误里，留给实测记录。
 */
async function assertOrcaActivitySettled(rail: Rail): Promise<void> {
  for (const dispatch of rail.orca.realStarts) {
    const shown = await shared.orcaReal.workerShow(dispatch);
    console.error(`命令路线：收尾之后派工 ${dispatch} 在 Orca 里是 ${JSON.stringify(shown.raw.worker)}。`);
    assert.ok(!ACTIVE_WORKER_STATES.has(shown.raw.worker.state), `收尾之后派工 ${dispatch} 仍在活动: ${shown.raw.worker.state}`);
  }
}

/**
 * 一次认领确实走了命令路线：gov 原样交出命令、在同一个工作区选择器上开终端、句柄先记进步骤账本、
 * 派工真实挂在终端上、attempt 事件带着终端。index 是这个任务里第几次开终端，从 0 数。
 */
function assertLaunchedViaCommand(rail: Rail, launched: Launched, index: number): string {
  const created = rail.orca.terminalCreateCalls[index];
  const handle = rail.orca.terminalHandles[index];
  const placed = rail.orca.commandWorktrees[index];
  const start = rail.orca.terminalStarts[index];
  assert.ok(created !== undefined && handle !== undefined && placed !== undefined && start !== undefined, `应有第 ${index + 1} 次开终端`);
  assert.equal(created.command, FIXTURE_COMMAND_LAUNCH, '命令原样交给终端，gov 不改写');
  assert.equal(launched.terminalHandle, handle, '认领记下的是 gov 开的那个终端');
  assert.equal(start.terminal, handle, '派工挂在这个终端上');
  const operation = shared.db
    .prepare('SELECT status, receipt_json FROM operations WHERE request_id = ?')
    .get(`claim:${launched.claimId}:terminal-create`);
  assert.equal(String(operation?.status), 'CONFIRMED', '开终端这一步在步骤账本里确认过');
  const refs = (JSON.parse(String(operation?.receipt_json ?? 'null')) as { body?: { refs?: Record<string, unknown> } } | null)?.body?.refs;
  assert.equal(refs?.terminal, handle, '步骤账本里记着终端句柄');
  assert.equal(refs?.command, FIXTURE_COMMAND_LAUNCH, '步骤账本里原样记着命令');
  assert.equal(refs?.worktree, created.worktree);
  assert.ok(fs.existsSync(placed.path), '终端开在放置翻译后的嵌套工作树里');
  assert.notEqual(placed.path, created.worktree.replace(/^path:/, ''), '嵌套工作树不是 gov 的工作区');
  assert.ok(rail.orca.realStarts.includes(launched.dispatchId), '派工真实挂在终端上');
  const attempt = taskEvents(shared, rail.taskId, 'claim_worker_start').find((event) => event['claimId'] === launched.claimId);
  assert.equal(attempt?.['launchTerminal'], handle);
  assert.equal(attempt?.['command'], FIXTURE_COMMAND_LAUNCH);
  return handle;
}

/** 取消任务、归档、全量清理，返回清理回执。测试不先去停派工：挂在 gov 开的终端上的派工由 gov 的派工项关终端来结束。 */
async function cancelAndCleanUp(rail: Rail, config: GovConfig = rail.config) {
  await createSubmissionService({ db: shared.db, config, jj: rail.jj }).cancel({ taskId: rail.taskId, session: OPERATOR_SESSION });
  archiveTask(cleanupDepsFor(rail, config), { taskId: rail.taskId, actor: 'gov-it' });
  consumeCleanupIntents(cleanupDepsFor(rail, config), { taskId: rail.taskId, actor: 'gov-it' });
  scheduleCleanup(cleanupDepsFor(rail, config), rail.taskId, { kind: 'full' }, 'gov-it');
  return runCleanup(cleanupDepsFor(rail, config), { taskId: rail.taskId, actor: 'gov-it' });
}

/**
 * 核对收尾确实处理了这些终端：gov 关过的终端都在这几个里、各至多一次；每个终端都有一条收尾
 * 事件，并且确实退出。实测 gov 开的终端不会随派工结束自己退出，要 gov 去关；读终端状态时已经
 * 退出的，gov 不再关，事件里记 alreadyExited。每个终端走的是哪一种，打到标准错误里。
 */
async function assertTerminalClosedAtCleanup(rail: Rail, handles: readonly string[], dispatchIds: readonly string[]): Promise<void> {
  const closed = rail.orca.terminalCloseCalls;
  assert.ok(
    closed.every((handle) => handles.includes(handle)),
    `gov 关掉的应当只是它为这个任务开的终端，实际关了: ${closed.join(', ')}`,
  );
  assert.equal(new Set(closed).size, closed.length, '同一个终端 gov 至多关一次');
  const closedEvents = taskEvents(shared, rail.taskId, 'cleanup_command_terminal_closed');
  for (const handle of handles) {
    const event = closedEvents.find(
      (candidate) => candidate['terminal'] === handle && dispatchIds.includes(String(candidate['dispatchId'])),
    );
    assert.ok(event !== undefined, `应记下是哪个派工的收尾处理了终端 ${handle}: ${JSON.stringify(closedEvents)}`);
    const status = await waitTerminalExited(handle);
    assert.equal(status, 'exited', `收尾之后终端 ${handle} 应已退出，最后一次读到的状态是 ${String(status)}`);
    console.error(
      `命令路线：终端 ${handle} 在收尾时${event['alreadyExited'] === true ? '已经退出，gov 读取状态后不再关' : '由 gov 的派工项关掉'}。`,
    );
  }
}

test('命令路线 ①：执行者用一条带别名的命令真实启动；任务取消时 gov 自己收尾一个还挂在终端上的派工', async () => {
  const rail = await buildRail(shared, 'cmd-executor');
  await declare(rail, commandSpec(rail, { executor: COMMAND_ROLE }));
  const claims = claimsFor(rail);

  let claim: ClaimResult;
  try {
    claim = await claims.claim(COORD_SESSION, { taskId: rail.taskId });
  } catch (err) {
    throw explainLaunchFailure(err);
  }
  const durations = launchDurations(claim.claimId);
  console.error(`命令路线①：${describeDurations(durations)}。`);
  assert.ok(claim.workType === 'engineering', '命令路线只接工程任务');
  assert.equal(claim.status, 'DISPATCHED');
  const handle = assertLaunchedViaCommand(rail, { claimId: claim.claimId, dispatchId: claim.dispatchId, terminalHandle: claim.terminalHandle }, 0);
  assert.deepEqual(rail.orca.terminalCloseCalls, [], '执行者在用这个终端，启动时不关');

  // 测试不去停派工。受控指令是发一次 worker_done 然后保持空闲，执行者这时多半还没做完；做完没
  // 做完都记下来，收尾之后对照。
  const stateBefore = (await shared.orcaReal.workerShow(claim.dispatchId)).raw.worker.state;
  const wasRunning = ACTIVE_WORKER_STATES.has(stateBefore);
  console.error(`命令路线①：收尾之前派工的状态是 ${stateBefore}。`);
  assert.ok(wasRunning || stateBefore === 'succeeded', `收尾之前派工的状态应在活动中或已做完: ${stateBefore}`);

  const cleanup = await cancelAndCleanUp(rail);

  assert.equal(cleanup.failed, 0, `清理项应全部 done: ${JSON.stringify(cleanup.items)}`);
  // 派工项先关终端，再停派工、再释放派工（2026-11-29 实测：这种派工 Orca 停不掉，关终端它才结束）。
  assert.deepEqual(rail.orca.terminalCloseCalls, [handle], 'gov 在收尾时关掉了这个终端');
  assert.deepEqual(taskEvents(shared, rail.taskId, 'cleanup_command_terminal_closed'), [
    { terminal: handle, dispatchId: claim.dispatchId, closedBy: 'dispatch' },
  ]);
  const stateAfter = (await shared.orcaReal.workerShow(claim.dispatchId)).raw.worker.state;
  assert.equal(stateAfter, wasRunning ? 'failed' : 'succeeded', wasRunning ? '还挂着的派工随终端关闭结束' : '已经结算的派工不因关终端改变');
  await assertTerminalClosedAtCleanup(rail, [handle], [claim.dispatchId]);
  const dev = workspaceRow(shared, claim.workspace.workspaceId);
  assert.ok(dev?.env_instance_id != null, '认领工作区行应有容器号');
  assert.equal(await envExists(dev.env_instance_id), false, '开发容器应已销毁');
  assert.equal(fs.existsSync(dev.host_path), false, 'gov 的工作区目录已删除');
  assert.deepEqual(await jjWorkspaceNames(rail), ['default'], 'jj 工作区应回基准');
  await assertOrcaActivitySettled(rail);
});

test('命令路线 ①b：执行者经 gov 的流程做完回报，Orca 的活动回到空闲；之后 gov 收尾时关掉终端', async () => {
  const rail = await buildRail(shared, 'cmd-executor-done');
  await declare(rail, commandSpec(rail, { executor: COMMAND_ROLE }));
  const claims = claimsFor(rail);

  let claim: ClaimResult;
  try {
    claim = await claims.claim(COORD_SESSION, { taskId: rail.taskId });
  } catch (err) {
    throw explainLaunchFailure(err);
  }
  const durations = launchDurations(claim.claimId);
  console.error(`命令路线①b：${describeDurations(durations)}。`);
  assert.ok(claim.workType === 'engineering', '命令路线只接工程任务');
  assert.equal(claim.status, 'DISPATCHED');
  const handle = assertLaunchedViaCommand(rail, { claimId: claim.claimId, dispatchId: claim.dispatchId, terminalHandle: claim.terminalHandle }, 0);
  assert.deepEqual(rail.orca.terminalCloseCalls, [], '执行者在用这个终端，启动时不关');

  // 执行者真的在终端里干活：受控指令是查一次消息、发一次 worker_done（succeeded），然后保持空闲。
  // 验收标准 C2 的后半句「任务做完后 Orca 的活动状态回到空闲」由这里覆盖。评审者覆盖不了：它起来
  // 之后要等协调者的评审指令，不回报（findings 的 F22）。
  await claims.accept({ taskId: rail.taskId, claimId: claim.claimId, tokenClaimId: claim.claimId, session: EXEC_SESSION });
  const settled = await waitWorkerSettled(claim.dispatchId);
  console.error(`命令路线①b：accept 之后 ${settled.seconds} 秒内查到执行者做完回报（每 3 秒查一次），在 Orca 里是 ${settled.state}、${String(settled.stage)}。`);
  assert.equal(settled.state, 'succeeded', `执行者应做完并回报: ${settled.state}`);
  assert.equal(settled.stage, 'settled');
  assert.equal(taskStatus(shared, rail.taskId), 'ACTIVE');
  const activity = await waitOrcaActivityIdle(claim.dispatchId);
  console.error(`命令路线①b：此后又过了 ${activity.seconds} 秒，Orca 报的活动是 ${activity.activity}（每 3 秒查一次）。`);
  assert.equal(await terminalStatus(handle), 'running', '执行者做完了，它的终端还开着');

  // 收尾：测试不停派工，也不关终端。终端由 gov 的派工项关掉；已经结算的派工不因关终端改成失败
  // （2026-11-29 实测）。
  const cleanup = await cancelAndCleanUp(rail);

  assert.equal(cleanup.failed, 0, `清理项应全部 done: ${JSON.stringify(cleanup.items)}`);
  assert.deepEqual(rail.orca.terminalCloseCalls, [handle], '终端还开着，gov 在收尾时关掉了它');
  assert.deepEqual(taskEvents(shared, rail.taskId, 'cleanup_command_terminal_closed'), [
    { terminal: handle, dispatchId: claim.dispatchId, closedBy: 'dispatch' },
  ]);
  const after = (await shared.orcaReal.workerShow(claim.dispatchId)).raw.worker;
  assert.equal(after.state, 'succeeded', '关终端不改变已经结算的派工');
  assert.equal(after.stage, 'settled');
  await assertTerminalClosedAtCleanup(rail, [handle], [claim.dispatchId]);
  const dev = workspaceRow(shared, claim.workspace.workspaceId);
  assert.ok(dev?.env_instance_id != null, '认领工作区行应有容器号');
  assert.equal(await envExists(dev.env_instance_id), false, '开发容器应已销毁');
  assert.equal(fs.existsSync(dev.host_path), false, 'gov 的工作区目录已删除');
  assert.deepEqual(await jjWorkspaceNames(rail), ['default'], 'jj 工作区应回基准');
  await assertOrcaActivitySettled(rail);
});

test('命令路线 ②：评审者用一条带别名的命令真实启动一次', async () => {
  const rail = await buildRail(shared, 'cmd-reviewer');
  await declare(rail, commandSpec(rail, { reviewer: COMMAND_ROLE }));
  const claims = claimsFor(rail);
  // 执行者不写命令，还是 --agent 路线（夹具的占位执行者）。
  const claim = await claims.claim(COORD_SESSION, { taskId: rail.taskId });
  assert.ok(claim.workType === 'engineering');
  await claims.accept({ taskId: rail.taskId, claimId: claim.claimId, tokenClaimId: claim.claimId, session: EXEC_SESSION });
  assert.equal(rail.orca.terminalCreateCalls.length, 0, '执行者没有走命令路线');

  // 模拟执行者交活：写工作文件和产物，提交评审。
  const dev = workspaceRow(shared, claim.workspace.workspaceId);
  assert.ok(dev !== undefined);
  fs.writeFileSync(join(dev.host_path, 'src', 'a', 'hello-cmd-reviewer.ts'), "export const scenario = 'cmd-reviewer';\n");
  const report = '# report cmd-reviewer\n内容\n';
  fs.mkdirSync(join(dev.host_path, 'out'), { recursive: true });
  fs.writeFileSync(join(dev.host_path, 'out', 'report.md'), report);
  const submitted = await createSubmissionService({ db: shared.db, config: rail.config, jj: rail.jj, stepTimeoutMs: 120_000 }).submit({
    taskId: rail.taskId,
    claimId: claim.claimId,
    tokenClaimId: claim.claimId,
    session: EXEC_SESSION,
    evidenceManifest: [
      { criterionId: 'cmd-1', exitCode: 0 },
      { criterionId: 'art-1', artifactHash: sha256(report) },
    ],
  });
  assert.ok(isSubmitAccepted(submitted), `submit 不应要求 rebase: ${JSON.stringify(submitted)}`);

  // 建评审：评审者走命令路线，真实启动。执行者的派工这时没有结算，Orca 不允许在同一个任务上
  // 再派评审者（发现 G）；夹具给评审派工另建一个 Orca 任务。
  rail.jj.armEditOnNextRevAdd = true;
  const reviews = createReviewService({
    db: shared.db,
    config: rail.config,
    orca: rail.orca,
    jj: rail.jj,
    env: shared.env,
    trustProvision: noOpTrust,
    stepTimeoutMs: 120_000,
    commandRequestBudgetMs: REQUEST_BUDGET_MS,
  });
  let session: ReviewSessionResult;
  try {
    session = await reviews.onMergeReady({ taskId: rail.taskId, session: 'gov-poll' });
  } catch (err) {
    throw explainLaunchFailure(err);
  }
  const created = rail.orca.terminalCreateCalls[0];
  const handle = rail.orca.terminalHandles[0];
  const start = rail.orca.terminalStarts[0];
  assert.ok(created !== undefined && handle !== undefined && start !== undefined, '建评审时开了一个终端，并把派工挂了上去');
  assert.equal(created.command, FIXTURE_COMMAND_LAUNCH);
  assert.equal(created.title, `gov reviewer ${rail.taskId}`);
  const reviewWorkspace = workspaceRow(shared, session.workspaceId);
  assert.ok(reviewWorkspace !== undefined, '评审工作区行存在');
  assert.equal(created.worktree, `path:${reviewWorkspace.host_path}`, '用评审工作区的选择器开终端');
  // gov 传给 Orca 的还是执行者的任务号：gov 这一侧没有改，另建任务的是夹具。
  const executorOrcaTask = String(shared.db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(rail.taskId)?.orca_task_id);
  assert.equal(start.task, executorOrcaTask, 'gov 评审派工时传的是执行者的 Orca 任务号');
  assert.equal(rail.orca.reviewOrcaTasks.length, 1, '夹具给评审派工另建了一个 Orca 任务');
  assert.equal(rail.orca.reviewOrcaTasks[0]?.govTaskId, executorOrcaTask);
  assert.notEqual(rail.orca.reviewOrcaTasks[0]?.taskId, executorOrcaTask, '评审派工不在执行者的任务上');
  assert.equal(
    taskEvents(shared, rail.taskId, 'review_created')[0]?.['launchTerminal'],
    handle,
    '评审会话记下 gov 开的终端，收尾时按它关',
  );
  assert.ok(rail.orca.realStarts.includes(session.dispatchId), '评审派工真实挂在终端上');
  assert.equal(taskStatus(shared, rail.taskId), 'REVIEW_REQUESTED');

  // 评审者不会自己回报。它的会话记录显示（findings 的 F22，2026-11-29，Orca 1.4.282）：收到任务
  // 后 5.2 秒就结束了回合，只调了一次 orca orchestration check 查协调者的消息，结果是 No messages，
  // 回复「协调者尚未发来评审指令，当前保持空闲」。这是评审流程的正常行为：建评审会话只是把评审者
  // 启动起来，它要等协调者发评审指令才开始评审。所以这里不等它回报。15:45 之后三次运行的日志里，
  // 收尾时是 succeeded、settled 的那个派工是同一个用例里占位执行者的，不是评审者的；评审者的派工
  // 那三次是被测试关掉终端结束的。
  // 评审者的终端不由测试去关，留给 gov 的评审侧收尾去关。先记下它此刻还开着、派工还在活动中，
  // 收尾之后对照。
  const terminalBefore = await terminalStatus(handle);
  const reviewerBefore = (await shared.orcaReal.workerShow(session.dispatchId)).raw.worker;
  console.error(`命令路线②：收尾之前评审终端的状态是 ${String(terminalBefore)}，评审派工 ${session.dispatchId} 在 Orca 里是 ${JSON.stringify(reviewerBefore)}。`);
  assert.equal(terminalBefore, 'running', '收尾之前评审者的终端还开着');
  assert.ok(ACTIVE_WORKER_STATES.has(reviewerBefore.state), `收尾之前评审派工还在活动中: ${reviewerBefore.state}`);

  // 这一轮评审的结论照旧由脚本给出。
  await reviews.reviewAccept({
    taskId: rail.taskId,
    reviewId: session.reviewId,
    tokenReviewId: session.reviewId,
    session: session.reviewerCapabilityId ?? 'reviewer',
  });
  const manual = manualApprove(
    { db: shared.db },
    { taskId: rail.taskId, criterionId: 'man-1', session: OPERATOR_SESSION, note: '集成测试人工核验' },
  );
  const verdict = await reviews.reviewSubmit({
    taskId: rail.taskId,
    reviewId: session.reviewId,
    tokenReviewId: session.reviewId,
    session: session.reviewerCapabilityId ?? 'reviewer',
    payload: {
      verdict: 'approved',
      findings: [],
      evidence: [
        { criterionId: 'cmd-1', exitCode: 0 },
        { criterionId: 'art-1', artifactHash: sha256(report) },
        { criterionId: 'man-1', manualDecisionId: manual.manualDecisionId },
      ],
      reportRef: `gov-it://${rail.taskId}/review-report`,
    },
  });
  assert.equal(verdict.taskStatus, 'APPROVED');

  // 评审资源收尾。评审者挂在 gov 开的终端上，Orca 停不掉它：派工项先关终端，关终端就是停它；
  // 再停派工、释放派工，然后回收容器和工作区。
  consumeCleanupIntents(cleanupDepsFor(rail), { taskId: rail.taskId, actor: 'gov-it' });
  const reviewCleanup = await runCleanup(cleanupDepsFor(rail), { taskId: rail.taskId, actor: 'gov-it' });
  assert.equal(reviewCleanup.failed, 0, `评审侧清理项应全部 done: ${JSON.stringify(reviewCleanup.items)}`);
  await assertTerminalClosedAtCleanup(rail, [handle], [session.dispatchId]);
  assert.deepEqual(rail.orca.terminalCloseCalls, [handle], '评审者的终端是 gov 在收尾时关掉的');
  // 事件里没有 alreadyExited：gov 关之前读到终端还在运行，这次是它关掉的。
  assert.deepEqual(taskEvents(shared, rail.taskId, 'cleanup_command_terminal_closed'), [
    { terminal: handle, dispatchId: session.dispatchId, closedBy: 'dispatch' },
  ]);
  // 关之后派工在 Orca 里是 failed、process_exited：评审者没有回报，是随终端关闭结束的。
  const reviewerAfter = (await shared.orcaReal.workerShow(session.dispatchId)).raw.worker;
  console.error(`命令路线②：收尾之后评审派工 ${session.dispatchId} 在 Orca 里是 ${JSON.stringify(reviewerAfter)}。`);
  assert.equal(reviewerAfter.state, 'failed', '评审派工随终端关闭结束');
  assert.equal(reviewerAfter.stage, 'process_exited');
  assert.ok(reviewWorkspace.env_instance_id != null, '评审工作区行应有容器号');
  assert.equal(await envExists(reviewWorkspace.env_instance_id), false, '评审容器应已销毁');
  assert.equal(fs.existsSync(reviewWorkspace.host_path), false, '评审工作区目录已删除');
  await assertOrcaActivitySettled(rail);
});

test('命令路线 ③：执行者还挂在终端上时换发，gov 先关旧终端再结算，新执行者再走一次命令路线', async () => {
  const rail = await buildRail(shared, 'cmd-replace');
  await declare(rail, commandSpec(rail, { executor: COMMAND_ROLE }));
  const claims = claimsFor(rail);
  let claim: ClaimResult;
  try {
    claim = await claims.claim(COORD_SESSION, { taskId: rail.taskId });
  } catch (err) {
    throw explainLaunchFailure(err);
  }
  const firstTerminal = assertLaunchedViaCommand(rail, { claimId: claim.claimId, dispatchId: claim.dispatchId, terminalHandle: claim.terminalHandle }, 0);

  // 认领进 ACTIVE，这是换发的入口条件。测试不去停旧执行者：它还挂在终端上。
  await claims.accept({ taskId: rail.taskId, claimId: claim.claimId, tokenClaimId: claim.claimId, session: EXEC_SESSION });
  assert.equal(taskStatus(shared, rail.taskId), 'ACTIVE');
  const stateBefore = (await shared.orcaReal.workerShow(claim.dispatchId)).raw.worker.state;
  const wasRunning = ACTIVE_WORKER_STATES.has(stateBefore);
  console.error(`命令路线③：换发之前旧派工的状态是 ${stateBefore}。`);

  let replaced: ReplaceExecutorResult;
  try {
    replaced = await recoveryFor(rail).replaceExecutor({ taskId: rail.taskId, session: OPERATOR_SESSION });
  } catch (err) {
    throw explainLaunchFailure(err);
  }
  console.error(`命令路线③：新认领 ${describeDurations(launchDurations(replaced.newClaimId))}（不含结算旧派工的时间）。`);
  assert.notEqual(replaced.newClaimId, claim.claimId);
  assert.equal(replaced.claimStatus, 'ACTIVE');
  assert.equal(String(shared.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claim.claimId)?.status), 'FENCED');
  assert.equal(replaced.settlement?.via, 'terminal', '旧派工是先关终端再结算的');
  // 旧派工挂在 gov 开的终端上，Orca 停不掉：换发时 gov 先关掉旧终端，执行者还在运行也能换发。
  assert.deepEqual(rail.orca.terminalCloseCalls, [firstTerminal], '换发结算旧派工时 gov 关掉了旧终端');
  assert.equal(await waitTerminalExited(firstTerminal), 'exited', '旧终端已退出');
  const oldStateAfter = (await shared.orcaReal.workerShow(claim.dispatchId)).raw.worker.state;
  assert.equal(oldStateAfter, wasRunning ? 'failed' : 'succeeded');
  const newTerminalHandle = String(
    shared.db.prepare('SELECT terminal_handle FROM claims WHERE claim_id = ?').get(replaced.newClaimId)?.terminal_handle,
  );
  const secondTerminal = assertLaunchedViaCommand(
    rail,
    { claimId: replaced.newClaimId, dispatchId: replaced.newDispatchId, terminalHandle: newTerminalHandle },
    1,
  );
  assert.notEqual(secondTerminal, firstTerminal, '换发开的是新终端，不复用旧认领的');
  // 重派关系：gov 自己记着，不向 Orca 传 retryOf（实测旧派工这样结算之后 Orca 任务是 ready，
  // 带 --retry-of 会被拒）。
  assert.equal(replaced.retryOf, claim.dispatchId, '返回值记着这是重派');
  assert.equal(rail.orca.terminalStarts[1]?.retryOf, undefined, '命令路线重派不向 Orca 传 retryOf');
  assert.equal(
    taskEvents(shared, rail.taskId, 'claim_worker_start').find((event) => event['claimId'] === replaced.newClaimId)?.['retryOf'],
    claim.dispatchId,
    '事件记着这是重派',
  );

  // 收尾：新执行者还挂在它的终端上，测试不去停。旧认领和新认领的派工项各处理自己的终端。
  const cleanup = await cancelAndCleanUp(rail);
  assert.equal(cleanup.failed, 0, `清理项应全部 done: ${JSON.stringify(cleanup.items)}`);
  await assertTerminalClosedAtCleanup(rail, [firstTerminal, secondTerminal], [claim.dispatchId, replaced.newDispatchId]);
  assert.deepEqual(await jjWorkspaceNames(rail), ['default']);
  await assertOrcaActivitySettled(rail);
});

test('命令路线 ④：别名不存在时失败关闭，不留终端、工作区、容器', async () => {
  const rail = await buildRail(shared, 'cmd-no-alias');
  const missing = 'gov_no_such_alias_xyz';
  await declare(rail, commandSpec(rail, { executor: { agent: 'claude', command: `${missing} --model glm-5.4` } }));
  const envCountBefore = shared.env.createdEnvIds.length;

  const err = await expectGovError(claimsFor(rail).claim(COORD_SESSION, { taskId: rail.taskId }), 'E_CLAIM_PREP_FAILED', '命令没有被执行');

  assert.ok(err.message.includes('command not found'), err.message);
  assert.ok(err.message.includes(`「${missing}」`), `错误信息点出没有找到的那个词: ${err.message}`);
  assert.ok(err.message.includes('别名不存在'), err.message);
  assert.equal(rail.orca.terminalCreateCalls.length, 1, '终端开出来了');
  const handle = rail.orca.terminalHandles[0];
  assert.ok(handle !== undefined);
  assert.deepEqual(rail.orca.terminalCloseCalls, [handle], '回滚之前先把终端关掉');
  assert.equal(rail.orca.realStarts.length, 0, '没有挂派工');
  assert.equal(Number(shared.db.prepare('SELECT COUNT(*) AS c FROM claims WHERE task_id = ?').get(rail.taskId)?.c), 0, '认领行已回滚');
  assert.equal(taskStatus(shared, rail.taskId), 'DECLARED', '任务回到可认领');
  assert.equal(
    Number(shared.db.prepare('SELECT COUNT(*) AS c FROM capabilities WHERE task_id = ?').get(rail.taskId)?.c),
    0,
    '没有签发令牌',
  );
  const govWorkspacePath = rail.orca.terminalCreateCalls[0]?.worktree.replace(/^path:/, '') ?? '';
  assert.ok(govWorkspacePath.length > 0, '开终端时用的是 gov 工作区的选择器');
  assert.equal(fs.existsSync(govWorkspacePath), false, 'gov 的工作区目录已删除');
  // 库是几个用例共用的，按这一条用例的工作区路径查它自己那一行。
  const workspace = shared.db.prepare('SELECT env_status, cleanup_status FROM workspaces WHERE host_path = ?').get(govWorkspacePath);
  assert.equal(String(workspace?.cleanup_status), 'released', '工作区行记为已回收');
  assert.equal(workspace?.env_status ?? null, null, '容器确认销毁');
  assert.ok(workspace?.env_instance_id === undefined || (await envExists(String(workspace.env_instance_id))) === false, '这个工作区的容器已销毁');
  // 容器的记录也是几个用例共用的。只查这一条用例自己创建的容器：前面用例的开发环境按设计要等任务收尾才销毁。
  // 先确认这条用例确实走到了建容器那一步，否则下面的循环是空的，什么也没查。
  const createdHere = shared.env.createdEnvIds.slice(envCountBefore);
  assert.ok(createdHere.length >= 1, '这条用例至少建了一个容器（执行者的开发环境）');
  for (const envId of createdHere) {
    assert.equal(await envExists(envId), false, `这条用例创建的容器应已销毁: ${envId}`);
  }
  assert.deepEqual(await jjWorkspaceNames(rail), ['default'], 'jj 工作区应回基准');
  const attempt = taskEvents(shared, rail.taskId, 'claim_worker_start')[0];
  assert.equal(attempt?.['state'], 'error');
  assert.equal(attempt?.['failedStage'], 'agent_ready');
  assert.equal(attempt?.['dispatchId'], null);
  const status = await waitTerminalExited(handle);
  assert.equal(status, 'exited', `失败关闭之后终端应已退出，最后一次读到的状态是 ${String(status)}`);
  await assertOrcaActivitySettled(rail);
});

// ---------------------------------------------------------------------------
// 回基准：派工和终端 / 嵌套工作树 / 容器、jj、Orca、信任种子、临时目录
// ---------------------------------------------------------------------------

after(async () => {
  const errors: unknown[] = [];
  for (const rail of shared.rails) {
    // 1. 派工：每一条都先查它挂在哪个终端上，挂在 gov 开的终端上的先关终端、等终端退出，再停、再
    //    释放；先后续派工再原派工。用例中途失败留下的派工也在这里结束。一条派工上的错不挡住后面
    //    的派工和后面的步骤，错误收集起来和别的一起报。然后逐个核对终端确实退出。给评审派工另建
    //    的 Orca 任务没有删除的命令（适配器的动词白名单里没有），它名下的派工停掉并释放之后，任务
    //    回到可以再派的状态，任务记录留在本测试的 Run 里。
    try {
      errors.push(...(await settleDispatches(rail)));
    } catch (err) {
      errors.push(err);
    }
    for (const handle of rail.orca.terminalHandles) {
      try {
        // 用例已经关过的终端再关一次，Orca 照样回成功（2026-11-29 实测），所以不计结果，只看状态。
        await shared.orcaReal.terminalClose(handle).catch(() => undefined);
        const status = await waitTerminalExited(handle);
        if (status !== 'exited') {
          errors.push(new Error(`终端 ${handle} 没有退出，最后一次读到的状态是 ${String(status)}`));
        }
      } catch (err) {
        errors.push(err);
      }
    }
    try {
      await assertOrcaActivitySettled(rail);
    } catch (err) {
      errors.push(err);
    }
    // 2. 命令路线的嵌套 git 工作树和它的分支。这个工作树是夹具用 git 建的，Orca 的清单里
    //    可能有它。先请 Orca 删一次（它不认这种工作树时会报错，不计），再用 git 删：目录已经被
    //    Orca 删掉时 git 的删除会失败，所以之后清一次登记。分支随工作树一起没了的时候就不删。
    //    最后核对清单回基准的是 teardownRails。
    for (const placed of rail.orca.commandWorktrees) {
      const git = (args: readonly string[]): Promise<{ stdout: string }> =>
        execFileAsync('git', [...args], { cwd: rail.repoDirReal, timeout: 60_000 });
      try {
        await shared.orcaReal.worktreeRm(placed.path).catch(() => undefined);
        await git(['worktree', 'remove', '--force', placed.path]).catch(() => undefined);
        await git(['worktree', 'prune']);
        const { stdout } = await git(['branch', '--list', placed.branch]);
        if (stdout.trim().length > 0) {
          await git(['branch', '-D', placed.branch]);
        }
      } catch (err) {
        errors.push(err);
      }
    }
  }
  // 3. 其余安全网。
  errors.push(...(await teardownRails(shared)));
  assert.deepEqual(errors, [], `回基准阶段不应有错误: ${errors.map((err) => (err instanceof GovError ? err.message : String(err))).join('; ')}`);
});
