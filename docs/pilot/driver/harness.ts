/**
 * 场景公共装配：进程内生产 server（真实 HTTP 面）+ 携带 concurrency 的编排层
 * 服务直调入口（P0.3 裁定）+ 任务生命周期步骤函数。
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

import {
  GOV_ROOT,
  GovApi,
  type Ledger,
  type Rail,
  awaitWorkerReport,
  devOrderText,
  jj,
  orcaJson,
  parseGovReport,
  reviewerOrderText,
  sendToWorker,
  sha256File,
} from './lib.ts';

export interface Harness {
  readonly rail: Rail;
  readonly ledger: Ledger;
  readonly db: DatabaseSync;
  readonly api: GovApi;
  readonly tokens: { operator: string; coordinator: string };
  readonly services: Services;
  readonly server: { port: number; close(): Promise<void> };
  readonly scenario: string;
}

export type Services = Awaited<ReturnType<typeof buildServices>>;

export async function buildHarness(rail: Rail, ledger: Ledger): Promise<Harness> {
  const { startServer } = await import('../../../src/server.ts');
  const { openDatabase } = await import('../../../src/db/database.ts');
  const { migrate } = await import('../../../src/db/migrations.ts');

  // 捕获引导 operator 令牌（只打印一次）。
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
  let server;
  try {
    server = await startServer({ dbPath: rail.dbPath, configPath: rail.configPath, port: 0 });
  } finally {
    console.log = originalLog;
  }
  if (operatorToken === null) {
    throw new Error('未捕获到 OPERATOR_TOKEN_ONCE（库中已有 operator 令牌？应使用全新 db）');
  }

  const api = new GovApi(server.port, ledger, rail.scenario);
  const doctor = await api.callOk<{ node: { ok: boolean } }>('doctor', {}, operatorToken!, 'server doctor');
  if (doctor.node.ok !== true) {
    throw new Error('server doctor node 不健康');
  }
  const coordinator = await api.callOk<{ token: string }>(
    'token-issue',
    { role: 'coordinator' },
    operatorToken!,
    '签发 coordinator 令牌',
  );
  const tokens = { operator: operatorToken!, coordinator: coordinator.token };

  const services = await buildServices(rail, ledger);
  const db = services.db;
  return { rail, ledger, db, api, tokens, services, server, scenario: rail.scenario };
}

export async function buildServices(rail: Rail, ledger: Ledger) {
  const { openDatabase } = await import('../../../src/db/database.ts');
  const { migrate } = await import('../../../src/db/migrations.ts');
  const { loadConfig } = await import('../../../src/config.ts');
  const { createOrcaAdapter } = await import('../../../src/adapters/orca.ts');
  const { createJjAdapter } = await import('../../../src/adapters/jj.ts');
  const { createEnvironmentAdapter } = await import('../../../src/adapters/environment.ts');
  const { createDefaultTrustProvision } = await import('../../../src/services/workspaces.ts');
  const { createClaimService } = await import('../../../src/services/claims.ts');
  const { createReviewService } = await import('../../../src/services/reviews.ts');
  const { createChildrenService } = await import('../../../src/services/children.ts');
  const { createMergeService } = await import('../../../src/services/merges.ts');
  const { PRODUCTION_CONCURRENCY_LIMITS } = await import('../../../src/services/budgets.ts');
  const { createPilotOrcaPort } = await import('./lib.ts');

  const db = openDatabase(rail.dbPath);
  migrate(db);
  const config = await loadConfig(rail.configPath);
  const { port, real: orcaReal } = await createPilotOrcaPort({
    rail,
    ledger,
    // 宿主侧模型策略：全局 opencode 默认模型凭据已过期（发现 D），显式指定可用模型。
    ...(process.env['P04_OPENCODE_MODEL'] !== undefined
      ? { opencodeModel: process.env['P04_OPENCODE_MODEL'] }
      : { opencodeModel: 'zhipuai-coding-plan/glm-5.3-flash' }),
  });
  const jjReal = createJjAdapter({ repoRoot: rail.repoDir, config });
  const env = createEnvironmentAdapter({ repoRoot: process.cwd() });
  const trustProvision = createDefaultTrustProvision();
  const stepTimeoutMs = 120_000;

  // P0.3 裁定：编排层直调入口必须携带生产并发闸门构造服务。
  const claims = createClaimService({
    db,
    config,
    orca: port,
    jj: jjReal,
    env,
    trustProvision,
    stepTimeoutMs,
    concurrency: PRODUCTION_CONCURRENCY_LIMITS,
  });
  const reviews = createReviewService({
    db,
    config,
    orca: port,
    jj: jjReal,
    env,
    stepTimeoutMs,
    concurrency: PRODUCTION_CONCURRENCY_LIMITS,
  });
  const children = createChildrenService({
    db,
    config,
    orca: port,
    jj: jjReal,
    env,
    trustProvision,
    stepTimeoutMs,
  });
  const merges = createMergeService({
    db,
    config,
    jj: jjReal,
    env,
    orca: orcaReal,
    stepTimeoutMs,
  });
  return { db, claims, reviews, children, merges, jjReal, orcaReal, port, concurrency: PRODUCTION_CONCURRENCY_LIMITS };
}

// ---------------------------------------------------------------------------
// 生命周期步骤
// ---------------------------------------------------------------------------

export interface TaskSpecFile {
  (paths: { baseCommit: string; childBaseCommit?: string }): Record<string, unknown>;
}

export async function declareTask(
  h: Harness,
  spec: Record<string, unknown>,
): Promise<{ taskId: string; orcaTaskId: string }> {
  const result = await h.api.callOk<{ taskId: string; orcaTaskId: string }>(
    'declare',
    { spec },
    h.tokens.coordinator,
    `declare ${String(spec['taskId'])}`,
  );
  return result;
}

export interface ClaimOutcome {
  readonly taskId: string;
  readonly claimId: string;
  dispatchId: string;
  readonly executorToken: string;
  readonly executorCapabilityId: string;
  readonly workspace: { hostPath: string; taskDirRel: string };
}

export async function driverClaim(h: Harness, taskId: string): Promise<ClaimOutcome> {
  // 试点任务书全部为 engineering 工作型（pilotSpec 固定形态），claim 结果必带
  // jj workspace；联合类型按此收窄。
  const claimed = (await h.services.claims.claim(h.tokens.coordinator, { taskId })) as Awaited<
    ReturnType<typeof h.services.claims.claim>
  > & { workspace: { workspaceId: string; hostPath: string; taskDirRel: string } };
  h.ledger.record(h.scenario, `claim（编排层，含并发闸门）${taskId}`, 'service', {
    claimId: claimed.claimId,
    dispatchId: claimed.dispatchId,
    terminalHandle: claimed.terminalHandle,
    workspace: claimed.workspace,
    executorCapabilityId: claimed.executorCapabilityId,
  });
  return {
    taskId: claimed.taskId,
    claimId: claimed.claimId,
    dispatchId: claimed.dispatchId,
    executorToken: claimed.executorToken,
    executorCapabilityId: claimed.executorCapabilityId,
    workspace: claimed.workspace,
  };
}

/**
 * accept 经编排层 claim 服务（与 claim 同一 env 适配器实例）：
 * setWritable 的 hostDir/probeRel 登记是适配器实例内存（适配器注释口径
 * 「实例重启后需显式传入」，而 accept API 载荷不携带）——驱动侧认领建立的
 * 环境只能由同实例切可写。生产单进程拓扑（claim+accept 同经 server）无此
 * 约束；跨实例约束记入试点发现 B。
 */
export async function acceptViaService(h: Harness, taskId: string, claim: ClaimOutcome): Promise<void> {
  const result = await h.services.claims.accept({
    taskId,
    claimId: claim.claimId,
    tokenClaimId: claim.claimId,
    session: claim.executorCapabilityId,
  });
  h.ledger.record(h.scenario, `accept（编排层，env 同实例切可写）${taskId}`, 'service', { result });
}

function orcaTaskOf(h: Harness, taskId: string): string | undefined {
  const row = h.db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(taskId) as
    | { orca_task_id: string | null }
    | undefined;
  return row?.orca_task_id ?? undefined;
}

export interface DevReport {
  readonly exitCode: number;
  readonly artifactSha256: string;
  readonly summary: string;
}

export interface DevRoundOpts {
  /** 产物相对工作区根的路径（s4 子任务为 out/report-child.md）。 */
  readonly artifactRel?: string;
  /** 验收命令（s4 子任务为 node check-child.js）。 */
  readonly checkCmd?: readonly string[];
  readonly timeoutMs?: number;
}

const execFileAsync = promisify(execFile);

/**
 * 开发回报的工作区核验（rev2 复盘新增，发现 K）：真实 worker 存在「只发回报
 * 不落盘」的 fabrication 形态（rev2 轮 s1/s2 实测：src 仍为基线桩、无 out/，
 * 回报却带 exitCode=0 与哈希，transcript 兜底忠实提取了编造值）；rev3a 首跑
 * 又实证半形态——产物已落盘但哈希字段粘贴的是工单模板占位符（"<out/report.…"）。
 * 核验策略（协调者为证据权威，代行 submit 已是发现 C 的既定口径）：
 * - 树零差异 / 缺产物 / 报绿复跑失败 = 无效回报 → 修正重令；
 * - 产物与树差异属实时，art-1 哈希一律取驱动对工作区实物的实测值；回报值
 *   不符（占位/过期/畸形）记 anomaly 后由实测值代填，不消耗修正轮。
 */
async function verifyDevWorkspace(
  h: Harness,
  claim: ClaimOutcome,
  report: Record<string, unknown>,
  artifactRel: string,
  checkCmd: readonly string[],
): Promise<{ ok: true; artifactSha256: string } | { ok: false; reason: string }> {
  const ws = claim.workspace.hostPath;
  // jj 在工作区目录内的任何命令都会先自动快照工作副本：diff --summary 即
  // 「开发落盘内容 vs 工作区基线」的权威视图，空 = 开发未落盘。
  const summary = await jj(ws, ['diff', '--summary']);
  if (summary.trim().length === 0) {
    return { ok: false, reason: '工作区树与基线零差异（开发未落盘）' };
  }
  const artifactPath = join(ws, artifactRel);
  if (!fs.existsSync(artifactPath)) {
    return { ok: false, reason: `树有差异但工作区无产物 ${artifactRel}` };
  }
  const actualHash = sha256File(artifactPath);
  const reportedHash = String(report['artifactSha256'] ?? '');
  if (reportedHash !== actualHash) {
    h.ledger.record(h.scenario, '回报哈希与实物不符→以协调者实测值代填（发现 K 半形态）', 'anomaly', {
      taskId: claim.taskId,
      reported: reportedHash.slice(0, 80),
      actual: actualHash,
    });
  }
  const reportedExit = Number(report['exitCode'] ?? -1);
  if (reportedExit === 0) {
    try {
      await execFileAsync(checkCmd[0]!, [...checkCmd.slice(1)], { cwd: ws, timeout: 120_000 });
    } catch (err) {
      return { ok: false, reason: `回报 exitCode=0 但驱动复跑 \`${checkCmd.join(' ')}\` 失败（${String((err as { code?: number | string }).code ?? (err as Error).message).slice(0, 120)}）` };
    }
  }
  return { ok: true, artifactSha256: actualHash };
}

export async function runDevRound(
  h: Harness,
  claim: ClaimOutcome,
  order: string,
  opts: DevRoundOpts = {},
): Promise<DevReport & { evidence: { criterionId: string; exitCode?: number; artifactHash?: string }[] }> {
  const artifactRel = opts.artifactRel ?? 'out/report.md';
  const checkCmd = opts.checkCmd ?? ['node', 'check.js'];
  const timeoutMs = opts.timeoutMs ?? 30 * 60_000;
  let currentOrder = order;
  const failures: string[] = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    await sendToWorker(h.rail.runId, claim.dispatchId, 'gov:work-order', currentOrder);
    let report: Record<string, unknown>;
    try {
      report = (await awaitWorkerReport(
        h.ledger,
        h.scenario,
        h.rail.runId,
        'gov:merge_ready',
        timeoutMs,
        {
          nudgeDispatch: claim.dispatchId,
          continueOrder: `继续执行开发工作指令（工作目录与回报契约见上一条 gov:work-order 消息）；如已完成，直接发送 gov:merge_ready 回报。`,
          retryOrder: currentOrder,
          repoReal: h.rail.repoReal,
          ...(orcaTaskOf(h, claim.taskId) !== undefined ? { retryTask: orcaTaskOf(h, claim.taskId)! } : {}),
          ...(process.env['P04_OPENCODE_MODEL'] !== undefined
            ? { model: process.env['P04_OPENCODE_MODEL'] }
            : { model: 'zhipuai-coding-plan/glm-5.3-flash' }),
          onRedispatch: (dispatchId: string) => {
            claim.dispatchId = dispatchId;
          },
        },
      )).report;
    } catch (err) {
      // 回报等待超时（典型：模型通道限流窗口长于单轮预算）按一次失败尝试
      // 计——下一轮重发指令，停滞恢复机械（继续/重派）在等待内已自跑。
      const reason = `第 ${attempt} 轮等待回报超时: ${String((err as Error).message).slice(0, 120)}`;
      failures.push(reason);
      h.ledger.record(h.scenario, `开发回报等待超时(${attempt}/3)→重试`, 'anomaly', { taskId: claim.taskId });
      currentOrder = [
        order,
        '',
        '【修正指令】上一轮在限定时间内未收到有效回报（通道限流或 worker 停滞）。请完成实际工作后按契约回报。',
      ].join('\n');
      continue;
    }
    const check = await verifyDevWorkspace(h, claim, report, artifactRel, checkCmd);
    if (check.ok) {
      const evidence = [
        { criterionId: 'cmd-1', exitCode: Number(report['exitCode'] ?? -1) },
        { criterionId: 'art-1', artifactHash: check.artifactSha256 },
      ];
      return {
        exitCode: Number(report['exitCode'] ?? -1),
        artifactSha256: check.artifactSha256,
        summary: String(report['summary'] ?? ''),
        evidence,
      };
    }
    failures.push(check.reason);
    h.ledger.record(h.scenario, `开发回报核验未过(${attempt}/3)→修正重令`, 'anomaly', {
      taskId: claim.taskId,
      reason: check.reason,
    });
    currentOrder = [
      order,
      '',
      '【修正指令】你上一轮的回报未通过工作区独立核验，判定为无效回报：',
      ...failures.map((f, i) => `${i + 1}. ${f}`),
      '回报必须基于真实落盘的工作：实际创建/修改工作目录中的文件、实际运行验收命令、如实计算哈希后再回报。只发消息不落盘不算完成；协调者将再次独立核验。',
    ].join('\n');
  }
  throw new Error(`开发回报连续 3 轮未通过工作区核验: ${failures.join(' | ')}`);
}

export interface SubmitReceipt {
  readonly submissionId: string;
  readonly commitId: string;
  readonly treeId: string;
}

export async function submitViaApi(
  h: Harness,
  taskId: string,
  claim: ClaimOutcome,
  evidence: readonly { criterionId: string; exitCode?: number; artifactHash?: string }[],
): Promise<SubmitReceipt> {
  const result = await h.api.callOk<SubmitReceipt | { requiresRebase: true; currentTarget: string; expectedBase: string }>(
    'submit',
    { taskId, claimId: claim.claimId, evidenceManifest: evidence },
    claim.executorToken,
    `submit ${taskId}`,
  );
  if (!('submissionId' in result)) {
    throw new Error(`submit 返回 requiresRebase（场景未安排漂移）: ${JSON.stringify(result)}`);
  }
  return result;
}

export async function startReview(
  h: Harness,
  taskId: string,
): Promise<{
  reviewId: string;
  reviewerToken: string;
  reviewerCapabilityId: string;
  workspaceId: string;
  dispatchId: string;
}> {
  const session = await h.services.reviews.onMergeReady({ taskId, session: `pilot-coord-${h.scenario}` });
  h.ledger.record(h.scenario, `onMergeReady（编排层，含评审并发闸门）${taskId}`, 'service', {
    reviewId: session.reviewId,
    submissionId: session.submissionId,
    dispatchId: session.dispatchId,
    workspaceId: session.workspaceId,
    envInstanceId: session.envInstanceId,
    reviewerCapabilityId: session.reviewerCapabilityId,
  });
  // 发现 M 的驱动侧补正：`jj workspace add -r <受审提交>` 造出的评审工作副本
  // @ 是受审提交的**子提交**（空提交），结审 tree 门的等值比较（snapshot ==
  // 受审提交）在 src 现实现下永不成立——试点全部 review-submit 均死于此。
  // `jj edit -r` 把 @ 钉回受审提交本身：未改动则 snapshot 等值过门；评审者
  // 真写文件则 snapshot 产生新提交、tree 门照常拦截（scratch 仓双向实证）。
  const sub = h.db
    .prepare('SELECT commit_id FROM submissions WHERE submission_id = ?')
    .get(session.submissionId) as { commit_id: string };
  const pin = await jj(readWsPath(h, session.workspaceId), ['edit', '-r', sub.commit_id]);
  h.ledger.record(h.scenario, `评审工作区 @ 钉回受审提交（发现 M 补正）${taskId}`, 'service', {
    workspaceId: session.workspaceId,
    pinnedTo: sub.commit_id,
    jjEditOutput: pin.trim().slice(0, 200),
  });
  return {
    reviewId: session.reviewId,
    reviewerToken: session.reviewerToken ?? '',
    reviewerCapabilityId: session.reviewerCapabilityId ?? '',
    workspaceId: session.workspaceId,
    dispatchId: session.dispatchId,
  };
}

export interface ReviewReport {
  verdict: 'approved' | 'changes_requested';
  reasonClass?: 'code' | 'evidence' | 'process' | undefined;
  findings: { severity: string; note: string; disposition: string; parkedReason?: string | undefined }[];
  evidence: { criterionId: string; exitCode?: number | undefined; artifactHash?: string | undefined; manualDecisionId?: string | undefined }[];
  reportRef: string;
}

export async function runReviewRound(
  h: Harness,
  review: { dispatchId: string },
  order: string,
  timeoutMs = 30 * 60_000,
): Promise<ReviewReport> {
  await sendToWorker(h.rail.runId, review.dispatchId, 'gov:review-order', order);
  const { report } = await awaitWorkerReport(
    h.ledger,
    h.scenario,
    h.rail.runId,
    'gov:review_report',
    timeoutMs,
    {
      nudgeDispatch: review.dispatchId,
      continueOrder: `继续执行评审指令（工作区与结论契约见上一条 gov:review-order 消息）；如已完成，直接发送 gov:review_report 回报。`,
      onRedispatch: (dispatchId: string) => {
        review.dispatchId = dispatchId;
      },
    },
  );
  return {
    verdict: report['verdict'] === 'changes_requested' ? 'changes_requested' : 'approved',
    ...(report['reasonClass'] !== undefined ? { reasonClass: report['reasonClass'] as ReviewReport['reasonClass'] } : {}),
    findings: (report['findings'] as ReviewReport['findings']) ?? [],
    evidence: (report['evidence'] as ReviewReport['evidence']) ?? [],
    reportRef: String(report['reportRef'] ?? 'gov-pilot-report'),
  };
}

export async function reviewAcceptViaApi(
  h: Harness,
  taskId: string,
  review: { reviewId: string; reviewerToken: string },
): Promise<void> {
  await h.api.callOk(
    'review-accept',
    { taskId, reviewId: review.reviewId },
    review.reviewerToken,
    `review-accept ${taskId}`,
  );
}

export async function reviewSubmitViaApi(
  h: Harness,
  taskId: string,
  review: { reviewId: string; reviewerToken: string },
  report: ReviewReport,
): Promise<unknown> {
  return h.api.callOk(
    'review-submit',
    {
      taskId,
      reviewId: review.reviewId,
      verdict: report.verdict,
      ...(report.reasonClass !== undefined ? { reasonClass: report.reasonClass } : {}),
      findings: report.findings,
      evidence: report.evidence,
      reportRef: report.reportRef,
    },
    review.reviewerToken,
    `review-submit ${taskId} (${report.verdict})`,
  );
}

/**
 * 评审收口（accept + submit），带 E_REVIEW_TREE_CHANGED 重建路径：
 * 评审工作副本被评审者意外改动时 gov 作废评审（结审 tree 门，实测真拦截过），
 * 任务回 REVIEW_REQUESTED；此处按同版本重建评审会话并重跑真实评审（上限 2 次重建）。
 * 返回最终评审轮的结论（重建轮结论可能与首轮不同，调用方按最终结论分支）。
 */
export async function concludeReview(
  h: Harness,
  taskId: string,
  review: { reviewId: string; reviewerToken: string; dispatchId: string },
  report: ReviewReport,
  rebuildOrder: (round: number) => string,
): Promise<{ receipt: unknown; finalReport: ReviewReport }> {
  let current = review;
  let currentReport = report;
  for (let attempt = 1; ; attempt++) {
    await reviewAcceptViaApi(h, taskId, current);
    let receipt: unknown;
    try {
      receipt = await reviewSubmitViaApi(h, taskId, current, currentReport);
      return { receipt, finalReport: currentReport };
    } catch (err) {
      const message = (err as Error).message ?? '';
      if (!message.includes('E_REVIEW_TREE_CHANGED') || attempt >= 3) {
        throw err;
      }
      // 结审 tree 门对「评审副本偏离受审提交」零容忍：评审者跑裸 git 命令刷
      // .git/index 也会让 colocated jj 重快照出新工作副本提交（rev3c 两轮连中，
      // 内容级评审均 approved 后死于提交 id 漂移）。重建上限 3 轮。
      h.ledger.record(h.scenario, `结审 tree 门拦截（评审副本被改动）→ 作废重建第 ${attempt + 1} 轮`, 'anomaly', {
        taskId,
        reviewId: current.reviewId,
      });
      const next = await startReview(h, taskId);
      currentReport = await runReviewRound(h, next, rebuildOrder(attempt + 1));
      current = { ...next, reviewerToken: next.reviewerToken };
    }
  }
}

export async function completeTaskDriver(h: Harness, taskId: string): Promise<unknown> {
  const result = await h.services.merges.completeTask({ taskId, session: `pilot-coord-${h.scenario}` });
  h.ledger.record(h.scenario, `completeTask（编排层：合并+归档+清理）${taskId}`, 'service', { result });
  return result;
}

export function taskStatus(h: Harness, taskId: string): string {
  const row = h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId) as
    | { status: string }
    | undefined;
  return row?.status ?? '(missing)';
}

export function readWsPath(h: Harness, workspaceId: string): string {
  const row = h.db.prepare('SELECT host_path FROM workspaces WHERE workspace_id = ?').get(workspaceId) as
    | { host_path: string }
    | undefined;
  return row?.host_path ?? '';
}

export function saveTaskSpec(rail: Rail, spec: Record<string, unknown>): void {
  fs.writeFileSync(
    join(GOV_PILOT_SPECS_DIR, `${String(spec['taskId'])}.json`),
    JSON.stringify(spec, null, 2),
  );
}

export const GOV_PILOT_SPECS_DIR = join(GOV_ROOT, 'docs', 'pilot', 'task-specs');

export { devOrderText, reviewerOrderText, parseGovReport, sha256File, jj, orcaJson };
