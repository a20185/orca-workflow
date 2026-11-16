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
 */
import { existsSync, statSync } from 'node:fs';
import type { GovConfig } from '../config.ts';
import { GovError } from '../domain/errors.ts';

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
