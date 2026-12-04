/**
 * Orca CLI 适配层真实集成测试（T2.1）。fail-loud：Orca runtime 未启动直接红
 * （E_ORCA_RUNTIME_DOWN），不 skip。
 *
 * 资源边界：只在临时 Run + /tmp 临时 colocated 仓上操作；结束回基准——
 * release 全部 dispatch、删 Orca 自建工作树、project setup-delete 注销注册仓根、
 * 删除临时目录与 claude 工作区信任种子，并断言 worktree/repo 清单无残留。
 *
 * 运行前提：测试进程需处于 Orca 管理的终端会话中（orchestration 动词依赖
 * 发送方终端身份）；Orca 桌面运行中。
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { GovError } from '../../../src/domain/errors.ts';
import {
  announceDefaultEffortStart,
  assertShellStartupQuiet,
  FIXTURE_PLACEHOLDER_USES_DEFAULT,
} from '../lifecycle/fixture.ts';
import {
  assertOrcaVerbAllowed,
  createOrcaAdapter,
  DEFAULT_ORCA_PATH,
  OrcaAdapterError,
  predictWorktreePath,
  SEND_TYPE_WHITELIST,
  type CheckReceipt,
  type SendType,
  type TerminalReadReceipt,
  type WorkerSettleReceipt,
} from '../../../src/adapters/orca.ts';

const execFileAsync = promisify(execFile);

const adapter = createOrcaAdapter();

/**
 * 最小受控 worker 提示词：发送 worker_done（outcome=failed）→ 空闲。
 * 命令必须写全，不引用 Orca 注入的 preamble 里的命令。preamble 里的命令随 Orca 的版本和启动
 * 方式变，引用它会让 worker 找不到命令、停下不回报。Orca 1.4.280 上终端方式的说明给的是
 * `check --terminal <终端句柄>`，见下方归档。11-16 的事故是说明里的 check 命令文档只对终端类
 * 句柄展示，记在 test/integration/lifecycle/fixture.ts 的文件头。
 *
 * 占位值从 preamble 里取，只取两种模板都有的三样。preamble 随 Orca 启动执行者的方式而定
 * （2026-11-28 读过两种模板各一份会话记录）：终端方式的执行者（claude）说明里没有「Your Orca session ID」
 * 这一行，它的身份就是各条命令示例里 --from 后面的终端句柄；结构化方式的执行者（omp）那里是
 * orca_session_id: 开头的会话号。两种模板的命令示例里都有 --from 和 --dispatch-id，也都有
 * 「Your task ID」一行。之前写成取「Your Orca session ID」一行，在 claude 那种模板下那一行不存在，
 * 默认的高强度下模型自己猜对了才没暴露；换成 low 后模型照字面执行，回报就发不出去。
 * 两种模板的原文归档在 .gov/issues/gt-20261127-role-config/evidence/worker-preambles-20261128.md。
 */
const WORKER_SPEC = [
  '这是 gov 适配层集成测试的受控任务，只做下面一步，不做任何其他事：',
  '在本终端执行一次下面的命令。三个占位值都取自你收到的开头说明：<发送方> 是说明里任意一条命令示例中 --from 后面的值，原样照抄；<任务> 是「Your task ID」一行的取值；<派工> 是说明里命令示例中 --dispatch-id 后面的值。把尖括号一并替换掉，其余参数不改：',
  'orca orchestration send --from <发送方> --type worker_done --subject "gov 集成测试占位失败" --body "gov 集成测试占位失败" --task-id <任务> --dispatch-id <派工> --outcome failed',
  '发送后立即结束本轮并保持空闲。不处理任何消息、不回复任何问题，不轮询、不开始新工作。不要读文件、不要写文件、不要运行测试。',
  'Target: 无。Change: 无。Constraints: 只执行上述一步。Ownership: 无。Observable acceptance: 协调者收到 outcome=failed 的 worker_done。',
].join('\n');

interface Ctx {
  readonly tmpRoot: string; // /tmp 形态（未 realpath），用于验证路径归一化
  repoDir: string;
  readonly runObjective: string;
  repoId?: string;
  repoDisplayName?: string;
  runId?: string;
  taskId?: string;
  mismatchTaskId?: string;
  dispatchIds: string[];
  worktreeNames: string[];
}

/** 前置状态断言辅助：缺失即抛错（测试链断裂应 fail-loud）。 */
function req<T>(value: T | undefined, name: string): T {
  if (value === undefined) {
    throw new Error(`前置状态缺失: ${name}`);
  }
  return value;
}

/**
 * 本测试直接启动的派工之外、同一 Run 下的派工。实测过的是有没读的消息这一种：worker 回报时
 * 还有没读的消息，Orca 1.4.280 会用一个新任务（标题「New messages」）下的新派工，把这条消息
 * 再投递一遍，终端归属可能随之从原派工转到这个后续派工。依据是 gt-20261128-role-gaps 的
 * F7、F9、F13。没有没读的消息时会不会另起后续派工，没有实测，所以用例按「列出来几个就处理
 * 几个」写。
 */
async function listFollowUpDispatches(): Promise<string[]> {
  const list = await adapter.workerList({ run: req(ctx.runId, 'runId') });
  return (list.raw.workers ?? []).map((w) => w.dispatchId).filter((id) => !ctx.dispatchIds.includes(id));
}

/** 一个终端此刻的状态，读一次。 */
async function readTerminalStatus(terminal: string): Promise<string | undefined> {
  const read = await adapter.terminalRead({ terminal, limit: 5 });
  const status: unknown = read.raw.terminal.status;
  return typeof status === 'string' ? status : undefined;
}

/** 等一个终端退出，最多等 10 秒；返回最后一次读到的状态。 */
async function waitTerminalExited(terminal: string): Promise<string | undefined> {
  let status: string | undefined;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    status = await readTerminalStatus(terminal);
    if (status === 'exited') {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return status;
}

/** 等一个终端退出并断言。失败信息带上最后一次读到的状态。 */
async function assertTerminalExited(terminal: string): Promise<void> {
  const status = await waitTerminalExited(terminal);
  assert.equal(status, 'exited', `收尾之后终端 ${terminal} 应已退出，最后一次读到的状态是 ${String(status)}`);
}

/**
 * 原派工的释放回执：终端的归属已经转给了后续派工，这个派工不再持有终端。这是 Orca 的最终答复，
 * 后续派工释放之后也不会变：2026-11-29 实测，后续派工释放后每半秒问一次，问满 60 秒都是 retained。
 * 这个回执本身不说明终端的状态。实测里后续派工被停掉时终端就关了，释放之前已经退出；收尾钩子另外
 * 核对终端确实退出了。
 */
function retainedByFollowUp(raw: WorkerSettleReceipt): boolean {
  return raw.state === 'retained' && raw.reason === 'ownership_transferred';
}

/**
 * 停一个可能还在启动中的派工。Orca 不允许停启动中的派工，回执是 dispatch_inactive、
 * 「cannot stop from starting」。后续派工可能就是这种情况：它刚生成，用例就轮到收尾，
 * 而代理启动要十秒上下。等它离开启动阶段再停，等待时间合计上限 90 秒，每次调用 Orca 的
 * 时间不算在内。等满还在启动就换一个错误抛出：收尾钩子把带 dispatch_inactive 的错误当作
 * 「派工已经不活动，不用停」放过，而这里的派工还活着，要让钩子把它记成清理错误。
 */
async function stopAfterStart(dispatch: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await adapter.workerStop(dispatch);
      return;
    } catch (err) {
      const stillStarting = err instanceof OrcaAdapterError && /cannot stop from starting/.test(err.message);
      if (!stillStarting) {
        throw err;
      }
      if (attempt >= 180) {
        throw new Error(`等满 90 秒，派工 ${dispatch} 还在启动中，没有停下: ${err.message}`, { cause: err });
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

const stamp = `${Date.now()}`;
// 显式落在 /tmp（macOS 上是 /private/tmp 的符号链接），使路径归一化断言覆盖简报口径。
const ctx: Ctx = {
  tmpRoot: fs.mkdtempSync(join('/', 'tmp', `gov-t21-it-${stamp}-`)),
  repoDir: '',
  runObjective: `gov-t21-it-${stamp}`,
  dispatchIds: [],
  worktreeNames: [],
};
ctx.repoDir = join(ctx.tmpRoot, 'repo');

/** claude 工作区信任预置：Orca 以 TUI 启动 worker claude，未信任目录会卡信任对话框
 * （agent_readiness 失败 agent-trust-workspace）。种子写入 worker claude 实际使用的
 * 配置目录（继承的 CLAUDE_CONFIG_DIR）与默认 ~/.claude.json，结束只删除本测试加的键。 */
const trustSeeds = new Map<string, string[]>();

function seedClaudeWorkspaceTrust(paths: readonly string[]): void {
  const homes = new Set<string>([join(process.env['HOME'] ?? '', '.claude.json')]);
  const configDir = process.env['CLAUDE_CONFIG_DIR'];
  if (configDir !== undefined && configDir.length > 0) {
    homes.add(join(configDir, '.claude.json'));
  }
  for (const file of homes) {
    let cfg: { projects?: Record<string, unknown> } = {};
    try {
      cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as { projects?: Record<string, unknown> };
    } catch {
      cfg = {};
    }
    if (cfg.projects === undefined) {
      cfg.projects = {};
    }
    const added: string[] = [];
    for (const p of paths) {
      if (cfg.projects[p] === undefined) {
        cfg.projects[p] = { hasTrustDialogAccepted: true };
        added.push(p);
      }
    }
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
    trustSeeds.set(file, [...(trustSeeds.get(file) ?? []), ...added]);
  }
}

function removeClaudeWorkspaceTrustSeeds(): void {
  // 除了本测试写入的种子键，worker claude 会话退出时也会在临时仓/工作树路径下
  // 写入自己的 project 条目；一并清除（尽力而为，容忍与 claude 写盘的竞态）。
  const prefixes = [fs.realpathSync(ctx.tmpRoot)];
  for (const name of ctx.worktreeNames) {
    prefixes.push(predictWorktreePath(ctx.repoDisplayName ?? '', name));
  }
  const files = new Set<string>(trustSeeds.keys());
  const configDir = process.env['CLAUDE_CONFIG_DIR'];
  if (configDir !== undefined && configDir.length > 0) {
    files.add(join(configDir, '.claude.json'));
  }
  files.add(join(process.env['HOME'] ?? '', '.claude.json'));
  for (const file of files) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as { projects?: Record<string, unknown> };
      for (const key of Object.keys(cfg.projects ?? {})) {
        if (trustSeeds.get(file)?.includes(key) === true || prefixes.some((p) => key === p || key.startsWith(`${p}/`))) {
          delete cfg.projects?.[key];
        }
      }
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
    } catch {
      // 清理尽力而为：种子键本身只在临时工作树路径上，孤儿无害。
    }
  }
  trustSeeds.clear();
}

/** 断言抛出 GovError（适配器输入校验是 GovError/E_REQUEST_INVALID；CLI 侧是 OrcaAdapterError）。 */
function expectGovError(fn: () => unknown | Promise<unknown>): Promise<GovError> {
  return Promise.resolve()
    .then(fn)
    .then(
      () => assert.fail('期望抛出 GovError'),
      (err: unknown) => {
        assert.ok(err instanceof GovError, `期望 GovError，实际: ${String(err)}`);
        return err;
      },
    );
}

/** 断言抛出 OrcaAdapterError（CLI 调用/结构/门禁失败）。 */
function expectOrcaError(fn: () => unknown | Promise<unknown>): Promise<OrcaAdapterError> {
  return Promise.resolve()
    .then(fn)
    .then(
      () => assert.fail('期望抛出 OrcaAdapterError'),
      (err: unknown) => {
        assert.ok(err instanceof OrcaAdapterError, `期望 OrcaAdapterError，实际: ${String(err)}`);
        return err;
      },
    );
}

/** jj 可执行文件解析：测试进程的 PATH 可能不含 Homebrew（spawn ENOENT），按常见绝对路径回退。 */
function resolveJjBin(): string {
  const envBin = process.env['GOV_IT_JJ_BIN'];
  if (envBin !== undefined && envBin.length > 0) {
    return envBin;
  }
  for (const candidate of ['/opt/homebrew/bin/jj', '/usr/local/bin/jj']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'jj';
}

const jjBin = resolveJjBin();

interface InboxRow {
  readonly type: string;
  readonly to: string;
  readonly subject: string;
  readonly body: string;
}

/**
 * 只读地列出一个 Run 的邮件，包括发给其执行者的。适配层没有这个动词，这里直接调用 Orca 命令行，
 * 只用来核对投递。收件箱对每条正文只给 200 字的预览。
 */
async function orcaInbox(runId: string): Promise<InboxRow[]> {
  const { stdout } = await execFileAsync(DEFAULT_ORCA_PATH, ['orchestration', 'inbox', '--run', runId, '--limit', '200', '--json'], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  const envelope: unknown = JSON.parse(stdout);
  const messages = (envelope as { result?: { messages?: unknown } } | null)?.result?.messages;
  if (!Array.isArray(messages)) {
    throw new Error(`orca orchestration inbox 没有返回 messages 数组: ${stdout.slice(0, 200)}`);
  }
  return messages.map((message: unknown): InboxRow => {
    const row = message as { type?: unknown; to?: unknown; subject?: unknown; body?: unknown };
    return { type: String(row.type ?? ''), to: String(row.to ?? ''), subject: String(row.subject ?? ''), body: String(row.body ?? '') };
  });
}

function jj(repoDir: string, args: readonly string[]): Promise<{ stdout: string }> {
  return execFileAsync(jjBin, [...args], { cwd: repoDir, encoding: 'utf8', timeout: 60_000 });
}

test('doctor：runtime 就绪 + 版本与能力面；不可达 executable → E_ORCA_RUNTIME_DOWN', async () => {
  const receipt = await adapter.doctor();
  assert.equal(receipt.ok, true);
  assert.equal(receipt.runtimeState, 'ready');
  assert.match(receipt.appVersion ?? '', /^1\./);
  assert.ok(Array.isArray(receipt.capabilities));
  assert.ok(receipt.capabilities.length > 0);

  const broken = createOrcaAdapter({ orcaPath: '/nonexistent/orca-binary-for-gov-t21' });
  const err = await expectOrcaError(() => broken.doctor());
  assert.equal(err.code, 'E_ORCA_RUNTIME_DOWN');
});

test('禁用动词：task-update / dispatch --inject / orchestration reset 在白名单层抛错，不派生进程', () => {
  const forbiddenCases: readonly (readonly string[])[] = [
    ['orchestration', 'task-update', '--task', 'task_x', '--status', 'completed', '--json'],
    ['orchestration', 'dispatch', '--inject', '--task', 'task_x', '--terminal', 'term_x', '--json'],
    ['orchestration', 'reset', '--json'],
    ['orchestration', 'gate-resolve', '--json'],
    ['terminal', 'send', '--terminal', 'term_x', '--text', 'hi'],
  ];
  for (const args of forbiddenCases) {
    assert.throws(() => assertOrcaVerbAllowed([...args]), (err: unknown) => {
      assert.ok(err instanceof OrcaAdapterError);
      assert.equal(err.code, 'E_ORCA_FORBIDDEN_VERB');
      return true;
    }, `应拒绝: ${args.join(' ')}`);
  }
  // 白名单内的动词形态放行。
  assert.doesNotThrow(() => assertOrcaVerbAllowed(['status', '--json']));
  assert.doesNotThrow(() => assertOrcaVerbAllowed(['orchestration', 'worker-start', '--task', 't', '--json']));
  // send 面的 type 白名单（数据层防线）。
  assert.deepEqual([...SEND_TYPE_WHITELIST], ['status', 'merge_ready', 'question']);
});

test('路径归一化：/tmp 形态注册成功并归一为 realpath', async () => {
  // 临时 colocated 仓（探针口径 8）：.jj + .git 并存。
  fs.mkdirSync(ctx.repoDir, { recursive: true });
  await jj(ctx.repoDir, ['git', 'init', '--colocate']);
  fs.writeFileSync(join(ctx.repoDir, 'README.md'), `# gov-t21-it ${stamp}\n`);
  await jj(ctx.repoDir, ['commit', '-m', 'init']);
  // 此刻尚无 bookmark → 无默认 base ref，供失败回执测试使用。

  const added = await adapter.repoAdd(ctx.repoDir);
  assert.equal(added.ok, true);
  assert.ok(added.raw.repo.id.length > 0);
  assert.ok(!added.raw.repo.path.startsWith('/tmp/'), 'repo.path 应为 realpath（/private/tmp）形态');
  ctx.repoId = added.raw.repo.id;
  ctx.repoDisplayName = added.raw.repo.displayName ?? 'repo';

  const shown = await adapter.repoShow(ctx.repoDir);
  assert.equal(shown.raw.repo.id, ctx.repoId);
});

test('run-create + run-current：创建并绑定临时 Run', async () => {
  const created = await adapter.runCreate(ctx.runObjective);
  assert.equal(created.ok, true);
  assert.ok(created.raw.run.id.startsWith('run_'));
  assert.equal(created.raw.run.objective, ctx.runObjective);
  ctx.runId = created.raw.run.id;

  const current = await adapter.runCurrent();
  assert.equal(current.raw.run.id, ctx.runId);
});

test('task-create：任务落在当前 Run', async () => {
  const created = await adapter.taskCreate({ spec: WORKER_SPEC, taskTitle: `gov-t21-it-${stamp}` });
  assert.equal(created.ok, true);
  assert.ok(created.raw.task.id.startsWith('task_'));
  // 双形态：新回执（桌面 11-10 起）不再返回 run_id；旧形态返回时必须等于当前 Run。
  if (created.raw.task.run_id !== undefined) {
    assert.equal(created.raw.task.run_id, ctx.runId);
  }
  assert.equal(created.raw.task.status, 'ready');
  ctx.taskId = created.raw.task.id;

  const mismatchTask = await adapter.taskCreate({ spec: 'terminal mismatch 探针任务，不应被执行。' });
  ctx.mismatchTaskId = mismatchTask.raw.task.id;
});

test('worker-start 失败回执：无 base ref → failedStage + residualResources 保留', async () => {
  const receipt = await adapter.workerStart({
    task: req(ctx.taskId, 'taskId'),
    worktree: 'new-child',
    repo: ctx.repoDir,
    name: 'no-baseref',
    agent: 'claude',
  });
  // 失败/不确定结局是回执而非异常（CLI ok:true + exit 1）。
  assert.equal(receipt.ok, true);
  assert.equal(receipt.raw.state, 'failed');
  assert.equal(receipt.raw.failedStage, 'worktree_create');
  assert.ok(Array.isArray(receipt.raw.residualResources));
  assert.ok(typeof receipt.raw.lastError === 'string' && receipt.raw.lastError.length > 0);
  ctx.dispatchIds.push(receipt.raw.dispatchId);
  ctx.worktreeNames.push('no-baseref');
});

test('retry-of 重派：建立 base ref + 信任预置后真实 claude worker 启动成功', async () => {
  const log = await jj(ctx.repoDir, ['log', '-r', '@-', '--no-graph', '-T', 'commit_id']);
  const sha = log.stdout.trim();
  assert.match(sha, /^[0-9a-f]{40}$/);
  await jj(ctx.repoDir, ['bookmark', 'create', 'main', '-r', sha]);

  const name = 'w1';
  seedClaudeWorkspaceTrust([predictWorktreePath(ctx.repoDisplayName ?? '', name)]);
  ctx.worktreeNames.push(name);

  // 这里测的是启动和消息投递，不是模型的思考，所以显式用 low。默认强度下执行者动手慢得多，也费
  // token，见 lifecycle 夹具占位常量的注释。在这段指令上量的数字（F18、F19）：xhigh 第一轮输出
  // 1500 到 6100 个 token，24 到 59 秒后才动手，四个并发时 65 到 102 秒；low 是 140 到 340 个
  // token，2 到 12 秒。执行者第一次启动时，动手慢不会让 Orca 把它判成没起来。
  // GOV_IT_DEFAULT_EFFORT=1 时这次启动不传模型和强度，走机器默认强度那一路，跑法是
  // `GOV_IT_DEFAULT_EFFORT=1 pnpm test:integration`，含义见 lifecycle 夹具的 FIXTURE_PLACEHOLDER_USES_DEFAULT。
  // 启动前先确认新开的 shell 不会停下来等人按键，否则 Orca 敲入的命令会丢掉第一个字符。
  assertShellStartupQuiet();
  if (FIXTURE_PLACEHOLDER_USES_DEFAULT) {
    announceDefaultEffortStart();
  }
  const started = await adapter.workerStart({
    task: req(ctx.taskId, 'taskId'),
    retryOf: req(ctx.dispatchIds.at(-1), 'failedDispatch'),
    worktree: 'new-child',
    repo: ctx.repoDir,
    name,
    agent: 'claude',
    ...(FIXTURE_PLACEHOLDER_USES_DEFAULT ? {} : { model: 'glm-5.4', effort: 'low' }),
  });
  assert.equal(started.ok, true);
  assert.equal(started.raw.state, 'ready');
  assert.ok(started.raw.dispatchId.length > 0);
  assert.ok(started.raw.terminalHandle !== undefined, 'ready 回执应含 terminal handle');
  assert.deepEqual(started.raw.residualResources, [], 'ready 回执不应有残留资源');
  ctx.dispatchIds.push(started.raw.dispatchId);
});

test('重复启动拒绝：活跃 Task 再启动 → E_ORCA_CALL_FAILED / task_not_startable', async () => {
  const err = await expectOrcaError(() =>
    adapter.workerStart({
      task: req(ctx.taskId, 'taskId'),
      worktree: 'new-child',
      repo: ctx.repoDir,
      name: 'dup-start',
      agent: 'claude',
    }),
  );
  assert.equal(err.code, 'E_ORCA_CALL_FAILED');
  assert.equal(err.detail.orcaErrorCode, 'task_not_startable');
});

test('终端不匹配：--terminal 复用他树终端 → terminal_worktree_mismatch', async () => {
  // 复用 w1 的 agent 终端（属于临时仓工作树）+ current（协调者工作树）→ 校验层拒绝。
  const list = await adapter.workerList({ run: req(ctx.runId, 'runId') });
  const w1row = list.raw.workers?.find((w) => w.dispatchId === ctx.dispatchIds[ctx.dispatchIds.length - 1]);
  const terminalHandle = w1row?.agentTerminalHandle;
  assert.ok(typeof terminalHandle === 'string' && terminalHandle.length > 0, 'worker-list 应暴露 w1 的 agentTerminalHandle');

  const err = await expectOrcaError(() =>
    adapter.workerStart({
      task: req(ctx.mismatchTaskId, 'mismatchTaskId'),
      terminal: terminalHandle,
      worktree: 'current',
    }),
  );
  assert.equal(err.code, 'E_ORCA_CALL_FAILED');
  assert.equal(err.detail.orcaErrorCode, 'terminal_worktree_mismatch');
});

test('定向消息：协调者车道 send --to dispatch:<id>（省略 --from）；type 白名单拒绝', async () => {
  const dispatch = req(ctx.dispatchIds.at(-1), 'dispatch');
  const subject = `gov-t21-it-${stamp}-subject`;
  const body = `gov-t21-it-${stamp}-body`;
  const sent = await adapter.sendToDispatch({ dispatch, type: 'status', subject, body });
  assert.equal(sent.ok, true);
  assert.ok('messageId' in sent.raw, `活跃派工应返回真实 messageId: ${JSON.stringify(sent.raw)}`);
  const messageId: unknown = sent.raw.messageId;
  assert.ok(typeof messageId === 'string' && messageId.startsWith('msg_'), 'messageId 必须是真实消息 ID');
  assert.ok(!('message' in sent.raw), '1.4.255 回执不得伪造旧 message 信封');

  // messageId 只证明受理。投递凭据用 Orca 收件箱的只读视图核对，它不依赖执行者什么时候去取消息，
  // 也不依赖终端怎么渲染。2026-11-28 实测：消息发给还在运行的派工时，这个 run 的邮件里有一条
  // status 消息，收件人是 dispatch:<派工号>，标题和正文就是发出去的。同一个任务此刻可能有两个
  // 会话（原派工的会话，以及 Orca 为投递另起的后续派工），谁先去取，消息就出现在谁的终端里；
  // 界面还会把取消息那条命令的输出折叠起来。所以不从终端读回。消息入箱之后有没有送进执行者的
  // 会话，不在本用例范围：会话活着却一直没收到这条消息的情况，这里发现不了。
  const rows = await orcaInbox(req(ctx.runId, 'runId'));
  const delivered = rows.filter((row) => row.type === 'status' && row.subject === subject);
  assert.equal(delivered.length, 1, `收件箱里应恰有一条发给目标派工的 status 消息: ${JSON.stringify(rows.map((row) => ({ type: row.type, to: row.to, subject: row.subject })))}`);
  assert.equal(delivered[0]?.to, `dispatch:${dispatch}`, '收件人应是目标派工');
  assert.equal(delivered[0]?.body, body, '收件箱里的正文应与发出的一致');

  const badType = await expectGovError(() =>
    adapter.sendToDispatch({
      dispatch,
      type: 'worker_done' as SendType,
      subject: 'x',
      body: 'x',
    }),
  );
  assert.equal(badType.code, 'E_REQUEST_INVALID');
});

test('checkRun --wait：收到 worker_done（outcome=failed）并 ack', async () => {
  const dispatch = req(ctx.dispatchIds.at(-1), 'dispatch');
  // 收件箱里可能先到其他派工的消息。上一例故意启动失败的派工，Orca 会替它发一条 escalation，
  // 主题不固定：2026-11-29 在 Orca 1.4.280 上的三轮里见到「Worker couldn't start」
  // 「Worker stopped without reporting」等四种，见 gt-20261128-role-gaps 的 F12。
  // --wait 只等到任意一条匹配类型就返回整批，所以循环取件直到拿到目标派工的 worker_done，
  // 其余读过即过。
  const deadline = Date.now() + 300_000;
  let pendingAck: string | undefined;
  let done: CheckReceipt['messages'][number] | undefined;
  let waited: { ok: true; raw: CheckReceipt } | undefined;
  while (done === undefined) {
    const remaining = deadline - Date.now();
    assert.ok(remaining > 0, `300 秒内未收到目标派工 ${dispatch} 的 worker_done`);
    waited = await adapter.checkRun({
      runId: req(ctx.runId, 'runId'),
      wait: true,
      types: ['worker_done', 'escalation', 'question'],
      timeoutMs: Math.max(1, Math.min(300_000, Math.floor(remaining))),
      ...(pendingAck === undefined ? {} : { ackDeliveryId: pendingAck }),
    });
    assert.equal(waited.ok, true);
    done = waited.raw.messages.find((m) => m.type === 'worker_done' && (m.payload ?? '').includes(dispatch));
    // 旧回执带 deliveryId（批需下次 --ack 显式确认）；新回执返回即标记已处理。
    pendingAck = waited.raw.deliveryId ?? undefined;
  }
  assert.ok((done.payload ?? '').includes('"outcome":"failed"'), `目标派工应按任务要求 failed: ${JSON.stringify(done)}`);
  assert.ok((done.payload ?? '').includes(dispatch), 'worker_done 必须保留目标派工身份');

  // 双形态：旧回执带 deliveryId（批需下次 --ack 显式确认）；新回执（桌面 11-10 起）
  // 返回即标记已处理，不再携带 deliveryId/count。仅在旧形态下验证 ack 路径。
  const final = req(waited, 'waited').raw;
  if (final.deliveryId !== null && final.deliveryId !== undefined) {
    const acked = await adapter.checkRun({ runId: req(ctx.runId, 'runId'), ackDeliveryId: final.deliveryId });
    assert.equal(acked.raw.acknowledged, final.deliveryId);
    assert.equal(acked.raw.count, 0, 'ack 后协调者收件箱应无待处理批');
  }
});

test('worker-show：结算状态可见', async () => {
  const dispatch = req(ctx.dispatchIds.at(-1), 'dispatch');
  // worker_done 收件与派工台账结算是两个可见点；有界读回直到真实状态沉淀，不把 ready 改写为 failed。
  let shown = await adapter.workerShow(dispatch);
  for (let attempt = 0; attempt < 60 && shown.raw.worker.state !== 'failed'; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    shown = await adapter.workerShow(dispatch);
  }
  assert.equal(shown.raw.dispatch.id, dispatch);
  assert.equal(shown.raw.dispatch.status, 'failed', `派工应在 worker_done 后完成结算: ${JSON.stringify(shown.raw)}`);
  assert.equal(shown.raw.worker.state, 'failed');
});

test('worker-read 边界：limit 可下调不可上调', async () => {
  const dispatch = req(ctx.dispatchIds.at(-1), 'dispatch');
  const read = await adapter.workerRead({ dispatch, limit: 10 });
  assert.equal(read.ok, true);
  assert.ok((read.raw.terminal?.tail ?? []).length <= 10);

  const tooBig = await expectGovError(() => adapter.workerRead({ dispatch, limit: 500 }));
  assert.equal(tooBig.code, 'E_REQUEST_INVALID');
  const zero = await expectGovError(() => adapter.workerRead({ dispatch, limit: 0 }));
  assert.equal(zero.code, 'E_REQUEST_INVALID');
});

test('terminalRead 边界：行数上限、完整内容与游标续读/合法流末', async () => {
  // w1 回报时如果还有没读的消息，Orca 会用后续派工把消息再投递一遍，终端归属
  // 可能随之转移（见 listFollowUpDispatches）。按终端句柄找 w1 工作区的终端，不只认原派工号。
  const list = await adapter.workerList({ run: req(ctx.runId, 'runId') });
  const live = (list.raw.workers ?? []).filter((w) => typeof w.agentTerminalHandle === 'string' && w.agentTerminalHandle.length > 0);
  const own = live.find((w) => w.dispatchId === ctx.dispatchIds[ctx.dispatchIds.length - 1]);
  const handle = (own ?? live[0])?.agentTerminalHandle;
  assert.ok(typeof handle === 'string' && handle.length > 0, `worker-list 应暴露 w1 工作区的终端句柄: ${JSON.stringify(list.raw)}`);

  // 后续派工的会话可能还在输出。整读、预览、续读三段必须取自同一份内容：连续两次
  // 整读一致才认为稳定；断言期间若又有新输出导致不一致，重读重断（有界）。
  //
  // 同一条读取命令有三种返回，取决于 Orca 手里有这个终端的什么。三种是
  // gt-20261127-role-config 的 F23 按 `orca terminal read --help` 和程序里的 readTerminal 整理的，
  // 其中按屏幕返回和只有预览两种在 Orca 1.4.267 上遇到过，带行游标那一种没有实测输出。
  // 这条用例 2026-11-29 在 1.4.280 上也通过。
  //   - 输出流带行游标：可以从 oldestCursor 向前翻页。
  //   - 输出流去掉转义序列后全是空行，界面型程序就是这样：自动改按当前屏幕返回，source 是 screen。
  //     只有当前一帧，没有历史可翻页，游标是帧的序号。
  //   - 只有预览：nextCursor 为空，适配层归一成 undefined。oldestCursor 和 latestCursor 都是字符串，
  //     随后 nextCursor 被显式设成 null，所以「有 oldestCursor、nextCursor 为空」是正常返回；
  //     这是协调者 2026-11-28 读磁盘上的 Orca 1.4.280 程序里这一路读到的，没有实测。
  // 三种的共同点：最新的 tail 处于末尾，等价于 nextCursor 为空，或者等于 latestCursor。
  type TerminalView = TerminalReadReceipt['terminal'];
  const atEnd = (view: TerminalView): boolean =>
    view.nextCursor === undefined || (view.latestCursor !== undefined && view.nextCursor === view.latestCursor);
  const assertAtEnd = (view: TerminalView, what: string): void => {
    assert.ok(
      atEnd(view),
      `${what}应处于流末：nextCursor ${String(view.nextCursor)}，latestCursor ${String(view.latestCursor)}，来源 ${String(view.source)}`,
    );
  };
  const assertPaging = async (): Promise<void> => {
    let whole = await adapter.terminalRead({ terminal: handle, limit: 200 });
    for (let attempt = 0; attempt < 60; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const again = await adapter.terminalRead({ terminal: handle, limit: 200 });
      const stable = JSON.stringify(again.raw.terminal.tail) === JSON.stringify(whole.raw.terminal.tail);
      whole = again;
      if (stable) {
        break;
      }
    }
    const first = whole.raw.terminal;
    assert.equal(first.handle, handle);
    assert.ok(first.tail.length > 0, '受控 worker 应有终端输出');
    assert.notEqual(first.limited, true, '200 行上限应覆盖受控 worker 的完整输出');
    assertAtEnd(first, '最新 tail');

    // tail 预览返回最新行，同样处于末尾。
    const preview = await adapter.terminalRead({ terminal: handle, limit: 10 });
    assert.equal(preview.raw.terminal.handle, handle);
    assert.ok(preview.raw.terminal.tail.length <= 10);
    assert.deepEqual(preview.raw.terminal.tail, first.tail.slice(-10), 'tail 预览应是最新 10 行');
    assertAtEnd(preview.raw.terminal, 'tail 预览');

    if (first.source === 'screen') {
      // 当前一帧没有历史可翻页，--cursor 和按屏幕读互斥。
      return;
    }
    if (first.tail.length > 10 && typeof first.oldestCursor === 'string' && first.oldestCursor.length > 0 && typeof first.nextCursor === 'string') {
      // 有行游标：从 oldestCursor 读第一页，再用 nextCursor 续读，两页接起来应恰好是整读的内容。
      assert.equal(preview.raw.terminal.limited, true, '被行数上限截短的预览应标明 limited');
      const page1 = await adapter.terminalRead({ terminal: handle, cursor: first.oldestCursor, limit: 10 });
      assert.deepEqual(page1.raw.terminal.tail, first.tail.slice(0, 10), 'oldestCursor 首页应是最早 10 行');
      assert.equal(page1.raw.terminal.limited, true, '只读 10 行，后面还有内容');
      const nextCursor = req(page1.raw.terminal.nextCursor, 'nextCursor');
      const page2 = await adapter.terminalRead({ terminal: handle, cursor: nextCursor, limit: 200 });
      assert.deepEqual(page2.raw.terminal.tail, first.tail.slice(10), 'nextCursor 续读应恰好覆盖剩余内容');
      assertAtEnd(page2.raw.terminal, '剩余内容');
    } else if (first.tail.length > 10 && typeof first.oldestCursor === 'string' && first.oldestCursor.length > 0) {
      // 这里不断言失败。只返回预览的那一路就带着 oldestCursor、nextCursor 为空，见上面第三种返回；
      // 以前在这里断言「游标不自洽」，会把正常返回判成失败，见
      // .gov/issues/gt-20261128-role-gaps/review-1.md 的严重 1。先只打印一行留下实证：真实运行里
      // 见到了这一行，再决定要不要给它定断言。
      console.error(
        `terminalRead：整读超过 10 行，有 oldestCursor，nextCursor 为空。source ${String(first.source)}，` +
          `oldestCursor ${first.oldestCursor}，nextCursor ${String(first.nextCursor)}，latestCursor ${String(first.latestCursor)}，` +
          `整读 ${first.tail.length} 行，limited 整读 ${String(first.limited)}、预览 ${String(preview.raw.terminal.limited)}`,
      );
    } else if (first.nextCursor === undefined && first.tail.length <= 10) {
      // nextCursor 为空、整读不超过 10 行：预览就是全部内容，不得截断或编造。
      assert.deepEqual(preview.raw.terminal.tail, first.tail, '不足一页时不得截断或编造输出');
    }
  };
  for (let attempt = 0; ; attempt++) {
    try {
      await assertPaging();
      break;
    } catch (err) {
      if (attempt >= 2 || !(err instanceof assert.AssertionError)) {
        throw err;
      }
    }
  }

  const tooBig = await expectGovError(() => adapter.terminalRead({ terminal: handle, limit: 201 }));
  assert.equal(tooBig.code, 'E_REQUEST_INVALID');
});

test('worker-stop 幂等：已结算 Dispatch → alreadySettled + 无进程动作', async () => {
  const dispatch = req(ctx.dispatchIds.at(-1), 'dispatch');
  for (let i = 0; i < 2; i++) {
    const stopped = await adapter.workerStop(dispatch);
    assert.equal(stopped.ok, true);
    assert.equal(stopped.raw.dispatchId, dispatch);
    assert.equal(stopped.raw.alreadySettled, true);
    assert.equal(stopped.raw.processAction, 'none');
  }
});

test('worker-release 收尾 + 幂等：released → already_released；终端归属已转走时两次都是 retained', async () => {
  const dispatch = req(ctx.dispatchIds.at(-1), 'dispatch');
  // w1 回报时如果还有没读的消息，Orca 会另起后续派工再投递一遍，见 listFollowUpDispatches，终端的
  // 归属可能随之转给后续派工。先停掉并释放后续派工，在持有终端的派工上验证「首次释放 → 再次释放
  // 幂等」，与 gov 清理流程的顺序一致（先 stop 后 release）。
  const before = await adapter.workerList({ run: req(ctx.runId, 'runId') });
  const terminals = [...new Set((before.raw.workers ?? []).map((w) => w.agentTerminalHandle).filter((h): h is string => typeof h === 'string' && h.length > 0))];
  // 原派工就是终端的持有者，或者后续派工是，清单都不该是空的。空的话下面的终端检查一次也不做。
  assert.ok(terminals.length > 0, 'run 里应有持有终端的派工');
  const owners = await listFollowUpDispatches();
  for (const owner of owners) {
    await stopAfterStart(owner);
    const released = await adapter.workerRelease(owner);
    assert.equal(released.raw.state, 'released', `后续派工首次 release 回执: ${JSON.stringify(released.raw)}`);
    const again = await adapter.workerRelease(owner);
    assert.equal(again.raw.state, 'already_released', `后续派工再次 release 回执: ${JSON.stringify(again.raw)}`);
  }
  const first = (await adapter.workerRelease(dispatch)).raw;
  const second = (await adapter.workerRelease(dispatch)).raw;
  if (owners.length === 0) {
    // 没有后续派工：原派工就是终端的持有者，首次释放释放终端，再次释放幂等。
    assert.equal(first.state, 'released', `首次 release 回执: ${JSON.stringify(first)}`);
    assert.equal(second.state, 'already_released', `再次 release 回执: ${JSON.stringify(second)}`);
  } else {
    // 有后续派工时，原派工的结局取决于释放时终端的归属在谁手里。事实和回执见
    // .gov/issues/gt-20261128-role-gaps/evidence/release-receipts.md。
    // - 归属已经转给后续派工：两次都是 retained、ownership_transferred，见 retainedByFollowUp。
    //   11-29 用探针实测了三次，后续派工没干完就被停掉、等它自己结算，都是这个回执。
    // - 归属还在原派工手里：released，然后 already_released，和没有后续派工时相同。有后续派工时的
    //   这一种没有用探针复现过，触发条件也没有记录。
    // 首次和再次都是 released，或者首次就是 already_released，不在接受范围内：记录里没有这两种。
    // 按读到的判断逻辑，有一种情况原派工会回 already_released，实测没有遇到，见
    // release-receipts.md「Orca 的判断逻辑」一节。遇到时这里会失败，回执会打印出来。
    assert.ok(
      retainedByFollowUp(first) || first.state === 'released',
      `有后续派工时原派工首次 release 回执: ${JSON.stringify(first)}`,
    );
    if (retainedByFollowUp(first)) {
      assert.ok(retainedByFollowUp(second), `归属已转移时再次 release 回执: ${JSON.stringify(second)}`);
    } else {
      assert.equal(second.state, 'already_released', `再次 release 回执: ${JSON.stringify(second)}`);
    }
  }
  // 有意留下的取证输出：这条用例通过时看不出走的是哪一支。11-28 上午那几轮走的是哪一支没有记录，
  // 就是因为没有这一行。
  console.error(
    `[worker-release 收尾] 后续派工 ${owners.length} 个；原派工两次释放的回执 ${brief(first)} → ${brief(second)}`,
  );
  for (const terminal of terminals) {
    await assertTerminalExited(terminal);
  }
});

/** 释放回执的状态和原因，一行写完，给取证输出用。 */
function brief(raw: WorkerSettleReceipt): string {
  return raw.reason === undefined || raw.reason === null ? String(raw.state) : `${String(raw.state)}(${String(raw.reason)})`;
}

test('searchSessions 上限：命中数不超过 limit；limit>20 拒绝', async () => {
  const found = await adapter.searchSessions({ query: 'gov-t21-it', limit: 3 });
  assert.equal(found.ok, true);
  assert.ok(found.raw.hits.length <= 3);
  assert.equal(found.raw.kind, 'results');

  const tooBig = await expectGovError(() => adapter.searchSessions({ query: 'gov-t21-it', limit: 21 }));
  assert.equal(tooBig.code, 'E_REQUEST_INVALID');
});

test('run-use 协调恢复：重新绑定既有 Run 且 run-current 一致', async () => {
  const rebound = await adapter.runUse(req(ctx.runId, 'runId'));
  assert.equal(rebound.ok, true);
  assert.equal(rebound.raw.run.id, ctx.runId);
  const current = await adapter.runCurrent();
  assert.equal(current.raw.run.id, ctx.runId);
});

after(async () => {
  const cleanupErrors: unknown[] = [];
  // 先记下这个 Run 的清单里所有带句柄的终端。释放之后句柄还读得到，用来核对终端确实退出了。
  // 清单是空的话，第 1.5 步的检查不做：前面的用例失败时，Run 里可能没有终端。
  const listedTerminals: string[] = [];
  try {
    const listed = await adapter.workerList({ run: req(ctx.runId, 'runId') });
    for (const handle of (listed.raw.workers ?? []).map((w) => w.agentTerminalHandle)) {
      if (typeof handle === 'string' && handle.length > 0 && !listedTerminals.includes(handle)) {
        listedTerminals.push(handle);
      }
    }
  } catch (err) {
    cleanupErrors.push(err);
  }
  // 0. 后续派工（消息补投，见 listFollowUpDispatches）不在 ctx.dispatchIds 里。
  //    不先停掉的话，终端会留在即将删除的工作区上；同样先 stop 后 release。
  for (const followUp of await listFollowUpDispatches().catch((err: unknown) => {
    cleanupErrors.push(err);
    return [] as string[];
  })) {
    try {
      await stopAfterStart(followUp);
      await adapter.workerRelease(followUp);
    } catch (err) {
      if (!(err instanceof OrcaAdapterError && err.detail.orcaErrorCode === 'dispatch_inactive')) {
        cleanupErrors.push(err);
      }
    }
  }
  // 1. release 全部本测试创建的 dispatch（幂等，已 release 的报 already_released）。
  //    终端归属已转给后续派工的原派工回 retained、ownership_transferred。这是 Orca 的最终答复，
  //    见 retainedByFollowUp，所以这里不看回执的状态，终端有没有关掉交给下一步核对。
  for (const dispatch of ctx.dispatchIds) {
    try {
      await adapter.workerRelease(dispatch);
    } catch (err) {
      if (!(err instanceof OrcaAdapterError && err.detail.orcaErrorCode === 'dispatch_inactive')) {
        cleanupErrors.push(err);
      }
    }
  }
  // 1.5 前面记下的终端都必须已经退出。原派工的 retained 不说明终端的状态；后续派工也可能在第 0 步
  //     列过之后才出现，第 0 步没停它。两种情况在这里都表现为终端还活着。发现时只记一条清理错误，
  //     不去停那个晚出现的后续派工，后面的步骤照常进行。
  for (const terminal of listedTerminals) {
    const status = await waitTerminalExited(terminal).catch((err: unknown) => String(err));
    if (status !== 'exited') {
      cleanupErrors.push(new Error(`收尾之后终端 ${terminal} 没有退出，状态是 ${String(status)}`));
    }
  }
  // 2. 删除临时仓下全部 Orca 自建工作树（跳过注册仓根：protected）。
  try {
    const listed = await adapter.worktreeList({ repo: ctx.repoDir });
    for (const wt of listed.raw.worktrees) {
      if (wt.isMainWorktree === true || !wt.path.includes('orca/workspaces')) {
        continue;
      }
      await adapter.worktreeRm(wt.path);
    }
  } catch (err) {
    cleanupErrors.push(err);
  }
  // 3. 注销注册仓根。
  if (ctx.repoId !== undefined) {
    try {
      await adapter.projectSetupDelete(ctx.repoId);
    } catch (err) {
      cleanupErrors.push(err);
    }
  }
  // 4. 临时目录与信任种子。
  removeClaudeWorkspaceTrustSeeds();
  try {
    fs.rmSync(ctx.tmpRoot, { recursive: true, force: true });
  } catch (err) {
    cleanupErrors.push(err);
  }
  // 5. 基准断言：repo 与 worktree 清单无本测试残留。
  try {
    const gone = await expectOrcaError(() => adapter.repoShow(ctx.repoDir));
    assert.equal(gone.detail.orcaErrorCode, 'repo_not_found');
  } catch (err) {
    cleanupErrors.push(err);
  }
  try {
    const all = await adapter.worktreeList();
    const leaked = all.raw.worktrees.filter((w) => w.path.includes(`gov-t21-it-${stamp}`));
    assert.deepEqual(leaked.map((w) => w.path), [], 'worktree 清单应回基准，无 gov-t21-it 残留');
  } catch (err) {
    cleanupErrors.push(err);
  }
  if (ctx.mismatchTaskId !== undefined) {
    // mismatch 任务从未启动，无资源需要回收；仅确保没有 dispatch 挂在上面。
    try {
      const list = await adapter.workerList({ run: req(ctx.runId, 'runId') });
      const active = list.raw.workers?.filter((w) => w.taskId === ctx.mismatchTaskId) ?? [];
      assert.equal(active.length, 0, 'mismatch 任务不应产生 dispatch');
    } catch (err) {
      cleanupErrors.push(err);
    }
  }
  assert.deepEqual(cleanupErrors, [], `清理阶段不应有错误: ${cleanupErrors.map(String).join('; ')}`);
});
