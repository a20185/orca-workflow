/**
 * T5.3 角色提示词装配与角色材料版本哈希（设计 §12）；P1.3 增设 v2 材料集。
 *
 * v1 四模板真源在仓库根 prompts/<role>.md（纯文本 + {{占位符}}，不含逻辑）；
 * v2 材料按 类型（workType profile）× 复杂度 划分在 prompts/v2/<profile>/
 * <role>-<complexity>.md，拥有独立版本标识与 manifest/hash，未知 profile
 * 失败关闭。两套清单互不参与对方的漂移守卫。本模块只做三件事：
 * - loadPromptTemplate / loadPromptTemplateV2：按角色（v2 另按 profile 与
 *   复杂度）读模板；
 * - renderPrompt / renderPromptV2：注入任务书原文、claimId/reviewId 绑定与
 *   预算停止条件；装配后不得残留任何 {{ 占位符（残留即模板与装配函数漂移，
 *   fail-closed 抛错，绝不产出半成品角色卡）；
 * - promptSetHash / promptSetV2Hash：目录清单（排序文件名）+ 各文件内容
 *   sha256 的汇总 sha256，claim 成功时随 prompt_set_hash 事件落库，作为该
 *   认领使用的角色材料指纹（v2 按 profile 记录 v2 指纹）。
 *
 * prompts/ 目录形状是契约的一部分：根目录恰好四个 <role>.md，多一个、少一个
 * 或出现陌生 .md 都抛错，防止模板集悄悄漂移而哈希无感；prompts/v2/ 恰好三个
 * profile 目录、每 profile 恰好 12 份 <role>-<complexity>.md，同口径守卫。
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AcceptanceCriterion } from '../domain/acceptance.ts';
import type { TaskSpec } from '../domain/task-spec.ts';
import type { WorkflowSpec } from '../domain/workflow-spec.ts';
import { COMPLEXITY_LEVELS, WORK_TYPES, type Complexity } from '../domain/workflow-spec.ts';

/** 角色提示词集版本（人工递增；内容指纹另由 promptSetHash 承担）。 */
export const PROMPT_SET_VERSION = '1';

/** v2 材料集版本（独立于 v1 递增；内容指纹由 promptSetV2Hash 承担）。 */
export const PROMPT_SET_V2_VERSION = '2';

/** 发角色卡的四个角色（operator 属宿主运维面，不经提示词驱动）。 */
export const PROMPT_ROLES = ['coordinator', 'executor', 'dev', 'reviewer'] as const;

export type PromptRole = (typeof PROMPT_ROLES)[number];

/** v2 材料 profile = TaskSpec v2 的 workType（按类型划分材料目录）。 */
export const PROMPT_PROFILES = WORK_TYPES;

export type PromptProfile = (typeof PROMPT_PROFILES)[number];

/** claim 成功时落 events 的提示词集指纹事件 type（自由 type，与 claim_* 事件同面）。 */
export const PROMPT_SET_HASH_EVENT_TYPE = 'prompt_set_hash';

const PROMPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'prompts');
const PROMPTS_V2_DIR = join(PROMPTS_DIR, 'v2');

export function loadPromptTemplate(role: PromptRole): string {
  return readFileSync(join(PROMPTS_DIR, `${role}.md`), 'utf8');
}

export interface PromptRenderContext {
  /** 认领绑定（executor 必填）。 */
  readonly claimId?: string | undefined;
  /** 评审绑定（reviewer 必填）。 */
  readonly reviewId?: string | undefined;
}

/** 各角色装配所需的最小绑定上下文；缺即抛错（不产出无绑定身份的角色卡）。 */
const REQUIRED_CONTEXT: Readonly<Record<PromptRole, readonly ('claimId' | 'reviewId')[]>> = {
  coordinator: [],
  executor: ['claimId'],
  dev: [],
  reviewer: ['reviewId'],
};

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 注入值里的 {{ 折叠为全角：任务书原文不得伪造占位符形态混过残留判定。 */
function sanitizeValue(value: string): string {
  return value.replaceAll('{{', '｛｛');
}

function describeCriterion(criterion: AcceptanceCriterion): string {
  if (criterion.type === 'command') {
    return `命令型：${criterion.config.command.join(' ')}（期望退出码 ${criterion.config.expectedExit}）`;
  }
  if (criterion.type === 'artifact') {
    return `产物型：${criterion.config.path}（${criterion.config.minBytes}–${criterion.config.maxBytes} 字节）`;
  }
  return `人工型：${criterion.config.description}`;
}

/** 任务书原文块：范围、非目标与验收标准逐字进入角色卡（共同段「非目标与范围」的真源）。 */
export function renderTaskSpecBlock(spec: TaskSpec): string {
  const lines: string[] = [
    '任务书原文（范围与非目标以此为准）：',
    `- 任务标识：${spec.taskId}`,
    `- 问题：${spec.problem}`,
    `- 范围内：${spec.inScope.join('；')}`,
    `- 范围外：${spec.outOfScope.join('；')}`,
    `- 非目标：${spec.nonGoals.join('；')}`,
    `- 归属路径（ownedPaths）：${spec.ownedPaths.join('；')}`,
    '- 验收标准：',
  ];
  for (const criterion of spec.acceptanceCriteria) {
    lines.push(`  - [${criterion.criterionId}] ${describeCriterion(criterion)}`);
  }
  return lines.join('\n');
}

/** 预算停止条件行（注入各角色「停止条件」段）。 */
export function renderBudgetLine(spec: TaskSpec): string {
  const budget = spec.budget;
  return `预算上限：评审轮数 ${budget.maxReviewRounds}；墙钟 ${budget.maxWallSeconds} 秒；证据 ${budget.maxEvidenceBytes} 字节。预算耗尽或明显不足以完成时停止推进并如实报告，不得为凑结论继续消耗。`;
}

export function renderPrompt(role: PromptRole, spec: TaskSpec, ctx: PromptRenderContext = {}): string {
  if (!(PROMPT_ROLES as readonly string[]).includes(role)) {
    throw new Error(`未知提示词角色: ${String(role)}`);
  }
  for (const key of REQUIRED_CONTEXT[role]) {
    const value = ctx[key];
    if (value === undefined || value.length === 0) {
      throw new Error(`角色 ${role} 的提示词装配缺少必填绑定: ${key}`);
    }
  }
  const vars: Readonly<Record<string, string>> = {
    PROMPT_SET_VERSION,
    TASK_ID: spec.taskId,
    TASK_SPEC: renderTaskSpecBlock(spec),
    BUDGET: renderBudgetLine(spec),
    CLAIM_ID: ctx.claimId ?? '（本角色不绑定认领）',
    REVIEW_ID: ctx.reviewId ?? '（本角色不绑定评审）',
  };
  let text = loadPromptTemplate(role);
  for (const [key, rawValue] of Object.entries(vars)) {
    text = text.split(`{{${key}}}`).join(sanitizeValue(rawValue));
  }
  if (text.includes('{{')) {
    throw new Error(`角色 ${role} 模板装配后仍有 {{ 占位符残留（模板与装配函数漂移）`);
  }
  return text;
}

/** 纯哈希：文件清单（名排序）+ 各文件内容 sha256 → 汇总 sha256。与 IO 无关，供确定性测试直接断言。 */
export function computePromptSetHash(files: ReadonlyMap<string, string>): string {
  const names = [...files.keys()].sort();
  const parts: string[] = [];
  for (const name of names) {
    const content = files.get(name);
    if (content === undefined) {
      throw new Error(`提示词集缺文件内容: ${name}`);
    }
    parts.push(`${name}:${sha256Hex(content)}`);
  }
  return sha256Hex(parts.join('\n'));
}

/** prompts/ 目录清单（恰好四模板；陌生 .md 或缺文件都抛错）。 */
export function promptSetManifest(): Map<string, string> {
  const expected = new Set<string>(PROMPT_ROLES.map((role) => `${role}.md`));
  const manifest = new Map<string, string>();
  for (const name of readdirSync(PROMPTS_DIR)) {
    if (!name.endsWith('.md')) {
      continue;
    }
    if (!expected.has(name)) {
      throw new Error(`prompts/ 含预期外的模板文件: ${name}`);
    }
    manifest.set(name, readFileSync(join(PROMPTS_DIR, name), 'utf8'));
  }
  for (const name of expected) {
    if (!manifest.has(name)) {
      throw new Error(`prompts/ 缺少模板文件: ${name}`);
    }
  }
  return manifest;
}

/** 当前角色材料指纹（claim 时随事件落库的值）。 */
export function promptSetHash(): string {
  return computePromptSetHash(promptSetManifest());
}

// ---------------------------------------------------------------------------
// v2 角色材料（P1.3）：prompts/v2/<profile>/<role>-<complexity>.md —— 按类型
// （workType profile）与复杂度划分，独立于 v1 根目录四模板的版本、清单与 hash。
// v1 行为逐字保持：根目录仍是恰好四个 <role>.md，v2/ 子目录不参与 v1 清单。
// ---------------------------------------------------------------------------

function isPromptProfile(value: string): value is PromptProfile {
  return (PROMPT_PROFILES as readonly string[]).includes(value);
}

function isComplexity(value: string): value is Complexity {
  return (COMPLEXITY_LEVELS as readonly string[]).includes(value);
}

/** v2 模板读取：未知 profile/角色/复杂度与文件缺失一律失败关闭，不回退 v1 或邻档。 */
export function loadPromptTemplateV2(profile: PromptProfile, role: PromptRole, complexity: Complexity): string {
  if (!isPromptProfile(profile)) {
    throw new Error(`未知 v2 材料 profile(失败关闭): ${String(profile)}`);
  }
  if (!(PROMPT_ROLES as readonly string[]).includes(role)) {
    throw new Error(`未知提示词角色: ${String(role)}`);
  }
  if (!isComplexity(complexity)) {
    throw new Error(`未知 v2 材料复杂度(失败关闭): ${String(complexity)}`);
  }
  const filePath = join(PROMPTS_V2_DIR, profile, `${role}-${complexity}.md`);
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    throw new Error(`v2 材料文件缺失(失败关闭): ${filePath}`);
  }
}

/**
 * v2 材料清单：prompts/v2/ 顶层恰好三个 profile 目录（陌生目录或非点名字符串
 * 文件即抛错）；profile 目录内恰好 角色×复杂度 = 12 份 .md（多一份、少一份或
 * 陌生 .md 都抛错）。与 v1 同一防漂移口径。
 */
export function promptSetV2Manifest(profile: PromptProfile): Map<string, string> {
  if (!isPromptProfile(profile)) {
    throw new Error(`未知 v2 材料 profile(失败关闭): ${String(profile)}`);
  }
  const rootEntries = readdirSync(PROMPTS_V2_DIR, { withFileTypes: true });
  const profileDirs = new Set<string>();
  for (const entry of rootEntries) {
    if (entry.isDirectory()) {
      profileDirs.add(entry.name);
      continue;
    }
    if (!entry.name.startsWith('.')) {
      throw new Error(`prompts/v2/ 含预期外的非目录条目: ${entry.name}`);
    }
  }
  for (const expected of PROMPT_PROFILES) {
    if (!profileDirs.has(expected)) {
      throw new Error(`prompts/v2/ 缺少 profile 目录: ${expected}`);
    }
  }
  if (profileDirs.size !== PROMPT_PROFILES.length) {
    const unexpected = [...profileDirs].filter((name) => !isPromptProfile(name));
    throw new Error(`prompts/v2/ 含预期外的 profile 目录: ${unexpected.join(', ')}`);
  }

  const profileDir = join(PROMPTS_V2_DIR, profile);
  const expected = new Set<string>(
    PROMPT_ROLES.flatMap((role) => COMPLEXITY_LEVELS.map((complexity) => `${role}-${complexity}.md`)),
  );
  const manifest = new Map<string, string>();
  for (const name of readdirSync(profileDir)) {
    if (!name.endsWith('.md')) {
      continue;
    }
    if (!expected.has(name)) {
      throw new Error(`prompts/v2/${profile}/ 含预期外的模板文件: ${name}`);
    }
    manifest.set(name, readFileSync(join(profileDir, name), 'utf8'));
  }
  for (const name of expected) {
    if (!manifest.has(name)) {
      throw new Error(`prompts/v2/${profile}/ 缺少模板文件: ${name}`);
    }
  }
  return manifest;
}

/** v2 材料 profile 指纹（v2 claim 时随事件落库的值；与 v1 hash 相互独立）。 */
export function promptSetV2Hash(profile: PromptProfile): string {
  return computePromptSetHash(promptSetV2Manifest(profile));
}

/** v2 任务书原文块：共同字段 + 按 workType 的专有字段（engineering 含验收标准）。 */
export function renderTaskSpecBlockV2(spec: WorkflowSpec): string {
  const lines: string[] = [
    '任务书原文（范围与非目标以此为准）：',
    `- 任务标识：${spec.taskId}`,
    `- 问题：${spec.problem}`,
    `- 范围内：${spec.inScope.join('；')}`,
    `- 范围外：${spec.outOfScope.join('；')}`,
    `- 非目标：${spec.nonGoals.join('；')}`,
  ];
  if (spec.workType === 'engineering') {
    lines.push(`- 归属路径（ownedPaths）：${spec.ownedPaths.join('；')}`);
    lines.push(`- 风险级别：${spec.riskLevel}`);
    lines.push('- 验收标准：');
    for (const criterion of spec.acceptanceCriteria) {
      lines.push(`  - [${criterion.criterionId}] ${describeCriterion(criterion)}`);
    }
  } else if (spec.workType === 'research') {
    lines.push(`- 来源范围：${spec.sourceScope.join('；')}`);
  } else {
    lines.push(`- 对照基线：${spec.baseline}`);
    lines.push(`- 指标：${spec.metrics.join('；')}`);
  }
  return lines.join('\n');
}

/** v2 预算停止条件行（按 workType 的预算字段；口径与 v1 行一致：耗尽即停、如实报告）。 */
export function renderBudgetLineV2(spec: WorkflowSpec): string {
  const tail = '预算耗尽或明显不足以完成时停止推进并如实报告，不得为凑结论继续消耗。';
  if (spec.workType === 'engineering') {
    const budget = spec.budget;
    return `预算上限：评审轮数 ${budget.maxReviewRounds}；墙钟 ${budget.maxWallSeconds} 秒；证据 ${budget.maxEvidenceBytes} 字节。${tail}`;
  }
  if (spec.workType === 'research') {
    const budget = spec.budget;
    return `预算上限：来源数 ${budget.maxSources}；单来源 ${budget.maxSourceBytes} 字节；墙钟 ${budget.maxWallSeconds} 秒。${tail}`;
  }
  const budget = spec.budget;
  return `预算上限：运行数 ${budget.maxRuns}；并发 ${budget.maxConcurrentRuns}；单次运行 ${budget.maxRunSeconds} 秒；墙钟 ${budget.maxWallSeconds} 秒；证据 ${budget.maxEvidenceBytes} 字节。${tail}`;
}

/**
 * v2 角色卡装配：profile 与复杂度取自任务书本身（workType/complexity 字段），
 * 不由调用方另传（杜绝装配档位与任务书漂移）。占位符集合与 v1 相同，版本值
 * 为 v2 材料集版本；装配后不得残留任何 {{ 占位符（fail-closed）。
 */
export function renderPromptV2(role: PromptRole, spec: WorkflowSpec, ctx: PromptRenderContext = {}): string {
  if (!(PROMPT_ROLES as readonly string[]).includes(role)) {
    throw new Error(`未知提示词角色: ${String(role)}`);
  }
  for (const key of REQUIRED_CONTEXT[role]) {
    const value = ctx[key];
    if (value === undefined || value.length === 0) {
      throw new Error(`角色 ${role} 的提示词装配缺少必填绑定: ${key}`);
    }
  }
  const vars: Readonly<Record<string, string>> = {
    PROMPT_SET_VERSION: PROMPT_SET_V2_VERSION,
    TASK_ID: spec.taskId,
    TASK_SPEC: renderTaskSpecBlockV2(spec),
    BUDGET: renderBudgetLineV2(spec),
    CLAIM_ID: ctx.claimId ?? '（本角色不绑定认领）',
    REVIEW_ID: ctx.reviewId ?? '（本角色不绑定评审）',
  };
  let text = loadPromptTemplateV2(spec.workType, role, spec.complexity);
  for (const [key, rawValue] of Object.entries(vars)) {
    text = text.split(`{{${key}}}`).join(sanitizeValue(rawValue));
  }
  if (text.includes('{{')) {
    throw new Error(`角色 ${role} 的 v2 模板装配后仍有 {{ 占位符残留（模板与装配函数漂移）`);
  }
  return text;
}
