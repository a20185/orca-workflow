/**
 * Orca CLI 适配层（T2.1）：gov 内唯一允许派生子进程的模块。
 *
 * 进程边界：一律 execFile(orcaPath, args[], { timeout, maxBuffer })，args 逐字
 * 构造、绝不字符串拼接、绝不 shell。executable 路径在适配器创建时锁定，
 * 同一 Run 会话内复用同一实例即复用同一路径。
 *
 * 回执契约：每个动词返回 { ok: true, raw, …字段 }；失败抛 OrcaAdapterError，
 * detail 携带 failedStage / residualResources（存在时）与 exitCode，stdout/stderr
 * 原文截断到 4 KiB（适配器不向 CLI 传递任何环境变量或凭据，原文本身不含敏感值）。
 * worker-start 的失败/不确定结局是「回执」而非异常。桌面 11-10 更新（1.4.255）起
 * 运行期失败不再以 ok:true 回执返回，而是 ok:false + result 载荷（无 error 对象，
 * exit 1，residualResources 变字符串数组）；适配器对该形态自动经 worker-show 读回
 * 该 dispatch，重建旧契约等价回执（failedStage 从读回的扁平 state/stage/lastError
 * 映射，residualResources 字符串还原为 {kind,id,role:'unknown'} 对象），调用方
 * （claims.ts）契约零改动。参数校验/前置拒绝（ok:false + error 信封，如
 * invalid_argument、task_not_startable）不走读回、仍抛 E_ORCA_CALL_FAILED；读回
 * 本身失败同样抛 E_ORCA_CALL_FAILED 并携带失败载荷的 lastError 原文。
 * 见 execution/worker-start-readback-fix-report.md。
 */
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { z } from 'zod';
import { formatZodIssues, GovError } from '../domain/errors.ts';

const execFileAsync = promisify(execFile);

/**
 * 探针实测口径 1：Orca CLI 固定路径（Orca.app 1.4.238）。
 *
 * 适配层的回执形状按 1.4.238 探针、1.4.255 实测漂移归一（见下方各 schema 注释）；
 * `orca agent installed` 只在 1.4.267 上核对过（2026-11-27）。哪个版本开始有这个
 * 动词、没有这个动词的版本上调用会报什么，都没有测过。按命令行的一般行为推断，
 * 调用会失败，认领、建评审、恢复重派随之在创建资源之前被拒；报错码和报错文字
 * 未实测。
 */
export const DEFAULT_ORCA_PATH = '/Applications/Orca.app/Contents/Resources/bin/orca';

/** 错误原文进 detail 前的截断上限。 */
const OUTPUT_DETAIL_LIMIT_BYTES = 4 * 1024;

/** 受限读取默认与上限：搜索命中默认 20 条封顶，终端/worker 读取默认 200 行封顶（只可下调）。 */
export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 20;
export const TERMINAL_DEFAULT_LINES = 200;
export const TERMINAL_MAX_LINES = 200;
export const WORKER_READ_DEFAULT_LINES = 200;
export const WORKER_READ_MAX_LINES = 200;
export const WORKER_LIST_MAX_LIMIT = 100;

/** 协调者车道定向消息类型白名单；worker 车道消息（worker_done/heartbeat 等）属 T5.1。 */
export const SEND_TYPE_WHITELIST = ['status', 'merge_ready', 'question'] as const;
export type SendType = (typeof SEND_TYPE_WHITELIST)[number];

const nonEmpty = z.string().min(1);

/**
 * 动词白名单：适配器允许派生的 CLI 动词全集（含集成测试断言基线所需的
 * worktree list）。名单之外一律 E_ORCA_FORBIDDEN_VERB，绝不派生进程——
 * 特别是 task-update（正常路径禁用）、dispatch --inject（绕开监督）与
 * orchestration reset（无 run 范围会清空全部消息，2026-11-07 实证）。
 */
const VERB_WHITELIST: readonly (readonly string[])[] = [
  ['status'],
  ['orchestration', 'run-create'],
  ['orchestration', 'run-use'],
  ['orchestration', 'run-current'],
  ['orchestration', 'task-create'],
  ['orchestration', 'worker-start'],
  ['orchestration', 'worker-show'],
  ['orchestration', 'worker-list'],
  ['orchestration', 'worker-read'],
  ['orchestration', 'worker-stop'],
  ['orchestration', 'worker-abandon'],
  ['orchestration', 'worker-release'],
  ['orchestration', 'send'],
  ['orchestration', 'reply'],
  ['orchestration', 'check'],
  ['search'],
  ['terminal', 'read'],
  ['terminal', 'create'],
  ['terminal', 'close'],
  ['worktree', 'list'],
  ['worktree', 'rm'],
  ['repo', 'add'],
  ['repo', 'show'],
  ['project', 'setup-delete'],
  ['agent', 'installed'],
];

/** 被点名禁用的动词（即使未来白名单扩张也不得进入）。 */
const FORBIDDEN_VERBS: readonly (readonly string[])[] = [
  ['orchestration', 'task-update'],
  ['orchestration', 'dispatch'],
  ['orchestration', 'reset'],
];

/**
 * 单点动词门卫：白名单层断言，不派生任何进程。导出供测试直接验证
 * task-update / dispatch --inject / orchestration reset 在本层即被拒绝。
 */
export function assertOrcaVerbAllowed(args: readonly string[]): void {
  for (const forbidden of FORBIDDEN_VERBS) {
    if (prefixMatches(args, forbidden)) {
      throw new OrcaAdapterError(
        'E_ORCA_FORBIDDEN_VERB',
        `禁用动词: ${forbidden.join(' ')}`,
        { verb: forbidden.join(' '), args: args.slice(0, 8) },
      );
    }
  }
  if (!VERB_WHITELIST.some((allowed) => prefixMatches(args, allowed))) {
    throw new OrcaAdapterError('E_ORCA_FORBIDDEN_VERB', `动词不在适配器白名单: ${args.join(' ')}`, {
      verb: args.slice(0, 2).join(' '),
      args: args.slice(0, 8),
    });
  }
}

function prefixMatches(args: readonly string[], prefix: readonly string[]): boolean {
  return prefix.every((token, i) => args[i] === token);
}

/** 失败 detail：只放安全字段与截断原文，不携带环境变量与凭据。 */
export interface OrcaErrorDetail {
  readonly verb: string;
  readonly orcaErrorCode?: string;
  readonly exitCode?: number | string;
  readonly failedStage?: string;
  readonly residualResources?: readonly unknown[];
  readonly output?: string;
  readonly args?: readonly string[];
}

export class OrcaAdapterError extends GovError {
  readonly detail: OrcaErrorDetail;

  constructor(code: 'E_ORCA_RUNTIME_DOWN' | 'E_ORCA_CALL_FAILED' | 'E_ORCA_SCHEMA' | 'E_ORCA_FORBIDDEN_VERB', message: string, detail: OrcaErrorDetail) {
    super(code, message);
    this.name = 'OrcaAdapterError';
    this.detail = detail;
  }
}

/** ok:false 错误信封 → E_ORCA_CALL_FAILED（verb 前缀 + 截断原文 + 上游错误码）。 */
function notOkOrcaError(
  args: readonly string[],
  envelope: z.infer<typeof envelopeSchema>,
  exitCode: number | string | undefined,
  stdout: string,
): OrcaAdapterError {
  const orcaError = envelope.error;
  const detail: { verb: string; output: string; exitCode?: number | string; orcaErrorCode?: string } = {
    verb: args.slice(0, 2).join(' '),
    output: truncateToDetailLimit(stdout),
  };
  if (exitCode !== undefined) {
    detail.exitCode = exitCode;
  }
  if (orcaError?.code !== undefined) {
    detail.orcaErrorCode = orcaError.code;
  }
  return new OrcaAdapterError(
    'E_ORCA_CALL_FAILED',
    `Orca 报错 (${args.join(' ')}): ${orcaError?.code ?? 'unknown'} ${orcaError?.message ?? ''}`.trim(),
    detail,
  );
}

/** 1.4.255 失败载荷的残差资源字符串（"worktree <sel>" / "terminal <handle>"）→ 对象形态；role 在该形态下不可知，记 'unknown'。 */
function parseResidualResourceString(item: string): { kind: string; id?: string; role: string } {
  const sep = item.indexOf(' ');
  if (sep < 0) {
    return { kind: item, role: 'unknown' };
  }
  return { kind: item.slice(0, sep), id: item.slice(sep + 1), role: 'unknown' };
}

// ---------------------------------------------------------------------------
// JSON 结构校验：每个动词只对「消费的字段」建 schema，passthrough 容忍
// Orca 新增字段；必填字段缺失或类型不符 → E_ORCA_SCHEMA 并保留原文引用。
// ---------------------------------------------------------------------------

// 桌面 11-10 更新起 run/task 系动词的信封不再携带顶层 id（status 仍带）；
// id 降为可选（双形态宽容），ok/result/error 结构维持 strict。
const envelopeSchema = z
  .object({
    id: z.string().optional(),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z
      .object({
        code: z.string(),
        message: z.string(),
        data: z.unknown().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const runtimeShape = z
  .object({
    state: z.string(),
    reachable: z.boolean(),
    appVersion: z.string().optional(),
    capabilities: z.array(z.string()).optional(),
  })
  .passthrough();

const statusResultSchema = z
  .object({
    app: z.object({ running: z.boolean() }).passthrough(),
    runtime: runtimeShape,
  })
  .passthrough();

// run 系回执双形态（桌面 11-10 更新漂移，探针实测 2026-11-13）：
//   旧（≤1.4.238）：result.run 嵌套 {id, objective, coordinator_handle}
//   新（1.4.255）：result 顶层扁平 {runId, objective}，coordinator_handle 已消失
// union 优先匹配新形态，归一为消费侧规范位 result.run.{id, objective}，
// coordinator_handle 仅旧形态提供 → 可选。多余字段维持 passthrough。
const runShape = z
  .object({
    id: nonEmpty,
    objective: z.string(),
    coordinator_handle: z.string().optional(),
  })
  .passthrough();

const runObjectResult = z.object({ run: runShape }).passthrough();

const runResultSchema = z.union([
  z
    .object({ runId: nonEmpty, objective: z.string() })
    .passthrough()
    .transform((d): z.infer<typeof runObjectResult> => ({ run: { id: d.runId, objective: d.objective } })),
  z
    .object({
      run: z.object({ id: nonEmpty, objective: z.string(), coordinator_handle: z.string() }).passthrough(),
    })
    .passthrough()
    .transform((d): z.infer<typeof runObjectResult> => ({ run: d.run })),
]);

// task-create 回执双形态（同次更新漂移）：
//   旧：result.task 嵌套 {id, run_id, status}
//   新：result 顶层扁平 {taskId, status}，run_id 已消失（任务归属由当前 coordinator 绑定隐含）
// 归一为消费侧规范位 result.task.{id, status}，run_id 仅旧形态提供 → 可选。
const taskShape = z
  .object({
    id: nonEmpty,
    run_id: nonEmpty.optional(),
    status: z.string(),
  })
  .passthrough();

const taskObjectResult = z.object({ task: taskShape }).passthrough();

const taskResultSchema = z.union([
  z
    .object({ taskId: nonEmpty, status: z.string() })
    .passthrough()
    .transform((d): z.infer<typeof taskObjectResult> => ({ task: { id: d.taskId, status: d.status } })),
  z
    .object({
      task: z.object({ id: nonEmpty, run_id: nonEmpty, status: z.string() }).passthrough(),
    })
    .passthrough()
    .transform((d): z.infer<typeof taskObjectResult> => ({ task: d.task })),
]);

const resourceEffectSchema = z
  .object({
    kind: z.string(),
    id: z.string().optional(),
    role: z.string().optional(),
  })
  .passthrough();

const workerStartResultSchema = z
  .object({
    runId: nonEmpty,
    taskId: nonEmpty,
    dispatchId: nonEmpty,
    state: z.string(),
    stage: z.string().optional(),
    failedStage: z.string().optional(),
    lastError: z.string().optional(),
    // 1.4.255 成功回执把 agent 终端从 effects[] 改为顶层 terminal 字段（探针实测，
    // effects 已消失）；保留 effects 以兼容旧形态。
    terminal: z.string().optional(),
    effects: z.array(resourceEffectSchema).optional(),
    residualResources: z.array(resourceEffectSchema).optional(),
    recovery: z.string().optional(),
  })
  .passthrough();

// worker-start 运行期失败载荷（1.4.255 实测）：ok:false + result 且无 error 对象。
// 识别门只钉住读回重建所必需的身份字段；failedStage/lastError/residualResources
// 可缺省（由 worker-show 读回补齐，residualResources 在该形态下是字符串数组，
// 重建时还原为 {kind,id,role:'unknown'} 对象形态）。
const workerStartRuntimeFailureSchema = z
  .object({
    dispatchId: nonEmpty,
    taskId: nonEmpty,
    runId: nonEmpty,
    state: nonEmpty,
    failedStage: z.string().optional(),
    lastError: z.string().optional(),
    residualResources: z.array(z.string()).optional(),
  })
  .passthrough();

// worker-show 回执双形态（桌面 11-10 更新漂移）：
//   旧：{dispatch:{id,taskId,status}, worker:{dispatchId,state}} 嵌套
//   新：{dispatchId, taskId, runId?, state, stage?, liveness?, attention?, waitingOnHuman?, lastError?} 扁平
// 归一为消费侧规范位 worker.state（消费方只读 worker.state/dispatch.id）；
// 探针实测扁平形态 state 即派工结算状态（如 settled 后的 failed），同时归一回
// dispatch.status 保持旧契约（集成断言 dispatch.status）。多余字段
// （stage/liveness/attention 等）维持 passthrough。
const workerShowCanonical = z
  .object({
    dispatch: z
      .object({
        id: nonEmpty,
        taskId: nonEmpty,
        status: z.string().optional(),
        // 旧嵌套形态 dispatch 无 runId；新扁平形态有（探针实测），归一携带以满足
        // 消费侧（lifecycle 断言派工归属 Run）。
        runId: z.string().optional(),
      })
      .passthrough(),
    worker: z
      .object({
        dispatchId: nonEmpty,
        state: z.string(),
      })
      .passthrough(),
  })
  .passthrough();

const workerShowResultSchema = z.union([
  z
    .object({
      dispatchId: nonEmpty,
      taskId: nonEmpty,
      state: z.string(),
      runId: z.string().optional(),
      stage: z.string().optional(),
      lastError: z.string().optional(),
    })
    .passthrough()
    .transform((d): z.infer<typeof workerShowCanonical> => ({
      dispatch: {
        id: d.dispatchId,
        taskId: d.taskId,
        status: d.state,
        ...(d.runId !== undefined ? { runId: d.runId } : {}),
      },
      worker: {
        dispatchId: d.dispatchId,
        state: d.state,
        ...(d.stage !== undefined ? { stage: d.stage } : {}),
        ...(d.lastError !== undefined ? { lastError: d.lastError } : {}),
      },
    })),
  workerShowCanonical,
]);

// worker-list 行双形态（桌面 11-10 更新漂移）：
//   旧行：{dispatchId, taskId, workerState, dispatchStatus, agentTerminalHandle?}
//   新行：{dispatchId, taskId, state, liveness, host, attention[]}（dispatchStatus 消失）
// 归一为消费侧规范位 workerState（新行的 state 重命名而来），dispatchStatus 仅旧形态提供 → 可选。
// 新行的 agent 终端句柄在 terminal 字段（探针实测，terminalState 标注 retained/free），
// 归一回 agentTerminalHandle 保持旧契约。
const workerRowCanonical = z
  .object({
    dispatchId: nonEmpty,
    taskId: nonEmpty,
    workerState: z.string(),
    dispatchStatus: z.string().optional(),
    agentTerminalHandle: z.string().nullable().optional(),
  })
  .passthrough();

const workerRowSchema = z.union([
  z
    .object({
      dispatchId: nonEmpty,
      taskId: nonEmpty,
      state: nonEmpty,
      terminal: z.string().optional(),
    })
    .passthrough()
    .transform((d): z.infer<typeof workerRowCanonical> => ({
      ...d,
      workerState: d.state,
      ...(d.terminal !== undefined ? { agentTerminalHandle: d.terminal } : {}),
    })),
  z
    .object({
      dispatchId: nonEmpty,
      taskId: nonEmpty,
      workerState: z.string(),
      dispatchStatus: z.string(),
      agentTerminalHandle: z.string().nullable().optional(),
    })
    .passthrough(),
]);

const workerListResultSchema = z
  .object({
    workers: z.array(workerRowSchema).optional(),
    counts: z.record(z.string(), z.number()).optional(),
  })
  .passthrough();

// 1.4.255 终端读到末尾时 nextCursor 显式返回 null（集成实测）；归一为缺省
// （undefined）保持旧「可选 string」契约——消费侧（集成测试 req 守卫、src/ 内
// 无 null 消费方）只认 undefined。
const endCursor = z.string().nullish().transform((v) => v ?? undefined);

const workerReadResultSchema = z
  .object({
    dispatchId: nonEmpty,
    source: z.string(),
    terminal: z
      .object({
        handle: z.string().optional(),
        tail: z.array(z.string()).optional(),
        nextCursor: endCursor,
      })
      .passthrough()
      .optional(),
    cursor: endCursor,
  })
  .passthrough();

// state 是 retained 时带 reason：挂在 gov 自己开的终端上的派工释放回 external_terminal，
// 终端归属已经转给后续派工的回 ownership_transferred（2026-11-29 实测，Orca 1.4.280）。
// 调用方按这两个字段判断释放算不算完成，所以在这里定下类型，不留在 passthrough 里。
const workerSettleResultSchema = z
  .object({
    dispatchId: nonEmpty,
    state: z.string(),
    alreadySettled: z.boolean().optional(),
    processAction: z.string().optional(),
    reason: z.string().optional(),
  })
  .passthrough();

const messageShape = z
  .object({
    id: nonEmpty,
    run_id: nonEmpty,
    type: z.string(),
    from_handle: z.string(),
    // 1.4.255 收件箱消息行不再携带 to（集成实测）→ 可选；send/reply 旧形态仍提供。
    to_handle: z.string().optional(),
    subject: z.string().optional(),
    payload: z.string().nullable().optional(),
  })
  .passthrough();

const messageResultSchema = z.object({ message: messageShape }).passthrough();

// 1.4.255 check 收件箱消息行（集成实测，E_ORCA_SCHEMA 原文）：{id, type, from,
// subject?, body?, followUp?, payload<object>}——from_handle 改名 from、payload 由
// 字符串变对象、run_id/to_handle 消失。归一：from→from_handle；对象 payload JSON
// 序列化回字符串契约；run_id 优先取消息行自带的值（P0.1 评审 Important 项：上游
// 自带 run_id 时不得被请求上下文覆写——否则跨 Run 污染被静默改标为本 Run），
// 缺省才按 check 请求的 --run 上下文注入（收件箱按 Run 过滤属台账事实），注入
// 与自带值的一致性由 assertCheckRunEcho 在解析后强制。
const inboxMessageShape = (runId: string) =>
  z
    .object({
      id: nonEmpty,
      type: z.string(),
      from: z.string(),
      run_id: z.string().optional(),
      subject: z.string().optional(),
      body: z.string().optional(),
      followUp: z.string().optional(),
      payload: z.unknown().optional(),
    })
    .passthrough()
    .transform(
      (d): z.infer<typeof messageShape> => ({
        id: d.id,
        run_id: d.run_id ?? runId,
        type: d.type,
        from_handle: d.from,
        ...(d.subject !== undefined ? { subject: d.subject } : {}),
        payload: d.payload === undefined ? null : typeof d.payload === 'string' ? d.payload : JSON.stringify(d.payload),
      }),
    );

// 1.4.255 send/reply 成功回执漂移（集成实测）：送达不再返回 {message} 信封。实测
// 两种新形态——活派工定向消息返回 {messageId}；向已保留终端的完结派工发送返回
// follow-up 派工回执 {delivery, followUpOf, dispatchId, taskId, state, terminal?,
// workspace?, queued?}。三形态 union 兼容旧版；消费方（children/reviews）只以是否
// 抛错判定送达，对 raw 字段零依赖。
const sendReceiptIdOnlySchema = z.object({ messageId: nonEmpty }).passthrough();

const sendFollowUpResultSchema = z
  .object({
    delivery: z.string(),
    followUpOf: nonEmpty,
    dispatchId: nonEmpty,
    taskId: nonEmpty,
    runId: z.string().optional(),
    state: z.string(),
    terminal: z.string().optional(),
    workspace: z.string().optional(),
    queued: z.boolean().optional(),
  })
  .passthrough();

const sendResultSchema = z.union([messageResultSchema, sendReceiptIdOnlySchema, sendFollowUpResultSchema]);

// check 回执双形态（桌面 11-10 更新漂移）：旧形态每批带 deliveryId/count 且需
// 下次 --ack 确认；新形态默认「返回即标记已处理」，空/超时批不带 deliveryId/count
//（--ack 仅作为对旧版 Orca 未标记批的兼容口）。两者均宽容为可选，messages 仍必填。
// 消息行本身又有新旧两形态（见 inboxMessageShape），按 --run 上下文归一。
const checkResultSchema = (runId: string) =>
  z
    .object({
      runId: z.string().optional(),
      deliveryId: z.string().nullable().optional(),
      messages: z.array(z.union([inboxMessageShape(runId), messageShape])),
      count: z.number().int().optional(),
      acknowledged: z.string().nullable().optional(),
      timedOut: z.boolean().optional(),
    })
    .passthrough();

/**
 * check 收件箱 runId 回显防护（P0.1 评审 Important 项，P1.3 落地）：上游回执
 * 自带 run_id（消息行或信封顶层回显）且与请求 --run 不一致时，是跨 Run 污染
 * ——不得覆写、不得改标为本 Run 消息，按 E_ORCA_SCHEMA 上报（共享协调者收件箱
 * 下 --run 过滤并非硬保证，P0.1 集成实测）。缺省注入（上游未带值）不受影响。
 */
function assertCheckRunEcho(raw: CheckReceipt, requestedRunId: string): void {
  if (raw.runId !== undefined && raw.runId !== requestedRunId) {
    throw new OrcaAdapterError(
      'E_ORCA_SCHEMA',
      `check 回执顶层 runId 回显(${raw.runId})与请求 --run(${requestedRunId})不一致（跨 Run 污染，拒绝改标）`,
      { verb: 'check' },
    );
  }
  for (const [index, message] of raw.messages.entries()) {
    if (message.run_id !== requestedRunId) {
      throw new OrcaAdapterError(
        'E_ORCA_SCHEMA',
        `check 收件箱消息 ${message.id}(第${index}条)自带 run_id(${message.run_id})与请求 --run(${requestedRunId})不一致（跨 Run 污染，拒绝改标）`,
        { verb: 'check' },
      );
    }
  }
}

const searchResultSchema = z
  .object({
    kind: z.string(),
    hits: z.array(z.object({ agent: z.string(), sessionId: z.string() }).passthrough()),
    page: z.object({ cursor: z.string().optional(), hasMore: z.boolean().optional() }).passthrough().optional(),
  })
  .passthrough();

/**
 * 同一条命令有三种返回：输出流带行游标、当前屏幕、只有预览（Orca 1.4.280 的命令说明）。
 * source 指明是哪一种，status 是终端进程的状态；这两个字段只进失败时的记录，判断就绪
 * 只看画面 tail。tail 原样交给调用方，由它去掉控制序列再判断。
 */
const terminalReadResultSchema = z
  .object({
    terminal: z
      .object({
        handle: nonEmpty,
        tail: z.array(z.string()),
        status: z.string().optional(),
        source: z.string().optional(),
        nextCursor: endCursor,
      })
      .passthrough(),
  })
  .passthrough();

/**
 * terminal create 的回执。2026-11-28 在 Orca 1.4.280 上见到的回执里 result 只有
 * terminal 一个键，句柄在 terminal.handle；探针的取法同时接受顶层 handle，这里保持一致。
 * 两种都没有时按结构校验失败处理，调用方拿不到句柄就不能往下走。
 */
const terminalCreateResultSchema = z
  .object({
    handle: nonEmpty.optional(),
    terminal: z.object({ handle: nonEmpty.optional() }).passthrough().optional(),
  })
  .passthrough();

// terminal close 成功的回执（2026-11-29 实测）：{"close":{"handle":"term_…","tabId":"…",
// "ptyKilled":true}}。gov 不消费其中的字段，这里不限定字段，ok:true 就算关掉。
const terminalCloseResultSchema = z.object({}).passthrough();

const worktreeListResultSchema = z
  .object({
    worktrees: z.array(z.object({ path: nonEmpty, isMainWorktree: z.boolean().optional() }).passthrough()),
  })
  .passthrough();

const worktreeRmResultSchema = z.object({ removed: z.boolean() }).passthrough();

const repoResultSchema = z
  .object({
    repo: z
      .object({
        id: nonEmpty,
        path: nonEmpty,
        displayName: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const setupDeleteResultSchema = z.object({}).passthrough();

// 只钉住消费的字段 agents[].id（即 --agent 取的值）；name/default 等其余字段 passthrough。
const agentInstalledResultSchema = z
  .object({
    agents: z.array(z.object({ id: nonEmpty }).passthrough()),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// 回执类型（schema 推断 + 少量适配器计算字段）
// ---------------------------------------------------------------------------

export type StatusReceipt = z.infer<typeof statusResultSchema>;
export type RunReceipt = z.infer<typeof runResultSchema>;
export type TaskReceipt = z.infer<typeof taskResultSchema>;
export type WorkerStartReceipt = z.infer<typeof workerStartResultSchema> & { terminalHandle?: string };
export type WorkerShowReceipt = z.infer<typeof workerShowResultSchema>;
export type WorkerListReceipt = z.infer<typeof workerListResultSchema>;
export type WorkerReadReceipt = z.infer<typeof workerReadResultSchema>;
export type WorkerSettleReceipt = z.infer<typeof workerSettleResultSchema>;
export type MessageReceipt = z.infer<typeof sendResultSchema>;
export type CheckReceipt = z.infer<ReturnType<typeof checkResultSchema>>;
export type SearchReceipt = z.infer<typeof searchResultSchema>;
export type TerminalReadReceipt = z.infer<typeof terminalReadResultSchema>;
export type TerminalCreateReceipt = z.infer<typeof terminalCreateResultSchema> & { readonly handle: string };
export type TerminalCloseReceipt = z.infer<typeof terminalCloseResultSchema>;
export type WorktreeListReceipt = z.infer<typeof worktreeListResultSchema>;
export type WorktreeRmReceipt = z.infer<typeof worktreeRmResultSchema>;
export type RepoReceipt = z.infer<typeof repoResultSchema>;
export type AgentInstalledReceipt = z.infer<typeof agentInstalledResultSchema>;

export interface DoctorReceipt {
  readonly ok: true;
  readonly executable: string;
  readonly runtimeState: string;
  readonly appVersion?: string;
  readonly capabilities: readonly string[];
}

export interface OrcaAdapterOptions {
  /** Orca CLI 路径，默认固定路径；创建时锁定。 */
  readonly orcaPath?: string;
  /** 单次 CLI 调用 wall-clock 上限（默认 120 秒；check --wait 等长阻塞调用按需放宽）。 */
  readonly execTimeoutMs?: number;
  readonly maxBufferBytes?: number;
  /**
   * Run 钉扎（P1.3，P1.1 integration ③ 串扰根治）：提供时派发类动词
   * （task-create/worker-start）固定携带 --run，不再解析机器级当前 Run 绑定——
   * 并行/收尾期其他会话的编排调用会翻转该绑定。workerStart 的逐调用 run
   * 覆盖本默认值；绑定管理动词（run-use/run-current）不受钉扎影响。
   */
  readonly runId?: string;
}

interface ExecOptions {
  readonly timeoutMs?: number;
  /** worker-start 专用：ok:false 信封不在此抛，交由调用方区分「错误信封直抛」与「运行期失败载荷读回重建」。 */
  readonly keepNotOkEnvelope?: boolean;
}

export function createOrcaAdapter(options: OrcaAdapterOptions = {}) {
  const orcaPath = options.orcaPath ?? DEFAULT_ORCA_PATH;
  const defaultTimeoutMs = options.execTimeoutMs ?? 120_000;
  const maxBuffer = options.maxBufferBytes ?? 16 * 1024 * 1024;
  const pinnedRunId = options.runId;
  let runtimeVerified = false;

  /** 派生 Orca CLI 进程的唯一出口；白名单门卫在派生前执行。 */
  async function runOrca(
    args: readonly string[],
    exec: ExecOptions = {},
  ): Promise<{ envelope: z.infer<typeof envelopeSchema>; stdout: string; exitCode: number | string | undefined }> {
    assertOrcaVerbAllowed(args);
    let stdout = '';
    let stderr = '';
    let exitCode: number | string | undefined;
    let failureMessage: string | undefined;
    try {
      const out = await execFileAsync(orcaPath, [...args], {
        timeout: exec.timeoutMs ?? defaultTimeoutMs,
        maxBuffer,
        encoding: 'utf8',
      });
      stdout = out.stdout;
      exitCode = 0;
    } catch (err) {
      const e = err as { code?: unknown; killed?: boolean; stdout?: string; stderr?: string; message?: string };
      if (e.code === 'ENOENT') {
        throw new OrcaAdapterError('E_ORCA_RUNTIME_DOWN', `Orca CLI 不可达: ${orcaPath}`, { verb: args.join(' ') });
      }
      stdout = typeof e.stdout === 'string' ? e.stdout : '';
      stderr = typeof e.stderr === 'string' ? e.stderr : '';
      exitCode = typeof e.code === 'number' ? e.code : e.killed ? 'TIMEOUT' : 'UNKNOWN';
      failureMessage = e.message ?? String(err);
    }

    let json: unknown;
    try {
      json = JSON.parse(stdout);
    } catch {
      // CLI 非零退出且 stdout 非信封（如 help 文案、崩溃输出）：调用失败而非结构问题。
      if (failureMessage !== undefined) {
        throw new OrcaAdapterError('E_ORCA_CALL_FAILED', `Orca 调用失败 (${args.join(' ')}): ${failureMessage}`, {
          verb: args.slice(0, 2).join(' '),
          exitCode,
          output: truncateToDetailLimit(`${stdout}\n${stderr}`.trim()),
        });
      }
      throw new OrcaAdapterError('E_ORCA_SCHEMA', `Orca 输出不是合法信封 JSON (${args.join(' ')})`, {
        verb: args.slice(0, 2).join(' '),
        exitCode,
        output: truncateToDetailLimit(stdout),
      });
    }
    const parsed = envelopeSchema.safeParse(json);
    if (!parsed.success) {
      throw new OrcaAdapterError('E_ORCA_SCHEMA', `Orca 信封结构校验失败 (${args.join(' ')}): ${formatZodIssues(parsed.error)}`, {
        verb: args.slice(0, 2).join(' '),
        exitCode,
        output: truncateToDetailLimit(stdout),
      });
    }
    if (parsed.data.ok !== true) {
      if (exec.keepNotOkEnvelope === true) {
        return { envelope: parsed.data, stdout, exitCode };
      }
      throw notOkOrcaError(args, parsed.data, exitCode, stdout);
    }
    return { envelope: parsed.data, stdout, exitCode };
  }

  /** 按动词 schema 校验 result；失败保留原文引用。 */
  function validateResult<T>(schema: z.ZodType<T>, result: unknown, verb: string, stdout: string): T {
    const parsed = schema.safeParse(result);
    if (!parsed.success) {
      throw new OrcaAdapterError('E_ORCA_SCHEMA', `Orca 回执结构校验失败 (${verb}): ${formatZodIssues(parsed.error)}`, {
        verb,
        output: truncateToDetailLimit(stdout),
      });
    }
    return parsed.data;
  }

  /** 探针口径 1：首个动词调用前确认 runtime.state=ready，不可达/未就绪 → E_ORCA_RUNTIME_DOWN。 */
  async function ensureRuntimeReady(): Promise<void> {
    if (runtimeVerified) {
      return;
    }
    const { envelope, stdout } = await runOrca(['status', '--json']);
    const status = validateResult(statusResultSchema, envelope.result, 'status', stdout);
    if (!status.runtime.reachable || status.runtime.state !== 'ready') {
      throw new OrcaAdapterError('E_ORCA_RUNTIME_DOWN', `Orca runtime 未就绪: state=${status.runtime.state} reachable=${status.runtime.reachable}`, {
        verb: 'status',
      });
    }
    runtimeVerified = true;
  }

  function requireString(value: string | undefined, name: string): string {
    if (value === undefined || value.length === 0) {
      throw new GovError('E_REQUEST_INVALID', `缺少必填参数: ${name}`);
    }
    return value;
  }

  function clampLimit(limit: number | undefined, max: number, dflt: number, name: string): number {
    if (limit === undefined) {
      return dflt;
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > max) {
      throw new GovError('E_REQUEST_INVALID', `${name} 必须是 1..${max} 的整数（可下调不可上调）`);
    }
    return limit;
  }

  /** 探针口径 2：路径型选择器先 realpathSync（/tmp ↔ /private/tmp），失败则原样交给 Orca 报错。 */
  function normalizePathSelector(selector: string): string {
    try {
      return realpathSync(selector);
    } catch {
      return selector;
    }
  }

  async function callJson<T>(args: readonly string[], schema: z.ZodType<T>, verb: string, exec?: ExecOptions): Promise<{ ok: true; raw: T }> {
    await ensureRuntimeReady();
    const { envelope, stdout } = await runOrca(args, exec);
    const raw = validateResult(schema, envelope.result, verb, stdout);
    return { ok: true, raw };
  }

  /**
   * 1.4.255 运行期失败的读回重建（控制器裁定路线，adapter-drift-fix §6-A）：
   * worker-show 读回该 dispatch 的台账事实——state/stage/lastError 以读回为权威
   * （失败载荷缺 failedStage 时即由此映射），叠加失败载荷的 residualResources
   * （字符串还原为 {kind,id,role:'unknown'}），重建旧契约回执并按原 schema 校验。
   * 读回失败 → E_ORCA_CALL_FAILED 且 message 携带失败载荷的 lastError 原文：
   * 运行期失败原因不能被读回错误吞掉，调用方仍可据此分类转人工。
   */
  async function rebuildRuntimeFailureReceipt(
    failure: z.infer<typeof workerStartRuntimeFailureSchema>,
    failureStdout: string,
  ): Promise<WorkerStartReceipt> {
    let shown: { ok: true; raw: WorkerShowReceipt };
    try {
      shown = await callJson(
        ['orchestration', 'worker-show', '--dispatch', failure.dispatchId, '--json'],
        workerShowResultSchema,
        'worker-show',
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new OrcaAdapterError(
        'E_ORCA_CALL_FAILED',
        `worker-start 运行期失败且读回失败: ${failure.lastError ?? `state=${failure.state}`}; worker-show: ${reason}`,
        {
          verb: 'worker-start',
          exitCode: 1,
          ...(failure.failedStage !== undefined ? { failedStage: failure.failedStage } : {}),
          output: truncateToDetailLimit(failureStdout),
        },
      );
    }
    const worker = shown.raw.worker;
    const raw = {
      ...failure,
      dispatchId: worker.dispatchId,
      taskId: shown.raw.dispatch.taskId,
      state: worker.state,
      ...(worker.stage !== undefined ? { failedStage: worker.stage } : {}),
      ...(worker.lastError !== undefined ? { lastError: worker.lastError } : {}),
      // 旧契约该字段必有（可为空数组）；1.4.255 载荷在 worktree_create 等零残留
      // 失败下整体缺省该字段（探针实测），重建时回填空数组保持契约（集成断言
      // Array.isArray）。
      residualResources: (failure.residualResources ?? []).map(parseResidualResourceString),
    };
    return validateResult(workerStartResultSchema, raw, 'worker-start', failureStdout);
  }

  return {
    /** 适配器锁定的 executable 路径（同一 Run 会话复用同一实例）。 */
    executable: orcaPath,

    async status(): Promise<{ ok: true; raw: StatusReceipt }> {
      return callJson(['status', '--json'], statusResultSchema, 'status');
    },

    /** 适配器自检：executable + runtime 就绪 + 版本与能力面（Orca CLI 无独立 doctor 动词）。 */
    async doctor(): Promise<DoctorReceipt> {
      const { envelope, stdout } = await runOrca(['status', '--json'], { timeoutMs: Math.min(defaultTimeoutMs, 30_000) });
      const status = validateResult(statusResultSchema, envelope.result, 'status', stdout);
      if (!status.runtime.reachable || status.runtime.state !== 'ready') {
        throw new OrcaAdapterError('E_ORCA_RUNTIME_DOWN', `Orca runtime 未就绪: state=${status.runtime.state} reachable=${status.runtime.reachable}`, {
          verb: 'doctor',
        });
      }
      runtimeVerified = true;
      return {
        ok: true,
        executable: orcaPath,
        runtimeState: status.runtime.state,
        ...(status.runtime.appVersion !== undefined ? { appVersion: status.runtime.appVersion } : {}),
        capabilities: status.runtime.capabilities ?? [],
      };
    },

    async runCreate(objective: string): Promise<{ ok: true; raw: RunReceipt }> {
      requireString(objective, 'objective');
      return callJson(['orchestration', 'run-create', '--objective', objective, '--json'], runResultSchema, 'run-create');
    },

    async runUse(runId: string): Promise<{ ok: true; raw: RunReceipt }> {
      requireString(runId, 'runId');
      return callJson(['orchestration', 'run-use', '--id', runId, '--json'], runResultSchema, 'run-use');
    },

    async runCurrent(): Promise<{ ok: true; raw: RunReceipt }> {
      return callJson(['orchestration', 'run-current', '--json'], runResultSchema, 'run-current');
    },

    async taskCreate(input: {
      readonly spec: string;
      readonly taskTitle?: string;
      readonly deps?: readonly string[];
      readonly parent?: string;
    }): Promise<{ ok: true; raw: TaskReceipt }> {
      requireString(input.spec, 'spec');
      const args = ['orchestration', 'task-create', '--spec', input.spec];
      if (input.taskTitle !== undefined) {
        args.push('--task-title', input.taskTitle);
      }
      if (input.deps !== undefined && input.deps.length > 0) {
        args.push('--deps', JSON.stringify(input.deps));
      }
      if (input.parent !== undefined) {
        args.push('--parent', input.parent);
      }
      if (pinnedRunId !== undefined) {
        args.push('--run', pinnedRunId);
      }
      args.push('--json');
      return callJson(args, taskResultSchema, 'task-create');
    },

    /**
     * worker-start：新工作树必须给 --name 与精确 --repo（CLI 强制）；重试必须同时
     * 给 --task 与 --retry-of。失败/不确定结局以回执返回（state=failed + failedStage
     * + residualResources + recovery），不抛异常；1.4.255 起运行期失败以 ok:false +
     * result 载荷（无 error 对象）到达，此处经 worker-show 读回重建等价回执（见
     * rebuildRuntimeFailureReceipt）。ok:false + error 信封（invalid_argument、
     * task_not_startable、terminal_worktree_mismatch 等参数/前置拒绝）不走读回，
     * 直接抛 E_ORCA_CALL_FAILED。
     *
     * model/effort 是任务书角色带的模型与推理强度：有值才传 --model/--effort，没值
     * 时 argv 与加入这两个参数之前逐字一致，实际模型由 Orca 里该 agent 的默认设置
     * 决定。settings 文件和环境变量这里没有入口，同样由 Orca 的 agent 设置决定。
     */
    async workerStart(input: {
      readonly task: string;
      readonly worktree: string;
      readonly agent?: string;
      readonly model?: string;
      readonly effort?: string;
      readonly terminal?: string;
      readonly retryOf?: string;
      readonly repo?: string;
      readonly name?: string;
      readonly run?: string;
    }): Promise<{ ok: true; raw: WorkerStartReceipt }> {
      requireString(input.task, 'task');
      requireString(input.worktree, 'worktree');
      if ((input.agent === undefined) === (input.terminal === undefined)) {
        throw new GovError('E_REQUEST_INVALID', 'agent 与 terminal 必须二选一（CLI 不允许并存）');
      }
      if (input.agent === undefined && (input.model !== undefined || input.effort !== undefined)) {
        throw new GovError('E_REQUEST_INVALID', 'model/effort 只能与 agent 搭配（terminal 复用已有会话，换不了模型和强度）');
      }
      // 和其他参数一样做非空检查。两个值原样传给 Orca，空的或只有空白没有意义。
      for (const [name, value] of [
        ['model', input.model],
        ['effort', input.effort],
      ] as const) {
        if (value !== undefined && value.trim().length === 0) {
          throw new GovError('E_REQUEST_INVALID', `${name} 不能是空的或只有空白`);
        }
      }
      const args = ['orchestration', 'worker-start', '--task', input.task];
      if (input.retryOf !== undefined) {
        args.push('--retry-of', input.retryOf);
      }
      if (input.agent !== undefined) {
        args.push('--agent', input.agent);
        if (input.model !== undefined) {
          args.push('--model', input.model);
        }
        if (input.effort !== undefined) {
          args.push('--effort', input.effort);
        }
      } else if (input.terminal !== undefined) {
        args.push('--terminal', input.terminal);
      }
      args.push('--worktree', input.worktree);
      if (input.repo !== undefined) {
        args.push('--repo', normalizePathSelector(input.repo));
      }
      if (input.name !== undefined) {
        args.push('--name', input.name);
      }
      // Run 钉扎：逐调用值优先，回落适配器构造期钉扎；两者皆无时保持旧解析行为。
      const runId = input.run ?? pinnedRunId;
      if (runId !== undefined) {
        args.push('--run', runId);
      }
      args.push('--json');
      await ensureRuntimeReady();
      const { envelope, stdout, exitCode } = await runOrca(args, { keepNotOkEnvelope: true });
      if (envelope.ok !== true) {
        // 1.4.255 运行期失败（ok:false + result 载荷且无 error 对象）→ 读回重建回执；
        // error 信封（参数校验/前置拒绝）维持直抛，不进读回。
        const failure =
          envelope.error === undefined ? workerStartRuntimeFailureSchema.safeParse(envelope.result) : undefined;
        if (failure !== undefined && failure.success) {
          return { ok: true, raw: await rebuildRuntimeFailureReceipt(failure.data, stdout) };
        }
        throw notOkOrcaError(args, envelope, exitCode, stdout);
      }
      const raw: WorkerStartReceipt = validateResult(workerStartResultSchema, envelope.result, 'worker-start', stdout);
      // 旧契约 ready 回执的 terminalHandle 取自 effects[]（≤1.4.238）；1.4.255 起
      // effects 消失、终端句柄在顶层 terminal（探针实测），缺省回退保持契约。
      const terminalEffect = raw.effects?.find((e) => e.kind === 'terminal' && e.role === 'agent' && typeof e.id === 'string');
      const terminalId = terminalEffect?.id ?? raw.terminal;
      if (terminalId !== undefined) {
        raw.terminalHandle = terminalId;
      }
      // 旧契约 ready 回执 residualResources 恒为空数组；新成功回执缺省该字段，回填 []。
      if (raw.residualResources === undefined) {
        raw.residualResources = [];
      }
      return { ok: true, raw };
    },

    async workerShow(dispatch: string): Promise<{ ok: true; raw: WorkerShowReceipt }> {
      requireString(dispatch, 'dispatch');
      return callJson(['orchestration', 'worker-show', '--dispatch', dispatch, '--json'], workerShowResultSchema, 'worker-show');
    },

    async workerList(input: { readonly run?: string; readonly limit?: number } = {}): Promise<{ ok: true; raw: WorkerListReceipt }> {
      const args = ['orchestration', 'worker-list'];
      if (input.run !== undefined) {
        args.push('--run', input.run);
      }
      if (input.limit !== undefined) {
        args.push('--limit', String(clampLimit(input.limit, WORKER_LIST_MAX_LIMIT, 100, 'limit')));
      }
      args.push('--json');
      return callJson(args, workerListResultSchema, 'worker-list');
    },

    async workerRead(input: { readonly dispatch: string; readonly limit?: number; readonly cursor?: string }): Promise<{ ok: true; raw: WorkerReadReceipt }> {
      requireString(input.dispatch, 'dispatch');
      const limit = clampLimit(input.limit, WORKER_READ_MAX_LINES, WORKER_READ_DEFAULT_LINES, 'limit');
      const args = ['orchestration', 'worker-read', '--dispatch', input.dispatch, '--limit', String(limit), '--json'];
      // 1.4.255 读到末尾 nextCursor 为 null（集成实测），回传时按缺省处理不组 --cursor。
      if (input.cursor != null) {
        args.push('--cursor', input.cursor);
      }
      return callJson(args, workerReadResultSchema, 'worker-read');
    },

    async workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
      requireString(dispatch, 'dispatch');
      return callJson(['orchestration', 'worker-stop', '--dispatch', dispatch, '--json'], workerSettleResultSchema, 'worker-stop');
    },

    async workerAbandon(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
      requireString(dispatch, 'dispatch');
      return callJson(['orchestration', 'worker-abandon', '--dispatch', dispatch, '--json'], workerSettleResultSchema, 'worker-abandon');
    },

    async workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
      requireString(dispatch, 'dispatch');
      return callJson(['orchestration', 'worker-release', '--dispatch', dispatch, '--json'], workerSettleResultSchema, 'worker-release');
    },

    /**
     * 协调者车道定向消息：只允许 status/merge_ready/question，只发 dispatch:<id>，
     * 绝不 --from 他人身份、绝不组地址（@all/@idle）。worker_done 等 worker 车道
     * 类型属 T5.1 启动器，不在此面。
     */
    async sendToDispatch(input: {
      readonly dispatch: string;
      readonly type: SendType;
      readonly subject: string;
      readonly body: string;
      readonly filesModified?: readonly string[];
    }): Promise<{ ok: true; raw: MessageReceipt }> {
      requireString(input.dispatch, 'dispatch');
      requireString(input.subject, 'subject');
      requireString(input.body, 'body');
      if (!SEND_TYPE_WHITELIST.includes(input.type)) {
        throw new GovError('E_REQUEST_INVALID', `type 必须是 ${SEND_TYPE_WHITELIST.join('|')} 之一: ${String(input.type)}`);
      }
      const args = [
        'orchestration',
        'send',
        '--to',
        `dispatch:${input.dispatch}`,
        '--type',
        input.type,
        '--subject',
        input.subject,
        '--body',
        input.body,
      ];
      if (input.filesModified !== undefined && input.filesModified.length > 0) {
        args.push('--files-modified', input.filesModified.join(','));
      }
      args.push('--json');
      // 1.4.255 可能返回 messageId 或 follow-up 派工回执；保留三形态联合类型，
      // 不把新回执伪装成旧 message 信封。
      return callJson(args, sendResultSchema, 'send');
    },

    async reply(input: { readonly messageId: string; readonly body: string }): Promise<{ ok: true; raw: MessageReceipt }> {
      requireString(input.messageId, 'messageId');
      requireString(input.body, 'body');
      return callJson(['orchestration', 'reply', '--id', input.messageId, '--body', input.body, '--json'], sendResultSchema, 'reply');
    },

    /** 消费式 check：默认返回最旧未确认 FIFO 批；ackDeliveryId 先确认上一批再查/等。 */
    async checkRun(input: {
      readonly runId: string;
      readonly types?: readonly string[];
      readonly wait?: boolean;
      readonly timeoutMs?: number;
      readonly ackDeliveryId?: string;
    }): Promise<{ ok: true; raw: CheckReceipt }> {
      requireString(input.runId, 'runId');
      const args = ['orchestration', 'check', '--run', input.runId];
      if (input.ackDeliveryId !== undefined) {
        args.push('--ack', input.ackDeliveryId);
      }
      if (input.types !== undefined && input.types.length > 0) {
        args.push('--types', input.types.join(','));
      }
      if (input.wait === true) {
        args.push('--wait');
      }
      if (input.timeoutMs !== undefined) {
        if (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 600_000) {
          throw new GovError('E_REQUEST_INVALID', 'timeoutMs 必须是 1..600000 的整数（毫秒）');
        }
        args.push('--timeout-ms', String(input.timeoutMs));
      }
      args.push('--json');
      if (input.wait === true) {
        // CLI 的 --timeout-ms 先到点（信封返回 timedOut），exec 上限留 30 秒余量。
        const execTimeout = input.timeoutMs !== undefined ? input.timeoutMs + 30_000 : 600_000;
        const waited = await callJson(args, checkResultSchema(input.runId), 'check', { timeoutMs: execTimeout });
        assertCheckRunEcho(waited.raw, input.runId);
        return waited;
      }
      const checked = await callJson(args, checkResultSchema(input.runId), 'check');
      assertCheckRunEcho(checked.raw, input.runId);
      return checked;
    },

    async searchSessions(input: { readonly query: string; readonly limit?: number }): Promise<{ ok: true; raw: SearchReceipt }> {
      requireString(input.query, 'query');
      const limit = clampLimit(input.limit, SEARCH_MAX_LIMIT, SEARCH_DEFAULT_LIMIT, 'limit');
      return callJson(['search', input.query, '--limit', String(limit), '--json'], searchResultSchema, 'search');
    },

    async terminalRead(input: { readonly terminal: string; readonly cursor?: string; readonly limit?: number }): Promise<{ ok: true; raw: TerminalReadReceipt }> {
      requireString(input.terminal, 'terminal');
      const limit = clampLimit(input.limit, TERMINAL_MAX_LINES, TERMINAL_DEFAULT_LINES, 'limit');
      const args = ['terminal', 'read', '--terminal', input.terminal, '--limit', String(limit)];
      if (input.cursor !== undefined) {
        args.push('--cursor', input.cursor);
      }
      args.push('--json');
      return callJson(args, terminalReadResultSchema, 'terminal read');
    },

    /**
     * 在工作区里开一个终端，Orca 把命令敲进一个新开的登录 shell（2026-11-28，Orca 1.4.280）。
     * 命令原样交给 Orca：这里不解析、不改写、不补参数，别名和参数由任务书决定。
     * --worktree 是工作区选择器（path:<路径>），只认 Orca 已知的工作树；不认识的路径
     * Orca 回 ok:false（selector_not_found），这里按调用失败抛出，什么都没有开出来。
     */
    async terminalCreate(input: {
      readonly worktree: string;
      readonly title: string;
      readonly command: string;
    }): Promise<{ ok: true; raw: TerminalCreateReceipt }> {
      requireString(input.worktree, 'worktree');
      requireString(input.title, 'title');
      // 和任务书对 command 的要求一致：不能是空的或只有空白，同 model/effort。换行也拒绝：Orca
      // 把命令敲进一个新开的登录 shell，换行等于按回车，第一行之后的内容会被当成后续输入，
      // 敲进正在启动的 agent。
      const command = requireString(input.command, 'command');
      if (command.trim().length === 0) {
        throw new GovError('E_REQUEST_INVALID', 'command 不能是空的或只有空白');
      }
      if (/[\r\n]/.test(command)) {
        throw new GovError('E_REQUEST_INVALID', 'command 不能含换行: Orca 把换行当成回车，第一行之后的内容会被敲进正在启动的 agent');
      }
      const args = [
        'terminal',
        'create',
        '--worktree',
        input.worktree,
        '--title',
        input.title,
        '--command',
        command,
        '--json',
      ];
      await ensureRuntimeReady();
      const { envelope, stdout } = await runOrca(args);
      const raw = validateResult(terminalCreateResultSchema, envelope.result, 'terminal create', stdout);
      const handle = raw.terminal?.handle ?? raw.handle;
      if (handle === undefined) {
        throw new OrcaAdapterError('E_ORCA_SCHEMA', 'Orca 回执结构校验失败 (terminal create): 回执里没有终端句柄', {
          verb: 'terminal create',
          output: truncateToDetailLimit(stdout),
        });
      }
      return { ok: true, raw: { ...raw, handle } };
    },

    /**
     * 关掉 gov 自己开的终端。只认 ok:true。对已经退出的终端再关一次，Orca 照样回 ok:true
     * （2026-11-29 实测），所以重复调用是安全的。挂在它上面的派工随之结束：Orca 把这种终端
     * 看成外部的，worker-stop 停不掉上面的派工，要靠这里关终端。
     */
    async terminalClose(terminal: string): Promise<{ ok: true; raw: TerminalCloseReceipt }> {
      requireString(terminal, 'terminal');
      return callJson(['terminal', 'close', '--terminal', terminal, '--json'], terminalCloseResultSchema, 'terminal close');
    },

    /** 仅用于 Orca 自建工作树；对注册仓根 CLI 会报 protected（探针口径 3）。 */
    async worktreeRm(selector: string): Promise<{ ok: true; raw: WorktreeRmReceipt }> {
      requireString(selector, 'selector');
      const normalized = selector.startsWith('/') ? normalizePathSelector(selector) : selector;
      return callJson(['worktree', 'rm', '--worktree', normalized, '--force', '--json'], worktreeRmResultSchema, 'worktree rm');
    },

    async worktreeList(input: { readonly repo?: string } = {}): Promise<{ ok: true; raw: WorktreeListReceipt }> {
      const args = ['worktree', 'list'];
      if (input.repo !== undefined) {
        args.push('--repo', normalizePathSelector(input.repo));
      }
      args.push('--json');
      return callJson(args, worktreeListResultSchema, 'worktree list');
    },

    async repoAdd(path: string): Promise<{ ok: true; raw: RepoReceipt }> {
      requireString(path, 'path');
      return callJson(['repo', 'add', '--path', normalizePathSelector(path), '--json'], repoResultSchema, 'repo add');
    },

    async repoShow(selector: string): Promise<{ ok: true; raw: RepoReceipt }> {
      requireString(selector, 'selector');
      const normalized = selector.startsWith('/') ? normalizePathSelector(selector) : selector;
      return callJson(['repo', 'show', '--repo', normalized, '--json'], repoResultSchema, 'repo show');
    },

    /** 注册仓根注销：--setup 传 repoId，--force 覆盖「有开启终端/工作区详情」的拒绝。 */
    async projectSetupDelete(repoId: string): Promise<{ ok: true; raw: Record<string, unknown> }> {
      requireString(repoId, 'repoId');
      return callJson(['project', 'setup-delete', '--setup', repoId, '--force', '--json'], setupDeleteResultSchema, 'project setup-delete');
    },

    /**
     * 本机 Orca 已安装、能启动的 agent 名单（只读）。agents[].id 就是 --agent 取的值；
     * 在 Orca 设置里关掉的 agent 不在名单里，自定义命令的 agent 在。
     * 回执形状只在 Orca 1.4.267 上核对过（2026-11-27）。没有这个动词的版本上调用会
     * 失败，未实测。
     */
    async agentInstalled(): Promise<{ ok: true; raw: AgentInstalledReceipt }> {
      return callJson(['agent', 'installed', '--json'], agentInstalledResultSchema, 'agent installed');
    },
  };
}

export type OrcaAdapter = ReturnType<typeof createOrcaAdapter>;

/** 预测 Orca 为 new-child 工作树分配的路径（默认工作区根 ~/orca/workspaces/<repoDisplay>/<name>）。 */
export function predictWorktreePath(repoDisplayName: string, name: string): string {
  return `${homedir()}/orca/workspaces/${repoDisplayName}/${name}`;
}

function truncateToDetailLimit(text: string): string {
  return text.length > OUTPUT_DETAIL_LIMIT_BYTES ? `${text.slice(0, OUTPUT_DETAIL_LIMIT_BYTES)}…[truncated]` : text;
}
