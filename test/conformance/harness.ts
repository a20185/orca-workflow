/**
 * T6.1 全量一致性套件的记录、资源基准与两轮对照设施（test/conformance/）。
 *
 * 职责（无外部动作：探测面全部只读）：
 * 1. 场景记录——每个场景一条 ScenarioRecord（结论级 check 序列 + 任务/操作/外部
 *    ID + 残余资源），失败也记录并继续后续场景（无首个失败即停止）。
 * 2. 资源基准——轮前/轮后各采集一次（docker gov- 容器、/tmp gov- 目录、Orca
 *    工作树面、本轮派工终端面、测试库最终状态），轮后与轮前比对，差异即未回基准。
 * 3. 两轮对照——第二轮执行结束时与上一轮 results.json 逐场景比对：状态/身份/
 *    证据/清理结论必须一致；时延类字段与一次性外部 ID（派工号/提交号/容器名）
 *    不参与比对，只按记录键与结论比对。compare.ts 复用同一函数供离线复核。
 *
 * 结果目录：test/conformance/results/round-<N>/（N 自增；内容为运行产物，
 * .gitignore 忽略，按简报保留在本机供复核）。
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const RESULTS_ROOT = join(import.meta.dirname, 'results');

export const CATEGORIES = ['state', 'identity', 'evidence', 'versioning', 'recovery', 'isolation', 'cleanup'] as const;
export type Category = (typeof CATEGORIES)[number];

export interface CheckResult {
  readonly name: string;
  readonly ok: boolean;
  /** 结论级说明（错误码/状态/计数），不携带一次性外部 ID。 */
  readonly detail?: string;
}

export interface ScenarioRecord {
  readonly id: string;
  readonly category: Category;
  readonly name: string;
  status: 'PASS' | 'FAIL';
  readonly checks: CheckResult[];
  /** 失败证据束：任务、操作、外部 ID 与残余资源（简报验收规则的失败报告面）。 */
  readonly taskIds: string[];
  readonly operationIds: string[];
  readonly externalIds: Record<string, string>;
  readonly residuals: string[];
  failure?: { readonly message: string };
}

export interface RoundResults {
  readonly round: number;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly environment: Record<string, string>;
  readonly scenarios: ScenarioRecord[];
  readonly totals: { readonly total: number; readonly passed: number; readonly failed: number };
}

/** 基准快照：全部为「我的资源过滤后」的面 + 全局面计数的 informational 记录。 */
export interface Baseline {
  readonly dockerGovContainers: readonly string[];
  readonly tmpGovDirs: readonly string[];
  readonly orcaWorktreesMine: readonly string[];
  readonly orcaWorkerStatesMine: readonly string[];
  readonly orcaWorkerStatesAllCounts: Readonly<Record<string, number>>;
}

export interface BaselineDelta {
  readonly dockerAdded: readonly string[];
  readonly dockerRemoved: readonly string[];
  readonly tmpAdded: readonly string[];
  readonly tmpRemoved: readonly string[];
  readonly orcaWorktreesRemaining: readonly string[];
  readonly orcaWorkersStillActive: readonly string[];
}

function dockerBin(): string {
  for (const candidate of ['/usr/local/bin/docker', '/opt/homebrew/bin/docker']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'docker';
}

export async function dockerGovContainers(): Promise<string[]> {
  const { stdout } = await execFileAsync(
    dockerBin(),
    ['ps', '-a', '--filter', 'name=gov-', '--format', '{{.Names}}'],
    { timeout: 30_000, encoding: 'utf8' },
  );
  return stdout.trim().split('\n').filter((line) => line.length > 0).sort();
}

export function tmpGovDirs(): string[] {
  return fs
    .readdirSync('/tmp')
    .filter((name) => name.startsWith('gov-'))
    .sort();
}

/** Orca 派工状态面：mine 为本轮观测到的派工号集合（判活）；allCounts 只做记录。 */
export async function orcaWorkerFaces(
  orcaReal: {
    workerList(input?: { readonly run?: string; readonly limit?: number }): Promise<{
      ok: true;
      raw: { workers?: ReadonlyArray<{ dispatchId: string; workerState: string }> | undefined };
    }>;
  },
  mine: ReadonlySet<string>,
): Promise<{ mineStates: string[]; allCounts: Record<string, number> }> {
  // WORKER_LIST_MAX_LIMIT=100（适配器 clampLimit 上限）；最近 100 条足够覆盖本轮派工。
  const listed = await orcaReal.workerList({ limit: 100 });
  const mineStates: string[] = [];
  const allCounts: Record<string, number> = {};
  for (const row of listed.raw.workers ?? []) {
    allCounts[row.workerState] = (allCounts[row.workerState] ?? 0) + 1;
    if (mine.has(row.dispatchId)) {
      mineStates.push(`${row.dispatchId}:${row.workerState}`);
    }
  }
  return { mineStates: mineStates.sort(), allCounts };
}

const ACTIVE_WORKER_STATES = new Set(['ready', 'running', 'pending', 'starting']);

export interface BaselineInput {
  readonly stamp: string;
  readonly orcaReal: Parameters<typeof orcaWorkerFaces>[0] & Parameters<typeof listOrcaWorktrees>[0];
  readonly mineDispatchIds: ReadonlySet<string>;
}

export async function captureBaseline(input: BaselineInput): Promise<Baseline> {
  const [docker, workers, worktreesAll] = await Promise.all([
    dockerGovContainers(),
    orcaWorkerFaces(input.orcaReal, input.mineDispatchIds),
    listOrcaWorktrees(input.orcaReal),
  ]);
  return {
    dockerGovContainers: docker,
    tmpGovDirs: tmpGovDirs(),
    orcaWorktreesMine: worktreesAll.filter((p) => p.includes(input.stamp)).sort(),
    orcaWorkerStatesMine: workers.mineStates,
    orcaWorkerStatesAllCounts: workers.allCounts,
  };
}

async function listOrcaWorktrees(
  orcaReal: { worktreeList(input?: { readonly repo?: string }): Promise<{ ok: true; raw: { worktrees: ReadonlyArray<{ path: string }> } }> },
): Promise<string[]> {
  const listed = await orcaReal.worktreeList();
  return listed.raw.worktrees.map((w) => w.path);
}

export function diffBaseline(before: Baseline, after: Baseline): BaselineDelta {
  const dockerBefore = new Set(before.dockerGovContainers);
  const dockerAfter = new Set(after.dockerGovContainers);
  const tmpBefore = new Set(before.tmpGovDirs);
  const tmpAfter = new Set(after.tmpGovDirs);
  const stillActive = after.orcaWorkerStatesMine.filter((entry) => {
    const state = entry.split(':')[1] ?? '';
    return ACTIVE_WORKER_STATES.has(state);
  });
  return {
    dockerAdded: [...dockerAfter].filter((n) => !dockerBefore.has(n)),
    dockerRemoved: [...dockerBefore].filter((n) => !dockerAfter.has(n)),
    tmpAdded: [...tmpAfter].filter((n) => !tmpBefore.has(n)),
    tmpRemoved: [...tmpBefore].filter((n) => !tmpAfter.has(n)),
    orcaWorktreesRemaining: after.orcaWorktreesMine,
    orcaWorkersStillActive: stillActive,
  };
}

export function baselineReturned(delta: BaselineDelta): boolean {
  return (
    delta.dockerAdded.length === 0 &&
    delta.dockerRemoved.length === 0 &&
    delta.tmpAdded.length === 0 &&
    delta.tmpRemoved.length === 0 &&
    delta.orcaWorktreesRemaining.length === 0 &&
    delta.orcaWorkersStillActive.length === 0
  );
}

// ---------------------------------------------------------------------------
// 轮目录与两轮对照
// ---------------------------------------------------------------------------

export function nextRoundDir(root: string = RESULTS_ROOT): { readonly round: number; readonly dir: string } {
  fs.mkdirSync(root, { recursive: true });
  let max = 0;
  for (const name of fs.readdirSync(root)) {
    const match = /^round-(\d+)$/.exec(name);
    if (match !== null) {
      max = Math.max(max, Number(match[1]));
    }
  }
  const round = max + 1;
  const dir = join(root, `round-${round}`);
  fs.mkdirSync(dir, { recursive: true });
  return { round, dir };
}

export function previousRoundDir(currentDir: string | null = null, root: string = RESULTS_ROOT): string | null {
  if (!fs.existsSync(root)) {
    return null;
  }
  const rounds = fs
    .readdirSync(root)
    .map((name) => /^round-(\d+)$/.exec(name))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => Number(m[1]))
    .filter((n) => currentDir === null || join(root, `round-${n}`) !== currentDir)
    .sort((a, b) => a - b);
  if (rounds.length === 0) {
    return null;
  }
  return join(root, `round-${rounds[rounds.length - 1]}`);
}

export function writeJson(file: string, value: unknown): void {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

export interface ComparisonDifference {
  readonly scenario: string;
  readonly kind: 'status' | 'checks' | 'residuals' | 'missing';
  readonly detail: string;
}

export interface ComparisonResult {
  readonly identical: boolean;
  readonly differences: readonly ComparisonDifference[];
}

/**
 * 两轮一致判定：场景集合与顺序、逐场景状态、逐 check（名称+结论）序列、残余
 * 资源清零结论必须一致。externalIds 的一次性值（派工号/提交号等）与时间戳不
 * 参与比对（key 集合记录在案即可）。
 */
export function compareRounds(a: RoundResults, b: RoundResults): ComparisonResult {
  const differences: ComparisonDifference[] = [];
  const idsA = a.scenarios.map((s) => s.id);
  const idsB = b.scenarios.map((s) => s.id);
  if (idsA.join('|') !== idsB.join('|')) {
    differences.push({
      scenario: '(suite)',
      kind: 'missing',
      detail: `场景集合不一致: [${idsA.join(', ')}] vs [${idsB.join(', ')}]`,
    });
  }
  for (const sa of a.scenarios) {
    const sb = b.scenarios.find((s) => s.id === sa.id);
    if (sb === undefined) {
      differences.push({ scenario: sa.id, kind: 'missing', detail: '第二轮缺失该场景' });
      continue;
    }
    if (sa.status !== sb.status) {
      differences.push({ scenario: sa.id, kind: 'status', detail: `${sa.status} vs ${sb.status}` });
    }
    const checksA = sa.checks.map((c) => `${c.ok ? 'PASS' : 'FAIL'} ${c.name}`);
    const checksB = sb.checks.map((c) => `${c.ok ? 'PASS' : 'FAIL'} ${c.name}`);
    if (checksA.join('\n') !== checksB.join('\n')) {
      differences.push({
        scenario: sa.id,
        kind: 'checks',
        detail: `check 序列不一致:\n第一轮:\n  ${checksA.join('\n  ')}\n第二轮:\n  ${checksB.join('\n  ')}`,
      });
    }
    if (sa.residuals.length !== sb.residuals.length) {
      differences.push({
        scenario: sa.id,
        kind: 'residuals',
        detail: `残余资源结论不一致: ${sa.residuals.length} vs ${sb.residuals.length}`,
      });
    }
  }
  return { identical: differences.length === 0, differences };
}

export async function collectEnvironment(
  orcaReal?: { status(): Promise<{ ok: true; raw: { runtime?: { appVersion?: unknown } } }> },
): Promise<Record<string, string>> {
  const env: Record<string, string> = {
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
  };
  const probe = async (bin: string, args: readonly string[], key: string): Promise<void> => {
    try {
      const { stdout } = await execFileAsync(bin, args, { timeout: 30_000, encoding: 'utf8' });
      env[key] = stdout.trim().split('\n')[0] ?? '';
    } catch {
      env[key] = '(unavailable)';
    }
  };
  await probe('/opt/homebrew/bin/jj', ['--version'], 'jj');
  await probe(dockerBin(), ['--version'], 'docker');
  if (orcaReal !== undefined) {
    try {
      const status = await orcaReal.status();
      env['orca'] = String(status.raw.runtime?.appVersion ?? 'unknown');
    } catch {
      env['orca'] = '(unavailable)';
    }
  }
  try {
    env['gitHead'] = String(
      (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' })).stdout,
    ).trim();
  } catch {
    env['gitHead'] = '(unavailable)';
  }
  return env;
}
