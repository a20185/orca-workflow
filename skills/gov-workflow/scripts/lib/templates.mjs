import { UserError } from './errors.mjs';
import { minuteStamp } from './util.mjs';

/** 任务书草稿里没填的位置都用这个前缀开头，new 之前必须全部换掉。 */
const PLACEHOLDER_PREFIX = '<待填';
const hint = (text) => `${PLACEHOLDER_PREFIX}：${text}>`;
const guide = (text) => `> 待补：${text}`;

export const TEMPLATES = ['engineering-v2', 'engineering-v1'];
export const RISK_LEVELS = ['low', 'medium', 'high'];
export const RISK_LABELS = { low: '低', medium: '中', high: '高' };

/**
 * 任务书里没写角色时 gov 用的 agent。草稿和任务书的人读版本都用它。
 * gov 那边的同一份默认值在 `src/domain/task-spec.ts` 的 `DEFAULT_ROLE_AGENTS`：skill 不能
 * import 源码，所以各写一份，改一处要同时改另一处。
 */
const DEFAULT_ROLE_AGENT = { executor: 'omp', reviewer: 'claude' };

/**
 * 生成任务书草稿。标题直接写进 problem，其余需要人来定的位置留占位符。
 * 字段和 gov 的任务书格式一一对应，改字段前先看 references/task-spec.md。
 */
export function draftSpec({ template, taskId, title, repoId, bookmark, baseCommitId, riskLevel = 'medium' }) {
  if (!TEMPLATES.includes(template)) {
    throw new UserError(`不认识的模板：${template}。可用：${TEMPLATES.join('、')}`);
  }
  if (!RISK_LEVELS.includes(riskLevel)) {
    throw new UserError(`风险等级只能是：${RISK_LEVELS.join('、')}`);
  }
  const common = {
    taskId,
    problem: title,
    inScope: [hint('这个任务要改哪些目录或文件')],
    outOfScope: [hint('明确不动的部分')],
    nonGoals: [hint('这次不做的事')],
  };
  const tail = {
    ownedPaths: [hint('执行者可以改的路径。必须是仓库相对路径，不以 / 开头')],
    repoId,
    target: { kind: 'top-level', bookmark },
    baseCommitId,
    acceptanceCriteria: [
      {
        type: 'command',
        criterionId: 'check',
        config: { command: [hint('怎样算做对了：要跑的检查命令')], cwd: 'review-workspace', expectedExit: 0 },
      },
      { type: 'manual', criterionId: 'accept', config: { description: hint('人工验收时看什么') } },
    ],
    agentPolicy: { ...DEFAULT_ROLE_AGENT },
    budget: { maxReviewRounds: 3, maxWallSeconds: 14_400, maxEvidenceBytes: 1_048_576 },
  };
  if (template === 'engineering-v1') {
    return { schemaVersion: 1, ...common, ...tail };
  }
  return {
    schemaVersion: 2,
    ...common,
    workType: 'engineering',
    complexity: 'simple',
    stageChannels: {},
    riskLevel,
    ...tail,
  };
}

/** 列出任务书里还没填的位置，返回字段路径。 */
export function findPlaceholders(value, trail = '') {
  if (typeof value === 'string') {
    return value.includes(PLACEHOLDER_PREFIX) ? [trail] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findPlaceholders(item, `${trail}[${index}]`));
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) => findPlaceholders(item, trail ? `${trail}.${key}` : key));
  }
  return [];
}

function criterionLines(spec) {
  return (spec.acceptanceCriteria ?? []).map((criterion, index) => {
    const id = `C${index + 1}`;
    if (criterion.type === 'command') {
      return `- [ ] ${id} ${criterion.criterionId}：运行 \`${criterion.config.command.join(' ')}\`，退出码为 0`;
    }
    if (criterion.type === 'artifact') {
      const { path: file, minBytes, maxBytes } = criterion.config;
      return `- [ ] ${id} ${criterion.criterionId}：产物 \`${file}\` 存在，大小 ${minBytes} 到 ${maxBytes} 字节`;
    }
    return `- [ ] ${id} ${criterion.criterionId}：人工验收，${criterion.config.description}`;
  });
}

/** 把一个角色印成一段文字：agent，模型，强度，或者启动命令。字符串写法只有 agent；没写时印默认值。 */
function roleText(role, kind) {
  if (role === undefined) {
    return DEFAULT_ROLE_AGENT[kind];
  }
  if (typeof role === 'string') {
    return role;
  }
  return [
    role.agent,
    ...(role.model !== undefined ? [`模型 ${role.model}`] : []),
    ...(role.effort !== undefined ? [`强度 ${role.effort}`] : []),
    // 写了启动命令时没有模型和强度，它们在命令里；命令原样印出，不解析。
    ...(role.command !== undefined ? [`命令 ${role.command}`] : []),
  ].join('，');
}

/** 把任务书渲染成人读的版本。验收标准带 C 编号，确认一条后用 done 勾掉。 */
export function renderTaskBook(spec) {
  const target =
    spec.target.kind === 'top-level' ? `目标分支 ${spec.target.bookmark}` : `接在父任务的认领 ${spec.target.parentClaimId} 之后`;
  return [
    `# 任务书：${spec.problem}`,
    '',
    `- 任务号：${spec.taskId}`,
    `- 类型：工程，任务书版本 ${spec.schemaVersion}`,
    ...(spec.riskLevel !== undefined ? [`- 风险等级：${RISK_LABELS[spec.riskLevel] ?? spec.riskLevel}`] : []),
    `- 仓库：${spec.repoId}`,
    `- ${target}`,
    `- 基准提交：${spec.baseCommitId}`,
    `- 执行者：${roleText(spec.agentPolicy?.executor, 'executor')}　评审者：${roleText(spec.agentPolicy?.reviewer, 'reviewer')}`,
    `- 预算：最多 ${spec.budget.maxReviewRounds} 轮评审，最长 ${Math.round(spec.budget.maxWallSeconds / 60)} 分钟`,
    '',
    '## 范围内',
    '',
    ...spec.inScope.map((item) => `- ${item}`),
    '',
    '## 范围外',
    '',
    ...spec.outOfScope.map((item) => `- ${item}`),
    '',
    '## 不做的事',
    '',
    ...spec.nonGoals.map((item) => `- ${item}`),
    '',
    '## 执行者可以改的路径',
    '',
    ...spec.ownedPaths.map((item) => `- ${item}`),
    '',
    '## 验收标准',
    '',
    ...criterionLines(spec),
    '',
  ].join('\n');
}

/** 新任务目录里各个文件的开头内容。带「待补」的行是给人看的提示，填完应删掉。 */
export function scaffoldTexts(spec, now = new Date()) {
  return {
    'goal.md': [
      `# 目标：${spec.problem}`,
      '',
      guide('为谁、在什么场景、解决什么问题、最后交付什么。一两句话，写完删掉这一行。'),
      '',
      '## 成功标准',
      '',
      guide('每条都要能检验是否达成。一条一行，写成「- [ ] 内容」，写完删掉这一行。'),
      '',
    ].join('\n'),
    'plan.md': [
      '# 计划',
      '',
      guide('按阶段写：做什么、产出什么。状态可改为 未开始 / 进行中 / 已完成。'),
      '',
      '| 阶段 | 做什么 | 产出 | 状态 |',
      '|---|---|---|---|',
      '',
    ].join('\n'),
    'design.md': ['# 方案', '', '## 现状', '', '## 做法', '', '## 不做的事', '', '## 风险', ''].join('\n'),
    'todos.md': ['# 待办', '', '<!-- 用 log todo 追加。每行格式：- [ ] T1 [日期] 内容 -->', ''].join('\n'),
    'progress.md': [
      '# 实施进展',
      '',
      `## [${minuteStamp(now)}] 任务创建`,
      '',
      `任务书已登记到 gov，任务号 ${spec.taskId}。`,
      '',
    ].join('\n'),
    'gaps.md': ['# 差距', '', '<!-- 目标要求和当前现状之间的差距。用 log gap 追加。每行格式：- [ ] G1 [日期] 内容 -->', ''].join('\n'),
    'findings.md': ['# 发现', '', '<!-- 执行中查到的事实。用 log finding 追加。每行格式：- [F1] [日期] 内容 -->', ''].join('\n'),
  };
}
