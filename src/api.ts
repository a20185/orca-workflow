/**
 * 动作分发注册表与 T1.3 三个真实现（doctor / status / token-issue）。
 * T3.x 业务动词后续经 registerHandler 接入；契约内（§9.1）未注册动作由
 * server 层返回 E_ACTION_UNIMPLEMENTED。
 *
 * P1.1 TaskSpec v2 路由：declare/claim/accept 复用既有动作名，按任务书
 * workType 的分支在 tasks.ts/claims.ts 服务内部完成（engineering 走原 workspace
 * 管线；research/experiment 走 runRoot 路径）——本注册表与 P0.3 生产装配不新增
 * 第二套入口、适配器层或 v1 启动路径。
 *
 * P2.1 研究路由：research 任务在 declare/claim/cancel 三个动作上先判型再分派
 * ——researchDeps 注入时到达研究服务（services/research.ts），缺省时抛
 * E_ACTION_UNIMPLEMENTED 明确失败关闭（research 任务绝不静默走工程路径）。
 *
 * P2.2 实验路由：experiment 任务在同样三个动作上判型分派到实验服务
 * （services/experiments.ts），失败关闭语义同研究侧。
 *
 * 本模块与 server.ts / auth.ts / operations.ts 在整条调用链上禁止
 * import node:child_process：payload 的任何字段只作为数据查库或校验，
 * 绝不拼接为 shell 命令或文件路径执行。
 */
import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { assertRuntime, loadConfig, type GovConfig } from './config.ts';
import { MIGRATIONS } from './db/migrations.ts';
import { openDatabase } from './db/database.ts';
import { formatZodIssues, GovError } from './domain/errors.ts';
import { GOV_ACTIONS_BY_ROLE, GOV_ROLES } from './domain/roles.ts';
import { issueToken, type TokenInfo } from './auth.ts';
import { createDeclareHandler } from './services/tasks.ts';
import {
  createAcceptHandler,
  createClaimHandler,
  type ClaimHandlersDeps,
} from './services/claims.ts';
import {
  createCancelHandler,
  createFailHandler,
  createSubmitHandler,
} from './services/submissions.ts';
import { createRebaseHandler } from './services/rebases.ts';
import { createManualApproveHandler } from './services/evidence.ts';
import {
  createReviewAcceptHandler,
  createReviewRequestHandler,
  createReviewSubmitHandler,
} from './services/reviews.ts';
import type { EnvLifecyclePort, JjVersionPort, OrcaMessagingPort } from './services/ports.ts';
import {
  createOperationResumeHandler,
  createOperationShowHandler,
  type RecoveryHandlersDeps,
} from './services/recovery.ts';
import { createSplitHandler, type ChildrenHandlersDeps } from './services/children.ts';
import { createGuardAuthorizeHandler } from './guard/guard-authorize.ts';
import { assertTaskClaimAdmission, type ConcurrencyLimits } from './services/budgets.ts';
import { createStatusService } from './services/status.ts';
import {
  createResearchCancelHandler,
  createResearchClaimHandler,
  createResearchDeclareHandler,
  type ResearchHandlersDeps,
} from './services/research.ts';
import {
  createExperimentCancelHandler,
  createExperimentClaimHandler,
  createExperimentDeclareHandler,
  type ExperimentHandlersDeps,
} from './services/experiments.ts';
import { readTaskWorkType } from './services/tasks.ts';
import type { WorkType } from './domain/workflow-spec.ts';

export interface ActionContext {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly config: GovConfig;
  readonly configPath: string;
  readonly token: TokenInfo;
  readonly payload: unknown;
}

export type ActionHandler = (ctx: ActionContext) => Promise<unknown>;

export interface HandlerRegistry {
  registerHandler(action: string, handler: ActionHandler): void;
  lookup(action: string): ActionHandler | undefined;
}

export function createHandlerRegistry(): HandlerRegistry {
  const handlers = new Map<string, ActionHandler>();
  return {
    registerHandler(action, handler) {
      handlers.set(action, handler);
    },
    lookup(action) {
      return handlers.get(action);
    },
  };
}

/** §9.1 全部动作名；token-issue 是引导型签发动作，guard-authorize 是 T5.1 受限启动器的授权动作，均随 doctor 一并视为合法名。 */
const KNOWN_ACTION_NAMES: readonly string[] = [
  ...new Set(Object.values(GOV_ACTIONS_BY_ROLE).flat()),
  'token-issue',
  'guard-authorize',
];

export function isValidActionName(action: string): boolean {
  return KNOWN_ACTION_NAMES.includes(action);
}

function parsePayload<T>(schema: z.ZodType<T>, payload: unknown, action: string): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new GovError('E_REQUEST_INVALID', `payload 校验失败(${action}): ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

const doctorPayloadSchema = z.strictObject({});

interface DoctorItem {
  readonly ok: boolean;
  readonly error?: string;
  readonly [detail: string]: unknown;
}

function checkNode(): DoctorItem {
  try {
    assertRuntime(process.version);
    return { ok: true, version: process.version };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

async function checkConfig(configPath: string): Promise<DoctorItem> {
  try {
    const config = await loadConfig(configPath);
    return { ok: true, repoCount: config.repos.length };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/** 用独立连接真开一次库文件并核对迁移已到最新——宿主连接活着不代表文件健康。 */
function checkDb(dbPath: string): DoctorItem {
  try {
    const probe = openDatabase(dbPath);
    try {
      const applied = probe
        .prepare('SELECT id FROM migrations ORDER BY id ASC')
        .all()
        .map((row) => Number(row.id));
      const latest = MIGRATIONS.map((m) => m.id);
      const upToDate =
        applied.length === latest.length && applied.every((id, i) => id === latest[i]);
      if (!upToDate) {
        return { ok: false, error: `迁移未到最新: 库中 [${applied.join(',')}]，程序 [${latest.join(',')}]` };
      }
      return { ok: true, migrationIds: applied };
    } finally {
      probe.close();
    }
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

function doctorHandler(): ActionHandler {
  return async (ctx) => {
    parsePayload(doctorPayloadSchema, ctx.payload, 'doctor');
    return {
      node: checkNode(),
      config: await checkConfig(ctx.configPath),
      db: checkDb(ctx.dbPath),
    };
  };
}

// ---------------------------------------------------------------------------
// status（T6.2 起由状态服务供题：摘要 + 阻塞原因 + 下一步 + 状态变化通知）
// ---------------------------------------------------------------------------

const statusPayloadSchema = z.strictObject({
  taskId: z.string().min(1),
  // 客户端自报身份字段：接受并随 operations 回执留档，但绝不参与鉴权判定。
  session_id: z.string().min(1).optional(),
});

const statusHandler: ActionHandler = async (ctx) => {
  const input = parsePayload(statusPayloadSchema, ctx.payload, 'status');
  return createStatusService({ db: ctx.db, config: ctx.config }).summarize(input.taskId);
};

// ---------------------------------------------------------------------------
// token-issue
// ---------------------------------------------------------------------------

const tokenIssuePayloadSchema = z.strictObject({
  role: z.enum(GOV_ROLES),
  taskId: z.string().min(1).optional(),
  ttlSeconds: z.number().int().min(1).optional(),
});

const tokenIssueHandler: ActionHandler = async (ctx) => {
  // 双保险：正常路径下无 token-issue 动作的令牌已在 authenticate 被拒。
  if (ctx.token.role !== 'operator') {
    throw new GovError('E_FORBIDDEN_ACTION', 'token-issue 仅 operator 令牌可调用');
  }
  const input = parsePayload(tokenIssuePayloadSchema, ctx.payload, 'token-issue');
  const issued = issueToken(ctx.db, {
    role: input.role,
    taskId: input.taskId,
    ttlSeconds: input.ttlSeconds,
  });
  return {
    token: issued.token,
    capabilityId: issued.capabilityId,
    role: input.role,
    taskId: input.taskId ?? null,
    actions: issued.actions,
    expiresAt: issued.expiresAt,
  };
};

// ---------------------------------------------------------------------------

export interface CoreHandlerDeps {
  readonly config: GovConfig;
  readonly configPath: string;
  /** T3.1 声明/认领/接受的端口依赖；注入后三个 handler 才注册（真实适配器注入归 T6.x）。 */
  readonly claimDeps?: ClaimHandlersDeps | undefined;
  /**
   * T3.2 提交/评审/rebase/证据的端口依赖（扩展端口：jj 版本操作、环境暂停
   * 恢复、Orca 消息与结算）；注入后相应 handler 才注册。onMergeReady 是编排
   * 轮询的内部调用，不经 API 面；split 归 T4.x，保持未注册。
   */
  readonly reviewDeps?: {
    readonly orca: OrcaMessagingPort;
    readonly jj: JjVersionPort;
    readonly env: EnvLifecyclePort;
    readonly stepTimeoutMs?: number | undefined;
    /** T6.2 评审并发准入；生产装配注入。 */
    readonly concurrency?: ConcurrencyLimits | undefined;
  } | undefined;
  /**
   * T4.1 恢复层端口依赖（operation-show / operation-resume 的真实现）：Orca
   * 结算+事实面、jj 合并+事实面、环境生命周期面与可选只读容器事实/Run 归属。
   * 注入后两个 operator 动作才注册；其余恢复动作（替换/替代/协调恢复）不占
   * §9.1 动作名，由编排层直调服务。
   */
  readonly recoveryDeps?: RecoveryHandlersDeps | undefined;
  /**
   * T4.2 父子任务端口依赖（split 动作的真实现；jj 需附带父版本快进扩展端口，
   * 适配器面外的动词由调用方注入）。注入后 executor 动作 split 才注册；
   * resumeParent/completeChildTask 为编排层内部入口，不占 §9.1 动作名。
   */
  readonly childrenDeps?: ChildrenHandlersDeps | undefined;
  /**
   * P2.1 研究流程端口依赖：注入后 research 任务的 declare/claim/cancel 经
   * 路由包装到达研究服务（services/research.ts）；缺省时 research 任务在这些
   * 动作上明确失败关闭（E_ACTION_UNIMPLEMENTED），绝不静默落入工程路径。
   */
  readonly researchDeps?: ResearchHandlersDeps | undefined;
  /**
   * P2.2 实验流程端口依赖：注入后 experiment 任务的 declare/claim/cancel 经
   * 路由包装到达实验服务（services/experiments.ts）；缺省时明确失败关闭
   * （E_ACTION_UNIMPLEMENTED），绝不静默落入工程路径。judge 可选注入——缺省
   * 时 evaluateRuns 在服务内明确未实现（评测通道属试点装配面）。
   */
  readonly experimentDeps?: ExperimentHandlersDeps | undefined;
  /**
   * T6.2 跨任务并发准入（§11.2 两任务一评审）：claim/review 已由服务层
   * （claimDeps/reviewDeps.concurrency）强制；split 会在服务内部为子任务建
   * 认领（children.ts 不在 T6.2 改动面），因此在 handler 层包同一任务准入。
   */
  readonly concurrency?: ConcurrencyLimits | undefined;
}

/**
 * split 的任务准入包装：子任务认领占一个任务槽位，派发前按 §11.2 检查。
 * payload.taskId 缺席时跳过准入（由 split 服务自身的载荷校验拒绝）。
 */
function withSplitTaskAdmission(limits: ConcurrencyLimits | undefined, handler: ActionHandler): ActionHandler {
  if (limits === undefined) {
    return handler;
  }
  return async (ctx: ActionContext) => {
    const taskId = (ctx.payload as { taskId?: unknown } | null)?.taskId;
    if (typeof taskId === 'string' && taskId.length > 0) {
      assertTaskClaimAdmission(ctx.db, taskId, limits);
    }
    return handler(ctx);
  };
}

// ---------------------------------------------------------------------------
// P2.1/P2.2 流程路由：research/experiment 任务在 declare/claim/cancel 上到达
// 各自流程服务；deps 缺省时明确失败关闭，不误走工程路径。
// ---------------------------------------------------------------------------

function unregisteredWorkflowHandler(flowName: string, action: string): ActionHandler {
  return async () => {
    throw new GovError(
      'E_ACTION_UNIMPLEMENTED',
      `${flowName}流程服务未装配，${flowName === '研究' ? 'research' : 'experiment'} 任务的 ${action} 明确未实现——不落入工程路径`,
    );
  };
}

/** declare 载荷即任务书本体：浅读 schemaVersion/workType 判型（判错交给 parse 层）。 */
function declarePayloadWorkType(payload: unknown): WorkType | undefined {
  const record = payload as { schemaVersion?: unknown; workType?: unknown } | null | undefined;
  if (record === null || typeof record !== 'object') {
    return undefined;
  }
  if (record.schemaVersion === 2) {
    const workType = record.workType;
    return workType === 'research' || workType === 'experiment' || workType === 'engineering'
      ? workType
      : undefined;
  }
  return record.schemaVersion === 1 ? 'engineering' : undefined;
}

function routeDeclareBySpec(
  base: ActionHandler,
  research: ActionHandler | undefined,
  experiment: ActionHandler | undefined,
): ActionHandler {
  return async (ctx: ActionContext) => {
    const workType = declarePayloadWorkType(ctx.payload);
    if (workType === 'research') {
      return (research ?? unregisteredWorkflowHandler('研究', 'declare'))(ctx);
    }
    if (workType === 'experiment') {
      return (experiment ?? unregisteredWorkflowHandler('实验', 'declare'))(ctx);
    }
    return base(ctx);
  };
}

function routeClaimByTask(
  base: ActionHandler,
  research: ActionHandler | undefined,
  experiment: ActionHandler | undefined,
): ActionHandler {
  return async (ctx: ActionContext) => {
    const taskId = (ctx.payload as { taskId?: unknown } | null)?.taskId;
    if (typeof taskId === 'string' && taskId.length > 0) {
      const workType = readTaskWorkType(ctx.db, taskId);
      if (workType === 'research') {
        return (research ?? unregisteredWorkflowHandler('研究', 'claim'))(ctx);
      }
      if (workType === 'experiment') {
        return (experiment ?? unregisteredWorkflowHandler('实验', 'claim'))(ctx);
      }
    }
    return base(ctx);
  };
}

/**
 * research/experiment 任务的 cancel 经工作流层驱动（applyWorkflowTransition 的
 * cancel 联动任务状态机，P1.2 疑虑 6 的双层取消窗口在此收口）；工程任务逐字
 * 保持原路径。
 */
function routeCancelByTask(
  base: ActionHandler,
  research: ActionHandler | undefined,
  experiment: ActionHandler | undefined,
): ActionHandler {
  return async (ctx: ActionContext) => {
    const taskId = (ctx.payload as { taskId?: unknown } | null)?.taskId;
    if (typeof taskId === 'string' && taskId.length > 0) {
      const workType = readTaskWorkType(ctx.db, taskId);
      if (workType === 'research') {
        return (research ?? unregisteredWorkflowHandler('研究', 'cancel'))(ctx);
      }
      if (workType === 'experiment') {
        return (experiment ?? unregisteredWorkflowHandler('实验', 'cancel'))(ctx);
      }
    }
    return base(ctx);
  };
}

/** 注册 T1.3 的三个真实现；其余动作保持未注册（E_ACTION_UNIMPLEMENTED）。 */
export function registerCoreHandlers(registry: HandlerRegistry, deps: CoreHandlerDeps): void {
  registry.registerHandler('doctor', doctorHandler());
  registry.registerHandler('status', statusHandler);
  registry.registerHandler('token-issue', tokenIssueHandler);
  // T5.1：guard-authorize 只依赖库与令牌事实，无条件注册；角色/绑定门在 handler 内。
  registry.registerHandler('guard-authorize', createGuardAuthorizeHandler());
  if (deps.claimDeps !== undefined) {
    const researchHandlers = deps.researchDeps;
    const experimentHandlers = deps.experimentDeps;
    registry.registerHandler(
      'declare',
      routeDeclareBySpec(
        createDeclareHandler(deps.claimDeps),
        researchHandlers === undefined ? undefined : createResearchDeclareHandler(researchHandlers),
        experimentHandlers === undefined ? undefined : createExperimentDeclareHandler(experimentHandlers),
      ),
    );
    registry.registerHandler(
      'claim',
      routeClaimByTask(
        createClaimHandler(deps.claimDeps),
        researchHandlers === undefined ? undefined : createResearchClaimHandler(researchHandlers),
        experimentHandlers === undefined ? undefined : createExperimentClaimHandler(experimentHandlers),
      ),
    );
    registry.registerHandler('accept', createAcceptHandler(deps.claimDeps));
  }
  if (deps.reviewDeps !== undefined) {
    const rd = deps.reviewDeps;
    const timeoutOpts = rd.stepTimeoutMs !== undefined ? { stepTimeoutMs: rd.stepTimeoutMs } : {};
    const concurrencyOpts = rd.concurrency !== undefined ? { concurrency: rd.concurrency } : {};
    registry.registerHandler('submit', createSubmitHandler({ config: deps.config, jj: rd.jj, ...timeoutOpts }));
    registry.registerHandler('fail', createFailHandler({ config: deps.config, jj: rd.jj, ...timeoutOpts }));
    registry.registerHandler(
      'cancel',
      routeCancelByTask(
        createCancelHandler({ config: deps.config, jj: rd.jj, ...timeoutOpts }),
        deps.researchDeps === undefined ? undefined : createResearchCancelHandler(deps.researchDeps),
        deps.experimentDeps === undefined ? undefined : createExperimentCancelHandler(deps.experimentDeps),
      ),
    );
    registry.registerHandler('rebase', createRebaseHandler({ config: deps.config, jj: rd.jj, ...timeoutOpts }));
    registry.registerHandler(
      'review-request',
      createReviewRequestHandler({ config: deps.config, orca: rd.orca, jj: rd.jj, env: rd.env, ...timeoutOpts, ...concurrencyOpts }),
    );
    registry.registerHandler(
      'review-accept',
      // 与 review-request 同源注入 concurrency（codex-loop iter3 HIGH）：漏传时
      // 生产 accept 跳过 assertReviewAcceptAdmission——服务层单测注入过 deps
      // 而全绿，生产/测试装配分叉，两任务可同时 IN_REVIEW 突破上限。
      createReviewAcceptHandler({
        config: deps.config,
        orca: rd.orca,
        jj: rd.jj,
        env: rd.env,
        ...timeoutOpts,
        ...concurrencyOpts,
      }),
    );
    registry.registerHandler(
      'review-submit',
      createReviewSubmitHandler({ config: deps.config, orca: rd.orca, jj: rd.jj, env: rd.env, ...timeoutOpts }),
    );
    registry.registerHandler('manual-approve', createManualApproveHandler());
  }
  if (deps.recoveryDeps !== undefined) {
    registry.registerHandler('operation-show', createOperationShowHandler(deps.recoveryDeps));
    registry.registerHandler('operation-resume', createOperationResumeHandler(deps.recoveryDeps));
  }
  if (deps.childrenDeps !== undefined) {
    registry.registerHandler('split', withSplitTaskAdmission(deps.concurrency, createSplitHandler(deps.childrenDeps)));
  }
}
