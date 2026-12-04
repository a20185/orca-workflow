/**
 * 独立评审服务（T3.2，设计 §8.2/§8.3/§10）：onMergeReady（暂停开发环境 + 建
 * 评审 Session）、review-accept、review-submit（结审 tree 检查 + 逐条证据核验 +
 * 通过/退回判定 + 退回恢复）、review-request（同版本补证据重送）。
 *
 * 关键不变量：
 * - 身份三拒：候选评审者命中声明者 / 本任务任何历史认领者（含当前认领者）即换人；
 * - 每次评审都是新 Session（新 reviewId + 新工作区 + 新评审者令牌）；
 * - 评审工作区创建后立即把 @ 钉回受审提交（jj edit -r，P0.4 发现 M 的修复）
 *   ——jj workspace add -r 的 @ 是受审提交的子提交，不钉回则结审 tree 门从
 *   创建起结构性不成立；
 * - 结审 tree 检查：评审工作副本提交必须仍等于受审提交，评审者改被审版本即作废重建；
 * - 版本、tree、证据、范围或预算任一不符都不能判 approved（changes_requested
 *   只核载荷完整性——失败证据正是退回理由，P0.4 concern①）；
 * - 评审资源销毁只发 cleanup_intent 事件，执行归 T3.3。
 *
 * 适配记录（相对简报字面）：
 * - reviews.verdict 受 CHECK 约束且无 pending 值——评审行在建 Session 时以
 *   'aborted'（唯一非结论值，部分唯一索引亦按非结论处理）落库作为「未出结论」
 *   占位，review-submit 时更新为最终结论。同一提交开新一轮评审（review-request
 *   补证据重送）时，先行结论行同样被置回 'aborted'（uq_reviews_conclusive 只允
 *   许一行结论）；历史结论与作废事实均以 reject/approve/review_superseded 事件
 *   载荷为真源。该行是否已被作废以 review_aborted / review_superseded 事件为真源。
 * - 退回 reasonClass 以 reject 事件载荷为真源（reviews 表无该列，T1.2 迁移已冻结）。
 * - review-submit 的落库顺序：结论/findings/evidence 先入事务，随后任务迁移——
 *   applyTaskTransition 自带事务边界不可嵌套；单写入者纪律下两步之间无交错窗口。
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { GovConfig } from '../config.ts';
import { formatZodIssues, GovError } from '../domain/errors.ts';
import type { TaskSpec } from '../domain/task-spec.ts';
import { applyClaimTransition } from '../state/claim-machine.ts';
import { applyTaskTransition } from '../state/task-machine.ts';
import { withTransaction } from '../db/database.ts';
import { issueToken } from '../auth.ts';
import {
  evidenceItemSchema,
  verifyManualDecision,
  type EvidenceItem,
} from './evidence.ts';
import type {
  EnvLifecyclePort,
  JjVersionPort,
  OrcaMessagingPort,
  OrcaSettlementPort,
  OrcaTerminalPort,
  TrustHandle,
  TrustProvision,
} from './ports.ts';
import { isUncertainOutcome } from './ports.ts';
import { loadDeclaredSpec, loadDeclaredSpecAny } from './tasks.ts';
import { asEngineeringSpec } from '../domain/workflow-spec.ts';
import { modelEffortFields, resolveRoleLaunch } from './model-channels.ts';
import { createDefaultTrustProvision, type StepLedger } from './workspaces.ts';
import {
  attachBudget,
  commandReadyDeadlineMs,
  commandTerminalTitle,
  openCommandTerminal,
  requireTerminalPort,
  resolveReadyTimeoutMs,
  resolveRequestBudgetMs,
  trustProvisionNote,
  type CommandTerminal,
} from './command-launch.ts';
import { removeGovWorkspaceDir } from './cleanup.ts';
import { assertReviewAcceptAdmission, assertReviewAdmission, type ConcurrencyLimits } from './budgets.ts';
import { recordExceptionNotification } from './status.ts';
import {
  errorMessage,
  latestActiveSubmission,
  loadDevWorkspace,
  recordCleanupIntent,
  recordTaskEvent,
  sha256Hex,
  withStepTimeout,
  type SubmissionRow,
} from './submissions.ts';
import type { ActionContext, ActionHandler } from '../api.ts';

const REVIEW_ID_PREFIX = 'grv_';
const WORKSPACE_ID_PREFIX = 'gws_';
const FINDING_ID_PREFIX = 'gfd_';
const EVIDENCE_ID_PREFIX = 'gev_';

/**
 * 评审者候选尝试上限：三类禁任身份各命中一次后仍须有第四人可选的最小上限；
 * 连续全部命中即视为无可用评审者转人工。
 */
export const REVIEWER_CANDIDATE_LIMIT = 4;

export const BLOCKED_REASONS = {
  envSuspendFailed: 'env_suspend_failed',
  noReviewer: 'no_reviewer',
  reviewBudgetExhausted: 'review_budget_exhausted',
  workspaceDiverged: 'workspace_diverged',
  envResumeFailed: 'env_resume_failed',
} as const;

/** 评审审计事件（自由 type；review_accept/reject/approve/review_aborted 由状态机记录）。 */
export const REVIEW_EVENT_TYPES = {
  created: 'review_created',
  reviewerRejected: 'reviewer_rejected',
  superseded: 'review_superseded',
  devEnvSuspended: 'dev_env_suspended',
  devEnvSuspendFailed: 'dev_env_suspend_failed',
  devEnvResumed: 'dev_env_resumed',
  returnRecoveryBlocked: 'return_recovery_blocked',
  returnCommentsFailed: 'return_comments_failed',
  /** 命令路线的终端几步：开终端、等就绪、关终端。评审没有步骤账本，记成事件。 */
  commandTerminal: 'review_command_terminal',
} as const;

function slugify(text: string): string {
  return text.replace(/[^A-Za-z0-9._-]/g, '-');
}

function randomId(prefix: string): string {
  return prefix + randomBytes(12).toString('base64url');
}

/** 适配层抛出的调用失败带上游错误码；不是这种错误时返回 null。 */
function orcaErrorCodeOf(err: unknown): string | null {
  const code = (err as { detail?: { orcaErrorCode?: unknown } } | null)?.detail?.orcaErrorCode;
  return typeof code === 'string' ? code : null;
}

interface ReviewRow {
  readonly reviewId: string;
  readonly submissionId: string;
  readonly verdict: string;
  readonly reviewerSession: string | null;
  readonly workspaceId: string | null;
  readonly dispatchId: string | null;
}

function latestReviewFor(db: DatabaseSync, submissionId: string): ReviewRow | undefined {
  const row = db
    .prepare(
      'SELECT review_id, submission_id, verdict, reviewer_session, workspace_id, dispatch_id FROM reviews WHERE submission_id = ? ORDER BY rowid DESC LIMIT 1',
    )
    .get(submissionId);
  if (row === undefined) {
    return undefined;
  }
  return {
    reviewId: String(row.review_id),
    submissionId: String(row.submission_id),
    verdict: String(row.verdict),
    reviewerSession: row.reviewer_session === null ? null : String(row.reviewer_session),
    workspaceId: row.workspace_id === null ? null : String(row.workspace_id),
    dispatchId: row.dispatch_id === null ? null : String(row.dispatch_id),
  };
}

function loadReview(db: DatabaseSync, reviewId: string): ReviewRow {
  const row = db
    .prepare('SELECT review_id, submission_id, verdict, reviewer_session, workspace_id, dispatch_id FROM reviews WHERE review_id = ?')
    .get(reviewId);
  if (row === undefined) {
    throw new GovError('E_NOT_FOUND', `评审不存在: ${reviewId}`);
  }
  return {
    reviewId: String(row.review_id),
    submissionId: String(row.submission_id),
    verdict: String(row.verdict),
    reviewerSession: row.reviewer_session === null ? null : String(row.reviewer_session),
    workspaceId: row.workspace_id === null ? null : String(row.workspace_id),
    dispatchId: row.dispatch_id === null ? null : String(row.dispatch_id),
  };
}

/**
 * 该评审是否已被作废（review_aborted / review_superseded 任务事件为真源——
 * 作废后该评审行不可再接受或出结论，可重建新评审）。
 */
function isReviewDead(db: DatabaseSync, taskId: string, reviewId: string): boolean {
  for (const type of ['review_aborted', REVIEW_EVENT_TYPES.superseded]) {
    const rows = db
      .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ?')
      .all(taskId, type);
    const dead = rows.some((row) => {
      try {
        const payload = JSON.parse(String(row.payload_json)) as {
          reviewId?: unknown;
          oldReviewId?: unknown;
        };
        return payload.reviewId === reviewId || payload.oldReviewId === reviewId;
      } catch {
        return false;
      }
    });
    if (dead) {
      return true;
    }
  }
  return false;
}

/** 任务评审行数（含 aborted）——轮数预算的真源。 */
function countReviews(db: DatabaseSync, taskId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS c FROM reviews r
         JOIN submissions s ON r.submission_id = s.submission_id
         JOIN claims cl ON s.claim_id = cl.claim_id
        WHERE cl.task_id = ?`,
    )
    .get(taskId);
  return Number(row?.c ?? 0);
}

/** 提交事件携带的开发证据清单（artifact 哈希比对的持久真源）。 */
function submissionManifest(db: DatabaseSync, taskId: string, submissionId: string): readonly EvidenceItem[] {
  const rows = db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq DESC')
    .all(taskId, 'submit');
  for (const row of rows) {
    try {
      const payload = JSON.parse(String(row.payload_json)) as { submissionId?: unknown; evidenceManifest?: unknown };
      if (payload.submissionId === submissionId && Array.isArray(payload.evidenceManifest)) {
        return payload.evidenceManifest as EvidenceItem[];
      }
    } catch {
      // 跳过损坏行，继续向旧事件回溯。
    }
  }
  return [];
}

/**
 * 身份三拒判定：候选评审者身份命中声明者 / 历史认领者 / 当前认领者时返回命
 * 中规则名，否则 null。历史与当前认领者同源（claims.claimer_session），以是否
 * 为当前认领区分标签。
 */
function reviewerRejectionRule(
  db: DatabaseSync,
  taskId: string,
  identity: string,
): 'declarer' | 'historical_claimer' | 'current_claimer' | null {
  const task = db.prepare('SELECT declared_session, current_claim_id FROM tasks WHERE task_id = ?').get(taskId);
  if (task === undefined) {
    return 'declarer';
  }
  if (identity === String(task.declared_session)) {
    return 'declarer';
  }
  const claims = db
    .prepare('SELECT claim_id, claimer_session FROM claims WHERE task_id = ? AND claimer_session IS NOT NULL')
    .all(taskId);
  for (const claim of claims) {
    if (identity === String(claim.claimer_session)) {
      return task.current_claim_id !== null && String(claim.claim_id) === String(task.current_claim_id)
        ? 'current_claimer'
        : 'historical_claimer';
    }
  }
  return null;
}

function setBlockedReason(db: DatabaseSync, taskId: string, reason: string): void {
  db.prepare('UPDATE tasks SET blocked_reason = ?, updated_at = ? WHERE task_id = ?').run(
    reason,
    new Date().toISOString(),
    taskId,
  );
}

/**
 * 评审没有步骤账本：operations 表只按认领和合并开单。命令路线的终端几步改记成事件，
 * 形状照 StepLedger 的四个动作：开终端拿到句柄就落一行，再往下走；之后哪一步失败、
 * 进程崩溃，都查得到这个终端。
 */
function createReviewTerminalLedger(db: DatabaseSync, taskId: string, reviewId: string, session: string): StepLedger {
  let next = 0;
  const record = (
    status: 'IN_FLIGHT' | 'CONFIRMED' | 'FAILED' | 'UNCERTAIN',
    step: string,
    stage: string,
    fields: Record<string, unknown>,
  ): void => {
    recordTaskEvent(db, taskId, REVIEW_EVENT_TYPES.commandTerminal, session, { reviewId, status, step, stage, ...fields });
  };
  return {
    begin(stage, refs) {
      next += 1;
      const step = `${reviewId}:${stage}:${next}`;
      record('IN_FLIGHT', step, stage, { refs });
      return step;
    },
    confirm(step, stage, refs) {
      record('CONFIRMED', step, stage, { refs });
    },
    fail(step, stage, code, message) {
      record('FAILED', step, stage, { code, message });
    },
    uncertain(step, stage, message) {
      record('UNCERTAIN', step, stage, { message });
    },
  };
}

// ---------------------------------------------------------------------------
// 服务
// ---------------------------------------------------------------------------

export interface ReviewServiceDeps {
  readonly db: DatabaseSync;
  readonly config: GovConfig;
  /**
   * 评审者候选被拒时要释放它的派工，用到 workerRelease。装配进来的端口是完整的 Orca 适配器
   * 时一定有它；只承诺消息面的端口可以没有，这时被拒候选只停不释放，原因记进
   * reviewer_rejected 事件。
   */
  readonly orca: OrcaMessagingPort & Partial<Pick<OrcaSettlementPort, 'workerRelease'>>;
  /** JjVersionPort（P2.3 起含 editRev）：评审工作区创建后必须把 @ 钉回受审提交（发现 M）。 */
  readonly jj: JjVersionPort;
  readonly env: EnvLifecyclePort;
  readonly stepTimeoutMs?: number | undefined;
  /**
   * T6.2 评审并发准入（§11.2 一活动评审）：注入后 createReviewSession 在任何
   * 资源动作（暂停开发环境、建评审工作区/环境、评审者派工）之前检查活动评审
   * 数，达到上限抛 E_BUDGET_EXCEEDED（等待信号）。服务直连缺省不设门。
   */
  readonly concurrency?: ConcurrencyLimits | undefined;
  /**
   * 评审者走命令路线时，开终端之前给评审工作区预置信任；--agent 路线用不到它。缺省向
   * 宿主 Claude 配置写入，和认领的缺省是同一个实现；单测必须注入假实现，不得写宿主配置。
   */
  readonly trustProvision?: TrustProvision | undefined;
  /** 命令路线等 agent 就绪的时限，默认 60 秒；实际多久还受请求剩余时间限制（见 command-launch.ts）。 */
  readonly commandReadyTimeoutMs?: number | undefined;
  /**
   * 命令路线按请求剩余时间限制等就绪和挂派工的时长时，用的请求处理时间上限。默认是宿主的
   * 30 秒。不经宿主直接调用服务的调用方可以放宽。
   */
  readonly commandRequestBudgetMs?: number | undefined;
}

export interface ReviewSessionResult {
  readonly taskId: string;
  readonly reviewId: string;
  readonly submissionId: string;
  readonly reviewerSession: string;
  /** reviewer 明文令牌仅创建时返回一次；幂等重放路径为 null。 */
  readonly reviewerToken: string | null;
  readonly reviewerCapabilityId: string | null;
  readonly workspaceId: string;
  readonly envInstanceId: string;
  readonly dispatchId: string;
  readonly taskStatus: string;
  readonly idempotentReplay: boolean;
}

export interface ReviewAcceptResult {
  readonly taskId: string;
  readonly reviewId: string;
  readonly taskStatus: 'IN_REVIEW';
}

export interface ReviewSubmitResult {
  readonly taskId: string;
  readonly reviewId: string;
  readonly submissionId: string;
  readonly verdict: 'approved' | 'changes_requested';
  readonly taskStatus: string;
  readonly findingsRecorded: number;
  readonly evidenceRecorded: number;
  /** 退回意见送达结果（approved 时为 null）。 */
  readonly returnDelivery: 'sent' | 'skipped_no_dispatch' | 'send_failed' | null;
}

export interface ReviewSubmitPayload {
  readonly verdict: 'approved' | 'changes_requested';
  readonly reasonClass?: 'code' | 'evidence' | 'process' | undefined;
  readonly findings: readonly FindingItem[];
  readonly evidence: readonly EvidenceItem[];
  readonly reportRef: string;
}

export interface FindingItem {
  readonly severity: 'critical' | 'high' | 'medium' | 'low';
  readonly note: string;
  readonly disposition: 'OPEN' | 'PARKED' | 'RESOLVED';
  readonly parkedReason?: string | undefined;
}

export interface ReviewService {
  onMergeReady(input: { taskId: string; session: string }): Promise<ReviewSessionResult>;
  reviewRequest(input: {
    taskId: string;
    claimId: string;
    tokenClaimId: string | null;
    session: string;
  }): Promise<ReviewSessionResult>;
  reviewAccept(input: {
    taskId: string;
    reviewId: string;
    tokenReviewId: string | null;
    session: string;
  }): Promise<ReviewAcceptResult>;
  reviewSubmit(input: {
    taskId: string;
    reviewId: string;
    tokenReviewId: string | null;
    session: string;
    payload: ReviewSubmitPayload;
  }): Promise<ReviewSubmitResult>;
}

export function createReviewService(deps: ReviewServiceDeps): ReviewService {
  const db = deps.db;
  const stepTimeoutMs = deps.stepTimeoutMs ?? 25_000;
  const trustProvision = deps.trustProvision ?? createDefaultTrustProvision();
  const commandRequestBudgetMs = resolveRequestBudgetMs(deps.commandRequestBudgetMs);

  /** 暂停开发环境（进评审前提）。失败（确定或不确定）一律认领 UNCERTAIN 转人工，不建评审。 */
  async function suspendDevEnv(taskId: string, session: string): Promise<void> {
    const dev = loadDevWorkspace(db, taskId);
    if (dev.envInstanceId === null) {
      return;
    }
    try {
      await withStepTimeout(deps.env.suspend(dev.envInstanceId), stepTimeoutMs, 'review_suspend_dev_env');
    } catch (err) {
      const message = errorMessage(err);
      // 认领 ACTIVE→UNCERTAIN：暂停失败后写权限状态存疑，绝不能继续建评审。
      applyClaimTransition(db, dev.claimId, 'UNCERTAIN');
      setBlockedReason(db, taskId, BLOCKED_REASONS.envSuspendFailed);
      recordTaskEvent(db, taskId, REVIEW_EVENT_TYPES.devEnvSuspendFailed, session, {
        claimId: dev.claimId,
        envInstanceId: dev.envInstanceId,
        message,
      });
      recordExceptionNotification(db, {
        taskId,
        session,
        dedupeKey: `${BLOCKED_REASONS.envSuspendFailed}:${dev.claimId}`,
        subject: '开发环境暂停失败（评审未建立）',
        detail: message,
      });
      if (isUncertainOutcome(err)) {
        throw new GovError('E_CLAIM_UNCERTAIN', `暂停开发环境结果不确定: ${message}`);
      }
      throw err instanceof GovError
        ? err
        : new GovError('E_ENV_LIFECYCLE_FAILED', `暂停开发环境失败(认领已置 UNCERTAIN 转人工): ${message}`);
    }
    db.prepare('UPDATE workspaces SET env_status = ? WHERE workspace_id = ?').run('suspended', dev.workspaceId);
    recordTaskEvent(db, taskId, REVIEW_EVENT_TYPES.devEnvSuspended, session, {
      claimId: dev.claimId,
      envInstanceId: dev.envInstanceId,
    });
  }

  /**
   * 建 Independent 评审 Session：预算门 → 暂停开发环境 → 评审工作区（base=受审
   * 提交）→ 评审环境（无 0000 门，完整性靠结审 tree 检查）→ 评审者派工（身份
   * 三拒换人）→ 评审行 + reviewer 令牌。任一确定失败尽力回收已建资源。
   */
  async function createReviewSession(
    taskId: string,
    submission: SubmissionRow,
    session: string,
    /** 请求进入服务层的时刻：命令路线按请求剩余时间限制等就绪和挂派工的时长。 */
    requestStartedAt: number,
  ): Promise<ReviewSessionResult> {
    // P1.3 起联合读取一次：v1/v2 engineering 投影供预算/仓库面，v2 专属的
    // stageChannels 供评审者阶段通道解析（spec 不再二次读取声明事件）。
    const specAny = loadDeclaredSpecAny(db, taskId, deps.config);
    const spec = asEngineeringSpec(specAny);
    const task = db.prepare('SELECT status, orca_task_id FROM tasks WHERE task_id = ?').get(taskId);
    const orcaTaskId = task?.orca_task_id;
    if (orcaTaskId === undefined || orcaTaskId === null) {
      throw new GovError('E_REQUEST_INVALID', `任务尚未完成 Orca 登记: ${taskId}`);
    }

    // T6.2 评审并发准入：在任何资源动作（暂停开发环境、建评审资源、评审者
    // 派工）之前检查活动评审数；达到上限即等待，不改任何状态。这道门数的是处于
    // IN_REVIEW 的任务，建会话不改任务状态，硬上限由 reviewAccept 的同一道门守住，
    // 所以后面的名单查询放在这道门之后不会让上限失效。
    if (deps.concurrency !== undefined) {
      assertReviewAdmission(db, taskId, deps.concurrency);
    }

    // 评审者角色解析（复查结构性规则、阶段通道、核对 agent 已安装）与 claims 的
    // 执行者接线同构：在任何资源动作之前完成。任一项不满足都是确定失败，拒绝建
    // 评审（§16.5），不得换用别的 agent 或模型启动。
    const reviewerLaunch = await resolveRoleLaunch(deps.config, deps.orca, specAny, 'reviewer', stepTimeoutMs);
    // 命令路线要用的终端端口：装配进来的端口没有终端那几个方法时，在暂停开发环境、建评审
    // 资源之前就拒绝。评审者不写启动命令时用不到它。
    const command = reviewerLaunch.command;
    const terminalPort: OrcaTerminalPort | null = command !== undefined ? requireTerminalPort(deps.orca, 'reviewer') : null;

    // 等待 Orca 期间另一路可能已经为同一个提交建好了评审。建会话不改任务状态，单比状态
    // 发现不了它；不拦的话会建出第二个评审工作区、容器和评审者派工。所以把 onMergeReady
    // 入口的幂等判断在这里再做一次，顺序也和入口一样，先判幂等再比状态：两处对同一份库
    // 给出同一个结局，返回已有的评审。先到的评审已经被接受、任务进了 IN_REVIEW 时，
    // 后到的这一路也是拿到已有的评审，不是报状态变化。
    // 它只拦得住「先到的那一路已经建完，后到的才拿到名单」。两路同时放开仍然会各建一个，
    // 那需要评审行写入时的互斥，这次不做。
    const raced = existingReviewSession(taskId, submission.submissionId);
    if (raced !== undefined) {
      return raced;
    }

    // 等待 Orca 期间任务状态可能变了，比如被取消。下面的第一个动作是暂停开发环境，
    // 之后还会建评审工作区、容器并派发评审者；给一个状态已经变了任务做这些，取消
    // 路径登记的清理收不住它们，所以状态和进入本函数时不一致就拒绝。
    const latestStatus = String(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status);
    if (latestStatus !== String(task?.status)) {
      throw new GovError(
        'E_REQUEST_INVALID',
        `任务状态在解析评审者期间发生变化(${String(task?.status)} 变成 ${latestStatus})，不建评审: ${taskId}`,
      );
    }

    // 暂停开发环境：评审期间执行者不得再写受审工作副本。
    await suspendDevEnv(taskId, session);

    // 轮数预算（含 aborted）：新评审是第 count+1 轮，超出即转人工。
    const count = countReviews(db, taskId);
    if (count >= spec.budget.maxReviewRounds) {
      setBlockedReason(db, taskId, BLOCKED_REASONS.reviewBudgetExhausted);
      recordTaskEvent(db, taskId, 'review_budget_exhausted', session, {
        reviews: count,
        maxReviewRounds: spec.budget.maxReviewRounds,
      });
      recordExceptionNotification(db, {
        taskId,
        session,
        dedupeKey: `${BLOCKED_REASONS.reviewBudgetExhausted}:${taskId}`,
        subject: '评审轮数预算耗尽',
        detail: `已建 ${count} 轮评审(上限 ${spec.budget.maxReviewRounds})`,
      });
      throw new GovError(
        'E_BUDGET_EXCEEDED',
        `评审轮数已达上限 ${spec.budget.maxReviewRounds}(含中止)，转人工: ${taskId}`,
      );
    }

    const repo = deps.config.repos.find((r) => r.repoId === spec.repoId);
    if (repo === undefined) {
      throw new GovError('E_REPO_NOT_CONFIGURED', `repoId 未在配置中: ${spec.repoId}`);
    }
    const seq = count + 1;
    const reviewId = randomId(REVIEW_ID_PREFIX);
    const jjName = `gr-${slugify(taskId)}-${seq}`;
    const repoHostPath = repo.hostPath;
    const wsRoot = join(repoHostPath, '.gov-workspaces');
    const wsPath = join(wsRoot, jjName);
    // 等就绪最迟的时刻和挂派工的时限都从请求进入这里起算：建评审工作区、容器用掉的时间算在
    // 里面，评审者被拒换人时前一个候选用掉的时间也算在里面。
    const readyDeadlineMs = commandReadyDeadlineMs(requestStartedAt, commandRequestBudgetMs);
    const workspaceId = randomId(WORKSPACE_ID_PREFIX);
    let hostPath: string | undefined;
    /** 命令路线给当前候选开的终端；候选被拒、建评审失败时关掉，关掉后置回 undefined。 */
    let commandTerminal: CommandTerminal | undefined;
    /** 命令路线给评审工作区预置的信任；建评审失败时随工作区一起撤销。 */
    let commandTrustHandle: TrustHandle | undefined;
    /**
     * 命令路线的终端没能关掉时为真。评审的工作区还在被那个终端使用，这次不能回收任何
     * 评审资源，交人工处理。
     */
    let resourcesKept = false;
    const terminalLedger = createReviewTerminalLedger(db, taskId, reviewId, session);

    /**
     * 命令路线的终端用不上了，关掉它。关不掉时置 resourcesKept 并返回没关掉的原因；调用方
     * 这时不能回收评审资源。
     */
    async function discardCommandTerminal(terminal: CommandTerminal, reason: string): Promise<string | null> {
      const closed = await terminal.close(reason);
      if (closed.ok) {
        commandTerminal = undefined;
        return null;
      }
      resourcesKept = true;
      return closed.message;
    }

    /** 终端没能关掉时抛出的错误：写明留在外的评审资源，人按它清理。 */
    function terminalKeptError(terminal: CommandTerminal, cause: string, closeError: string): GovError {
      return new GovError(
        'E_CLEANUP_FAILED',
        `建评审失败(${cause})，命令路线的终端 ${terminal.handle} 又没能关掉(${closeError})。` +
          `评审的工作区 ${hostPath ?? workspaceId}、它的容器和这个终端都没有回收，需要人工处理后才能再建评审: ${taskId}`,
      );
    }

    /** 确定失败的资源回收（尽力而为）：评审环境 → 评审工作区。 */
    async function rollbackWorkspace(envInstanceId: string | null): Promise<string[]> {
      const errors: string[] = [];
      let envSettled = false;
      if (envInstanceId !== null) {
        try {
          await withStepTimeout(deps.env.destroy(envInstanceId), stepTimeoutMs, 'review_rollback_env');
          envSettled = true;
        } catch (cleanupErr) {
          errors.push(`env.destroy(${envInstanceId}): ${errorMessage(cleanupErr)}`);
        }
      }
      if (commandTrustHandle !== undefined) {
        try {
          await commandTrustHandle.cleanup();
        } catch (cleanupErr) {
          errors.push(`trust.cleanup: ${errorMessage(cleanupErr)}`);
        }
      }
      try {
        await withStepTimeout(deps.jj.workspaceForget(jjName), stepTimeoutMs, 'review_rollback_ws');
      } catch (cleanupErr) {
        errors.push(`jj.workspaceForget(${jjName}): ${errorMessage(cleanupErr)}`);
      }
      // 目录的守卫和删除都在 removeGovWorkspaceDir 里：配置里的仓库路径带符号链接时，拿拼出来
      // 的根比前缀会比不上，以前这时目录悄悄留下来，也不报错。
      if (hostPath !== undefined) {
        try {
          const problem = await removeGovWorkspaceDir({ workspaceHostPath: hostPath, repoHostPath });
          if (problem !== null) {
            errors.push(problem);
          }
        } catch (cleanupErr) {
          errors.push(`工作区目录 ${hostPath} 没有删除: ${errorMessage(cleanupErr)}`);
        }
      }
      db.prepare('UPDATE workspaces SET env_status = ?, cleanup_status = ? WHERE workspace_id = ?').run(
        envSettled ? null : 'uncertain',
        'rolled_back',
        workspaceId,
      );
      return errors;
    }

    try {
      // 评审工作区：base 钉在受审提交上。
      mkdirSync(wsRoot, { recursive: true });
      const added = await withStepTimeout(
        deps.jj.workspaceAdd({ name: jjName, path: wsPath, rev: submission.commitId }),
        stepTimeoutMs,
        'review_workspace_add',
      );
      hostPath = realpathSync(added.path);
      // 发现 M：jj workspace add -r 的 @ 是受审提交的子提交，结审 tree 门
      // （snapshot == commitId）从创建起结构性不成立。创建后立即把 @ 钉回受审
      // 提交（P0.4 驱动侧同法验证）：评审者未改动时 snapshot 稳定等于受审提交；
      // 任何写入都并入 @ 使其偏离，结审照拦——篡改检测语义完整。
      await withStepTimeout(
        deps.jj.editRev({ dir: hostPath, rev: submission.commitId }),
        stepTimeoutMs,
        'review_workspace_pin',
      );
      db.prepare(
        'INSERT INTO workspaces (workspace_id, jj_workspace_name, host_path, base_commit_id) VALUES (?, ?, ?, ?)',
      ).run(workspaceId, jjName, hostPath, submission.commitId);

      // 评审环境：标准双层挂载；无 0000 门——完整性由结审 tree 检查保证。
      const taskDirRel = `${slugify(reviewId)}-r`;
      mkdirSync(join(hostPath, taskDirRel), { recursive: true });
      const created = await withStepTimeout(
        deps.env.create({ workspaceHostPath: hostPath, taskDirRel }),
        stepTimeoutMs,
        'review_env_create',
      );
      const envInstanceId = created.envInstanceId;
      await withStepTimeout(deps.env.setWritable(envInstanceId), stepTimeoutMs, 'review_env_set_writable');
      db.prepare('UPDATE workspaces SET env_instance_id = ?, env_status = ? WHERE workspace_id = ?').run(
        envInstanceId,
        'running',
        workspaceId,
      );

      // 评审者派工与身份三拒：候选身份取自派工回执（sessionId，缺失时退回
      // dispatchId）；命中禁任身份即停掉该派工换下一候选。
      let chosen: { dispatchId: string; identity: string } | undefined;
      for (let attempt = 1; attempt <= REVIEWER_CANDIDATE_LIMIT; attempt++) {
        if (command !== undefined && terminalPort !== null) {
          // 信任预置排在开终端之前：没有预置信任时 Claude Code 停在安全确认上，起不来。
          commandTrustHandle ??= await withStepTimeout(trustProvision(hostPath), stepTimeoutMs, 'review_trust');
          // 每个候选之前都会看请求剩余时间（在 openCommandTerminal 里）：从开终端到挂上派工至少
          // 要十几秒，不够就不开这个候选的终端，按请求时间不够失败，不把账算在命令头上。
          const opened = await openCommandTerminal(
            {
              orca: terminalPort,
              ledger: terminalLedger,
              stepTimeoutMs,
              readyTimeoutMs: resolveReadyTimeoutMs(deps.commandReadyTimeoutMs),
              readyDeadlineMs,
              requestStartedAt,
            },
            {
              worktree: `path:${hostPath}`,
              command,
              title: commandTerminalTitle('reviewer', taskId),
              trustNote: trustProvisionNote(trustProvision),
              refs: { reviewId, attempt, workspaceId },
            },
          );
          if (!opened.ok) {
            if (opened.uncertain) {
              // 终端可能已经开出来却没拿到句柄，或者没能关掉：评审资源不回收，交人工。
              resourcesKept = true;
              throw new GovError(
                'E_CLEANUP_FAILED',
                `评审者启动结果不确定(阶段 ${opened.stage})，评审的工作区 ${hostPath}、它的容器和可能开出来的终端都没有回收，需要人工处理: ${opened.message}`,
              );
            }
            throw new GovError('E_CLAIM_PREP_FAILED', `评审者启动失败(阶段 ${opened.stage}): ${opened.message}`);
          }
          const candidateTerminal = opened.terminal;
          commandTerminal = candidateTerminal;
          // 等就绪期间另一路可能已经建好同一提交的评审，任务状态也可能变了。和等 Orca 名单
          // 之后一样，把入口的两个判断再做一次；不成立就关终端、回收这一路的资源。
          const racedWhileWaiting = existingReviewSession(taskId, submission.submissionId);
          if (racedWhileWaiting !== undefined) {
            const closeError = await discardCommandTerminal(candidateTerminal, 'another_review_exists');
            if (closeError !== null) {
              throw terminalKeptError(candidateTerminal, '同一提交已有评审', closeError);
            }
            await rollbackWorkspace(envInstanceId);
            return racedWhileWaiting;
          }
          const statusAfterWait = String(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status);
          if (statusAfterWait !== String(task?.status)) {
            throw new GovError(
              'E_REQUEST_INVALID',
              `任务状态在等评审者就绪期间发生变化(${String(task?.status)} 变成 ${statusAfterWait})，不建评审: ${taskId}`,
            );
          }
        }
        // 挂派工之前看请求剩余时间，不够就不挂：这时去挂，做完多半在宿主回超时之后，评审者
        // 起来了而令牌没人拿得到。不挂就关终端、回收评审资源，按失败报出去。
        let attachStepTimeoutMs = stepTimeoutMs;
        if (commandTerminal !== undefined) {
          const budget = attachBudget(readyDeadlineMs, stepTimeoutMs);
          if (!budget.ok) {
            const closeError = await discardCommandTerminal(commandTerminal, 'request_budget');
            if (closeError !== null) {
              throw terminalKeptError(commandTerminal, '请求剩余时间不够，没有挂派工', closeError);
            }
            throw new GovError('E_CLAIM_PREP_FAILED', `${budget.message}。这一轮评审没有建成，评审资源已经回收`);
          }
          attachStepTimeoutMs = budget.stepTimeoutMs;
        }
        let raw: { sessionId?: unknown; dispatchId: string };
        try {
          const started = await withStepTimeout(
            commandTerminal !== undefined
              ? deps.orca.workerStart({
                  task: String(orcaTaskId),
                  worktree: `path:${hostPath}`,
                  terminal: commandTerminal.handle,
                })
              : deps.orca.workerStart({
                  task: String(orcaTaskId),
                  worktree: `path:${hostPath}`,
                  agent: reviewerLaunch.agent,
                  ...modelEffortFields(reviewerLaunch),
                }),
            // 挂派工做完得越晚，结果越可能被宿主丢掉，所以命令路线这一步不超过请求剩下的时间。
            attachStepTimeoutMs,
            'review_worker_start',
          );
          raw = started.raw as { sessionId?: unknown; dispatchId: string };
        } catch (err) {
          if (err instanceof Error && orcaErrorCodeOf(err) === 'task_not_startable') {
            // 错误码和原始输出都保留，只把原因补进信息。评审者派工用的是执行者同一个 Orca 任务，
            // 一个任务同时只能有一个活着的派工；另建任务的做法见 docs/pilot/README.md 的发现 G。
            err.message =
              `${err.message}。执行者的派工还没有结算，Orca 不允许在同一个任务上再派评审者`;
            throw err;
          }
          if (isUncertainOutcome(err) && commandTerminal !== undefined) {
            // 派工可能已经挂上去并在运行，终端不能关，评审资源也不能回收。错误码保持原样，
            // 信息里写明留下了什么。
            resourcesKept = true;
            throw new GovError(
              err instanceof GovError ? err.code : 'E_ORCA_CALL_FAILED',
              `${errorMessage(err)}。挂派工的结果不确定，派工可能已经挂上去并在运行：评审的工作区 ${hostPath}、` +
                `它的容器 ${envInstanceId} 和终端 ${commandTerminal.handle} 都没有回收，需要人工处理`,
            );
          }
          throw err;
        }
        const identity = typeof raw.sessionId === 'string' && raw.sessionId.length > 0 ? raw.sessionId : raw.dispatchId;
        const rule = reviewerRejectionRule(db, taskId, identity);
        if (rule === null) {
          chosen = { dispatchId: raw.dispatchId, identity };
          break;
        }
        // 换人前先结束被拒候选。命令路线的派工挂在 gov 开的终端上，Orca 停不掉它，关掉终端它
        // 才结束（2026-11-29 实测），所以顺序是关终端、停派工、释放派工。后两步尽力而为，失败
        // 随拒绝事件留档；被拒的候选没有评审行，收尾时不会再有清理项来补做。
        const rejectedTerminal = commandTerminal;
        if (rejectedTerminal !== undefined) {
          const closeError = await discardCommandTerminal(rejectedTerminal, 'reviewer_rejected');
          if (closeError !== null) {
            // 终端关不掉，评审资源不能回收，交人工。先把拒绝这件事记下来，再抛错。
            recordTaskEvent(db, taskId, REVIEW_EVENT_TYPES.reviewerRejected, session, {
              reviewId,
              identity,
              rule,
              dispatchId: raw.dispatchId,
              attempt,
              launchTerminal: rejectedTerminal.handle,
              terminalCloseFailed: closeError,
            });
            throw terminalKeptError(rejectedTerminal, '候选评审者命中身份禁任', closeError);
          }
        }
        const settlementErrors: string[] = [];
        try {
          await withStepTimeout(deps.orca.workerStop(raw.dispatchId), stepTimeoutMs, 'review_worker_stop');
        } catch (stopErr) {
          settlementErrors.push(`workerStop(${raw.dispatchId}): ${errorMessage(stopErr)}`);
        }
        if (deps.orca.workerRelease === undefined) {
          settlementErrors.push(`workerRelease(${raw.dispatchId}): 装配进来的 Orca 端口没有释放派工的方法`);
        } else {
          try {
            await withStepTimeout(deps.orca.workerRelease(raw.dispatchId), stepTimeoutMs, 'review_worker_release');
          } catch (releaseErr) {
            settlementErrors.push(`workerRelease(${raw.dispatchId}): ${errorMessage(releaseErr)}`);
          }
        }
        recordTaskEvent(db, taskId, REVIEW_EVENT_TYPES.reviewerRejected, session, {
          reviewId,
          identity,
          rule,
          dispatchId: raw.dispatchId,
          attempt,
          ...(settlementErrors.length > 0 ? { settlementErrors } : {}),
          ...(rejectedTerminal !== undefined ? { launchTerminal: rejectedTerminal.handle } : {}),
        });
      }
      if (chosen === undefined) {
        const rollbackErrors = await rollbackWorkspace(envInstanceId);
        setBlockedReason(db, taskId, BLOCKED_REASONS.noReviewer);
        recordCleanupIntent(db, taskId, session, {
          reason: 'no_reviewer',
          review: { reviewId, workspaceId, envInstanceId, dispatchId: null },
        });
        recordExceptionNotification(db, {
          taskId,
          session,
          dedupeKey: `${BLOCKED_REASONS.noReviewer}:${taskId}`,
          subject: '无可用评审者',
          detail: `连续 ${REVIEWER_CANDIDATE_LIMIT} 个候选均命中身份禁任`,
        });
        throw new GovError(
          'E_NO_REVIEWER',
          `连续 ${REVIEWER_CANDIDATE_LIMIT} 个评审者候选均命中身份禁任(声明者/历史认领者/当前认领者)，转人工: ${taskId}${
            rollbackErrors.length > 0 ? `; 回收残误: ${rollbackErrors.join('; ')}` : ''
          }`,
        );
      }

      // 评审行（verdict 以 aborted 占位——见文件头适配记录）+ reviewer 令牌。
      // 同一提交已有结论行时先作废该行（uq_reviews_conclusive_per_submission 只
      // 允许一行结论；历史结论以 reject/approve 事件为真源，作废事实以
      // review_superseded 事件为真源）。review-request 补证据重送即走此路径。
      withTransaction(db, (tx) => {
        const conclusive = tx
          .prepare("SELECT review_id, verdict FROM reviews WHERE submission_id = ? AND verdict <> 'aborted'")
          .get(submission.submissionId);
        if (conclusive !== undefined) {
          const supersededPayload = JSON.stringify({
            oldReviewId: String(conclusive.review_id),
            oldVerdict: String(conclusive.verdict),
            newReviewId: reviewId,
            reason: 'same_submission_new_round',
          });
          tx.prepare("UPDATE reviews SET verdict = 'aborted' WHERE review_id = ?").run(String(conclusive.review_id));
          tx.prepare(
            'INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          ).run(
            taskId,
            REVIEW_EVENT_TYPES.superseded,
            session,
            supersededPayload,
            sha256Hex(supersededPayload),
            new Date().toISOString(),
          );
        }
        tx.prepare(
          `INSERT INTO reviews (review_id, submission_id, dispatch_id, reviewer_session, workspace_id, verdict, created_at)
           VALUES (?, ?, ?, ?, ?, 'aborted', ?)`,
        ).run(reviewId, submission.submissionId, chosen.dispatchId, chosen.identity, workspaceId, new Date().toISOString());
      });
      const issued = issueToken(db, {
        role: 'reviewer',
        taskId,
        reviewId,
        ttlSeconds: spec.budget.maxWallSeconds,
      });
      recordTaskEvent(db, taskId, REVIEW_EVENT_TYPES.created, session, {
        reviewId,
        submissionId: submission.submissionId,
        reviewerSession: chosen.identity,
        dispatchId: chosen.dispatchId,
        workspaceId,
        envInstanceId,
        round: seq,
        // 审计（与 claim_worker_start 的 agent/模型/通道回执同构）：本次派发实际
        // 使用的 agent 值（agent 名或 agent Command）、角色写的模型与推理强度、通道回执。
        agent: reviewerLaunch.agent,
        ...modelEffortFields(reviewerLaunch),
        ...(reviewerLaunch.receipt !== undefined
          ? { channelId: reviewerLaunch.receipt.channelId, settingsPath: reviewerLaunch.receipt.settingsPath }
          : {}),
        // 命令路线：命令原样记下；launchTerminal 是 gov 为评审者开的终端，收尾时按它关终端。
        ...(command !== undefined && commandTerminal !== undefined
          ? { command, launchTerminal: commandTerminal.handle }
          : {}),
      });

      return {
        taskId,
        reviewId,
        submissionId: submission.submissionId,
        reviewerSession: chosen.identity,
        reviewerToken: issued.token,
        reviewerCapabilityId: issued.capabilityId,
        workspaceId,
        envInstanceId,
        dispatchId: chosen.dispatchId,
        taskStatus: String(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status),
        idempotentReplay: false,
      };
    } catch (err) {
      if (isUncertainOutcome(err) || resourcesKept) {
        // 结果不确定：资源不回收（外部可能仍在建），交人工处置。命令路线的终端没能关掉时
        // 同样不回收：评审的工作区还在被那个终端使用。
        throw err;
      }
      // 命令路线先关终端，再回收评审资源；关不掉时资源留下，交人工。
      if (commandTerminal !== undefined) {
        const closeError = await discardCommandTerminal(commandTerminal, 'review_create_failed');
        if (closeError !== null) {
          throw terminalKeptError(commandTerminal, errorMessage(err), closeError);
        }
      }
      // no_reviewer 已自行回收；其余确定失败在此统一回收后原样上抛。
      if (!(err instanceof GovError && err.code === 'E_NO_REVIEWER')) {
        const envRow = db
          .prepare('SELECT env_instance_id FROM workspaces WHERE workspace_id = ?')
          .get(workspaceId);
        const rollbackErrors = await rollbackWorkspace(
          envRow?.env_instance_id === undefined || envRow.env_instance_id === null ? null : String(envRow.env_instance_id),
        );
        if (rollbackErrors.length > 0) {
          recordTaskEvent(db, taskId, 'review_create_rollback_errors', session, { reviewId, rollbackErrors });
        }
      }
      throw err;
    }
  }

  /**
   * 同一个提交的活跃评审（结论未出、也没有被作废）已经建好时，返回它的既有事实；
   * 没有这样的评审就返回 undefined。重复轮询走这条幂等分支：不二次暂停开发环境、
   * 不重复建资源，评审者令牌只在首次创建时发过，这里是 null。
   */
  function existingReviewSession(taskId: string, submissionId: string): ReviewSessionResult | undefined {
    const existing = latestReviewFor(db, submissionId);
    if (existing === undefined || existing.verdict !== 'aborted' || isReviewDead(db, taskId, existing.reviewId)) {
      return undefined;
    }
    const wsRow =
      existing.workspaceId === null
        ? undefined
        : db.prepare('SELECT env_instance_id FROM workspaces WHERE workspace_id = ?').get(existing.workspaceId);
    return {
      taskId,
      reviewId: existing.reviewId,
      submissionId,
      reviewerSession: existing.reviewerSession ?? '',
      reviewerToken: null,
      reviewerCapabilityId: null,
      workspaceId: existing.workspaceId ?? '',
      envInstanceId: wsRow?.env_instance_id === null || wsRow?.env_instance_id === undefined ? '' : String(wsRow.env_instance_id),
      dispatchId: existing.dispatchId ?? '',
      taskStatus: String(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status),
      idempotentReplay: true,
    };
  }

  async function onMergeReady(input: { taskId: string; session: string }): Promise<ReviewSessionResult> {
    const requestStartedAt = Date.now();
    const task = db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(input.taskId);
    if (task === undefined) {
      throw new GovError('E_NOT_FOUND', `任务不存在: ${input.taskId}`);
    }
    const submission = latestActiveSubmission(db, input.taskId);
    if (submission === undefined) {
      throw new GovError('E_REQUEST_INVALID', `任务无可审提交(onMergeReady): ${input.taskId}`);
    }
    // 重复轮询的幂等分支：同一提交的活跃评审已建，返回既有事实（不二次暂停/建资源）。
    const existing = existingReviewSession(input.taskId, submission.submissionId);
    if (existing !== undefined) {
      return existing;
    }
    if (String(task.status) !== 'REVIEW_REQUESTED') {
      throw new GovError(
        'E_REQUEST_INVALID',
        `任务状态 ${String(task.status)} 不可建评审(须 REVIEW_REQUESTED): ${input.taskId}`,
      );
    }
    return createReviewSession(input.taskId, submission, input.session, requestStartedAt);
  }

  async function reviewRequest(input: {
    taskId: string;
    claimId: string;
    tokenClaimId: string | null;
    session: string;
  }): Promise<ReviewSessionResult> {
    // 命令路线要按请求剩余时间限制等就绪的时长，从进入这里起算。
    const requestStartedAt = Date.now();
    if (input.tokenClaimId === null || input.tokenClaimId !== input.claimId) {
      throw new GovError(
        'E_REVIEW_REQUEST_INVALID',
        `令牌未绑定该认领(令牌绑定 ${input.tokenClaimId ?? '无'}, 请求 ${input.claimId})`,
      );
    }
    const task = db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(input.taskId);
    if (task === undefined) {
      throw new GovError('E_NOT_FOUND', `任务不存在: ${input.taskId}`);
    }
    if (String(task.status) !== 'CHANGES_REQUESTED') {
      throw new GovError(
        'E_REVIEW_REQUEST_INVALID',
        `任务状态 ${String(task.status)} 不可补证据重送(须 CHANGES_REQUESTED): ${input.taskId}`,
      );
    }
    // 最近一次退回的 reasonClass 以 reject 事件为真源；仅证据/流程类允许同版本重送。
    const rejectRows = db
      .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq DESC')
      .all(input.taskId, 'reject');
    const lastReject = rejectRows.map((row) => {
      try {
        return JSON.parse(String(row.payload_json)) as {
          reviewId?: unknown;
          submissionId?: unknown;
          reasonClass?: unknown;
        };
      } catch {
        return null;
      }
    })[0];
    if (lastReject === null || lastReject === undefined) {
      throw new GovError('E_REVIEW_REQUEST_INVALID', `任务无退回记录，不可 review request: ${input.taskId}`);
    }
    if (lastReject.reasonClass !== 'evidence' && lastReject.reasonClass !== 'process') {
      throw new GovError(
        'E_REVIEW_REQUEST_INVALID',
        `退回类型 ${String(lastReject.reasonClass)} 不允许同版本补证据重送(仅 evidence/process): ${input.taskId}`,
      );
    }
    const submission = latestActiveSubmission(db, input.taskId);
    if (submission === undefined || submission.submissionId !== lastReject.submissionId) {
      throw new GovError(
        'E_REVIEW_REQUEST_INVALID',
        `退回对应提交已不是当前有效提交(需重新 submit 或 rebase): ${input.taskId}`,
      );
    }
    // 版本仍为该 submission：开发工作副本自提交后未再改动。
    const dev = loadDevWorkspace(db, input.taskId);
    if (dev.claimId !== input.claimId) {
      throw new GovError('E_REVIEW_REQUEST_INVALID', `认领不是任务当前认领: ${input.claimId}`);
    }
    const snap = await withStepTimeout(deps.jj.snapshot(dev.hostPath), stepTimeoutMs, 'review_request_snapshot');
    if (snap.commitId !== submission.commitId) {
      throw new GovError(
        'E_REVIEW_REQUEST_INVALID',
        `工作副本版本已离开受审提交(${snap.commitId} ≠ ${submission.commitId})，需重新提交: ${input.taskId}`,
      );
    }

    const sessionResult = await createReviewSession(input.taskId, submission, input.session, requestStartedAt);
    const transition = applyTaskTransition(db, input.taskId, 'review_request', {
      actor: input.session,
      payload: { reviewId: sessionResult.reviewId, submissionId: submission.submissionId },
    });
    return { ...sessionResult, taskStatus: transition.to };
  }

  async function reviewAccept(input: {
    taskId: string;
    reviewId: string;
    tokenReviewId: string | null;
    session: string;
  }): Promise<ReviewAcceptResult> {
    if (input.tokenReviewId === null || input.tokenReviewId !== input.reviewId) {
      throw new GovError(
        'E_REVIEW_FORBIDDEN',
        `令牌未绑定该评审(令牌绑定 ${input.tokenReviewId ?? '无'}, 请求 ${input.reviewId})`,
      );
    }
    const review = loadReview(db, input.reviewId);
    const submission = db
      .prepare('SELECT s.commit_id FROM submissions s JOIN claims c ON s.claim_id = c.claim_id WHERE s.submission_id = ? AND c.task_id = ?')
      .get(review.submissionId, input.taskId);
    if (submission === undefined) {
      throw new GovError('E_REQUEST_INVALID', `评审不属于该任务: ${input.reviewId}`);
    }
    if (review.verdict !== 'aborted') {
      throw new GovError('E_REQUEST_INVALID', `评审已出结论(${review.verdict})，不可再接受: ${input.reviewId}`);
    }
    if (isReviewDead(db, input.taskId, review.reviewId)) {
      throw new GovError('E_REQUEST_INVALID', `评审已被作废(需重建)，不可接受: ${input.reviewId}`);
    }
    // codex-loop iter2 HIGH：accept 是任务翻进 IN_REVIEW 的唯一入口，在此补并发
    // 门——iter1 的创建门只计 IN_REVIEW，两任务先依次建评审 session（各自计数
    // 时对方尚未 IN_REVIEW）、再依次 accept 即双双进入 IN_REVIEW 突破上限。拒绝
    // 是等待信号：任务保持 REVIEW_REQUESTED，待在审评审出结论后重试。
    if (deps.concurrency !== undefined) {
      assertReviewAcceptAdmission(db, input.taskId, deps.concurrency);
    }
    const transition = applyTaskTransition(db, input.taskId, 'review_accept', {
      actor: input.session,
      payload: { reviewId: review.reviewId },
    });
    return { taskId: input.taskId, reviewId: review.reviewId, taskStatus: transition.to as 'IN_REVIEW' };
  }

  /**
   * 逐条证据核验：approved 时每条验收标准都有对应证据行且满足类型要求——
   * command 型 exitCode==0；artifact 型哈希与提交侧开发证据清单一致；manual 型
   * 必须引用归属本任务该 criterion 的宿主 manual-approve 回执（伪造/跨任务/跨
   * criterion 均 E_MANUAL_RECEIPT_INVALID），其余不符 E_REQUEST_INVALID。
   *
   * changes_requested 只做载荷完整性核验（criterionId 必须真实归属本任务）：
   * 失败的命令、不一致的哈希正是退回的理由，必须能作为证据提交——合格性
   * 校验只约束 approved（P0.4 试点 concern① 野生实证：rev3f s2 第 1 轮退回
   * 被「cmd-1 exitCode 非 0」在入口封死，回路不可达）。
   */
  function validateEvidence(
    taskId: string,
    spec: TaskSpec,
    submission: SubmissionRow,
    items: readonly EvidenceItem[],
    verdict: 'approved' | 'changes_requested',
  ): void {
    for (const item of items) {
      if (!spec.acceptanceCriteria.some((c) => c.criterionId === item.criterionId)) {
        throw new GovError('E_REQUEST_INVALID', `证据引用未知 criterionId: ${item.criterionId}`);
      }
    }
    if (verdict !== 'approved') {
      return;
    }
    const byCriterion = new Map(items.map((item) => [item.criterionId, item]));
    const manifestByCriterion = new Map(
      submissionManifest(db, taskId, submission.submissionId).map((item) => [item.criterionId, item]),
    );
    for (const criterion of spec.acceptanceCriteria) {
      const item = byCriterion.get(criterion.criterionId);
      if (item === undefined) {
        throw new GovError('E_REQUEST_INVALID', `验收标准 ${criterion.criterionId} 缺少评审证据`);
      }
      if (criterion.type === 'command') {
        if (item.exitCode !== 0) {
          throw new GovError(
            'E_REQUEST_INVALID',
            `命令型标准 ${criterion.criterionId} exitCode 非 0: ${String(item.exitCode ?? '缺失')}`,
          );
        }
      } else if (criterion.type === 'artifact') {
        if (item.artifactHash === undefined) {
          throw new GovError('E_REQUEST_INVALID', `artifact 标准 ${criterion.criterionId} 缺少 artifactHash`);
        }
        const declared = manifestByCriterion.get(criterion.criterionId)?.artifactHash;
        if (declared === undefined) {
          throw new GovError(
            'E_REQUEST_INVALID',
            `提交侧开发证据清单未声明 ${criterion.criterionId} 的 artifactHash，无法比对`,
          );
        }
        if (item.artifactHash !== declared) {
          throw new GovError(
            'E_REQUEST_INVALID',
            `artifact 标准 ${criterion.criterionId} 哈希不一致(评审 ${item.artifactHash}, 提交侧 ${declared})`,
          );
        }
      } else {
        if (item.manualDecisionId === undefined) {
          throw new GovError('E_REQUEST_INVALID', `manual 标准 ${criterion.criterionId} 缺少 manualDecisionId`);
        }
        verifyManualDecision(db, taskId, criterion.criterionId, item.manualDecisionId);
      }
    }
  }

  function validateFindings(findings: readonly FindingItem[], verdict: 'approved' | 'changes_requested'): void {
    for (const finding of findings) {
      if (finding.disposition === 'PARKED' && (finding.parkedReason === undefined || finding.parkedReason.length === 0)) {
        throw new GovError(
          'E_REQUEST_INVALID',
          `PARKED 问题缺停泊理由(severity=${finding.severity}): ${finding.note}`,
        );
      }
    }
    if (verdict !== 'approved') {
      return;
    }
    // 通过判定：OPEN 的中高严重度（critical/high/medium）阻止签核；low 必须全部
    // PARKED（含理由）或 RESOLVED——即任何 OPEN 问题都不能签核通过。
    for (const finding of findings) {
      if (finding.disposition !== 'OPEN') {
        continue;
      }
      if (finding.severity === 'low') {
        throw new GovError(
          'E_REQUEST_INVALID',
          `low 问题未停泊/未解决，阻止签核: ${finding.note}`,
        );
      }
      throw new GovError(
        'E_REQUEST_INVALID',
        `OPEN ${finding.severity} 问题阻止签核: ${finding.note}`,
      );
    }
  }

  /** 退回恢复：工作副本仍钉在受审提交 → 恢复开发环境并定向送达退回意见。 */
  async function recoverFromRejection(
    taskId: string,
    submission: SubmissionRow,
    session: string,
    reasonClass: string,
    findings: readonly FindingItem[],
  ): Promise<'sent' | 'skipped_no_dispatch' | 'send_failed'> {
    const dev = loadDevWorkspace(db, taskId);
    const snap = await withStepTimeout(deps.jj.snapshot(dev.hostPath), stepTimeoutMs, 'reject_recovery_snapshot');
    if (snap.commitId !== submission.commitId) {
      setBlockedReason(db, taskId, BLOCKED_REASONS.workspaceDiverged);
      recordTaskEvent(db, taskId, REVIEW_EVENT_TYPES.returnRecoveryBlocked, session, {
        reason: BLOCKED_REASONS.workspaceDiverged,
        expected: submission.commitId,
        actual: snap.commitId,
      });
      recordExceptionNotification(db, {
        taskId,
        session,
        dedupeKey: `${BLOCKED_REASONS.workspaceDiverged}:${taskId}`,
        subject: '退回恢复受阻：开发工作副本偏离受审提交',
        detail: `${snap.commitId} ≠ ${submission.commitId}`,
      });
      throw new GovError(
        'E_WORKSPACE_DIVERGED',
        `开发工作副本已偏离受审提交(${snap.commitId} ≠ ${submission.commitId})，退回恢复转人工: ${taskId}`,
      );
    }
    if (dev.envInstanceId !== null) {
      try {
        await withStepTimeout(deps.env.resume(dev.envInstanceId), stepTimeoutMs, 'reject_recovery_resume');
      } catch (err) {
        const message = errorMessage(err);
        setBlockedReason(db, taskId, BLOCKED_REASONS.envResumeFailed);
        recordTaskEvent(db, taskId, REVIEW_EVENT_TYPES.returnRecoveryBlocked, session, {
          reason: BLOCKED_REASONS.envResumeFailed,
          message,
        });
        recordExceptionNotification(db, {
          taskId,
          session,
          dedupeKey: `${BLOCKED_REASONS.envResumeFailed}:${dev.claimId}`,
          subject: '退回恢复受阻：开发环境恢复失败',
          detail: message,
        });
        throw isUncertainOutcome(err)
          ? new GovError('E_CLAIM_UNCERTAIN', `恢复开发环境结果不确定: ${message}`)
          : err instanceof GovError
            ? err
            : new GovError('E_ENV_LIFECYCLE_FAILED', `恢复开发环境失败(转人工): ${message}`);
      }
      db.prepare('UPDATE workspaces SET env_status = ? WHERE workspace_id = ?').run('running', dev.workspaceId);
      recordTaskEvent(db, taskId, REVIEW_EVENT_TYPES.devEnvResumed, session, { envInstanceId: dev.envInstanceId });
    }
    if (dev.dispatchId === null) {
      return 'skipped_no_dispatch';
    }
    const lines = findings.map(
      (f) => `[${f.severity}/${f.disposition}] ${f.note}${f.parkedReason !== undefined ? `（停泊理由: ${f.parkedReason}）` : ''}`,
    );
    try {
      await withStepTimeout(
        deps.orca.sendToDispatch({
          dispatch: dev.dispatchId,
          type: 'status',
          subject: `review 退回(${reasonClass}): ${taskId}`,
          body: lines.length > 0 ? lines.join('\n') : '(无逐项问题)',
        }),
        stepTimeoutMs,
        'reject_recovery_send',
      );
      return 'sent';
    } catch (err) {
      // 意见送达失败不改变任务状态（已在 CHANGES_REQUESTED，执行者可经 status 轮询）。
      recordTaskEvent(db, taskId, REVIEW_EVENT_TYPES.returnCommentsFailed, session, {
        dispatchId: dev.dispatchId,
        message: errorMessage(err),
      });
      return 'send_failed';
    }
  }

  async function reviewSubmit(input: {
    taskId: string;
    reviewId: string;
    tokenReviewId: string | null;
    session: string;
    payload: ReviewSubmitPayload;
  }): Promise<ReviewSubmitResult> {
    if (input.tokenReviewId === null || input.tokenReviewId !== input.reviewId) {
      throw new GovError(
        'E_REVIEW_FORBIDDEN',
        `令牌未绑定该评审(令牌绑定 ${input.tokenReviewId ?? '无'}, 请求 ${input.reviewId})`,
      );
    }
    const payload = input.payload;
    const task = db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(input.taskId);
    if (task === undefined) {
      throw new GovError('E_NOT_FOUND', `任务不存在: ${input.taskId}`);
    }
    const review = loadReview(db, input.reviewId);
    const submissionRow = db
      .prepare(
        'SELECT s.submission_id, s.commit_id, s.tree_id, s.created_at FROM submissions s JOIN claims c ON s.claim_id = c.claim_id WHERE s.submission_id = ? AND c.task_id = ?',
      )
      .get(review.submissionId, input.taskId);
    if (submissionRow === undefined) {
      throw new GovError('E_REQUEST_INVALID', `评审不属于该任务: ${input.reviewId}`);
    }
    const submission: SubmissionRow = {
      submissionId: String(submissionRow.submission_id),
      claimId: '',
      commitId: String(submissionRow.commit_id),
      treeId: submissionRow.tree_id === null ? null : String(submissionRow.tree_id),
      createdAt: String(submissionRow.created_at),
    };
    if (review.verdict !== 'aborted') {
      throw new GovError('E_REQUEST_INVALID', `评审已出结论(${review.verdict}): ${input.reviewId}`);
    }
    if (String(task.status) !== 'IN_REVIEW') {
      throw new GovError(
        'E_REQUEST_INVALID',
        `任务状态 ${String(task.status)} 不可提交评审结论(须 IN_REVIEW): ${input.taskId}`,
      );
    }
    if (payload.verdict === 'changes_requested' && payload.reasonClass === undefined) {
      throw new GovError('E_REQUEST_INVALID', '退回必须携带 reasonClass(code|evidence|process)');
    }
    validateFindings(payload.findings, payload.verdict);

    // 结审 tree 检查：评审工作副本必须仍钉在受审提交——评审者改动被审版本即
    // 评审无效，作废回 REVIEW_REQUESTED 重建（结论不落库）。
    if (review.workspaceId === null) {
      throw new GovError('E_REQUEST_INVALID', `评审未绑定工作区: ${input.reviewId}`);
    }
    const reviewWs = db
      .prepare('SELECT host_path FROM workspaces WHERE workspace_id = ?')
      .get(review.workspaceId);
    if (reviewWs === undefined) {
      throw new GovError('E_REQUEST_INVALID', `评审工作区行缺失: ${review.workspaceId}`);
    }
    const snap = await withStepTimeout(
      deps.jj.snapshot(String(reviewWs.host_path)),
      stepTimeoutMs,
      'review_submit_snapshot',
    );
    if (snap.commitId !== submission.commitId) {
      applyTaskTransition(db, input.taskId, 'review_aborted', {
        actor: input.session,
        payload: { reviewId: review.reviewId, reason: 'review_tree_changed', expected: submission.commitId, actual: snap.commitId },
      });
      recordCleanupIntent(db, input.taskId, input.session, {
        reason: 'review_tree_changed',
        review: {
          reviewId: review.reviewId,
          workspaceId: review.workspaceId,
          envInstanceId: null,
          dispatchId: review.dispatchId,
        },
      });
      throw new GovError(
        'E_REVIEW_TREE_CHANGED',
        `评审工作副本已偏离受审提交(${snap.commitId} ≠ ${submission.commitId})，评审作废重建: ${input.reviewId}`,
      );
    }

    // 逐条证据核验（approved 全量合格性；changes_requested 仅完整性——见
    // validateEvidence 注释）。
    const spec = loadDeclaredSpec(db, input.taskId, deps.config);
    validateEvidence(input.taskId, spec, submission, payload.evidence, payload.verdict);

    // 结论落库：评审行、findings、evidence 三者一事务（迁移紧随其后，见文件头顺序注记）。
    withTransaction(db, (tx) => {
      tx.prepare(
        'UPDATE reviews SET verdict = ?, report_ref = ?, reviewed_commit_id = ?, reviewed_tree_id = ? WHERE review_id = ?',
      ).run(payload.verdict, payload.reportRef, snap.commitId, snap.treeId, review.reviewId);
      const insertFinding = tx.prepare(
        'INSERT INTO findings (finding_id, review_id, submission_id, severity, status, note, parked_reason, resolved_in_submission_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const finding of payload.findings) {
        insertFinding.run(
          randomId(FINDING_ID_PREFIX),
          review.reviewId,
          submission.submissionId,
          finding.severity,
          finding.disposition,
          finding.note,
          finding.disposition === 'PARKED' ? (finding.parkedReason ?? null) : null,
          finding.disposition === 'RESOLVED' ? submission.submissionId : null,
        );
      }
      const insertEvidence = tx.prepare(
        'INSERT INTO evidence (evidence_id, criterion_id, review_id, commit_id, content_hash, exit_code, produced_by, manual_decision_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const item of payload.evidence) {
        insertEvidence.run(
          randomId(EVIDENCE_ID_PREFIX),
          item.criterionId,
          review.reviewId,
          submission.commitId,
          item.artifactHash ?? null,
          item.exitCode ?? null,
          'reviewer',
          item.manualDecisionId ?? null,
        );
      }
    });

    let taskStatus: string;
    if (payload.verdict === 'approved') {
      const transition = applyTaskTransition(db, input.taskId, 'approve', {
        actor: input.session,
        payload: { reviewId: review.reviewId, reportRef: payload.reportRef },
      });
      taskStatus = transition.to;
      db.prepare('UPDATE tasks SET reviewed_commit_id = ?, updated_at = ? WHERE task_id = ?').run(
        submission.commitId,
        new Date().toISOString(),
        input.taskId,
      );
    } else {
      const transition = applyTaskTransition(db, input.taskId, 'reject', {
        actor: input.session,
        payload: {
          reviewId: review.reviewId,
          submissionId: submission.submissionId,
          reasonClass: payload.reasonClass ?? null,
          reportRef: payload.reportRef,
          findings: payload.findings,
        },
      });
      taskStatus = transition.to;
    }

    // 评审资源销毁意图（T3.3 执行）。
    const reviewEnv = db
      .prepare('SELECT env_instance_id FROM workspaces WHERE workspace_id = ?')
      .get(review.workspaceId);
    recordCleanupIntent(db, input.taskId, input.session, {
      reason: payload.verdict === 'approved' ? 'review_approved' : 'review_rejected',
      review: {
        reviewId: review.reviewId,
        workspaceId: review.workspaceId,
        envInstanceId:
          reviewEnv?.env_instance_id === null || reviewEnv?.env_instance_id === undefined ? null : String(reviewEnv.env_instance_id),
        dispatchId: review.dispatchId,
      },
    });

    let delivery: 'sent' | 'skipped_no_dispatch' | 'send_failed' | null = null;
    if (payload.verdict === 'changes_requested') {
      delivery = await recoverFromRejection(
        input.taskId,
        submission,
        input.session,
        payload.reasonClass ?? 'evidence',
        payload.findings,
      );
    }

    return {
      taskId: input.taskId,
      reviewId: review.reviewId,
      submissionId: submission.submissionId,
      verdict: payload.verdict,
      taskStatus,
      findingsRecorded: payload.findings.length,
      evidenceRecorded: payload.evidence.length,
      returnDelivery: delivery,
    };
  }

  return { onMergeReady, reviewRequest, reviewAccept, reviewSubmit };
}

// ---------------------------------------------------------------------------
// api.ts 接线
// ---------------------------------------------------------------------------

export const findingItemSchema = z.strictObject({
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  note: z.string().min(1),
  disposition: z.enum(['OPEN', 'PARKED', 'RESOLVED']),
  parkedReason: z.string().min(1).optional(),
});

const reviewSubmitPayloadSchema = z.strictObject({
  taskId: z.string().min(1),
  reviewId: z.string().min(1).optional(),
  verdict: z.enum(['approved', 'changes_requested']),
  reasonClass: z.enum(['code', 'evidence', 'process']).optional(),
  findings: z.array(findingItemSchema),
  evidence: z.array(evidenceItemSchema),
  reportRef: z.string().min(1),
});

const reviewAcceptPayloadSchema = z.strictObject({
  taskId: z.string().min(1),
  reviewId: z.string().min(1).optional(),
});

export interface ReviewHandlersDeps {
  readonly config: GovConfig;
  readonly orca: OrcaMessagingPort;
  readonly jj: JjVersionPort;
  readonly env: EnvLifecyclePort;
  readonly stepTimeoutMs?: number | undefined;
  /** T6.2 评审并发准入；生产装配注入（见 ReviewServiceDeps.concurrency）。 */
  readonly concurrency?: ConcurrencyLimits | undefined;
  /** 评审者走命令路线时的信任预置（见 ReviewServiceDeps.trustProvision）。 */
  readonly trustProvision?: TrustProvision | undefined;
  /** 命令路线等就绪的时限（见 ReviewServiceDeps.commandReadyTimeoutMs）。 */
  readonly commandReadyTimeoutMs?: number | undefined;
}

function buildService(deps: ReviewHandlersDeps, ctx: ActionContext): ReviewService {
  return createReviewService({
    db: ctx.db,
    config: deps.config,
    orca: deps.orca,
    jj: deps.jj,
    env: deps.env,
    ...(deps.stepTimeoutMs !== undefined ? { stepTimeoutMs: deps.stepTimeoutMs } : {}),
    ...(deps.concurrency !== undefined ? { concurrency: deps.concurrency } : {}),
    ...(deps.trustProvision !== undefined ? { trustProvision: deps.trustProvision } : {}),
    ...(deps.commandReadyTimeoutMs !== undefined ? { commandReadyTimeoutMs: deps.commandReadyTimeoutMs } : {}),
  });
}

export function createReviewAcceptHandler(deps: ReviewHandlersDeps): ActionHandler {
  return async (ctx: ActionContext) => {
    const parsed = reviewAcceptPayloadSchema.safeParse(ctx.payload);
    if (!parsed.success) {
      throw new GovError('E_REQUEST_INVALID', `payload 校验失败(review-accept): ${formatZodIssues(parsed.error)}`);
    }
    const reviewId = parsed.data.reviewId ?? ctx.token.reviewId ?? '';
    return buildService(deps, ctx).reviewAccept({
      taskId: parsed.data.taskId,
      reviewId,
      tokenReviewId: ctx.token.reviewId,
      session: ctx.token.capabilityId,
    });
  };
}

export function createReviewSubmitHandler(deps: ReviewHandlersDeps): ActionHandler {
  return async (ctx: ActionContext) => {
    const parsed = reviewSubmitPayloadSchema.safeParse(ctx.payload);
    if (!parsed.success) {
      throw new GovError('E_REQUEST_INVALID', `payload 校验失败(review-submit): ${formatZodIssues(parsed.error)}`);
    }
    const reviewId = parsed.data.reviewId ?? ctx.token.reviewId ?? '';
    return buildService(deps, ctx).reviewSubmit({
      taskId: parsed.data.taskId,
      reviewId,
      tokenReviewId: ctx.token.reviewId,
      session: ctx.token.capabilityId,
      payload: {
        verdict: parsed.data.verdict,
        ...(parsed.data.reasonClass !== undefined ? { reasonClass: parsed.data.reasonClass } : {}),
        findings: parsed.data.findings,
        evidence: parsed.data.evidence,
        reportRef: parsed.data.reportRef,
      },
    });
  };
}

const reviewRequestPayloadSchema = z.strictObject({
  taskId: z.string().min(1),
  claimId: z.string().min(1).optional(),
});

export function createReviewRequestHandler(deps: ReviewHandlersDeps): ActionHandler {
  return async (ctx: ActionContext) => {
    const parsed = reviewRequestPayloadSchema.safeParse(ctx.payload);
    if (!parsed.success) {
      throw new GovError('E_REQUEST_INVALID', `payload 校验失败(review-request): ${formatZodIssues(parsed.error)}`);
    }
    const claimId = parsed.data.claimId ?? ctx.token.claimId ?? '';
    return buildService(deps, ctx).reviewRequest({
      taskId: parsed.data.taskId,
      claimId,
      tokenClaimId: ctx.token.claimId,
      session: ctx.token.capabilityId,
    });
  };
}
