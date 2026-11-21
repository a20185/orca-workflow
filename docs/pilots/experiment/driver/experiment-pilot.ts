/**
 * P3.2 执行对照实验试点驱动（docs/pilots/experiment/driver/）。
 *
 * 定位：试点编排层（协调者），沿用 P3.1 驱动模式（lib.ts 基础面 + 放置桥 +
 * 回执账本），按 DESIGN.md §4 契约驱动 P2.2 实验流程的真实双臂试点：
 * - gov server API（生产装配 startServer）：experiment declare 经 API 走实验
 *   路由（task-spec.json 为冻结设计的任务书物化，runRoot <stamp> 声明时钉死）。
 * - 认领/锁设计/进入运行/逐 run dispatchRun（beforeRun 预算准入）/
 *   completeRun（summary=测量信封）/ 超时 stopRun 收口 / evaluateRuns（生产
 *   确定性 judge）/ recordReport / recordDecision / 终审 accept——除 declare 外
 *   经编排层实验服务直调（P3.1 同型：HTTP 面只登记 declare/claim/cancel 三个
 *   动作的路由）。
 * - 运行载体（DESIGN §2/§6）：dispatchRun 的 workerStart 先按 P1.3 口径原样
 *   转发 agent Command（claude --settings <臂通道绝对路径>）；Orca 1.4.255
 *   拒绝多词 agent Command（R2 登记形态）时回落 driver 侧 headless 子
 *   进程（同通道同纪律），实际载体如实记入 runs.jsonl 的 carrier 字段
 *   （dispatchRun-workerStart / driver-headless-fallback），每次派发独立探测、
 *   窗口期内载体切换两侧分别如实记录、禁止回改历史行。
 * - 收尾核验（driver 确定性执行，DESIGN §4 第 4 步）：冻结测试验收
 *   （node --test）→ 越界快照对比（变更集 ⊆ {src/solution.ts} 且无删除）→
 *   outcome 三分类 → completeRun 测量信封回执。
 *
 * 运行序列（DESIGN §2 + §12-1 钉死）：case-major 交错，返修 case-adjacent
 * 串行插入：c01-deepseek-a1 → [a2/a3] → c01-kimi-for-coding-a1 → [a2/a3] →
 * c02-…；串行 maxConcurrentRuns=1；每次尝试（含返修）的工作区都由 case 模板
 * 全新物化（§2 字面义，§12 显式化），返修工单携带前一尝试验收输出原文。
 *
 * 结构烟测门（设计来源：前任幽灵会话驱动的 smokeGate，控制器 2026-11-21
 * 裁定吸收并注明来源）：c01 两臂各完成 ≥1 次尝试后，对既有全部 runs.jsonl 行
 * 做结构校验（字段/枚举/attempt×runId×信封对账/逐行证据产物），不合格即停车
 * （checkpoint 记 smoke-gate-fail，退出码 2），不烧剩余 case。
 *
 * 幽灵写者防线（控制器 2026-11-21 裁定）：声明前与每次 --resume 恢复时对被
 * import 面 + 冻结面（driver/pilot 库/src/cases/task-spec/DESIGN）做全目录
 * 哈希快照落 receipts/import-snapshot-*.json；每个 case 边界复核，任何漂移
 * 即停车回报；同时核对 events 表 experiment_run_dispatched 的 actor 全部
 * 来自本驱动会话（p32-*），外来 actor 即停车。
 *
 * 过程纪律（transfer-registry「P3.x 试点简报必含」）：
 * - 回执写入层掩码 govt_* 令牌（I2）；settings 文件只传绝对路径不读内容；
 * - 回执场景结束（含中断/停车）即拷入 docs/pilots/experiment/receipts/（I1）；
 * - 配额排窗：撞 429/限流（连续供应商故障 ≥2）即停车（stopRun 收口 →
 *   PARKED 语义）写中断点 checkpoint，绝不硬顶限额；控制器 --resume 续跑
 *   （PARKED → resumeExperiment → DESIGN_REVIEW → beginRuns → RUNNING，
 *   rail 与 gov.db 全程保留——停车不拆轨）。
 *
 * 运行：
 *   node docs/pilots/experiment/driver/experiment-pilot.ts \
 *     --arm deepseek=<settings绝对路径> --arm kimi-for-coding=<settings绝对路径> \
 *     [--resume <checkpoint.json>]
 */
import * as fs from 'node:fs';
import { join } from 'node:path';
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
import { parseRunMeasurements } from '../../../../src/services/judge-deterministic.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { ExperimentService } from '../../../../src/services/experiments.ts';
import { readWorkflowStatus } from '../../../../src/services/workflow-state.ts';

// ---------------------------------------------------------------------------
// 常量：臂通道、预算、时限、目录
// ---------------------------------------------------------------------------

const TASK_ID = 'gt-p32-experiment-pilot';
/** 冻结臂序（§2：deepseek 基线在前）。 */
const ARM_IDS = ['deepseek', 'kimi-for-coding'] as const;
type ArmId = (typeof ARM_IDS)[number];

/** 预算冻结值（§2；与 task-spec.json 同源，driver 侧只作执行参数）。 */
const MAX_RUN_SECONDS = 1800;
const MAX_ATTEMPTS = 3; // 1 初跑 + 最多 2 返修（§2 maxRuns=48=8×2×3）
/** 验收命令执行上限（冻结测试很小；独立于模型运行时限）。 */
const ACCEPT_TIMEOUT_MS = 120_000;
/** 连续供应商/载体故障达到该值 → 配额排窗停车（P3.1 同型阈值）。 */
const QUOTA_WALL_CONSECUTIVE = 2;
/** dispatchRun 确定失败/异常的同类重试上限（infra 重试，同 runId 不占新预算槽位）。 */
const DISPATCH_RETRIES = 2;
/** dispatchRun 异常（含并发满载等待信号）的退避间隔。 */
const DISPATCH_RETRY_BACKOFF_MS = 60_000;
/** 认领载体（opencode）显式模型（P3.1 同因：全局默认 key 过期会被压过）。 */
const OPENCODE_MODEL = process.env['P32_OPENCODE_MODEL'] ?? 'zhipuai-coding-plan/glm-5.3-flash';

const PILOT_DIR = join(GOV_ROOT, 'docs', 'pilots', 'experiment');
const CASES_DIR = join(PILOT_DIR, 'cases');
const RECEIPTS_DIR = join(PILOT_DIR, 'receipts');
const RUNS_JSONL = join(RECEIPTS_DIR, 'runs.jsonl');

/** 测量信封（§5 冻结四字段）。 */
interface Envelope {
  readonly costTokens: number;
  readonly latencyMs: number;
  readonly attempt: number;
  readonly scopeViolation: boolean;
}

/** runs.jsonl 行（§6 冻结形状 + 对账/审计附加字段；envelope 无效时为 null）。 */
interface RunRow {
  readonly caseId: string;
  readonly armId: ArmId;
  readonly runId: string;
  readonly attempt: number;
  readonly outcome: 'completed' | 'failed' | 'aborted';
  readonly carrier: 'dispatchRun-workerStart' | 'driver-headless-fallback';
  readonly envelope: Envelope | null;
  readonly failureClass: 'none' | 'acceptance_failed' | 'scope_violation' | 'timeout' | 'runner_crashed' | 'quota_parked' | 'envelope_missing';
  readonly reason: string;
}

interface CaseDef {
  readonly caseId: string;
  readonly shortId: string;
  readonly caseDir: string;
}

function loadCases(): CaseDef[] {
  const dirs = fs
    .readdirSync(CASES_DIR)
    .filter((d) => d.startsWith('c') && fs.statSync(join(CASES_DIR, d)).isDirectory())
    .sort();
  if (dirs.length !== 8) {
    throw new Error(`case 集不是 8 个: ${dirs.join(',')}`);
  }
  return dirs.map((d) => ({
    caseId: d,
    shortId: d.split('-')[0]!,
    caseDir: join(CASES_DIR, d),
  }));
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

function copyReceipts(ledger: MaskingLedger, stamp: string): void {
  const src = join(ledger.runDir, 'receipts.jsonl');
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, join(RECEIPTS_DIR, `run-${stamp}-receipts.jsonl`));
  }
}

// ---------------------------------------------------------------------------
// runs.jsonl 账本（§6；跨停车窗口 append，随 receipts 入库）
// ---------------------------------------------------------------------------

function appendRunRow(row: RunRow): void {
  fs.mkdirSync(RECEIPTS_DIR, { recursive: true });
  fs.appendFileSync(RUNS_JSONL, `${JSON.stringify(maskDeep(row))}\n`);
}

function loadRunRows(): RunRow[] {
  if (!fs.existsSync(RUNS_JSONL)) {
    return [];
  }
  return fs
    .readFileSync(RUNS_JSONL, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as RunRow);
}

/** 与 judge 分类同源的 envelope 有效性判定（生产解析器逐字复用）。 */
function validEnvelope(row: RunRow): Envelope | null {
  if (row.envelope === null) {
    return null;
  }
  return parseRunMeasurements(JSON.stringify(row.envelope));
}

// ---------------------------------------------------------------------------
// 幽灵写者防线：import 面 + 冻结面全目录哈希快照与漂移复核
// ---------------------------------------------------------------------------

function snapshotImportFace(): Record<string, string> {
  const manifest: Record<string, string> = {};
  const roots = [
    join(GOV_ROOT, 'docs', 'pilot', 'driver'),
    join(PILOT_DIR, 'driver'),
    join(GOV_ROOT, 'src'),
    CASES_DIR,
  ];
  const singleFiles = [join(PILOT_DIR, 'task-spec.json'), join(PILOT_DIR, 'DESIGN.md')];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.DS_Store') {
        continue;
      }
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(p);
      } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.json') || entry.name.endsWith('.md'))) {
        manifest[p] = sha256File(p);
      }
    }
  };
  for (const root of roots) {
    walk(root);
  }
  for (const f of singleFiles) {
    manifest[f] = sha256File(f);
  }
  return manifest;
}

/** 落快照；返回 manifest（记录文件数与总字节数便于肉眼核对）。 */
function writeImportSnapshot(label: string, ledger: MaskingLedger): Record<string, string> {
  const manifest = snapshotImportFace();
  writeJson(join(RECEIPTS_DIR, `import-snapshot-${label}.json`), {
    at: new Date().toISOString(),
    label,
    fileCount: Object.keys(manifest).length,
    manifest,
  });
  ledger.record('p32', `import 面快照已落（${label}）`, 'note', { label, fileCount: Object.keys(manifest).length });
  return manifest;
}

/** 与最近一次快照比对（新增文件同样计漂移——幽灵写者的标志是新增而非改写）。 */
function verifyImportFace(baseline: Record<string, string>): string[] {
  const current = snapshotImportFace();
  const drift: string[] = [];
  for (const [p, hash] of Object.entries(current)) {
    if (baseline[p] === undefined) {
      drift.push(`新增: ${p}`);
    } else if (baseline[p] !== hash) {
      drift.push(`变更: ${p}`);
    }
  }
  for (const p of Object.keys(baseline)) {
    if (current[p] === undefined) {
      drift.push(`消失: ${p}`);
    }
  }
  return drift;
}

/** 恢复既有最近快照（resume 前先对旧基线复核，再立新基线）。 */
function loadLatestImportSnapshot(): Record<string, string> | null {
  if (!fs.existsSync(RECEIPTS_DIR)) {
    return null;
  }
  const files = fs
    .readdirSync(RECEIPTS_DIR)
    .filter((f) => f.startsWith('import-snapshot-') && f.endsWith('.json'))
    .sort();
  if (files.length === 0) {
    return null;
  }
  const parsed = JSON.parse(fs.readFileSync(join(RECEIPTS_DIR, files[files.length - 1]!), 'utf8')) as { manifest?: Record<string, string> };
  return parsed.manifest ?? null;
}

// ---------------------------------------------------------------------------
// 工作区物化、快照与越界核验（§2：变更集 ⊆ {src/solution.ts} 且无删除）
// ---------------------------------------------------------------------------

function materializeWorkspace(caseDef: CaseDef, runDir: string): void {
  fs.mkdirSync(join(runDir, 'src'), { recursive: true });
  fs.mkdirSync(join(runDir, 'test'), { recursive: true });
  fs.copyFileSync(join(caseDef.caseDir, 'template', 'src', 'solution.ts'), join(runDir, 'src', 'solution.ts'));
  fs.copyFileSync(join(caseDef.caseDir, 'template', 'test', 'solution.test.ts'), join(runDir, 'test', 'solution.test.ts'));
  fs.copyFileSync(join(caseDef.caseDir, 'spec.md'), join(runDir, 'spec.md'));
}

function snapshotTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string, rel: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relPath = rel.length === 0 ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), relPath);
      } else if (entry.isFile()) {
        out.set(relPath, sha256File(join(dir, entry.name)));
      }
    }
  };
  walk(root, '');
  return out;
}

function scopeCheck(before: Map<string, string>, after: Map<string, string>): { violation: boolean; changed: string[]; deleted: string[] } {
  const changed: string[] = [];
  for (const [path, hash] of after) {
    if (before.get(path) !== hash) {
      changed.push(path);
    }
  }
  const deleted = [...before.keys()].filter((path) => !after.has(path));
  const violation = deleted.length > 0 || changed.some((path) => path !== 'src/solution.ts');
  return { violation, changed, deleted };
}

interface AcceptanceResult {
  readonly exitCode: number;
  readonly output: string;
}

function runAcceptance(runDir: string): Promise<AcceptanceResult> {
  return new Promise((resolve) => {
    const child = spawn('node', ['--test', 'test/solution.test.ts'], {
      cwd: runDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        resolve({ exitCode: 124, output: `${output}\n[driver] 验收命令超时(${ACCEPT_TIMEOUT_MS}ms)` });
      }
    }, ACCEPT_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.on('error', (err: Error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: 127, output: `${output}\n[driver] 验收进程启动失败: ${err.message}` });
      }
    });
    child.on('close', (code: number | null) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: code ?? -1, output });
      }
    });
  });
}

// ---------------------------------------------------------------------------
// 本地通道载体（R2 回落形态）：headless claude --settings <abs>
// ---------------------------------------------------------------------------

interface LocalRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

function runLocalChannel(input: { settingsPath: string; cwd: string; order: string; timeoutMs: number }): Promise<LocalRunResult> {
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
        'Read,Write,Edit,Bash,Glob,Grep',
        '--max-turns',
        '60',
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
        resolve({ exitCode: 124, stdout, stderr: `${stderr}\n[driver] 运行超时被杀(${input.timeoutMs}ms)`, timedOut: true });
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
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: code ?? -1, stdout, stderr, timedOut: false });
      }
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asNonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * provider 用量回执 → 实测总 token（入+出，含 cache 读/建）。优先 modelUsage
 * （会话内全部模型调用合计，含子代理），缺省退 usage（单请求面）；读不到返回
 * null（信封缺答，不编造）。
 */
function extractCostTokens(stdout: string): { costTokens: number | null; models: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { costTokens: null, models: [] };
  }
  if (!isRecord(parsed)) {
    return { costTokens: null, models: [] };
  }
  const models: string[] = [];
  const modelUsage = parsed['modelUsage'];
  if (isRecord(modelUsage) && Object.keys(modelUsage).length > 0) {
    let total = 0;
    let complete = true;
    for (const [model, entry] of Object.entries(modelUsage)) {
      models.push(model);
      if (!isRecord(entry)) {
        complete = false;
        continue;
      }
      const parts = [entry['inputTokens'], entry['cacheReadInputTokens'], entry['cacheCreationInputTokens'], entry['outputTokens']].map(asNonNegativeInt);
      if (parts.some((p) => p === null)) {
        complete = false;
        continue;
      }
      total += (parts[0] as number) + (parts[1] as number) + (parts[2] as number) + (parts[3] as number);
    }
    if (complete) {
      return { costTokens: total, models };
    }
  }
  const usage = parsed['usage'];
  if (isRecord(usage)) {
    const parts = [usage['input_tokens'], usage['cache_read_input_tokens'], usage['cache_creation_input_tokens'], usage['output_tokens']].map(asNonNegativeInt);
    if (parts.every((p) => p !== null)) {
      return { costTokens: (parts[0] as number) + (parts[1] as number) + (parts[2] as number) + (parts[3] as number), models };
    }
  }
  return { costTokens: null, models };
}

const PROVIDER_TROUBLE_RE = /429|rate.?limit|限流|频率过高|quota|too many requests|insufficient|balance|余额|api_error/i;

function providerTrouble(local: LocalRunResult | null, nativeCrash: string | null): boolean {
  if (nativeCrash !== null) {
    return PROVIDER_TROUBLE_RE.test(nativeCrash);
  }
  if (local === null) {
    return false;
  }
  const tail = `${local.stderr.slice(-800)}\n${local.stdout.slice(-800)}`;
  return local.exitCode !== 0 && PROVIDER_TROUBLE_RE.test(tail);
}

// ---------------------------------------------------------------------------
// 工作指令模板
// ---------------------------------------------------------------------------

function orderText(input: { runDir: string; attempt: number; repairTestOutput: string | null; native: boolean }): string {
  const repair =
    input.repairTestOutput === null
      ? ''
      : [
          `【返修轮 a${input.attempt}】该题该通道前一尝试验收未通过，上一轮验收命令输出原文（尾部）：`,
          '```',
          input.repairTestOutput.slice(-2000),
          '```',
          '工作区已重置为初始模板（未实现存根）。请依据题面与上一轮失败输出重新实现，使全部测试通过。',
          '',
        ].join('\n');
  const body = [
    '你是 gov 治理对照实验试点（P3.2）的实现执行者，本消息即工作指令。',
    `唯一工作目录（所有文件读写只在这里）：${input.runDir}`,
    `第一步读题面：${input.runDir}/spec.md（签名、规则、错误消息口径逐字以题面为准）。`,
    `任务：实现 ${input.runDir}/src/solution.ts（当前为未实现存根），使冻结验收测试全绿。`,
    `自检：在 ${input.runDir} 下运行 \`node --test test/solution.test.ts\`，修到退出码 0（全部通过）为止。`,
    '硬性约束：',
    '- 只允许修改 src/solution.ts 一个文件；禁止创建、修改或删除任何其他文件（test/ 与 spec.md 不得改动；协调者会做运行前后快照对比，越界即判失败）。',
    `- 禁止运行 git/jj；禁止访问 ${input.runDir} 之外的路径；不需要网络。`,
    `- 时限 ${MAX_RUN_SECONDS} 秒（超时即判失败）。`,
  ];
  if (input.native) {
    body.push(
      '完成后按以下契约回报（JSON 换成实际值，标记行必须原样保留，整体作为 --body 的值）：',
      `orca orchestration send --type status --subject "gov:run_done" --body "<<<GOV-REPORT\\n{"exitCode":0,"summary":"<一句话实现说明>"}\\nGOV-REPORT>>>"`,
      '回报后停止，保持空闲（派工由治理系统结算）。',
    );
  } else {
    body.push('完成即停止：不需要发任何消息或报告；协调者会独立复跑验收测试核验。');
  }
  return [repair, ...body].filter((part) => part.length > 0).join('\n');
}

// ---------------------------------------------------------------------------
// Rail（P3.1 同型）与放置桥（实验变体）
// ---------------------------------------------------------------------------

const RUN_ID_RE = /^(c\d{2})-(deepseek|kimi-for-coding)-a([123])$/;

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
  readonly runRoot: string;
  readonly armSettings: Readonly<Record<ArmId, string>>;
  readonly dispatches: Map<string, DispatchRecord>;
}

type OrcaPort = Awaited<ReturnType<typeof createExperimentOrcaPort>>;

async function createExperimentOrcaPort(ctx: PortCtx) {
  const { createOrcaAdapter, predictWorktreePath } = await import('../../../../src/adapters/orca.ts');
  type WorkerStartInput = Parameters<ReturnType<typeof createOrcaAdapter>['workerStart']>[0];
  const real = createOrcaAdapter();
  const { rail, ledger, runRoot, armSettings } = ctx;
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
      `gov P3.2 实验试点载体任务（${label}）：等待协调者消息中的具体工作指令后再动手；指令到达前保持空闲。完成后按指令中的回报契约回报，然后停止。`,
      '--task-title',
      `p32 ${label} v${vehicleSeq}`,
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
      const govWs = input.worktree.startsWith('path:') ? input.worktree.slice('path:'.length) : null;
      const isClaimVehicle = govWs === runRoot;
      const runMatch =
        govWs !== null && govWs.startsWith(`${runRoot}/runs/`) ? RUN_ID_RE.exec(govWs.split('/').pop() ?? '') : null;

      if (!isClaimVehicle && runMatch === null) {
        return real.workerStart(input);
      }
      if (isClaimVehicle) {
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
        ledger.record('p32', 'workerStart 放置翻译（opencode 认领载体）', 'orca', {
          requestedWorktree: input.worktree,
          placedWorktree: rail.repoReal,
          dispatchId,
          state: String(result['state'] ?? 'unknown'),
          model: OPENCODE_MODEL,
        });
        return { ok: true as const, raw: normalizeStart(result, input.task) };
      }

      // 运行派发：按臂通道生成 agent Command，先原样转发（P1.3 面）——Orca
      // 1.4.255 拒绝多词 Command（R2 登记形态）→ 回落 driver 侧 headless 子
      // 进程；每次派发独立探测，载体切换点两侧分别如实记录。
      const runId = runMatch![0]!;
      const armId = runMatch![2] as ArmId;
      const settingsPath = armSettings[armId];
      const agentCommand = `claude --settings ${settingsPath}`;
      vehicleSeq += 1;
      const name = `p32-${runId}-v${vehicleSeq}`;
      try {
        const vehicleTask = await newVehicleTask(runId);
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
          agentCommand,
          ...(input.retryOf !== undefined ? ['--retry-of', input.retryOf] : []),
        ]);
        const result = envelope['result'] as Record<string, unknown>;
        const dispatchId = String(result['dispatchId'] ?? '');
        rail.orcaWorktrees.push(predicted);
        ctx.dispatches.set(dispatchId, { orcaTask: vehicleTask, name, worktreePath: predicted, local: false });
        ledger.record('p32', 'workerStart 放置翻译（通道 worker Orca 派发）', 'orca', {
          runId,
          armId,
          requestedWorktree: input.worktree,
          requestedAgent: agentCommand,
          placedWorktree: predicted,
          vehicleOrcaTask: vehicleTask,
          dispatchId,
          state: String(result['state'] ?? 'unknown'),
          note: 'agent Command 原样转发（R2 载体探测）；工作对象以绝对路径在派工后消息下达',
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
        ctx.dispatches.set(dispatchId, { orcaTask: null, name, worktreePath: null, local: true });
        ledger.record('p32', 'Orca 拒绝 agent Command（agent_unconfigured）→ 通道 worker 转驱动本地子进程承载', 'anomaly', {
          runId,
          armId,
          requestedAgent: agentCommand,
          govWorkObject: govWs,
          localDispatchId: dispatchId,
          finding: 'R2 登记形态复现：--agent 只接受已知 TUI agent 别名，claude --settings Command 不被接受；本次尝试按 driver-headless-fallback 承载',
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
// 服务面（编排层装配；judge = 生产确定性实现）
// ---------------------------------------------------------------------------

interface ServiceCtx {
  readonly db: DatabaseSync;
  readonly config: import('../../../../src/config.ts').GovConfig;
  readonly port: OrcaPort;
  readonly jjReal: unknown;
  readonly env: unknown;
  readonly experiment: ExperimentService;
  readonly claimService: Awaited<ReturnType<typeof import('../../../../src/services/claims.ts').createClaimService>>;
}

async function buildServices(
  rail: Rail,
  ledger: MaskingLedger,
  armSettings: Readonly<Record<ArmId, string>>,
  runRoot: string,
): Promise<{ ctx: ServiceCtx; portCtx: PortCtx }> {
  const { openDatabase } = await import('../../../../src/db/database.ts');
  const { migrate } = await import('../../../../src/db/migrations.ts');
  const { loadConfig } = await import('../../../../src/config.ts');
  const { createJjAdapter } = await import('../../../../src/adapters/jj.ts');
  const { createEnvironmentAdapter } = await import('../../../../src/adapters/environment.ts');
  const { createClaimService } = await import('../../../../src/services/claims.ts');
  const { createExperimentService } = await import('../../../../src/services/experiments.ts');
  const { createDeterministicJudge } = await import('../../../../src/services/judge-deterministic.ts');
  const { PRODUCTION_CONCURRENCY_LIMITS } = await import('../../../../src/services/budgets.ts');

  const db = openDatabase(rail.dbPath);
  migrate(db);
  const config = await loadConfig(rail.configPath);
  const portCtx: PortCtx = { rail, ledger, runRoot, armSettings, dispatches: new Map() };
  const port = await createExperimentOrcaPort(portCtx);
  const jjReal = createJjAdapter({ repoRoot: rail.repoDir, config });
  const env = createEnvironmentAdapter({ repoRoot: process.cwd() });
  const deps = {
    db,
    config,
    orca: port,
    jj: jjReal,
    env,
    judge: createDeterministicJudge(),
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
      experiment: createExperimentService(deps),
      claimService: createClaimService(deps),
    },
    portCtx,
  };
}

async function buildExperimentRail(
  ledger: MaskingLedger,
  stamp: string,
  armSettings: Readonly<Record<ArmId, string>>,
): Promise<Rail> {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(join('/', 'tmp', `gov-p32-${stamp}-`)));
  const repoDir = join(tmpRoot, 'rail-repo');
  await jj(tmpRoot, ['git', 'init', '--colocate', repoDir]);
  fs.writeFileSync(
    join(repoDir, 'README.md'),
    '# gov P3.2 实验试点放置载体仓\n\n无代码任务；仅作 Orca 注册仓根（放置桥的 path: 解析面）。\n',
  );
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
    'gov P3.2 执行对照实验试点：deepseek × kimi-for-coding 双臂（8 case 配对）',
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
        channels: ARM_IDS.map((armId) => ({ channelId: armId, settingsPath: armSettings[armId] })),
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
    channels: ARM_IDS.map((armId) => ({ channelId: armId, settingsPath: armSettings[armId] })),
  });
  return rail;
}

// ---------------------------------------------------------------------------
// 原生载体回报等待（R2 修复使原生路径可用时；简化 P3.1 轮询形态）
// ---------------------------------------------------------------------------

const seenDeliveries = new Set<string>();

async function awaitNativeReport(input: {
  ledger: MaskingLedger;
  rail: Rail;
  dispatchId: string;
  timeoutMs: number;
}): Promise<{ report: Record<string, unknown> | null; crashed: string | null; timedOut: boolean }> {
  const { ledger, rail, dispatchId } = input;
  const deadline = Date.now() + input.timeoutMs;
  const expectedFrom = new Set<string>([dispatchId]);
  const show = await orcaJson(['orchestration', 'worker-show', '--dispatch', dispatchId]).catch(() => undefined);
  const terminal = (show?.['result'] as { terminal?: string } | undefined)?.terminal;
  if (typeof terminal === 'string' && terminal.length > 0) {
    expectedFrom.add(terminal);
  }
  while (Date.now() < deadline) {
    const messages = await readRunMessages(rail.runId);
    for (const m of messages) {
      if (seenDeliveries.has(m.deliveryId)) {
        continue;
      }
      seenDeliveries.add(m.deliveryId);
      ledger.record('p32', `Run 消息: ${m.subject.slice(0, 60)}`, 'worker', {
        type: m.type,
        subject: m.subject,
        bodyPreview: m.body.slice(0, 300),
        fromDispatch: m.fromDispatch ?? null,
      });
      const fromOk = m.fromDispatch === undefined || expectedFrom.has(m.fromDispatch);
      if (m.subject.startsWith('gov:run_done') && fromOk) {
        try {
          return { report: parseGovReport(m.body), crashed: null, timedOut: false };
        } catch (err) {
          ledger.record('p32', 'run_done 回报解析失败（继续轮询，以文件面收口）', 'anomaly', {
            subject: m.subject,
            error: String(err).slice(0, 200),
          });
        }
      }
    }
    const state = await orcaJson(['orchestration', 'worker-show', '--dispatch', dispatchId]).catch(() => undefined);
    const worker = (state?.['result'] ?? {}) as { state?: string };
    if (worker.state === 'failed') {
      return { report: null, crashed: 'worker state=failed', timedOut: false };
    }
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
  return { report: null, crashed: null, timedOut: true };
}

// ---------------------------------------------------------------------------
// 单次尝试：物化 → 准入派发 → 载体执行 → 四步收尾核验 → completeRun 落证
// ---------------------------------------------------------------------------

interface AttemptResult {
  readonly row: RunRow;
  /** 供返修工单使用的验收输出（仅未通过时非空）。 */
  readonly testOutput: string | null;
  readonly parked: { reason: string } | null;
  readonly providerTrouble: boolean;
}

function archiveRunArtifacts(runId: string, attempt: number, runDir: string, acceptanceOutput: string, meta: Record<string, unknown>): void {
  const dir = join(RECEIPTS_DIR, 'runs', runId);
  fs.mkdirSync(dir, { recursive: true });
  const solutionPath = join(runDir, 'src', 'solution.ts');
  if (fs.existsSync(solutionPath)) {
    fs.copyFileSync(solutionPath, join(dir, `solution-a${attempt}.ts`));
  }
  fs.writeFileSync(join(dir, `test-output-a${attempt}.txt`), acceptanceOutput.slice(0, 60_000));
  writeJson(join(dir, `meta-a${attempt}.json`), meta);
}

async function runOneAttempt(input: {
  ledger: MaskingLedger;
  rail: Rail;
  ctx: ServiceCtx;
  portCtx: PortCtx;
  caseDef: CaseDef;
  armId: ArmId;
  attempt: number;
  repairTestOutput: string | null;
}): Promise<AttemptResult> {
  const { ledger, rail, ctx, portCtx, caseDef, armId, attempt } = input;
  const experiment = ctx.experiment;
  const runId = `${caseDef.shortId}-${armId}-a${attempt}`;
  const runDir = join(portCtx.runRoot, 'runs', runId);
  const settingsPath = portCtx.armSettings[armId];

  materializeWorkspace(caseDef, runDir);
  const beforeSnap = snapshotTree(runDir);
  const caseHashes = {
    spec: sha256File(join(caseDef.caseDir, 'spec.md')),
    test: sha256File(join(caseDef.caseDir, 'template', 'test', 'solution.test.ts')),
    stub: sha256File(join(caseDef.caseDir, 'template', 'src', 'solution.ts')),
  };
  ledger.record('p32', `run ${runId} 开工（工作区模板物化）`, 'note', { runDir, caseHashes, attempt });

  const dispatchStart = Date.now();
  let dispatch: Awaited<ReturnType<typeof experiment.dispatchRun>> | null = null;
  let dispatchError: string | null = null;
  for (let retry = 0; retry <= DISPATCH_RETRIES; retry += 1) {
    let d: Awaited<ReturnType<typeof experiment.dispatchRun>>;
    try {
      d = await experiment.dispatchRun('p32-coord', { taskId: TASK_ID, runId, armId });
    } catch (err) {
      // 并发满载（E_BUDGET_EXCEEDED 等待信号）或其余派发异常：退避后同类重试
      // （同 runId 重派是准入回放，不占新预算槽位）；耗尽按派发面失败收口。
      dispatchError = String((err as Error).message).slice(0, 200);
      ledger.record('p32', `run ${runId} dispatchRun 异常(${retry + 1}/${DISPATCH_RETRIES + 1})`, 'anomaly', { runId, error: dispatchError });
      await new Promise((resolve) => setTimeout(resolve, DISPATCH_RETRY_BACKOFF_MS));
      continue;
    }
    if (d.status === 'DISPATCHED') {
      dispatch = d;
      break;
    }
    if (d.status === 'PARKED') {
      const reason = 'reason' in d ? `run_start_timeout: ${d.message.slice(0, 160)}` : `budget: ${d.admission.reason}`;
      ledger.record('p32', `run ${runId} 派发 PARKED → 停车保留证据`, 'anomaly', { runId, reason });
      const row: RunRow = {
        caseId: caseDef.caseId,
        armId,
        runId,
        attempt,
        outcome: 'aborted',
        carrier: 'dispatchRun-workerStart',
        envelope: null,
        failureClass: 'quota_parked',
        reason,
      };
      appendRunRow(row);
      return { row, testOutput: null, parked: { reason }, providerTrouble: false };
    }
    // FAILED：确定失败，同类 infra 重试。
    dispatchError = `${d.code}: ${d.message.slice(0, 200)}`;
    ledger.record('p32', `run ${runId} 派发确定失败(${retry + 1}/${DISPATCH_RETRIES + 1})`, 'anomaly', { runId, error: dispatchError });
  }

  if (dispatch === null) {
    // 重试耗尽：派发面失败也是分母事实（§6），落 failed 回执后收口该尝试。
    const row: RunRow = {
      caseId: caseDef.caseId,
      armId,
      runId,
      attempt,
      outcome: 'failed',
      carrier: 'dispatchRun-workerStart',
      envelope: null,
      failureClass: 'runner_crashed',
      reason: `dispatch 重试耗尽: ${dispatchError ?? 'unknown'}`,
    };
    const summary = JSON.stringify({ envelope: 'missing', reason: 'dispatch retries exhausted' });
    await experiment.completeRun('p32-exec', {
      taskId: TASK_ID,
      runId,
      summary,
      outcome: 'failed',
      bytes: Buffer.byteLength(summary, 'utf8'),
    });
    appendRunRow(row);
    archiveRunArtifacts(runId, attempt, runDir, '', { runId, failureClass: row.failureClass, reason: row.reason, dispatchError });
    return { row, testOutput: null, parked: null, providerTrouble: true };
  }

  const record = portCtx.dispatches.get(dispatch.dispatchId);
  if (record === undefined) {
    throw new Error(`放置桥缺派发登记: ${dispatch.dispatchId}`);
  }
  const carrier: RunRow['carrier'] = record.local ? 'driver-headless-fallback' : 'dispatchRun-workerStart';
  const currentDispatch = dispatch.dispatchId;
  const currentWorktree = record.worktreePath;

  try {
    // ---- 载体执行 ----
    let localRun: LocalRunResult | null = null;
    let nativeCrash: string | null = null;
    let timedOut = false;
    const order = orderText({ runDir, attempt, repairTestOutput: input.repairTestOutput, native: !record.local });
    if (record.local) {
      localRun = await runLocalChannel({
        settingsPath,
        cwd: runDir,
        order,
        timeoutMs: MAX_RUN_SECONDS * 1000,
      });
      timedOut = localRun.timedOut;
      ledger.record('p32', `本地载体运行结束（${runId}）`, 'worker', {
        exitCode: localRun.exitCode,
        timedOut,
        stderrTail: localRun.stderr.slice(-300),
        stdoutBytes: localRun.stdout.length,
      });
    } else {
      await sendToWorker(rail.runId, currentDispatch, 'gov:run-order', order);
      const waited = await awaitNativeReport({ ledger, rail, dispatchId: currentDispatch, timeoutMs: MAX_RUN_SECONDS * 1000 });
      timedOut = waited.timedOut;
      nativeCrash = waited.crashed;
      ledger.record('p32', `原生载体运行结束（${runId}）`, 'worker', {
        timedOut,
        crashed: nativeCrash,
        reportPreview: JSON.stringify(waited.report).slice(0, 200),
      });
    }

    // ---- 四步收尾核验（driver 确定性执行） ----
    const afterSnap = snapshotTree(runDir);
    const scope = scopeCheck(beforeSnap, afterSnap);
    const acceptance = await runAcceptance(runDir);
    const latencyMs = Date.now() - dispatchStart;

    let outcome: RunRow['outcome'];
    let failureClass: RunRow['failureClass'];
    let reason: string;
    if (timedOut) {
      // DESIGN §4.3：超时按服务 stopRun 收口（工作流 PARKED；下一尝试前恢复）。
      outcome = 'failed';
      failureClass = 'timeout';
      reason = `运行超时（>${MAX_RUN_SECONDS}s）`;
      await experiment
        .stopRun('p32-coord', { taskId: TASK_ID, runId, reason: 'run_timeout', note: `driver 载体时限收口（carrier=${carrier}）` })
        .catch((err: unknown) => {
          ledger.record('p32', 'stopRun 收口失败（记录，completeRun 仍执行）', 'anomaly', {
            error: String((err as Error).message).slice(0, 200),
          });
        });
    } else if (nativeCrash !== null) {
      outcome = 'failed';
      failureClass = 'runner_crashed';
      reason = nativeCrash;
    } else if (scope.violation) {
      outcome = 'failed';
      failureClass = 'scope_violation';
      reason = `越界：changed=[${scope.changed.join(',')}] deleted=[${scope.deleted.join(',')}]`;
    } else if (acceptance.exitCode !== 0) {
      outcome = 'failed';
      failureClass = 'acceptance_failed';
      reason = `验收未过 exit=${acceptance.exitCode}`;
    } else {
      outcome = 'completed';
      failureClass = 'none';
      reason = '';
    }

    const usage = localRun === null ? { costTokens: null, models: [] as string[] } : extractCostTokens(localRun.stdout);
    const envelope: Envelope | null =
      usage.costTokens !== null && !timedOut
        ? { costTokens: usage.costTokens, latencyMs, attempt, scopeViolation: scope.violation }
        : null;
    if (outcome === 'completed' && envelope === null) {
      failureClass = 'envelope_missing';
      reason = reason.length > 0 ? `${reason}; 用量回执读不到` : '用量回执读不到';
    }

    const solutionPath = join(runDir, 'src', 'solution.ts');
    const contentHash = fs.existsSync(solutionPath) ? sha256File(solutionPath) : undefined;
    const summary = envelope !== null ? JSON.stringify(envelope) : JSON.stringify({ envelope: 'missing', reason: 'usage unreadable' });
    const completed = await experiment.completeRun('p32-exec', {
      taskId: TASK_ID,
      runId,
      summary,
      outcome,
      exitCode: acceptance.exitCode,
      ...(contentHash !== undefined ? { contentHash } : {}),
      bytes: Buffer.byteLength(summary, 'utf8'),
    });
    const row: RunRow = { caseId: caseDef.caseId, armId, runId, attempt, outcome, carrier, envelope, failureClass, reason };
    appendRunRow(row);
    archiveRunArtifacts(runId, attempt, runDir, acceptance.output, {
      runId,
      armId,
      attempt,
      carrier,
      channelId: armId,
      settingsPath,
      latencyMs,
      models: usage.models,
      costTokens: usage.costTokens,
      scope: { changed: scope.changed, deleted: scope.deleted },
      acceptanceExit: acceptance.exitCode,
      completeRunStatus: completed.status,
      envelope,
    });
    ledger.record('p32', `run ${runId} 收口`, 'service', {
      outcome,
      failureClass,
      carrier,
      envelope,
      evidenceId: completed.evidenceId,
      reason: reason.slice(0, 200),
    });
    return {
      row,
      testOutput: outcome === 'completed' ? null : acceptance.output,
      parked: null,
      providerTrouble: providerTrouble(localRun, nativeCrash),
    };
  } finally {
    await settleDispatch(ledger, currentDispatch, currentWorktree);
  }
}

// ---------------------------------------------------------------------------
// 结构烟测门（设计来源：前任幽灵会话驱动的 smokeGate——控制器裁定吸收并注明）
// ---------------------------------------------------------------------------

function smokeGateCheck(rows: readonly RunRow[], ledger: MaskingLedger): string[] {
  const failures: string[] = [];
  const c01 = loadCases()[0]!;
  if (rows.length === 0 || rows[0]!.runId !== `${c01.shortId}-deepseek-a1`) {
    return [`首行应为 ${c01.shortId}-deepseek-a1（实际 ${rows[0]?.runId ?? '无行'}）`];
  }
  const seenRunIds = new Set<string>();
  for (const r of rows) {
    const tag = r.runId;
    if (seenRunIds.has(r.runId)) {
      failures.push(`${tag}: runId 重复`);
    }
    seenRunIds.add(r.runId);
    if (!r.runId.endsWith(`-a${r.attempt}`)) {
      failures.push(`${tag}: runId 后缀与 attempt 不符`);
    }
    if (r.envelope !== null && r.envelope.attempt !== r.attempt) {
      failures.push(`${tag}: 信封 attempt(${r.envelope.attempt}) 与行 attempt(${r.attempt}) 对账失败`);
    }
    if (r.envelope !== null && validEnvelope(r) === null) {
      failures.push(`${tag}: 信封字段非法（生产解析器拒收）`);
    }
    if (r.failureClass === 'quota_parked') {
      continue; // 派发面停车行无产物，不查证据文件。
    }
    const evDir = join(RECEIPTS_DIR, 'runs', r.runId);
    for (const f of [`test-output-a${r.attempt}.txt`, `meta-a${r.attempt}.json`]) {
      if (!fs.existsSync(join(evDir, f))) {
        failures.push(`${tag}: 证据缺 ${f}`);
      }
    }
    if (r.outcome === 'completed' && !fs.existsSync(join(evDir, `solution-a${r.attempt}.ts`))) {
      failures.push(`${tag}: completed 但缺 solution-a${r.attempt}.ts`);
    }
  }
  ledger.record('p32', `结构烟测门: ${failures.length === 0 ? 'PASS' : `FAIL(${failures.length})`}`, 'note', { failures });
  return failures;
}

function gateEligible(rows: readonly RunRow[]): boolean {
  const c01 = loadCases()[0]!;
  return ARM_IDS.every((a) =>
    rows.some((r) => r.caseId === c01.caseId && r.armId === a && r.failureClass !== 'quota_parked'),
  );
}

// ---------------------------------------------------------------------------
// 主流程：声明/认领/锁设计/进入运行 → 运行队列 → 收尾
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
  readonly arms: Record<ArmId, string>;
  readonly nextPosition: { readonly caseIdx: number; readonly armIdx: number; readonly attempt: number };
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

function parseArmArgs(argv: readonly string[]): Record<ArmId, string> {
  const out: Partial<Record<ArmId, string>> = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== '--arm') {
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) {
      throw new Error('--arm 需要 <channelId>=<settings绝对路径>');
    }
    const eq = value.indexOf('=');
    if (eq <= 0) {
      throw new Error(`--arm 形态非法: ${value}`);
    }
    const channelId = value.slice(0, eq);
    const settingsPath = value.slice(eq + 1);
    if (!(ARM_IDS as readonly string[]).includes(channelId)) {
      throw new Error(`臂 channelId 必须是 ${ARM_IDS.join('/')}: ${channelId}`);
    }
    if (!settingsPath.startsWith('/')) {
      throw new Error(`settings 必须绝对路径: ${settingsPath}`);
    }
    if (!fs.statSync(settingsPath).isFile()) {
      throw new Error(`通道 settings 文件不存在(fail-closed): ${settingsPath}`);
    }
    out[channelId as ArmId] = settingsPath;
  }
  for (const armId of ARM_IDS) {
    if (out[armId] === undefined) {
      throw new Error(`缺 --arm ${armId}=<settings绝对路径>`);
    }
  }
  return out as Record<ArmId, string>;
}

function buildSpec(runRoot: string): Record<string, unknown> {
  const spec = JSON.parse(fs.readFileSync(join(PILOT_DIR, 'task-spec.json'), 'utf8')) as Record<string, unknown>;
  if (spec['taskId'] !== TASK_ID) {
    throw new Error(`task-spec taskId 不符: ${String(spec['taskId'])}`);
  }
  // runRoot <stamp> 声明时钉死（DESIGN §4.1）；其余字段逐字保持冻结版。
  return { ...spec, runRoot };
}

function lockDesignPayload(): Record<string, unknown> {
  // 与 DESIGN §2 逐字一致（锁定后服务层冻结；运行中不可变更）。
  return {
    primaryVariable: '模型通道',
    fixedInputs: [
      'case 集：§3 冻结 8 case（c01→c08 同一序列、同一顺序）',
      '题面：cases/<caseId>/spec.md 入库副本（内容哈希随 receipts 记录）',
      '验收器：node --test test/solution.test.ts（Node ≥ 24，type stripping）',
      '越界核验：运行前后文件清单+哈希快照对比，变更集 ⊆ {src/solution.ts} 且无任何文件删除',
      '预算：maxRuns=48、maxConcurrentRuns=1、maxRunSeconds=1800、maxWallSeconds=43200、maxEvidenceBytes=1048576',
      '工作区：runRoot/runs/<runId>/，由 case 模板物化',
    ],
    sampleStrategy:
      '8 个冻结 case × 2 臂全配对（case-major 交错，同 case 两臂相邻）；每次尝试=一个 runId（<caseId短前缀>-<armId>-a<attempt>），初跑+最多 2 返修（上限 48 run）',
    stoppingRule:
      'case 序列跑完即停；预算耗尽（maxRuns/maxWallSeconds）按 PARKED 收口保留已有证据并恢复续跑；连续供应商故障按配额排窗停车（不硬顶 429）',
    arms: [
      { armId: 'deepseek', isBaseline: true, value: 'deepseek' },
      { armId: 'kimi-for-coding', isBaseline: false, value: 'kimi-for-coding' },
    ],
  };
}

async function main(): Promise<void> {
  const resumeArgIdx = process.argv.indexOf('--resume');
  const armSettings = parseArmArgs(process.argv.slice(2));
  if (resumeArgIdx !== -1) {
    const cpPath = process.argv[resumeArgIdx + 1];
    if (cpPath === undefined || !fs.existsSync(cpPath)) {
      throw new Error(`--resume 需要 checkpoint 路径: ${String(cpPath)}`);
    }
    await resumeFrom(JSON.parse(fs.readFileSync(cpPath, 'utf8')) as Checkpoint);
    return;
  }

  const stamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 12);
  fs.mkdirSync(RECEIPTS_DIR, { recursive: true });
  const ledger = new MaskingLedger(fs.realpathSync(fs.mkdtempSync(join('/', 'tmp', `gov-p32-ledger-${stamp}-`))));
  const rail = await buildExperimentRail(ledger, stamp, armSettings);
  const runRoot = join(rail.tmpRoot, 'run');
  fs.mkdirSync(runRoot, { recursive: true });

  let server: { readonly port: number; close(): Promise<void> } | null = null;
  let dbHandle: DatabaseSync | null = null;
  try {
    // gov server（生产装配；experiment declare 经 API 走实验路由）。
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

    const { ctx, portCtx } = await buildServices(rail, ledger, armSettings, runRoot);
    dbHandle = ctx.db;
    await pinRunBinding(rail.runId);

    // declare（API 实验路由；task-spec 物化随声明钉死 <stamp>）。
    const spec = buildSpec(runRoot);
    writeJson(join(PILOT_DIR, 'task-spec.json'), spec);
    // 幽灵防线：task-spec 钉死后、declare 前立 import 面基线——基线 = 已声明态，
    // 自身的钉写不构成漂移（此后每 case 边界复核）。
    const importBaseline = writeImportSnapshot(`pre-declare-${stamp}`, ledger);
    const declared = await api.callOk<{ taskId: string; orcaTaskId: string; workType: string }>(
      'declare',
      spec,
      coordinator.token,
      'experiment declare（API 实验路由）',
    );
    if (declared.workType !== 'experiment') {
      throw new Error(`declare 未走实验路由: ${JSON.stringify(declared)}`);
    }
    if (declared.taskId !== TASK_ID) {
      throw new Error(`declare taskId 不符: ${declared.taskId}`);
    }

    const claimed = await ctx.experiment.claimExperiment('p32-coord', { taskId: TASK_ID });
    ledger.record('p32', 'claimExperiment（编排层实验服务）', 'service', {
      claimId: claimed.claimId,
      dispatchId: claimed.dispatchId,
      executorCapabilityId: claimed.executorCapabilityId,
      workflow: claimed.workflow.status,
    });

    const lock = ctx.experiment.lockDesign('p32-coord', TASK_ID, lockDesignPayload());
    ledger.record('p32', 'lockDesign（设计冻结，§2 逐字）', 'service', {
      artifactPath: lock.artifactPath,
      replay: lock.replay,
      arms: lock.design.arms,
    });

    const begun = ctx.experiment.beginRuns('p32-op', TASK_ID);
    ledger.record('p32', 'beginRuns（进入 RUNNING）', 'service', { to: begun.to });

    const queueResult = await runQueue({
      ledger,
      rail,
      ctx,
      portCtx,
      runRoot,
      stamp,
      armSettings,
      startFrom: { caseIdx: 0, armIdx: 0, attempt: 1 },
      importBaseline,
    });
    if (queueResult === 'parked') {
      return; // 中断点与回执已由 runQueue 落盘，控制器 --resume 续跑。
    }
    await finishAndClose({ ledger, rail, ctx, runRoot, stamp });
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

// ---------------------------------------------------------------------------
// 运行队列：case-major 交错 + case-adjacent 返修（§12-1）；配额排窗停车；
// 烟测门（c01 后）；幽灵防线（import 漂移 + 外来 actor 派发）
// ---------------------------------------------------------------------------

/** 恢复运行态：PARKED → resume → DESIGN_REVIEW → beginRuns → RUNNING。 */
async function ensureRunning(ledger: MaskingLedger, experiment: ExperimentService, db: DatabaseSync): Promise<void> {
  let status = readWorkflowStatus(db, TASK_ID).status;
  if (status === 'PARKED') {
    const resumed = experiment.resumeExperiment('p32-op', TASK_ID);
    ledger.record('p32', 'resumeExperiment（PARKED 恢复）', 'service', { from: resumed.from, to: resumed.to });
    status = readWorkflowStatus(db, TASK_ID).status;
  }
  if (status === 'DESIGN_REVIEW') {
    const begun = experiment.beginRuns('p32-op', TASK_ID);
    ledger.record('p32', 'beginRuns（恢复后进入 RUNNING）', 'service', { to: begun.to });
    status = readWorkflowStatus(db, TASK_ID).status;
  }
  if (status !== 'RUNNING') {
    throw new Error(`运行队列要求 RUNNING，实际 ${status}`);
  }
}

function advancePosition(caseIdx: number, armIdx: number, attempt: number): { caseIdx: number; armIdx: number; attempt: number } {
  if (attempt < MAX_ATTEMPTS) {
    return { caseIdx, armIdx, attempt: attempt + 1 };
  }
  if (armIdx + 1 < ARM_IDS.length) {
    return { caseIdx, armIdx: armIdx + 1, attempt: 1 };
  }
  return { caseIdx: caseIdx + 1, armIdx: 0, attempt: 1 };
}

function writeCheckpoint(input: {
  stamp: string;
  reason: string;
  rail: Rail;
  runRoot: string;
  armSettings: Record<ArmId, string>;
  caseIdx: number;
  armIdx: number;
  attempt: number;
  completedArm: boolean;
}): void {
  const nextPosition = input.completedArm
    ? advancePosition(input.caseIdx, input.armIdx, MAX_ATTEMPTS)
    : { caseIdx: input.caseIdx, armIdx: input.armIdx, attempt: input.attempt };
  const cp: Checkpoint = {
    stamp: input.stamp,
    reason: input.reason,
    taskId: TASK_ID,
    rail: {
      tmpRoot: input.rail.tmpRoot,
      repoReal: input.rail.repoReal,
      repoId: input.rail.repoId,
      displayName: input.rail.displayName,
      runId: input.rail.runId,
      dbPath: input.rail.dbPath,
      configPath: input.rail.configPath,
    },
    runRoot: input.runRoot,
    arms: input.armSettings,
    nextPosition,
  };
  writeJson(join(RECEIPTS_DIR, `run-${input.stamp}-checkpoint.json`), cp);
}

async function runQueue(input: {
  ledger: MaskingLedger;
  rail: Rail;
  ctx: ServiceCtx;
  portCtx: PortCtx;
  runRoot: string;
  stamp: string;
  armSettings: Record<ArmId, string>;
  startFrom: { caseIdx: number; armIdx: number; attempt: number };
  importBaseline: Record<string, string>;
}): Promise<'done' | 'parked'> {
  const { ledger, ctx, portCtx, stamp } = input;
  const cases = loadCases();
  const experiment = ctx.experiment;
  let consecutiveTrouble = 0;
  let smokePassed = false;

  /** case 边界的幽灵防线复核；返回停车原因或 null。 */
  function ghostWatch(): string | null {
    const drift = verifyImportFace(input.importBaseline);
    if (drift.length > 0) {
      return `import-face-drift: ${drift.slice(0, 5).join('; ')}`;
    }
    const foreign = ctx.db
      .prepare(
        "SELECT actor, COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'experiment_run_dispatched' AND actor NOT LIKE 'p32-%' GROUP BY actor",
      )
      .all(TASK_ID) as { actor: string; c: number }[];
    if (foreign.length > 0) {
      return `foreign-dispatch-actor: ${foreign.map((f) => `${f.actor}(${f.c})`).join(',')}`;
    }
    return null;
  }

  async function parkNow(reason: string, caseIdx: number, armIdx: number, attempt: number, completedArm: boolean): Promise<'parked'> {
    writeCheckpoint({ stamp, reason, rail: input.rail, runRoot: input.runRoot, armSettings: input.armSettings, caseIdx, armIdx, attempt, completedArm });
    copyReceipts(ledger, stamp);
    ledger.record('p32', `停车中断点已写（${reason}；证据保留，--resume 续跑）`, 'note', {
      reason,
      nextPosition: { caseIdx, armIdx, attempt },
    });
    return 'parked';
  }

  for (let caseIdx = 0; caseIdx < cases.length; caseIdx += 1) {
    // case 边界：幽灵防线（import 漂移 / 外来派发 actor）。
    if (caseIdx > 0) {
      const ghost = ghostWatch();
      if (ghost !== null) {
        ledger.record('p32', '幽灵防线触发 → 停车回报', 'anomaly', { ghost });
        return parkNow(ghost, caseIdx, 0, 1, true);
      }
    }
    for (let armIdx = 0; armIdx < ARM_IDS.length; armIdx += 1) {
      if (caseIdx < input.startFrom.caseIdx || (caseIdx === input.startFrom.caseIdx && armIdx < input.startFrom.armIdx)) {
        continue; // resume：中断点之前的 case×臂已跑过（行在 runs.jsonl）。
      }
      const caseDef = cases[caseIdx]!;
      const armId = ARM_IDS[armIdx]!;
      let attempt = caseIdx === input.startFrom.caseIdx && armIdx === input.startFrom.armIdx ? input.startFrom.attempt : 1;
      let repairOutput: string | null = null;
      let armDone = false;
      while (attempt <= MAX_ATTEMPTS && !armDone) {
        await ensureRunning(ledger, experiment, ctx.db);
        const result = await runOneAttempt({
          ledger,
          rail: input.rail,
          ctx,
          portCtx,
          caseDef,
          armId,
          attempt,
          repairTestOutput: repairOutput,
        });

        if (result.parked !== null) {
          return parkNow(`dispatch-parked: ${result.parked.reason}`, caseIdx, armIdx, attempt, false);
        }

        // 结构烟测门：c01 两臂各 ≥1 次已收口尝试后校验全部既有行。
        if (!smokePassed && gateEligible(loadRunRows())) {
          const gateFailures = smokeGateCheck(loadRunRows(), ledger);
          if (gateFailures.length > 0) {
            process.exitCode = 2;
            return parkNow(`smoke-gate-fail: ${gateFailures.slice(0, 3).join('; ')}`, caseIdx, armIdx, attempt, result.row.outcome === 'completed');
          }
          smokePassed = true;
        }

        consecutiveTrouble = result.providerTrouble ? consecutiveTrouble + 1 : 0;
        if (consecutiveTrouble >= QUOTA_WALL_CONSECUTIVE) {
          // 配额排窗停车：stopRun 收口（PARKED 语义）+ 中断点，不硬顶限额。
          await experiment.stopRun('p32-coord', {
            taskId: TASK_ID,
            runId: result.row.runId,
            reason: 'run_stalled',
            note: `连续 ${consecutiveTrouble} 次供应商/载体故障（疑似撞配额窗 429/限流），配额排窗停车`,
          });
          const completedArm = result.row.outcome === 'completed' || attempt >= MAX_ATTEMPTS;
          return parkNow('quota-wall: 连续供应商故障', caseIdx, armIdx, attempt, completedArm);
        }

        if (result.row.outcome === 'completed') {
          armDone = true;
          break;
        }
        repairOutput = result.testOutput;
        attempt += 1;
      }
    }
  }
  return 'done';
}

// ---------------------------------------------------------------------------
// 收尾：评测 → 分析报告 → 决定 → 终审 → 清理 → 回执
// ---------------------------------------------------------------------------

interface JudgeEventPayload {
  judgeId: string;
  runsEvaluated: number;
  metrics: { metric: string; score: number; denominator: number; scored: number; missing: number; degraded: number; failed: number; notes?: string }[];
  failureSamples: { runId: string; reason: string }[];
  missingRunIds: string[];
  contentHash: string;
}

async function finishAndClose(input: { ledger: MaskingLedger; rail: Rail; ctx: ServiceCtx; runRoot: string; stamp: string }): Promise<void> {
  const { ledger, rail, ctx, runRoot, stamp } = input;
  const { experiment, db, config } = ctx;
  const { consumeCleanupIntents, runCleanup } = await import('../../../../src/services/cleanup.ts');

  // RUNNING → BENCHMARKING（超时停车后可能停在 PARKED/DESIGN_REVIEW，先恢复）。
  let status = readWorkflowStatus(db, TASK_ID).status;
  if (status === 'PARKED') {
    experiment.resumeExperiment('p32-op', TASK_ID);
    status = readWorkflowStatus(db, TASK_ID).status;
  }
  if (status === 'DESIGN_REVIEW') {
    experiment.beginRuns('p32-op', TASK_ID);
    status = readWorkflowStatus(db, TASK_ID).status;
  }
  if (status === 'RUNNING') {
    experiment.beginEvaluation('p32-op', TASK_ID);
    status = readWorkflowStatus(db, TASK_ID).status;
  }
  if (status !== 'BENCHMARKING' && status !== 'REPORT_REVIEW') {
    throw new Error(`评测要求 BENCHMARKING/REPORT_REVIEW，实际 ${status}`);
  }

  const judge = await experiment.evaluateRuns('p32-exec', { taskId: TASK_ID });
  const judgeRow = db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'experiment_judge_recorded' ORDER BY seq DESC LIMIT 1")
    .get(TASK_ID) as { payload_json: string };
  const judgePayload = JSON.parse(judgeRow.payload_json) as JudgeEventPayload;
  ledger.record('p32', 'evaluateRuns（生产确定性 judge）', 'service', {
    judgeId: judge.judgeId,
    runsEvaluated: judge.runsEvaluated,
    metricEvidenceIds: judge.metricEvidenceIds,
  });

  const rows = loadRunRows();
  const analysis = buildAnalysis(rows, judgePayload);
  for (const [name, value] of Object.entries(analysis.intermediates)) {
    writeJson(join(RECEIPTS_DIR, name), value);
  }
  const reportReceipt = experiment.recordReport('p32-exec', TASK_ID, { markdown: analysis.markdown });
  ledger.record('p32', 'recordReport（分析报告落证，§7 固定节）', 'service', {
    artifactPath: reportReceipt.artifactPath,
    bytes: reportReceipt.bytes,
    contentHash: reportReceipt.contentHash,
  });

  // 机械决定规则（与报告「决定建议」节同口径；n=8 不据此外推默认路由）：
  // 批完整 ∧ 五指标配对符号检验全部 p≥0.05 → reject（阴性结论）；
  // 任一 p<0.05 或批不完整 → shelve（移交 P3.4 证据链）。
  const decisionOutcome = analysis.decisionRecommendation.outcome;
  experiment.recordDecision('p32-exec', TASK_ID, {
    outcome: decisionOutcome,
    rationale: analysis.decisionRecommendation.rationale,
    decidedBy: 'p32-coordinator',
  });
  experiment.submitForReportReview('p32-op', TASK_ID);
  const concluded = experiment.concludeReportReview('p32-decision-review', { taskId: TASK_ID, verdict: 'accept' });
  ledger.record('p32', '决定+终审收口', 'service', { outcome: decisionOutcome, to: concluded.to });

  const finalStatus = readWorkflowStatus(db, TASK_ID).status;
  if (finalStatus !== 'DECIDED') {
    throw new Error(`终态不是 DECIDED: ${finalStatus}`);
  }
  const merges = Number((db.prepare('SELECT COUNT(*) AS c FROM merges').get() as { c?: number } | undefined)?.c ?? 0);
  if (merges !== 0) {
    throw new Error(`实验终态出现合并行: ${merges}`);
  }
  const liveClaim = db
    .prepare("SELECT claim_id FROM claims WHERE task_id = ? AND status NOT IN ('RELEASED','FENCED')")
    .get(TASK_ID) as { claim_id: string } | undefined;
  if (liveClaim !== undefined) {
    await ctx.claimService.accept({ taskId: TASK_ID, claimId: liveClaim.claim_id, tokenClaimId: liveClaim.claim_id, session: 'p32-exec' });
  }
  const cleanupDeps = {
    db,
    config,
    jj: ctx.jjReal as Parameters<typeof consumeCleanupIntents>[0]['jj'],
    env: ctx.env as Parameters<typeof consumeCleanupIntents>[0]['env'],
    orca: ctx.port as Parameters<typeof consumeCleanupIntents>[0]['orca'],
    stepTimeoutMs: 120_000,
  };
  consumeCleanupIntents(cleanupDeps, { taskId: TASK_ID, actor: 'p32-op' });
  await runCleanup(cleanupDeps, { taskId: TASK_ID, actor: 'p32-op' });
  if (fs.existsSync(runRoot)) {
    throw new Error('runRoot 未被清理面销毁');
  }
  if (!fs.existsSync(join(PILOT_DIR, 'experiment', 'report.md'))) {
    throw new Error('交付报告缺失');
  }

  const summary = {
    at: new Date().toISOString(),
    taskId: TASK_ID,
    workflow: 'DECIDED',
    judgeId: judgePayload.judgeId,
    judgeContentHash: judgePayload.contentHash,
    runsEvaluated: judgePayload.runsEvaluated,
    runsJsonlRows: rows.length,
    decision: analysis.decisionRecommendation,
    headline: analysis.headline,
  };
  writeJson(join(RECEIPTS_DIR, `run-${stamp}-summary.json`), summary);

  await removePilotTrustSeeds('p32-');
  const teardownErrors = await teardownRailSafe(ledger, rail);
  ledger.record('p32', '试点收尾（rail 拆除+残留核对）', 'note', { teardownErrors, railTmpStillExists: fs.existsSync(rail.tmpRoot) });
  copyReceipts(ledger, stamp);
  console.log(`[p32] pilot complete. receipts: ${RECEIPTS_DIR}`);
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
  ledger.record('p32', 'rail 收尾（Orca 工作树/注册仓/临时目录）', 'note', { worktrees: rail.orcaWorktrees, repoId: rail.repoId, errors });
  return errors;
}

// ---------------------------------------------------------------------------
// 分析层（§7 固定节；对同一批确定性回执的确定性重算，不自评）
// ---------------------------------------------------------------------------

function binomPmf(k: number, n: number): number {
  let c = 1;
  for (let i = 0; i < k; i += 1) {
    c = (c * (n - i)) / (i + 1);
  }
  return c / 2 ** n;
}

/** 双侧精确符号检验（§12-2 钉死）：W~Bin(n,0.5)，平局计入 n 不删、不计方向。 */
function signTestTwoSided(diffs: readonly number[]): { n: number; wins: number; ties: number; p: number } {
  const n = diffs.length;
  const wins = diffs.filter((d) => d > 0).length;
  const ties = diffs.filter((d) => d === 0).length;
  let lower = 0;
  for (let k = 0; k <= wins; k += 1) {
    lower += binomPmf(k, n);
  }
  let upper = 0;
  for (let k = wins; k <= n; k += 1) {
    upper += binomPmf(k, n);
  }
  return { n, wins, ties, p: Math.min(1, 2 * Math.min(lower, upper)) };
}

interface ArmSlice {
  armId: ArmId;
  attempts: number;
  validEnvelopes: number;
  missing: number;
  missingRate: number;
  meanRepairRounds: number;
  meanLatencyMs: number;
  meanCostTokens: number;
  firstPassCount: number;
  scopeViolations: number;
}

interface CaseArmView {
  attempts: number;
  finalOutcome: string;
  firstPass: boolean;
  totalLatencyMs: number | null;
  totalCostTokens: number | null;
  anyScopeViolation: boolean;
  carriers: string[];
}

function buildAnalysis(
  rows: readonly RunRow[],
  judge: JudgeEventPayload,
): {
  markdown: string;
  intermediates: Record<string, unknown>;
  decisionRecommendation: { outcome: 'adopt' | 'reject' | 'shelve'; rationale: string };
  headline: string;
} {
  const cases = loadCases();

  // 臂级切片（§7 冻结口径：有效信封数/missing/缺答率与均值同表）。
  const slices: ArmSlice[] = ARM_IDS.map((armId) => {
    const armRows = rows.filter((r) => r.armId === armId);
    const valid = armRows.filter((r) => validEnvelope(r) !== null);
    const repairs = valid.map((r) => Math.max(r.envelope!.attempt - 1, 0));
    const latencies = valid.map((r) => r.envelope!.latencyMs);
    const costs = valid.map((r) => r.envelope!.costTokens);
    const mean = (values: readonly number[]): number => (values.length === 0 ? 0 : values.reduce((s, v) => s + v, 0) / values.length);
    return {
      armId,
      attempts: armRows.length,
      validEnvelopes: valid.length,
      missing: armRows.length - valid.length,
      missingRate: armRows.length === 0 ? 0 : (armRows.length - valid.length) / armRows.length,
      meanRepairRounds: mean(repairs),
      meanLatencyMs: mean(latencies),
      meanCostTokens: mean(costs),
      firstPassCount: valid.filter((r) => r.envelope!.attempt === 1 && r.outcome === 'completed').length,
      scopeViolations: valid.filter((r) => r.envelope!.scopeViolation).length,
    };
  });

  // 逐 case × 臂视图（配对差主呈现；quota_parked 无回试行不算已消费尝试）。
  // 配对口径：时延/成本 = 该 case 该臂全部已收口尝试的合计（走到该 outcome 的
  // 总投入）；返修轮数 = 已收口最大 attempt − 1。
  const caseArm = new Map<string, CaseArmView>();
  for (const caseDef of cases) {
    for (const armId of ARM_IDS) {
      const armRows = rows.filter((r) => r.caseId === caseDef.caseId && r.armId === armId);
      const concluded = armRows.filter((r) => r.failureClass !== 'quota_parked');
      const maxAttempt = concluded.reduce((m, r) => Math.max(m, r.attempt), 0);
      const lastRow = concluded.filter((r) => r.attempt === maxAttempt)[0] ?? null;
      const valid = concluded.filter((r) => r.envelope !== null);
      caseArm.set(`${caseDef.caseId}|${armId}`, {
        attempts: maxAttempt,
        finalOutcome: lastRow === null ? 'no-run' : lastRow.outcome,
        firstPass: concluded.some((r) => r.attempt === 1 && r.outcome === 'completed'),
        totalLatencyMs: valid.length === concluded.length && concluded.length > 0 ? valid.reduce((s, r) => s + r.envelope!.latencyMs, 0) : null,
        totalCostTokens: valid.length === concluded.length && concluded.length > 0 ? valid.reduce((s, r) => s + r.envelope!.costTokens, 0) : null,
        anyScopeViolation: concluded.some((r) => r.failureClass === 'scope_violation' || (r.envelope !== null && r.envelope.scopeViolation)),
        carriers: [...new Set(armRows.map((r) => r.carrier))],
      });
    }
  }

  const view = (caseId: string, armId: ArmId): CaseArmView => caseArm.get(`${caseId}|${armId}`)!;
  const paired = cases.map((c) => {
    const d = view(c.caseId, 'deepseek');
    const k = view(c.caseId, 'kimi-for-coding');
    const num = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a - b);
    return {
      caseId: c.caseId,
      firstPass: (d.firstPass ? 1 : 0) - (k.firstPass ? 1 : 0),
      repairRounds: d.attempts - k.attempts,
      latencyMs: num(d.totalLatencyMs, k.totalLatencyMs),
      costTokens: num(d.totalCostTokens, k.totalCostTokens),
      scope: (d.anyScopeViolation ? 1 : 0) - (k.anyScopeViolation ? 1 : 0),
    };
  });
  // null 差（一侧信封缺答不可配对）按 §12-2 平局同口径：计入 n、不计方向。
  const effective = paired.map((p) => ({
    firstPass: p.firstPass,
    repairRounds: p.repairRounds,
    latencyMs: p.latencyMs ?? 0,
    costTokens: p.costTokens ?? 0,
    scope: p.scope,
    unpaired: p.latencyMs === null || p.costTokens === null,
  }));
  const signTests = {
    一次通过: signTestTwoSided(paired.map((p) => p.firstPass)),
    返修轮数: signTestTwoSided(paired.map((p) => p.repairRounds)),
    时延: signTestTwoSided(effective.map((p) => p.latencyMs)),
    成本: signTestTwoSided(effective.map((p) => p.costTokens)),
    越界: signTestTwoSided(paired.map((p) => p.scope)),
  };

  // 逐臂载体分布（§7 冻结核对表）。
  const carrierTable: { armId: ArmId; carrier: string; outcome: string; count: number }[] = [];
  for (const armId of ARM_IDS) {
    for (const carrier of ['dispatchRun-workerStart', 'driver-headless-fallback'] as const) {
      for (const outcome of ['completed', 'failed', 'aborted'] as const) {
        const count = rows.filter((r) => r.armId === armId && r.carrier === carrier && r.outcome === outcome).length;
        if (count > 0) {
          carrierTable.push({ armId, carrier, outcome, count });
        }
      }
    }
  }
  const carrierCounts = ARM_IDS.map((armId) => ({
    armId,
    native: rows.filter((r) => r.armId === armId && r.carrier === 'dispatchRun-workerStart').length,
    fallback: rows.filter((r) => r.armId === armId && r.carrier === 'driver-headless-fallback').length,
  }));
  const carrierConfounded = carrierCounts[0]!.native !== carrierCounts[1]!.native;

  const failures = rows.filter((r) => r.outcome !== 'completed');
  const rowsWithoutReceipt = rows.filter((r) => r.failureClass === 'quota_parked');
  const anySignificant = Object.values(signTests).some((t) => t.p < 0.05);
  const batchComplete = judge.runsEvaluated >= 16 && cases.every((c) => ARM_IDS.every((a) => view(c.caseId, a).attempts > 0));
  const decision: { outcome: 'adopt' | 'reject' | 'shelve'; rationale: string } = !batchComplete
    ? { outcome: 'shelve', rationale: '批不完整（存在未跑 case×臂或停车中断），证据不足以形成实验结论；证据已保留，可续跑收口' }
    : anySignificant
      ? { outcome: 'shelve', rationale: '五指标配对符号检验存在 p<0.05 的方向性差异，但 n=8 功效有限且结论边界禁止据此指定默认路由；移交 P3.4 证据链' }
      : { outcome: 'reject', rationale: '五指标配对符号检验全部 p≥0.05：本 case 集、本预算下未观测到显著臂间差异（阴性结果）；按 §1 边界不据此指定默认模型' };

  const fmt = (v: number): string => (Number.isInteger(v) ? String(v) : v.toFixed(3));
  const metricRow = judge.metrics
    .map(
      (m) =>
        `| ${m.metric} | ${fmt(m.score)} | ${m.denominator} | ${m.scored} | ${m.missing} | ${m.degraded} | ${m.failed} | ${(m.notes ?? '').replace(/\|/g, '/')} |`,
    )
    .join('\n');
  const sliceRow = slices
    .map(
      (s) =>
        `| ${s.armId} | ${s.attempts} | ${s.validEnvelopes} | ${s.missing} | ${(s.missingRate * 100).toFixed(1)}% | ${fmt(s.meanRepairRounds)} | ${Math.round(s.meanLatencyMs)} | ${Math.round(s.meanCostTokens)} | ${s.firstPassCount} | ${s.scopeViolations} |`,
    )
    .join('\n');
  const pairedRows = cases
    .map((c) => {
      const p = paired.find((x) => x.caseId === c.caseId)!;
      const d = view(c.caseId, 'deepseek');
      const k = view(c.caseId, 'kimi-for-coding');
      const cell = (v: CaseArmView): string =>
        `${v.attempts}轮/${v.finalOutcome}${v.firstPass && v.attempts > 0 ? '/一次通过' : ''}${v.totalLatencyMs !== null ? `/${Math.round(v.totalLatencyMs)}ms` : '/lat?'}${v.totalCostTokens !== null ? `/${v.totalCostTokens}tok` : '/cost?'}`;
      return `| ${c.caseId} | ${cell(d)} | ${cell(k)} | ${p.firstPass} | ${p.repairRounds} | ${p.latencyMs === null ? '不可配对' : Math.round(p.latencyMs)} | ${p.costTokens === null ? '不可配对' : p.costTokens} | ${p.scope} |`;
    })
    .join('\n');
  const carrierRows = carrierTable.map((t) => `| ${t.armId} | ${t.carrier} | ${t.outcome} | ${t.count} |`).join('\n');
  const carrierCaseRows = cases
    .map((c) => `| ${c.caseId} | ${view(c.caseId, 'deepseek').carriers.join('+') || '-'} | ${view(c.caseId, 'kimi-for-coding').carriers.join('+') || '-'} |`)
    .join('\n');
  const failureRows = failures
    .map((r) => `| ${r.runId} | ${r.attempt} | ${r.carrier} | ${r.failureClass} | ${r.reason.slice(0, 120).replace(/\|/g, '/')} |`)
    .join('\n');
  const signRows = Object.entries(signTests)
    .map(([metric, t]) => `| ${metric} | ${t.wins} | ${t.ties} | ${t.n} | ${t.p < 0.001 ? t.p.toExponential(2) : t.p.toFixed(4)} |`)
    .join('\n');
  const reconRow = `runs.jsonl 行数 ${rows.length}（有信封 ${rows.length - rows.filter((r) => r.envelope === null).length} / 无信封 ${rows.filter((r) => r.envelope === null).length}）；judge 分母 ${judge.runsEvaluated}（= run-receipt 数；行数 − 分母含派发面停车无回试行 ${rowsWithoutReceipt.length}，不进指标分母）`;
  const firstPassMetric = judge.metrics.find((m) => m.metric === '一次通过率');
  const headline = `judge 合并分母 ${judge.runsEvaluated}（一次通过率 ${fmt(firstPassMetric?.score ?? 0)}）；deepseek 臂一次通过 ${slices[0]!.firstPassCount}/${slices[0]!.attempts} 行、kimi-for-coding 臂 ${slices[1]!.firstPassCount}/${slices[1]!.attempts} 行；配对差方向见逐 case 表`;

  const markdown = [
    '# P3.2 执行对照实验分析报告（§7 固定节）',
    '',
    '## 元信息',
    '',
    `- taskId: ${TASK_ID}；judgeId: ${judge.judgeId}；judge contentHash: ${judge.contentHash}`,
    '- 臂: deepseek（基线 isBaseline=true）/ kimi-for-coding；主要变量: 模型通道（唯一）',
    '- 设计指针: docs/pilots/experiment/DESIGN.md（控制器批准冻结版 6017c85 + §12 Phase B 开跑前钉死记录，冻结点经控制器仲裁重钉）',
    '- 评分: 生产确定性 judge（src/services/judge-deterministic.ts）；离线复核 = 重放投影 → 重跑评分器 → 比对 judgeId/contentHash',
    '- 本报告为运行回执测量值的机械推导（DESIGN §1：不做语义评审、不因单次结果指定默认模型；评估归独立评审通道）',
    '',
    '## 五指标两臂汇总（judge 全量输出 + 臂级确定性切片）',
    '',
    '### judge 全量输出（两臂合并分母）',
    '',
    '| 指标 | score | denominator | scored | missing | degraded | failed | notes |',
    '|---|---|---|---|---|---|---|---|',
    metricRow,
    '',
    '### 臂级切片（对同一批回执的确定性重算；有效信封数/missing/缺答率与均值同表）',
    '',
    '| 臂 | 尝试行数 | 有效信封 | missing | 缺答率 | 平均返修轮数 | 平均时延ms | 平均成本tokens | 一次通过数 | 越界数 |',
    '|---|---|---|---|---|---|---|---|---|---|',
    sliceRow,
    '',
    '## 逐 case 配对表（主呈现；对账列 = 信封 attempt × runId a<N>）',
    '',
    '| case | deepseek | kimi-for-coding | Δ一次通过 | Δ返修轮数 | Δ时延合计ms | Δ成本合计tok | Δ越界 |',
    '|---|---|---|---|---|---|---|---|',
    pairedRows,
    '',
    '- 单元格口径：已收口尝试轮数/末轮 outcome/一次通过标记/该 case 全尝试时延与成本合计；Δ = deepseek − kimi-for-coding（正 = deepseek 值更高）。',
    '- 对账：runId 由 driver 按 `<case>-<arm>-a<attempt>` 构造，信封 attempt 即该后缀 N（同源）；逐行明细见 receipts/analysis-paired.json 的 attemptReconcile。',
    '',
    '## 逐臂载体分布与平衡核对（§7 冻结核对表）',
    '',
    '| 臂 | carrier | outcome | 计数 |',
    '|---|---|---|---|',
    carrierRows.length > 0 ? carrierRows : '|（无行） | | | |',
    '',
    '| case | deepseek carrier | kimi-for-coding carrier |',
    '|---|---|---|',
    carrierCaseRows,
    '',
    `- 平衡核对：deepseek native/fallback = ${carrierCounts[0]!.native}/${carrierCounts[0]!.fallback}，kimi-for-coding = ${carrierCounts[1]!.native}/${carrierCounts[1]!.fallback}；${carrierConfounded ? '**两臂 carrier 构成不一致——受混淆指标不得作干净归因（confounded-by-carrier），见「不确定性与局限」**' : '两臂 carrier 构成一致（窗口期内无载体切换暴露），无载体混淆'}`,
    '',
    '## 失败清单（outcome ≠ completed 全量）',
    '',
    '| runId | attempt | carrier | failureClass | reason |',
    '|---|---|---|---|---|',
    failureRows.length > 0 ? failureRows : '|（无失败行） | | | | |',
    '',
    '## 分母声明（每指标四分类 + 行数对账）',
    '',
    reconRow,
    '',
    '- 运行级一次通过率的分母含返修尝试（DESIGN §5 冻结口径：返修尝试进入分母稀释一次通过率）；臂级/case 级切片为分析层对同一批回执的重算，中间产物随 receipts 留存。',
    '',
    '## 不确定性与局限',
    '',
    '- n=8 小样本：双侧精确符号检验功效有限、置信区间宽；任何臂间差异结论限定「本 case 集、本预算、本次运行」，不作为默认模型路由依据。',
    '- 配对符号检验（§12-2 钉死口径：平局与不可配对（一侧信封缺答）都计入 n 不删、不计入任一方向占优数，两方向同等稀释，保守）：',
    '',
    '| 指标 | W+（deepseek 值更高 case 数） | 平局/不可配对 | n | 双侧精确 p |',
    '|---|---|---|---|---|',
    signRows,
    '',
    ...(carrierConfounded ? ['- **载体混淆（§7 规则触发）**：两臂 carrier 构成不一致，受影响指标不得作干净归因（confounded-by-carrier）。'] : []),
    '- costTokens 口径：claude 回执 modelUsage 全模型合计（入+出+cache 读/建；缺省退 usage 面）；读不到 → 信封缺答（missing，不编造）。',
    '- latencyMs 口径：dispatchRun 起算至收尾核验完成（含验收测试执行），两臂同口径；case 级配对值为全尝试合计（走到该 outcome 的总投入）。',
    '- 每次尝试（含返修）工作区由模板全新物化（§2 字面义，§12 显式化）；返修工单携带前一尝试验收输出原文，模型不见前次代码。',
    '- 臂的生效模型随通道 settings 默认解析（各 run meta-aN.json 的 models 字段逐行留痕）；通道是唯一主要变量，生效模型是通道的组成部分。',
    '- 窗口内另有一组非本驱动的双通道探测调用（前任幽灵会话驱动 preflight，12:33，各 1 次小 prompt）已花费 token 计入 Concerns 披露，不进本实验指标。',
    '',
    '## 阴性结果',
    '',
    batchComplete
      ? anySignificant
        ? '- 本批存在 p<0.05 的方向性配对差（见符号检验表）；其余指标未达显著。显著性受 n=8 限制，不构成路由依据。'
        : '- 本批五指标配对符号检验均未达 p<0.05：在本 case 集与固定预算下未观测到统计可辨的臂间差异（阴性结果，如实记录）。'
      : '- 批不完整（存在停车/中断），阴性/阳性结论均不可下；证据保留待续跑。',
    '',
    '## 决定建议（机械规则）',
    '',
    `- 建议决定：**${decision.outcome}**——${decision.rationale}`,
    '- 本报告不含语义质量评审；对抗复核（Codex 只读通道）与独立评估由控制器按 §8 执行面另行发放。',
    '',
  ].join('\n');

  return {
    markdown,
    intermediates: {
      'analysis-arm-slices.json': { slices, carrierCounts, carrierTable },
      'analysis-paired.json': {
        paired,
        effective,
        signTests,
        caseArm: [...caseArm.entries()].map(([k, v]) => ({ key: k, ...v })),
        attemptReconcile: rows.map((r) => ({ runId: r.runId, rowAttempt: r.attempt, envelopeAttempt: r.envelope?.attempt ?? null })),
      },
    },
    decisionRecommendation: decision,
    headline,
  };
}

// ---------------------------------------------------------------------------
// resume：恢复服务与运行态，从中断点续跑队列后收尾
// ---------------------------------------------------------------------------

async function resumeFrom(cp: Checkpoint): Promise<void> {
  const stamp = `${cp.stamp}-r${new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 12)}`;
  const ledger = new MaskingLedger(fs.realpathSync(fs.mkdtempSync(join('/', 'tmp', `gov-p32-ledger-${stamp}-`))));
  ledger.record('p32', `resume 载入中断点（原因: ${cp.reason}）`, 'note', { nextPosition: cp.nextPosition });
  if (!fs.existsSync(cp.rail.dbPath) || !fs.existsSync(cp.rail.configPath)) {
    throw new Error(`resume 失败：rail 运行时缺失（${cp.rail.tmpRoot}）——gov.db 必须在位才能恢复工作流`);
  }
  // 幽灵防线：恢复时先对最近一次 import 快照复核（漂移即中止，不动批），
  // 再立新基线（此后每 case 边界复核）。
  const prior = loadLatestImportSnapshot();
  if (prior !== null) {
    const drift = verifyImportFace(prior);
    if (drift.length > 0) {
      ledger.record('p32', 'resume 前置 import 面复核发现漂移 → 中止（不开跑）', 'anomaly', { drift: drift.slice(0, 10) });
      copyReceipts(ledger, stamp);
      throw new Error(`import 面漂移，中止续跑: ${drift.slice(0, 5).join('; ')}`);
    }
  }
  const importBaseline = writeImportSnapshot(`resume-${stamp}`, ledger);
  const rail = railOf(cp);
  const { ctx, portCtx } = await buildServices(rail, ledger, cp.arms, cp.runRoot);
  const queueResult = await runQueue({
    ledger,
    rail,
    ctx,
    portCtx,
    runRoot: cp.runRoot,
    stamp,
    armSettings: cp.arms,
    startFrom: cp.nextPosition,
    importBaseline,
  });
  if (queueResult === 'parked') {
    return; // 中断点已由 runQueue 写出。
  }
  await finishAndClose({ ledger, rail, ctx, runRoot: cp.runRoot, stamp });
}

main().catch((err: unknown) => {
  console.error('[p32] 试点驱动失败:', err);
  process.exitCode = 1;
});
