// 未采用的前任会话驱动（幽灵写者产物），仅存档对照，勿 import/执行——归属与裁定见 execution/phase-3.2-report.md Phase B 节与控制器仲裁记录（2026-11-21）。
/**
 * P3.2 执行对照实验试点驱动（docs/pilots/experiment/driver/）。
 *
 * 定位：Phase B 运行驱动构建者产物，按 DESIGN.md（控制器批准冻结版＋§12
 * 开跑前钉死记录）执行 deepseek × kimi-for-coding 双臂对照实验：
 * - 治理面：gov server 生产装配（startServer）为唯一 API 面（declare 走
 *   experiment 路由）；lockDesign/dispatchRun/completeRun/evaluateRuns/recordReport
 *   按 P3.1 试点口径经编排层服务直调（携带生产级 concurrency 闸门）。
 * - 运行载体：每次尝试先经服务 dispatchRun（beforeRun 预算准入＋账本/事件真源）；
 *   workerStart 按 P1.3 口径原样转发 `claude --settings <abs>` agent Command，
 *   Orca 1.4.255 实测拒绝（agent_unconfigured，R2 登记项）→ 回落 driver 侧
 *   headless 子进程（同通道同纪律）；实际生效载体逐行记入 receipts/runs.jsonl
 *   的 carrier 字段（dispatchRun-workerStart / driver-headless-fallback），
 *   不得预填、不得回改历史行（§6 记录纪律）。若窗口期载体修复，原生路径同样
 *   支持（消息工单 + gov:run_done 回报等待）。
 * - 每尝试：工作区 = runRoot/runs/<runId>/ 由 case 模板全新物化（§12 运行口径
 *   显式化）；driver 实测冻结测试（node --test）+ 前后文件清单/哈希快照越界
 *   核验（变更集 ⊆ {src/solution.ts} 且无删除）；outcome=completed 仅当
 *   「验收通过 ∧ 未越界 ∧ 未超时」（§4）。返修 case-adjacent 串行插入
 *   （§12-1：c01-d-a1 → [c01-d-a2/a3] → c01-k-a1 → …），每 (case,arm) 至多
 *   2 次返修（maxRuns=48 = 8×2×3 上限）。
 * - 测量信封：completeRun summary = 四字段 JSON（costTokens 读 modelUsage，
 *   读不到即整封缺答——不部分采信不编造）；latencyMs 为 driver 实测派发起
 *   算至收尾墙钟；attempt 与 runId 后缀 a<N> 逐行对账（§7）。
 * - 收尾：beginEvaluation → evaluateRuns（生产确定性 judge，注入同实现）→
 *   recordReport（机械分析：§7 固定节，含臂级缺答同表、逐 case 配对表 +
 *   attempt 对账列、逐臂载体分布与平衡核对、失败清单、分母四分类、n=8 符号
 *   检验精确 p（§12-2 平局口径）、阴性结果、决定建议——不指定默认模型）。
 *   独立对抗复核与最终评估由控制器另派，本驱动不自评。
 *
 * 过程纪律（transfer-registry「P3.x 必含」）：
 * - 回执写入层掩码 govt_* 令牌；每场景结束（含中断/停车）即拷 receipts/
 *   （本驱动的 receipts 直接落 docs/pilots/experiment/receipts/，实时即拷；
 *   账本 JSONL 在收尾时拷入）；
 * - 配额排窗：连续供应商故障/预算耗尽按 PARKED 收口，写 checkpoint，
 *   下轮 --resume <checkpoint.json> 续跑（证据只增不改）。
 *
 * 运行：
 *   node docs/pilots/experiment/driver/experiment-pilot.ts [--smoke]
 *   node docs/pilots/experiment/driver/experiment-pilot.ts --resume <checkpoint.json>
 */
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { spawn } from 'node:child_process';

import {
  GOV_ROOT,
  Ledger,
  GovApi,
  orcaJson,
  jj,
  jjCommitId,
  pinRunBinding,
  readRunMessages,
  sendToWorker,
  sha256Hex,
  type Rail,
} from '../../../pilot/driver/lib.ts';
import { seedClaudeWorkspaceTrust, removePilotTrustSeeds } from '../../../pilot/driver/trust.ts';

// ---------------------------------------------------------------------------
// 常量：通道（绝对路径注入，绝不读取内容）、预算、时限、case 集（全部冻结值）
// ---------------------------------------------------------------------------

/** 臂 → 通道钉死（docs/research/model-routing-doctrine.md 注入面：local.json=deepseek、kimi.json=kimi 通道）。 */
const DEEPSEEK_SETTINGS = join(homedir(), '.cenv', 'local.json');
const KIMI_SETTINGS = join(homedir(), '.cenv', 'kimi.json');
const ARMS = [
  { armId: 'deepseek', channelId: 'deepseek', settingsPath: DEEPSEEK_SETTINGS, isBaseline: true },
  { armId: 'kimi-for-coding', channelId: 'kimi-for-coding', settingsPath: KIMI_SETTINGS, isBaseline: false },
] as const;
/** 认领载体 opencode 显式模型（同 P3.1 口径；arm 通道不受影响）。 */
const OPENCODE_MODEL = process.env['P32_OPENCODE_MODEL'] ?? 'zhipuai-coding-plan/glm-5.3-flash';

const TASK_ID = 'gt-p32-experiment-pilot';
const MAX_RUNS = 48;
const MAX_RUN_SECONDS = 1800;
const MAX_WALL_SECONDS = 43_200;
const MAX_ATTEMPTS_PER_PAIR = 3; // 1 初跑 + 2 返修（§12-1 + maxRuns=48 推导）
const DONE_ATTEMPT = MAX_ATTEMPTS_PER_PAIR + 1; // pair 完成的 nextAttempt 标记
const QUOTA_WALL_CONSECUTIVE = 2; // 连续供应商故障 → 配额排窗停车（同 P3.1）
const WORKER_MAX_TURNS = 30;
const TEST_CMD_ARGS = ['--test', 'test/solution.test.ts'];
/** 越界允许变更集（冻结）：除 src/solution.ts 外任何增/改/删都记越界。 */
const ALLOWED_CHANGES = new Set(['src/solution.ts']);
const CASE_IDS = [
  'c01-clamp-number',
  'c02-kv-lines',
  'c03-rle-json',
  'c04-event-buffer',
  'c05-retry-backoff',
  'c06-diff-allowlist',
  'c07-run-measurements',
  'c08-transition',
] as const;
const CARRIER_ENUM = ['dispatchRun-workerStart', 'driver-headless-fallback'] as const;
const FAILURE_CLASS_ENUM = [
  'none',
  'acceptance_failed',
  'scope_violation',
  'timeout',
  'runner_crashed',
  'quota_parked',
  'envelope_missing',
] as const;

const EXPERIMENT_DIR = join(GOV_ROOT, 'docs', 'pilots', 'experiment');
const CASES_DIR = join(EXPERIMENT_DIR, 'cases');
const RECEIPTS_DIR = join(EXPERIMENT_DIR, 'receipts');
const RUNS_JSONL = join(RECEIPTS_DIR, 'runs.jsonl');
const DESIGN_POINTER = 'docs/pilots/experiment/DESIGN.md（控制器批准冻结版＋§12 开跑前钉死记录，2026-11-21）';

// ---------------------------------------------------------------------------
// 回执账本：写入层掩码 govt_* 令牌（transfer-registry I2）
// ---------------------------------------------------------------------------

const TOKEN_RE = /govt_[A-Za-z0-9_-]+/g;

function maskDeep(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(TOKEN_RE, 'govt_MASKED');
  }
  if (Array.isArray(value)) {
    return value.map(maskDeep);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = maskDeep(v);
    }
    return out;
  }
  return value;
}

class MaskingLedger extends Ledger {
  record(
    scenario: string,
    step: string,
    kind: 'api' | 'service' | 'orca' | 'worker' | 'note' | 'anomaly',
    detail: Record<string, unknown>,
  ): void {
    super.record(scenario, step, kind, maskDeep(detail) as Record<string, unknown>);
  }
}

function writeJsonMasked(path: string, value: unknown): void {
  fs.writeFileSync(path, `${JSON.stringify(maskDeep(value), null, 2)}\n`);
}

function appendRunsJsonl(row: Record<string, unknown>): void {
  fs.appendFileSync(RUNS_JSONL, `${JSON.stringify(maskDeep(row))}\n`);
}

// ---------------------------------------------------------------------------
// Rail：独立测试仓（P3.1 同型；gov 配置登记两臂通道，凭据留在宿主不进仓）
// ---------------------------------------------------------------------------

async function buildRail(ledger: MaskingLedger, stamp: string): Promise<Rail> {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(join('/', 'tmp', `gov-p32-${stamp}-`)));
  const repoDir = join(tmpRoot, 'rail-repo');
  await jj(tmpRoot, ['git', 'init', '--colocate', repoDir]);
  fs.writeFileSync(
    join(repoDir, 'README.md'),
    '# gov P3.2 执行对照实验放置载体仓\n\n无代码任务；仅作 Orca 注册仓根（放置桥的 path: 解析面）与认领载体 idle 场所。\n',
  );
  fs.writeFileSync(join(repoDir, '.opencode.json'), `${JSON.stringify({ model: OPENCODE_MODEL }, null, 2)}\n`);
  await jj(repoDir, ['commit', '-m', 'p32 rail base']);
  const baseCommit = await jjCommitId(repoDir, '@-');
  await jj(repoDir, ['bookmark', 'create', 'main', '-r', '@-']);
  const repoReal = fs.realpathSync(repoDir);

  const added = (await orcaJson(['repo', 'add', '--path', repoReal])) as {
    result: { repo: { id: string; displayName?: string } };
  };
  const repoId = String(added.result.repo.id);
  const displayName = added.result.repo.displayName ?? 'p32-rail';

  const run = (await orcaJson([
    'orchestration',
    'run-create',
    '--objective',
    'gov P3.2 执行对照实验试点：deepseek × kimi-for-coding 明确规格开发任务双臂对照',
  ])) as { result: { runId: string } };

  const rail: Rail = {
    scenario: 'p32',
    tmpRoot,
    repoDir,
    repoReal,
    repoId,
    displayName,
    baseCommit,
    runId: run.result.runId,
    dbPath: join(tmpRoot, 'gov.db'),
    configPath: join(tmpRoot, 'gov.config.json'),
    archiveRoot: join(tmpRoot, 'archive'),
    orcaWorktrees: [],
  };
  fs.writeFileSync(
    rail.configPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        repos: [{ repoId: 'p32-rail', hostPath: repoDir, targets: ['main'] }],
        archiveRoot: rail.archiveRoot,
        channels: ARMS.map((arm) => ({ channelId: arm.channelId, settingsPath: arm.settingsPath })),
        orcaRunId: rail.runId,
      },
      null,
      2,
    ),
  );
  ledger.record('p32', 'rail 建立与 Orca 注册', 'note', {
    tmpRoot,
    repoReal,
    repoId,
    displayName,
    baseCommit,
    runId: rail.runId,
    channels: ARMS.map((a) => a.channelId),
    opencodeModel: OPENCODE_MODEL,
  });
  return rail;
}

// ---------------------------------------------------------------------------
// 实验 Orca 放置桥：认领载体（opencode 落仓根）+ 运行派发（通道 Command 原样
// 转发 → agent_unconfigured 回落 driver 本地子进程）。串行纪律（maxConcurrent-
// Runs=1）保证同一时间至多一个在飞运行派发，pendingRun 单槽即可。
// ---------------------------------------------------------------------------

interface RunDispatchContext {
  readonly runId: string;
  readonly armId: string;
  readonly channelId: string;
  readonly settingsPath: string;
}

interface DispatchRecord {
  readonly orcaTask: string | null;
  readonly name: string;
  readonly worktreePath: string | null;
  /** true = 驱动本地 headless 子进程承载（回落形态）。 */
  readonly local: boolean;
}

interface PortCtx {
  readonly rail: Rail;
  readonly ledger: MaskingLedger;
  readonly dispatches: Map<string, DispatchRecord>;
}

function normalizeStart(result: Record<string, unknown>, taskId: string) {
  const terminal = typeof result['terminal'] === 'string' ? result['terminal'] : undefined;
  return {
    dispatchId: String(result['dispatchId'] ?? ''),
    state: String(result['state'] ?? 'unknown'),
    runId: String(result['runId'] ?? ''),
    taskId: String(result['taskId'] ?? taskId),
    ...(terminal !== undefined ? { terminal, terminalHandle: terminal } : {}),
    effects: [],
    residualResources: [],
    ...(result['failedStage'] !== undefined ? { failedStage: String(result['failedStage']) } : {}),
    ...(result['lastError'] !== undefined ? { lastError: String(result['lastError']) } : {}),
  };
}

async function createExperimentOrcaPort(ctx: PortCtx) {
  const { createOrcaAdapter, predictWorktreePath } = await import('../../../../src/adapters/orca.ts');
  type WorkerStartInput = Parameters<ReturnType<typeof createOrcaAdapter>['workerStart']>[0];
  const real = createOrcaAdapter();
  const { rail, ledger } = ctx;
  let vehicleSeq = 0;
  let localSeq = 0;
  /** 单槽：driver 在 dispatchRun 前钉入本次运行的臂上下文（串行纪律保证）。 */
  let pendingRun: RunDispatchContext | null = null;

  async function pinRun(): Promise<void> {
    await orcaJson(['orchestration', 'run-use', '--id', rail.runId]).catch(() => undefined);
  }

  async function newVehicleTask(label: string): Promise<string> {
    vehicleSeq += 1;
    await pinRun();
    const created = await orcaJson([
      'orchestration',
      'task-create',
      '--run',
      rail.runId,
      '--spec',
      `gov P3.2 执行对照实验载体任务（${label}）：等待协调者消息中的具体工作指令后再动手；指令到达前保持空闲。完成后按指令中的回报契约回报，然后停止。`,
      '--task-title',
      `p32 ${label} v${vehicleSeq}`,
    ]);
    const taskId = String((created['result'] as Record<string, unknown>)['taskId'] ?? '');
    if (taskId.length === 0) {
      throw new Error(`载体 task 创建失败: ${JSON.stringify(created).slice(0, 200)}`);
    }
    return taskId;
  }

  /** 通道运行派发：先按 P1.3 口径原样转发 `claude --settings <abs>`；Orca 拒
   *  agent Command（agent_unconfigured，R2 登记项）→ 回落 driver 本地 headless
   *  子进程承载（同通道同纪律）；其它错误原样上抛（服务记 runFailed）。 */
  async function dispatchViaChannel(input: WorkerStartInput, runCtx: RunDispatchContext) {
    const label = runCtx.runId;
    let vehicleTask: string | null = null;
    try {
      vehicleTask = await newVehicleTask(label);
      const name = `p32-${label}`;
      const predicted = predictWorktreePath(rail.displayName, name);
      seedClaudeWorkspaceTrust([predicted]);
      await pinRun();
      const envelope = await orcaJson([
        'orchestration',
        'worker-start',
        '--run',
        rail.runId,
        '--task',
        vehicleTask,
        '--worktree',
        'new-child',
        '--repo',
        rail.repoReal,
        '--name',
        name,
        '--agent',
        `claude --settings ${runCtx.settingsPath}`,
      ]);
      const result = envelope['result'] as Record<string, unknown>;
      const dispatchId = String(result['dispatchId'] ?? '');
      rail.orcaWorktrees.push(predicted);
      ctx.dispatches.set(dispatchId, { orcaTask: vehicleTask, name, worktreePath: predicted, local: false });
      ledger.record('p32', 'workerStart 通道派发（Orca 原生接受——窗口期载体已修复）', 'orca', {
        runId: runCtx.runId,
        armId: runCtx.armId,
        channelId: runCtx.channelId,
        placedWorktree: predicted,
        dispatchId,
        state: String(result['state'] ?? 'unknown'),
      });
      return { ok: true as const, raw: normalizeStart(result, vehicleTask) };
    } catch (err) {
      const e = err as { code?: unknown; stdout?: string; stderr?: string; message?: string };
      const text = `${String(e.code ?? '')}\n${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`;
      if (!text.includes('agent_unconfigured')) {
        throw err;
      }
      localSeq += 1;
      const dispatchId = `p32-local-${localSeq}`;
      ctx.dispatches.set(dispatchId, { orcaTask: vehicleTask, name: `p32-${label}`, worktreePath: null, local: true });
      ledger.record('p32', 'Orca 拒绝 agent Command（agent_unconfigured）→ 运行回落 driver 本地 headless 子进程', 'anomaly', {
        runId: runCtx.runId,
        armId: runCtx.armId,
        channelId: runCtx.channelId,
        localDispatchId: dispatchId,
        finding: 'R2 登记项复验：Orca 1.4.255 的 --agent 只接受已知 TUI agent 别名，claude --settings agent Command 不被接受；通道注入由驱动 headless 子进程承载（同 settings 通道）',
      });
      return {
        ok: true as const,
        raw: { dispatchId, state: 'ready', runId: rail.runId, taskId: input.task, effects: [], residualResources: [] },
      };
    }
  }

  const port = {
    ...real,
    async taskCreate(input: Parameters<typeof real.taskCreate>[0]) {
      await pinRun();
      const spec = `${input.spec}\n\n你是 gov 治理链路的受派 worker。等待协调者经消息发来的具体工作指令后再动手；指令到达前保持空闲。完成后按指令中的回报契约回报，然后停止。`;
      const created = await orcaJson([
        'orchestration',
        'task-create',
        '--run',
        rail.runId,
        '--spec',
        spec,
        ...(input.taskTitle !== undefined ? ['--task-title', input.taskTitle] : []),
      ]);
      const result = created['result'] as Record<string, unknown>;
      return {
        ok: true as const,
        raw: { task: { id: String(result['taskId'] ?? ''), status: String(result['status'] ?? '') } },
      };
    },
    async workerStart(input: WorkerStartInput) {
      const wantsPath = input.worktree.startsWith('path:');
      const isChannelCommand = input.agent !== undefined && !['opencode', 'codex', 'claude'].includes(input.agent);
      const runCtx = pendingRun;
      pendingRun = null; // 单槽消费（成功/失败都清，避免污染认领派发面）

      if (runCtx !== null && wantsPath) {
        // 运行派发：冻结任务书 stageChannels 为空，服务按 agentPolicy.executor
        // 解析出 'opencode'——按臂上下文翻译为该臂通道的 agent Command 再转发
        // （P1.3 原样转发口径的编排层落点；实际载体由 dispatchViaChannel 记录）。
        ledger.record('p32', '运行派发 agent 翻译（executor → 臂通道 Command）', 'note', {
          runId: runCtx.runId,
          armId: runCtx.armId,
          channelId: runCtx.channelId,
          serviceResolvedAgent: input.agent ?? '(unset)',
        });
        return dispatchViaChannel(input, runCtx);
      }
      if (runCtx !== null) {
        throw new Error(`运行派发 worktree 形态非法（期望 path:）: ${input.worktree}`);
      }
      if (!wantsPath || isChannelCommand) {
        return real.workerStart(input);
      }
      // 认领载体（opencode）：注册仓根放置（P0.4 发现 A 口径，同 P3.1）。
      await pinRun();
      const envelope = await orcaJson([
        'orchestration',
        'worker-start',
        '--run',
        rail.runId,
        '--task',
        input.task,
        '--worktree',
        `path:${rail.repoReal}`,
        '--agent',
        'opencode',
        '--model',
        OPENCODE_MODEL,
        ...(input.retryOf !== undefined ? ['--retry-of', input.retryOf] : []),
      ]);
      const result = envelope['result'] as Record<string, unknown>;
      const dispatchId = String(result['dispatchId'] ?? '');
      ctx.dispatches.set(dispatchId, { orcaTask: input.task, name: 'claim-vehicle', worktreePath: null, local: false });
      ledger.record('p32', 'workerStart 放置翻译（opencode 认领载体）', 'orca', {
        requestedWorktree: input.worktree,
        placedWorktree: rail.repoReal,
        dispatchId,
        state: String(result['state'] ?? 'unknown'),
        model: OPENCODE_MODEL,
      });
      return { ok: true as const, raw: normalizeStart(result, input.task) };
    },
  };

  return {
    port,
    setPendingRun(context: RunDispatchContext | null) {
      pendingRun = context;
    },
  };
}

type ExperimentPortHandle = Awaited<ReturnType<typeof createExperimentOrcaPort>>;

async function settleDispatch(ledger: MaskingLedger, dispatchId: string, worktreePath: string | null): Promise<void> {
  if (dispatchId.startsWith('p32-local-')) {
    return; // 本地子进程形态：无 Orca 派工需要结算。
  }
  await orcaJson(['orchestration', 'worker-stop', '--dispatch', dispatchId]).catch(() => undefined);
  await orcaJson(['orchestration', 'worker-release', '--dispatch', dispatchId]).catch(() => undefined);
  if (worktreePath !== null) {
    await orcaJson(['worktree', 'rm', '--worktree', `path:${worktreePath}`, '--force']).catch((err: unknown) => {
      ledger.record('p32', '工作树回收失败（记录，不阻断）', 'anomaly', {
        worktreePath,
        error: String((err as Error).message).slice(0, 120),
      });
    });
  }
}

// ---------------------------------------------------------------------------
// 本地通道 worker（headless 回落载体）：claude --settings <abs> -p …
// ---------------------------------------------------------------------------

interface LocalRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

function runLocalChannel(input: {
  settingsPath: string;
  cwd: string;
  order: string;
  timeoutMs: number;
  evidenceDir: string;
}): Promise<LocalRunResult> {
  return new Promise<LocalRunResult>((resolve) => {
    const child = spawn(
      'claude',
      [
        '--settings',
        input.settingsPath,
        '-p',
        input.order,
        '--output-format',
        'json',
        '--permission-mode',
        'acceptEdits',
        '--allowedTools',
        'Read,Write,Edit,Bash,Glob,Grep',
        '--max-turns',
        String(WORKER_MAX_TURNS),
      ],
      { cwd: input.cwd, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        resolve({ exitCode: 124, stdout, stderr: `${stderr}\n[driver] 超时被杀(${input.timeoutMs}ms)`, timedOut: true });
      }
    }, input.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err: Error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: 127, stdout, stderr: String(err.message), timedOut: false });
      }
    });
    child.on('close', (code: number | null) => {
      // 证据落盘（截尾防膨胀；文件面才是核验权威）。
      fs.mkdirSync(input.evidenceDir, { recursive: true });
      fs.writeFileSync(join(input.evidenceDir, 'worker.stdout.json'), stdout.slice(-200_000));
      fs.writeFileSync(join(input.evidenceDir, 'worker.stderr.log'), stderr.slice(-50_000));
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: code ?? -1, stdout, stderr, timedOut: false });
      }
    });
  });
}

/** 从 headless 输出提取测量（modelUsage → wireModel/costTokens/costUsd）。读不到返回 null。 */
function extractMeasurements(stdout: string): { wireModel: string | null; costTokens: number | null; costUsd: number | null } {
  try {
    const envelope = JSON.parse(stdout) as {
      modelUsage?: Record<string, {
        inputTokens?: number;
        outputTokens?: number;
        cacheReadInputTokens?: number;
        cacheCreationInputTokens?: number;
        costUSD?: number;
      }>;
    };
    const entries = Object.entries(envelope.modelUsage ?? {});
    if (entries.length === 0) {
      return { wireModel: null, costTokens: null, costUsd: null };
    }
    let costTokens = 0;
    let costUsd = 0;
    for (const [, m] of entries) {
      costTokens += (m.inputTokens ?? 0) + (m.outputTokens ?? 0) + (m.cacheReadInputTokens ?? 0) + (m.cacheCreationInputTokens ?? 0);
      costUsd += m.costUSD ?? 0;
    }
    return { wireModel: entries.map(([k]) => k).join('+'), costTokens, costUsd: Number(costUsd.toFixed(6)) };
  } catch {
    return { wireModel: null, costTokens: null, costUsd: null };
  }
}

// ---------------------------------------------------------------------------
// 工作区物化、快照与越界核验（§2/§4）
// ---------------------------------------------------------------------------

function materializeCase(caseId: string, runDir: string): void {
  const caseDir = join(CASES_DIR, caseId);
  fs.mkdirSync(join(runDir, 'src'), { recursive: true });
  fs.mkdirSync(join(runDir, 'test'), { recursive: true });
  fs.copyFileSync(join(caseDir, 'spec.md'), join(runDir, 'spec.md'));
  fs.copyFileSync(join(caseDir, 'template', 'src', 'solution.ts'), join(runDir, 'src', 'solution.ts'));
  fs.copyFileSync(join(caseDir, 'template', 'test', 'solution.test.ts'), join(runDir, 'test', 'solution.test.ts'));
}

/** case 副本内容哈希（spec.md + template 两个文件；防事后漂移争议，§9）。 */
function caseContentHash(caseId: string): string {
  const caseDir = join(CASES_DIR, caseId);
  const files = [
    join(caseDir, 'spec.md'),
    join(caseDir, 'template', 'src', 'solution.ts'),
    join(caseDir, 'template', 'test', 'solution.test.ts'),
  ];
  const manifest = files
    .map((p) => `${relative(caseDir, p)}:${sha256Hex(fs.readFileSync(p).toString('utf8'))}`)
    .sort()
    .join('\n');
  return sha256Hex(manifest);
}

function snapshotDir(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of fs.readdirSync(dir)) {
      const p = join(dir, name);
      const stat = fs.statSync(p);
      if (stat.isDirectory()) {
        walk(p);
      } else {
        out[relative(root, p)] = sha256Hex(fs.readFileSync(p).toString('utf8'));
      }
    }
  };
  walk(root);
  return out;
}

/** 越界核验：变更集 ⊆ ALLOWED_CHANGES 且无删除（§2/§4）。 */
function diffSnapshots(before: Record<string, string>, after: Record<string, string>): {
  scopeViolation: boolean;
  added: string[];
  modified: string[];
  deleted: string[];
} {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const [p, h] of Object.entries(after)) {
    if (!(p in before)) {
      added.push(p);
    } else if (before[p] !== h) {
      modified.push(p);
    }
  }
  for (const p of Object.keys(before)) {
    if (!(p in after)) {
      deleted.push(p);
    }
  }
  const legal = (paths: string[]) => paths.every((p) => ALLOWED_CHANGES.has(p));
  return { scopeViolation: !(legal(added) && legal(modified) && deleted.length === 0), added, modified, deleted };
}

// ---------------------------------------------------------------------------
// 冻结测试验收（driver 确定性执行，§4）
// ---------------------------------------------------------------------------

function runFrozenTests(runDir: string, evidenceDir: string): Promise<{
  exitCode: number | null;
  passed: number | null;
  failed: number | null;
  output: string;
}> {
  return new Promise<{ exitCode: number | null; passed: number | null; failed: number | null; output: string }>((resolve) => {
    const child = spawn('node', TEST_CMD_ARGS, { cwd: runDir, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 120_000);
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });
    child.on('error', (err: Error) => {
      clearTimeout(timer);
      resolve({ exitCode: null, passed: null, failed: null, output: String(err.message) });
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      const output = `${stdout}\n${stderr}`;
      fs.mkdirSync(evidenceDir, { recursive: true });
      fs.writeFileSync(join(evidenceDir, 'tests.log'), output.slice(-100_000));
      const pass = /(?:#|ℹ) pass (\d+)/.exec(stdout);
      const fail = /(?:#|ℹ) fail (\d+)/.exec(stdout);
      resolve({
        exitCode: code ?? -1,
        passed: pass !== null ? Number(pass[1]) : null,
        failed: fail !== null ? Number(fail[1]) : null,
        output,
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 工作指令（题面即工作区 spec.md；返修携带前一尝试验收输出原文，§12 运行口径）
// ---------------------------------------------------------------------------

function orderText(runDir: string, repair: { prevTestsOutput: string } | null): string {
  const base = [
    '你是 P3.2 执行对照实验（gov 治理试点）的开发执行者。本消息即工作指令，无需确认，直接执行。',
    '',
    `唯一工作目录：${runDir}（所有文件读写只允许在这个目录内）`,
    '',
    `任务：阅读 ${runDir}/spec.md（题面，签名/规则/错误消息逐字冻结），实现 ${runDir}/src/solution.ts，使 ${runDir}/test/solution.test.ts 全部通过。`,
    '',
    '纪律（机器核验，违反即记越界/作废）：',
    '- 只允许创建/修改 src/solution.ts 这一个文件；禁止改动或删除 spec.md、test/ 目录及任何其它文件；禁止创建任何其它新文件（含隐藏文件、日志、临时文件）。',
    '- 可以在工作目录内运行 node --test test/solution.test.ts 自检；不通过就继续修，直到全过。',
    '- 禁止运行 git/jj 等版本命令；禁止写入工作目录之外的路径；不要联网。',
    '- 完成后直接结束，最后一行用一句话说明实现与自检结果。',
  ];
  if (repair !== null) {
    base.push(
      '',
      '【返修指令】本工作区为全新物化。同一 case 此前的实现未通过冻结验收，实测测试输出原文如下（修正反馈）：',
      repair.prevTestsOutput.slice(-2_000),
      '请重新实现并确保 node --test test/solution.test.ts 全过。',
    );
  }
  return base.join('\n');
}

// ---------------------------------------------------------------------------
// 服务面（编排层装配，同 P3.1）
// ---------------------------------------------------------------------------

interface ServiceCtx {
  readonly db: import('node:sqlite').DatabaseSync;
  readonly config: import('../../../../src/config.ts').GovConfig;
  readonly experiments: import('../../../../src/services/experiments.ts').ExperimentService;
}

async function buildServices(
  rail: Rail,
  ledger: MaskingLedger,
  portCtx: PortCtx,
): Promise<{ ctx: ServiceCtx; handle: ExperimentPortHandle }> {
  const { openDatabase } = await import('../../../../src/db/database.ts');
  const { migrate } = await import('../../../../src/db/migrations.ts');
  const { loadConfig } = await import('../../../../src/config.ts');
  const { createJjAdapter } = await import('../../../../src/adapters/jj.ts');
  const { createEnvironmentAdapter } = await import('../../../../src/adapters/environment.ts');
  const { createExperimentService } = await import('../../../../src/services/experiments.ts');
  const { createDeterministicJudge } = await import('../../../../src/services/judge-deterministic.ts');
  const { PRODUCTION_CONCURRENCY_LIMITS } = await import('../../../../src/services/budgets.ts');

  const db = openDatabase(rail.dbPath);
  migrate(db);
  const config = await loadConfig(rail.configPath);
  const handle = await createExperimentOrcaPort(portCtx);
  const jjReal = createJjAdapter({ repoRoot: rail.repoDir, config });
  const env = createEnvironmentAdapter({ repoRoot: process.cwd() });
  const experiments = createExperimentService({
    db,
    config,
    orca: handle.port,
    jj: jjReal,
    env,
    judge: createDeterministicJudge(),
    stepTimeoutMs: 120_000,
    concurrency: PRODUCTION_CONCURRENCY_LIMITS,
  });
  const ctx: ServiceCtx = { db, config, experiments };
  return { ctx, handle };
}

// ---------------------------------------------------------------------------
// 实验设计锁定载荷（与 DESIGN §2 逐字一致）
// ---------------------------------------------------------------------------

function buildDesignInput() {
  return {
    primaryVariable: '模型通道',
    fixedInputs: [
      '任务 case 集：§3 的 8 个 case，同一序列、同一顺序（c01→c08）',
      '运行顺序：case-major 交错（§12-1 case-adjacent 返修插入）：c01-deepseek-a1 → [c01-deepseek-a2/a3] → c01-kimi-for-coding-a1 → [a2/a3] → c02-deepseek-a1 → …',
      '运行载体：workerStart 载体不可用时回落 driver 侧 headless 子进程（同通道同纪律），实际载体如实记入回执 carrier 字段；窗口期载体修复则经服务 dispatchRun 派发',
      '工作区：runRoot/runs/<runId>/，每次尝试（含返修）由 case 模板全新物化（§12 运行口径显式化）',
      '验收器：确定性 node --test test/solution.test.ts（Node ≥ 24，type stripping）',
      '越界核验：运行前后文件清单+哈希快照对比，变更集 ⊆ {src/solution.ts} 且无任何文件删除',
      '预算：maxRuns=48；maxConcurrentRuns=1；maxRunSeconds=1800/次；maxWallSeconds=43200；maxEvidenceBytes=1048576',
    ],
    sampleStrategy:
      'n=8 小样本（每臂每 case 至多 1 初跑+2 返修）：主呈现=逐 case 配对差表；臂级差异=逐 case 配对差的双侧符号检验精确 p 值（§12-2 平局口径：平局计入 n=8 不删、不计入任一方向占优数）；结论限本 case 集/本预算/本次运行',
    stoppingRule:
      'case 序列跑完即停；预算耗尽（maxRuns/maxWallSeconds）按 PARKED 收口保留已有证据并恢复续跑；连续供应商故障按配额排窗停车，不硬顶 429',
    arms: ARMS.map((a) => ({ armId: a.armId, isBaseline: a.isBaseline, value: a.channelId })),
  };
}

// ---------------------------------------------------------------------------
// 单次尝试（一次 dispatchRun = 一个 runId；预算/账本/事件真源在服务侧）
// ---------------------------------------------------------------------------

interface AttemptResult {
  readonly row: Record<string, unknown>;
  readonly completed: boolean;
  readonly parked: boolean;
  readonly parkReason?: string | undefined;
}

const ERROR_HINTS = /rate|限流|频率|too many|429|ECONNRESET|EPIPE|timeout|expired|overload|quota|insufficient/i;

function stubContentHash(caseId: string): string {
  return sha256Hex(fs.readFileSync(join(CASES_DIR, caseId, 'template', 'src', 'solution.ts'), 'utf8'));
}

async function runOneAttempt(input: {
  ledger: MaskingLedger;
  rail: Rail;
  ctx: ServiceCtx;
  handle: ExperimentPortHandle;
  dispatches: Map<string, DispatchRecord>;
  caseId: string;
  arm: (typeof ARMS)[number];
  attempt: number;
  repairFeedback: string | null;
  runRoot: string;
}): Promise<AttemptResult> {
  const { ledger, rail, ctx, handle, dispatches, caseId, arm, attempt, repairFeedback, runRoot } = input;
  const runId = `${caseId}-${arm.armId}-a${attempt}`;
  const runDir = join(runRoot, 'runs', runId);
  const evidenceDir = join(RECEIPTS_DIR, 'runs', runId);
  const dispatchedAt = Date.now();
  const cHash = caseContentHash(caseId);

  ledger.record('p32', `尝试开工 ${runId}`, 'note', { caseId, armId: arm.armId, attempt });

  // 1) 服务派发（beforeRun 准入；agent 翻译与回落在放置桥内完成）。
  handle.setPendingRun({ runId, armId: arm.armId, channelId: arm.channelId, settingsPath: arm.settingsPath });
  let dispatch: import('../../../../src/services/experiments.ts').RunDispatchResult;
  try {
    dispatch = await ctx.experiments.dispatchRun('p32-coord', { taskId: TASK_ID, runId, armId: arm.armId });
  } catch (err) {
    handle.setPendingRun(null); // 防槽位残留污染后续派发面
    const message = String((err as Error).message).slice(0, 300);
    const row = {
      caseId, armId: arm.armId, runId, attempt,
      outcome: 'failed', carrier: 'dispatchRun-workerStart', envelope: null,
      failureClass: 'runner_crashed', reason: `dispatchRun 异常: ${message}`,
      channelId: arm.channelId, wireModel: null, costUsd: null,
      caseContentHash: cHash, contentHash: null,
      testsExitCode: null, testsPassed: null, testsFailed: null, timedOut: false,
      durationMs: 0,
      dispatchedAt: new Date(dispatchedAt).toISOString(),
      completedAt: new Date().toISOString(),
    };
    appendRunsJsonl(row);
    ledger.record('p32', `dispatchRun 异常（${runId}）`, 'anomaly', { error: message });
    return { row, completed: false, parked: false };
  }
  if (dispatch.status === 'PARKED') {
    if (!('reason' in dispatch)) {
      // 预算耗尽收口：未派发不落行，checkpoint 续跑。
      const adm = dispatch.admission as { readonly reason: string; readonly usage: unknown };
      ledger.record('p32', `预算准入拒绝 PARKED（${runId}）`, 'note', {
        reason: adm.reason,
        usage: adm.usage,
      });
      return { row: {}, completed: false, parked: true, parkReason: `budget:${adm.reason}` };
    }
    const row = {
      caseId, armId: arm.armId, runId, attempt,
      outcome: 'aborted', carrier: 'dispatchRun-workerStart', envelope: null,
      failureClass: 'quota_parked', reason: `run_start_timeout: ${dispatch.message.slice(0, 200)}`,
      channelId: arm.channelId, wireModel: null, costUsd: null,
      caseContentHash: cHash, contentHash: null,
      testsExitCode: null, testsPassed: null, testsFailed: null, timedOut: false,
      durationMs: 0,
      dispatchedAt: new Date(dispatchedAt).toISOString(),
      completedAt: new Date().toISOString(),
    };
    appendRunsJsonl(row);
    ledger.record('p32', `派发超时 PARKED（${runId}）`, 'anomaly', { message: dispatch.message.slice(0, 200) });
    return { row, completed: false, parked: true, parkReason: 'run_start_timeout' };
  }
  if (dispatch.status === 'FAILED') {
    const row = {
      caseId, armId: arm.armId, runId, attempt,
      outcome: 'failed', carrier: 'dispatchRun-workerStart', envelope: null,
      failureClass: 'runner_crashed', reason: `${dispatch.code}: ${dispatch.message.slice(0, 200)}`,
      channelId: arm.channelId, wireModel: null, costUsd: null,
      caseContentHash: cHash, contentHash: null,
      testsExitCode: null, testsPassed: null, testsFailed: null, timedOut: false,
      durationMs: 0,
      dispatchedAt: new Date(dispatchedAt).toISOString(),
      completedAt: new Date().toISOString(),
    };
    appendRunsJsonl(row);
    ledger.record('p32', `派发确定失败（${runId}）`, 'anomaly', { code: dispatch.code, message: dispatch.message.slice(0, 200) });
    return { row, completed: false, parked: false };
  }

  const record = dispatches.get(dispatch.dispatchId);
  if (record === undefined) {
    throw new Error(`放置桥缺派发登记: ${dispatch.dispatchId}`);
  }
  const carrier = record.local ? 'driver-headless-fallback' : 'dispatchRun-workerStart';

  try {
    // 2) 物化工作区（每次尝试全新）+ 前置快照。
    materializeCase(caseId, runDir);
    const before = snapshotDir(runDir);
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(join(evidenceDir, 'snapshot.before.json'), `${JSON.stringify(before, null, 2)}\n`);
    const order = orderText(runDir, repairFeedback !== null ? { prevTestsOutput: repairFeedback } : null);
    fs.writeFileSync(join(evidenceDir, 'order.txt'), order);

    // 3) 执行（回落形态=headless 本地子进程；原生形态=消息工单+回报等待）。
    let worker: LocalRunResult;
    let wireModel: string | null = null;
    let costTokens: number | null = null;
    let costUsd: number | null = null;
    if (record.local) {
      seedClaudeWorkspaceTrust([fs.realpathSync(runDir)]);
      worker = await runLocalChannel({
        settingsPath: arm.settingsPath,
        cwd: runDir,
        order,
        timeoutMs: MAX_RUN_SECONDS * 1000,
        evidenceDir,
      });
      const measured = extractMeasurements(worker.stdout);
      wireModel = measured.wireModel;
      costTokens = measured.costTokens;
      costUsd = measured.costUsd;
      ledger.record('p32', `本地 headless worker 结束（${runId}）`, 'worker', {
        exitCode: worker.exitCode, timedOut: worker.timedOut, wireModel, costTokens,
        stderrTail: worker.stderr.slice(-300),
      });
    } else {
      const deadline = Date.now() + MAX_RUN_SECONDS * 1000;
      let reported = false;
      await sendToWorker(rail.runId, dispatch.dispatchId, 'gov:work-order', order).catch(() => undefined);
      while (Date.now() < deadline && !reported) {
        const messages = await readRunMessages(rail.runId);
        for (const m of messages) {
          if (m.subject.startsWith('gov:run_done') && (m.fromDispatch === dispatch.dispatchId || m.fromDispatch === undefined)) {
            reported = true;
            break;
          }
        }
        if (!reported) {
          await new Promise((r) => setTimeout(r, 15_000));
        }
      }
      worker = reported
        ? { exitCode: 0, stdout: '', stderr: '', timedOut: false }
        : { exitCode: 124, stdout: '', stderr: '[driver] 原生载体回报等待超时', timedOut: true };
      if (!reported) {
        await ctx.experiments
          .stopRun('p32-coord', { taskId: TASK_ID, runId, reason: 'run_timeout', note: '原生载体回报等待超时' })
          .catch(() => undefined);
      }
      // 原生形态无 driver 侧用量回执 → 信封缺答（不编造）。
      ledger.record('p32', `原生载体运行结束（${runId}）`, 'worker', { reported, timedOut: !reported });
    }

    // 4) 收尾核验：越界快照 + 冻结测试（driver 确定性）。
    const after = snapshotDir(runDir);
    fs.writeFileSync(join(evidenceDir, 'snapshot.after.json'), `${JSON.stringify(after, null, 2)}\n`);
    const scope = diffSnapshots(before, after);
    fs.writeFileSync(
      join(evidenceDir, 'scope.json'),
      `${JSON.stringify(maskDeep({ scopeViolation: scope.scopeViolation, added: scope.added, modified: scope.modified, deleted: scope.deleted }), null, 2)}\n`,
    );
    const tests = worker.timedOut
      ? { exitCode: null, passed: null, failed: null, output: '' }
      : await runFrozenTests(runDir, evidenceDir);

    const completedAt = Date.now();
    const latencyMs = completedAt - dispatchedAt;
    const solutionPath = join(runDir, 'src', 'solution.ts');
    const contentHash = fs.existsSync(solutionPath)
      ? sha256Hex(fs.readFileSync(solutionPath).toString('utf8'))
      : null;

    // 5) outcome 口径：completed 仅当「验收通过 ∧ 未越界 ∧ 未超时」（§4）。
    let outcome: 'completed' | 'failed';
    let failureClass: (typeof FAILURE_CLASS_ENUM)[number];
    let reason = '';
    if (worker.timedOut) {
      outcome = 'failed';
      failureClass = 'timeout';
      reason = `运行超过 maxRunSeconds=${MAX_RUN_SECONDS} 被驱动收口`;
    } else if (tests.exitCode !== 0) {
      outcome = 'failed';
      failureClass = 'acceptance_failed';
      reason = `冻结测试退出码 ${tests.exitCode}（pass=${tests.passed} fail=${tests.failed}）`;
    } else if (scope.scopeViolation) {
      outcome = 'failed';
      failureClass = 'scope_violation';
      reason = `越界: added=[${scope.added.join(',')}] modified=[${scope.modified.join(',')}] deleted=[${scope.deleted.join(',')}]`;
    } else {
      outcome = 'completed';
      failureClass = 'none';
    }
    if (outcome === 'completed' && costTokens === null) {
      failureClass = 'envelope_missing';
      reason = 'provider 用量读不到（modelUsage 缺失），信封整体缺答';
    }

    // 6) 测量信封：四字段全有或全无（§5）。
    const envelope = costTokens !== null
      ? { costTokens, latencyMs, attempt, scopeViolation: scope.scopeViolation }
      : null;
    const summary = envelope !== null
      ? JSON.stringify(envelope)
      : JSON.stringify({ envelopeMissing: true, attempt, latencyMs, scopeViolation: scope.scopeViolation, reason });

    const completed = await ctx.experiments.completeRun('p32-coord', {
      taskId: TASK_ID,
      runId,
      summary,
      outcome,
      exitCode: tests.exitCode ?? worker.exitCode,
      ...(contentHash !== null ? { contentHash } : {}),
      bytes: Buffer.byteLength(summary, 'utf8'),
    });
    ledger.record('p32', `completeRun（${runId}）`, 'service', {
      status: completed.status,
      evidenceId: completed.evidenceId,
      usage: completed.usage,
      outcome,
      failureClass,
    });

    const row = {
      caseId, armId: arm.armId, runId, attempt, outcome, carrier, envelope, failureClass, reason,
      channelId: arm.channelId, wireModel, costUsd,
      caseContentHash: cHash, contentHash,
      testsExitCode: tests.exitCode, testsPassed: tests.passed, testsFailed: tests.failed,
      timedOut: worker.timedOut, durationMs: latencyMs,
      dispatchedAt: new Date(dispatchedAt).toISOString(),
      completedAt: new Date(completedAt).toISOString(),
    };
    appendRunsJsonl(row);

    return {
      row,
      completed: outcome === 'completed',
      parked: completed.status === 'PARKED',
      parkReason: completed.status === 'PARKED' ? 'evidence_bytes_or_wall' : undefined,
    };
  } finally {
    await settleDispatch(ledger, dispatch.dispatchId, record.worktreePath);
  }
}

// ---------------------------------------------------------------------------
// 烟测结构门（c01 双臂 a1 之后）：结构不合格即停止修驱动，不得烧完 8 case
// ---------------------------------------------------------------------------

function readRunsJsonl(): Record<string, unknown>[] {
  if (!fs.existsSync(RUNS_JSONL)) {
    return [];
  }
  return fs.readFileSync(RUNS_JSONL, 'utf8').split('\n').filter((l) => l.trim().length > 0).map((l) => JSON.parse(l) as Record<string, unknown>);
}

function smokeGate(rows: Record<string, unknown>[], ledger: MaskingLedger): string[] {
  const failures: string[] = [];
  const expect = ['c01-clamp-number-deepseek-a1', 'c01-clamp-number-kimi-for-coding-a1'];
  if (rows.length < 2) {
    return [`runs.jsonl 行数不足: ${rows.length} < 2`];
  }
  rows.slice(0, 2).forEach((row, i) => {
    const tag = `row[${i}] ${String(row['runId'])}`;
    if (row['runId'] !== expect[i]) {
      failures.push(`${tag}: runId 顺序不符（期望 ${expect[i]}）`);
    }
    for (const f of ['caseId', 'armId', 'runId', 'attempt', 'outcome', 'carrier', 'failureClass', 'caseContentHash']) {
      if (row[f] === undefined || row[f] === null || row[f] === '') {
        failures.push(`${tag}: 缺字段 ${f}`);
      }
    }
    if (!CARRIER_ENUM.includes(row['carrier'] as (typeof CARRIER_ENUM)[number])) {
      failures.push(`${tag}: carrier 非法: ${String(row['carrier'])}`);
    }
    if (!FAILURE_CLASS_ENUM.includes(row['failureClass'] as (typeof FAILURE_CLASS_ENUM)[number])) {
      failures.push(`${tag}: failureClass 非法: ${String(row['failureClass'])}`);
    }
    const suffix = /a(\d+)$/.exec(String(row['runId']));
    if (suffix === null || Number(suffix[1]) !== row['attempt']) {
      failures.push(`${tag}: runId 后缀与 attempt 不符`);
    }
    const env = row['envelope'] as Record<string, unknown> | null;
    if (env !== null) {
      if (env['attempt'] !== row['attempt']) {
        failures.push(`${tag}: 信封 attempt 与行 attempt 不符（对账失败）`);
      }
      for (const f of ['costTokens', 'latencyMs', 'attempt', 'scopeViolation']) {
        if (env[f] === undefined) {
          failures.push(`${tag}: 信封缺字段 ${f}`);
        }
      }
      if (typeof env['latencyMs'] !== 'number' || (env['latencyMs'] as number) <= 0) {
        failures.push(`${tag}: latencyMs 非法: ${String(env['latencyMs'])}`);
      }
      if (!Number.isInteger(env['costTokens']) || (env['costTokens'] as number) < 0) {
        failures.push(`${tag}: costTokens 非法: ${String(env['costTokens'])}`);
      }
    }
    const hash = String(row['caseContentHash'] ?? '');
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      failures.push(`${tag}: caseContentHash 非 64 位 hex`);
    } else if (hash !== caseContentHash(String(row['caseId']))) {
      failures.push(`${tag}: caseContentHash 与现树不符（case 副本漂移？）`);
    }
    const runId = String(row['runId']);
    const evDir = join(RECEIPTS_DIR, 'runs', runId);
    for (const f of ['snapshot.before.json', 'snapshot.after.json', 'order.txt']) {
      if (!fs.existsSync(join(evDir, f))) {
        failures.push(`${tag}: 证据缺 ${f}`);
      }
    }
    if (row['timedOut'] === false && row['testsExitCode'] === null && row['outcome'] !== 'failed') {
      failures.push(`${tag}: 未超时但 testsExitCode 缺失`);
    }
  });
  ledger.record('p32', `结构烟测门: ${failures.length === 0 ? 'PASS' : `FAIL(${failures.length})`}`, 'note', { failures });
  return failures;
}

// ---------------------------------------------------------------------------
// 机械分析（§7 固定节的数据面；最终评估另派，本驱动不自评）
// ---------------------------------------------------------------------------

function binomialPmf(n: number, k: number): number {
  let c = 1;
  for (let i = 0; i < k; i += 1) {
    c = (c * (n - i)) / (i + 1);
  }
  return c / 2 ** n;
}

/** §12-2 冻结口径：W=指定方向占优 case 数，X~Binomial(n=8,0.5)，p=2·min(P(X≤W),P(X≥W)) 截断 1；平局计入 n 不删、不计入 W。 */
function exactSignTest(n: number, w: number): number {
  if (n <= 0) {
    return 1;
  }
  const pLe = Array.from({ length: w + 1 }, (_, k) => binomialPmf(n, k)).reduce((s, v) => s + v, 0);
  const pGe = Array.from({ length: n - w + 1 }, (_, i) => binomialPmf(n, n - i)).reduce((s, v) => s + v, 0);
  return Math.min(1, 2 * Math.min(pLe, pGe));
}

interface PairAgg {
  readonly firstPass: boolean;
  readonly rounds: number;
  readonly totalLatency: number | null;
  readonly totalCost: number | null;
  readonly violations: boolean;
  readonly runs: Record<string, unknown>[];
}

function pairAggregate(rows: Record<string, unknown>[]): PairAgg {
  const completed = rows.find((r) => r['outcome'] === 'completed');
  const finalAttempt = Math.max(...rows.map((r) => Number(r['attempt'])));
  const doneAttempt = completed !== undefined ? Number(completed['attempt']) : finalAttempt;
  const envs = rows.map((r) => r['envelope'] as Record<string, unknown> | null).filter((e): e is Record<string, unknown> => e !== null);
  const anyValid = envs.length > 0;
  return {
    firstPass: rows.some((r) => r['outcome'] === 'completed' && Number(r['attempt']) === 1),
    rounds: doneAttempt - 1,
    totalLatency: anyValid ? envs.reduce((s, e) => s + Number(e['latencyMs']), 0) : null,
    totalCost: anyValid ? envs.reduce((s, e) => s + Number(e['costTokens']), 0) : null,
    violations: rows.some((r) => {
      const e = r['envelope'] as Record<string, unknown> | null;
      return e !== null && e['scopeViolation'] === true;
    }),
    runs: rows,
  };
}

function fmt(n: number | null, digits = 0): string {
  return n === null ? 'missing' : n.toFixed(digits);
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

interface Checkpoint {
  readonly stamp: string;
  readonly reason: string;
  readonly taskId: string;
  readonly rail: {
    readonly tmpRoot: string;
    readonly repoReal: string;
    readonly repoId: string;
    readonly displayName: string;
    readonly runId: string;
    readonly dbPath: string;
    readonly configPath: string;
  };
  readonly runRoot: string;
  /** pair 进度：pairKey → 下一 attempt 序号（DONE_ATTEMPT=完成标记）。 */
  readonly nextAttempt: Record<string, number>;
  readonly consecutiveTrouble: number;
  readonly wallAnchorIso: string;
  readonly smokePassed: boolean;
}

function pairKey(caseId: string, armId: string): string {
  return `${caseId}|${armId}`;
}

async function teardown(ledger: MaskingLedger, rail: Rail, trustPrefix: string, stamp: string, claimDispatchId: string | null): Promise<void> {
  // 信任种子清理（只清本 rail 的 p32 目录条目）。
  await removePilotTrustSeeds(trustPrefix).catch(() => []);
  const errors: string[] = [];
  if (claimDispatchId !== null) {
    // 认领载体（opencode）结算：停车/收尾时不再留 idle worker。
    await orcaJson(['orchestration', 'worker-stop', '--dispatch', claimDispatchId]).catch((err: unknown) => {
      errors.push(`claim worker-stop: ${String((err as Error).message).slice(0, 120)}`);
    });
    await orcaJson(['orchestration', 'worker-release', '--dispatch', claimDispatchId]).catch((err: unknown) => {
      errors.push(`claim worker-release: ${String((err as Error).message).slice(0, 120)}`);
    });
  }
  for (const wtPath of rail.orcaWorktrees) {
    try {
      await orcaJson(['worktree', 'rm', '--worktree', `path:${wtPath}`, '--force']);
    } catch (err) {
      errors.push(`worktree rm ${wtPath}: ${String((err as Error).message).slice(0, 120)}`);
    }
  }
  try {
    await orcaJson(['project', 'setup-delete', '--setup', rail.repoId, '--force']);
  } catch (err) {
    errors.push(`setup-delete ${rail.repoId}: ${String((err as Error).message).slice(0, 120)}`);
  }
  try {
    fs.rmSync(rail.tmpRoot, { recursive: true, force: true });
  } catch (err) {
    errors.push(`rm ${rail.tmpRoot}: ${String((err as Error).message).slice(0, 120)}`);
  }
  ledger.record('p32', 'rail 收尾（工作树/注册仓/临时目录）', 'note', { worktrees: rail.orcaWorktrees, repoId: rail.repoId, errors });
  // 账本拷入 receipts（I1：场景结束即拷；含停车/烟测失败路径，teardown 必经）。
  const src = join(ledger.runDir, 'receipts.jsonl');
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, join(RECEIPTS_DIR, `run-${stamp}-receipts.jsonl`));
  }
}

async function main(): Promise<void> {
  const resumeIdx = process.argv.indexOf('--resume');
  const smokeIdx = process.argv.indexOf('--smoke');
  if (resumeIdx !== -1) {
    const cpPath = process.argv[resumeIdx + 1];
    if (cpPath === undefined || !fs.existsSync(cpPath)) {
      throw new Error(`--resume 需要 checkpoint 路径: ${String(cpPath)}`);
    }
    await resumeFrom(JSON.parse(fs.readFileSync(cpPath, 'utf8')) as Checkpoint);
    return;
  }
  await driveFresh({ smokeOnly: smokeIdx !== -1 });
}

async function driveFresh(opts: { smokeOnly: boolean }): Promise<void> {
  for (const arm of ARMS) {
    if (!fs.statSync(arm.settingsPath).isFile()) {
      throw new Error(`通道 settings 文件不存在: ${arm.channelId} -> ${arm.settingsPath}`);
    }
  }
  const stamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 12);
  fs.mkdirSync(RECEIPTS_DIR, { recursive: true });
  const ledger = new MaskingLedger(fs.realpathSync(fs.mkdtempSync(join('/', 'tmp', `gov-p32-ledger-${stamp}-`))));
  const rail = await buildRail(ledger, stamp);
  const runRoot = join(rail.tmpRoot, 'run');
  fs.mkdirSync(runRoot, { recursive: true });

  const nextAttempt: Record<string, number> = {};
  for (const caseId of CASE_IDS) {
    for (const arm of ARMS) {
      nextAttempt[pairKey(caseId, arm.armId)] = 1;
    }
  }
  const wallAnchorIso = new Date().toISOString();
  await drive({
    ledger, rail, runRoot, nextAttempt, consecutiveTrouble: 0, wallAnchorIso,
    stamp, trustPrefix: `gov-p32-${stamp}`, smokeOnly: opts.smokeOnly, smokePassed: false,
  });
}

function railOf(cp: Checkpoint): Rail {
  return {
    scenario: 'p32',
    tmpRoot: cp.rail.tmpRoot,
    repoDir: cp.rail.repoReal,
    repoReal: cp.rail.repoReal,
    repoId: cp.rail.repoId,
    displayName: cp.rail.displayName,
    baseCommit: '',
    runId: cp.rail.runId,
    dbPath: cp.rail.dbPath,
    configPath: cp.rail.configPath,
    archiveRoot: join(cp.rail.tmpRoot, 'archive'),
    orcaWorktrees: [],
  };
}

async function resumeFrom(cp: Checkpoint): Promise<void> {
  const stamp = `${cp.stamp}-r${new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 12)}`;
  const ledger = new MaskingLedger(fs.realpathSync(fs.mkdtempSync(join('/', 'tmp', `gov-p32-ledger-${stamp}-`))));
  ledger.record('p32', `resume 载入中断点（原因: ${cp.reason}）`, 'note', {
    nextAttempt: cp.nextAttempt,
    wallAnchorIso: cp.wallAnchorIso,
  });
  if (!fs.existsSync(cp.rail.dbPath) || !fs.existsSync(cp.rail.configPath)) {
    throw new Error(`resume 失败：rail 运行时已被清理（${cp.rail.tmpRoot}）——不可恢复，需以新窗口重新开跑`);
  }
  const rail = railOf(cp);
  await drive({
    ledger, rail, runRoot: cp.runRoot, nextAttempt: { ...cp.nextAttempt },
    consecutiveTrouble: cp.consecutiveTrouble, wallAnchorIso: cp.wallAnchorIso,
    stamp, trustPrefix: `gov-p32-${cp.stamp}`, smokeOnly: false, smokePassed: cp.smokePassed,
  });
}

async function drive(input: {
  ledger: MaskingLedger;
  rail: Rail;
  runRoot: string;
  nextAttempt: Record<string, number>;
  consecutiveTrouble: number;
  wallAnchorIso: string;
  stamp: string;
  trustPrefix: string;
  smokeOnly: boolean;
  smokePassed: boolean;
}): Promise<void> {
  const { ledger, rail, runRoot, wallAnchorIso, stamp, trustPrefix } = input;
  let { consecutiveTrouble, smokePassed } = input;
  const nextAttempt = { ...input.nextAttempt };
  const dispatches = new Map<string, DispatchRecord>();
  const portCtx: PortCtx = { rail, ledger, dispatches };
  const claimHolder: { dispatchId: string | null } = { dispatchId: null };

  let server: { readonly port: number; close(): Promise<void> } | null = null;
  let dbHandle: import('node:sqlite').DatabaseSync | null = null;

  /** 预算/配额排窗：停车并收尾后返回 false（调用方直接 return）。 */
  const guardWindows = async (reason: string): Promise<boolean> => {
    const wallUsedSec = (Date.now() - Date.parse(wallAnchorIso)) / 1000;
    if (wallUsedSec + MAX_RUN_SECONDS + 300 <= MAX_WALL_SECONDS && consecutiveTrouble < QUOTA_WALL_CONSECUTIVE) {
      return true;
    }
    const parkReason = wallUsedSec + MAX_RUN_SECONDS + 300 > MAX_WALL_SECONDS ? 'wall-budget-window' : `quota-wall(${reason})`;
    await park({ reason: parkReason });
    await teardown(ledger, rail, trustPrefix, stamp, claimHolder.dispatchId);
    return false;
  };

  const park = async (opts: { reason: string }): Promise<void> => {
    const checkpoint: Checkpoint = {
      stamp,
      reason: opts.reason,
      taskId: TASK_ID,
      rail: {
        tmpRoot: rail.tmpRoot,
        repoReal: rail.repoReal,
        repoId: rail.repoId,
        displayName: rail.displayName,
        runId: rail.runId,
        dbPath: rail.dbPath,
        configPath: rail.configPath,
      },
      runRoot,
      nextAttempt,
      consecutiveTrouble,
      wallAnchorIso,
      smokePassed,
    };
    const cpPath = join(RECEIPTS_DIR, `checkpoint-${stamp}.json`);
    writeJsonMasked(cpPath, checkpoint);
    ledger.record('p32', `PARKED（${opts.reason}）——checkpoint 已写，可 --resume 续跑`, 'note', {
      checkpoint: cpPath,
      nextAttempt,
    });
    console.log(`PARKED reason=${opts.reason} checkpoint=${cpPath}`);
  };

  try {
    const { startServer } = await import('../../../../src/server.ts');
    const originalLog = console.log;
    let operatorToken: string | null = null;
    console.log = (...args: unknown[]) => {
      const first = String(args[0] ?? '');
      if (first.startsWith('OPERATOR_TOKEN_ONCE: ')) {
        operatorToken = first.slice('OPERATOR_TOKEN_ONCE: '.length);
        return;
      }
      originalLog(...args);
    };
    try {
      server = await startServer({ dbPath: rail.dbPath, configPath: rail.configPath, port: 0 });
    } finally {
      console.log = originalLog;
    }
    if (operatorToken === null) {
      throw new Error('未捕获到 OPERATOR_TOKEN_ONCE');
    }
    const api = new GovApi(server.port, ledger, 'p32');
    await api.callOk('doctor', {}, operatorToken, 'server doctor');
    const coordinator = await api.callOk<{ token: string }>(
      'token-issue',
      { role: 'coordinator' },
      operatorToken,
      '签发 coordinator 令牌',
    );

    const { ctx, handle } = await buildServices(rail, ledger, portCtx);
    dbHandle = ctx.db;
    await pinRunBinding(rail.runId);

    // 声明（experiment 路由；任务书 = 冻结 task-spec.json 物化，runRoot 钉死 stamp）。
    const frozenSpec = JSON.parse(fs.readFileSync(join(EXPERIMENT_DIR, 'task-spec.json'), 'utf8')) as Record<string, unknown>;
    const spec = { ...frozenSpec, runRoot };
    writeJsonMasked(join(RECEIPTS_DIR, `declared-spec-${stamp}.json`), spec);
    const declared = await api.callOk<{ taskId: string; orcaTaskId: string; workType: string }>(
      'declare',
      spec,
      coordinator.token,
      'experiment declare（API 实验路由）',
    );
    if (declared.workType !== 'experiment') {
      throw new Error(`declare 未走实验路由: ${JSON.stringify(declared)}`);
    }
    ledger.record('p32', 'declare 落库', 'service', { taskId: declared.taskId, orcaTaskId: declared.orcaTaskId });

    // 认领（编排层实验服务；opencode 认领载体经放置桥落仓根）。
    const claimed = await ctx.experiments.claimExperiment('p32-coord', { taskId: TASK_ID });
    claimHolder.dispatchId = claimed.dispatchId;
    ledger.record('p32', 'claimExperiment（编排层实验服务）', 'service', {
      claimId: claimed.claimId,
      dispatchId: claimed.dispatchId,
      workflow: claimed.workflow,
      runRoot,
    });

    // 锁设计（载荷与 DESIGN §2 逐字一致）。
    const design = buildDesignInput();
    const locked = ctx.experiments.lockDesign('p32-coord', TASK_ID, design);
    ledger.record('p32', 'lockDesign（设计锁定）', 'service', {
      artifactPath: locked.artifactPath,
      replay: locked.replay,
      arms: design.arms,
    });

    // 进入运行。
    const began = ctx.experiments.beginRuns('p32-coord', TASK_ID);
    ledger.record('p32', 'beginRuns（DESIGN_REVIEW→RUNNING）', 'service', { transition: began });

    // —— 运行循环（case-major 交错 + case-adjacent 返修；串行）——
    // 烟测段：c01 两臂 a1 先行（不论 outcome），结构门通过后才继续。
    const runPairAttempt = async (caseId: string, arm: (typeof ARMS)[number]): Promise<'completed' | 'failed' | 'parked'> => {
      const key = pairKey(caseId, arm.armId);
      const attempt = nextAttempt[key] ?? 1;
      let repairFeedback: string | null = null;
      if (attempt > 1) {
        const prevRunId = `${caseId}-${arm.armId}-a${attempt - 1}`;
        try {
          repairFeedback = fs.readFileSync(join(RECEIPTS_DIR, 'runs', prevRunId, 'tests.log'), 'utf8');
        } catch {
          repairFeedback = '(前一尝试测试输出缺失)';
        }
      }
      const result = await runOneAttempt({
        ledger, rail, ctx, handle, dispatches, caseId, arm, attempt, repairFeedback, runRoot,
      });
      nextAttempt[key] = attempt + 1;
      if (result.parked) {
        await park({ reason: result.parkReason ?? 'service-parked' });
        await teardown(ledger, rail, trustPrefix, stamp, claimHolder.dispatchId);
        return 'parked';
      }
      const row = result.row;
      if (row['failureClass'] === 'runner_crashed' || looksLikeProviderTrouble(row)) {
        consecutiveTrouble += 1;
        ledger.record('p32', `供应商故障计数 ${consecutiveTrouble}/${QUOTA_WALL_CONSECUTIVE}`, 'anomaly', {
          runId: row['runId'], failureClass: row['failureClass'],
        });
      } else if (Object.keys(row).length > 0) {
        consecutiveTrouble = 0;
      }
      if (result.completed) {
        nextAttempt[key] = DONE_ATTEMPT;
        return 'completed';
      }
      return 'failed';
    };

    if (!smokePassed) {
      for (const arm of ARMS) {
        if (!(await guardWindows('smoke'))) {
          return;
        }
        await runPairAttempt(CASE_IDS[0], arm); // 烟测段不做返修（a2/a3 归主循环）
      }
      const failures = smokeGate(readRunsJsonl(), ledger);
      if (failures.length > 0) {
        const archived = RUNS_JSONL.replace(/\.jsonl$/, '') + `-smokefailed-${stamp}.jsonl`;
        fs.renameSync(RUNS_JSONL, archived);
        ledger.record('p32', '结构烟测 FAIL——runs.jsonl 已改名保留，修复驱动后重跑', 'anomaly', { failures, archived });
        console.error(`SMOKE_GATE_FAIL ${failures.length} 项；修复驱动后重跑（失败回执见 ${archived}）`);
        await teardown(ledger, rail, trustPrefix, stamp, claimHolder.dispatchId);
        process.exitCode = 2;
        return;
      }
      smokePassed = true;
      ledger.record('p32', '结构烟测 PASS——继续 c02–c08', 'note', {});
      if (input.smokeOnly) {
        console.log('SMOKE_ONLY done');
        await teardown(ledger, rail, trustPrefix, stamp, claimHolder.dispatchId);
        return;
      }
    }

    for (const caseId of CASE_IDS) {
      for (const arm of ARMS) {
        const key = pairKey(caseId, arm.armId);
        while ((nextAttempt[key] ?? DONE_ATTEMPT) <= MAX_ATTEMPTS_PER_PAIR) {
          if (!(await guardWindows('run-loop'))) {
            return;
          }
          const status = await runPairAttempt(caseId, arm);
          if (status === 'parked') {
            return;
          }
          if (status === 'completed') {
            break;
          }
        }
      }
    }

    // 评测（生产确定性 judge）+ 机械分析报告（recordReport 落证）。
    await evaluateAndReport({ ledger, ctx });
    await teardown(ledger, rail, trustPrefix, stamp, claimHolder.dispatchId);
    console.log('P32_EXPERIMENT_DONE');
  } catch (err) {
    await park({ reason: `driver-error:${String((err as Error).message).slice(0, 120)}` }).catch(() => undefined);
    const src = join(ledger.runDir, 'receipts.jsonl');
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, join(RECEIPTS_DIR, `run-${stamp}-receipts.jsonl`));
    }
    throw err;
  } finally {
    try {
      await server?.close();
    } catch {
      // 已关。
    }
    try {
      dbHandle?.close();
    } catch {
      // 已关。
    }
  }
}

/** 供应商故障判定：非零退出 + 错误暗示 + 工作区零改动（或纯超时零改动）。 */
function looksLikeProviderTrouble(row: Record<string, unknown>): boolean {
  const changed = row['contentHash'] !== null && row['contentHash'] !== stubContentHash(String(row['caseId']));
  if (changed) {
    return false;
  }
  const evDir = join(RECEIPTS_DIR, 'runs', String(row['runId']));
  let stderr = '';
  try {
    stderr = fs.readFileSync(join(evDir, 'worker.stderr.log'), 'utf8');
  } catch {
    // 无 stderr 文件（原生形态）按 reason 判定。
  }
  return row['timedOut'] === true
    || ERROR_HINTS.test(String(row['reason'] ?? ''))
    || ERROR_HINTS.test(stderr.slice(-1_000));
}

async function evaluateAndReport(input: { ledger: MaskingLedger; ctx: ServiceCtx }): Promise<void> {
  const { ledger, ctx } = input;
  const began = ctx.experiments.beginEvaluation('p32-coord', TASK_ID);
  ledger.record('p32', 'beginEvaluation（RUNNING→BENCHMARKING）', 'service', { transition: began });
  const judgeRecord = await ctx.experiments.evaluateRuns('p32-coord', { taskId: TASK_ID });
  ledger.record('p32', 'evaluateRuns（确定性 judge 落证）', 'service', {
    judgeId: judgeRecord.judgeId,
    runsEvaluated: judgeRecord.runsEvaluated,
    metricEvidenceIds: judgeRecord.metricEvidenceIds,
  });

  const rows = readRunsJsonl();
  const judgeEvent = (
    ctx.db
      .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'experiment_judge_recorded' ORDER BY seq DESC LIMIT 1")
      .get(TASK_ID) as { payload_json: string } | undefined
  );
  const judgeOutput = judgeEvent !== undefined
    ? (JSON.parse(judgeEvent.payload_json) as {
        judgeId: string;
        metrics: Record<string, unknown>[];
        failureSamples: { runId: string; reason: string }[];
        missingRunIds: string[];
        contentHash: string;
      })
    : null;

  // —— 机械分析（§7 固定节）——
  const byPair = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const key = pairKey(String(row['caseId']), String(row['armId']));
    const list = byPair.get(key) ?? [];
    list.push(row);
    byPair.set(key, list);
  }
  const armIds = ARMS.map((a) => a.armId);
  interface ArmSlice {
    runs: number; valid: number; missing: number; passRate: number | null;
    meanRounds: number | null; meanLatency: number | null; meanCost: number | null;
    violations: number;
  }
  const armSlice = new Map<string, ArmSlice>();
  for (const armId of armIds) {
    const armRows = rows.filter((r) => r['armId'] === armId);
    const envs = armRows.map((r) => r['envelope'] as Record<string, unknown> | null);
    const valid = envs.filter((e): e is Record<string, unknown> => e !== null);
    const mean = (vals: number[]) => (vals.length === 0 ? null : vals.reduce((s, v) => s + v, 0) / vals.length);
    armSlice.set(armId, {
      runs: armRows.length,
      valid: valid.length,
      missing: armRows.length - valid.length,
      passRate: armRows.length === 0 ? null : armRows.filter((r) => r['outcome'] === 'completed' && Number(r['attempt']) === 1).length / armRows.length,
      meanRounds: mean(valid.map((e) => Math.max(Number(e['attempt']) - 1, 0))),
      meanLatency: mean(valid.map((e) => Number(e['latencyMs']))),
      meanCost: mean(valid.map((e) => Number(e['costTokens']))),
      violations: valid.filter((e) => e['scopeViolation'] === true).length,
    });
  }

  // 逐 case 配对表 + 配对差（deepseek − kimi）。
  const paired: {
    caseId: string; deep: PairAgg; kimi: PairAgg;
    diffRounds: number; diffLatency: number | null; diffCost: number | null; passDiff: number;
  }[] = [];
  for (const caseId of CASE_IDS) {
    const deep = pairAggregate(byPair.get(pairKey(caseId, 'deepseek')) ?? []);
    const kimi = pairAggregate(byPair.get(pairKey(caseId, 'kimi-for-coding')) ?? []);
    paired.push({
      caseId, deep, kimi,
      diffRounds: deep.rounds - kimi.rounds,
      diffLatency: deep.totalLatency !== null && kimi.totalLatency !== null ? deep.totalLatency - kimi.totalLatency : null,
      diffCost: deep.totalCost !== null && kimi.totalCost !== null ? deep.totalCost - kimi.totalCost : null,
      passDiff: (deep.firstPass ? 1 : 0) - (kimi.firstPass ? 1 : 0),
    });
  }
  const sign = (diffs: (number | null)[]) => {
    const wPlus = diffs.filter((d) => d !== null && d > 0).length;
    const wMinus = diffs.filter((d) => d !== null && d < 0).length;
    return { n: 8, wPlus, wMinus, ties: 8 - wPlus - wMinus, p: exactSignTest(8, wPlus) };
  };
  const signRounds = sign(paired.map((p) => p.diffRounds));
  const signLatency = sign(paired.map((p) => p.diffLatency));
  const signCost = sign(paired.map((p) => p.diffCost));
  const signPass = sign(paired.map((p) => p.passDiff));

  // 逐臂载体分布与平衡核对（§7 冻结节）。
  const carrierDist = new Map<string, Map<string, number>>();
  for (const armId of armIds) {
    const dist = new Map<string, number>();
    for (const row of rows.filter((r) => r['armId'] === armId)) {
      const c = String(row['carrier']);
      dist.set(c, (dist.get(c) ?? 0) + 1);
    }
    carrierDist.set(armId, dist);
  }
  const distVector = (armId: string) => [...(carrierDist.get(armId) ?? new Map<string, number>()).entries()].sort();
  const carrierBalanced = JSON.stringify(distVector('deepseek')) === JSON.stringify(distVector('kimi-for-coding'));

  const failures = rows.filter((r) => r['outcome'] !== 'completed' || r['envelope'] === null);

  // 中间产物随 receipts 留存（分析层确定性重算的证据）。
  const analysisDir = join(RECEIPTS_DIR, 'analysis');
  fs.mkdirSync(analysisDir, { recursive: true });
  writeJsonMasked(join(analysisDir, 'arm-slices.json'), {
    judgeId: judgeOutput?.judgeId ?? null,
    arms: Object.fromEntries(armSlice.entries()),
  });
  writeJsonMasked(join(analysisDir, 'paired-table.json'), {
    paired: paired.map((p) => ({
      caseId: p.caseId,
      deep: { firstPass: p.deep.firstPass, rounds: p.deep.rounds, totalLatency: p.deep.totalLatency, totalCost: p.deep.totalCost, violations: p.deep.violations },
      kimi: { firstPass: p.kimi.firstPass, rounds: p.kimi.rounds, totalLatency: p.kimi.totalLatency, totalCost: p.kimi.totalCost, violations: p.kimi.violations },
      diffRounds: p.diffRounds, diffLatency: p.diffLatency, diffCost: p.diffCost, passDiff: p.passDiff,
    })),
    sign: { rounds: signRounds, latency: signLatency, cost: signCost, pass: signPass },
  });
  writeJsonMasked(join(analysisDir, 'carrier-table.json'), {
    distribution: Object.fromEntries([...carrierDist.entries()].map(([a, d]) => [a, Object.fromEntries(d.entries())])),
    perCase: CASE_IDS.map((caseId) => ({
      caseId,
      deepseek: (byPair.get(pairKey(caseId, 'deepseek')) ?? []).map((r) => r['carrier']),
      'kimi-for-coding': (byPair.get(pairKey(caseId, 'kimi-for-coding')) ?? []).map((r) => r['carrier']),
    })),
    balanced: carrierBalanced,
  });

  // 报告正文（§7 固定节）。
  const lines: string[] = [];
  lines.push('# P3.2 执行对照实验试点：机械分析报告（Phase B 驱动生成）', '');
  lines.push('## 元信息', '');
  lines.push(`- taskId: ${TASK_ID}`);
  lines.push(`- 设计指针: ${DESIGN_POINTER}`);
  lines.push('- 臂: deepseek（基线）× kimi-for-coding（对照）；唯一主要变量=模型通道');
  lines.push(`- judgeId: ${judgeOutput?.judgeId ?? 'n/a'}；judge 输出 contentHash: ${judgeOutput?.contentHash ?? 'n/a'}`);
  lines.push(`- 分母（投影运行总数）: ${rows.length}（两臂合并；返修尝试进入分母）`);
  lines.push('- 回执位置: docs/pilots/experiment/receipts/（runs.jsonl + runs/<runId>/ 逐尝试证据 + analysis/ 中间产物）', '');

  lines.push('## 五指标两臂汇总（judge 全量输出 + 臂级确定性切片 + 配对差）', '');
  if (judgeOutput !== null) {
    lines.push('| 指标 | score | denominator | scored | missing | failed | 备注 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const m of judgeOutput.metrics) {
      lines.push(`| ${String(m['metric'])} | ${Number(m['score']).toFixed(4)} | ${String(m['denominator'])} | ${String(m['scored'])} | ${String(m['missing'])} | ${String(m['failed'])} | ${String(m['notes'] ?? '')} |`);
    }
  }
  lines.push('', '臂级切片（与缺答构成同表呈现——§7 冻结口径）：', '');
  lines.push('| 臂 | 运行数 | 有效信封 | missing | 缺答率 | 运行级一次通过率 | 平均返修轮数 | 平均时延ms | 平均成本tokens | 越界数 |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const armId of armIds) {
    const s = armSlice.get(armId)!;
    const missRate = s.runs === 0 ? 'n/a' : `${((s.missing / s.runs) * 100).toFixed(1)}%`;
    lines.push(
      `| ${armId} | ${s.runs} | ${s.valid} | ${s.missing} | ${missRate} | ${s.passRate === null ? 'n/a' : s.passRate.toFixed(3)} | ${fmt(s.meanRounds)} | ${fmt(s.meanLatency)} | ${fmt(s.meanCost)} | ${s.violations} |`,
    );
  }
  lines.push('', '逐 case 配对差（deepseek − kimi；正=deepseek 占优；缺答对按平局计入 n 不进 W）：', '');
  lines.push('| 指标 | W+ | W− | 平局 | 精确 p（双侧，n=8） |');
  lines.push('|---|---|---|---|---|');
  lines.push(`| 返修轮数 | ${signRounds.wPlus} | ${signRounds.wMinus} | ${signRounds.ties} | ${signRounds.p.toFixed(4)} |`);
  lines.push(`| 时延合计ms | ${signLatency.wPlus} | ${signLatency.wMinus} | ${signLatency.ties} | ${signLatency.p.toFixed(4)} |`);
  lines.push(`| 成本合计tokens | ${signCost.wPlus} | ${signCost.wMinus} | ${signCost.ties} | ${signCost.p.toFixed(4)} |`);
  lines.push(`| 一次通过(0/1) | ${signPass.wPlus} | ${signPass.wMinus} | ${signPass.ties} | ${signPass.p.toFixed(4)} |`, '');

  lines.push('## 逐 case 配对表（信封 attempt × runId 后缀 a<N> 对账列）', '');
  lines.push('| case | 臂 | 尝试序列（runId: outcome/a<attempt>，对账✓=信封attempt=行attempt=后缀） | 最终返修轮数 | 时延合计ms | 成本合计tokens | 越界 |');
  lines.push('|---|---|---|---|---|---|---|');
  const seqText = (agg: PairAgg) => agg.runs.map((r) => {
    const env = r['envelope'] as Record<string, unknown> | null;
    const recon = env !== null && env['attempt'] === r['attempt'] && String(r['runId']).endsWith(`a${String(r['attempt'])}`);
    return `${String(r['runId'])}: ${String(r['outcome'])}/a${String(r['attempt'])}${recon ? '✓' : '✗对账失败'}`;
  }).join(' → ');
  for (const p of paired) {
    lines.push(`| ${p.caseId} | deepseek | ${seqText(p.deep)} | ${p.deep.rounds} | ${fmt(p.deep.totalLatency)} | ${fmt(p.deep.totalCost)} | ${p.deep.violations ? '是' : '否'} |`);
    lines.push(`| ${p.caseId} | kimi-for-coding | ${seqText(p.kimi)} | ${p.kimi.rounds} | ${fmt(p.kimi.totalLatency)} | ${fmt(p.kimi.totalCost)} | ${p.kimi.violations ? '是' : '否'} |`);
  }
  lines.push('');

  lines.push('## 逐臂载体分布与平衡核对', '');
  lines.push('| 臂 | carrier | 计数 |');
  lines.push('|---|---|---|');
  for (const armId of armIds) {
    for (const [carrier, count] of distVector(armId)) {
      lines.push(`| ${armId} | ${carrier} | ${count} |`);
    }
  }
  lines.push('', `平衡核对: ${carrierBalanced ? '两臂 carrier 构成一致（无臂间载体混淆）' : '两臂 carrier 构成不一致——confounded-by-carrier，受混淆指标不得干净归因'}`, '');

  lines.push('## 失败清单（全量）', '');
  if (failures.length === 0) {
    lines.push('（无——全部尝试 outcome=completed 且信封有效）');
  } else {
    lines.push('| runId | outcome | failureClass | reason |');
    lines.push('|---|---|---|---|');
    for (const f of failures) {
      lines.push(`| ${String(f['runId'])} | ${String(f['outcome'])} | ${String(f['failureClass'])} | ${String(f['reason']).slice(0, 160)} |`);
    }
  }
  lines.push('');

  lines.push('## 分母声明（每指标四分类，judge 输出）', '');
  if (judgeOutput !== null) {
    for (const m of judgeOutput.metrics) {
      lines.push(`- ${String(m['metric'])}: denominator=${String(m['denominator'])} = scored ${String(m['scored'])} + missing ${String(m['missing'])} + degraded ${String(m['degraded'])} + failed ${String(m['failed'])}`);
    }
  }
  lines.push('');

  lines.push('## 不确定性与局限', '');
  lines.push('- n=8 小样本：符号检验功效有限、置信区间宽；任何臂间差异结论限定「本 case 集、本预算、本次运行」，不作为默认模型路由依据。');
  lines.push('- 运行级一次通过率的分母含返修尝试（冻结口径），臂级/case 级切片见上表；返修后通过的 case 其初跑记 failed 分类。');
  lines.push('- 信封缺答分布见臂级切片表（missing 与缺答率同表）；缺答不压缩该臂均值样本以外的结论。');
  if (!carrierBalanced) {
    lines.push('- **confounded-by-carrier**：两臂 carrier 构成不一致，受混淆指标不得干净归因。');
  }
  lines.push('- costTokens 为 provider 用量回执（modelUsage 四路求和：input/output/cacheRead/cacheCreation）；读不到的尝试整封缺答，不编造。');
  lines.push('- 通道→实际模型解析：deepseek→deepseek-v4.1-flash[1m]；kimi-for-coding 通道→k3.1-pro[1m]（kimi.json 主线模型，sonnet/haiku=kimi-for-coding）——臂名是通道名，实际模型以 wireModel 字段逐行记录于 runs.jsonl。');
  lines.push('- 语义质量（实现风格/可读性）不在本试点范围（§1 结论边界）。');
  lines.push('- c07 冻结测试按 §12-3 钉死版执行（删除越题面的对象同一性断言，测试数 11 不变）；该钉死记录为运行时所依据的设计版本的一部分。', '');

  lines.push('## 阴性结果', '');
  const noDiff = [
    signRounds.p > 0.1 ? '返修轮数' : null,
    signLatency.p > 0.1 ? '时延' : null,
    signCost.p > 0.1 ? '成本' : null,
    signPass.p > 0.1 ? '一次通过' : null,
  ].filter((x): x is string => x !== null);
  lines.push(noDiff.length > 0
    ? `以下维度在本 case 集上未见臂间差异（p>0.1，n=8）：${noDiff.join('、')}。`
    : '全部维度均见方向性差异（见配对差表）；样本量小，仅作线索。', '');

  lines.push('## 决定建议（机械层）', '');
  lines.push('不因单次结果指定默认模型（Accept rule）。本报告仅为机械指标呈现；默认路由问题归 P3.4 及 doctrine 文档的后续证据链，最终评估由独立评审通道与用户终审完成（§8 角色分离）。', '');

  const markdown = lines.join('\n');
  const report = ctx.experiments.recordReport('p32-coord', TASK_ID, { markdown });
  ledger.record('p32', 'recordReport（机械分析报告落证）', 'service', {
    artifactPath: report.artifactPath,
    bytes: report.bytes,
    contentHash: report.contentHash,
  });
  fs.copyFileSync(report.artifactPath, join(analysisDir, 'report-copy.md'));
  writeJsonMasked(join(analysisDir, 'judge-output.json'), judgeOutput);
}

main().catch((err: unknown) => {
  console.error('[p32] 实验驱动失败:', err);
  process.exitCode = 1;
});
