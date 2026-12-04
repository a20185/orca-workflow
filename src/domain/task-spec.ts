import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { GovConfig } from '../config.ts';
import { acceptanceCriterionSchema } from './acceptance.ts';
import { formatZodIssues, GovError } from './errors.ts';

const nonEmptyText = z.string().min(1);
const gtTaskId = nonEmptyText.regex(/^gt-.+$/);
const baseCommitId = nonEmptyText.regex(/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/);

// P1.1 起供 workflow-spec.ts（TaskSpec v2）复用：v1 schema 仍是工程任务书的
// 唯一真源，v2 只引用这些原语，不在别处重复定义口径。
export { nonEmptyText, gtTaskId, baseCommitId };

/**
 * 目标为 kind 判别联合：top-level 必填 bookmark、出现 parentClaimId 即拒；
 * parent-claim 必填 gt- 前缀的 parentClaimId、出现 bookmark 即拒。分支内
 * 其余键由 strict 直接拒收；bookmark 是否属于 repo.targets 由 parseTaskSpec
 * 结合配置校验。
 */
export const taskTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('top-level'),
    bookmark: nonEmptyText,
  }),
  z.strictObject({
    kind: z.literal('parent-claim'),
    parentClaimId: gtTaskId,
  }),
]);

/** agent、model、effort 的取值：至少含一个非空白字符。原样使用，不裁剪。 */
const nonBlankText = z.string().refine((text) => /\S/.test(text), { message: '必须含非空白字符' });

/**
 * 启动命令的取值：一行，至少含一个非空白字符。换行在登记时就拒绝，和适配层一致：Orca 把命令
 * 敲进一个新开的登录 shell，换行等于按回车，第一行之后的内容会被当成后续输入敲进正在启动的
 * agent。只靠适配层拦的话，含换行的命令要到认领时建好工作区和容器之后才失败。
 */
const singleLineText = nonBlankText.refine((text) => !/[\r\n]/.test(text), { message: '启动命令必须写成一行，不能含换行' });

/**
 * 启动命令路线只接 Claude Code：等就绪时读的是它的界面，别的 agent 没有验证过。
 */
export const COMMAND_ROLE_HARNESS = 'claude';

/**
 * 角色写法（执行者、评审者共用）。字符串只有 agent 名；对象可以再带模型和推理
 * 强度，或者带一条启动命令 command。解析结果原样保留写法、不在这里补默认值：
 * 已登记任务书的 specHash 由解析结果算出并和 tasks 行比对，补了默认值旧任务就读
 * 不回来。agent 是否已安装不在这里查，由启动点在创建资源之前查。
 */
const agentRoleObjectSchema = z
  .strictObject({
    agent: nonBlankText,
    model: nonBlankText.optional(),
    effort: nonBlankText.optional(),
    command: singleLineText.optional(),
  })
  .superRefine((role, ctx) => {
    if (role.command !== undefined) {
      // 模型和强度写在命令里；就绪判断只认 Claude Code 的界面，所以 agent 只能是它。
      if (role.model !== undefined) {
        ctx.addIssue({ code: 'custom', message: '写了 command 就不能再写 model，模型写进命令里', path: ['command'] });
      }
      if (role.effort !== undefined) {
        ctx.addIssue({ code: 'custom', message: '写了 command 就不能再写 effort，强度写进命令里', path: ['command'] });
      }
      if (role.agent !== COMMAND_ROLE_HARNESS) {
        ctx.addIssue({ code: 'custom', message: `写了 command 时 agent 只能写 ${COMMAND_ROLE_HARNESS}`, path: ['agent'] });
      }
      return;
    }
    if (role.effort !== undefined && role.model === undefined) {
      ctx.addIssue({ code: 'custom', message: 'effort 只有在给了 model 时才能给', path: ['effort'] });
    }
  });

// 联合默认只报 Invalid input：键名写错（比如 agnet）时看不出原因，所以给一句说明。
const agentRoleSchema = z.union([nonBlankText, agentRoleObjectSchema], {
  error: '角色要写成 agent 名（字符串），或者 { agent, model?, effort? } 对象',
});

export const agentPolicySchema = z.strictObject({
  executor: agentRoleSchema.optional(),
  reviewer: agentRoleSchema.optional(),
});

type AgentRole = z.infer<typeof agentRoleSchema>;
type AgentPolicy = z.infer<typeof agentPolicySchema>;
export type AgentRoleKind = 'executor' | 'reviewer';
export const AGENT_ROLE_KINDS: readonly AgentRoleKind[] = ['executor', 'reviewer'];

/** 任务书里没写的角色用的 agent。 */
const DEFAULT_ROLE_AGENTS: Readonly<Record<AgentRoleKind, string>> = { executor: 'omp', reviewer: 'claude' };
export const ROLE_LABEL: Readonly<Record<AgentRoleKind, string>> = { executor: '执行者', reviewer: '评审者' };

/** 每个角色对应的阶段名：任务书在 stageChannels 里用它给这个角色的启动配通道。 */
export const ROLE_STAGE: Readonly<Record<AgentRoleKind, string>> = { executor: 'executor', reviewer: 'reviewer' };

/**
 * 角色对应阶段声明了通道时，仍然照旧放行的 agent 名。改动前任务书只能写这三个值，
 * 已登记的任务书也只出现过它们；为它们保留「通道生效，点名的 agent 不参与启动」的
 * 原有行为。
 */
export const CHANNEL_COMPATIBLE_AGENTS: readonly string[] = ['opencode', 'claude', 'codex'];

/**
 * 归一化后的角色：启动时实际交给 Orca 的 agent、模型和推理强度；写了启动命令的
 * 角色带 command，这时 model 和 effort 一定没有。
 */
export interface NormalizedAgentRole {
  readonly agent: string;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly command?: string | undefined;
}

/**
 * 归一化一个角色：字符串、对象、没写三种情况都返回 { agent, model?, effort?, command? }。
 * 没写的角色用默认值（执行者 omp，评审者 claude）；没给的 model/effort/command 不带键。
 */
export function normalizeAgentRole(policy: AgentPolicy | undefined, kind: AgentRoleKind): NormalizedAgentRole {
  const role = policy?.[kind];
  if (role === undefined) {
    return { agent: DEFAULT_ROLE_AGENTS[kind] };
  }
  if (typeof role === 'string') {
    return { agent: role };
  }
  return {
    agent: role.agent,
    ...(role.model !== undefined ? { model: role.model } : {}),
    ...(role.effort !== undefined ? { effort: role.effort } : {}),
    ...(role.command !== undefined ? { command: role.command } : {}),
  };
}

/** 角色对应阶段里声明的一个通道。 */
export interface RoleStageChannel {
  readonly stage: string;
  readonly channelId: string;
}

/** 角色所处的位置：是不是工程任务，以及它对应阶段里声明了通道的那些。 */
export interface AgentRoleContext {
  /** 工程任务。研究和实验任务的采集、运行两处启动还不支持给角色配置。 */
  readonly engineering: boolean;
  /** 这个角色对应阶段里声明了通道的那些，按阶段顺序排列；一个都没有就是空数组。 */
  readonly channels: readonly RoleStageChannel[];
}

/** 错误信息里对通道的两种说法：声明了什么，以及要删掉什么。 */
function describeChannels(channels: readonly RoleStageChannel[]): { declared: string; remove: string } {
  const [first] = channels;
  if (channels.length === 1 && first !== undefined) {
    return {
      declared: `阶段 ${first.stage} 声明了通道 ${first.channelId}`,
      remove: `删掉 ${first.stage} 阶段的通道`,
    };
  }
  const stages = channels.map((channel) => channel.stage).join('、');
  return {
    declared: `阶段 ${stages} 声明了通道(${channels.map((channel) => `${channel.stage} 是 ${channel.channelId}`).join('，')})`,
    remove: `删掉 ${stages} 这些阶段的通道`,
  };
}

/**
 * 角色的结构性规则。任务书登记后不能改，登记时就看得出的问题不等启动时才拒，
 * 所以解析阶段调用它；启动点用同一个函数再查一次，两处语义不会分叉。
 * - 研究和实验任务还不支持给角色指定模型和推理强度（E_SPEC_INVALID），也不支持
 *   指定启动命令：这两类任务的启动不接命令路线。
 * - 角色对应阶段声明了通道时，角色不能再写模型或强度，也不能写启动命令；点名的
 *   agent 也必须是 opencode、claude、codex 之一，没写角色同样不行
 *   （E_ROLE_CHANNEL_CONFLICT）：通道生效时启动的是通道自己的 agent，其余内容都
 *   不起作用，命令也不生效。
 *
 * 哪些阶段算角色的对应阶段由调用方决定，见 workflow-spec.ts 的 roleStageChannels。
 */
export function assertAgentRoleUsable(kind: AgentRoleKind, role: AgentRole | undefined, context: AgentRoleContext): void {
  const compatible = CHANNEL_COMPATIBLE_AGENTS.join('、');
  if (typeof role === 'object') {
    const written = (['model', 'effort'] as const).filter((field) => role[field] !== undefined).join('、');
    if (written.length > 0 && !context.engineering) {
      throw new GovError(
        'E_SPEC_INVALID',
        `研究和实验任务还不支持给${ROLE_LABEL[kind]}指定模型和推理强度（agentPolicy.${kind} 写了 ${written}）：去掉它们，只写 agent`,
      );
    }
    if (written.length > 0 && context.channels.length > 0) {
      const { declared, remove } = describeChannels(context.channels);
      throw new GovError(
        'E_ROLE_CHANNEL_CONFLICT',
        `${declared}，${ROLE_LABEL[kind]}角色又写了 ${written}。通道生效时启动的是通道自己的 agent，这里写的模型和强度不起作用：通道和 agent 对象只能选一种。要用这个模型和强度，${remove}；要用通道，把 ${kind} 写成 ${compatible} 之一，不带 model 和 effort`,
      );
    }
    if (role.command !== undefined && !context.engineering) {
      throw new GovError(
        'E_SPEC_INVALID',
        `研究和实验任务还不支持给${ROLE_LABEL[kind]}指定启动命令（agentPolicy.${kind} 写了 command）：去掉它，只写 agent`,
      );
    }
    if (role.command !== undefined && context.channels.length > 0) {
      const { declared, remove } = describeChannels(context.channels);
      throw new GovError(
        'E_ROLE_CHANNEL_CONFLICT',
        `${declared}，${ROLE_LABEL[kind]}角色又写了 command。通道生效时启动的是通道自己的 agent，这里写的命令不起作用：通道和启动命令只能选一种。要用这条命令，${remove}；要用通道，把 ${kind} 写成 ${compatible} 之一，不带 command`,
      );
    }
  }
  if (context.channels.length === 0) {
    return;
  }
  const { declared, remove } = describeChannels(context.channels);
  if (role === undefined) {
    throw new GovError(
      'E_ROLE_CHANNEL_CONFLICT',
      `${declared}，任务书没有写${ROLE_LABEL[kind]}。通道生效时启动的是通道自己的 agent，默认的 ${DEFAULT_ROLE_AGENTS[kind]} 不起作用：要用通道，把 ${kind} 写成 ${compatible} 之一；要用默认的 ${DEFAULT_ROLE_AGENTS[kind]}，${remove}`,
    );
  }
  const namedAgent = typeof role === 'string' ? role : role.agent;
  if (!CHANNEL_COMPATIBLE_AGENTS.includes(namedAgent)) {
    throw new GovError(
      'E_ROLE_CHANNEL_CONFLICT',
      `${declared}，${ROLE_LABEL[kind]}点名的是 ${namedAgent}。通道生效时启动的是通道自己的 agent，${namedAgent} 不起作用：要用 ${namedAgent}，${remove}；要用通道，把 ${kind} 写成 ${compatible} 之一`,
    );
  }
}

export const taskSpecSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: gtTaskId,
  problem: nonEmptyText,
  inScope: z.array(nonEmptyText).min(1),
  outOfScope: z.array(nonEmptyText).min(1),
  nonGoals: z.array(nonEmptyText).min(1),
  ownedPaths: z.array(nonEmptyText).min(1),
  repoId: nonEmptyText,
  target: taskTargetSchema,
  baseCommitId,
  acceptanceCriteria: z.array(acceptanceCriterionSchema).min(1),
  parentTaskId: gtTaskId.optional(),
  supersedesTaskId: gtTaskId.optional(),
  agentPolicy: agentPolicySchema.optional(),
  budget: z.strictObject({
    maxReviewRounds: z.number().int().min(1),
    maxWallSeconds: z.number().int().min(60),
    maxEvidenceBytes: z.number().int().min(1024),
  }),
});

export type TaskTarget = z.infer<typeof taskTargetSchema>;
export type TaskSpec = z.infer<typeof taskSpecSchema>;

/**
 * 仓库相对路径：非空、不以 / 开头、无 `..` 段、无空段（拒绝 `a/`、`a//b`）。
 * ownedPaths 与 artifact 验收标准 path 共用同一口径，禁止逃逸到宿主任意路径。
 */
export function isRepoRelativePath(p: string): boolean {
  if (p.length === 0 || p.startsWith('/')) {
    return false;
  }
  return p.split('/').every((segment) => segment.length > 0 && segment !== '..');
}

/**
 * 解析并校验任务书。结构/格式问题（含 target 各分支的字段配置）抛
 * E_SPEC_INVALID；跨字段约束使用各自的专属错误码，供上游按码分诊：路径逃逸
 * E_PATH_OUT_OF_SCOPE、仓库未配置 E_REPO_NOT_CONFIGURED、bookmark 不属于
 * repo.targets 时 E_TARGET_INVALID、criterionId 重复 E_CRITERIA_INVALID。
 * repoId/target 的校验依赖调用方传入的 GovConfig。
 */
export function parseTaskSpec(input: unknown, config: GovConfig): TaskSpec {
  const parsed = taskSpecSchema.safeParse(input);
  if (!parsed.success) {
    throw new GovError('E_SPEC_INVALID', `任务书校验失败: ${formatZodIssues(parsed.error)}`);
  }
  const spec = parsed.data;

  for (const p of spec.ownedPaths) {
    if (!isRepoRelativePath(p)) {
      throw new GovError('E_PATH_OUT_OF_SCOPE', `ownedPaths 含非仓库相对路径: ${p}`);
    }
  }
  for (const criterion of spec.acceptanceCriteria) {
    if (criterion.type === 'artifact' && !isRepoRelativePath(criterion.config.path)) {
      throw new GovError(
        'E_PATH_OUT_OF_SCOPE',
        `artifact 验收标准 path 非仓库相对路径: ${criterion.config.path}`,
      );
    }
  }

  const repo = config.repos.find((r) => r.repoId === spec.repoId);
  if (!repo) {
    throw new GovError('E_REPO_NOT_CONFIGURED', `repoId 未在 GovConfig.repos 中配置: ${spec.repoId}`);
  }

  if (spec.target.kind === 'top-level' && !repo.targets.includes(spec.target.bookmark)) {
    throw new GovError(
      'E_TARGET_INVALID',
      `top-level bookmark 不在 repo.targets 中: ${spec.target.bookmark}`,
    );
  }

  const seenCriterionIds = new Set<string>();
  for (const criterion of spec.acceptanceCriteria) {
    if (seenCriterionIds.has(criterion.criterionId)) {
      throw new GovError('E_CRITERIA_INVALID', `criterionId 重复: ${criterion.criterionId}`);
    }
    seenCriterionIds.add(criterion.criterionId);
  }

  // v1 没有通道字段，也一定是工程任务，角色规则在这里不会触发；调用它只为了让 v1
  // 和 v2 的登记走同一个函数。
  for (const kind of AGENT_ROLE_KINDS) {
    assertAgentRoleUsable(kind, spec.agentPolicy?.[kind], { engineering: true, channels: [] });
  }

  return spec;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      sorted[key] = sortKeysDeep(source[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * 任务书规范化：递归键排序后的稳定 JSON 与其 sha256（specHash）。
 * specHash 是内容的确定性指纹，与原始键序无关，用于幂等比对与缓存键。
 * P1.1 起对 v1/v2 任务书同构适用（只做键序归一，不读字段）。
 */
export function normalizeTaskSpec<T extends object>(spec: T): { canonical: string; specHash: string } {
  const canonical = JSON.stringify(sortKeysDeep(spec));
  const specHash = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return { canonical, specHash };
}
