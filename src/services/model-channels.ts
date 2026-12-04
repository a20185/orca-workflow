/**
 * 模型通道（P1.3）：候选通道的注册解析面，设计 §12 与模型路由候选文档的落地。
 *
 * 本模块只做三件事，不做路由决定（「X 阶段必用 Y 通道」归 P3.4 试点后）：
 * - resolveChannel：channelId → 配置通道登记，校验 settings 绝对路径真实存在；
 * - resolveStageAgentLaunch：阶段通道缺省时 agent 原样返回 harness（v1 行为），
 *   提供时生成 agent Command（claude --settings <绝对路径>），settings 经命令
 *   字符串注入、绝不进入 workerStart 参数、绝不经 shell 拼接；
 * - 通道回执（ChannelReceipt）：claim 审计事件记录实际使用的通道与命令。
 *
 * 当前唯一受支持的通道形态是 Claude settings 文件（config.channels.settingsPath，
 * 候选见 docs/research/model-routing-doctrine.md）。出现新形态（如 opencode 配置）
 * 时必须先扩展本模块的解析与回执并失败关闭旧路径，不得在调用方私拼命令。
 * 路径纪律：只接受以 / 开头的绝对路径，禁止 ~ 展开或相对路径。
 *
 * 任务书角色（执行者、评审者）可以直接写 agent、模型和推理强度，这时不经通道。
 * 认领、建评审会话、恢复重派三个启动点共用 resolveRoleLaunch：它复查角色的结构性
 * 规则、解析阶段通道、核对 agent 已安装，全部放在创建任何资源之前。角色写的是启动
 * 命令时，resolveRoleLaunch 只复查规则并带回命令，启动本身见 command-launch.ts。
 */
import { existsSync, statSync } from 'node:fs';
import type { GovConfig } from '../config.ts';
import { GovError } from '../domain/errors.ts';
import { normalizeAgentRole, type AgentRoleKind, type NormalizedAgentRole, ROLE_LABEL } from '../domain/task-spec.ts';
import { assertAgentRoleUsableInSpec, roleChannelId, type TaskSpecAny } from '../domain/workflow-spec.ts';
import type { OrcaPort } from './ports.ts';

/** settings 注入唯一受支持的 harness（agent Command 的程序位）。 */
export const CHANNEL_HARNESS_CLAUDE = 'claude';

export interface ModelChannel {
  readonly channelId: string;
  readonly settingsPath: string;
}

/** 通道使用回执：claim 审计事件随派发尝试一并落库的值。 */
export interface ChannelReceipt {
  readonly channelId: string;
  readonly settingsPath: string;
  readonly harness: string;
  readonly agentCommand: string;
}

export interface StageAgentLaunch {
  /** 传给 workerStart 的 agent 值：无通道时为 harness 本名，有通道时为 agent Command。 */
  readonly agent: string;
  /** 通道回执；无通道时为 undefined（v1/v2 无该阶段通道的行为逐字保持）。 */
  readonly receipt: ChannelReceipt | undefined;
}

function isAbsoluteSettingsPath(p: string): boolean {
  return p.startsWith('/') && !p.startsWith('/~') && !p.includes('/~/');
}

/**
 * 解析配置通道：未登记、路径形态非法（~ / 相对路径）或 settings 文件不存在均
 * 失败关闭（E_CHANNEL_NOT_CONFIGURED）。存在性在派发时点校验——配置与声明之间
 * 文件被移除时，宁可拒绝派发也不静默以无配置模型启动。
 */
export function resolveChannel(config: GovConfig, channelId: string): ModelChannel {
  const registered = (config.channels ?? []).find((channel) => channel.channelId === channelId);
  if (registered === undefined) {
    throw new GovError(
      'E_CHANNEL_NOT_CONFIGURED',
      `通道未在配置中登记: ${channelId}（已配置: ${(config.channels ?? []).map((c) => c.channelId).join(', ') || '无'}）`,
    );
  }
  if (!isAbsoluteSettingsPath(registered.settingsPath)) {
    throw new GovError(
      'E_CHANNEL_NOT_CONFIGURED',
      `通道 settingsPath 必须是不含 ~ 的绝对路径(失败关闭): ${channelId} -> ${registered.settingsPath}`,
    );
  }
  let reachable = false;
  try {
    reachable = statSync(registered.settingsPath).isFile();
  } catch {
    reachable = false;
  }
  if (!reachable) {
    throw new GovError(
      'E_CHANNEL_NOT_CONFIGURED',
      `通道 settings 文件不存在(失败关闭，不得以无配置模型启动): ${channelId} -> ${registered.settingsPath}`,
    );
  }
  return { channelId: registered.channelId, settingsPath: registered.settingsPath };
}

/**
 * 阶段派发的 agent 解析：channelId 缺省 → agent 即 harness（v1 行为不变，也绝不
 * 替无通道阶段发明默认通道）；提供 → 生成 `claude --settings <绝对路径>` agent
 * Command（settings 只经命令字符串到达启动入口）。workerStart 自身没有 settings
 * 参数；harness 选择（agentPolicy）在无通道时保持不变。
 */
export function resolveStageAgentLaunch(
  config: GovConfig,
  harness: string,
  channelId: string | undefined,
): StageAgentLaunch {
  if (channelId === undefined) {
    return { agent: harness, receipt: undefined };
  }
  const channel = resolveChannel(config, channelId);
  // 唯一受支持的通道形态是 Claude settings 文件；新形态必须先扩展本模块。
  const agentCommand = `${CHANNEL_HARNESS_CLAUDE} --settings ${channel.settingsPath}`;
  return {
    agent: agentCommand,
    receipt: {
      channelId: channel.channelId,
      settingsPath: channel.settingsPath,
      harness: CHANNEL_HARNESS_CLAUDE,
      agentCommand,
    },
  };
}

/**
 * 角色启动的解析结果：阶段通道之外，再带角色写的模型与推理强度。角色写了启动命令
 * 时带 command，启动点改走命令路线：gov 自己开终端执行命令，不把 agent 交给 Orca。
 */
export interface RoleLaunch extends StageAgentLaunch {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly command?: string | undefined;
}

/** 模型与推理强度的回执字段：没给时不带键，启动回执保持原有形状。 */
export function modelEffortFields(role: NormalizedAgentRole): { readonly model?: string; readonly effort?: string } {
  return {
    ...(role.model !== undefined ? { model: role.model } : {}),
    ...(role.effort !== undefined ? { effort: role.effort } : {}),
  };
}

/**
 * 安装名单查询的时限。查询只读，超时之后什么都没发生，所以超时抛 E_ORCA_CALL_FAILED，
 * 不抛表示「外部结果不确定」的 E_TIMEOUT。
 */
function withInstalledQueryTimeout<T>(query: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new GovError('E_ORCA_CALL_FAILED', `安装名单查询超时(agent installed, ${timeoutMs}ms)，没有启动任何 worker`));
    }, timeoutMs);
    query.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * 启动点共用的角色解析，在创建任何资源之前完成，任一步不满足都是确定失败，不换用
 * 别的 agent 或模型：
 * - 结构性规则（assertAgentRoleUsableInSpec）：登记时已经在解析阶段查过，这里是
 *   第二道防线，用的是同一个函数。
 * - 角色写了启动命令：只带回命令。命令路线不经过 Orca 启动 agent，所以不解析阶段
 *   通道，也不核对安装名单；命令起不起来由启动点等就绪来判。命令和通道并存已经
 *   在结构性规则里拒绝。
 * - 阶段通道：只给点和它并存的写法生效。有通道时真正启动的是通道的 harness，核对
 *   安装名单查的是它，不是整条 agent 命令字符串。通道生效时启动由通道决定，不带
 *   模型和推理强度。
 * - agent 必须在 Orca 已安装名单里。
 */
export async function resolveRoleLaunch(
  config: GovConfig,
  orca: OrcaPort,
  spec: TaskSpecAny,
  kind: AgentRoleKind,
  timeoutMs: number,
): Promise<RoleLaunch> {
  assertAgentRoleUsableInSpec(spec, kind);
  const role = normalizeAgentRole(spec.agentPolicy, kind);
  if (role.command !== undefined) {
    return { agent: role.agent, receipt: undefined, command: role.command };
  }
  const stageLaunch = resolveStageAgentLaunch(config, role.agent, roleChannelId(spec, kind));
  const { raw } = await withInstalledQueryTimeout(orca.agentInstalled(), timeoutMs);
  const launchedAgent = stageLaunch.receipt?.harness ?? stageLaunch.agent;
  if (!raw.agents.some((agent) => agent.id === launchedAgent)) {
    throw new GovError(
      'E_AGENT_NOT_INSTALLED',
      `${ROLE_LABEL[kind]}的 agent 不在 Orca 已安装名单里，拒绝启动: ${launchedAgent}（已安装: ${raw.agents.map((agent) => agent.id).join(', ') || '无'}）`,
    );
  }
  return {
    agent: stageLaunch.agent,
    receipt: stageLaunch.receipt,
    ...(stageLaunch.receipt === undefined ? modelEffortFields(role) : {}),
  };
}
