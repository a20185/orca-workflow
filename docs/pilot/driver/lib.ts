/**
 * P0.4 真实 Agent 试点驱动库（docs/pilot/driver/）。
 *
 * 定位：试点编排层（协调者）。两类调用面：
 * - gov server API（HTTP /api/call，生产装配 startServer）：declare/accept/submit/
 *   fail/cancel/rebase/review-request/review-accept/review-submit/manual-approve/
 *   split/status/token-issue 等全部经此面，回执即生产路径证据。
 * - 编排内部入口（onMergeReady/completeTask/taskSplit 续跑/resumeParent）：按
 *   P0.3 裁定以携带 concurrency 的生产级 deps 直调服务（这些入口不在 §9.1 动作
 *   面）；split 前手动执行与 api.ts withSplitTaskAdmission 相同的任务准入。
 *
 * PilotOrcaPort（本试点唯一的适配层桥）：真实 Orca 适配器的透传包装，只覆盖
 * workerStart 的放置翻译——生产 claims/reviews 以 `--worktree path:<gov jj
 * 工作区>` 派工，而 jj workspace 无 .git，Orca 1.4.255 的 path: 选择器只认
 * Orca 工作树/注册仓根（探针实证 selector_not_found，见 docs/pilot/README.md
 * 发现 A）。翻译形态沿用一致性套件 DispatchOrcaShim 的既定模式：同仓
 * new-child 真实工作树 + 真实 agent 派工；任务文本里以绝对路径指定 gov 工作
 * 区为唯一工作对象。派工、监督、消息、结算全部真实。
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
// 仅类型（运行时擦除）：放置桥直接 CLI 派工时按适配器回执面归一。
import type { WorkerStartReceipt } from '../../../src/adapters/orca.ts';

// 宿主 Orca 进程不带本会话的 CLAUDE_CONFIG_DIR；统一清掉，使信任预置与
// createDefaultTrustProvision 写同一个 ~/.claude.json。
delete process.env['CLAUDE_CONFIG_DIR'];

export const GOV_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const ORCA_BIN =
  process.env['ORCA_BIN'] ?? '/Applications/Orca.app/Contents/Resources/bin/orca';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// 基础执行面
// ---------------------------------------------------------------------------

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256File(path: string): string {
  return createHash('sha256').update(fs.readFileSync(path)).digest('hex');
}

export async function jj(dir: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('/opt/homebrew/bin/jj', [...args], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
  });
  return stdout;
}

export async function jjCommitId(dir: string, revset: string): Promise<string> {
  return (await jj(dir, ['log', '-r', revset, '--no-graph', '-T', 'commit_id'])).trim();
}

/** 运行 orca CLI 并解析 --json 信封；ok:false 抛 OrcaCliError（保留 code 与原文）。 */
export class OrcaCliError extends Error {
  readonly code: string;
  readonly envelope: Record<string, unknown>;
  readonly stdout: string;

  constructor(code: string, envelope: Record<string, unknown>, stdout: string) {
    super(`orca ${code}: ${stdout.slice(0, 400)}`);
    this.name = 'OrcaCliError';
    this.code = code;
    this.envelope = envelope;
    this.stdout = stdout;
  }
}

export async function orcaJson(args: readonly string[]): Promise<Record<string, unknown>> {
  const { stdout } = await execFileAsync(ORCA_BIN, [...args, '--json'], {
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`orca 输出不是 JSON: ${stdout.slice(0, 300)}`);
  }
  const envelope = parsed as Record<string, unknown>;
  if (envelope['ok'] !== true) {
    const err = envelope['error'] as { code?: string } | undefined;
    throw new OrcaCliError(String(err?.code ?? 'unknown'), envelope, stdout);
  }
  return envelope;
}

// ---------------------------------------------------------------------------
// 回执账本：每个场景一个 JSONL + 内存数组，最终拷入 docs/pilot/receipts/
// ---------------------------------------------------------------------------

export interface Receipt {
  readonly at: string;
  readonly scenario: string;
  readonly step: string;
  readonly kind: 'api' | 'service' | 'orca' | 'worker' | 'note' | 'anomaly';
  readonly detail: Record<string, unknown>;
}

export class Ledger {
  private readonly entries: Receipt[] = [];
  readonly runDir: string;

  constructor(runDir: string) {
    this.runDir = runDir;
  }

  record(scenario: string, step: string, kind: Receipt['kind'], detail: Record<string, unknown>): void {
    const entry: Receipt = { at: new Date().toISOString(), scenario, step, kind, detail };
    this.entries.push(entry);
    fs.appendFileSync(join(this.runDir, 'receipts.jsonl'), `${JSON.stringify(entry)}\n`);
    console.log(`[${scenario}] ${step} (${kind})`);
  }

  all(): readonly Receipt[] {
    return this.entries;
  }

  forScenario(scenario: string): readonly Receipt[] {
    return this.entries.filter((e) => e.scenario === scenario);
  }
}

// ---------------------------------------------------------------------------
// gov server API 客户端（生产装配的真实 HTTP 面）
// ---------------------------------------------------------------------------

export interface ApiResult<T = unknown> {
  readonly status: number;
  readonly body: { ok: boolean; result?: T; error?: { code: string; message: string } };
}

export class GovApi {
  private seq = 0;
  readonly port: number;
  readonly ledger: Ledger;
  readonly scenario: string;

  constructor(port: number, ledger: Ledger, scenario: string) {
    this.port = port;
    this.ledger = ledger;
    this.scenario = scenario;
  }

  private nextRequestId(action: string): string {
    this.seq += 1;
    return `p04-${this.scenario}-${this.seq}-${action}`;
  }

  async call(action: string, payload: Record<string, unknown>, token: string, step: string): Promise<ApiResult> {
    const requestId = this.nextRequestId(action);
    const res = await fetch(`http://127.0.0.1:${this.port}/api/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ requestId, action, payload }),
    });
    const body = (await res.json()) as ApiResult['body'];
    this.ledger.record(this.scenario, step, 'api', {
      action,
      requestId,
      httpStatus: res.status,
      ok: body.ok,
      ...(body.ok ? { result: body.result } : { error: body.error }),
    });
    return { status: res.status, body };
  }

  /** 期待失败的调用（门/校验回执）：断言错误码后返回回执。 */
  async callExpectError(
    action: string,
    payload: Record<string, unknown>,
    token: string,
    step: string,
    expectedCode: string,
  ): Promise<ApiResult> {
    const result = await this.call(action, payload, token, step);
    if (result.body.ok || result.body.error?.code !== expectedCode) {
      throw new Error(
        `${step}: 期待 ${expectedCode}，实际 ${JSON.stringify(result.body).slice(0, 300)}`,
      );
    }
    return result;
  }

  async callOk<T>(
    action: string,
    payload: Record<string, unknown>,
    token: string,
    step: string,
  ): Promise<T> {
    const result = await this.call(action, payload, token, step);
    if (!result.body.ok) {
      throw new Error(`${step}: API ${action} 失败: ${JSON.stringify(result.body.error)}`);
    }
    return result.body.result as T;
  }
}

// ---------------------------------------------------------------------------
// Rail：每场景独立测试仓（纯逻辑、一次性、/tmp 下）
// ---------------------------------------------------------------------------

const CHECK_JS = `#!/usr/bin/env node
'use strict';
// 固定验收命令（基线提交的一部分，开发不得修改）。
const vectors = require('./TEST-VECTORS.json');
const { toRoman, fromRoman } = require('./src/roman.js');
let fail = 0;
for (const v of vectors.toRoman) {
  const got = toRoman(v.n);
  if (got !== v.expect) { fail++; console.log('FAIL toRoman(' + v.n + ') = ' + got + ' expect ' + v.expect); }
}
for (const v of vectors.fromRoman) {
  try {
    const got = fromRoman(v.s);
    if (got !== v.expect) { fail++; console.log('FAIL fromRoman(' + v.s + ') = ' + got + ' expect ' + v.expect); }
  } catch (e) {
    if (!v.expectError) { fail++; console.log('FAIL fromRoman(' + v.s + ') threw ' + e.message); }
  }
  if (!v.expectError) {
    try { fromRoman(v.s + 'QQ'); if (!/^M{0,3}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/.test(v.s)) { fail++; console.log('FAIL fromRoman accepted garbage after ' + v.s); } } catch (e) { /* 抛错也算通过（更严格） */ }
  }
}
console.log(fail === 0 ? 'ALL PASS' : 'FAILED: ' + fail);
process.exit(fail === 0 ? 0 : 1);
`;

const CHECK_CHILD_JS = `#!/usr/bin/env node
'use strict';
// 子任务（src/validate.js）固定验收命令。
const { validateRomanInput, validateRomanLiteral } = require('./src/validate.js');
let fail = 0;
const cases = [
  [() => validateRomanInput(1), true], [() => validateRomanInput(3999), true],
  [() => validateRomanInput(0), false], [() => validateRomanInput(4000), false],
  [() => validateRomanInput(3.5), false], [() => validateRomanInput('7'), false],
  [() => validateRomanLiteral('MMMCMXCIX'), 3999], [() => validateRomanLiteral('IV'), 4],
  [() => validateRomanLiteral('IIII'), null], [() => validateRomanLiteral('ABC'), null],
];
for (const [fn, expect] of cases) {
  try {
    const got = fn();
    const ok = expect === true ? got === true : expect === false ? got === false : got === expect;
    if (!ok) { fail++; console.log('FAIL ' + fn.toString().slice(0, 60) + ' -> ' + got + ' expect ' + expect); }
  } catch (e) { fail++; console.log('FAIL threw ' + e.message); }
}
console.log(fail === 0 ? 'ALL PASS' : 'FAILED: ' + fail);
process.exit(fail === 0 ? 0 : 1);
`;

const VECTORS_JSON = JSON.stringify(
  {
    toRoman: [
      { n: 1, expect: 'I' }, { n: 4, expect: 'IV' }, { n: 9, expect: 'IX' },
      { n: 14, expect: 'XIV' }, { n: 40, expect: 'XL' }, { n: 90, expect: 'XC' },
      { n: 400, expect: 'CD' }, { n: 900, expect: 'CM' },
      { n: 1994, expect: 'MCMXCIV' }, { n: 2026, expect: 'MMXXVI' },
      { n: 3999, expect: 'MMMCMXCIX' },
    ],
    fromRoman: [
      { s: 'I', expect: 1 }, { s: 'IV', expect: 4 }, { s: 'MCMXCIV', expect: 1994 },
      { s: 'MMXXVI', expect: 2026 }, { s: 'MMMCMXCIX', expect: 3999 },
      { s: 'IIII', expect: 4, expectError: true }, { s: 'ABC', expect: 0, expectError: true },
      { s: '', expect: 0, expectError: true },
    ],
  },
  null,
  2,
);

const ROMAN_STUB = `'use strict';
// 基线桩：由开发任务实现。toRoman(n) 1..3999；fromRoman(s) 严格解析，非法输入抛 Error。
function toRoman(n) { throw new Error('not implemented'); }
function fromRoman(s) { throw new Error('not implemented'); }
module.exports = { toRoman, fromRoman };
`;

const VALIDATE_STUB = `'use strict';
// 基线桩：由子任务实现。validateRomanInput(n) 布尔；validateRomanLiteral(s) 合法返回整数，非法返回 null。
function validateRomanInput(n) { throw new Error('not implemented'); }
function validateRomanLiteral(s) { throw new Error('not implemented'); }
module.exports = { validateRomanInput, validateRomanLiteral };
`;

const OPENCODE_PROJECT_CONFIG = JSON.stringify(
  { model: 'zhipuai-coding-plan/glm-5.3-flash' },
  null,
  2,
) + '\n';

export interface Rail {
  readonly scenario: string;
  readonly tmpRoot: string;
  readonly repoDir: string;
  readonly repoReal: string;
  readonly repoId: string;
  readonly displayName: string;
  readonly baseCommit: string;
  readonly runId: string;
  readonly dbPath: string;
  readonly configPath: string;
  readonly archiveRoot: string;
  /** 本 rail 自建的 Orca 资源（收尾注销）。 */
  readonly orcaWorktrees: string[];
}

export async function buildRail(
  ledger: Ledger,
  scenario: string,
  stamp: string,
  opts: { withChildRepo?: boolean } = {},
): Promise<Rail> {
  const tmpRoot = fs.mkdtempSync(join('/', 'tmp', `gov-p04-${stamp}-${scenario}-`));
  const repoDir = join(tmpRoot, 'pilot-repo');
  await jj(tmpRoot, ['git', 'init', '--colocate', repoDir]);
  fs.writeFileSync(join(repoDir, 'check.js'), CHECK_JS);
  fs.writeFileSync(join(repoDir, 'TEST-VECTORS.json'), VECTORS_JSON);
  if (opts.withChildRepo === true) {
    fs.writeFileSync(join(repoDir, 'check-child.js'), CHECK_CHILD_JS);
  }
  fs.mkdirSync(join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(join(repoDir, 'src', 'roman.js'), ROMAN_STUB);
  if (opts.withChildRepo === true) {
    fs.writeFileSync(join(repoDir, 'src', 'validate.js'), VALIDATE_STUB);
  }
  fs.writeFileSync(join(repoDir, '.opencode.json'), OPENCODE_PROJECT_CONFIG);
  fs.writeFileSync(
    join(repoDir, 'README.md'),
    `# gov P0.4 试点仓（${scenario}）\n\n纯逻辑一次性仓库：实现 src/ 下的罗马数字工具使 check.js 全绿。\n`.trim() + '\n',
  );
  await jj(repoDir, ['commit', '-m', 'pilot base']);
  const baseCommit = await jjCommitId(repoDir, '@-');
  await jj(repoDir, ['bookmark', 'create', 'main', '-r', '@-']);
  const repoReal = fs.realpathSync(repoDir);

  const added = (await orcaJson(['repo', 'add', '--path', repoReal])) as {
    result: { repo: { id: string; displayName?: string } };
  };
  const repoId = String(added.result.repo.id);
  const displayName = added.result.repo.displayName ?? `pilot-repo-${scenario}`;

  const run = (await orcaJson([
    'orchestration',
    'run-create',
    '--objective',
    `gov P0.4 真实试点 ${scenario}`,
  ])) as { result: { runId: string } };

  const dbPath = join(tmpRoot, 'gov.db');
  const configPath = join(tmpRoot, `config-${scenario}.json`);
  const archiveRoot = join(tmpRoot, 'archive');
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        repos: [{ repoId: `pilot-${scenario}`, hostPath: repoDir, targets: ['main'] }],
        archiveRoot,
      },
      null,
      2,
    ),
  );
  const rail: Rail = {
    scenario,
    tmpRoot,
    repoDir,
    repoReal,
    repoId,
    displayName,
    baseCommit,
    runId: run.result.runId,
    dbPath,
    configPath,
    archiveRoot,
    orcaWorktrees: [],
  };
  ledger.record(scenario, 'rail 建立与 Orca 注册', 'note', {
    tmpRoot,
    repoReal,
    repoId,
    displayName,
    baseCommit,
    runId: rail.runId,
  });
  return rail;
}

// ---------------------------------------------------------------------------
// Orca 放置桥：真实适配器透传 + workerStart 放置翻译（见文件头）
// ---------------------------------------------------------------------------

export interface PilotPortOpts {
  readonly rail: Rail;
  readonly ledger: Ledger;
  /**
   * opencode 派工显式模型（--model）。本机全局 opencode 配置的默认模型指向
   * 已过期的 OpenCode Console key；项目级 .opencode.json 的 model 会被全局
   * 配置压过（实测），结构化 worker 因此必须显式传模型。模型选择是宿主/派工
   * 策略（gov 任务书 agentPolicy 只约定 agent 种类），不进治理数据。
   */
  readonly opencodeModel?: string;
}

export async function createPilotOrcaPort(opts: PilotPortOpts) {
  const { createOrcaAdapter, predictWorktreePath } = await import('../../../src/adapters/orca.ts');
  const { seedClaudeWorkspaceTrust } = await import('./trust.ts');
  const real = createOrcaAdapter();
  const { rail, ledger } = opts;
  let dispatchSeq = 0;
  // 评审派工载体：Orca 1.4.255 每任务单活派工（发现 G，实测
  // task_not_startable），开发派工未结算时不能在同一 task 上再派评审员；
  // 评审员按旧 runbook 形态落到同 Run 的独立评审 task（gov 侧只记 dispatchId）。
  // 每次评审派工新建一个评审 task：上一轮评审派工在任务收尾清理前仍存活，
  // 复用同一评审 task 会再次撞单活派工（S2 多轮评审需要）。
  let reviewTaskSeq = 0;
  async function newReviewTask(govTaskId: string): Promise<string> {
    reviewTaskSeq += 1;
    // 发现 N 同防：评审 task 创建前钉 caller 绑定。
    await orcaJson(['orchestration', 'run-use', '--id', rail.runId]).catch(() => undefined);
    const created = await orcaJson([
      'orchestration',
      'task-create',
      '--run',
      rail.runId,
      '--spec',
      `独立评审任务（第 ${reviewTaskSeq} 轮）：审查 gov 任务 ${govTaskId} 的受审提交。等待协调者消息中的评审指令，未收到指令前保持空闲。`,
      '--task-title',
      `gov review ${govTaskId} r${reviewTaskSeq}`,
    ]);
    const taskId = String((created['result'] as Record<string, unknown>)['taskId'] ?? '');
    if (taskId.length === 0) {
      throw new Error(`评审 task 创建失败: ${JSON.stringify(created).slice(0, 200)}`);
    }
    ledger.record(rail.scenario, '评审独立 task 创建（发现 G 载体）', 'orca', { govTaskId, reviewTaskId: taskId, round: reviewTaskSeq });
    return taskId;
  }

  const port = {
    ...real,
    async taskCreate(input: Parameters<typeof real.taskCreate>[0]) {
      // 发现 N（rev3f s5 取证）：task-create 的 --run 在 1.4.255 被机器级
      // caller 绑定压过——s5 双 run-create 后绑定指向后建 run，hA 的三个
      // declare 的 task 全部落进 s5b 的 run（task-list 实证），worker-start
      // 按 --run 查询即 task_not_found。单 rail 场景绑定恰与目标一致故 s1–s4
      // 未暴露。修法：每次 task 变更前显式 run-use 钉回本 rail 的 run。
      await orcaJson(['orchestration', 'run-use', '--id', rail.runId]).catch(() => undefined);
      const spec = `${input.spec}\n\n你是 gov 治理链路的受派 worker。等待协调者经消息发来的具体工作指令后再动手；指令到达前保持空闲。完成后按指令中的回报契约回报，然后停止。`;
      const args = [
        'orchestration',
        'task-create',
        '--run',
        rail.runId,
        '--spec',
        spec,
      ];
      if (input.taskTitle !== undefined) {
        args.push('--task-title', input.taskTitle);
      }
      if (input.deps !== undefined && input.deps.length > 0) {
        args.push('--deps', JSON.stringify(input.deps));
      }
      if (input.parent !== undefined) {
        args.push('--parent', input.parent);
      }
      const created = await orcaJson(args);
      const result = created['result'] as Record<string, unknown>;
      return {
        ok: true as const,
        raw: {
          task: {
            id: String(result['taskId'] ?? ''),
            status: String(result['status'] ?? ''),
          },
        },
      };
    },
    async workerStart(input: {
      readonly task: string;
      readonly worktree: string;
      readonly agent?: string | undefined;
      readonly terminal?: string | undefined;
      readonly retryOf?: string | undefined;
      readonly repo?: string | undefined;
      readonly name?: string | undefined;
    }) {
      const wantsPath = input.worktree.startsWith('path:');
      if (!wantsPath) {
        return real.workerStart({
          task: input.task,
          worktree: input.worktree,
          ...(input.agent !== undefined ? { agent: input.agent } : {}),
          ...(input.terminal !== undefined ? { terminal: input.terminal } : {}),
          ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
          ...(input.repo !== undefined ? { repo: input.repo } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
        });
      }
      dispatchSeq += 1;
      const govWs = input.worktree.slice('path:'.length);
      const isClaude = input.agent === 'claude';
      const role = isClaude ? 'rev' : 'dev';
      const name = `p04-${rail.scenario}-${role}-${dispatchSeq}-${randomBytes(2).toString('hex')}`;
      const predicted = predictWorktreePath(rail.displayName, name);
      if (isClaude) {
        seedClaudeWorkspaceTrust([predicted]);
      }
      // 放置载体分岔：
      // - opencode（开发）：--model 需要已存在工作树（Orca 拒绝 new-child+model，
      //   capability_unsupported 实测），故落在注册仓根工作区（path: 可解析）；
      //   工作对象仍以绝对路径（gov 工作区）经派工后消息下达。
      // - claude（评审）：new-child 真实工作树 + 信任种子（无 --model 需求）。
      const placedWorktree = isClaude ? predicted : rail.repoReal;
      const targetTask = isClaude ? await newReviewTask(input.task) : input.task;
      // 发现 N 同防：worker-start 前把 caller 绑定钉回本 rail 的 run。
      await orcaJson(['orchestration', 'run-use', '--id', rail.runId]).catch(() => undefined);
      // --run 必带：不带时 task 按调用方当前 Run 上下文解析，而机器级 caller
      // 绑定会被并发编排方移动（发现 F 实测 task_not_found）。
      const args = [
        'orchestration',
        'worker-start',
        '--run',
        rail.runId,
        '--task',
        targetTask,
        '--worktree',
        isClaude ? 'new-child' : `path:${rail.repoReal}`,
        ...(isClaude ? ['--repo', rail.repoReal, '--name', name] : []),
        '--agent',
        input.agent ?? 'opencode',
      ];
      if (!isClaude && opts.opencodeModel !== undefined) {
        args.push('--model', opts.opencodeModel);
      }
      if (input.retryOf !== undefined) {
        args.push('--retry-of', input.retryOf);
      }
      const envelope = await orcaJson(args);
      const result = envelope['result'] as Record<string, unknown>;
      const terminal = typeof result['terminal'] === 'string' ? result['terminal'] : undefined;
      const raw: WorkerStartReceipt = {
        dispatchId: String(result['dispatchId'] ?? ''),
        state: String(result['state'] ?? 'unknown'),
        runId: String(result['runId'] ?? ''),
        taskId: String(result['taskId'] ?? input.task),
        ...(terminal !== undefined ? { terminal, terminalHandle: terminal } : {}),
        ...(typeof result['sessionId'] === 'string' ? { sessionId: result['sessionId'] } : {}),
        effects: [],
        residualResources: [],
        ...(result['failedStage'] !== undefined ? { failedStage: String(result['failedStage']) } : {}),
        ...(result['lastError'] !== undefined ? { lastError: String(result['lastError']) } : {}),
      };
      const started = { ok: true as const, raw };
      if (isClaude) {
        rail.orcaWorktrees.push(predicted);
      }
      ledger.record(rail.scenario, 'workerStart 放置翻译（真实派工）', 'orca', {
        requestedWorktree: input.worktree,
        requestedAgent: input.agent ?? '(unset)',
        govWorkspace: govWs,
        placedWorktree,
        ...(isClaude ? {} : { model: opts.opencodeModel ?? null }),
        dispatchId: started.raw['dispatchId'],
        state: started.raw['state'],
        note: 'path: 选择器对 jj workspace 不可解析（发现 A）；派工为同仓 new-child 真实工作树，工作对象以绝对路径在派工后消息下达',
      });
      return started;
    },
  };
  return { port, real };
}

// ---------------------------------------------------------------------------
// 消息面：协调者 ↔ worker（真实 Orca 消息通道）
// ---------------------------------------------------------------------------

/**
 * 把机器级 caller 绑定钉到目标 run（发现 N 的 declare 面补丁）：server.ts 的
 * declare 动作内部自建**裸 orca 适配器**（不经试点 port），其 taskCreate 不带
 * --run——task 落点完全由机器级 caller 绑定决定（s5 双 run-create 后绑定=后
 * 建 run，A 的任务全落 B）。驱动在每次 declare API 调用前显式钉绑定，声明
 * 落点即确定。实测（driver cwd 下 run-use+task-create）：钉后创建按目标落。
 */
export async function pinRunBinding(runId: string): Promise<void> {
  const env = await orcaJson(['orchestration', 'run-use', '--id', runId]);
  const bound = (env['result'] as { runId?: string }).runId;
  if (bound !== runId) {
    throw new Error(`run-use 钉绑定失败: 期望 ${runId} 实际 ${String(bound)}`);
  }
}

export async function sendToWorker(
  runId: string,
  dispatchId: string,
  subject: string,
  body: string,
): Promise<void> {
  await orcaJson([
    'orchestration',
    'send',
    '--run',
    runId,
    '--to',
    `dispatch:${dispatchId}`,
    '--type',
    'status',
    '--subject',
    subject,
    '--body',
    body,
  ]);
}

export interface RunMessage {
  readonly deliveryId: string;
  readonly type: string;
  readonly subject: string;
  readonly body: string;
  readonly fromDispatch?: string | undefined;
}

/**
 * 驱动进程级已见投递集合（rev4b s2 实证补）：Run 邮箱是无 ack 的留置面，
 * 同一派工跨轮次（退回后返工、容忍轮修正）的上一轮 merge_ready/review_report
 * 会被下一轮 awaitWorkerReport 立刻重配——轮内秒回「回报」、开发指令从未
 * 被执行、submit 走幂等旧回执。集合跨调用共享，杜绝同投递二次消费。
 */
const seenDeliveriesGlobal = new Set<string>();

/**
 * 只读收件箱轮询（`orchestration inbox --terminal run:<id>`，实测不受 caller
 * 围栏影响）。不用 `check`：check 是认领式变更，会被机器级 caller 绑定围栏
 * 拒绝（发现 F：绑定被并发编排方移动时跨 Run 轮询全断），且无 ack 的消息
 * 保留在 inbox 里正好作为审计面（按 id 去重）。
 *
 * 必须 `--full`（发现 J，rev2 复盘实证）：默认视图每条 body 只保留 200 字符
 * 预览并追加 "(truncated; --full)" 尾注——真实回报 body 普遍超 200 字符，
 * 截断后 GOV-REPORT 闭合标记丢失、JSON 残缺，解析必然失败（rev2 轮 s1/s2
 * 即死于此，此前归因「邮箱竞态/转义」并不完整）。
 */
export async function readRunMessages(runId: string): Promise<RunMessage[]> {
  const envelope = await orcaJson([
    'orchestration', 'inbox', '--terminal', `run:${runId}`, '--limit', '50', '--full',
  ]);
  const result = envelope['result'] as { messages?: unknown[] } | undefined;
  const raw = result?.messages ?? [];
  const out: RunMessage[] = [];
  for (const m of raw as Record<string, unknown>[]) {
    const payloadDispatch = (m['payload'] as Record<string, unknown> | undefined)?.['dispatchId'];
    out.push({
      deliveryId: String(m['id'] ?? ''),
      type: String(m['type'] ?? ''),
      subject: String(m['subject'] ?? ''),
      body: String(m['body'] ?? ''),
      fromDispatch:
        typeof payloadDispatch === 'string'
          ? payloadDispatch
          : typeof m['from'] === 'string'
            ? m['from']
            : typeof m['from_handle'] === 'string'
              ? m['from_handle']
              : undefined,
    });
  }
  return out;
}

/** 轮询 Run 邮箱直到出现目标 subject 前缀的消息（含标记 JSON 解析）。 */
export async function awaitWorkerReport(
  ledger: Ledger,
  scenario: string,
  runId: string,
  subjectPrefix: string,
  timeoutMs: number,
  opts: {
    nudgeDispatch?: string;
    continueOrder?: string;
    /** 停滞重派：task id（--retry-of 当前派工）+ 重派后重发的完整工作指令。 */
    retryTask?: string | undefined;
    retryOrder?: string;
    repoReal?: string;
    model?: string;
    /** 重派后回写新 dispatchId（调用方后续轮次用）。 */
    onRedispatch?: (dispatchId: string) => void;
  } = {},
): Promise<{ message: RunMessage; report: Record<string, unknown> }> {
  const deadline = Date.now() + timeoutMs;
  const roundStartedAt = Date.now();
  const seenDeliveries = seenDeliveriesGlobal;
  const parseFailedDeliveries = new Set<string>();
  let continueSent = 0;
  let redispatches = 0;
  const MAX_CONTINUE = 1;
  const MAX_REDISPATCH = 2;
  const ERROR_HINTS = /rate|限流|频率|too many|429|ECONNRESET|timeout|expired|error|失败/i;
  let lastProgressAt = Date.now();
  let currentDispatch = opts.nudgeDispatch ?? null;
  let pollCount = 0;
  // 邮箱回报必须按派工收口（rev3f s4 实证）：Run 邮箱是无 ack 的留置面，同
  // run 内先前轮次/其它派工的同主题消息（如父任务早前的 merge_ready）会被
  // 主题前缀匹配错当本轮回报——s4 子任务 3 轮「秒回报秒核验失败」即此。按
  // 当前派工的 dispatch id / terminal id 双形匹配（status 消息 from=structworker
  // 终端 id，worker_done from=ctx 派工 id，实测两形并存）。
  let expectedFrom: Set<string> = new Set();
  async function resolveExpectedFrom(): Promise<void> {
    if (currentDispatch === null) {
      return;
    }
    expectedFrom = new Set([currentDispatch]);
    const show = await orcaJson(['orchestration', 'worker-show', '--dispatch', currentDispatch]).catch(() => undefined);
    const terminal = (show?.['result'] as { terminal?: string } | undefined)?.terminal;
    if (typeof terminal === 'string' && terminal.length > 0) {
      expectedFrom.add(terminal);
    }
  }
  await resolveExpectedFrom();
  while (Date.now() < deadline) {
    const messages = await readRunMessages(runId);
    let sawProviderTrouble = false;
    for (const m of messages) {
      const isNew = !seenDeliveries.has(m.deliveryId);
      if (isNew) {
        seenDeliveries.add(m.deliveryId);
        lastProgressAt = Date.now();
        ledger.record(scenario, `Run 消息: ${m.subject.slice(0, 60)}`, 'worker', {
          type: m.type,
          subject: m.subject,
          bodyPreview: m.body.slice(0, 400),
          fromDispatch: m.fromDispatch ?? null,
        });
        if (m.subject.trim().length === 0 || ERROR_HINTS.test(m.subject) || ERROR_HINTS.test(m.body.slice(0, 200))) {
          sawProviderTrouble = true;
        }
      }
      const fromOk =
        expectedFrom.size === 0 ||
        m.fromDispatch === undefined ||
        (m.fromDispatch !== undefined && expectedFrom.has(m.fromDispatch));
      // 只有「本轮之后新到的投递」才可能成为回报（rev4d s2 实证补：全局
      // 去重集此前只压了日志，匹配没挡——上一轮的 merge_ready 在第一轮轮询
      // 就被重配返回，520ms 内「完成」返工）。旧投递只参与停滞观测。
      if (isNew && m.subject.startsWith(subjectPrefix) && fromOk) {
        try {
          const report = parseGovReport(m.body);
          return { message: m, report };
        } catch (err) {
          // 解析失败不中断轮询，交给 transcript 兜底通道提取完整回报；anomaly
          // 按投递 id 只记一次（消息无 ack 会留在 inbox，重复记录只会刷屏）。
          if (!parseFailedDeliveries.has(m.deliveryId)) {
            parseFailedDeliveries.add(m.deliveryId);
            ledger.record(scenario, '邮箱回报解析失败→转投 transcript 兜底', 'anomaly', {
              subject: m.subject,
              bodyPreview: m.body.slice(0, 300),
              error: String(err).slice(0, 200),
            });
          }
        }
      }
    }
    // 停滞处置（限流 turn 失败不产邮箱消息，实测）：先退避+继续指令一次；
    // 仍停滞则停止释放旧派工并 --retry-of 重派（新会话）+ 重发工作指令。
    if (currentDispatch !== null && (sawProviderTrouble || Date.now() - lastProgressAt > 120_000)) {
      const show = await orcaJson(['orchestration', 'worker-show', '--dispatch', currentDispatch]).catch(
        () => undefined,
      );
      const worker = (show?.['result'] ?? {}) as { state?: string; activity?: string; liveness?: string };
      const stalled =
        sawProviderTrouble ||
        worker.state === 'failed' ||
        (worker.state === 'ready' && worker.activity === 'idle' && Date.now() - lastProgressAt > 120_000);
      if (stalled) {
        if (continueSent < MAX_CONTINUE) {
          continueSent += 1;
          ledger.record(scenario, `worker 疑似停滞→退避后发继续指令(${continueSent}/${MAX_CONTINUE})`, 'anomaly', {
            dispatch: currentDispatch,
            workerShow: worker,
          });
          await new Promise((resolve) => setTimeout(resolve, 90_000));
          await sendToWorker(
            runId,
            currentDispatch,
            'gov:continue',
            opts.continueOrder ?? '继续执行上一条工作指令；如已完成，按其回报契约发送回报消息；不要重新开始。',
          ).catch(() => undefined);
          lastProgressAt = Date.now();
        } else if (redispatches < MAX_REDISPATCH && opts.retryTask !== undefined && opts.retryOrder !== undefined) {
          redispatches += 1;
          const oldDispatch = currentDispatch;
          ledger.record(scenario, `继续指令未唤起→停止释放旧派工并 --retry-of 重派(${redispatches}/${MAX_REDISPATCH})`, 'anomaly', {
            oldDispatch,
            workerShow: worker,
          });
          await orcaJson(['orchestration', 'worker-stop', '--dispatch', oldDispatch]).catch(() => undefined);
          await orcaJson(['orchestration', 'worker-release', '--dispatch', oldDispatch]).catch(() => undefined);
          const started = await orcaJson([
            'orchestration',
            'worker-start',
            '--run',
            runId,
            '--task',
            opts.retryTask,
            '--worktree',
            `path:${opts.repoReal ?? ''}`,
            '--agent',
            'opencode',
            ...(opts.model !== undefined ? ['--model', opts.model] : []),
            '--retry-of',
            oldDispatch,
          ]);
          const result = started['result'] as Record<string, unknown>;
          currentDispatch = String(result['dispatchId'] ?? '');
          opts.onRedispatch?.(currentDispatch);
          await resolveExpectedFrom();
          await sendToWorker(runId, currentDispatch, 'gov:work-order', opts.retryOrder).catch(() => undefined);
          ledger.record(scenario, '重派完成+工作指令已重发', 'orca', {
            newDispatch: currentDispatch,
            state: result['state'],
          });
          lastProgressAt = Date.now();
          continueSent = 0;
        }
      }
    }
    // 兜底通道（发现 H：status 消息可能被 Run 邮箱的其它 check 消费者抢先取走，
    // 实测 handled=True 而轮询从未见到）：每两个周期扫一次派工 transcript，
    // 从 send 命令/worker_done 正文里直接提取 GOV-REPORT 标记 JSON。
    pollCount += 1;
    if (currentDispatch !== null && pollCount % 2 === 0) {
      const extracted = await extractReportFromTranscript(currentDispatch, roundStartedAt).catch(() => null);
      if (extracted !== null) {
        ledger.record(scenario, `回报经 transcript 兜底通道取得（邮箱被竞态消费）`, 'worker', {
          dispatch: currentDispatch,
          reportPreview: JSON.stringify(extracted).slice(0, 300),
        });
        return { message: { deliveryId: `transcript:${currentDispatch}`, type: 'transcript', subject: subjectPrefix, body: '' }, report: extracted };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
  throw new Error(`等待 worker 回报超时(${subjectPrefix}, ${timeoutMs}ms)`);
}

/**
 * 从派工 transcript 提取最后一个 GOV-REPORT 标记 JSON。**只扫 assistant 侧**：
 * worker 实际执行 `orca orchestration send` 走 tool-call 块（rev2 复盘实证：
 * 标记在 `input.command` 里）；而 user 侧的入站消息含工作指令模板本身——
 * 模板自带一对标记与占位 JSON（rev3b 实证：模型通道被限流、worker 零 turn，
 * 兜底却从指令模板里「提取」出占位回报，把停滞伪造成完成）。user 消息一律
 * 排除，assistant 的 tool-call input（command 原文）与 text 叙述才入扫描面。
 * **时间下界**（rev4c s2 实证补）：同派工跨轮次时，transcript 里留着的上一
 * 轮 send 命令会被再次提取成「本轮回报」——只认 sinceTs 之后产生的消息。
 */
async function extractReportFromTranscript(
  dispatchId: string,
  sinceTs = 0,
): Promise<Record<string, unknown> | null> {
  const envelope = await orcaJson(['orchestration', 'worker-read', '--dispatch', dispatchId, '--limit', '200']);
  const transcript = (envelope['result'] as { transcript?: { messages?: unknown[] } }).transcript;
  const messages = transcript?.messages ?? [];
  const texts: string[] = [];
  for (const m of messages as { role?: unknown; timestamp?: unknown; blocks?: { type?: unknown; text?: unknown }[] }[]) {
    if (m.role !== 'assistant') {
      continue;
    }
    if (typeof m.timestamp === 'number' && m.timestamp <= sinceTs) {
      continue;
    }
    for (const b of m.blocks ?? []) {
      if (typeof b.text === 'string') {
        texts.push(b.text);
      } else {
        const asInput = (b as { input?: { command?: unknown } }).input;
        if (asInput !== undefined) {
          // command 原文直接用；整体 stringify 会把引号转义成 \"，标记内的
          // JSON 就无法直接 parse 了。
          texts.push(typeof asInput.command === 'string' ? asInput.command : JSON.stringify(asInput));
        }
      }
    }
  }
  const joined = texts.join('\n');
  const re = /<<<GOV-REPORT\s*([\s\S]*?)\s*GOV-REPORT>{2,3}/g;
  let last: Record<string, unknown> | null = null;
  let match: RegExpExecArray | null;
  while ((match = re.exec(joined)) !== null) {
    try {
      const payload = match[1]!.trim().replace(/^\\n+/, '').replace(/\\n+$/, '');
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if ('exitCode' in parsed || 'artifactSha256' in parsed || 'verdict' in parsed) {
        last = parsed;
      }
    } catch {
      // 单个坏块跳过，继续找下一个标记。
    }
  }
  return last;
}

/**
 * 提取 GOV-REPORT 标记间的 JSON。标记闭合端容忍 2–3 个 `>`（实测 worker 偶发
 * 少写一个）、容忍 markdown 代码栅栏与前后空白；无标记时退化为「含已知键的
 * 首个 JSON 对象」启发式（dev: exitCode/artifactSha256；review: verdict）。
 */
export function parseGovReport(body: string): Record<string, unknown> {
  const unescaped = body
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  const fence = /```[a-z]*\s*([\s\S]*?)```/i.exec(unescaped);
  const candidates = [unescaped, ...(fence !== null ? [fence[1]!] : [])];
  for (const text of candidates) {
    const match = /<<<GOV-REPORT\s*([\s\S]*?)\s*GOV-REPORT>{2,3}/.exec(text);
    if (match !== null) {
      // worker 常把模板里的换行按字面复制成 '\n' 两个字符（实测），先剥掉包裹层再解析。
      const payload = match[1]!.trim().replace(/^\\n+/, '').replace(/\\n+$/, '');
      return JSON.parse(payload) as Record<string, unknown>;
    }
  }
  for (const text of candidates) {
    const start = text.indexOf('{');
    while (start !== -1) {
      for (let end = text.lastIndexOf('}'); end > start; end = text.lastIndexOf('}', end - 1)) {
        try {
          const parsed = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
          if (
            'exitCode' in parsed ||
            'artifactSha256' in parsed ||
            'verdict' in parsed
          ) {
            return parsed;
          }
        } catch {
          // 继续收缩窗口尝试。
        }
      }
      break;
    }
  }
  throw new Error(`回报缺 GOV-REPORT 标记且无可用 JSON: ${body.slice(0, 200)}`);
}

// ---------------------------------------------------------------------------
// 工作指令模板
// ---------------------------------------------------------------------------

export interface DevOrderInput {
  readonly wsPath: string;
  readonly scenario: string;
  /** null = 一次性完成全部；字符串数组 = 分轮实现说明（S2 用）。 */
  readonly phase?: string;
  /** 自检/验收命令（s4 子任务为 node check-child.js）。 */
  readonly checkCmd?: string;
  /** 产物文件（s4 子任务为 out/report-child.md）。 */
  readonly artifactRel?: string;
}

export function devOrderText(input: DevOrderInput): string {
  const phase =
    input.phase ??
    '一次性完成全部实现：toRoman(n)（1..3999 整数转罗马数字，非法输入抛 RangeError）与 fromRoman(s)（严格解析，非法字面量抛 Error）。';
  const checkCmd = input.checkCmd ?? 'node check.js';
  const artifactRel = input.artifactRel ?? 'out/report.md';
  return [
    `你是 gov 治理试点（场景 ${input.scenario}）的开发执行者，本消息即工作指令。`,
    `唯一工作目录（所有文件读写只在这里）：${input.wsPath}`,
    '范围约束：只允许创建/修改该目录下 src/ 与 out/ 中的文件；禁止改动 check.js、check-child.js、TEST-VECTORS.json；禁止运行任何 git 或 jj 命令（版本操作全部由治理系统完成）。',
    `本轮实现内容：${phase}`,
    `自检：在该目录下运行 \`${checkCmd}\`，记录实际输出与退出码——一次性完成全部实现的轮次必须 ALL PASS（退出码 0）；分轮实现（本轮说明写了「预期不全绿」）按实际结果如实记录。`,
    `产出 ${artifactRel}：包含实现说明、${checkCmd} 的实际输出原文（不是计划输出）、遗留问题（无则写"无"）。`,
    '顺序要求：先完成全部代码与报告文件的编写并保存，最后一步才计算哈希并回报；报告中不得留占位内容（TBD/待填/示例输出等）。',
    '完成后按以下契约回报（把 JSON 换成实际值，标记行必须原样保留，整体作为 --body 的值）：',
    `orca orchestration send --type status --subject "gov:merge_ready" --body "<<<GOV-REPORT\\n{"exitCode":0,"artifactSha256":"SHASUM_HEX_64","summary":"<一句话>"}\\nGOV-REPORT>>>"`,
    '回报只按上面的 send 命令原样发（必要时加 --run 与会话参数），不要改用 orchestration reply 等其它子命令——reply 的回执不会落进协调者轮询的 Run 邮箱（实测）。',
    '回报值如实：示例中的 0 只是格式示例——exitCode 填本轮实际退出码（分轮实现不为 0 是正常的，禁止为凑 0 修改实现或谎报）；gov 校验证据与工作区的一致性，不是数值本身。',
    `artifactSha256 填法：先运行 \`shasum -a 256 ${artifactRel}\`，把输出开头的 64 位十六进制串原样粘贴（只能含 0-9a-f，禁止粘贴尖括号说明、文件名或汉字）；不要把哈希写进报告本身。`,
    `核验声明：协调者在接受回报前会独立核验——重新计算工作目录中 ${artifactRel} 的 sha256、比对工作区树差异、复跑验收命令。回报值与工作区实况不符（文件不存在/哈希不符/树无差异）视为无效回报，将被退回重做并记录在案；只发消息不落盘不算完成。`,
    '回报后停止：不运行 git/jj、不再发其他消息、保持空闲等待后续指令（你的派工由治理系统在合并确认后结算，不需要发 worker_done）。',
  ].join('\n');
}

export interface ReviewerOrderInput {
  readonly scenario: string;
  readonly reviewWsPath: string;
  readonly commitId: string;
  readonly baseCommitId: string;
  readonly round: number;
  readonly criteria: readonly { criterionId: string; type: string }[];
  readonly extra?: string;
}

export function reviewerOrderText(input: ReviewerOrderInput): string {
  const criteriaList = input.criteria.map((c) => `${c.criterionId}(${c.type})`).join(', ');
  return [
    `你是 gov 治理试点（场景 ${input.scenario}）第 ${input.round} 轮独立评审者，本消息即评审指令。`,
    `受审提交：${input.commitId}（基线 ${input.baseCommitId}）。`,
    `评审工作区（只读纪律）：${input.reviewWsPath}`,
    '严禁在该目录及其任何子目录创建、修改、删除文件——包括把命令输出重定向到该目录下的文件；评审工作副本偏离受审提交即评审整体作废（上轮即因此作废重建）。需要临时文件一律放 /tmp。',
    '命令纪律（重要，本仓是 git/jj colocated）：不要运行任何裸 git 命令（git status/log/diff 会刷新 .git/index，触发 jj 重快照出新工作副本提交，即使内容零改动也会导致评审作废）；也不要运行 jj。对比内容用 `diff`、读文件、或 `git --no-optional-locks <子命令>`；校验用 node/shasum。',
    '评审步骤：',
    `1. 在该目录运行 \`node check.js\`，记录退出码与输出。`,
    `2. 运行 \`shasum -a 256 ${input.reviewWsPath}/out/report.md\` 记录哈希。`,
    '3. 审读 src/roman.js 实现与 out/report.md：对照任务要求（toRoman 1..3999、非法输入抛错；fromRoman 严格解析、非法字面量抛 Error；报告如实）。',
    input.extra ?? '',
    '结论契约（两步回报，都要做）：',
    '第一步：发送 status 消息（协调者邮箱）：',
    'orca orchestration send --type status --subject "gov:review_report" --body "<<<GOV-REPORT\\n{"verdict":"approved|changes_requested","reasonClass":"code|evidence|process","findings":[{"severity":"low|medium|high|critical","note":"...","disposition":"OPEN|PARKED|RESOLVED","parkedReason":"PARKED 时必填"}],"evidence":[{"criterionId":"...","exitCode":0},{"criterionId":"...","artifactHash":"..."},{"criterionId":"...","manualDecisionId":"..."}],"reportRef":"gov-pilot-' + input.scenario + '-r' + input.round + '"}\\nGOV-REPORT>>>"',
    '第二步：按上方「CLI COMMANDS」一节 Finish 的说明发送一次 worker_done：--outcome succeeded，--body 放与第一步完全相同的 GOV-REPORT 标记 JSON（这是回执的持久通道，必做）。',
    'orca orchestration send --type status --subject "gov:review_report" --body "<<<GOV-REPORT\\n{"verdict":"approved|changes_requested","reasonClass":"code|evidence|process","findings":[{"severity":"low|medium|high|critical","note":"...","disposition":"OPEN|PARKED|RESOLVED","parkedReason":"PARKED 时必填"}],"evidence":[{"criterionId":"...","exitCode":0},{"criterionId":"...","artifactHash":"..."},{"criterionId":"...","manualDecisionId":"..."}],"reportRef":"gov-pilot-' + input.scenario + '-r' + input.round + '"}\\nGOV-REPORT>>>"',
    `证据必须覆盖任务书每条验收标准：${criteriaList}。`,
    '回报后停止，保持空闲。',
  ]
    .filter((line) => line.length > 0)
    .join('\n');
}

// ---------------------------------------------------------------------------
// 资源基线与收尾
// ---------------------------------------------------------------------------

export interface Baseline {
  readonly at: string;
  readonly dockerGovContainers: string[];
  readonly tmpGovDirs: string[];
  readonly orcaWorktrees: string[];
  readonly orcaRepos: string[];
}

export async function captureBaseline(label: string): Promise<Baseline> {
  const { stdout: ps } = await execFileAsync('/usr/local/bin/docker', ['ps', '-a', '--format', '{{.Names}}'], {
    encoding: 'utf8',
  });
  const tmp = fs.readdirSync('/tmp').filter((d) => d.startsWith('gov-p04-') || d.startsWith('gov-vm-keys'));
  const wt = (await orcaJson(['worktree', 'list'])) as {
    result: { worktrees: { path: string }[] };
  };
  const repos = (await orcaJson(['repo', 'list'])) as {
    result: { repos: { id: string; path?: string; displayName?: string }[] };
  };
  const baseline: Baseline = {
    at: new Date().toISOString(),
    dockerGovContainers: ps.split('\n').filter((n) => n.startsWith('gov-')),
    tmpGovDirs: tmp,
    orcaWorktrees: wt.result.worktrees.map((w) => w.path),
    orcaRepos: repos.result.repos.map((r) => `${r.id}:${r.displayName ?? r.path ?? ''}`),
  };
  fs.writeFileSync(`/tmp/gov-p04-baseline-${label}.json`, JSON.stringify(baseline, null, 2));
  return baseline;
}

/** rail 收尾：注销自建工作树与注册仓、删临时目录（容器/jj 工作区由治理清理面负责）。 */
export async function teardownRail(ledger: Ledger, rail: Rail): Promise<string[]> {
  const errors: string[] = [];
  for (const wtPath of rail.orcaWorktrees) {
    try {
      await orcaJson(['worktree', 'rm', '--worktree', `path:${wtPath}`, '--force']);
    } catch (err) {
      errors.push(`worktree rm ${wtPath}: ${(err as Error).message.slice(0, 120)}`);
    }
  }
  try {
    await orcaJson(['project', 'setup-delete', '--setup', rail.repoId, '--force']);
  } catch (err) {
    errors.push(`setup-delete ${rail.repoId}: ${(err as Error).message.slice(0, 120)}`);
  }
  try {
    fs.rmSync(rail.tmpRoot, { recursive: true, force: true });
  } catch (err) {
    errors.push(`rm ${rail.tmpRoot}: ${(err as Error).message.slice(0, 120)}`);
  }
  ledger.record(rail.scenario, 'rail 收尾（Orca 工作树/注册仓/临时目录）', 'note', {
    worktrees: rail.orcaWorktrees,
    repoId: rail.repoId,
    errors,
  });
  return errors;
}
