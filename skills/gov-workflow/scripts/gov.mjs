#!/usr/bin/env node
// gov-workflow skill 的入口。用法见下方 USAGE，也可以运行 `node gov.mjs help`。
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './lib/errors.mjs';
import {
  buildGovConfig,
  currentBranch,
  ensureTarget,
  gitHead,
  projectRoot,
  projectStateDir,
  readGovConfig,
  withGov,
} from './lib/gov-client.mjs';
import { draftSpec, findPlaceholders } from './lib/templates.mjs';
import {
  appendFinding,
  appendItem,
  appendProgress,
  assertTaskId,
  completeItem,
  issueDir,
  listLocalIssues,
  parseChecklist,
  readIssue,
  renderReport,
  scaffoldIssue,
  statusLabel,
  writeStatus,
} from './lib/workspace.mjs';
import { dayStamp, minuteStamp, padEnd, runToBind, slugify } from './lib/util.mjs';

const USAGE = `gov-workflow：用 gov 工作流管理开发任务

用法：node scripts/gov.mjs <命令> [参数]

  init
      第一次在一个项目里使用时运行一次。
      --orca-run <runId>   把这个项目的任务固定登记到指定的 Orca Run
      --force              重新生成配置，不动数据库和令牌

  draft --title <标题>
      生成任务书草稿和任务目录 .gov/issues/<任务号>/。这一步还没有登记到 gov。
      --id <任务号>        不给就按日期和标题生成
      --template <名称>    engineering-v2（默认）或 engineering-v1
      --risk <等级>        low、medium（默认）或 high
      --branch <分支>      任务做完后合回哪个分支，默认是 init 时所在的分支

  new <任务号>
      把填好的任务书登记到 gov，并补齐任务目录里的其他文件。

  sync <任务号> | sync --all
      从 gov 取最新状态，输出任务的现状报告。--json 改成每行一个 JSON 对象。

  list
      列出本项目的全部任务。--no-gov 只看本地记录，不连 gov。

  log <任务号> <类别> --text <内容> [--stage <阶段>]
      往任务里追加一条记录。类别：progress 进展、gap 差距、todo 待办、finding 发现。
      目标、计划、方案直接编辑 goal.md、plan.md、design.md。

  done <任务号> <编号>
      勾掉一条待办、差距或验收标准，例如 done gt-xxx T1。

  help
      显示这段说明。`;

const BOOLEAN_FLAGS = new Set(['all', 'json', 'no-gov', 'force', 'help']);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const equals = arg.indexOf('=');
    if (equals > 0) {
      flags[arg.slice(2, equals)] = arg.slice(equals + 1);
      continue;
    }
    const name = arg.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new UserError(`--${name} 后面要跟一个值。`);
    }
    flags[name] = value;
    i += 1;
  }
  return { positional, flags };
}

function needFlag(flags, name, hint) {
  const value = flags[name];
  if (value === undefined || String(value).trim().length === 0) {
    throw new UserError(`请用 --${name} ${hint}。`);
  }
  return String(value).trim();
}

function needPositional(positional, index, hint) {
  const value = positional[index];
  if (value === undefined || value.trim().length === 0) {
    throw new UserError(`缺少${hint}。运行 help 看用法。`);
  }
  return value.trim();
}

function readJsonFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    throw new UserError(`读不到文件：${file}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new UserError(`${file} 不是合法的 JSON：${err instanceof Error ? err.message : String(err)}`);
  }
}

function repoOf(root) {
  return readGovConfig(root).repos[0];
}

function relative(root, file) {
  return path.relative(root, file) || '.';
}

/** 取 gov 状态。任务还没登记到 gov 时返回 null，不当成错误。 */
async function fetchStatus(client, taskId) {
  try {
    return await client.run('status', { taskId });
  } catch (err) {
    if (err instanceof UserError && err.code === 'E_NOT_FOUND') {
      return null;
    }
    throw err;
  }
}

async function cmdInit({ flags }) {
  const root = projectRoot();
  const stateDir = projectStateDir(root);
  const configFile = path.join(stateDir, 'gov.config.json');
  if (fs.existsSync(configFile) && !flags.force) {
    const repo = repoOf(root);
    console.log('这个项目已经为 gov 初始化过。要重新生成配置，加 --force。');
    console.log(`运行文件目录：${stateDir}`);
    console.log(`仓库：${repo.repoId}　目标分支：${repo.targets.join('、')}`);
    return;
  }
  const branch = currentBranch(root);
  const repoId = path.basename(root);
  const config = buildGovConfig(root, { repoId, targets: [branch], orcaRunId: flags['orca-run'] });
  fs.mkdirSync(path.join(root, '.gov', 'issues'), { recursive: true });
  // 先建带权限的运行文件目录，再建它下面的子目录，否则子目录会先用默认权限把父目录带出来。
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(stateDir, 0o700);
  fs.mkdirSync(config.archiveRoot, { recursive: true });
  fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await withGov(root, async (client) => {
    const doctor = await client.run('doctor', {}, { role: 'operator' });
    const mark = (item) => (item?.ok ? '正常' : '异常');
    console.log(`gov 自检：运行环境 ${mark(doctor.node)}，配置 ${mark(doctor.config)}，数据库 ${mark(doctor.db)}`);
  });
  console.log(`已初始化。仓库 ${repoId}，目标分支 ${branch}。`);
  console.log(`任务目录：${path.join(root, '.gov', 'issues')}`);
  console.log(`运行文件目录：${stateDir}（数据库和令牌在这里，不要提交进项目）`);
  console.log('下一步：draft --title "<一句话标题>" 新建一个任务。');
}

function nextTaskId(root, title, now = new Date()) {
  const base = `gt-${dayStamp(now).replace(/-/g, '')}-${slugify(title)}`;
  let candidate = base;
  for (let n = 2; fs.existsSync(issueDir(root, candidate)); n += 1) {
    candidate = `${base}-${n}`;
  }
  return candidate;
}

async function cmdDraft({ flags }) {
  const root = projectRoot();
  const repo = repoOf(root);
  const title = needFlag(flags, 'title', '写一句话标题');
  const taskId = assertTaskId(flags.id ?? nextTaskId(root, title));
  const dir = issueDir(root, taskId);
  if (fs.existsSync(dir)) {
    throw new UserError(`任务号已经被占用：${taskId}。换一个 --id。`);
  }
  const bookmark = flags.branch ?? repo.targets[0];
  ensureTarget(root, bookmark);
  const spec = draftSpec({
    template: flags.template ?? 'engineering-v2',
    taskId,
    title,
    repoId: repo.repoId,
    bookmark,
    baseCommitId: gitHead(root),
    riskLevel: flags.risk ?? 'medium',
  });
  const placeholders = findPlaceholders(spec);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'task-spec.json'), `${JSON.stringify(spec, null, 2)}\n`);
  console.log(`任务书草稿已生成：${relative(root, path.join(dir, 'task-spec.json'))}`);
  console.log(`任务号：${taskId}　模板：${spec.schemaVersion === 2 ? 'engineering-v2' : 'engineering-v1'}`);
  console.log(`还要填 ${placeholders.length} 处，把每处的「<待填：…>」换成真实内容：`);
  for (const item of placeholders) {
    console.log(`  - ${item}`);
  }
  console.log('字段含义见 references/task-spec.md。填完后运行：');
  console.log(`  node scripts/gov.mjs new ${taskId}`);
}

/** gov 的 Orca 报错里带着整条命令行，这里只取命令后面 Orca 给的原因，不截短。 */
function orcaReason(message) {
  const at = message.lastIndexOf('): ');
  return at >= 0 ? message.slice(at + 3) : message;
}

async function cmdNew({ positional }) {
  const root = projectRoot();
  const taskId = assertTaskId(needPositional(positional, 0, '任务号'));
  const dir = issueDir(root, taskId);
  const specFile = path.join(dir, 'task-spec.json');
  if (!fs.existsSync(specFile)) {
    throw new UserError(`找不到 ${relative(root, specFile)}。先运行 draft 生成任务书草稿。`);
  }
  const spec = readJsonFile(specFile);
  if (spec?.taskId !== taskId) {
    throw new UserError(`任务书里的 taskId 是 ${JSON.stringify(spec?.taskId)}，和任务号 ${taskId} 不一致。`);
  }
  const placeholders = findPlaceholders(spec);
  if (placeholders.length > 0) {
    throw new UserError(
      `任务书里还有 ${placeholders.length} 处没填：\n${placeholders.map((item) => `  - ${item}`).join('\n')}\n全部换成真实内容后再运行 new。`,
    );
  }
  const now = new Date();
  await withGov(root, async (client) => {
    let orcaFailure = '';
    let runId = null;
    try {
      await client.run('declare', spec);
    } catch (err) {
      if (!(err instanceof UserError)) {
        throw err;
      }
      // gov 先把任务写进库，再去 Orca 登记。Orca 那一步失败时任务已经在 gov 里，
      // 只是带着「没能登记到 Orca」的卡住原因。建任务书、查现状、记录都用不到 Orca 任务，
      // 所以这种情况照常往下走；之后重跑 new 就会补上。终端绑在别的 Run 上时要先改绑，见下面的提示。
      const afterFailure = await fetchStatus(client, taskId);
      if (afterFailure?.task?.blockedReason !== 'orca_task_create_failed') {
        throw new UserError(
          `${err.message}\n任务书已保存在本地，没有登记成功。排除上面的原因后重新运行 new，同一个任务号可以重复提交。`,
          { code: err.code },
        );
      }
      const reason = orcaReason(err.message);
      // Run 号要从没截短的原因里取：截到 200 字的那一段可能正好断在 Run 号中间，取出来会是半个号。
      runId = runToBind(reason);
      orcaFailure = reason.slice(0, 200);
    }
    const summary = await fetchStatus(client, taskId);
    const { created } = scaffoldIssue(dir, spec, now);
    if (summary) {
      writeStatus(dir, taskId, summary, now);
    }
    console.log(`任务 ${taskId} 已登记到 gov。`);
    console.log(`任务目录：${relative(root, dir)}`);
    if (created.length > 0) {
      console.log(`新建了 ${created.length + 1} 个文件：${[...created, 'task-book.md'].join('、')}`);
    }
    if (summary) {
      console.log(`gov 状态：${statusLabel(summary.presentedStatus ?? summary.task.status)}`);
    }
    if (orcaFailure) {
      console.log('任务没能登记到 Orca。');
      console.log(`Orca 给的原因：${orcaFailure}`);
      if (runId === null) {
        console.log('建任务书、查现状、记录都不受影响。之后在 Orca 管理的终端里重新运行 new，会补上这一步。');
        return;
      }
      console.log('建任务书、查现状、记录都不受影响。');
      console.log('原因是这个终端绑在别的 Run 上，Orca 不让它登记到本项目的 Run。在这个终端里建过 Run 或换过 Run 之后会这样。');
      console.log('处理办法：运行下面的命令，把这个终端改绑到本项目的 Run，然后重新运行 new，就会补上这一步。');
      console.log(`  orca orchestration run-use --id ${runId}`);
      return;
    }
    console.log('下一步：把 goal.md 里带「待补」的提示换成真实内容，再运行 sync 看现状。');
  });
}

async function cmdSync({ positional, flags }) {
  const root = projectRoot();
  const taskIds = flags.all
    ? listLocalIssues(root).map((issue) => issue.taskId)
    : [assertTaskId(needPositional(positional, 0, '任务号，或者改用 --all'))];
  if (taskIds.length === 0) {
    console.log('还没有任务。运行 draft --title "<一句话标题>" 新建一个。');
    return;
  }
  await withGov(root, async (client) => {
    const records = [];
    for (const taskId of taskIds) {
      const dir = issueDir(root, taskId);
      if (!fs.existsSync(dir)) {
        throw new UserError(`找不到任务目录：${path.join('.gov', 'issues', taskId)}`);
      }
      const summary = await fetchStatus(client, taskId);
      if (summary) {
        writeStatus(dir, taskId, summary);
      }
      records.push({ taskId, summary, report: renderReport(readIssue(dir), summary) });
    }
    for (const record of records) {
      console.log(flags.json ? JSON.stringify(record) : record.report);
    }
  });
}

function rowFor(root, issue, summary) {
  const data = readIssue(issue.dir);
  const todos = parseChecklist(data.todos);
  const gaps = parseChecklist(data.gaps);
  const title = String(data.spec?.problem ?? (data.specError ? '任务书不是合法的 JSON' : '没有任务书'));
  return {
    taskId: issue.taskId,
    title: title.length > 28 ? `${title.slice(0, 27)}…` : title,
    status: summary ? statusLabel(summary.presentedStatus ?? summary.task?.status) : '未登记',
    todos: `${todos.filter((item) => !item.checked).length}/${todos.length}`,
    gaps: `${gaps.filter((item) => !item.checked).length}/${gaps.length}`,
    updated: minuteStamp(new Date(issue.mtime)).slice(5),
    dir: relative(root, issue.dir),
  };
}

function printTable(rows) {
  const columns = [
    ['任务号', 'taskId', 30],
    ['标题', 'title', 30],
    ['gov 状态', 'status', 10],
    ['待办', 'todos', 7],
    ['差距', 'gaps', 6],
    ['最近修改', 'updated', 11],
  ];
  const header = columns.map(([label, , width]) => padEnd(label, width)).join(' ');
  console.log(header);
  for (const row of rows) {
    console.log(columns.map(([, key, width]) => padEnd(String(row[key]), width)).join(' '));
  }
}

async function cmdList({ flags }) {
  const root = projectRoot();
  const issues = listLocalIssues(root);
  if (issues.length === 0) {
    console.log('还没有任务。运行 draft --title "<一句话标题>" 新建一个。');
    return;
  }
  if (flags['no-gov']) {
    printTable(issues.map((issue) => rowFor(root, issue, readIssue(issue.dir).status?.summary ?? null)));
    console.log('以上是本地缓存的 gov 状态。去掉 --no-gov 可以取最新的。');
    return;
  }
  await withGov(root, async (client) => {
    const rows = [];
    for (const issue of issues) {
      const summary = await fetchStatus(client, issue.taskId);
      if (summary) {
        writeStatus(issue.dir, issue.taskId, summary);
      }
      rows.push(rowFor(root, issue, summary));
    }
    printTable(rows);
  });
}

async function cmdLog({ positional, flags }) {
  const root = projectRoot();
  const taskId = assertTaskId(needPositional(positional, 0, '任务号'));
  const kind = needPositional(positional, 1, '类别：progress、gap、todo 或 finding');
  const text = needFlag(flags, 'text', '写要记录的内容');
  const dir = issueDir(root, taskId);
  if (!fs.existsSync(dir)) {
    throw new UserError(`找不到任务目录：${path.join('.gov', 'issues', taskId)}`);
  }
  const now = new Date();
  if (kind === 'progress') {
    const stage = flags.stage ?? '进展';
    appendProgress(dir, { stage, text }, now);
    console.log(`已记入 ${relative(root, path.join(dir, 'progress.md'))}：[${minuteStamp(now)}] ${stage}`);
    return;
  }
  const accepted = { gap: 'G', todo: 'T' };
  if (kind === 'finding') {
    console.log(`已记入 ${relative(root, path.join(dir, 'findings.md'))}：${appendFinding(dir, text, now)}`);
    return;
  }
  if (accepted[kind] !== undefined) {
    const id = appendItem(dir, accepted[kind], text, now);
    const file = kind === 'gap' ? 'gaps.md' : 'todos.md';
    console.log(`已记入 ${relative(root, path.join(dir, file))}：${id}`);
    return;
  }
  throw new UserError(`不认识的类别：${kind}。可用：progress、gap、todo、finding。目标、计划、方案直接编辑 goal.md、plan.md、design.md。`);
}

async function cmdDone({ positional }) {
  const root = projectRoot();
  const taskId = assertTaskId(needPositional(positional, 0, '任务号'));
  const id = needPositional(positional, 1, '编号，例如 T1');
  completeItem(issueDir(root, taskId), id);
  console.log(`${taskId} 的 ${id} 已完成。`);
}

const COMMANDS = {
  init: cmdInit,
  draft: cmdDraft,
  new: cmdNew,
  sync: cmdSync,
  list: cmdList,
  log: cmdLog,
  done: cmdDone,
};

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    console.log(USAGE);
    return 0;
  }
  const handler = COMMANDS[command];
  if (handler === undefined) {
    throw new UserError(`不认识的命令：${command}。运行 help 看用法。`);
  }
  await handler(parseArgs(rest));
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    if (err instanceof UserError) {
      console.error(`错误：${err.message}`);
    } else {
      console.error(err);
    }
    process.exit(1);
  },
);
