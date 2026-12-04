/**
 * T3.1 服务层端口：声明/认领/接受服务只依赖这些接口。真实 Orca/jj/Docker
 * 适配器（T2.x）结构上满足同形签名，单测注入假适配器逐段伪造与断言；真实
 * 适配器的注入与全链集成归 T6.x。
 *
 * 服务层（services/）禁止 import node:child_process：一切外部动作——CLI、
 * 容器生命周期、宿主信任表——都只经这里的端口发生。这是「外部副作用可在
 * 单测中按阶段中断」的前提，也是错误分类（确定失败 vs 结果不确定）的契约面。
 */
import type {
  AgentInstalledReceipt,
  createOrcaAdapter,
  RunReceipt,
  TaskReceipt,
  TerminalCloseReceipt,
  TerminalCreateReceipt,
  TerminalReadReceipt,
  WorkerListReceipt,
  WorkerSettleReceipt,
  WorkerShowReceipt,
  WorkerStartReceipt,
} from '../adapters/orca.ts';
import type { WorkspaceEntry, createJjAdapter } from '../adapters/jj.ts';
import type {
  createEnvironmentAdapter,
  CreateReceipt,
  DestroyReceipt,
  ResumeReceipt,
  SuspendReceipt,
  SwitchReceipt,
} from '../adapters/environment.ts';
import { GovError } from '../domain/errors.ts';
import type { GuardIdentity } from '../guard/contract.ts';

/** Orca 端口：declare 登记 Orca 任务，claim 启动 worker（重派带 retryOf）。 */
export interface OrcaPort {
  taskCreate(input: {
    readonly spec: string;
    readonly taskTitle?: string | undefined;
    readonly deps?: readonly string[] | undefined;
    readonly parent?: string | undefined;
  }): Promise<{ ok: true; raw: TaskReceipt }>;
  /**
   * agent 的两种取值（P1.3）：无阶段通道时为 agent 名（任务书角色写的 agent）；
   * 有阶段通道时为 agent Command（如 `claude --settings <绝对路径>`），settings
   * 只经该命令字符串注入——workerStart 没有 settings 参数，CLI 也没有该旗标。
   * model/effort 是角色带的模型与推理强度，没给就不带键。
   * run 是调用方已知的 Run 钉扎（P1.1 串扰防护）：提供时适配器显式携带 --run，
   * 不再依赖机器级当前 Run 绑定；缺省沿用适配器构造期的钉扎或旧解析行为。
   */
  workerStart(input: {
    readonly task: string;
    readonly worktree: string;
    readonly agent?: string | undefined;
    readonly model?: string | undefined;
    readonly effort?: string | undefined;
    readonly terminal?: string | undefined;
    readonly retryOf?: string | undefined;
    readonly repo?: string | undefined;
    readonly name?: string | undefined;
    readonly run?: string | undefined;
  }): Promise<{ ok: true; raw: WorkerStartReceipt }>;
  /**
   * 本机 Orca 已安装、能启动的 agent 名单（只读）；启动前核对 agent 用。
   *
   * 放在基础端口上，不按下面的惯例做成扩展端口：认领服务只依赖基础端口
   * （ClaimServiceDeps.orca 的类型就是 OrcaPort），而认领在写认领行之前必须核对
   * 这份名单。做成扩展端口就得让认领服务和它的全部调用方换端口类型。
   */
  agentInstalled(): Promise<{ ok: true; raw: AgentInstalledReceipt }>;
}

/** jj 端口：claim 建 workspace；失败清理 forget（目录由服务层删除）。 */
export interface JjPort {
  workspaceAdd(input: {
    readonly name: string;
    readonly path: string;
    readonly rev?: string | undefined;
  }): Promise<{ ok: true; name: string; path: string; opIds: string[] }>;
  workspaceForget(name: string): Promise<{ ok: true; name: string; opIds: string[] }>;
}

/**
 * T5.1 guard 面部署输入（设计 §9.2 第 5 条）：create 时把 guard 身份与真 CLI
 * bundle 落进容器（identity.json broker 0600；bundle → /opt/orca-broker/cli）。
 * 身份字段由 claim/review 流程产出，绝不来自调用方环境。
 */
export interface EnvGuardProvision {
  readonly identity: GuardIdentity;
  /** 真 CLI bundle 宿主目录（含 out/{cli,shared,main} 与 node_modules）。 */
  readonly orcaBundleHostPath: string;
}

/** 环境端口：claim 建/销一次性容器，accept 切可写/只读。 */
export interface EnvPort {
  create(input: {
    readonly workspaceHostPath: string;
    readonly taskDirRel: string;
    /** T5.1：提供时 create.sh 部署 guard 面 + 工作区信任种子；缺省时行为不变。 */
    readonly guard?: EnvGuardProvision | undefined;
  }): Promise<CreateReceipt>;
  setWritable(envId: string): Promise<SwitchReceipt>;
  setReadonly(envId: string): Promise<SwitchReceipt>;
  destroy(envId: string): Promise<DestroyReceipt>;
}

/** 工作区信任预置句柄：cleanup 尽力撤销本次预置写入的增量（幂等）。 */
export interface TrustHandle {
  cleanup(): Promise<void>;
}

/** 向宿主 Claude 配置写入工作区信任条目；已信任则不写盘（幂等）。 */
export interface TrustProvision {
  /**
   * 信任条目写在哪个配置文件里。命令路线的 agent 停在安全确认上时，错误信息要说出这个文件，
   * 让人核对它和启动命令起的 Claude Code 读的是不是同一个。不往文件写的实现没有这个属性。
   */
  readonly configFile?: () => string;
  (workspaceRealPath: string): Promise<TrustHandle>;
}

/** worker-start 成功态（T2.1 实测：ready 回执带 terminalHandle、无残留资源）。 */
export function isWorkerStartReady(receipt: WorkerStartReceipt): boolean {
  return receipt.state === 'ready';
}

/**
 * 信任门首死：Orca 回执 state=failed 且 failedStage 落在 agent 就绪/信任阶段。
 * 恢复路径固定为「UI 信任一次 + retryOf 重派」，不允许盲目重试（探针口径）。
 */
export function isTrustGateFailure(receipt: WorkerStartReceipt): boolean {
  const stage = receipt.failedStage;
  return (
    receipt.state === 'failed' &&
    stage !== undefined &&
    (stage === 'agent_readiness' || stage.includes('trust'))
  );
}

/**
 * 结果不确定的外部结局：宿主处理超时（E_TIMEOUT），或适配器子进程被 exec
 * 超时杀死（detail.exitCode='TIMEOUT'——进程可能已在远端产生副作用，调用方
 * 无法判定）。此类错误绝不走回滚路径，只能置 UNCERTAIN 转人工。
 */
export function isUncertainOutcome(err: unknown): boolean {
  if (err instanceof GovError && err.code === 'E_TIMEOUT') {
    return true;
  }
  const detail = (err as { detail?: { exitCode?: unknown } } | null)?.detail;
  return detail !== undefined && detail.exitCode === 'TIMEOUT';
}

// 编译期同形守卫（无运行时作用）：真实 T2.x 适配器必须可直接赋给端口；适配器
// 签名漂移而端口未同步时，typecheck 在此即报错，而不是等到 T6.x 注入现场。
const _orcaAdapterIsPortable: OrcaPort = undefined as unknown as ReturnType<
  typeof createOrcaAdapter
>;
const _jjAdapterIsPortable: JjPort = undefined as unknown as ReturnType<
  typeof createJjAdapter
>;
const _envAdapterIsPortable: EnvPort = undefined as unknown as ReturnType<
  typeof createEnvironmentAdapter
>;
void _orcaAdapterIsPortable;
void _jjAdapterIsPortable;
void _envAdapterIsPortable;

// ---------------------------------------------------------------------------
// T3.2 扩展端口：提交/评审/rebase 服务额外依赖的版本操作、环境暂停恢复与
// 定向消息面。以「extends 基础端口」的方式新增，而不是改基础端口——T3.1 的
// 假适配器（test/unit/claims）只需满足基础端口即可继续编译。
// ---------------------------------------------------------------------------

/**
 * jj 版本操作端口（T2.2 适配器子集）：提交锚定与路径核验（snapshot/diffPaths/
 * conflictList/bookmarkCurrent）与 rebase。签名与真实适配器逐字同形。
 * P2.3 起追加 editRev（评审工作区 @ 钉扎，P0.4 发现 M 的修复面）。
 */
export interface JjVersionPort extends JjPort {
  snapshot(dir?: string | undefined): Promise<{
    ok: true;
    commitId: string;
    treeId: string;
    opIds: string[];
  }>;
  diffPaths(
    rev: string,
    ownedPaths: readonly string[],
  ): Promise<{ ok: true; paths: string[] }>;
  conflictList(rev: string): Promise<{ ok: true; conflicts: string[] }>;
  bookmarkCurrent(bookmark: string): Promise<{ ok: true; commitId: string }>;
  rebase(input: {
    readonly rev: string;
    readonly newBase: string;
  }): Promise<{ ok: true; newCommitId: string; conflicts: string[]; opIds: string[] }>;
  /**
   * 工作副本钉扎（P0.4 发现 M / P2.3）：把指定工作目录的 @ 钉到 rev（实现用
   * `jj edit -r`）。评审工作区由 `jj workspace add -r <受审提交>` 创建，jj 语义
   * 下新工作副本 @ 是受审提交的子提交——不钉回则结审 tree 门
   * （snapshot == commitId）从创建起结构性不成立。
   */
  editRev(input: {
    readonly dir: string;
    readonly rev: string;
  }): Promise<{ ok: true; commitId: string; opIds: string[] }>;
}

/** 环境生命周期扩展端口：开发环境暂停（进评审）/恢复（退回继续开发）。 */
export interface EnvLifecyclePort extends EnvPort {
  suspend(envId: string): Promise<SuspendReceipt>;
  resume(envId: string): Promise<ResumeReceipt>;
}

/**
 * Orca 消息与结算扩展端口：workerStop 用于评审者换人时停掉被拒候选的派工；
 * sendToDispatch 用于退回意见定向送达执行者。type 白名单在适配器侧强制。
 */
export interface OrcaMessagingPort extends OrcaPort {
  workerStop(dispatch: string): Promise<{ ok: true; raw: unknown }>;
  sendToDispatch(input: {
    readonly dispatch: string;
    readonly type: 'status' | 'merge_ready' | 'question';
    readonly subject: string;
    readonly body: string;
    readonly filesModified?: readonly string[] | undefined;
  }): Promise<{ ok: true; raw: unknown }>;
}

const _jjVersionAdapterIsPortable: JjVersionPort = undefined as unknown as ReturnType<
  typeof createJjAdapter
>;
const _envLifecycleAdapterIsPortable: EnvLifecyclePort = undefined as unknown as ReturnType<
  typeof createEnvironmentAdapter
>;
const _orcaMessagingAdapterIsPortable: OrcaMessagingPort = undefined as unknown as ReturnType<
  typeof createOrcaAdapter
>;
void _jjVersionAdapterIsPortable;
void _envLifecycleAdapterIsPortable;
void _orcaMessagingAdapterIsPortable;

// ---------------------------------------------------------------------------
// T3.3 扩展端口：快进合并（bookmark 移动 + op log 回执）与 Orca 结算面
// （workerShow/workerAbandon/workerRelease）。同样以 extends 追加，不改既有端口。
// ---------------------------------------------------------------------------

/** jj 合并端口（T2.2 适配器子集）：快进移动 bookmark 与 op log 回执。 */
export interface JjMergePort extends JjVersionPort {
  moveBookmarkFF(input: {
    readonly bookmark: string;
    readonly toCommit: string;
    readonly expectedCurrent: string;
  }): Promise<{ ok: true; from: string; to: string; opIds: string[] }>;
  opLogReceipt(n?: number | undefined): Promise<{ ok: true; opIds: string[] }>;
}

/**
 * Orca 结算扩展端口：合并收尾与清理需要读取派工事实（workerShow）、
 * workerAbandon（仅在取得正面退出证据后）与 workerRelease（清理台账的
 * dispatch 项动作）。T2.1 适配器逐字同形。
 */
export interface OrcaSettlementPort extends OrcaMessagingPort {
  /** 收窄基端口的 unknown 回执：合并/清理消费 state/alreadySettled/processAction。 */
  workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }>;
  workerShow(dispatch: string): Promise<{ ok: true; raw: WorkerShowReceipt }>;
  workerAbandon(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }>;
  workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }>;
}

const _jjMergeAdapterIsPortable: JjMergePort = undefined as unknown as ReturnType<
  typeof createJjAdapter
>;
const _orcaSettlementAdapterIsPortable: OrcaSettlementPort = undefined as unknown as ReturnType<
  typeof createOrcaAdapter
>;
void _jjMergeAdapterIsPortable;
void _orcaSettlementAdapterIsPortable;

// ---------------------------------------------------------------------------
// 终端扩展端口：命令路线（任务书角色写了 command）开终端、读画面、关终端。按上面的
// 惯例以 extends 基础端口的方式新增，不改基础端口：不走命令路线的装配和它们的假端口
// 只需满足基础端口。走命令路线的启动点在创建任何资源之前用 asTerminalPort 确认端口
// 上有这三个方法。
// ---------------------------------------------------------------------------

export interface OrcaTerminalPort extends OrcaPort {
  /** 在工作区里开一个终端并把命令敲进去；命令原样交给 Orca。 */
  terminalCreate(input: {
    readonly worktree: string;
    readonly title: string;
    readonly command: string;
  }): Promise<{ ok: true; raw: TerminalCreateReceipt }>;
  /** 读终端画面。 */
  terminalRead(input: {
    readonly terminal: string;
    readonly limit?: number | undefined;
  }): Promise<{ ok: true; raw: TerminalReadReceipt }>;
  /** 关掉 gov 自己开的终端。 */
  terminalClose(terminal: string): Promise<{ ok: true; raw: TerminalCloseReceipt }>;
}

const _orcaTerminalAdapterIsPortable: OrcaTerminalPort = undefined as unknown as ReturnType<
  typeof createOrcaAdapter
>;
void _orcaTerminalAdapterIsPortable;

/**
 * 端口有没有终端扩展端口的那三个方法，有就按终端端口返回，没有返回 null。服务依赖的
 * 端口类型是基础端口或别的扩展端口，真实适配器有这三个方法，测试里的假端口不一定有，
 * 所以在用之前按运行时的事实判断，不靠类型断言直接当它有。
 */
export function asTerminalPort(orca: OrcaPort): OrcaTerminalPort | null {
  const candidate = orca as Partial<OrcaTerminalPort>;
  return typeof candidate.terminalCreate === 'function' &&
    typeof candidate.terminalRead === 'function' &&
    typeof candidate.terminalClose === 'function'
    ? (orca as OrcaTerminalPort)
    : null;
}

// ---------------------------------------------------------------------------
// T4.1 恢复层扩展端口：只读外部事实查询（verify-external 的查明面）与协调
// Run 会话重绑。全部无副作用；容器存在性查询不在 T2.3 适配器面内（该适配器
// 无只读 exists 动词，destroy 是副作用不可用作探针），由调用方注入实现，
// 缺席时恢复层对容器事实如实返回 unknown。
// ---------------------------------------------------------------------------

/** jj 只读事实端口：workspace 注册清单（T2.2 适配器逐字同形）。 */
export interface JjFactsPort {
  workspaceList(): Promise<{ ok: true; workspaces: WorkspaceEntry[] }>;
}

/**
 * Orca 只读事实与 Run 会话端口：workerList 用于「无回执的派工」发现（按任务
 * 归属筛选）；runUse 是协调 Session 恢复的重绑动作（幂等）；runCurrent 供
 * recoverCoordinator 回报当前绑定。
 */
export interface OrcaFactsPort {
  runUse(runId: string): Promise<{ ok: true; raw: RunReceipt }>;
  runCurrent(): Promise<{ ok: true; raw: RunReceipt }>;
  workerList(input?: { readonly run?: string; readonly limit?: number } | undefined): Promise<{
    ok: true;
    raw: WorkerListReceipt;
  }>;
}

/**
 * 环境只读事实端口：容器存在性（按 envInstanceId）与按工作区挂载反查容器名
 * （env.create 结果不确定时 gov 不持有 envInstanceId，只能从挂载面发现）。
 */
export interface EnvFactsPort {
  exists(envId: string): Promise<boolean>;
  findByWorkspace(workspaceHostPath: string, taskDirRel: string): Promise<string | null>;
}

const _jjFactsAdapterIsPortable: JjFactsPort = undefined as unknown as ReturnType<
  typeof createJjAdapter
>;
const _orcaFactsAdapterIsPortable: OrcaFactsPort = undefined as unknown as ReturnType<
  typeof createOrcaAdapter
>;
void _jjFactsAdapterIsPortable;
void _orcaFactsAdapterIsPortable;

// ---------------------------------------------------------------------------
// T4.2 父子任务扩展端口：父版本祖先判定与父工作副本快进。T2.2 适配器面没有
// 这两个动词（无 jj edit / 无裸祖先查询），因此不设编译期同形守卫——与
// EnvFactsPort 同规：由调用方注入实现（集成夹具以真实 jj CLI 实现；生产
// 适配器接线归 T6.x）。服务层本身仍禁止派生进程。
// ---------------------------------------------------------------------------

/**
 * jj 父版本快进端口（T4.2）：`ancestor::descendant` 区间非空判定（jj 0.41
 * 实测口径，与 moveBookmarkFF 的快进预检同源），以及把指定工作目录的工作
 * 副本前进到 rev（实现用 `jj edit -r`，与 T3.3 评审工作区夹具同口径）。
 */
export interface JjChildAdvancePort {
  /** ancestor 是 descendant 的祖先或两者相等时 true。 */
  isAncestorOrEqual(input: {
    readonly ancestor: string;
    readonly descendant: string;
  }): Promise<{ ok: true; result: boolean }>;
  /**
   * 快进父工作副本：expectedCurrent 是调用方锁定的父版本，工作副本已不在该
   * 版本时抛 E_JJ_TARGET_MOVED（不覆盖）；成功后返回工作副本新锚与 op 回执。
   */
  advanceWorkingCopy(input: {
    readonly dir: string;
    readonly rev: string;
    readonly expectedCurrent: string;
  }): Promise<{ ok: true; commitId: string; opIds: string[] }>;
}
