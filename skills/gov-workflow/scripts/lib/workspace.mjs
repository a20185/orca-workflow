import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';
import { renderTaskBook, scaffoldTexts } from './templates.mjs';
import { dayStamp, minuteStamp, singleLine } from './util.mjs';

/**
 * 任务号同时用作目录名，所以比 gov 的 `^gt-.+$` 更严：只允许字母、数字、点、
 * 下划线和连字符，不让斜杠和空白进入路径。
 */
const TASK_ID = /^gt-[\p{L}\p{N}][\p{L}\p{N}._-]*$/u;

/** 条目编号的前缀对应哪个文件：T 待办、G 差距、F 发现、C 验收标准。 */
const ITEM_FILES = { T: 'todos.md', G: 'gaps.md', F: 'findings.md', C: 'task-book.md' };

const STATUS_LABELS = {
  DECLARED: '已声明',
  ACTIVE: '执行中',
  WAITING_CHILD: '等子任务',
  REVIEW_REQUESTED: '待评审',
  IN_REVIEW: '评审中',
  CHANGES_REQUESTED: '被打回',
  APPROVED: '评审通过',
  MERGED: '已合并',
  COMPLETED: '已完成',
  FAILED: '失败',
  CANCELLED: '已取消',
  SUPERSEDED: '已被新任务取代',
  COLLECTING: '搜集资料中',
  ANALYZING: '分析中',
  DECISION_REVIEW: '等做采用决定',
  DONE: '已完成',
  PARKED: '已停下，等人处理',
  DESIGN_REVIEW: '方案待审',
  RUNNING: '运行中',
  BENCHMARKING: '评测中',
  REPORT_REVIEW: '报告待审',
  DECIDED: '已做决定',
};

const BLOCKED_LABELS = {
  trust_gate: '等人在 Orca 里点信任工作区',
  retry_exhausted: '启动重试次数用完',
  writable_switch_failed: '工作区切成可写失败',
  env_suspend_failed: '环境暂停失败',
  no_reviewer: '没有可用的评审者',
  review_budget_exhausted: '评审轮数用完',
  workspace_diverged: '工作区被外部改动',
  env_resume_failed: '环境恢复失败',
  parent_workspace_diverged: '父任务的工作区被外部改动',
  parent_advance_failed: '父任务推进失败',
  child_claim_failed: '子任务认领失败',
  orca_task_create_failed: '没能登记到 Orca',
};

export function statusLabel(status) {
  return STATUS_LABELS[status] ?? String(status);
}

function blockedLabel(reason) {
  return BLOCKED_LABELS[reason] ?? reason;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function appendLine(file, line) {
  const existing = readText(file);
  const separator = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
  fs.appendFileSync(file, `${separator}${line}\n`);
}

function nextNumber(text, prefix) {
  let max = 0;
  const patterns = [new RegExp(`^- \\[[ x]\\] ${prefix}(\\d+)(?!\\d)`, 'gm'), new RegExp(`^- \\[${prefix}(\\d+)\\]`, 'gm')];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      max = Math.max(max, Number(match[1]));
    }
  }
  return max + 1;
}

function locateItem(dir, id) {
  const match = /^([TGFC])(\d+)$/.exec(String(id));
  if (!match) {
    throw new UserError(`编号要写成 T1、G2、F3、C1 这样的形式：${id}`);
  }
  const name = ITEM_FILES[match[1]];
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) {
    throw new UserError(`找不到 ${name}。任务目录还没建好，先运行 new。`);
  }
  return { file, prefix: match[1], number: match[2] };
}

function shortTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return String(iso);
  }
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function assertTaskId(taskId) {
  if (typeof taskId !== 'string' || !TASK_ID.test(taskId)) {
    throw new UserError(`任务号不合法：${String(taskId)}。任务号以 gt- 开头，后面只能用字母、数字、点、下划线和连字符。`);
  }
  return taskId;
}

export function issuesRoot(root) {
  return path.join(root, '.gov', 'issues');
}

export function issueDir(root, taskId) {
  return path.join(issuesRoot(root), assertTaskId(taskId));
}

/** 本项目的全部任务目录，最近改动的排在前面。 */
export function listLocalIssues(root) {
  const rootDir = issuesRoot(root);
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const issues = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !TASK_ID.test(entry.name)) {
      continue;
    }
    const dir = path.join(rootDir, entry.name);
    let latest = fs.statSync(dir).mtimeMs;
    for (const name of fs.readdirSync(dir)) {
      try {
        latest = Math.max(latest, fs.statSync(path.join(dir, name)).mtimeMs);
      } catch {
        // 文件在遍历中被删掉就跳过它。
      }
    }
    issues.push({ taskId: entry.name, dir, mtime: latest });
  }
  return issues.sort((a, b) => b.mtime - a.mtime);
}

/** 读出一个任务目录里的全部内容。缺的文件按空内容处理，不在这里报错。 */
export function readIssue(dir) {
  const text = (name) => readText(path.join(dir, name));
  let spec = null;
  let specError = null;
  const rawSpec = text('task-spec.json');
  if (rawSpec.trim().length > 0) {
    try {
      spec = JSON.parse(rawSpec);
    } catch (err) {
      specError = err instanceof Error ? err.message : String(err);
    }
  }
  let status = null;
  const rawStatus = text('status.json');
  if (rawStatus.trim().length > 0) {
    try {
      status = JSON.parse(rawStatus);
    } catch {
      status = null;
    }
  }
  return {
    taskId: path.basename(dir),
    dir,
    spec,
    specError,
    status,
    goal: text('goal.md'),
    taskBook: text('task-book.md'),
    plan: text('plan.md'),
    design: text('design.md'),
    todos: text('todos.md'),
    progress: text('progress.md'),
    gaps: text('gaps.md'),
    findings: text('findings.md'),
  };
}

/** 新建或补齐任务目录。人写的文件已有内容时不覆盖；任务书的人读版本每次重新生成。 */
export function scaffoldIssue(dir, spec, now = new Date()) {
  fs.mkdirSync(dir, { recursive: true });
  const created = [];
  for (const [name, content] of Object.entries(scaffoldTexts(spec, now))) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) {
      continue;
    }
    fs.writeFileSync(file, content);
    created.push(name);
  }
  fs.writeFileSync(path.join(dir, 'task-spec.json'), `${JSON.stringify(spec, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'task-book.md'), renderTaskBook(spec));
  return { created };
}

export function writeStatus(dir, taskId, summary, fetchedAt = new Date()) {
  const file = path.join(dir, 'status.json');
  fs.writeFileSync(file, `${JSON.stringify({ taskId, fetchedAt: fetchedAt.toISOString(), summary }, null, 2)}\n`);
}

/** 解析清单行：带编号的 `- [ ] T1 [日期] 内容` 和不带编号的 `- [ ] 内容`。 */
export function parseChecklist(text) {
  const items = [];
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    const numbered = /^- \[( |x)\] ([A-Z])(\d+)(?: \[([^\]]*)\])?\s+(.*)$/.exec(line);
    if (numbered) {
      items.push({ checked: numbered[1] === 'x', id: `${numbered[2]}${numbered[3]}`, note: numbered[4] ?? '', text: numbered[5] });
      continue;
    }
    const plain = /^- \[( |x)\] (.+)$/.exec(line);
    if (plain) {
      items.push({ checked: plain[1] === 'x', id: null, note: '', text: plain[2] });
    }
  }
  return items;
}

export function parseFindings(text) {
  const items = [];
  for (const raw of text.split('\n')) {
    const match = /^- \[(F\d+)\] (?:\[([^\]]*)\]\s*)?(.*)$/.exec(raw.trimEnd());
    if (match) {
      items.push({ id: match[1], note: match[2] ?? '', text: match[3] });
    }
  }
  return items;
}

export function parseProgress(text) {
  const entries = [];
  for (const raw of text.split('\n')) {
    const match = /^## \[(.+?)\] (.*)$/.exec(raw.trimEnd());
    if (match) {
      entries.push({ time: match[1], title: match[2] });
    }
  }
  return entries;
}

/** goal.md 里写在最前面的那段目标说明；只有提示行时返回空串。 */
export function goalSummary(text) {
  const lines = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.length === 0) {
      if (lines.length > 0) {
        break;
      }
      continue;
    }
    if (lines.length === 0 && (line.startsWith('#') || line.startsWith('>') || line.startsWith('<!--'))) {
      continue;
    }
    if (line.startsWith('#') || line.startsWith('>')) {
      break;
    }
    lines.push(line);
  }
  return lines.join(' ');
}

function requireItemFile(dir, name) {
  if (!fs.existsSync(path.join(dir, name))) {
    throw new UserError(`找不到 ${name}。任务目录还没建好，先运行 draft 或 new。`);
  }
}

export function appendItem(dir, prefix, text, now = new Date()) {
  const name = ITEM_FILES[prefix];
  if (prefix === 'F' || name === undefined) {
    throw new UserError('待办和差距用 appendItem，发现用 appendFinding。');
  }
  requireItemFile(dir, name);
  const file = path.join(dir, name);
  const id = `${prefix}${nextNumber(fs.readFileSync(file, 'utf8'), prefix)}`;
  appendLine(file, `- [ ] ${id} [${dayStamp(now)}] ${singleLine(text)}`);
  return id;
}

export function appendFinding(dir, text, now = new Date()) {
  requireItemFile(dir, 'findings.md');
  const file = path.join(dir, 'findings.md');
  const id = `F${nextNumber(fs.readFileSync(file, 'utf8'), 'F')}`;
  appendLine(file, `- [${id}] [${dayStamp(now)}] ${singleLine(text)}`);
  return id;
}

export function appendProgress(dir, { stage, text }, now = new Date()) {
  requireItemFile(dir, 'progress.md');
  const body = String(text)
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
  if (body.trim().length === 0) {
    throw new UserError('进展内容不能为空。');
  }
  appendLine(path.join(dir, 'progress.md'), `\n## [${minuteStamp(now)}] ${stage || '进展'}\n\n${body}`);
}

/** 勾掉一条待办、差距或验收标准，在日期后面记下完成日期。 */
export function completeItem(dir, id, now = new Date()) {
  const { file, prefix, number } = locateItem(dir, id);
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const open = new RegExp(`^- \\[ \\] ${prefix}${number}(?!\\d)`);
  const done = new RegExp(`^- \\[x\\] ${prefix}${number}(?!\\d)`);
  const index = lines.findIndex((line) => open.test(line));
  if (index < 0) {
    if (lines.some((line) => done.test(line))) {
      throw new UserError(`${prefix}${number} 已经完成过了。`);
    }
    throw new UserError(`找不到编号 ${prefix}${number}。`);
  }
  let line = lines[index].replace('- [ ] ', '- [x] ');
  const dated = /^(- \[x\] \w+\d+) \[([^\]]*)\](.*)$/.exec(line);
  line = dated
    ? `${dated[1]} [${dated[2]} → ${dayStamp(now)}]${dated[3]}`
    : line.replace(/^(- \[x\] \w+\d+)/, `$1 [${dayStamp(now)} 完成]`);
  lines[index] = line;
  fs.writeFileSync(file, lines.join('\n'));
}

function countLine(label, items) {
  const doneCount = items.filter((item) => item.checked).length;
  return `${label}：共 ${items.length} 条，已完成 ${doneCount} 条，未完成 ${items.length - doneCount} 条`;
}

/** 现状报告：把 gov 状态和任务目录里的记录合成一段给人读的文字。 */
export function renderReport(issue, summary, { limit = 5 } = {}) {
  const out = [];
  const spec = issue.spec;
  out.push(`任务 ${issue.taskId}：${spec?.problem ?? '任务书缺失或不是合法的 JSON'}`);
  if (issue.specError) {
    out.push(`任务书解析失败：${issue.specError}`);
  }
  const goal = goalSummary(issue.goal);
  out.push(`目标：${goal || 'goal.md 里还没写'}`);

  const shown = summary ? (summary.presentedStatus ?? summary.task?.status) : undefined;
  if (summary && typeof shown === 'string') {
    const blocked = summary.task?.blockedReason;
    out.push(`gov 状态：${statusLabel(shown)}（${shown}）${blocked ? `　卡住原因：${blockedLabel(blocked)}` : ''}`);
    if (summary.workflow) {
      out.push(`工作流：${summary.workflow.workType}，${statusLabel(summary.workflow.status)}`);
    }
    out.push(`下一步：${summary.nextStep}`);
  } else {
    out.push('gov 状态：还没登记到 gov。任务书填完后运行 new。');
  }

  const criteria = parseChecklist(issue.taskBook);
  const goals = parseChecklist(issue.goal);
  const todos = parseChecklist(issue.todos);
  const gaps = parseChecklist(issue.gaps);
  const findings = parseFindings(issue.findings);
  out.push(countLine('验收标准', criteria));
  out.push(countLine('成功标准', goals));
  out.push(countLine('待办', todos));
  for (const item of todos.filter((entry) => !entry.checked).slice(0, limit)) {
    out.push(`  - [ ] ${item.id ?? ''} ${item.text}`.trimEnd());
  }
  out.push(countLine('差距', gaps));
  for (const item of gaps.filter((entry) => !entry.checked).slice(0, limit)) {
    out.push(`  - [ ] ${item.id ?? ''} ${item.text}`.trimEnd());
  }
  out.push(`发现：共 ${findings.length} 条`);
  for (const item of findings.slice(-limit).reverse()) {
    out.push(`  - ${item.id} ${item.text}`);
  }

  const progress = parseProgress(issue.progress);
  out.push(`阶段进展：共 ${progress.length} 条`);
  for (const entry of progress.slice(-limit).reverse()) {
    out.push(`  [${entry.time}] ${entry.title}`);
  }

  const notifications = Array.isArray(summary?.notifications) ? summary.notifications : [];
  const changes = notifications.filter((item) => typeof item.toStatus === 'string').slice(0, limit);
  if (changes.length > 0) {
    out.push('gov 记录的状态变化：');
    for (const item of changes) {
      out.push(`  [${shortTime(item.createdAt)}] ${statusLabel(item.fromStatus)} → ${statusLabel(item.toStatus)}`);
    }
  }
  const exceptions = notifications.filter((item) => typeof item.toStatus !== 'string').slice(0, limit);
  if (exceptions.length > 0) {
    out.push('gov 的异常通知：');
    for (const item of exceptions) {
      out.push(`  [${shortTime(item.createdAt)}] ${item.subject}${item.detail ? `：${item.detail}` : ''}`);
    }
  }
  if (shown === 'DECLARED') {
    out.push('提示：派工、评审、合并目前要走协调会话，见 references/coordination-session.md。');
  }
  return out.join('\n');
}
