/**
 * T6.1 一致性场景夹具（test/conformance/）。
 *
 * 夹具形态完全复用 test/integration 的 rail 模式，不另造第二套：
 * - 共享上下文 / rail / 受控指令 / 信任种子：lifecycle 夹具原样复用
 *   （createSharedContext + buildRail；场景 slug `cfm-*`，任务号随之 `gt-t33-cfm-*`）。
 * - rail 的 hostPath realpath 归一沿用 recovery/fixture.ts 的 buildRail（reviews
 *   回滚删除的 startsWith 守卫需要），不复制其实现。
 * - 恢复层（SimulatedExit/withFaults/recoveryFor/opRow/verifyExternal/驱动器）：
 *   从 recovery 夹具导入。
 * - 本文件新增的唯一夹具件：IdentityProbeShim——评审派工的脚本化候选身份探针，
 *     与 DispatchOrcaShim「评审派工脚本化」同一形态，只是 sessionId 可指定，
 *     用于让真实 reviews 服务实际走到身份三拒分支。
 */
import * as fs from 'node:fs';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { GovError } from '../../src/domain/errors.ts';
import type { JjAdapter } from '../../src/adapters/jj.ts';
import type { TaskReceipt, WorkerSettleReceipt, WorkerShowReceipt, WorkerStartReceipt } from '../../src/adapters/orca.ts';
import { createClaimService } from '../../src/services/claims.ts';
import { createSubmissionService, isSubmitAccepted } from '../../src/services/submissions.ts';
import { createReviewService } from '../../src/services/reviews.ts';
import { createMergeService } from '../../src/services/merges.ts';
import { manualApprove } from '../../src/services/evidence.ts';
import type { CleanupServiceDeps } from '../../src/services/cleanup.ts';
import type { OrcaSettlementPort } from '../../src/services/ports.ts';
import {
  COORD_SESSION,
  DECLARER_SESSION,
  dockerPsNames,
  EXEC_SESSION,
  execJj,
  isReviewDispatchWorktree,
  OPERATOR_SESSION,
  sha256,
} from '../integration/lifecycle/fixture.ts';
import { buildRail as recoveryBuildRail } from '../integration/recovery/fixture.ts';
import type { ActiveState, ApprovedState, Rail, SharedContext } from '../integration/lifecycle/fixture.ts';
import type { Category, ScenarioRecord } from './harness.ts';

export { COORD_SESSION, DECLARER_SESSION, EXEC_SESSION, OPERATOR_SESSION, sha256 };
export { createSharedContext, driveToActive } from '../integration/lifecycle/fixture.ts';
export type { ActiveState, ApprovedState, Rail, SharedContext };
export {
  claimServiceFor,
  driveClaimed,
  OPERATOR_RECOVERY_SESSION,
  opRow,
  recoveryFor,
  SimulatedExit,
  verifyExternal,
  withFaults,
} from '../integration/recovery/fixture.ts';

export async function buildRail(shared: SharedContext, scenario: string): Promise<Rail> {
  // recovery 夹具的 buildRail = lifecycle buildRail + hostPath realpath 归一。
  return recoveryBuildRail(shared, scenario);
}

// ---------------------------------------------------------------------------
// IdentityProbeShim：评审派工的脚本化候选身份探针（身份三拒的真实服务触发面）
// ---------------------------------------------------------------------------

/**
 * 包裹 rail 的 DispatchOrcaShim：评审类 workerStart（按工作区路径辨认，见
 * isReviewDispatchWorktree）按队列依次返回指定 sessionId 的脚本化回执——真实
 * reviews 服务命中禁任身份时会 stop 该派工并换下一候选；队列耗尽后回落到内层
 * shim 的正常脚本化评审。其余派工与全部结算面透传内层 shim。
 *
 * 本类经 reviewsFor 的 object 参数和类型断言装进服务，调用方不会替它核对和端口
 * 是否同形，所以在这里写 implements，让编译器核对。少了端口上的方法（比如
 * agentInstalled），只会在场景运行到那一步时才报「不是函数」。
 */
export class IdentityProbeShim implements OrcaSettlementPort {
  private readonly inner: Rail['orca'];
  private readonly candidateSessions: string[];
  private readonly probes = new Set<string>();
  private nextProbe = 1;

  constructor(inner: Rail['orca'], candidateSessions: readonly string[]) {
    this.inner = inner;
    this.candidateSessions = [...candidateSessions];
  }

  readonly probedStarts: Array<{ readonly sessionId: string; readonly dispatchId: string }> = [];
  readonly probedStops: string[] = [];

  async taskCreate(input: Parameters<Rail['orca']['taskCreate']>[0]): Promise<{ ok: true; raw: TaskReceipt }> {
    return this.inner.taskCreate(input);
  }

  async agentInstalled(): ReturnType<OrcaSettlementPort['agentInstalled']> {
    return this.inner.agentInstalled();
  }

  async workerStart(input: Parameters<Rail['orca']['workerStart']>[0]): Promise<{ ok: true; raw: WorkerStartReceipt }> {
    if (isReviewDispatchWorktree(input.worktree) && this.candidateSessions.length > 0) {
      const sessionId = this.candidateSessions.shift() as string;
      const dispatchId = `govprobe-disp-${this.nextProbe}`;
      const terminalHandle = `govprobe-term-${this.nextProbe}`;
      this.nextProbe += 1;
      this.probes.add(dispatchId);
      this.probedStarts.push({ sessionId, dispatchId });
      return {
        ok: true,
        raw: {
          runId: 'govprobe-run',
          taskId: input.task,
          dispatchId,
          state: 'ready',
          effects: [{ kind: 'terminal', role: 'agent', id: terminalHandle }],
          residualResources: [],
          terminalHandle,
          sessionId,
        },
      };
    }
    return this.inner.workerStart(input);
  }

  async workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    if (this.probes.has(dispatch)) {
      this.probedStops.push(dispatch);
      return { ok: true, raw: { dispatchId: dispatch, state: 'stopped', alreadySettled: false, processAction: 'none' } };
    }
    return this.inner.workerStop(dispatch);
  }

  async workerShow(dispatch: string): Promise<{ ok: true; raw: WorkerShowReceipt }> {
    if (this.probes.has(dispatch)) {
      return {
        ok: true,
        raw: { dispatch: { id: dispatch, taskId: '', status: 'stopped' }, worker: { dispatchId: dispatch, state: 'stopped' } },
      };
    }
    return this.inner.workerShow(dispatch);
  }

  async workerAbandon(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    if (this.probes.has(dispatch)) {
      return { ok: true, raw: { dispatchId: dispatch, state: 'abandoned', alreadySettled: true, processAction: 'none' } };
    }
    return this.inner.workerAbandon(dispatch);
  }

  async workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    if (this.probes.has(dispatch)) {
      return { ok: true, raw: { dispatchId: dispatch, state: 'released', alreadySettled: true, processAction: 'none' } };
    }
    return this.inner.workerRelease(dispatch);
  }

  async sendToDispatch(input: Parameters<Rail['orca']['sendToDispatch']>[0]): Promise<{ ok: true; raw: unknown }> {
    return this.inner.sendToDispatch(input);
  }
}

// ---------------------------------------------------------------------------
// 场景执行上下文：check 记录 + 外部 ID 登记 + 失败证据束
// ---------------------------------------------------------------------------

export class ScenarioFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScenarioFailure';
  }
}

export interface ScenarioCtx {
  readonly rail: Rail;
  readonly shared: SharedContext;
  readonly record: ScenarioRecord;
  /** 记录一条结论级 check；失败时记录结论并抛 ScenarioFailure（终止本场景，不终止套件）。 */
  check<T>(name: string, fn: () => T | Promise<T>): Promise<Awaited<T>>;
  /** 预期 GovError 的 check 便捷形（断言错误码 + 可选 message 子串）。 */
  expectReject(name: string, code: string, needle: string | undefined, fn: () => Promise<unknown>): Promise<void>;
  /** 登记一次性外部 ID（失败报告与结果文件用；不参与两轮比对）。 */
  id(key: string, value: string): void;
  /** 从测试库补齐本任务全部 ID（任务/认领/工作区/环境/提交/评审/操作）。 */
  captureIds(): void;
}

export function createScenarioCtx(rail: Rail, shared: SharedContext, record: ScenarioRecord): ScenarioCtx {
  const ctx: ScenarioCtx = {
    rail,
    shared,
    record,
    async check<T>(name: string, fn: () => T | Promise<T>): Promise<Awaited<T>> {
      try {
        const value = await fn();
        record.checks.push({ name, ok: true });
        return value as Awaited<T>;
      } catch (err) {
        const detail = err instanceof GovError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err);
        record.checks.push({ name, ok: false, detail });
        throw err instanceof ScenarioFailure ? err : new ScenarioFailure(`${name}: ${detail}`);
      }
    },
    async expectReject(name: string, code: string, needle: string | undefined, fn: () => Promise<unknown>): Promise<void> {
      await ctx.check(name, async () => {
        let threw: unknown;
        try {
          await fn();
        } catch (err) {
          threw = err;
        }
        if (!(threw instanceof GovError)) {
          throw new Error(`预期 GovError(${code})，实际: ${threw === undefined ? '正常返回' : String(threw)}`);
        }
        if (threw.code !== code) {
          throw new Error(`预期错误码 ${code}，实际 ${threw.code}: ${threw.message}`);
        }
        if (needle !== undefined && !threw.message.includes(needle)) {
          throw new Error(`错误 message 不含 "${needle}": ${threw.message}`);
        }
      });
    },
    id(key: string, value: string): void {
      record.externalIds[key] = value;
    },
    captureIds(): void {
      const db = shared.db;
      if (!record.taskIds.includes(rail.taskId)) {
        record.taskIds.push(rail.taskId);
      }
      const taskRow = db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(rail.taskId) as
        | { orca_task_id?: string | null }
        | undefined;
      if (taskRow?.orca_task_id !== undefined && taskRow.orca_task_id !== null) {
        record.externalIds['orcaTask'] = String(taskRow.orca_task_id);
      }
      const claimIds: string[] = [];
      for (const row of db
        .prepare('SELECT claim_id, dispatch_id, workspace_id FROM claims WHERE task_id = ?')
        .all(rail.taskId) as Array<{ claim_id: string; dispatch_id?: string | null; workspace_id?: string | null }>) {
        claimIds.push(String(row.claim_id));
        record.externalIds[`claim:${row.claim_id}`] = row.dispatch_id ?? '(no dispatch)';
        if (row.workspace_id !== null && row.workspace_id !== undefined) {
          record.externalIds[`workspace:${row.workspace_id}`] = 'jj-workspace';
        }
      }
      const submissionIds: string[] = [];
      for (const row of db
        .prepare(
          'SELECT submission_id, commit_id FROM submissions WHERE claim_id IN (SELECT claim_id FROM claims WHERE task_id = ?)',
        )
        .all(rail.taskId) as Array<{ submission_id: string; commit_id: string }>) {
        submissionIds.push(String(row.submission_id));
        record.externalIds[`submission:${row.submission_id}`] = String(row.commit_id);
      }
      for (const row of db
        .prepare(
          'SELECT workspace_id, env_instance_id FROM workspaces WHERE workspace_id IN (SELECT workspace_id FROM claims WHERE task_id = ? UNION SELECT workspace_id FROM reviews WHERE submission_id IN (SELECT submission_id FROM submissions WHERE claim_id IN (SELECT claim_id FROM claims WHERE task_id = ?)))',
        )
        .all(rail.taskId, rail.taskId) as Array<{ workspace_id: string; env_instance_id?: string | null }>) {
        if (row.env_instance_id !== null && row.env_instance_id !== undefined) {
          record.externalIds[`env:${row.workspace_id}`] = String(row.env_instance_id);
        }
      }
      for (const row of db
        .prepare(
          'SELECT review_id, dispatch_id FROM reviews WHERE submission_id IN (SELECT submission_id FROM submissions WHERE claim_id IN (SELECT claim_id FROM claims WHERE task_id = ?))',
        )
        .all(rail.taskId) as Array<{ review_id: string; dispatch_id?: string | null }>) {
        record.externalIds[`review:${row.review_id}`] = row.dispatch_id ?? '(no dispatch)';
      }
      // 操作行按认领/提交前缀精确匹配（base64url 含 '_'，不能用 LIKE 通配）。
      const prefixes = [...claimIds.map((id) => `claim:${id}:`), ...submissionIds.map((id) => `merge:${id}`)];
      if (prefixes.length > 0) {
        for (const row of db
          .prepare('SELECT request_id FROM operations')
          .all() as Array<{ request_id: string }>) {
          if (prefixes.some((p) => row.request_id.startsWith(p))) {
            record.operationIds.push(row.request_id);
          }
        }
      }
    },
  };
  return ctx;
}

/**
 * 场景收尾/失败时的残余资源探查（只读）：容器 / jj 工作区。Orca 工作树与注册
 * 面归套件级 after() 安全网与轮基准比对（与 lifecycle 套件同一分工：场景不自
 * 删执行工作树）。
 */
export async function probeResiduals(rail: Rail, _shared: SharedContext, record: ScenarioRecord): Promise<string[]> {
  const residuals: string[] = [];
  try {
    const myEnvs = Object.entries(record.externalIds)
      .filter(([key, value]) => key.startsWith('env:') && value.startsWith('gov-'))
      .map(([, value]) => value);
    const dockerNames = await dockerPsNames('gov-');
    for (const name of dockerNames) {
      if (myEnvs.some((env) => name.includes(env))) {
        residuals.push(`docker:${name}`);
      }
    }
  } catch {
    residuals.push('docker-probe-failed');
  }
  try {
    const { stdout } = await execJj(rail.repoDir, ['workspace', 'list', '-T', 'name ++ "\\n"']);
    for (const name of stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0 && l !== 'default')) {
      residuals.push(`jj-workspace:${name}`);
    }
  } catch {
    residuals.push('jj-workspace-probe-failed');
  }
  return residuals;
}

// ---------------------------------------------------------------------------
// 服务构造与驱动（与 lifecycle/recovery 同一口径）
// ---------------------------------------------------------------------------

export function cleanupDepsFor(rail: Rail, shared: SharedContext): CleanupServiceDeps {
  return {
    db: shared.db,
    config: rail.config,
    jj: rail.jj,
    env: shared.env,
    orca: rail.orca,
    stepTimeoutMs: 120_000,
  };
}

export function submissionsFor(rail: Rail, shared: SharedContext) {
  return createSubmissionService({ db: shared.db, config: rail.config, jj: rail.jj, stepTimeoutMs: 120_000 });
}

export function reviewsFor(rail: Rail, shared: SharedContext, orcaOverride?: object) {
  return createReviewService({
    db: shared.db,
    config: rail.config,
    orca: (orcaOverride as Rail['orca']) ?? rail.orca,
    jj: rail.jj,
    env: shared.env,
    stepTimeoutMs: 120_000,
  });
}

export function mergesFor(rail: Rail, shared: SharedContext) {
  return createMergeService({
    db: shared.db,
    config: rail.config,
    jj: rail.jj,
    env: shared.env,
    orca: rail.orca,
    stepTimeoutMs: 120_000,
  });
}

export function claimsFor(rail: Rail, shared: SharedContext) {
  return createClaimService({
    db: shared.db,
    config: rail.config,
    orca: rail.orca,
    jj: rail.jj,
    env: shared.env,
    trustProvision: async () => ({ cleanup: async () => {} }),
    stepTimeoutMs: 120_000,
  });
}

/** CountingJj 之下真实 jj 适配器的私引（update-stale 等工作副本级动作）。 */
export function realJjOf(rail: Rail): JjAdapter {
  return (rail.jj as unknown as { real: JjAdapter }).real;
}

/**
 * 已 declare 任务的真实认领尾段（lifecycle driveToActive 的认领段同款，去掉其
 * 内嵌 declare——供「先声明后另做故障认领」的场景复用，避免二次 declare）。
 */
export async function claimAndAccept(rail: Rail, shared: SharedContext, coordinatorSession: string): Promise<ActiveState> {
  const claims = claimsFor(rail, shared);
  const claim = await claims.claim(coordinatorSession, { taskId: rail.taskId });
  if (claim.workType !== 'engineering') {
    throw new ScenarioFailure('claimAndAccept 夹具只支持 engineering 认领');
  }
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
    throw new ScenarioFailure(`认领工作区行缺失: ${claim.workspace.workspaceId}`);
  }
  return {
    claimId: claim.claimId,
    dispatchId: claim.dispatchId,
    workspaceId: claim.workspace.workspaceId,
    devWsPath: String(ws.host_path),
    devEnvId: String(ws.env_instance_id),
  };
}

/** 写工作文件（不提交）：owned_paths 内的源码改动 + out/report.md 产物。 */
export async function writeWorkFiles(ctx: ScenarioCtx, active: ActiveState): Promise<string> {
  fs.writeFileSync(join(active.devWsPath, 'src', 'a', `hello-${ctx.rail.scenario}.ts`), `export const scenario = '${ctx.rail.scenario}';\n`);
  const report = `# report ${ctx.rail.scenario}\n内容 ${ctx.shared.stamp}\n`;
  fs.mkdirSync(join(active.devWsPath, 'out'), { recursive: true });
  fs.writeFileSync(join(active.devWsPath, 'out', 'report.md'), report);
  return sha256(report);
}

/** 写工作文件并提交（生命周期夹具 driveToApproved 尾段同款，独立供各场景复用）。 */
export async function writeWorkAndSubmit(
  ctx: ScenarioCtx,
  active: ActiveState,
): Promise<{ submissionId: string; commitId: string; artHash: string }> {
  const artHash = await writeWorkFiles(ctx, active);
  const submitted = await submissionsFor(ctx.rail, ctx.shared).submit({
    taskId: ctx.rail.taskId,
    claimId: active.claimId,
    tokenClaimId: active.claimId,
    session: EXEC_SESSION,
    evidenceManifest: [
      { criterionId: 'cmd-1', exitCode: 0 },
      { criterionId: 'art-1', artifactHash: artHash },
    ],
  });
  if (!isSubmitAccepted(submitted)) {
    throw new ScenarioFailure(`submit 不应要求 rebase: ${JSON.stringify(submitted)}`);
  }
  ctx.id('submission', submitted.submissionId);
  ctx.id('commit', submitted.commitId);
  return { submissionId: submitted.submissionId, commitId: submitted.commitId, artHash };
}

/** 建评审并给出 approved 结论（人工回执含内）；任务应到 APPROVED。 */
export async function reviewApprove(
  ctx: ScenarioCtx,
  artHash: string,
  orcaOverride?: object,
): Promise<{ reviewId: string; reviewerCapabilityId: string }> {
  ctx.rail.jj.armEditOnNextRevAdd = true;
  const reviews = reviewsFor(ctx.rail, ctx.shared, orcaOverride);
  const session = await reviews.onMergeReady({ taskId: ctx.rail.taskId, session: 'gov-cfm-poll' });
  ctx.id('review', session.reviewId);
  if (session.reviewerCapabilityId === null) {
    throw new ScenarioFailure('评审回执缺 reviewerCapabilityId');
  }
  await reviews.reviewAccept({
    taskId: ctx.rail.taskId,
    reviewId: session.reviewId,
    tokenReviewId: session.reviewId,
    session: session.reviewerCapabilityId,
  });
  const manual = manualApprove(
    { db: ctx.shared.db },
    { taskId: ctx.rail.taskId, criterionId: 'man-1', session: OPERATOR_SESSION, note: '一致性场景人工核验' },
  );
  const verdict = await reviews.reviewSubmit({
    taskId: ctx.rail.taskId,
    reviewId: session.reviewId,
    tokenReviewId: session.reviewId,
    session: session.reviewerCapabilityId,
    payload: {
      verdict: 'approved',
      findings: [],
      evidence: [
        { criterionId: 'cmd-1', exitCode: 0 },
        { criterionId: 'art-1', artifactHash: artHash },
        { criterionId: 'man-1', manualDecisionId: manual.manualDecisionId },
      ],
      reportRef: `gov-cfm://${ctx.rail.taskId}/review-report`,
    },
  });
  if (verdict.taskStatus !== 'APPROVED') {
    throw new ScenarioFailure(`评审结论后任务应为 APPROVED，实际 ${verdict.taskStatus}`);
  }
  return { reviewId: session.reviewId, reviewerCapabilityId: session.reviewerCapabilityId };
}

/** 评审结论后的标准收尾：意图消费 → 评审侧清理 → 合并归档清理 → COMPLETED。 */
export async function completeFromApproved(ctx: ScenarioCtx): Promise<void> {
  const { consumeCleanupIntents, runCleanup } = await import('../../src/services/cleanup.ts');
  await consumeCleanupIntents(cleanupDepsFor(ctx.rail, ctx.shared), { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
  await runCleanup(cleanupDepsFor(ctx.rail, ctx.shared), { taskId: ctx.rail.taskId, actor: 'gov-cfm' });
  const result = await mergesFor(ctx.rail, ctx.shared).completeTask({ taskId: ctx.rail.taskId, session: 'gov-cfm' });
  assert.equal(result.taskStatus, 'COMPLETED');
}

// db 查询助手（结论级）
export function taskStatusOf(shared: SharedContext, taskId: string): string {
  return String((shared.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId) as { status?: string } | undefined)?.status);
}

export function blockedReasonOf(shared: SharedContext, taskId: string): string | null {
  const value = (
    shared.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId) as { blocked_reason?: string | null } | undefined
  )?.blocked_reason;
  return value === null || value === undefined ? null : String(value);
}

export function claimStatusOf(shared: SharedContext, claimId: string): string {
  return String((shared.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claimId) as { status?: string } | undefined)?.status);
}

export function taskEventsOf(shared: SharedContext, taskId: string, type: string): Array<Record<string, unknown>> {
  return (
    shared.db
      .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC')
      .all(taskId, type) as Array<{ payload_json: string }>
  ).map((row) => JSON.parse(row.payload_json) as Record<string, unknown>);
}

export type { Category, ScenarioRecord };
