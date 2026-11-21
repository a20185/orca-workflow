/**
 * P3.1 探索型研究试点驱动（docs/pilots/research/driver/）。
 *
 * 定位：试点编排层（协调者），沿用 P0.4 驱动的既有模式（lib.ts 基础面 +
 * 放置桥 + 回执账本），驱动 P2.1 研究流程的真实模型试点：
 * - gov server API（生产装配 startServer）：research declare 经 API 走研究路由
 *   （不误走工程路径的验收面）。claim 按既有口径经编排层服务直调（生产装配
 *   的裸 Orca 适配器会在放置步失败——P0.4 发现 A：plain 目录对 path: 选择器
 *   不可解析；编排层携带并发闸门，P0.3 裁定）。
 * - 采集：dispatchSource 逐源派发 GLM 通道 worker（claude --settings 注入），
 *   worker 抓取来源、落 raw.md/facts.md、按回报契约汇报；协调者独立复算
 *   哈希/字节后 completeSource 落证（采集只记来源事实）。
 * - 分析：KIMI 通道 worker 读 facts 产出 notes.json（逐主张引用 evidenceId、
 *   无源断言标 unknown）与报告草稿；协调者经 recordAnalysis/recordReport 落
 *   证（分析可回溯由服务层强制；服务层无分析派发面，分析载体由编排层直调
 *   放置桥派发——试点口径，见 phase-3.1 报告）。
 * - 决策：四值决定 + concludeDecisionReview 收口 DONE（研究终态不经合并）。
 *
 * 过程纪律（transfer-registry「P3.x 试点简报必含」）：
 * - 回执写入层掩码 govt_* 令牌（I2）；
 * - 场景结束（含中断）即拷回执入 docs/pilots/research/receipts/（I1）；
 * - 配额排窗：撞限额（连续供应商故障）或预算停车即写中断点 checkpoint，
 *   证据保留，控制器下轮 --resume 续跑（rev5 双 FAIL 教训）。
 *
 * 运行：node docs/pilots/research/driver/research-pilot.ts [--resume <checkpoint.json>]
 */
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';

import {
  GOV_ROOT,
  Ledger,
  GovApi,
  orcaJson,
  jj,
  jjCommitId,
  sendToWorker,
  readRunMessages,
  parseGovReport,
  sha256File,
  pinRunBinding,
  type Rail,
} from '../../../pilot/driver/lib.ts';
import { seedClaudeWorkspaceTrust, removePilotTrustSeeds } from '../../../pilot/driver/trust.ts';

// ---------------------------------------------------------------------------
// 常量：通道（绝对路径注入，绝不读取内容）、预算、时限
// ---------------------------------------------------------------------------

const GLM_SETTINGS = join(homedir(), '.cenv', 'glm.json');
const KIMI_SETTINGS = join(homedir(), '.cenv', 'kimi.json');
const OPENCODE_MODEL = process.env['P31_OPENCODE_MODEL'] ?? 'zhipuai-coding-plan/glm-5.3-flash';

const TASK_ID = 'gt-p31-research-pilot';
const MAX_SOURCES = 16;
const MAX_SOURCE_BYTES = 2_000_000;
const MAX_WALL_SECONDS = 14_400;
/** 采集阶段的驱动侧软截止（服务侧硬预算 4h 之前收口，保证分析可完成）。 */
const COLLECT_SOFT_MS = 3 * 60 * 60 * 1000;
/** 单来源一轮的回报等待上限。 */
const SOURCE_ROUND_TIMEOUT_MS = 12 * 60 * 1000;
/** 分析 worker 回报等待上限。 */
const ANALYSIS_TIMEOUT_MS = 25 * 60 * 1000;
/** 连续供应商故障来源数达到该值 → 视为撞配额窗，停车写中断点。 */
const QUOTA_WALL_CONSECUTIVE = 2;

const PILOT_DIR = join(GOV_ROOT, 'docs', 'pilots', 'research');
const RECEIPTS_DIR = join(PILOT_DIR, 'receipts');

interface SourceDef {
  readonly id: string;
  readonly title: string;
  readonly url: string;
}

function loadSources(): SourceDef[] {
  return (JSON.parse(fs.readFileSync(join(PILOT_DIR, 'sources.json'), 'utf8')) as { sources: SourceDef[] }).sources;
}

// ---------------------------------------------------------------------------
// 回执账本：写入层掩码 govt_* 令牌（I2）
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

function writeJson(path: string, value: unknown): void {
  fs.writeFileSync(path, `${JSON.stringify(maskDeep(value), null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// 任务书（v2 research）与 rail
// ---------------------------------------------------------------------------

function buildSpec(runRoot: string): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId: TASK_ID,
    problem:
      '调研可比 agent 编排/工作流系统的预算准入、停车与证据保留、结局分类与恢复入口设计，为 gov 研究流程（beforeSource 准入、PARKED 保留证据、UNCERTAIN 阻断、operation-resume）与 recovery.ts 必修批提供业界对照。',
    inScope: [
      '框架官方文档与设计文档（LangGraph/Temporal/CrewAI/AutoGen/Airflow/Prefect/Argo Workflows/Burr 等）',
      '多智能体系统失败分类学论文（arXiv）',
      '预算准入/停车保留/结局分类/恢复入口四轴的事实提取',
    ],
    outOfScope: ['营销材料与未发布传闻', '与编排中断恢复无关的框架功能面', '泛工作流引擎入门教程'],
    nonGoals: ['不做实现或代码变更', '不以对照实验为出口', '不覆盖无公开文档的闭源系统内部机制'],
    workType: 'research',
    complexity: 'medium',
    stageChannels: { collector: 'glm-p31', analyzer: 'kimi-p31' },
    sourceScope: ['官方文档', '设计文档/ADR', 'arXiv 论文', '工程博客'],
    runRoot,
    artifactRoot: PILOT_DIR,
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxSources: MAX_SOURCES, maxSourceBytes: MAX_SOURCE_BYTES, maxWallSeconds: MAX_WALL_SECONDS },
  };
}

async function buildResearchRail(ledger: MaskingLedger, stamp: string): Promise<Rail> {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(join('/', 'tmp', `gov-p31-${stamp}-`)));
  const repoDir = join(tmpRoot, 'rail-repo');
  await jj(tmpRoot, ['git', 'init', '--colocate', repoDir]);
  fs.writeFileSync(
    join(repoDir, 'README.md'),
    '# gov P3.1 研究试点放置载体仓\n\n无代码任务；仅作 Orca 注册仓根（放置桥的 path: 解析面）。\n',
  );
  fs.writeFileSync(join(repoDir, '.opencode.json'), `${JSON.stringify({ model: OPENCODE_MODEL }, null, 2)}\n`);
  await jj(repoDir, ['commit', '-m', 'p31 rail base']);
  const baseCommit = await jjCommitId(repoDir, '@-');
  await jj(repoDir, ['bookmark', 'create', 'main', '-r', '@-']);
  const repoReal = fs.realpathSync(repoDir);

  const added = (await orcaJson(['repo', 'add', '--path', repoReal])) as {
    result: { repo: { id: string; displayName?: string } };
  };
  const repoId = String(added.result.repo.id);
  const displayName = added.result.repo.displayName ?? 'p31-rail';

  const run = (await orcaJson([
    'orchestration',
    'run-create',
    '--objective',
    'gov P3.1 探索型研究试点：agent 编排预算/中断恢复实践调研（GLM 采集 + KIMI 分析）',
  ])) as { result: { runId: string } };

  const rail: Rail = {
    scenario: 'p31',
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
        repos: [{ repoId: 'p31-rail', hostPath: repoDir, targets: ['main'] }],
        archiveRoot: rail.archiveRoot,
        channels: [
          { channelId: 'glm-p31', settingsPath: GLM_SETTINGS },
          { channelId: 'kimi-p31', settingsPath: KIMI_SETTINGS },
        ],
        orcaRunId: rail.runId,
      },
      null,
      2,
    ),
  );
  ledger.record('p31', 'rail 建立与 Orca 注册', 'note', {
    tmpRoot,
    repoReal,
    repoId,
    displayName,
    baseCommit,
    runId: rail.runId,
    channels: ['glm-p31', 'kimi-p31'],
  });
  return rail;
}

// ---------------------------------------------------------------------------
// Orca 放置桥（研究变体）：真实适配器透传 + workerStart 放置翻译。
// - agent='opencode'（research 认领的执行者载体）：注册仓根 path: 放置 + 显式 --model。
// - agent='claude --settings …'（GLM 采集 / KIMI 分析通道）：每派发独立 Orca task
//   （发现 G：单任务单活派工）+ new-child 真实工作树 + 信任种子 + agent Command
//   原样转发（P1.3 挂账 4 的真实链路验证面）。工作对象以绝对路径经消息下达。
// ---------------------------------------------------------------------------

interface DispatchRecord {
  readonly orcaTask: string | null;
  readonly name: string;
  readonly worktreePath: string | null;
  /** true = 驱动本地子进程承载（Orca 拒绝 agent Command 后的回落形态）。 */
  readonly local: boolean;
}

interface PortCtx {
  readonly rail: Rail;
  readonly ledger: MaskingLedger;
  readonly dispatches: Map<string, DispatchRecord>;
}

type OrcaPort = Awaited<ReturnType<typeof createResearchOrcaPort>>;

async function createResearchOrcaPort(ctx: PortCtx) {
  const { createOrcaAdapter, predictWorktreePath } = await import('../../../../src/adapters/orca.ts');
  type WorkerStartInput = Parameters<ReturnType<typeof createOrcaAdapter>['workerStart']>[0];
  const real = createOrcaAdapter();
  const { rail, ledger } = ctx;
  let vehicleSeq = 0;
  let localSeq = 0;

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
      `gov P3.1 研究试点载体任务（${label}）：等待协调者消息中的具体工作指令后再动手；指令到达前保持空闲。完成后按指令中的回报契约回报，然后停止。`,
      '--task-title',
      `p31 ${label} v${vehicleSeq}`,
    ]);
    const taskId = String((created['result'] as Record<string, unknown>)['taskId'] ?? '');
    if (taskId.length === 0) {
      throw new Error(`载体 task 创建失败: ${JSON.stringify(created).slice(0, 200)}`);
    }
    return taskId;
  }

  const port = {
    ...real,
    async taskCreate(input: Parameters<typeof real.taskCreate>[0]) {
      // 发现 N 防线：task 变更类动词前把机器级 caller 绑定钉回本 run。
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
      if (!wantsPath || !isChannelCommand) {
        // 认领载体（opencode）：注册仓根放置（P0.4 发现 A 的既有桥形态）。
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
        ledger.record('p31', 'workerStart 放置翻译（opencode 认领载体）', 'orca', {
          requestedWorktree: input.worktree,
          placedWorktree: rail.repoReal,
          dispatchId,
          state: String(result['state'] ?? 'unknown'),
          model: OPENCODE_MODEL,
        });
        return { ok: true as const, raw: normalizeStart(result, input.task) };
      }
      // 通道 worker（GLM 采集 / KIMI 分析）：先按 P1.3 口径原样转发 agent Command；
      // Orca 1.4.255 实测拒绝（agent_unconfigured：--agent 只收已知 TUI agent 别名，
      // 不收多词 Command）——P1.3 挂账 4 的真实链路验证结论即「不支持」。回落：
      // 通道 worker 由驱动以 headless 子进程承载（claude --settings <abs> -p …），
      // 同一 settings 通道、同一工作目录与核验口径；gov 预算/证据纪律不变；回执
      // 如实记录回落与原因。
      const govWs = input.worktree.slice('path:'.length);
      const label = govWs.split('/').filter(Boolean).slice(-1)[0] ?? 'channel';
      vehicleSeq += 1;
      const name = `p31-${label}-${vehicleSeq}`;
      let envelope: Record<string, unknown>;
      try {
        const vehicleTask = await newVehicleTask(label);
        const predicted = predictWorktreePath(rail.displayName, name);
        seedClaudeWorkspaceTrust([predicted]);
        await pinRun();
        envelope = await orcaJson([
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
          input.agent!,
          ...(input.retryOf !== undefined ? ['--retry-of', input.retryOf] : []),
        ]);
        const result = envelope['result'] as Record<string, unknown>;
        const dispatchId = String(result['dispatchId'] ?? '');
        rail.orcaWorktrees.push(predicted);
        ctx.dispatches.set(dispatchId, { orcaTask: vehicleTask, name, worktreePath: predicted, local: false });
        ledger.record('p31', 'workerStart 放置翻译（通道 worker Orca 派发）', 'orca', {
          requestedWorktree: input.worktree,
          requestedAgent: input.agent,
          govWorkObject: govWs,
          placedWorktree: predicted,
          vehicleOrcaTask: vehicleTask,
          dispatchId,
          state: String(result['state'] ?? 'unknown'),
          note: 'agent Command 原样转发（P1.3 挂账 4 真实链路验证）；工作对象以绝对路径在派工后消息下达',
        });
        return { ok: true as const, raw: normalizeStart(result, vehicleTask) };
      } catch (err) {
        // execFile 对非零退出码抛 code=1 的通用错误，agent_unconfigured 的
        // 错误码在 stdout/stderr 文本里（OrcaCliError 形态则带字符串 code）——
        // 两种形态都按文本判定。
        const e = err as { code?: unknown; stdout?: string; stderr?: string; message?: string };
        const text = `${String(e.code ?? '')}\n${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`;
        if (!text.includes('agent_unconfigured')) {
          throw err;
        }
        localSeq += 1;
        const dispatchId = `p31-local-${localSeq}`;
        ctx.dispatches.set(dispatchId, { orcaTask: null, name, worktreePath: null, local: true });
        ledger.record('p31', 'Orca 拒绝 agent Command（agent_unconfigured）→ 通道 worker 转驱动本地子进程承载', 'anomaly', {
          requestedAgent: input.agent,
          govWorkObject: govWs,
          localDispatchId: dispatchId,
          finding: 'P1.3 挂账 4 验证结论：Orca 1.4.255 的 --agent 只接受已知 TUI agent 别名，agent Command（claude --settings <abs>）形态不被接受；通道注入需要别的载体',
        });
        return {
          ok: true as const,
          raw: { dispatchId, state: 'ready', runId: rail.runId, taskId: input.task, effects: [], residualResources: [] },
        };
      }
    },
  };
  return port;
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

async function settleDispatch(ledger: MaskingLedger, dispatchId: string, worktreePath: string | null): Promise<void> {
  if (dispatchId.startsWith('p31-local-')) {
    return; // 本地子进程形态：无 Orca 派工需要结算。
  }
  await orcaJson(['orchestration', 'worker-stop', '--dispatch', dispatchId]).catch(() => undefined);
  await orcaJson(['orchestration', 'worker-release', '--dispatch', dispatchId]).catch(() => undefined);
  if (worktreePath !== null) {
    await orcaJson(['worktree', 'rm', '--worktree', `path:${worktreePath}`, '--force']).catch((err: unknown) => {
      ledger.record('p31', '工作树回收失败（记录，不阻断）', 'anomaly', {
        worktreePath,
        error: String((err as Error).message).slice(0, 120),
      });
    });
  }
}

// ---------------------------------------------------------------------------
// 本地通道 worker（Orca 拒绝 agent Command 后的回落载体）：
// headless claude --settings <abs>，工作目录即派发对象目录，输出 JSON 报告。
// ---------------------------------------------------------------------------

interface LocalRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runLocalChannel(input: {
  settingsPath: string;
  cwd: string;
  order: string;
  timeoutMs: number;
}): Promise<LocalRunResult> {
  return new Promise((resolve) => {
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
        'WebFetch,WebSearch,Read,Write',
        '--max-turns',
        '40',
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
        resolve({ exitCode: 124, stdout, stderr: `${stderr}\n[driver] 超时被杀(${input.timeoutMs}ms)` });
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
        resolve({ exitCode: 127, stdout, stderr: String(err.message) });
      }
    });
    child.on('close', (code: number | null) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: code ?? -1, stdout, stderr });
      }
    });
  });
}

/** 从 headless 输出提取末条 JSON 报告（claude -p --output-format json 的 result 文本）。 */
function parseLocalReport(run: LocalRunResult): Record<string, unknown> | null {
  if (run.exitCode !== 0) {
    return null;
  }
  try {
    const envelope = JSON.parse(run.stdout) as { result?: unknown };
    const text = typeof envelope.result === 'string' ? envelope.result : run.stdout;
    const match = /\{[\s\S]*\}/.exec(text);
    if (match !== null) {
      const parsed = JSON.parse(match[0]) as Record<string, unknown>;
      return 'exitCode' in parsed ? parsed : null;
    }
  } catch {
    // 文件面才是核验权威；解析失败返回 null 由调用方按文件事实处理。
  }
  return null;
}

// ---------------------------------------------------------------------------
// 回报等待（研究试点变体：claude 通道 worker，重派用同载体 task + 通道 Command）
// ---------------------------------------------------------------------------

interface ReportWaitOpts {
  readonly dispatchId: string;
  readonly orcaTask: string;
  readonly label: string;
  readonly subjectPrefix: string;
  readonly timeoutMs: number;
  readonly continueOrder: string;
  readonly retryOrder: string;
  readonly agentCommand: string;
  readonly repoReal: string;
  onRedispatch?: (newDispatchId: string, newWorktree: string | null) => void;
}

const seenDeliveries = new Set<string>();
const ERROR_HINTS = /rate|限流|频率|too many|429|ECONNRESET|timeout|expired|error|失败|quota/i;

async function awaitChannelReport(ledger: MaskingLedger, rail: Rail, opts: ReportWaitOpts): Promise<Record<string, unknown>> {
  const { predictWorktreePath } = await import('../../../../src/adapters/orca.ts');
  const deadline = Date.now() + opts.timeoutMs;
  let currentDispatch = opts.dispatchId;
  let currentWorktree: string | null = null;
  let lastProgressAt = Date.now();
  let continueSent = 0;
  let redispatches = 0;
  const MAX_CONTINUE = 1;
  const MAX_REDISPATCH = 2;
  const parseFailed = new Set<string>();
  let expectedFrom = new Set<string>([currentDispatch]);

  async function resolveExpectedFrom(): Promise<void> {
    expectedFrom = new Set([currentDispatch]);
    const show = await orcaJson(['orchestration', 'worker-show', '--dispatch', currentDispatch]).catch(() => undefined);
    const terminal = (show?.['result'] as { terminal?: string } | undefined)?.terminal;
    if (typeof terminal === 'string' && terminal.length > 0) {
      expectedFrom.add(terminal);
    }
  }

  await resolveExpectedFrom();
  while (Date.now() < deadline) {
    const messages = await readRunMessages(rail.runId);
    let sawProviderTrouble = false;
    for (const m of messages) {
      const isNew = !seenDeliveries.has(m.deliveryId);
      if (isNew) {
        seenDeliveries.add(m.deliveryId);
        lastProgressAt = Date.now();
        ledger.record('p31', `Run 消息: ${m.subject.slice(0, 60)}`, 'worker', {
          type: m.type,
          subject: m.subject,
          bodyPreview: m.body.slice(0, 400),
          fromDispatch: m.fromDispatch ?? null,
        });
        if (m.subject.trim().length === 0 || ERROR_HINTS.test(m.subject) || ERROR_HINTS.test(m.body.slice(0, 200))) {
          sawProviderTrouble = true;
        }
      }
      const fromOk = m.fromDispatch === undefined || expectedFrom.has(m.fromDispatch);
      if (isNew && m.subject.startsWith(opts.subjectPrefix) && fromOk) {
        try {
          return parseGovReport(m.body);
        } catch (err) {
          if (!parseFailed.has(m.deliveryId)) {
            parseFailed.add(m.deliveryId);
            ledger.record('p31', '邮箱回报解析失败（继续轮询）', 'anomaly', {
              subject: m.subject,
              error: String(err).slice(0, 200),
            });
          }
        }
      }
    }
    if (sawProviderTrouble || Date.now() - lastProgressAt > 150_000) {
      const show = await orcaJson(['orchestration', 'worker-show', '--dispatch', currentDispatch]).catch(() => undefined);
      const worker = (show?.['result'] ?? {}) as { state?: string; activity?: string };
      const stalled =
        sawProviderTrouble ||
        worker.state === 'failed' ||
        (worker.state === 'ready' && worker.activity === 'idle' && Date.now() - lastProgressAt > 150_000);
      if (stalled) {
        if (continueSent < MAX_CONTINUE) {
          continueSent += 1;
          ledger.record('p31', `worker 疑似停滞→退避后发继续指令(${continueSent}/${MAX_CONTINUE})`, 'anomaly', {
            dispatch: currentDispatch,
            workerShow: worker,
          });
          await new Promise((resolve) => setTimeout(resolve, 90_000));
          await sendToWorker(rail.runId, currentDispatch, 'gov:continue', opts.continueOrder).catch(() => undefined);
          lastProgressAt = Date.now();
        } else if (redispatches < MAX_REDISPATCH) {
          redispatches += 1;
          const oldDispatch = currentDispatch;
          ledger.record('p31', `继续指令未唤起→停止释放旧派工并 --retry-of 重派(${redispatches}/${MAX_REDISPATCH})`, 'anomaly', {
            oldDispatch,
            workerShow: worker,
          });
          await orcaJson(['orchestration', 'worker-stop', '--dispatch', oldDispatch]).catch(() => undefined);
          await orcaJson(['orchestration', 'worker-release', '--dispatch', oldDispatch]).catch(() => undefined);
          const name = `p31-${opts.label}-r${redispatches}`;
          const predicted = predictWorktreePath(rail.displayName, name);
          seedClaudeWorkspaceTrust([predicted]);
          rail.orcaWorktrees.push(predicted);
          const started = await orcaJson([
            'orchestration',
            'worker-start',
            '--run',
            rail.runId,
            '--task',
            opts.orcaTask,
            '--worktree',
            'new-child',
            '--repo',
            opts.repoReal,
            '--name',
            name,
            '--agent',
            opts.agentCommand,
            '--retry-of',
            oldDispatch,
          ]);
          const result = started['result'] as Record<string, unknown>;
          currentDispatch = String(result['dispatchId'] ?? '');
          currentWorktree = predicted;
          await resolveExpectedFrom();
          await sendToWorker(rail.runId, currentDispatch, 'gov:work-order', opts.retryOrder).catch(() => undefined);
          opts.onRedispatch?.(currentDispatch, predicted);
          ledger.record('p31', '重派完成+工作指令已重发', 'orca', { newDispatch: currentDispatch, state: result['state'] });
          lastProgressAt = Date.now();
          continueSent = 0;
        } else {
          throw new Error(`worker 停滞且重派额度耗尽(provider-trouble)：dispatch=${currentDispatch}`);
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
  throw new Error(`等待通道 worker 回报超时(${opts.subjectPrefix}, ${opts.timeoutMs}ms)`);
}

// ---------------------------------------------------------------------------
// 工作指令模板
// ---------------------------------------------------------------------------

function sourceOrderText(src: SourceDef, sourceDir: string, local: boolean): string {
  const body = [
    '你是 gov 治理研究试点（P3.1）的采集执行者（GLM 通道），本消息即工作指令。',
    `来源编号：${src.id}（${src.title}）`,
    `起始 URL：${src.url}（若直接抓取失败，允许最多一次 WebSearch 检索该系统的官方文档替代，回报 uri 写最终实际抓取的 URL）`,
    `唯一工作目录（所有文件只写在这里）：${sourceDir}`,
    '步骤：',
    '1. 抓取 URL 内容。',
    `2. 将抓取到的正文保存为 ${sourceDir}/raw.md；超过 100KB 只保留前 100KB 并在文件首行注明「<!-- 已截断 -->"。`,
    `3. 只依据 raw.md 的实际内容写 ${sourceDir}/facts.md，按四轴逐条记录事实：`,
    '   A 预算与准入：超时/重试上限/字节/墙钟/费用等限制如何声明与执行；',
    '   B 停车与保留：达到限制或执行中断时，系统停在什么状态、哪些中间结果被保留；',
    '   C 结局分类：系统如何区分「确定失败」与「结局不确定」（如心跳超时/结果未知），各自如何处理；',
    '   D 恢复入口：恢复/重试/续跑的触发方式与幂等语义（谁触发、从哪个状态、重复触发行为）。',
    '   每条事实标注来源小节（raw.md 中的标题/小节名）。某轴 raw.md 未覆盖就写「本源未覆盖：<轴>」；禁止推测、禁止用外部知识补写。',
    '4. 只记录事实，不做评价、比较或建议（分析由分析通道负责）。',
  ];
  if (local) {
    return [
      ...body,
      '完成后在最终回复中只输出一行 JSON（值取实测）：',
      `{"exitCode":0,"sourceId":"${src.id}","uri":"<最终实际URL>","bytes":<raw.md字节数>,"contentHash":"<raw.md的sha256，64位十六进制>","summary":"<≤200字事实概要>"}`,
      '- 抓取彻底失败：exitCode 填 1、summary 写失败原因，如实输出。',
      '- 只在工作目录写 raw.md 与 facts.md 两个文件；禁止运行 git/jj。',
    ].join('\n');
  }
  return [
    ...body,
    '完成后按以下契约回报（JSON 换成实际值，标记行必须原样保留，整体作为 --body 的值）：',
    `orca orchestration send --type status --subject "gov:source_done" --body "<<<GOV-REPORT\\n{"exitCode":0,"sourceId":"${src.id}","uri":"<最终实际URL>","bytes":<raw.md字节数>,"contentHash":"<raw.md的sha256，64位十六进制>","summary":"<≤200字事实概要>"}\\nGOV-REPORT>>>"`,
    '- bytes 用 wc -c 实测、contentHash 用 shasum -a 256 实测；协调者会独立复算，回报值与实物不符视为无效回报。',
    '- 抓取彻底失败：exitCode 填 1、summary 写失败原因，如实回报（不写文件也如实说明）。',
    '- 只写工作目录下的 raw.md 与 facts.md 两个文件；禁止运行 git/jj；回报后停止，保持空闲（派工由治理系统结算）。',
  ].join('\n');
}

function analyzerOrderText(runRoot: string, local: boolean): string {
  return [
    '你是 gov 治理研究试点（P3.1）的分析执行者（KIMI 通道），本消息即工作指令。',
    `只读输入：${join(runRoot, 'analysis-input.json')} —— 已采集来源清单（evidenceId/sourceId/uri/summary 与 facts 文件路径）。`,
    `事实文件：${join(runRoot, 'sources', '<sourceId>', 'facts.md')}（只读，禁止修改）。`,
    '任务：',
    '1. 只基于各 facts.md 的记载，按主题组织分析笔记（建议主题：预算准入形态 / 停车与证据保留 / 确定失败vs结局不确定 / 恢复入口与幂等 / 对 gov 现状的可借鉴点）。',
    `2. 写 ${join(runRoot, 'analysis', 'notes.json')}，形状：`,
    '   {"notes":[{"topic":"...","claims":[{"text":"...","sourceEvidenceIds":["ev-..."],"unknown":false},{"text":"...","sourceEvidenceIds":[],"unknown":true}]}]}',
    '   每条有据主张的 sourceEvidenceIds 必须是 analysis-input.json 里出现的 evidenceId（可多条）；无来源支撑的断言 unknown=true 且 sourceEvidenceIds 为空数组；两种漂移都会被治理层拒绝。',
    '   事实未覆盖的推断/比较一律标 unknown，不得伪装成有据主张。',
    `3. 写 ${join(runRoot, 'analysis', 'report-draft.md')}：研究报告草稿，含：来源清单表（id/uri/字节数）；按主题综合（每条关键结论行尾标注引用 [ev-...]）；与 gov 现状四轴对照表（gov 现状：①beforeSource 三资源预算准入（来源数/字节/墙钟）②超额或卡住→PARKED 且已完成证据保留、迟到来源仍接收 ③启动挂起/超时→UNCERTAIN 阻断第二认领、资源不清理 ④operation-resume 是唯一恢复面）；适配度/成本/复杂度比较（各系统做法 vs gov 现状的迁移成本与复杂度）；未解决问题清单；建议研究决定（adopt/continue-experiment/to-engineering/shelve 四值之一 + 理由，理由注明依据的主张数量）。`,
    '4. 完成后回报：',
    ...(local
      ? [
          '在最终回复中只输出一行 JSON：{"exitCode":0,"notesPath":"<notes.json绝对路径>","draftPath":"<report-draft.md绝对路径>","summary":"<≤200字>"}',
        ]
      : [
          '（标记行原样保留）',
          '   orca orchestration send --type status --subject "gov:analysis_done" --body "<<<GOV-REPORT\\n{"exitCode":0,"notesPath":"<notes.json绝对路径>","draftPath":"<report-draft.md绝对路径>","summary":"<≤200字>"}\\nGOV-REPORT>>>"',
        ]),
    `只写 ${join(runRoot, 'analysis')} 目录下的文件；禁止修改 sources/ 下任何文件；禁止运行 git/jj。`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 服务面（编排层装配）
// ---------------------------------------------------------------------------

interface ServiceCtx {
  readonly db: import('node:sqlite').DatabaseSync;
  readonly config: import('../../../../src/config.ts').GovConfig;
  readonly port: OrcaPort;
  readonly jjReal: unknown;
  readonly env: unknown;
  readonly research: import('../../../../src/services/research.ts').ResearchService;
  readonly claimService: Awaited<ReturnType<typeof import('../../../../src/services/claims.ts').createClaimService>>;
}

async function buildServices(rail: Rail, ledger: MaskingLedger): Promise<{ ctx: ServiceCtx; portCtx: PortCtx }> {
  const { openDatabase } = await import('../../../../src/db/database.ts');
  const { migrate } = await import('../../../../src/db/migrations.ts');
  const { loadConfig } = await import('../../../../src/config.ts');
  const { createJjAdapter } = await import('../../../../src/adapters/jj.ts');
  const { createEnvironmentAdapter } = await import('../../../../src/adapters/environment.ts');
  const { createClaimService } = await import('../../../../src/services/claims.ts');
  const { createResearchService } = await import('../../../../src/services/research.ts');
  const { PRODUCTION_CONCURRENCY_LIMITS } = await import('../../../../src/services/budgets.ts');

  const db = openDatabase(rail.dbPath);
  migrate(db);
  const config = await loadConfig(rail.configPath);
  const portCtx: PortCtx = { rail, ledger, dispatches: new Map() };
  const port = await createResearchOrcaPort(portCtx);
  const jjReal = createJjAdapter({ repoRoot: rail.repoDir, config });
  const env = createEnvironmentAdapter({ repoRoot: process.cwd() });
  const deps = {
    db,
    config,
    orca: port,
    jj: jjReal,
    env,
    stepTimeoutMs: 120_000,
    concurrency: PRODUCTION_CONCURRENCY_LIMITS,
  };
  return {
    ctx: {
      db,
      config,
      port,
      jjReal,
      env,
      research: createResearchService(deps),
      claimService: createClaimService(deps),
    },
    portCtx,
  };
}

// ---------------------------------------------------------------------------
// 单来源采集：派发→工单→回报→独立核验→落证
// ---------------------------------------------------------------------------

interface SourceOutcome {
  readonly sourceId: string;
  readonly status: 'RECORDED' | 'FAILED';
  readonly evidenceId?: string;
  readonly bytes?: number;
  readonly note?: string;
}

interface CollectResult {
  readonly outcome: SourceOutcome;
  /** true = 工作流已被预算面收口 PARKED（证据保留），调用方应停止采集。 */
  readonly budgetParked?: boolean;
}

async function collectOneSource(input: {
  ledger: MaskingLedger;
  rail: Rail;
  ctx: ServiceCtx;
  portCtx: PortCtx;
  src: SourceDef;
  agentCommand: string;
}): Promise<CollectResult> {
  const { ledger, rail, ctx, portCtx, src, agentCommand } = input;
  const research = ctx.research;
  const sourceDir = join(researchRunRoot(rail), 'sources', src.id);
  const dispatch = await research.dispatchSource('p31-coord', { taskId: TASK_ID, sourceId: src.id });
  if (dispatch.status === 'PARKED' && 'reason' in dispatch && dispatch.reason === 'source_timeout') {
    return { outcome: { sourceId: src.id, status: 'FAILED', note: `来源派发超时: ${dispatch.message.slice(0, 200)}` }, budgetParked: true };
  }
  if (dispatch.status === 'PARKED') {
    return {
      outcome: { sourceId: src.id, status: 'FAILED', note: '预算拒绝（来源数/字节/墙钟准入未过）' },
      budgetParked: true,
    };
  }
  if (dispatch.status === 'FAILED') {
    return { outcome: { sourceId: src.id, status: 'FAILED', note: `派发失败: ${dispatch.code} ${dispatch.message.slice(0, 200)}` } };
  }
  const record = portCtx.dispatches.get(dispatch.dispatchId);
  if (record === undefined) {
    throw new Error(`放置桥缺派发登记: ${dispatch.dispatchId}`);
  }
  const dispatchRecord: DispatchRecord = record;
  let currentDispatch = dispatch.dispatchId;
  let currentWorktree = record.worktreePath;

  // 本地回落形态：工单即 headless 提示词，输出 JSON 即回报（文件面仍是核验权威）。
  async function waitForReportLocal(order: string): Promise<Record<string, unknown>> {
    fs.mkdirSync(sourceDir, { recursive: true });
    const run = await runLocalChannel({
      settingsPath: GLM_SETTINGS,
      cwd: sourceDir,
      order,
      timeoutMs: SOURCE_ROUND_TIMEOUT_MS,
    });
    ledger.record('p31', `本地通道 worker 运行结束（${src.id}）`, 'worker', {
      exitCode: run.exitCode,
      stdoutTail: run.stdout.slice(-400),
      stderrTail: run.stderr.slice(-400),
    });
    const report = parseLocalReport(run);
    if (report !== null) {
      return report;
    }
    // 无可解析回报：若文件面已就绪，按文件事实构造最小回报（哈希/字节由核验层实测）。
    if (fs.existsSync(join(sourceDir, 'raw.md')) && fs.existsSync(join(sourceDir, 'facts.md'))) {
      return { exitCode: 0, sourceId: src.id, uri: src.url, summary: '(回报 JSON 缺失，按文件面收证)' };
    }
    return { exitCode: run.exitCode === 0 ? 1 : run.exitCode, sourceId: src.id, summary: `本地 worker 无有效回报: ${run.stderr.slice(0, 200)}` };
  }

  async function waitForReport(order: string): Promise<Record<string, unknown>> {
    if (dispatchRecord.local) {
      return waitForReportLocal(order);
    }
    await sendToWorker(rail.runId, currentDispatch, 'gov:source-order', order);
    return awaitChannelReport(ledger, rail, {
      dispatchId: currentDispatch,
      orcaTask: dispatchRecord.orcaTask ?? 'p31-orca-unknown',
      label: src.id,
      subjectPrefix: 'gov:source_done',
      timeoutMs: SOURCE_ROUND_TIMEOUT_MS,
      continueOrder: '继续执行上一条采集指令；如已完成，按其回报契约发送 gov:source_done 回报；不要重新开始。',
      retryOrder: order,
      agentCommand,
      repoReal: rail.repoReal,
      onRedispatch: (newId, newWt) => {
        currentDispatch = newId;
        currentWorktree = newWt ?? currentWorktree;
      },
    });
  }

  try {
    const order = sourceOrderText(src, sourceDir, record.local);
    let report = await waitForReport(order);
    // 无效回报的修正轮：exitCode!=0 或零落盘各给一次修正机会（发现 K 口径）。
    for (let correction = 1; correction <= 2; correction += 1) {
      const exitCode = Number(report['exitCode'] ?? -1);
      const rawPath = join(sourceDir, 'raw.md');
      const factsPath = join(sourceDir, 'facts.md');
      const filesOk = fs.existsSync(rawPath) && fs.existsSync(factsPath);
      if (exitCode === 0 && filesOk) {
        break;
      }
      const problems = [
        ...(exitCode !== 0 ? [`回报 exitCode=${exitCode}（${String(report['summary'] ?? '').slice(0, 120)}）`] : []),
        ...(!filesOk ? ['工作目录缺 raw.md/facts.md（零落盘或文件名不符）'] : []),
      ];
      if (correction === 2) {
        return { outcome: { sourceId: src.id, status: 'FAILED', note: `两轮核验未过: ${problems.join('; ')}` } };
      }
      ledger.record('p31', `来源 ${src.id} 回报核验未过(${correction})→修正重令`, 'anomaly', { problems });
      report = await waitForReport(
        [
          order,
          '',
          '【修正指令】上一轮回报未通过协调者独立核验：',
          ...problems.map((p, i) => `${i + 1}. ${p}`),
          '必须真实落盘 raw.md 与 facts.md 后按契约重新回报；只发消息不落盘不算完成。',
        ].join('\n'),
      );
    }
    // 独立核验：实测值优先（发现 K：回报哈希不符以实测值代填并记 anomaly）。
    const rawPath = join(sourceDir, 'raw.md');
    const measuredHash = sha256File(rawPath);
    const measuredBytes = fs.statSync(rawPath).size;
    const reportedHash = String(report['contentHash'] ?? '');
    const reportedBytes = Number(report['bytes'] ?? -1);
    if (reportedHash !== measuredHash || reportedBytes !== measuredBytes) {
      ledger.record('p31', '回报哈希/字节与实测不符→实测值代填（发现 K 口径）', 'anomaly', {
        sourceId: src.id,
        reportedHash: reportedHash.slice(0, 80),
        measuredHash,
        reportedBytes,
        measuredBytes,
      });
    }
    const completed = await research.completeSource('p31-exec', {
      taskId: TASK_ID,
      sourceId: src.id,
      summary: String(report['summary'] ?? src.title).slice(0, 500),
      uri: String(report['uri'] ?? src.url),
      bytes: measuredBytes,
      contentHash: measuredHash,
    });
    return {
      outcome: {
        sourceId: src.id,
        status: 'RECORDED',
        evidenceId: completed.evidenceId,
        bytes: measuredBytes,
        ...(completed.status === 'PARKED' ? { note: '字节/墙钟预算超限，证据已保留并停车' } : {}),
      },
      budgetParked: completed.status === 'PARKED' ? true : undefined,
    };
  } finally {
    await settleDispatch(ledger, currentDispatch, currentWorktree);
  }
}

function researchRunRoot(rail: Rail): string {
  return join(rail.tmpRoot, 'run');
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
  readonly completedSourceIds: readonly string[];
  readonly pendingSourceIds: readonly string[];
}

function railOf(cp: Checkpoint): Rail {
  return {
    scenario: 'p31',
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

async function main(): Promise<void> {
  const resumeArgIdx = process.argv.indexOf('--resume');
  if (resumeArgIdx !== -1) {
    const cpPath = process.argv[resumeArgIdx + 1];
    if (cpPath === undefined || !fs.existsSync(cpPath)) {
      throw new Error(`--resume 需要 checkpoint 路径: ${String(cpPath)}`);
    }
    await resumeFrom(JSON.parse(fs.readFileSync(cpPath, 'utf8')) as Checkpoint);
    return;
  }

  // 通道前置（存在性 fail-closed，与 resolveChannel 同口径；不读取内容）。
  for (const p of [GLM_SETTINGS, KIMI_SETTINGS]) {
    if (!fs.statSync(p).isFile()) {
      throw new Error(`通道 settings 文件不存在: ${p}`);
    }
  }

  const stamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 12);
  fs.mkdirSync(RECEIPTS_DIR, { recursive: true });
  const ledger = new MaskingLedger(fs.realpathSync(fs.mkdtempSync(join('/', 'tmp', `gov-p31-ledger-${stamp}-`))));
  const rail = await buildResearchRail(ledger, stamp);
  const runRoot = researchRunRoot(rail);
  fs.mkdirSync(runRoot, { recursive: true });

  let server: { readonly port: number; close(): Promise<void> } | null = null;
  let dbHandle: import('node:sqlite').DatabaseSync | null = null;
  try {
    // gov server（生产装配；research declare 经 API 走研究路由）。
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
    const api = new GovApi(server.port, ledger, 'p31');
    await api.callOk('doctor', {}, operatorToken, 'server doctor');
    const coordinator = await api.callOk<{ token: string }>(
      'token-issue',
      { role: 'coordinator' },
      operatorToken,
      '签发 coordinator 令牌',
    );

    const { ctx, portCtx } = await buildServices(rail, ledger);
    dbHandle = ctx.db;
    await pinRunBinding(rail.runId);

    // declare（server API；载荷即任务书本体验 api.ts declarePayloadWorkType）。
    const spec = buildSpec(runRoot);
    writeJson(join(PILOT_DIR, 'task-spec.json'), spec);
    const declared = await api.callOk<{ taskId: string; orcaTaskId: string; workType: string }>(
      'declare',
      spec,
      coordinator.token,
      'research declare（API 研究路由）',
    );
    if (declared.workType !== 'research') {
      throw new Error(`declare 未走研究路由: ${JSON.stringify(declared)}`);
    }

    // claim（编排层研究服务；放置桥承载，P0.4 发现 A 口径）。
    const claimed = await ctx.research.claimResearch('p31-coord', { taskId: TASK_ID });
    ledger.record('p31', 'claimResearch（编排层研究服务）', 'service', {
      claimId: claimed.claimId,
      dispatchId: claimed.dispatchId,
      executorCapabilityId: claimed.executorCapabilityId,
      runRoot,
      workflow: claimed.workflow,
    });
    const collectDeadline = Date.now() + COLLECT_SOFT_MS;

    // 采集循环（串行；预算/限额两条停车路径都保留证据）。
    const sources = loadSources();
    const outcomes: SourceOutcome[] = [];
    let consecutiveTrouble = 0;
    let parked = false;
    let parkedReason = '';
    let pendingFrom = sources.length;

    for (const [index, src] of sources.entries()) {
      pendingFrom = index;
      if (Date.now() > collectDeadline) {
        parkedReason = 'collect-soft-deadline';
        ledger.record('p31', '采集软截止→停止采集（形成可审阅结果）', 'note', {
          collected: outcomes.filter((o) => o.status === 'RECORDED').length,
          total: sources.length,
        });
        break;
      }
      ledger.record('p31', `来源 ${index + 1}/${sources.length}: ${src.id} 开工`, 'note', { url: src.url });
      try {
        const result = await collectOneSource({ ledger, rail, ctx, portCtx, src, agentCommand: `claude --settings ${GLM_SETTINGS}` });
        outcomes.push(result.outcome);
        if (result.outcome.status === 'RECORDED') {
          consecutiveTrouble = 0;
          ledger.record('p31', `来源 ${src.id} 完成落证`, 'note', {
            evidenceId: result.outcome.evidenceId,
            bytes: result.outcome.bytes,
          });
        } else {
          consecutiveTrouble += 1;
          ledger.record('p31', `来源 ${src.id} 失败`, 'anomaly', { note: result.outcome.note });
        }
        if (result.budgetParked) {
          parked = true;
          parkedReason = 'budget-parked';
          break;
        }
        if (consecutiveTrouble >= QUOTA_WALL_CONSECUTIVE) {
          await ctx.research.stopSource('p31-coord', {
            taskId: TASK_ID,
            sourceId: src.id,
            reason: 'source_stalled',
            note: `连续 ${consecutiveTrouble} 个来源供应商故障，疑似撞配额窗`,
          });
          parked = true;
          parkedReason = 'quota-wall';
          break;
        }
      } catch (err) {
        consecutiveTrouble += 1;
        ledger.record('p31', `来源 ${src.id} 异常`, 'anomaly', { error: String((err as Error).message).slice(0, 300) });
        if (consecutiveTrouble >= QUOTA_WALL_CONSECUTIVE) {
          await ctx.research
            .stopSource('p31-coord', { taskId: TASK_ID, sourceId: src.id, reason: 'source_stalled', note: '连续来源异常，疑似撞配额窗' })
            .catch(() => undefined);
          parked = true;
          parkedReason = 'quota-wall';
          break;
        }
      }
    }
    pendingFrom = Math.min(pendingFrom + (parked ? 0 : 1), sources.length);
    const pendingSourceIds = parked ? sources.slice(pendingFrom).map((s) => s.id) : [];

    if (parked) {
      const checkpoint: Checkpoint = {
        stamp,
        reason: parkedReason,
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
        completedSourceIds: outcomes.filter((o) => o.status === 'RECORDED').map((o) => o.sourceId),
        pendingSourceIds,
      };
      writeJson(join(RECEIPTS_DIR, `run-${stamp}-checkpoint.json`), checkpoint);
      copyReceipts(ledger, stamp);
      ledger.record('p31', '停车中断点已写（证据保留，可 --resume 续跑）', 'note', { reason: parkedReason, pendingSourceIds });
      return;
    }

    await runAnalysisAndFinish({ ledger, rail, ctx, portCtx, runRoot, stamp, outcomes });
  } catch (err) {
    copyReceipts(ledger, stamp);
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

function copyReceipts(ledger: MaskingLedger, stamp: string): void {
  const src = join(ledger.runDir, 'receipts.jsonl');
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, join(RECEIPTS_DIR, `run-${stamp}-receipts.jsonl`));
  }
}

// ---------------------------------------------------------------------------
// 分析→报告→决定→DONE→清理→回执
// ---------------------------------------------------------------------------

async function runAnalysisAndFinish(input: {
  ledger: MaskingLedger;
  rail: Rail;
  ctx: ServiceCtx;
  portCtx: PortCtx;
  runRoot: string;
  stamp: string;
  outcomes: SourceOutcome[];
}): Promise<void> {
  const { ledger, rail, ctx, portCtx, runRoot, stamp } = input;
  const { research, claimService, db, config } = ctx;
  const { listResearchSources, buildResearchClaimIndex } = await import('../../../../src/services/research-evidence.ts');
  const { readWorkflowStatus } = await import('../../../../src/services/workflow-state.ts');
  const { consumeCleanupIntents, runCleanup } = await import('../../../../src/services/cleanup.ts');

  const sourcesList = listResearchSources(db, TASK_ID);
  const recorded = input.outcomes.filter((o) => o.status === 'RECORDED' && o.evidenceId !== undefined);
  ledger.record('p31', '采集收口：来源清单', 'note', {
    recorded: sourcesList.sources.length,
    totalSourceBytes: sourcesList.totalSourceBytes,
    failed: input.outcomes.filter((o) => o.status === 'FAILED').map((o) => o.sourceId),
  });

  // 分析态迁移 + 分析输入（sourceId→evidenceId 映射来自逐源落证回执，非事件序推测）。
  research.beginAnalysis('p31-exec', TASK_ID);
  const analysisDir = join(runRoot, 'analysis');
  fs.mkdirSync(analysisDir, { recursive: true });
  const evidenceBySourceId = new Map(recorded.map((o) => [o.sourceId, o.evidenceId!]));
  const analysisInputFixed = recorded.map((o) => ({
    evidenceId: o.evidenceId!,
    sourceId: o.sourceId,
    factsPath: join(runRoot, 'sources', o.sourceId, 'facts.md'),
  }));
  const evidenceRecordById = new Map(sourcesList.sources.map((row) => [row.evidenceId, row]));
  const analysisInput = analysisInputFixed.map((entry) => {
    const row = evidenceRecordById.get(entry.evidenceId);
    return {
      ...entry,
      uri: String((row?.record as { uri?: unknown } | undefined)?.uri ?? ''),
      sourceBytes: Number((row?.record as { sourceBytes?: unknown } | undefined)?.sourceBytes ?? 0),
      summary: String((row?.record as { summary?: unknown } | undefined)?.summary ?? ''),
    };
  });
  fs.writeFileSync(join(runRoot, 'analysis-input.json'), `${JSON.stringify(analysisInput, null, 2)}\n`);

  if (sourcesList.sources.length === 0) {
    // 零来源：仍形成可审阅结果（全 unknown 笔记 + 报告 + shelve 决定）。
    research.recordAnalysis('p31-exec', TASK_ID, {
      topic: '采集结果',
      claims: [{ text: '本轮零来源完成，四轴主张全部未知', sourceEvidenceIds: [], unknown: true }],
    });
    research.recordReport('p31-exec', TASK_ID, {
      kind: 'report',
      markdown: [
        '# P3.1 研究试点报告（零来源形态）',
        '',
        `采集阶段零来源完成（${input.outcomes.filter((o) => o.status === 'FAILED').length} 个失败，见回执）。`,
        '按验收规则形成可审阅结果：无来源支持的断言一律标未知；决定 shelve，待配额窗恢复后重跑。',
        '',
      ].join('\n'),
    });
    research.submitForDecisionReview('p31-exec', TASK_ID);
    research.recordDecision('p31-exec', TASK_ID, {
      outcome: 'shelve',
      rationale: '零来源完成，证据不足以支撑任何采用决定',
      decidedBy: 'p31-coordinator',
    });
    const concluded = research.concludeDecisionReview('p31-decision-review', { taskId: TASK_ID, accept: true });
    ledger.record('p31', '零来源形态收口', 'service', { to: concluded.to });
  } else {
    // KIMI 分析派发（编排层直调放置桥；服务层无分析派发面，试点口径见报告）。
    const started = await ctx.port.workerStart({
      task: 'p31-analyzer-vehicle',
      worktree: `path:${analysisDir}`,
      agent: `claude --settings ${KIMI_SETTINGS}`,
    });
    const analyzerDispatch = started.raw.dispatchId;
    const analyzerRecord = portCtx.dispatches.get(analyzerDispatch);
    if (analyzerRecord === undefined) {
      throw new Error(`放置桥缺分析派发登记: ${analyzerDispatch}`);
    }
    try {
      const order = analyzerOrderText(runRoot, analyzerRecord.local);
      let report: Record<string, unknown>;
      if (analyzerRecord.local) {
        const run = await runLocalChannel({
          settingsPath: KIMI_SETTINGS,
          cwd: analysisDir,
          order,
          timeoutMs: ANALYSIS_TIMEOUT_MS,
        });
        ledger.record('p31', '本地通道 worker 运行结束（analysis）', 'worker', {
          exitCode: run.exitCode,
          stdoutTail: run.stdout.slice(-400),
          stderrTail: run.stderr.slice(-400),
        });
        report = parseLocalReport(run) ?? { exitCode: run.exitCode, summary: `无有效回报: ${run.stderr.slice(0, 200)}` };
      } else {
        await sendToWorker(rail.runId, analyzerDispatch, 'gov:analysis-order', order);
        report = await awaitChannelReport(ledger, rail, {
          dispatchId: analyzerDispatch,
          orcaTask: analyzerRecord.orcaTask ?? 'p31-orca-unknown',
          label: 'analysis',
          subjectPrefix: 'gov:analysis_done',
          timeoutMs: ANALYSIS_TIMEOUT_MS,
          continueOrder: '继续执行分析指令；如已完成，按其回报契约发送 gov:analysis_done 回报；不要重新开始。',
          retryOrder: order,
          agentCommand: `claude --settings ${KIMI_SETTINGS}`,
          repoReal: rail.repoReal,
        });
      }
      if (Number(report['exitCode'] ?? -1) !== 0) {
        throw new Error(`分析 worker 报失败: ${String(report['summary'] ?? '').slice(0, 300)}`);
      }
      const notesPath = join(analysisDir, 'notes.json');
      const draftPath = join(analysisDir, 'report-draft.md');
      if (!fs.existsSync(notesPath) || !fs.existsSync(draftPath)) {
        throw new Error('分析产物缺失（notes.json/report-draft.md）');
      }
      // 引用预校验：sourceId 误引→evidenceId 映射修复；无法修复的引用按 unknown 收敛。
      const notes = JSON.parse(fs.readFileSync(notesPath, 'utf8')) as {
        notes: { topic: string; claims: { text: string; sourceEvidenceIds: string[]; unknown: boolean }[] }[];
      };
      const evidenceById = new Set(sourcesList.sources.map((row) => row.evidenceId));
      const repaired: { topic: string; claims: { text: string; sourceEvidenceIds: string[]; unknown: boolean }[] }[] = [];
      const repairLog: string[] = [];
      for (const note of notes.notes) {
        const claims: { text: string; sourceEvidenceIds: string[]; unknown: boolean }[] = [];
        for (const claim of note.claims) {
          const mapped = claim.sourceEvidenceIds
            .map((id) => {
              if (evidenceById.has(id)) {
                return id;
              }
              const viaSource = evidenceBySourceId.get(id);
              if (viaSource !== undefined) {
                repairLog.push(`${id} -> ${viaSource}`);
                return viaSource;
              }
              return null;
            })
            .filter((v): v is string => v !== null);
          const unknown = claim.unknown === true || mapped.length === 0;
          claims.push({ text: claim.text, sourceEvidenceIds: unknown ? [] : mapped, unknown });
        }
        if (claims.length > 0) {
          repaired.push({ topic: note.topic, claims });
        }
      }
      if (repairLog.length > 0) {
        ledger.record('p31', '分析引用修复（sourceId→evidenceId 映射）', 'anomaly', { repairs: repairLog });
      }
      let analysisReceipts = 0;
      for (const note of repaired) {
        research.recordAnalysis('p31-exec', TASK_ID, note);
        analysisReceipts += 1;
      }
      const draft = fs.readFileSync(draftPath, 'utf8');
      const reportReceipt = research.recordReport('p31-exec', TASK_ID, { kind: 'report', markdown: draft });
      ledger.record('p31', '分析+报告落证', 'service', {
        analysisReceipts,
        reportPath: reportReceipt.artifactPath,
        reportBytes: reportReceipt.bytes,
      });

      // 决定：优先提取草稿内的结构化建议；其次匹配分析器摘要行形态（"…建议<outcome>。"）；
      // 均无才走保守回退，回退理由必须与事实相符（四值校验+理由非空由服务层强制）。
      const decisionMatch = /"outcome"\s*:\s*"(adopt|continue-experiment|to-engineering|shelve)"\s*,\s*"rationale"\s*:\s*"([^"]{1,600})"/.exec(
        draft,
      );
      const suggestedMatch = /建议\s*(adopt|continue-experiment|to-engineering|shelve)/.exec(draft);
      const outcome = decisionMatch?.[1] ?? suggestedMatch?.[1] ?? 'continue-experiment';
      const rationale =
        decisionMatch?.[2] ??
        (suggestedMatch !== null
          ? `分析器草稿明示建议 ${suggestedMatch[1]}；按该建议决定（已采 ${sourcesList.sources.length} 源，主张互查索引见事件）`
          : `草稿未携带可识别的结构化建议或建议行；按证据面保守取 continue-experiment（已采 ${sourcesList.sources.length} 源，主张互查索引见事件）`);
      research.submitForDecisionReview('p31-exec', TASK_ID);
      research.recordDecision('p31-exec', TASK_ID, { outcome, rationale, decidedBy: 'p31-coordinator' });
      const concluded = research.concludeDecisionReview('p31-decision-review', { taskId: TASK_ID, accept: true });
      ledger.record('p31', '决定+终审收口', 'service', { outcome, to: concluded.to });
    } finally {
      await settleDispatch(ledger, analyzerDispatch, analyzerRecord.worktreePath);
    }
  }

  // 终态断言 + 清理组合（研究终态：无合并行；accept 翻状态；归档+runRoot 销毁+认领释放）。
  const finalStatus = readWorkflowStatus(db, TASK_ID).status;
  if (finalStatus !== 'DONE') {
    throw new Error(`终态不是 DONE: ${finalStatus}`);
  }
  const merges = Number((db.prepare('SELECT COUNT(*) AS c FROM merges').get() as { c?: number } | undefined)?.c ?? 0);
  if (merges !== 0) {
    throw new Error(`研究终态出现合并行: ${merges}`);
  }
  const liveClaim = db
    .prepare("SELECT claim_id FROM claims WHERE task_id = ? AND status NOT IN ('RELEASED','FENCED')")
    .get(TASK_ID) as { claim_id: string } | undefined;
  if (liveClaim !== undefined) {
    await claimService.accept({ taskId: TASK_ID, claimId: liveClaim.claim_id, tokenClaimId: liveClaim.claim_id, session: 'p31-exec' });
  }
  const cleanupDeps = {
    db,
    config,
    jj: ctx.jjReal as Parameters<typeof consumeCleanupIntents>[0]['jj'],
    env: ctx.env as Parameters<typeof consumeCleanupIntents>[0]['env'],
    orca: ctx.port as Parameters<typeof consumeCleanupIntents>[0]['orca'],
    stepTimeoutMs: 120_000,
  };
  consumeCleanupIntents(cleanupDeps, { taskId: TASK_ID, actor: 'p31-op' });
  await runCleanup(cleanupDeps, { taskId: TASK_ID, actor: 'p31-op' });
  if (fs.existsSync(runRoot)) {
    throw new Error('runRoot 未被清理面销毁');
  }
  if (!fs.existsSync(join(PILOT_DIR, 'research', 'report.md'))) {
    throw new Error('交付报告缺失');
  }

  // 最终证据面 + 回执拷贝（I1：场景结束即拷）+ 资源收尾。
  const claimIndex = buildResearchClaimIndex(db, TASK_ID);
  const summary = {
    at: new Date().toISOString(),
    taskId: TASK_ID,
    workflow: 'DONE',
    merges,
    sources: sourcesList.sources.map((row) => ({ evidenceId: row.evidenceId, record: row.record })),
    claimsTotal: claimIndex.claims.length,
    unknownClaims: claimIndex.unknownCount,
    decisionEvents: (
      db.prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'research_decision_recorded'").all(TASK_ID) as {
        payload_json: string;
      }[]
    ).map((r) => JSON.parse(r.payload_json) as unknown),
    outcomes: input.outcomes,
  };
  writeJson(join(RECEIPTS_DIR, `run-${stamp}-summary.json`), summary);

  // 收尾先行：rail 拆除与残留核对记录落账后，再拷回执（I1：场景结束即拷，且收尾段必须随拷入）。
  await removePilotTrustSeeds('p31-');
  const teardownErrors = await teardownRailSafe(ledger, rail);
  const leftoverTmp = fs.existsSync(rail.tmpRoot);
  ledger.record('p31', '试点收尾（rail 拆除+残留核对）', 'note', { teardownErrors, railTmpStillExists: leftoverTmp });
  copyReceipts(ledger, stamp);
  console.log(`[p31] pilot complete. receipts: ${join(RECEIPTS_DIR, `run-${stamp}-receipts.jsonl`)}`);
}

async function teardownRailSafe(ledger: MaskingLedger, rail: Rail): Promise<string[]> {
  const errors: string[] = [];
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
  ledger.record('p31', 'rail 收尾（Orca 工作树/注册仓/临时目录）', 'note', {
    worktrees: rail.orcaWorktrees,
    repoId: rail.repoId,
    errors,
  });
  return errors;
}

// ---------------------------------------------------------------------------
// resume：恢复研究服务，resume→COLLECTING，续采未完成来源后走分析收口
// ---------------------------------------------------------------------------

async function resumeFrom(cp: Checkpoint): Promise<void> {
  const stamp = `${cp.stamp}-r${new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 12)}`;
  const ledger = new MaskingLedger(fs.realpathSync(fs.mkdtempSync(join('/', 'tmp', `gov-p31-ledger-${stamp}-`))));
  ledger.record('p31', `resume 载入中断点（原因: ${cp.reason}）`, 'note', {
    completed: cp.completedSourceIds,
    pending: cp.pendingSourceIds,
  });
  const rail = railOf(cp);
  const { ctx, portCtx } = await buildServices(rail, ledger);
  ctx.research.resumeResearch('p31-op', cp.taskId);
  const outcomes: SourceOutcome[] = cp.completedSourceIds.map((id) => ({ sourceId: id, status: 'RECORDED' as const }));
  for (const src of loadSources().filter((s) => cp.pendingSourceIds.includes(s.id))) {
    try {
      ledger.record('p31', `resume 来源开工: ${src.id}`, 'note', { url: src.url });
      const result = await collectOneSource({ ledger, rail, ctx, portCtx, src, agentCommand: `claude --settings ${GLM_SETTINGS}` });
      outcomes.push(result.outcome);
      if (result.outcome.status === 'RECORDED') {
        ledger.record('p31', `来源 ${src.id} 完成落证`, 'note', { evidenceId: result.outcome.evidenceId, bytes: result.outcome.bytes });
      } else {
        ledger.record('p31', `来源 ${src.id} 失败`, 'anomaly', { note: result.outcome.note });
      }
      if (result.budgetParked) {
        const checkpoint: Checkpoint = {
          ...cp,
          stamp,
          reason: 'budget-parked-resume',
          completedSourceIds: outcomes.filter((o) => o.status === 'RECORDED').map((o) => o.sourceId),
          pendingSourceIds: cp.pendingSourceIds.filter((id) => !outcomes.some((o) => o.sourceId === id)),
        };
        writeJson(join(RECEIPTS_DIR, `run-${stamp}-checkpoint.json`), checkpoint);
        copyReceipts(ledger, stamp);
        return;
      }
    } catch (err) {
      ledger.record('p31', `resume 来源 ${src.id} 异常`, 'anomaly', { error: String((err as Error).message).slice(0, 300) });
    }
  }
  await runAnalysisAndFinish({ ledger, rail, ctx, portCtx, runRoot: cp.runRoot, stamp, outcomes });
}

main().catch((err: unknown) => {
  console.error('[p31] 试点驱动失败:', err);
  process.exitCode = 1;
});
