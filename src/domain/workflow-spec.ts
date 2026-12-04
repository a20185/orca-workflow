/**
 * TaskSpec v2（P1.1）：按 workType 分型的任务书与 v1→v2 读取分支。
 *
 * - v1 schema（task-spec.ts）保持逐字不变，是工程任务书的唯一真源；本模块在其
 *   之上定义 v2 判别联合（workType: research/experiment/engineering）。
 * - 「迁移」是读取分支而非数据改写：declared 事件是不可变真源，v1 载荷按工程
 *   语义继续处理（workTypeOf → 'engineering'），不凭空推断 v1 旧任务的
 *   riskLevel/complexity；只有显式声明 schemaVersion:2 时才要求这些字段。
 * - riskLevel 只属 v2 engineering（覆盖 complexity、决定工程评审路径——评审门
 *   本任务不落，见 P2.3）；research/experiment 分支不带该字段，也不按它决定
 *   业务终态。agentPolicy 与 v1 共用同一个 schema（task-spec.ts）：每个角色写
 *   agent 名，或写成带模型与推理强度的对象，也可以不写；模型通道仍只经
 *   stageChannels 引用配置通道。
 * - research/experiment 不要求 baseCommitId/bookmark/repoId（不创建代码工作区），
 *   以 runRoot（临时执行目录，销毁清理）与 artifactRoot（交付目录，只登记保留）
 *   承载资源语义。
 */
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { GovConfig } from '../config.ts';
import { acceptanceCriterionSchema } from './acceptance.ts';
import { formatZodIssues, GovError } from './errors.ts';
import {
  agentPolicySchema,
  AGENT_ROLE_KINDS,
  assertAgentRoleUsable,
  baseCommitId,
  gtTaskId,
  isRepoRelativePath,
  nonEmptyText,
  parseTaskSpec,
  ROLE_STAGE,
  taskTargetSchema,
  type AgentRoleKind,
  type RoleStageChannel,
  type TaskSpec,
} from './task-spec.ts';

export const WORK_TYPES = ['research', 'experiment', 'engineering'] as const;
export type WorkType = (typeof WORK_TYPES)[number];

export const COMPLEXITY_LEVELS = ['simple', 'medium', 'complex'] as const;
export type Complexity = (typeof COMPLEXITY_LEVELS)[number];

export const RISK_LEVELS = ['low', 'medium', 'high'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

/** 通道引用与阶段名的统一形状：slug，杜绝夹带路径、URL 或凭据形态的值。 */
const CHANNEL_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** stage → channelId。键值形状在 parse 阶段统一校验（错误码集中为 E_CHANNEL_NOT_CONFIGURED）。 */
const stageChannelsSchema = z.record(z.string().min(1), z.string());

const parentRefsSchema = {
  parentTaskId: gtTaskId.optional(),
  supersedesTaskId: gtTaskId.optional(),
} as const;

// ---------------------------------------------------------------------------
// 按类型的预算（P1.1 口径）：字段进 schema，派发前扣减/拒绝由服务层执行。
// engineering 不新增字段，与 v1 兼容语义逐字一致。
// ---------------------------------------------------------------------------

export const engineeringBudgetSchema = z.strictObject({
  maxReviewRounds: z.number().int().min(1),
  maxWallSeconds: z.number().int().min(60),
  maxEvidenceBytes: z.number().int().min(1024),
});

export const researchBudgetSchema = z.strictObject({
  maxSources: z.number().int().min(1),
  maxSourceBytes: z.number().int().min(1024),
  maxWallSeconds: z.number().int().min(60),
});

export const experimentBudgetSchema = z.strictObject({
  maxRuns: z.number().int().min(1),
  maxConcurrentRuns: z.number().int().min(1),
  maxRunSeconds: z.number().int().min(60),
  maxWallSeconds: z.number().int().min(60),
  maxEvidenceBytes: z.number().int().min(1024),
});

// ---------------------------------------------------------------------------
// runRoot / artifactRoot：绝对宿主路径。
// ---------------------------------------------------------------------------

const hostRootSchema = z
  .string()
  .min(2)
  .refine((p) => p.startsWith('/'), { message: '必须是绝对路径' });

/**
 * 惯用临时位置全集（artifactRoot 持久性否决专用）：os.tmpdir() 及其 realpath，
 * 加上 UNIX 兼容 /tmp 的字面与 realpath 两种写法（macOS /tmp → /private/tmp
 * 符号链接归一）。只以「路径以某前缀开头」判定，不要求目录已存在。
 *
 * 注意：本集合只供 isWithinTempArea（否决面——交付目录落在任何惯用临时位置
 * 都视为不持久）；放行面（runRoot/删除守卫）不得使用，见 tempAreaRootAliases。
 */
export function tempAreaPrefixes(): string[] {
  const prefixes = new Set<string>();
  try {
    prefixes.add(resolve(tmpdir()));
    prefixes.add(realpathSync(tmpdir()));
  } catch {
    // tmpdir 不可解析（异常环境）：跳过，/tmp 分支兜底。
  }
  try {
    prefixes.add('/tmp');
    prefixes.add(realpathSync('/tmp'));
  } catch {
    // 非 UNIX 布局：无 /tmp。
  }
  return [...prefixes];
}

/**
 * 临时区根（单一放行根，codex-loop iter3）：本进程的临时区根只有 TMPDIR
 * （os.tmpdir()）声明的那个目录。返回值是**同一目录**的两种拼写（resolve 字面
 * 形与 realpath 形——macOS /var → /private/var、/tmp → /private/tmp 符号链接
 * 归一），仅用于路径拼写归一，不是多个放行根。
 *
 * iter1/iter2 的缺陷源：tempAreaPrefixes 把 /tmp 字面值与 TMPDIR 并列为候选、
 * 任一前缀匹配即放行——TMPDIR=/tmp/shared 时 /tmp/gov-run-1（在真实临时区
 * 之外）经 /tmp 前缀获准进入三处删除守卫；TMPDIR=/tmp/shared/nested 时祖先
 * /tmp/shared 同样获准。配置（GovConfig）不声明临时区根，环境推导只用于确定
 * 「哪个目录是根」，不做多重放行。
 */
export function tempAreaRootAliases(): string[] {
  const aliases = new Set<string>();
  const configured = tmpdir();
  aliases.add(resolve(configured));
  try {
    aliases.add(realpathSync(configured));
  } catch {
    // tmpdir 不存在或不可解析（异常环境）：仅以字面拼写判定。
  }
  return [...aliases];
}

/** artifactRoot 否决面：落在任何惯用临时位置（含未选为根的 /tmp）都视为不持久。 */
export function isWithinTempArea(hostPath: string): boolean {
  const p = resolve(hostPath);
  return tempAreaPrefixes().some((prefix) => p === prefix || p.startsWith(`${prefix}/`));
}

/**
 * runRoot 专用（严格子目录）：必须是临时区根（TMPDIR，见 tempAreaRootAliases）
 * **下**的子目录——等于根本身的任一拼写（resolve 形/realpath 形）都为假。
 * runRoot 会被认领回滚与终态清理递归删除，落在根上等于把整个临时区交给
 * rmSync（codex-loop iter1 BLOCKING：此前「在前缀内或等于前缀」都放行）。
 * 删除守卫（validateResourceRoots/workspaces/cleanup）同用本单一根口径
 * （codex-loop iter3：多前缀任一匹配放行正式废止）。
 */
export function isInsideTempArea(hostPath: string): boolean {
  const aliases = tempAreaRootAliases();
  const p = resolve(hostPath);
  if (aliases.some((alias) => p === alias)) {
    return false;
  }
  return aliases.some((alias) => p.startsWith(`${alias}/`));
}

/** 结构性路径校验：绝对、无 .. 段、无空段（首个 / 产生的空前缀除外）、不以 / 结尾、不是根。 */
function isNormalizedAbsolutePath(p: string): boolean {
  if (!p.startsWith('/') || p === '/' || p.endsWith('/')) {
    return false;
  }
  return p.split('/').slice(1).every((segment) => segment.length > 0 && segment !== '..');
}

/**
 * runRoot/artifactRoot 交叉校验：
 * - runRoot 必须在临时区（它是可销毁目录，越界即拒，防清理误删宿主数据）；
 * - artifactRoot 必须不在临时区（交付目录不应随系统临时清理消失）；
 * - 两者不得互相嵌套（销毁 runRoot 不得波及交付物）。
 */
function validateResourceRoots(runRoot: string, artifactRoot: string): void {
  for (const [label, value] of [
    ['runRoot', runRoot],
    ['artifactRoot', artifactRoot],
  ] as const) {
    if (!isNormalizedAbsolutePath(value)) {
      throw new GovError('E_PATH_OUT_OF_SCOPE', `${label} 必须是规范绝对路径(无 .. 段/尾斜杠): ${value}`);
    }
  }
  if (!isInsideTempArea(runRoot)) {
    throw new GovError(
      'E_PATH_OUT_OF_SCOPE',
      `runRoot 必须是系统临时区下的子目录(不得等于临时区根): ${runRoot}`,
    );
  }
  if (isWithinTempArea(artifactRoot)) {
    throw new GovError('E_PATH_OUT_OF_SCOPE', `artifactRoot 不得位于系统临时区(交付目录须持久): ${artifactRoot}`);
  }
  const a = resolve(runRoot);
  const b = resolve(artifactRoot);
  if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
    throw new GovError('E_PATH_OUT_OF_SCOPE', `runRoot 与 artifactRoot 不得相同或互相嵌套: ${runRoot} / ${artifactRoot}`);
  }
}

// ---------------------------------------------------------------------------
// v2 判别联合（workType 分型）
// ---------------------------------------------------------------------------

export const engineeringSpecSchema = z.strictObject({
  schemaVersion: z.literal(2),
  taskId: gtTaskId,
  problem: nonEmptyText,
  inScope: z.array(nonEmptyText).min(1),
  outOfScope: z.array(nonEmptyText).min(1),
  nonGoals: z.array(nonEmptyText).min(1),
  workType: z.literal('engineering'),
  complexity: z.enum(COMPLEXITY_LEVELS),
  stageChannels: stageChannelsSchema,
  /** engineering 专用；缺失或未知值在 parse 阶段以 E_RISK_LEVEL_INVALID 拒绝。 */
  riskLevel: z.string().optional(),
  ownedPaths: z.array(nonEmptyText).min(1),
  repoId: nonEmptyText,
  target: taskTargetSchema,
  baseCommitId,
  acceptanceCriteria: z.array(acceptanceCriterionSchema).min(1),
  agentPolicy: agentPolicySchema.optional(),
  budget: engineeringBudgetSchema,
  ...parentRefsSchema,
});

export const researchSpecSchema = z.strictObject({
  schemaVersion: z.literal(2),
  taskId: gtTaskId,
  problem: nonEmptyText,
  inScope: z.array(nonEmptyText).min(1),
  outOfScope: z.array(nonEmptyText).min(1),
  nonGoals: z.array(nonEmptyText).min(1),
  workType: z.literal('research'),
  complexity: z.enum(COMPLEXITY_LEVELS),
  stageChannels: stageChannelsSchema,
  /** 来源范围（研究）：缺失即拒——没有范围的研究无法界定预算与证据面。 */
  sourceScope: z.array(nonEmptyText).min(1),
  runRoot: hostRootSchema,
  artifactRoot: hostRootSchema,
  agentPolicy: agentPolicySchema.optional(),
  budget: researchBudgetSchema,
  ...parentRefsSchema,
});

export const experimentSpecSchema = z.strictObject({
  schemaVersion: z.literal(2),
  taskId: gtTaskId,
  problem: nonEmptyText,
  inScope: z.array(nonEmptyText).min(1),
  outOfScope: z.array(nonEmptyText).min(1),
  nonGoals: z.array(nonEmptyText).min(1),
  workType: z.literal('experiment'),
  complexity: z.enum(COMPLEXITY_LEVELS),
  stageChannels: stageChannelsSchema,
  /** 对照基线与指标（实验）：两者缺失即拒——对照实验没有基线/指标不成实验。 */
  baseline: nonEmptyText,
  metrics: z.array(nonEmptyText).min(1),
  runRoot: hostRootSchema,
  artifactRoot: hostRootSchema,
  agentPolicy: agentPolicySchema.optional(),
  budget: experimentBudgetSchema,
  ...parentRefsSchema,
});

export const workflowSpecSchema = z.discriminatedUnion('workType', [
  engineeringSpecSchema,
  researchSpecSchema,
  experimentSpecSchema,
]);

export type EngineeringSpec = z.infer<typeof engineeringSpecSchema>;
export type ResearchSpec = z.infer<typeof researchSpecSchema>;
export type ExperimentSpec = z.infer<typeof experimentSpecSchema>;
export type WorkflowSpec = EngineeringSpec | ResearchSpec | ExperimentSpec;

/** v2 非工程分型的公共读取面（claims 清理与预算路径使用）。 */
export type RunOrientedSpec = ResearchSpec | ExperimentSpec;

/**
 * 解析并校验 v2 任务书。结构问题抛 E_SPEC_INVALID；跨字段/引用问题用专属码：
 * riskLevel 缺失或未知 E_RISK_LEVEL_INVALID；stageChannels 形状（疑似路径/凭据）
 * 或引用未配置通道 E_CHANNEL_NOT_CONFIGURED；角色与它对应阶段的通道冲突
 * E_ROLE_CHANNEL_CONFLICT（规则见 task-spec.ts 的 assertAgentRoleUsable）；
 * 路径越界 E_PATH_OUT_OF_SCOPE；repoId/target/criteria 沿用 v1 同名码。
 */
export function parseWorkflowSpec(input: unknown, config: GovConfig): WorkflowSpec {
  const parsed = workflowSpecSchema.safeParse(input);
  if (!parsed.success) {
    throw new GovError('E_SPEC_INVALID', `v2 任务书校验失败: ${formatZodIssues(parsed.error)}`);
  }
  const spec = parsed.data;

  // stageChannels：先形状（slug），后引用（必须在配置通道内）。
  const configured = new Set((config.channels ?? []).map((channel) => channel.channelId));
  for (const [stage, ref] of Object.entries(spec.stageChannels)) {
    if (!CHANNEL_REF_PATTERN.test(stage) || !CHANNEL_REF_PATTERN.test(ref)) {
      throw new GovError(
        'E_CHANNEL_NOT_CONFIGURED',
        `stageChannels 条目只接受通道引用形状(阶段 ${stage}): ${ref}（不得携带路径、URL 或凭据）`,
      );
    }
    if (!configured.has(ref)) {
      throw new GovError(
        'E_CHANNEL_NOT_CONFIGURED',
        `stageChannels 引用未配置通道(阶段 ${stage}): ${ref}（已配置: ${[...configured].join(', ') || '无'}）`,
      );
    }
  }

  if (spec.workType === 'engineering') {
    if (spec.riskLevel === undefined || !(RISK_LEVELS as readonly string[]).includes(spec.riskLevel)) {
      throw new GovError(
        'E_RISK_LEVEL_INVALID',
        `v2 engineering 必须显式提供 riskLevel(${RISK_LEVELS.join('/')}), 不得从旧任务推断: ${spec.riskLevel ?? '(缺失)'}`,
      );
    }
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
  } else {
    validateResourceRoots(spec.runRoot, spec.artifactRoot);
  }

  // 角色的结构性规则在登记时拒绝：任务书登记后不能改，不能等到启动时才发现。
  for (const kind of AGENT_ROLE_KINDS) {
    assertAgentRoleUsableInSpec(spec, kind);
  }

  return spec;
}

// ---------------------------------------------------------------------------
// v1/v2 统一读取分支（「迁移」）：declared 载荷按 schemaVersion 分发。
// ---------------------------------------------------------------------------

export type TaskSpecAny = TaskSpec | WorkflowSpec;

export function parseTaskSpecAny(input: unknown, config: GovConfig): TaskSpecAny {
  const version = (input as { schemaVersion?: unknown } | null | undefined)?.schemaVersion;
  if (version === 1) {
    return parseTaskSpec(input, config);
  }
  if (version === 2) {
    return parseWorkflowSpec(input, config);
  }
  throw new GovError('E_SPEC_INVALID', `任务书 schemaVersion 必须是 1 或 2: ${String(version)}`);
}

/** v1 载荷继续按工程语义处理——这是 v1→v2 迁移的读取分支，不做数据改写。 */
export function workTypeOf(spec: TaskSpecAny): WorkType {
  return spec.schemaVersion === 1 ? 'engineering' : spec.workType;
}

/**
 * 读某个角色的 agent、又应用自己阶段通道的启动点所在的阶段。通道生效时 agent 会被换成
 * 通道自己的，所以这些阶段都算这个角色的对应阶段：
 * - 执行者：认领、续跑、换发读 executor 阶段。研究任务的采集启动读的也是执行者
 *   角色，应用的是 collector 通道；实验任务的运行启动读的也是执行者角色，应用的是
 *   runner 通道。
 * - 评审者：只有建评审会话这一处，读 reviewer 阶段，并且只在工程任务里发生。
 * 实验任务的 judge 阶段不启动读执行者角色的 worker，不算。
 */
const ROLE_STAGES: Readonly<Record<WorkType, Readonly<Record<AgentRoleKind, readonly string[]>>>> = {
  engineering: { executor: ['executor'], reviewer: ['reviewer'] },
  research: { executor: ['executor', 'collector'], reviewer: [] },
  experiment: { executor: ['executor', 'runner'], reviewer: [] },
};

/** 这个角色对应阶段里声明了通道的那些，按阶段顺序；v1 没有通道字段。 */
export function roleStageChannels(spec: TaskSpecAny, kind: AgentRoleKind): RoleStageChannel[] {
  if (spec.schemaVersion !== 2) {
    return [];
  }
  const channels: RoleStageChannel[] = [];
  for (const stage of ROLE_STAGES[spec.workType][kind]) {
    const channelId = spec.stageChannels[stage];
    if (channelId !== undefined) {
      channels.push({ stage, channelId });
    }
  }
  return channels;
}

/**
 * 认领、续跑、换发和建评审会话这四处启动点解析通道时读的阶段，即 executor 或
 * reviewer。采集和运行两处启动各自读 collector、runner，不经这里。
 */
export function roleChannelId(spec: TaskSpecAny, kind: AgentRoleKind): string | undefined {
  if (spec.schemaVersion !== 2 || (kind === 'reviewer' && spec.workType !== 'engineering')) {
    return undefined;
  }
  return spec.stageChannels[ROLE_STAGE[kind]];
}

/**
 * 对任务书里的一个角色查结构性规则（assertAgentRoleUsable）。解析阶段对两个角色
 * 各查一次；启动点对要启动的那个角色再查一次，作为第二道防线。
 */
export function assertAgentRoleUsableInSpec(spec: TaskSpecAny, kind: AgentRoleKind): void {
  assertAgentRoleUsable(kind, spec.agentPolicy?.[kind], {
    engineering: workTypeOf(spec) === 'engineering',
    channels: roleStageChannels(spec, kind),
  });
}

/**
 * 工程视图：v1 原样返回；v2 engineering 投影为 v1 形状（字段同构，供 submit/
 * review/merge/rebase/recovery 等工程管线零改动复用）；research/experiment 拒绝
 * （这些管线的前提是代码工作区与工程基线）。
 */
export function asEngineeringSpec(spec: TaskSpecAny): TaskSpec {
  if (spec.schemaVersion === 1) {
    return spec;
  }
  if (spec.workType === 'engineering') {
    return {
      schemaVersion: 1,
      taskId: spec.taskId,
      problem: spec.problem,
      inScope: spec.inScope,
      outOfScope: spec.outOfScope,
      nonGoals: spec.nonGoals,
      ownedPaths: spec.ownedPaths,
      repoId: spec.repoId,
      target: spec.target,
      baseCommitId: spec.baseCommitId,
      acceptanceCriteria: spec.acceptanceCriteria,
      ...(spec.parentTaskId !== undefined ? { parentTaskId: spec.parentTaskId } : {}),
      ...(spec.supersedesTaskId !== undefined ? { supersedesTaskId: spec.supersedesTaskId } : {}),
      ...(spec.agentPolicy !== undefined ? { agentPolicy: spec.agentPolicy } : {}),
      budget: spec.budget,
    };
  }
  throw new GovError(
    'E_REQUEST_INVALID',
    `该路径只适用于工程任务书, 当前任务 workType=${spec.workType}: ${spec.taskId}`,
  );
}

/** research/experiment 读取面；工程任务书传入即拒（调用方先按 workTypeOf 分支）。 */
export function asRunOrientedSpec(spec: TaskSpecAny): RunOrientedSpec {
  if (spec.schemaVersion === 2 && spec.workType !== 'engineering') {
    return spec;
  }
  throw new GovError(
    'E_REQUEST_INVALID',
    `该路径只适用于 research/experiment 任务书: ${spec.taskId}`,
  );
}
