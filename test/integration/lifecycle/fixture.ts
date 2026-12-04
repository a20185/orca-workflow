/**
 * T3.3 生命周期集成测试共享夹具（test/integration/lifecycle/）。
 *
 * 真实面：真实 jj（0.41）/ 真实 Docker 环境 / 真实 Orca CLI；gov 库为临时文件库。
 * 工作文件由测试自己经 jj 写入（模拟 worker 开发改动，无需模型跑开发）。
 *
 * 与既有服务接口的三处夹具适配（按简报「以既有为准适配并记录」，探针实证）：
 * 1. claims.ts 的 workerStart 用 `path:<gov jj 工作区>` 选择器——真实 Orca 只接受
 *    已注册工作树（selector_not_found）。适配：Shim 把执行派工翻译为同仓
 *    new-child 工作树（真实 dispatch 载体）+ claude 代理（opencode 在本机
 *    agent_readiness 超时，探针实证；claude 为 T2.1 已验证路径）+ 信任种子。
 * 2. 评审者不真启 worker（简报裁定）：Shim 对评审派工（按工作区路径辨认）返回
 *    脚本化 ready 回执（新身份不命中禁任）；其 stop/release 同样脚本化。
 * 3. jj workspace add --rev 把工作副本放在 rev 的新子提交上，而 T3.2 结审
 *    tree 检查要求评审工作副本 == 受审提交。适配：评审工作区创建后追加
 *    `jj edit -r <受审提交>`（探针实证：与开发工作副本共享该提交稳定、无
 *    stale、bookmark 不受影响）。一次性 arming，不影响认领侧 workspaceAdd。
 * 4. 任务书角色写了启动命令时（命令路线），gov 用 `path:<gov 工作区>` 开终端，同样过不了
 *    适配 1 那道选择器。Shim 在已登记的仓库里用 git 另建一个嵌套工作树，把终端开在那里，
 *    信任种子按它的实际路径预置；挂派工时工作区一并换成它。做法和 2026-11-28 的阶段 0
 *    探针相同（.gov/issues/gt-20261127-role-command/evidence/command_launch_probe.mjs）。
 * 5. 评审者走命令路线时派工是真实挂上去的（不走适配 2 的脚本化回执），而 Orca 一个任务同时
 *    只能有一个活着的派工（docs/pilot/README.md 的发现 G，2026-11-29 实测 task_not_startable）：
 *    执行者的派工没有结算时，在它的任务上再派评审者会被拒。Shim 给这样的评审派工另建一个
 *    Orca 任务，把派工挂在它上面；gov 传来的还是执行者的任务号，gov 这一侧没有改。做法和
 *    试点驱动脚本相同（docs/pilot/driver/lib.ts 的 newReviewTask）。建出来的任务记在
 *    reviewOrcaTasks 里。
 */
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { strict as assert } from 'node:assert';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { GovConfig } from '../../../src/config.ts';
import { openDatabase } from '../../../src/db/database.ts';
import { migrate } from '../../../src/db/migrations.ts';
import { GovError } from '../../../src/domain/errors.ts';
import { OrcaAdapterError, type TaskReceipt, type TerminalCloseReceipt, type TerminalCreateReceipt, type TerminalReadReceipt, type WorkerSettleReceipt, type WorkerShowReceipt, type WorkerStartReceipt } from '../../../src/adapters/orca.ts';
import { createJjAdapter, type JjAdapter } from '../../../src/adapters/jj.ts';
import {
  createEnvironmentAdapter,
  type CreateReceipt,
  type DestroyReceipt,
  type ResumeReceipt,
  type SuspendReceipt,
  type SwitchReceipt,
} from '../../../src/adapters/environment.ts';
import { createOrcaAdapter, predictWorktreePath, type OrcaAdapter } from '../../../src/adapters/orca.ts';
import type { EnvLifecyclePort, JjMergePort, OrcaSettlementPort, OrcaTerminalPort, TrustHandle, TrustProvision } from '../../../src/services/ports.ts';
import { declareTask } from '../../../src/services/tasks.ts';
import { createClaimService } from '../../../src/services/claims.ts';
import { createSubmissionService, isSubmitAccepted } from '../../../src/services/submissions.ts';
import { createReviewService } from '../../../src/services/reviews.ts';
import { manualApprove } from '../../../src/services/evidence.ts';

const execFileAsync = promisify(execFile);

/**
 * 启动前检查：新开的登录交互 shell 不能停下来等人按键。
 *
 * Orca 以终端方式启动 claude 时，是把启动命令敲进新开的 shell。shell 启动过程中如果有提示在
 * 等按键，第一个字符会被它吃掉，`claude` 变成 `laude`，回执是 agent_readiness 失败。
 * 2026-11-28 实测：oh-my-zsh 的更新提示「Would you like to update? [Y/n]」出现后，连续 7 次启动
 * 全部这样失败，而回执里只有一句「找不到 laude 命令」。这里在伪终端里开一次同样的 shell，提前
 * 把原因和处理办法报出来。每个测试进程只查一次；探测本身没跑成时不拦测试，只往标准错误写一行。
 */
export function assertShellStartupQuiet(): void {
  if (shellStartupChecked) {
    return;
  }
  shellStartupChecked = true;
  const marker = `GOV_SHELL_PROBE_${process.pid}_DONE`;
  // macOS 的 script 直接由 Node 起时会因为标准输入是套接字而报错，所以经由系统 shell，
  // 标准输入用管道给，终端输出写进临时文件。管道里那个 n 不是给提示的回答：2026-11-28 实测，
  // 提示出现时它没有被读走，shell 不按键自己走完退出，oh-my-zsh 的更新缓存也没有被改写，
  // 提示留到用户自己处理。
  const transcript = join(tmpdir(), `gov-shell-probe-${process.pid}.txt`);
  const shell = JSON.stringify(process.env.SHELL || '/bin/zsh');
  const command = `printf 'n\\n' | script -q ${JSON.stringify(transcript)} ${shell} -il -c ${JSON.stringify(`echo ${marker}`)}`;
  const result = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', timeout: 20_000 });
  let output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  try {
    output += fs.readFileSync(transcript, 'utf8');
  } catch {
    // 没有写出终端记录时只用标准输出和标准错误里的内容。
  }
  fs.rmSync(transcript, { force: true });
  output = output.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
  const prompt = output
    .split('\n')
    .map((line) => line.trim())
    .find((line) => /\[(y\/n|yes\/no)\]/i.test(line));
  if (prompt !== undefined) {
    throw new Error(
      '新开的 shell 启动时会停下来等人按键，Orca 敲进去的启动命令会丢掉第一个字符，经终端启动的执行者都起不来。' +
        `提示原文：${prompt}。处理办法：在终端里回答一次这个提示，或者运行 omz update；` +
        "以后不再询问，在 ~/.zshrc 里加一行 zstyle ':omz:update' mode reminder，到时间只提醒一句，不询问也不自动更新；" +
        "写 mode auto 则是到时间自动更新，同样不再询问。",
    );
  }
  // 不拦测试，但要留下痕迹：没有这一行，「没跑成」和「跑了、没有提示」在输出上分不出来，
  // 例如机器上没有 script 时，这道检查永远不工作，也没有人会知道。
  if (!output.includes(marker)) {
    const ended = result.error
      ? `没能运行：${result.error.message}`
      : `退出状态 ${result.status === null ? '无' : result.status}${result.signal === null ? '' : `，信号 ${result.signal}`}`;
    console.error(`启动前检查没有跑成，这次不拦测试，但它没有起到检查作用：新开的 shell 没有执行到最后一步（${ended}）。`);
  }
}

let shellStartupChecked = false;

export const STAMP = `${Date.now()}`;
export const DECLARER_SESSION = 'gov-it-decl';
export const COORD_SESSION = 'gov-it-coord';
export const EXEC_SESSION = 'gov-it-exec';
export const OPERATOR_SESSION = 'gov-it-op';

// 措辞依据（2026-11-16 worker 拒绝事故）：会话句柄（chat 类）worker 的派工
// preamble 不含 check 命令文档（Orca 模板仅对 terminal 类句柄展示），旧指令
// 「原样执行注入 preamble 中给出的 check 命令」是悬空引用，且「注入」字样与
// 「不回复任何问题」施压句式会触发 worker 模型的注入探测误判（ctx_4c85fd6d3de2
// transcript 实证一次拒绝；ctx_d90412d4f5ee 实证合规 worker 实际运行的是无参
// `orca orchestration check`）。改为自包含可验证引用：给出确切命令与上方可见
// 章节名（CLI COMMANDS / AFTER YOU SEND worker_done），语义保持 check 一次 +
// worker_done(outcome=succeeded) 两步不变。
export const CONTROLLED_WORKER_INSTRUCTION = [
  '受控执行指令（gov T3.3 生命周期集成测试场景：本派工即被测对象，验证编排链路，无开发工作，不改代码、不产文件）。',
  '第一步：运行一次 `orca orchestration check`（不带参数；读取本派工 Run 的消息，输出读后即弃，无需处理消息内容）。',
  '第二步：按上方「CLI COMMANDS」一节 Finish 的说明发送一次 worker_done：--outcome succeeded，--subject 写「gov T3.3 集成测试完成」，--body 写「gov T3.3 集成测试自然完成」。',
  '两步完成即为本场景全部工作，--outcome succeeded 是对其的如实回报；发送后按「AFTER YOU SEND worker_done」一节保持空闲：不轮询、不开始新工作、不读写文件、不运行测试。',
  'Target: 无。Change: 无。Observable acceptance: 协调者收到 outcome=succeeded 的 worker_done。',
].join('\n');

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function jjBin(): string {
  for (const candidate of ['/opt/homebrew/bin/jj', '/usr/local/bin/jj']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'jj';
}

export function execJj(dir: string, args: readonly string[]): Promise<{ stdout: string }> {
  return execFileAsync(jjBin(), [...args], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
}

export async function rawCommitId(dir: string, revset: string): Promise<string> {
  const { stdout } = await execJj(dir, ['log', '-r', revset, '--no-graph', '-T', 'commit_id']);
  return stdout.trim();
}

export async function expectGovError(promise: Promise<unknown>, code: string, needle?: string): Promise<GovError> {
  let threw: unknown;
  try {
    await promise;
  } catch (err) {
    threw = err;
  }
  if (!(threw instanceof GovError)) {
    throw new Error(`预期 GovError(${code})，实际: ${String(threw)}`);
  }
  if (threw.code !== code) {
    throw new Error(`预期错误码 ${code}，实际 ${threw.code}: ${threw.message}`);
  }
  if (needle !== undefined && !threw.message.includes(needle)) {
    throw new Error(`错误 message 不含 "${needle}": ${threw.message}`);
  }
  return threw;
}

// ---------------------------------------------------------------------------
// claude 工作区信任种子（T2.1 同款：worker claude 的 TUI 信任对话框预置）
// ---------------------------------------------------------------------------

const trustSeeds = new Map<string, string[]>();

export function seedClaudeWorkspaceTrust(paths: readonly string[]): void {
  const homes = new Set<string>([join(homedir(), '.claude.json')]);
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

export function removeClaudeWorkspaceTrustSeeds(prefixes: readonly string[]): void {
  const files = new Set<string>(trustSeeds.keys());
  const configDir = process.env['CLAUDE_CONFIG_DIR'];
  if (configDir !== undefined && configDir.length > 0) {
    files.add(join(configDir, '.claude.json'));
  }
  files.add(join(homedir(), '.claude.json'));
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
      // 尽力而为：种子键都在临时路径下，孤儿无害。
    }
  }
  trustSeeds.clear();
}

// ---------------------------------------------------------------------------
// jj 计数包装：评审工作区 edit arming + 合并后分叉注入（一次性钩子）
// ---------------------------------------------------------------------------

export class CountingJj implements JjMergePort {
  private readonly real: JjAdapter;
  /** 一次性：下一次带 rev 的 workspaceAdd 后执行 `jj edit -r <rev>`（评审工作区适配）。 */
  armEditOnNextRevAdd = false;
  /** 一次性：下一次对指定目录的 snapshot 前，向该目录写入杂散文件（合并后分叉注入）。 */
  divergeBeforeSnapshotAt: string | null = null;

  readonly workspaceAddCalls: Array<{ name: string; rev?: string }> = [];
  readonly workspaceForgetCalls: string[] = [];
  readonly snapshotCalls: string[] = [];
  readonly moveBookmarkFFCalls: unknown[] = [];
  readonly bookmarkCurrentCalls: string[] = [];

  constructor(real: JjAdapter) {
    this.real = real;
  }

  async workspaceAdd(input: {
    readonly name: string;
    readonly path: string;
    readonly rev?: string | undefined;
  }): Promise<{ ok: true; name: string; path: string; opIds: string[] }> {
    this.workspaceAddCalls.push({ name: input.name, ...(input.rev !== undefined ? { rev: input.rev } : {}) });
    const added = await this.real.workspaceAdd({
      name: input.name,
      path: input.path,
      ...(input.rev !== undefined ? { rev: input.rev } : {}),
    });
    // 夹具适配 4：T2.3 create.sh 对 /work/.jj 与 /work/.git 叠 tmpfs 遮蔽，而纯
    // jj workspace 无 .git——docker 无法在只读 bind 上创建挂载点（实测 OCI
    // "read-only file system"）。补空 .git 目录作挂载点（空目录不入快照、无副作用）。
    fs.mkdirSync(join(added.path, '.git'), { recursive: true });
    if (this.armEditOnNextRevAdd && input.rev !== undefined) {
      this.armEditOnNextRevAdd = false;
      await execJj(added.path, ['edit', '-r', input.rev]);
    }
    return added;
  }

  async workspaceForget(name: string): Promise<{ ok: true; name: string; opIds: string[] }> {
    this.workspaceForgetCalls.push(name);
    return this.real.workspaceForget(name);
  }

  async editRev(input: {
    readonly dir: string;
    readonly rev: string;
  }): Promise<{ ok: true; commitId: string; opIds: string[] }> {
    // 发现 M 的 src 侧修复：评审服务在 workspaceAdd 后自行钉 @；夹具早前的
    // armEditOnNextRevAdd 钩子保留（先钉一次后本调用幂等无操作）。
    return this.real.editRev(input);
  }

  async snapshot(dir?: string | undefined): Promise<{ ok: true; commitId: string; treeId: string; opIds: string[] }> {
    const key = dir ?? '(root)';
    if (this.divergeBeforeSnapshotAt !== null && key === this.divergeBeforeSnapshotAt) {
      this.divergeBeforeSnapshotAt = null;
      // 外部改动注入：写杂散文件（真实 jj 快照会把它并入工作副本 → 版本分叉）。
      fs.mkdirSync(join(key, 'src', 'a'), { recursive: true });
      fs.writeFileSync(join(key, 'src', 'a', 'stray-external.txt'), 'external edit after merge\n');
    }
    this.snapshotCalls.push(key);
    return this.real.snapshot(dir);
  }

  async diffPaths(rev: string, ownedPaths: readonly string[]): Promise<{ ok: true; paths: string[] }> {
    return this.real.diffPaths(rev, ownedPaths);
  }

  async conflictList(rev: string): Promise<{ ok: true; conflicts: string[] }> {
    return this.real.conflictList(rev);
  }

  async bookmarkCurrent(bookmark: string): Promise<{ ok: true; commitId: string }> {
    this.bookmarkCurrentCalls.push(bookmark);
    return this.real.bookmarkCurrent(bookmark);
  }

  async rebase(input: { readonly rev: string; readonly newBase: string }): Promise<{
    ok: true;
    newCommitId: string;
    conflicts: string[];
    opIds: string[];
  }> {
    return this.real.rebase(input);
  }

  async moveBookmarkFF(input: {
    readonly bookmark: string;
    readonly toCommit: string;
    readonly expectedCurrent: string;
  }): Promise<{ ok: true; from: string; to: string; opIds: string[] }> {
    this.moveBookmarkFFCalls.push({ ...input });
    return this.real.moveBookmarkFF(input);
  }

  async opLogReceipt(n?: number | undefined): Promise<{ ok: true; opIds: string[] }> {
    return this.real.opLogReceipt(n);
  }
}

// ---------------------------------------------------------------------------
// 环境注入包装：destroy 失败注入（单项 failed 可重试场景）
// ---------------------------------------------------------------------------

export class InjectingEnv implements EnvLifecyclePort {
  private readonly real: ReturnType<typeof createEnvironmentAdapter>;
  readonly failDestroyFor = new Set<string>();
  readonly createdEnvIds: string[] = [];
  readonly destroyCalls: string[] = [];
  readonly suspendCalls: string[] = [];
  readonly resumeCalls: string[] = [];

  constructor(real: ReturnType<typeof createEnvironmentAdapter>) {
    this.real = real;
  }

  async create(input: { readonly workspaceHostPath: string; readonly taskDirRel: string }): Promise<CreateReceipt> {
    const receipt = await this.real.create(input);
    this.createdEnvIds.push(receipt.envInstanceId);
    return receipt;
  }

  async setWritable(envId: string): Promise<SwitchReceipt> {
    return this.real.setWritable(envId);
  }

  async setReadonly(envId: string): Promise<SwitchReceipt> {
    return this.real.setReadonly(envId);
  }

  async destroy(envId: string): Promise<DestroyReceipt> {
    this.destroyCalls.push(envId);
    if (this.failDestroyFor.has(envId)) {
      throw new GovError('E_ENV_LIFECYCLE_FAILED', `注入的 destroy 失败(集成测试): ${envId}`);
    }
    return this.real.destroy(envId);
  }

  async suspend(envId: string): Promise<SuspendReceipt> {
    this.suspendCalls.push(envId);
    return this.real.suspend(envId);
  }

  async resume(envId: string): Promise<ResumeReceipt> {
    this.resumeCalls.push(envId);
    return this.real.resume(envId);
  }
}

// ---------------------------------------------------------------------------
// Orca 受控 Shim：执行派工真启（new-child + claude + 信任种子），评审派工脚本化
// ---------------------------------------------------------------------------

interface FabricatedReceipt {
  readonly dispatchId: string;
  readonly terminalHandle: string;
}

/**
 * 本夹具认得的 agent。执行派工只接受任务书写 opencode 的，夹具把它换成 claude 真启
 * （文件头适配 1）；评审派工接受 claude、codex，返回脚本化的 ready 回执（适配 2）。
 * 名单之外的 agent 直接抛错：夹具没有为它准备启动方式。
 *
 * 这两个名单也是夹具对「安装名单」查询的回答。夹具能启动哪些 agent 是它自己决定的，
 * 不去问真实 Orca：用户在 Orca 设置里关掉 opencode 时，测试不该跟着失败，何况夹具
 * 本来就不用 opencode 启动。
 */
export const FIXTURE_EXECUTOR_AGENTS: readonly string[] = ['opencode'];
export const FIXTURE_REVIEWER_AGENTS: readonly string[] = ['claude', 'codex'];
/**
 * 占位执行者的模型和推理强度。任务书没写时用它，不让测试跟着机器的默认强度走。理由是
 * 2026-11-28 实测的两条。一，默认强度下执行者动手慢得多：收到任务到第一次动手，中位 35.5 秒、
 * 最大 144.8 秒，low 是中位 3.0 秒、最大 6.4 秒（F5）。二，费 token：动手前输出的 token 中位约
 * 7500 个，low 约 1000 个（F5）。F18、F19 是在适配层测试的指令上量的数字：xhigh 第一轮输出
 * 1500 到 6100 个 token，24 到 59 秒后才动手，四个并发时 65 到 102 秒；low 是 140 到 340 个
 * token，2 到 12 秒。
 * 执行者第一次启动时，动手慢不会让 Orca 把它判成没起来：默认强度那一轮集成测试 57 条派工里，
 * 首次启动出问题的是 0 条（F5）。往已有会话里投递消息是另一回事：那一轮有 1 条后续派工 30 秒内
 * 没被观察到回合开始，被 Orca 停掉了（F7）。
 * 占位执行者只发一条回报，用不着高强度思考。
 */
export const FIXTURE_PLACEHOLDER_MODEL = 'glm-5.4';
export const FIXTURE_PLACEHOLDER_EFFORT = 'low';
/**
 * 环境变量 GOV_IT_DEFAULT_EFFORT 设成 1 时为真：占位执行者不再补上面的模型和强度，任务书没写
 * 就原样不传，执行者用机器的默认强度启动。生产里不写模型和强度的任务书走的就是这条路，平时
 * 没有用例覆盖，所以留一个开关让整套集成测试按这条路真实跑一遍，跑法是
 * `GOV_IT_DEFAULT_EFFORT=1 pnpm test:integration`。只认 1：设了却不是 1，空串也算，加载时直接
 * 报错并写明要打开请设成 1，免得以为在测默认强度，实际启动的还是 low。
 */
export const FIXTURE_PLACEHOLDER_USES_DEFAULT = readPlaceholderUsesDefault();

function readPlaceholderUsesDefault(): boolean {
  const value = process.env['GOV_IT_DEFAULT_EFFORT'];
  if (value === undefined) {
    return false;
  }
  if (value === '1') {
    return true;
  }
  throw new Error(
    `环境变量 GOV_IT_DEFAULT_EFFORT 只能不设或者设成 1，收到的是「${value.length > 0 ? value : '空串'}」。` +
      '要打开请设成 1：GOV_IT_DEFAULT_EFFORT=1 pnpm test:integration',
  );
}

let defaultEffortStartAnnounced = false;

/**
 * 占位执行者用机器的默认强度启动之前，每个测试进程往标准错误说明一次。结论不能只看用例过不过：
 * 要看执行者多久动手并回报，以及有没有用例因为等得短而失败。执行者第一次启动时，动手慢不会让
 * Orca 把它判成没起来，见上面占位常量的说明。
 */
export function announceDefaultEffortStart(): void {
  if (defaultEffortStartAnnounced) {
    return;
  }
  defaultEffortStartAnnounced = true;
  console.error(
    'GOV_IT_DEFAULT_EFFORT=1：接下来的真实启动不带模型和强度，占位执行者用的是机器的默认强度，不是 low。' +
      '结论看执行者多久动手并回报，以及有没有用例因为等得短而失败。',
  );
}

/**
 * 命令路线真实启动用的命令：一个只在用户登录 shell 里有的别名。2026-11-28 的阶段 0 探针
 * （Orca 1.4.280）用同一条命令在嵌套工作树里开终端、把派工挂上去，执行者 6 秒内回报。
 * 换一台机器、换一个人，这个别名多半不存在，用例会在「命令没有被执行」上失败。
 *
 * 前面的 DISABLE_AUTOUPDATER=1 是 2026-11-30 加的，关掉这些实例的自动更新。测试启动的实例
 * 几十秒后就被关掉终端；其中哪个在后台开始自动更新，更新就会停在半路，claude 命令跟着消失，
 * 见 .gov/issues/gt-20261127-role-command/findings.md 的 F27。它只对这一次启动生效，不改
 * 用户的别名和配置。gov 判断命令有没有被执行时对命令里的每一个词都算，多这个前缀不影响。
 * 由 Orca 直接启动的占位执行者带不上它，那一类实例仍然会自动更新。
 */
export const FIXTURE_COMMAND_LAUNCH = 'DISABLE_AUTOUPDATER=1 cglm --model glm-5.4 --effort low';

/**
 * 开终端时工作树刚建好，Orca 多数时候立刻认得，有一次要等 8 秒才认得（阶段 0 实测）。这段时间
 * 里它回 selector_not_found，夹具有界地重试这么多次，每次隔 1 秒。
 */
const COMMAND_WORKTREE_SELECT_ATTEMPTS = 20;

/**
 * 执行者走命令路线时追加给 Orca 任务的受控指令。2026-11-28 的阶段 0 探针在 Orca 1.4.280 上
 * 用这段指令走通过：终端用别名开出来、派工挂上去，执行者 6 秒内回报（探针脚本
 * command_launch_probe.mjs 的 SPEC，只换了回报的标题和正文）。占位值从 Orca 给的开头说明里取。
 */
const COMMAND_ROUTE_WORKER_INSTRUCTION = [
  '这是 gov 集成测试的受控任务（命令路线），本派工即被测对象，只做下面一步，不做任何其他事：',
  '在本终端执行一次下面的命令。三个占位值都取自你收到的开头说明：<发送方> 是说明里任意一条命令示例中 --from 后面的值，原样照抄；<任务> 是「Your task ID」一行的取值；<派工> 是说明里命令示例中 --dispatch-id 后面的值。把尖括号一并替换掉，其余参数不改：',
  'orca orchestration send --from <发送方> --type worker_done --subject "gov 集成测试命令路线完成" --body "gov 集成测试命令路线完成" --task-id <任务> --dispatch-id <派工> --outcome succeeded',
  '发送后立即结束本轮并保持空闲。不处理任何消息、不回复任何问题，不轮询、不开始新工作。不要读文件、不要写文件、不要运行测试。',
].join('\n');

/** 任务书的执行者是不是写了启动命令。任务书是 JSON 文本，读不出来按没写处理。 */
function executorUsesCommandLaunch(spec: string): boolean {
  try {
    const executor = (JSON.parse(spec) as { agentPolicy?: { executor?: { command?: unknown } } }).agentPolicy?.executor?.command;
    return typeof executor === 'string';
  } catch {
    return false;
  }
}

/** 评审工作区的目录名前缀，见 reviews.ts 建评审工作区时取的名字。 */
const REVIEW_WORKSPACE_PREFIX = 'gr-';

/**
 * 是不是评审派工：只看工作区路径，不看 agent 名。评审工作区的目录名以 gr- 开头，
 * 执行工作区的以 gt- 开头，都在仓库的 .gov-workspaces 下。按 agent 名分的话，执行者
 * 写 claude 或 codex 的用例会被当成评审派工，在没有启动任何执行者的情况下通过。
 */
export function isReviewDispatchWorktree(worktree: string): boolean {
  const workspacePath = worktree.startsWith('path:') ? worktree.slice('path:'.length) : worktree;
  return basename(workspacePath).startsWith(REVIEW_WORKSPACE_PREFIX);
}

/** 命令路线的放置翻译建出来的嵌套 git 工作树（文件头适配 4）。 */
export interface CommandWorktree {
  /** gov 交给夹具的工作区选择器。 */
  readonly selector: string;
  /** 嵌套工作树在磁盘上的实际路径，信任种子、终端、派工都对它。 */
  readonly path: string;
  readonly branch: string;
}

/** gov 把派工挂到终端上时传给夹具的参数，原样记下（文件头适配 4、5）。 */
export interface TerminalStartCall {
  /** gov 传来的 Orca 任务号：执行者的，或者执行者那个任务（评审派工时 gov 仍传它）。 */
  readonly task: string;
  readonly worktree: string;
  readonly terminal: string;
  readonly retryOf?: string;
}

/** 夹具给评审派工另建的 Orca 任务（文件头适配 5）。 */
export interface ReviewOrcaTask {
  readonly taskId: string;
  /** gov 传来的任务号，也就是执行者的 Orca 任务。 */
  readonly govTaskId: string;
}

export class DispatchOrcaShim implements OrcaSettlementPort, OrcaTerminalPort {
  readonly real: OrcaAdapter;
  private readonly repoDirReal: string;
  private readonly repoDisplayName: string;
  /**
   * 嵌套 git 工作树的起点提交，由 buildRail 在任务书基准提交定下来之后写入。不给时 git 用
   * 仓库的 HEAD。
   */
  commandWorktreeStartPoint: string | null = null;
  /** 命令路线开终端时做过的放置翻译，按先后排。 */
  readonly commandWorktrees: CommandWorktree[] = [];
  readonly terminalCreateCalls: Array<{ readonly worktree: string; readonly title: string; readonly command: string }> = [];
  readonly terminalHandles: string[] = [];
  readonly terminalCloseCalls: string[] = [];
  /** gov 每次把派工挂到终端上传来的参数，按先后排。 */
  readonly terminalStarts: TerminalStartCall[] = [];
  /** 派工号 → 它挂着的 gov 开的终端。收尾时先关终端再停派工，要按它找终端。 */
  private readonly terminalByDispatch = new Map<string, string>();
  /** 给评审派工另建的 Orca 任务，按先后排（文件头适配 5）。 */
  readonly reviewOrcaTasks: ReviewOrcaTask[] = [];
  /** 这些任务所在的 Run，由 buildRail 写入。给评审派工另建任务时要用。 */
  runId: string | null = null;
  /** 另建评审任务用的适配器：它建的任务固定带 --run。第一次用到时才建。 */
  private reviewTaskOrca: OrcaAdapter | null = null;
  /** 终端句柄 → 它所在的嵌套工作树。挂派工时按它换工作区。 */
  private readonly commandWorktreeByTerminal = new Map<string, CommandWorktree>();
  /** 脚本化评审派工（dispatchId → 回执事实）。 */
  private readonly fabricated = new Map<string, FabricatedReceipt>();
  private nextFabricated = 1;
  /** 真实执行派工（dispatchId → 预测工作树名），after() 收尾用。 */
  readonly realWorktreeNames: string[] = [];

  readonly taskCreateCalls: Array<{ spec: string }> = [];
  readonly realStarts: string[] = [];
  readonly stopCalls: Array<{ dispatch: string; alreadySettled: boolean | null }> = [];
  readonly releaseCalls: Array<{ dispatch: string; state: string }> = [];

  constructor(real: OrcaAdapter, repoDirReal: string, repoDisplayName: string) {
    this.real = real;
    this.repoDirReal = repoDirReal;
    this.repoDisplayName = repoDisplayName;
  }

  async taskCreate(input: {
    readonly spec: string;
    readonly taskTitle?: string | undefined;
    readonly deps?: readonly string[] | undefined;
    readonly parent?: string | undefined;
  }): Promise<{ ok: true; raw: TaskReceipt }> {
    this.taskCreateCalls.push({ spec: input.spec });
    // 任务书摘要追加受控执行指令：Orca 任务自足（check 一次 + worker_done）。执行者走命令路线
    // 时换用阶段 0 探针走通过的那一段。
    const instruction = executorUsesCommandLaunch(input.spec) ? COMMAND_ROUTE_WORKER_INSTRUCTION : CONTROLLED_WORKER_INSTRUCTION;
    return this.real.taskCreate({
      spec: `${input.spec}\n\n${instruction}`,
      ...(input.taskTitle !== undefined ? { taskTitle: input.taskTitle } : {}),
      ...(input.deps !== undefined ? { deps: input.deps } : {}),
      ...(input.parent !== undefined ? { parent: input.parent } : {}),
    });
  }

  /** 安装名单由夹具自己回答，不调用真实 Orca。 */
  async agentInstalled(): ReturnType<OrcaAdapter['agentInstalled']> {
    return {
      ok: true,
      raw: { agents: [...FIXTURE_EXECUTOR_AGENTS, ...FIXTURE_REVIEWER_AGENTS].map((id) => ({ id })) },
    };
  }

  async workerStart(input: {
    readonly task: string;
    readonly worktree: string;
    readonly agent?: string | undefined;
    readonly model?: string | undefined;
    readonly effort?: string | undefined;
    readonly terminal?: string | undefined;
    readonly retryOf?: string | undefined;
    readonly repo?: string | undefined;
    readonly name?: string | undefined;
  }): Promise<{ ok: true; raw: WorkerStartReceipt }> {
    // 命令路线：把派工挂到 gov 开的终端上。终端在放置翻译后的嵌套工作树里，派工的工作区
    // 一并换成它。评审者也一样真实挂载，不走下面脚本化的那一路。
    if (input.terminal !== undefined) {
      const placed = this.commandWorktreeByTerminal.get(input.terminal);
      if (placed === undefined) {
        throw new Error(`DispatchOrcaShim 不认识终端 ${input.terminal}: 它不是这个夹具开出来的`);
      }
      if (placed.selector !== input.worktree) {
        throw new Error(
          `DispatchOrcaShim 的终端 ${input.terminal} 开在工作区 ${placed.selector}，挂派工时给的工作区却是 ${input.worktree}`,
        );
      }
      this.terminalStarts.push({
        task: input.task,
        worktree: input.worktree,
        terminal: input.terminal,
        ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
      });
      // 评审派工不能和执行者共用一个 Orca 任务（文件头适配 5）：另建一个，挂在它上面。
      const orcaTask = isReviewDispatchWorktree(input.worktree) ? await this.newReviewTask(input.task) : input.task;
      const started = await this.real.workerStart({
        task: orcaTask,
        worktree: `path:${placed.path}`,
        terminal: input.terminal,
        ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
      });
      if (started.raw.state === 'ready') {
        this.realStarts.push(started.raw.dispatchId);
        this.terminalByDispatch.set(started.raw.dispatchId, input.terminal);
      }
      return started;
    }
    const agent = input.agent;
    if (isReviewDispatchWorktree(input.worktree)) {
      if (agent === undefined || !FIXTURE_REVIEWER_AGENTS.includes(agent)) {
        throw new Error(
          `DispatchOrcaShim 的评审派工只接受 ${FIXTURE_REVIEWER_AGENTS.join('、')}，收到的是「${agent ?? '未写 agent'}」`,
        );
      }
      // 评审派工：脚本化 ready 回执（简报裁定不真启评审员）；身份不命中禁任。
      const n = this.nextFabricated++;
      const dispatchId = `govshim-disp-${n}`;
      const terminalHandle = `govshim-term-${n}`;
      this.fabricated.set(dispatchId, { dispatchId, terminalHandle });
      return {
        ok: true,
        raw: {
          runId: 'govshim-run',
          taskId: input.task,
          dispatchId,
          state: 'ready',
          effects: [{ kind: 'terminal', role: 'agent', id: terminalHandle }],
          residualResources: [],
          terminalHandle,
          sessionId: `govshim-rev-${n}`,
        },
      };
    }
    // 不是评审派工的一律按执行派工处理，真实启动之前先按执行名单校验。
    if (agent === undefined || !FIXTURE_EXECUTOR_AGENTS.includes(agent)) {
      throw new Error(
        `DispatchOrcaShim 的执行派工只接受 ${FIXTURE_EXECUTOR_AGENTS.join('、')}，收到的是「${agent ?? '未写 agent'}」。要让它真启动，先把它加进 FIXTURE_EXECUTOR_AGENTS，并为它准备启动方式`,
      );
    }
    // 执行派工：真实 new-child 工作树 + claude（适配记录见文件头）。任务书写了模型和强度就
    // 原样转给真实适配器；没写时用占位执行者自己的，不让测试跟着机器的默认强度走。
    // GOV_IT_DEFAULT_EFFORT=1 时不补占位值，任务书没写就原样不传，见 FIXTURE_PLACEHOLDER_USES_DEFAULT。
    const govName = input.worktree.split('/').at(-1) ?? 'govws';
    const name = `w-${govName.replace(/^gt-/, '').replace(/[^A-Za-z0-9._-]/g, '-')}`;
    this.realWorktreeNames.push(name);
    assertShellStartupQuiet();
    seedClaudeWorkspaceTrust([predictWorktreePath(this.repoDisplayName, name)]);
    const model = input.model ?? (FIXTURE_PLACEHOLDER_USES_DEFAULT ? undefined : FIXTURE_PLACEHOLDER_MODEL);
    // 任务书写了模型、没写强度时保持不传；只在两样都没写时用占位执行者自己的强度。
    const effort =
      input.effort ?? (input.model === undefined && !FIXTURE_PLACEHOLDER_USES_DEFAULT ? FIXTURE_PLACEHOLDER_EFFORT : undefined);
    if (FIXTURE_PLACEHOLDER_USES_DEFAULT && model === undefined && effort === undefined) {
      announceDefaultEffortStart();
    }
    const started = await this.real.workerStart({
      task: input.task,
      worktree: 'new-child',
      repo: this.repoDirReal,
      name,
      agent: 'claude',
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
    });
    if (started.raw.state === 'ready') {
      this.realStarts.push(started.raw.dispatchId);
    }
    return started;
  }

  /** 一个派工挂着的 gov 开的终端；不是挂在夹具开的终端上的派工返回 undefined。 */
  terminalOfDispatch(dispatch: string): string | undefined {
    return this.terminalByDispatch.get(dispatch);
  }

  /**
   * 给评审派工另建一个 Orca 任务（文件头适配 5），做法和试点驱动脚本的 newReviewTask 相同：
   * 先把调用方绑到这个 Run 上，再建一个带 --run 的任务。任务说明只写它是什么，评审指令仍由
   * gov 发消息给评审者。
   */
  private async newReviewTask(govTaskId: string): Promise<string> {
    if (this.runId === null) {
      throw new Error('DispatchOrcaShim 没有拿到 Run 号：buildRail 要把 Run 号写进 runId');
    }
    const orca = this.reviewTaskOrca ?? (this.reviewTaskOrca = createOrcaAdapter({ runId: this.runId }));
    // 绑定失败不计：任务创建带了 --run，不依赖当前绑定。
    await orca.runUse(this.runId).catch(() => undefined);
    const round = this.reviewOrcaTasks.length + 1;
    const created = await orca.taskCreate({
      spec:
        `独立评审任务（第 ${round} 轮）：审查 gov 任务 ${govTaskId} 的受审提交。`
        + '等待协调者消息中的评审指令，未收到指令前保持空闲。',
      taskTitle: `gov review ${govTaskId} r${round}`,
    });
    this.reviewOrcaTasks.push({ taskId: created.raw.task.id, govTaskId });
    return created.raw.task.id;
  }

  // —— 命令路线（文件头适配 4）：开终端、读画面、关终端 ——

  /** 在已登记的仓库里用 git 建一个嵌套工作树，代替 gov 的工作区；信任种子按它的实际路径预置。 */
  private async placeCommandWorktree(selector: string): Promise<CommandWorktree> {
    const govPath = selector.startsWith('path:') ? selector.slice('path:'.length) : selector;
    const name = `cmd-${basename(govPath)}`;
    const dir = join(this.repoDirReal, '.gov-workspaces', name);
    const branch = `gov-command/${name}`;
    const startPoint = this.commandWorktreeStartPoint;
    await execFileAsync(
      'git',
      ['worktree', 'add', '-q', '-b', branch, dir, ...(startPoint === null ? [] : [startPoint])],
      { cwd: this.repoDirReal, timeout: 60_000 },
    );
    const path = fs.realpathSync.native(dir);
    // 信任预置要排在开终端之前，并且对着终端实际所在的目录，否则 Claude Code 停在信任提示上。
    seedClaudeWorkspaceTrust([path]);
    const placed: CommandWorktree = { selector, path, branch };
    this.commandWorktrees.push(placed);
    return placed;
  }

  /**
   * Orca 是把命令敲进一个新开的登录 shell。shell 启动时如果有提示在等人按键，命令的第一个
   * 字符会被吃掉，所以这里和 workerStart 一样先做启动前检查。
   */
  async terminalCreate(input: {
    readonly worktree: string;
    readonly title: string;
    readonly command: string;
  }): Promise<{ ok: true; raw: TerminalCreateReceipt }> {
    this.terminalCreateCalls.push({ worktree: input.worktree, title: input.title, command: input.command });
    assertShellStartupQuiet();
    const placed = await this.placeCommandWorktree(input.worktree);
    const selector = `path:${placed.path}`;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const created = await this.real.terminalCreate({ worktree: selector, title: input.title, command: input.command });
        this.terminalHandles.push(created.raw.handle);
        this.commandWorktreeByTerminal.set(created.raw.handle, placed);
        return created;
      } catch (err) {
        const notYetKnown = err instanceof OrcaAdapterError && err.detail.orcaErrorCode === 'selector_not_found';
        if (!notYetKnown || attempt >= COMMAND_WORKTREE_SELECT_ATTEMPTS) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
  }

  async terminalRead(input: { readonly terminal: string; readonly limit?: number | undefined }): Promise<{ ok: true; raw: TerminalReadReceipt }> {
    return this.real.terminalRead({ terminal: input.terminal, ...(input.limit !== undefined ? { limit: input.limit } : {}) });
  }

  async terminalClose(terminal: string): Promise<{ ok: true; raw: TerminalCloseReceipt }> {
    this.terminalCloseCalls.push(terminal);
    return this.real.terminalClose(terminal);
  }

  async workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    const fabricated = this.fabricated.get(dispatch);
    if (fabricated !== undefined) {
      return { ok: true, raw: { dispatchId: dispatch, state: 'stopped', alreadySettled: false, processAction: 'none' } };
    }
    const receipt = await this.real.workerStop(dispatch);
    this.stopCalls.push({ dispatch, alreadySettled: receipt.raw.alreadySettled ?? null });
    return receipt;
  }

  async workerShow(dispatch: string): Promise<{ ok: true; raw: WorkerShowReceipt }> {
    if (this.fabricated.has(dispatch)) {
      return {
        ok: true,
        raw: { dispatch: { id: dispatch, taskId: '', status: 'stopped' }, worker: { dispatchId: dispatch, state: 'stopped' } },
      };
    }
    return this.real.workerShow(dispatch);
  }

  async workerAbandon(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    if (this.fabricated.has(dispatch)) {
      return { ok: true, raw: { dispatchId: dispatch, state: 'abandoned', alreadySettled: true, processAction: 'none' } };
    }
    return this.real.workerAbandon(dispatch);
  }

  async workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    if (this.fabricated.has(dispatch)) {
      return { ok: true, raw: { dispatchId: dispatch, state: 'released', alreadySettled: true, processAction: 'none' } };
    }
    const receipt = await this.real.workerRelease(dispatch);
    this.releaseCalls.push({ dispatch, state: receipt.raw.state });
    return receipt;
  }

  async sendToDispatch(input: {
    readonly dispatch: string;
    readonly type: 'status' | 'merge_ready' | 'question';
    readonly subject: string;
    readonly body: string;
    readonly filesModified?: readonly string[] | undefined;
  }): Promise<{ ok: true; raw: unknown }> {
    return this.real.sendToDispatch({
      dispatch: input.dispatch,
      type: input.type,
      subject: input.subject,
      body: input.body,
      ...(input.filesModified !== undefined ? { filesModified: input.filesModified } : {}),
    });
  }
}

// ---------------------------------------------------------------------------
// 轨道（rail）：一场景 = 一临时仓 + 一任务 + 一组服务依赖
// ---------------------------------------------------------------------------

export interface SharedContext {
  readonly stamp: string;
  readonly db: DatabaseSync;
  readonly envReal: ReturnType<typeof createEnvironmentAdapter>;
  readonly env: InjectingEnv;
  readonly orcaReal: OrcaAdapter;
  readonly runId: string;
  readonly rails: Rail[];
  readonly tmpRoots: string[];
}

export interface Rail {
  readonly scenario: string;
  readonly tmpRoot: string;
  readonly repoDir: string;
  readonly repoDirReal: string;
  readonly orcaRepoId: string;
  readonly repoDisplayName: string;
  readonly config: GovConfig;
  readonly jj: CountingJj;
  readonly orca: DispatchOrcaShim;
  readonly spec: Record<string, unknown>;
  readonly taskId: string;
  readonly baseCommit: string;
}

const noOpTrust: TrustProvision = async (): Promise<TrustHandle> => ({ cleanup: async () => {} });

export function lifecycleSpec(scenario: string, repoId: string, baseCommit: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    taskId: `gt-t33-${scenario}`,
    problem: `T3.3 生命周期集成场景 ${scenario}`,
    inScope: ['src/a'],
    outOfScope: ['src/b'],
    nonGoals: ['不引入新框架'],
    ownedPaths: ['src/a', 'out'],
    repoId,
    target: { kind: 'top-level', bookmark: 'main' },
    baseCommitId: baseCommit,
    acceptanceCriteria: [
      {
        type: 'command',
        criterionId: 'cmd-1',
        config: { command: ['pnpm', 'test'], cwd: 'review-workspace', expectedExit: 0 },
      },
      {
        type: 'artifact',
        criterionId: 'art-1',
        config: { path: 'out/report.md', minBytes: 1, maxBytes: 1_048_576 },
      },
      { type: 'manual', criterionId: 'man-1', config: { description: '人工核验收尾' } },
    ],
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxReviewRounds: 2, maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 },
  };
}

export async function createSharedContext(): Promise<SharedContext> {
  const tmpRoot = fs.mkdtempSync(join('/', 'tmp', `gov-t33it-${STAMP}-shared-`));
  const db = openDatabase(join(tmpRoot, 'gov.db'));
  migrate(db);
  const envReal = createEnvironmentAdapter({ repoRoot: join(import.meta.dirname, '..', '..', '..') });
  const env = new InjectingEnv(envReal);
  const orcaReal = createOrcaAdapter();
  await orcaReal.doctor();
  const run = await orcaReal.runCreate(`gov-t33it-${STAMP} 生命周期集成`);
  return { stamp: STAMP, db, envReal, env, orcaReal, runId: run.raw.run.id, rails: [], tmpRoots: [tmpRoot] };
}

export async function buildRail(shared: SharedContext, scenario: string): Promise<Rail> {
  const tmpRoot = fs.mkdtempSync(join('/', 'tmp', `gov-t33it-${STAMP}-${scenario}-`));
  const repoDir = join(tmpRoot, `repo${scenario}`);
  await execJj(tmpRoot, ['git', 'init', '--colocate', repoDir]);
  fs.mkdirSync(join(repoDir, 'src', 'a'), { recursive: true });
  fs.writeFileSync(join(repoDir, 'src', 'a', 'keep.txt'), 'base\n');
  await execJj(repoDir, ['commit', '-m', 'init']);
  const baseCommit = await rawCommitId(repoDir, '@-');
  await execJj(repoDir, ['bookmark', 'create', 'main', '-r', baseCommit]);

  const repoDirReal = fs.realpathSync(repoDir);
  const added = await shared.orcaReal.repoAdd(repoDir);
  const orcaRepoId = added.raw.repo.id;
  const repoDisplayName = added.raw.repo.displayName ?? `repo${scenario}`;

  const config: GovConfig = {
    schemaVersion: 1,
    repos: [{ repoId: `it-${scenario}`, hostPath: repoDir, targets: ['main'] }],
    archiveRoot: join(tmpRoot, 'archive'),
  };
  const jj = new CountingJj(createJjAdapter({ repoRoot: repoDir, config }));
  const orca = new DispatchOrcaShim(shared.orcaReal, repoDirReal, repoDisplayName);
  // 命令路线的嵌套工作树从任务的基准提交建起。
  orca.commandWorktreeStartPoint = baseCommit;
  // 给评审派工另建的 Orca 任务建在本测试的 Run 里。
  orca.runId = shared.runId;
  const rail: Rail = {
    scenario,
    tmpRoot,
    repoDir,
    repoDirReal,
    orcaRepoId,
    repoDisplayName,
    config,
    jj,
    orca,
    spec: lifecycleSpec(scenario, `it-${scenario}`, baseCommit),
    taskId: `gt-t33-${scenario}`,
    baseCommit,
  };
  shared.rails.push(rail);
  shared.tmpRoots.push(tmpRoot);
  return rail;
}

export interface ActiveState {
  readonly claimId: string;
  readonly dispatchId: string;
  readonly workspaceId: string;
  readonly devWsPath: string;
  readonly devEnvId: string;
}

/** 铺到 ACTIVE：declare → claim → gov 立即 workerStop 结算（worker 消失路径）→ accept。 */
export async function driveToActive(rail: Rail, shared: SharedContext): Promise<ActiveState> {
  await declareTask({ db: shared.db, config: rail.config, orca: rail.orca }, { spec: rail.spec, session: DECLARER_SESSION });
  const claims = createClaimService({
    db: shared.db,
    config: rail.config,
    orca: rail.orca,
    jj: rail.jj,
    env: shared.env,
    trustProvision: noOpTrust,
    stepTimeoutMs: 120_000,
  });
  const claim = await claims.claim(COORD_SESSION, { taskId: rail.taskId });
  if (claim.workType !== 'engineering') {
    throw new Error('生命周期夹具只支持 engineering 认领');
  }
  // worker 消失路径：启动后立即被 gov workerStop 结算（幂等；后续合并再 stop 已 settled）。
  await rail.orca.workerStop(claim.dispatchId);
  await claims.accept({
    taskId: rail.taskId,
    claimId: claim.claimId,
    tokenClaimId: claim.claimId,
    session: EXEC_SESSION,
  });
  const ws = shared.db
    .prepare('SELECT host_path, env_instance_id FROM workspaces WHERE workspace_id = ?')
    .get(claim.workspace.workspaceId) as { host_path: string; env_instance_id: string } | undefined;
  if (ws === undefined) {
    throw new Error(`认领工作区行缺失: ${claim.workspace.workspaceId}`);
  }
  return {
    claimId: claim.claimId,
    dispatchId: claim.dispatchId,
    workspaceId: claim.workspace.workspaceId,
    devWsPath: String(ws.host_path),
    devEnvId: String(ws.env_instance_id),
  };
}

export interface ApprovedState extends ActiveState {
  readonly submissionId: string;
  readonly commitId: string;
  readonly reviewId: string;
  readonly reviewerCapabilityId: string;
  readonly artHash: string;
}

/** 铺到 APPROVED：写工作文件 → submit → 建评审 → 接受 → 人工回执 → approved 结论。 */
export async function driveToApproved(rail: Rail, shared: SharedContext): Promise<ApprovedState> {
  const active = await driveToActive(rail, shared);
  // 模拟 worker 开发改动：测试自己经 jj 写入（ownedPaths 内）。
  fs.writeFileSync(join(active.devWsPath, 'src', 'a', `hello-${rail.scenario}.ts`), `export const scenario = '${rail.scenario}';\n`);
  const report = `# report ${rail.scenario}\n内容 ${STAMP}\n`;
  fs.mkdirSync(join(active.devWsPath, 'out'), { recursive: true });
  fs.writeFileSync(join(active.devWsPath, 'out', 'report.md'), report);
  const artHash = sha256(report);

  const submissions = createSubmissionService({ db: shared.db, config: rail.config, jj: rail.jj, stepTimeoutMs: 120_000 });
  const submitted = await submissions.submit({
    taskId: rail.taskId,
    claimId: active.claimId,
    tokenClaimId: active.claimId,
    session: EXEC_SESSION,
    evidenceManifest: [
      { criterionId: 'cmd-1', exitCode: 0 },
      { criterionId: 'art-1', artifactHash: artHash },
    ],
  });
  if (!isSubmitAccepted(submitted)) {
    throw new Error(`submit 不应要求 rebase: ${JSON.stringify(submitted)}`);
  }

  rail.jj.armEditOnNextRevAdd = true;
  const reviews = createReviewService({
    db: shared.db,
    config: rail.config,
    orca: rail.orca,
    jj: rail.jj,
    env: shared.env,
    stepTimeoutMs: 120_000,
  });
  const session = await reviews.onMergeReady({ taskId: rail.taskId, session: 'gov-poll' });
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
        { criterionId: 'art-1', artifactHash: artHash },
        { criterionId: 'man-1', manualDecisionId: manual.manualDecisionId },
      ],
      reportRef: `gov-it://${rail.taskId}/review-report`,
    },
  });
  if (verdict.taskStatus !== 'APPROVED') {
    throw new Error(`评审结论后任务应为 APPROVED，实际 ${verdict.taskStatus}`);
  }
  return {
    ...active,
    submissionId: submitted.submissionId,
    commitId: submitted.commitId,
    reviewId: session.reviewId,
    reviewerCapabilityId: session.reviewerCapabilityId ?? 'reviewer',
    artHash,
  };
}

/**
 * 回基准的安全网，给命令路线的集成测试用：容器、jj 工作区、Orca 派工和工作树、注册仓、信任
 * 种子、临时目录，做法和 lifecycle.test.ts 的收尾钩子相同。命令路线自己开的终端和嵌套工作树
 * 由调用方先收掉。返回收尾中出的错，调用方断言它为空。
 */
export async function teardownRails(shared: SharedContext): Promise<unknown[]> {
  const errors: unknown[] = [];
  // 1. 容器：销毁本测试全部 env（幂等），断言 docker ps -a 无残留。
  for (const envId of shared.env.createdEnvIds) {
    try {
      await shared.envReal.destroy(envId);
    } catch {
      // 已销毁则跳过。
    }
  }
  try {
    const leftovers: string[] = [];
    for (const envId of shared.env.createdEnvIds) {
      leftovers.push(...(await dockerPsNames(envId)));
    }
    assert.ok(leftovers.length === 0, `docker ps -a 应无本测试容器残留: ${leftovers.join(', ')}`);
  } catch (err) {
    errors.push(err);
  }

  // 2. jj 工作区：注销仍登记的 gt-*/gr-* 工作区。
  for (const rail of shared.rails) {
    try {
      const names = (await execJj(rail.repoDir, ['workspace', 'list', '-T', 'name ++ "\\n"'])).stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && line !== 'default');
      for (const name of names) {
        await execJj(rail.repoDir, ['workspace', 'forget', name]).catch(() => undefined);
      }
    } catch (err) {
      errors.push(err);
    }
  }

  // 3. Orca：释放真实派工、删自建工作树、注销注册仓。
  for (const rail of shared.rails) {
    for (const dispatch of rail.orca.realStarts) {
      try {
        await shared.orcaReal.workerRelease(dispatch);
      } catch (err) {
        if (
          !(err instanceof OrcaAdapterError && (err.detail as { orcaErrorCode?: string } | undefined)?.orcaErrorCode === 'dispatch_inactive')
        ) {
          errors.push(err);
        }
      }
    }
    try {
      const listed = await shared.orcaReal.worktreeList({ repo: rail.repoDir });
      for (const worktree of listed.raw.worktrees) {
        if (worktree.isMainWorktree === true || !worktree.path.includes('orca/workspaces')) {
          continue;
        }
        await shared.orcaReal.worktreeRm(worktree.path);
      }
    } catch (err) {
      errors.push(err);
    }
    try {
      await shared.orcaReal.projectSetupDelete(rail.orcaRepoId);
    } catch (err) {
      errors.push(err);
    }
  }

  // 4. 基准：repo 已注销、全局工作树清单里没有本测试的残留。
  for (const rail of shared.rails) {
    try {
      await shared.orcaReal.repoShow(rail.repoDir).then(
        () => errors.push(new Error(`repo 应已注销: ${rail.repoDir}`)),
        (err: unknown) => {
          if (!(err instanceof GovError)) {
            errors.push(err);
          }
        },
      );
    } catch (err) {
      errors.push(err);
    }
  }
  try {
    const all = await shared.orcaReal.worktreeList();
    const leaked = all.raw.worktrees.filter((worktree) => worktree.path.includes(`gov-t33it-${shared.stamp}`));
    assert.ok(leaked.length === 0, `Orca 工作树清单应回基准，残留: ${leaked.map((worktree) => worktree.path).join(', ')}`);
  } catch (err) {
    errors.push(err);
  }

  // 5. 信任种子与临时目录。
  const prefixes: string[] = shared.tmpRoots.map((root) => fs.realpathSync(root));
  for (const rail of shared.rails) {
    for (const name of rail.orca.realWorktreeNames) {
      prefixes.push(predictWorktreePath(rail.repoDisplayName, name));
    }
  }
  removeClaudeWorkspaceTrustSeeds(prefixes);
  shared.db.close();
  for (const root of shared.tmpRoots) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (err) {
      errors.push(err);
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// 断言助手
// ---------------------------------------------------------------------------

export function dockerBin(): string {
  for (const candidate of ['/usr/local/bin/docker', '/opt/homebrew/bin/docker']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'docker';
}

export async function dockerPsNames(nameFilter: string): Promise<string[]> {
  const { stdout } = await execFileAsync(
    dockerBin(),
    ['ps', '-a', '--filter', `name=${nameFilter}`, '--format', '{{.Names}}'],
    { timeout: 30_000, encoding: 'utf8' },
  );
  return stdout.trim().split('\n').filter((line) => line.length > 0);
}

export async function envExists(envId: string): Promise<boolean> {
  return (await dockerPsNames(envId)).length > 0;
}

export function taskStatus(shared: SharedContext, taskId: string): string {
  return String(shared.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status);
}

export function blockedReason(shared: SharedContext, taskId: string): string | null {
  const value = shared.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason;
  return value === null || value === undefined ? null : String(value);
}

export function claimStatus(shared: SharedContext, claimId: string): string {
  return String(shared.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claimId)?.status);
}

export function taskEvents(shared: SharedContext, taskId: string, type: string): Array<Record<string, unknown>> {
  return shared.db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC')
    .all(taskId, type)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
}
