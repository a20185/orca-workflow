import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { UserError } from '../scripts/lib/errors.mjs';
import { draftSpec, findPlaceholders, renderTaskBook } from '../scripts/lib/templates.mjs';
import {
  appendFinding,
  appendItem,
  appendProgress,
  assertTaskId,
  completeItem,
  goalSummary,
  listLocalIssues,
  parseChecklist,
  parseFindings,
  parseProgress,
  readIssue,
  renderReport,
  scaffoldIssue,
  statusLabel,
} from '../scripts/lib/workspace.mjs';
import { displayWidth, padEnd, runToBind, slugify } from '../scripts/lib/util.mjs';

const NOW = new Date(2026, 10, 26, 15, 2);

function filledSpec(overrides = {}) {
  const spec = draftSpec({
    template: 'engineering-v2',
    taskId: 'gt-20261126-demo',
    title: '登录超时后自动重试',
    repoId: 'demo',
    bookmark: 'main',
    baseCommitId: 'a'.repeat(40),
  });
  // 把占位符换成看起来真实的值，模拟 agent 填完任务书。
  const real = JSON.parse(JSON.stringify(spec));
  real.inScope = ['src/login'];
  real.outOfScope = ['src/admin'];
  real.nonGoals = ['不改登录页样式'];
  real.ownedPaths = ['src/login'];
  real.acceptanceCriteria[0].config.command = ['pnpm', 'test'];
  real.acceptanceCriteria[1].config.description = '手动登录一次确认会重试';
  return { ...real, ...overrides };
}

function tempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gov-workflow-test-'));
}

function userError(fn) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof UserError, `应抛 UserError，实际：${String(err)}`);
    return err.message;
  }
  assert.fail('应抛 UserError');
}

test('任务号：目录名安全的前提下才接受', () => {
  assert.equal(assertTaskId('gt-20261126-login-retry'), 'gt-20261126-login-retry');
  assert.equal(assertTaskId('gt-登录重试.v2_1'), 'gt-登录重试.v2_1');
  for (const bad of ['gt-', 'gt-../x', 'gt-a/b', 'x-1', 'gt-a b', '', undefined, 'gt-.hidden']) {
    assert.throws(() => assertTaskId(bad), UserError, `应拒绝：${String(bad)}`);
  }
});

test('任务书草稿：两个模板的字段和占位符', () => {
  const base = { taskId: 'gt-x', title: '标题', repoId: 'demo', bookmark: 'main', baseCommitId: 'b'.repeat(40) };
  const v1 = draftSpec({ template: 'engineering-v1', ...base });
  const v2 = draftSpec({ template: 'engineering-v2', ...base, riskLevel: 'high' });
  assert.equal(v1.schemaVersion, 1);
  assert.equal(v1.riskLevel, undefined);
  assert.equal(v1.problem, '标题');
  assert.equal(v2.schemaVersion, 2);
  assert.equal(v2.workType, 'engineering');
  assert.equal(v2.riskLevel, 'high');
  assert.deepEqual(v2.stageChannels, {});
  // 两个模板都显式写角色：执行者默认 omp，评审者默认 claude，用字符串写法。
  assert.deepEqual(v1.agentPolicy, { executor: 'omp', reviewer: 'claude' });
  assert.deepEqual(v2.agentPolicy, { executor: 'omp', reviewer: 'claude' });
  const paths = findPlaceholders(v2);
  assert.ok(paths.includes('inScope[0]'));
  assert.ok(paths.includes('acceptanceCriteria[0].config.command[0]'));
  assert.ok(paths.includes('acceptanceCriteria[1].config.description'));
  assert.ok(!paths.includes('problem'));
  assert.deepEqual(findPlaceholders(filledSpec()), []);
  assert.ok(userError(() => draftSpec({ template: 'nope', ...base })).includes('engineering-v2'));
  assert.ok(userError(() => draftSpec({ template: 'engineering-v2', ...base, riskLevel: 'huge' })).includes('风险等级'));
});

test('任务书的人读版本：三种验收标准都带 C 编号', () => {
  const spec = filledSpec({
    acceptanceCriteria: [
      { type: 'command', criterionId: 'check', config: { command: ['pnpm', 'test'], cwd: 'review-workspace', expectedExit: 0 } },
      { type: 'artifact', criterionId: 'report', config: { path: 'out/report.md', minBytes: 10, maxBytes: 5000 } },
      { type: 'manual', criterionId: 'accept', config: { description: '手动登录一次' } },
    ],
  });
  const text = renderTaskBook(spec);
  assert.match(text, /^# 任务书：登录超时后自动重试$/m);
  assert.match(text, /- 风险等级：中/);
  assert.match(text, /- \[ \] C1 check：运行 `pnpm test`，退出码为 0/);
  assert.match(text, /- \[ \] C2 report：产物 `out\/report.md` 存在，大小 10 到 5000 字节/);
  assert.match(text, /- \[ \] C3 accept：人工验收，手动登录一次/);
  assert.deepEqual(
    parseChecklist(text).map((item) => item.id),
    ['C1', 'C2', 'C3'],
  );
});

test('任务书的人读版本：角色带模型和强度时一并印出，不写时印默认值', () => {
  const roleLine = (spec) => renderTaskBook(spec).split('\n').find((line) => line.startsWith('- 执行者：'));
  // 草稿是字符串写法：只有 agent。
  assert.equal(roleLine(filledSpec()), '- 执行者：omp　评审者：claude');
  assert.equal(roleLine(filledSpec({ agentPolicy: { executor: 'opencode', reviewer: 'codex' } })), '- 执行者：opencode　评审者：codex');
  // 对象写法：agent、模型、强度依次印出；只写模型时不印强度。
  assert.equal(
    roleLine(
      filledSpec({
        agentPolicy: {
          executor: { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4', effort: 'max' },
          reviewer: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' },
        },
      }),
    ),
    '- 执行者：omp，模型 zhipu-coding-plan/glm-5.4，强度 max　评审者：codex，模型 gpt-6.2-sol，强度 xhigh',
  );
  assert.equal(
    roleLine(filledSpec({ agentPolicy: { executor: { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4' }, reviewer: 'claude' } })),
    '- 执行者：omp，模型 zhipu-coding-plan/glm-5.4　评审者：claude',
  );
  assert.equal(roleLine(filledSpec({ agentPolicy: { executor: { agent: 'omp' }, reviewer: 'claude' } })), '- 执行者：omp　评审者：claude');
  // 不写或只写一半：缺的角色印默认值（执行者 omp，评审者 claude）。
  const absent = filledSpec();
  delete absent.agentPolicy;
  assert.equal(roleLine(absent), '- 执行者：omp　评审者：claude');
  assert.equal(roleLine(filledSpec({ agentPolicy: { reviewer: { agent: 'codex' } } })), '- 执行者：omp　评审者：codex');
  assert.equal(roleLine(filledSpec({ agentPolicy: { executor: { agent: 'claude', model: 'glm-5.4' } } })), '- 执行者：claude，模型 glm-5.4　评审者：claude');
});

test('任务书的人读版本：角色写启动命令时把命令原样印出，不印模型和强度', () => {
  const roleLineFor = (spec, role) => renderTaskBook(spec).split('\n').find((line) => line.startsWith(`- ${role}：`));
  const executor = { agent: 'claude', command: 'cloc --model deepseek-v4.1-flash --effort max' };
  const reviewer = { agent: 'claude', command: 'ckim --model k3.1-pro --effort high' };
  const line = roleLineFor(filledSpec({ agentPolicy: { executor, reviewer } }), '执行者');
  // 命令原样印出：命令里的强度不另印成「强度」，也不被拆开或改写。
  assert.equal(line, '- 执行者：claude，命令 cloc --model deepseek-v4.1-flash --effort max　评审者：claude，命令 ckim --model k3.1-pro --effort high');
  assert.ok(!line.includes('强度 '));
  // 只有一个角色写命令时，另一个角色照旧。
  assert.equal(
    roleLineFor(filledSpec({ agentPolicy: { executor, reviewer: 'codex' } }), '执行者'),
    '- 执行者：claude，命令 cloc --model deepseek-v4.1-flash --effort max　评审者：codex',
  );
});

test('任务目录：建文件、不覆盖人写的内容、重跑只补缺的', () => {
  const dir = path.join(tempRepo(), 'gt-20261126-demo');
  const spec = filledSpec();
  const first = scaffoldIssue(dir, spec, NOW);
  assert.ok(first.created.includes('goal.md') && first.created.includes('progress.md'));
  for (const name of ['goal.md', 'task-book.md', 'task-spec.json', 'plan.md', 'design.md', 'todos.md', 'progress.md', 'gaps.md', 'findings.md']) {
    assert.ok(fs.existsSync(path.join(dir, name)), `缺文件：${name}`);
  }
  fs.writeFileSync(path.join(dir, 'goal.md'), '# 目标：登录超时后自动重试\n\n用户在弱网下登录不再卡死。\n\n## 成功标准\n\n- [ ] 超时后 2 秒内重试\n- [x] 不改登录页样式\n');
  const second = scaffoldIssue(dir, spec, NOW);
  assert.deepEqual(second.created, []);
  assert.match(fs.readFileSync(path.join(dir, 'goal.md'), 'utf8'), /用户在弱网下登录不再卡死/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'task-spec.json'), 'utf8')), spec);
});

test('记录：编号递增，勾掉时写上完成日期', () => {
  const dir = path.join(tempRepo(), 'gt-20261126-demo');
  scaffoldIssue(dir, filledSpec(), NOW);
  const later = new Date(2026, 10, 27, 9, 30);
  assert.equal(appendItem(dir, 'T', '补一个用例', NOW), 'T1');
  assert.equal(appendItem(dir, 'T', '第二行\n会被压成一行', NOW), 'T2');
  assert.equal(appendItem(dir, 'G', '弱网下的表现没人测过', NOW), 'G1');
  assert.equal(appendFinding(dir, '重试逻辑已经在 src/login 里有了', NOW), 'F1');
  appendProgress(dir, { stage: '调研', text: '读完了现有代码。\n- 发现已有重试' }, NOW);
  const issue = readIssue(dir);
  assert.deepEqual(
    parseChecklist(issue.todos).map((item) => [item.id, item.checked, item.text]),
    [
      ['T1', false, '补一个用例'],
      ['T2', false, '第二行 会被压成一行'],
    ],
  );
  assert.equal(parseFindings(issue.findings)[0].id, 'F1');
  assert.deepEqual(parseProgress(issue.progress).map((entry) => entry.title), ['任务创建', '调研']);
  assert.match(issue.progress, /- 发现已有重试/);

  completeItem(dir, 'T1', later);
  completeItem(dir, 'C1', later);
  assert.equal(appendItem(dir, 'T', '再来一条', later), 'T3');
  const after = readIssue(dir);
  assert.match(after.todos, /^- \[x\] T1 \[2026-11-26 → 2026-11-27\] 补一个用例$/m);
  assert.match(after.taskBook, /^- \[x\] C1 \[2026-11-27 完成\] check：/m);
  assert.ok(userError(() => completeItem(dir, 'T1', later)).includes('已经完成过'));
  assert.ok(userError(() => completeItem(dir, 'T9', later)).includes('找不到编号'));
  assert.ok(userError(() => completeItem(dir, 'X1', later)).includes('编号要写成'));
});

test('现状报告：数字、中文名称、未登记的提示', () => {
  const dir = path.join(tempRepo(), 'gt-20261126-demo');
  scaffoldIssue(dir, filledSpec(), NOW);
  appendItem(dir, 'T', '第一条', NOW);
  appendItem(dir, 'T', '第二条', NOW);
  appendItem(dir, 'G', '一个差距', NOW);
  appendFinding(dir, '一条发现', NOW);
  appendProgress(dir, { stage: '实现', text: '写完了。' }, NOW);
  const issue = readIssue(dir);
  issue.goal = '# 目标：x\n\n> 待补：提示\n\n弱网下登录不卡死。\n\n## 成功标准\n\n- [ ] a\n- [x] b\n';

  const unregistered = renderReport(issue, null);
  assert.match(unregistered, /^任务 gt-20261126-demo：登录超时后自动重试$/m);
  assert.match(unregistered, /^目标：弱网下登录不卡死。$/m);
  assert.match(unregistered, /还没登记到 gov/);
  assert.match(unregistered, /^验收标准：共 2 条，已完成 0 条，未完成 2 条$/m);
  assert.match(unregistered, /^成功标准：共 2 条，已完成 1 条，未完成 1 条$/m);
  assert.match(unregistered, /^待办：共 2 条，已完成 0 条，未完成 2 条$/m);
  assert.match(unregistered, /  - \[ \] T1 第一条/);
  assert.match(unregistered, /^差距：共 1 条，已完成 0 条，未完成 1 条$/m);
  assert.match(unregistered, /^发现：共 1 条$/m);
  assert.match(unregistered, /^阶段进展：共 2 条$/m);
  assert.match(unregistered, /  \[2026-11-26 15:02\] 实现/);

  const summary = {
    task: { status: 'DECLARED', blockedReason: 'orca_task_create_failed' },
    presentedStatus: 'DECLARED',
    nextStep: '等待协调会话 claim',
    workflow: null,
    notifications: [
      { seq: 2, dedupeKey: 'k', subject: 'worker 启动信任门首死', detail: 'state=failed', createdAt: '2026-11-26T07:02:00.000Z' },
      { seq: 1, event: 'declared', fromStatus: null, toStatus: 'DECLARED', createdAt: '2026-11-26T07:00:00.000Z' },
    ],
  };
  const registered = renderReport(issue, summary);
  assert.match(registered, /^gov 状态：已声明（DECLARED）　卡住原因：没能登记到 Orca$/m);
  assert.match(registered, /^下一步：等待协调会话 claim$/m);
  assert.match(registered, /gov 的异常通知：/);
  assert.match(registered, /worker 启动信任门首死：state=failed/);
  assert.match(registered, /提示：派工、评审、合并目前要走协调会话/);
  assert.equal(statusLabel('CHANGES_REQUESTED'), '被打回');
  assert.equal(statusLabel('SOMETHING_NEW'), 'SOMETHING_NEW');
  assert.equal(goalSummary('# 目标\n\n> 待补：x\n'), '');
});

test('任务列表：按最近修改排序，忽略不合任务号格式的目录', () => {
  const root = tempRepo();
  const first = path.join(root, '.gov', 'issues', 'gt-20261126-a');
  const second = path.join(root, '.gov', 'issues', 'gt-20261126-b');
  scaffoldIssue(first, filledSpec({ taskId: 'gt-20261126-a' }), NOW);
  scaffoldIssue(second, filledSpec({ taskId: 'gt-20261126-b' }), new Date(2026, 10, 27));
  fs.mkdirSync(path.join(root, '.gov', 'issues', 'notes'), { recursive: true });
  const later = new Date(2026, 10, 28);
  appendProgress(first, { stage: '更新', text: '后来改过。' }, later);
  assert.deepEqual(
    listLocalIssues(root).map((issue) => issue.taskId),
    ['gt-20261126-a', 'gt-20261126-b'],
  );
  assert.deepEqual(listLocalIssues(path.join(root, 'nope')), []);
});

test('Orca 的原因里的 Run 号：终端绑在别的 Run 上时取到要改绑过去的那个，别的情况取不到', () => {
  // 2026-11-28 实测的原话：取 not Run 后面那个，也就是本项目登记的 Run，不取 bound to Run 后面那个。
  const fenced = 'consumer_fenced This caller is bound to Run run_70c54aa56a60, not Run run_00759c2af0a3';
  assert.equal(runToBind(fenced), 'run_00759c2af0a3');
  // 前面带别的文字时不受影响。
  assert.equal(runToBind(`Orca 报错 (orchestration task-create --json): ${fenced}`), 'run_00759c2af0a3');
  // bound、to、not、run 几个词的大小写、词前后的空白不影响；Run 号后面跟标点也算。
  assert.equal(runToBind('BOUND TO Run run_70c54aa56a60, NOT RUN run_00759c2af0a3.'), 'run_00759c2af0a3');
  assert.equal(runToBind('bound to Run run_70c54aa56a60, not\n  Run\trun_00759c2af0a3'), 'run_00759c2af0a3');
  // 两半必须都有：只有「not Run」的原话不取，后面跟着像 Run 号的东西也不取。
  assert.equal(runToBind('Task task_1 is in Run run_aaaa11112222, not Run run_bbbb33334444'), null);
  // 原因被截到 200 字、截断点落在 Run 号中间时取不到，所以要用没截短的原因去取。
  const long = `consumer_fenced ${'x'.repeat(120)} This caller is bound to Run run_70c54aa56a60, not Run run_00759c2af0a3`;
  assert.match(long.slice(0, 200), /not Run run_[0-9a-f]{1,11}$/, '这条用例要求截断点落在 Run 号中间');
  assert.equal(runToBind(long), 'run_00759c2af0a3');
  assert.equal(runToBind(long.slice(0, 200)), null);
  // 半个号都不取：Run 号中间夹了换行或空格，后面接了连字符，后面接了大写字母，首字母大写。
  for (const reason of [
    'bound to Run run_70c54aa56a60, not Run run_00759c2a\nf0a3',
    'bound to Run run_70c54aa56a60, not Run run_00759c 2af0a3',
    'bound to Run run_70c54aa56a60, not Run run_00759c2af0a3-2',
    'bound to Run run_70c54aa56a60, not Run run_00759c2af0a3Ab',
    'bound to Run run_70c54aa56a60, not Run RUN_00759c2af0a3',
  ]) {
    assert.equal(runToBind(reason), null, `应取不到：${JSON.stringify(reason)}`);
  }
  // 取不到：没有这句话；只有 bound to Run；not Run 后面不是 run_ 开头的 Run 号。这些情况不编造 Run 号。
  for (const reason of [
    'task_not_startable Task is not startable',
    'This caller is bound to Run run_70c54aa56a60.',
    'bound to Run run_70c54aa56a60, not Run 00759c2af0a3',
    '',
  ]) {
    assert.equal(runToBind(reason), null, `应取不到：${JSON.stringify(reason)}`);
  }
});

test('工具函数', () => {
  assert.equal(slugify('登录超时后自动重试'), 'task');
  assert.equal(slugify('Login Retry (v2)!'), 'login-retry-v2');
  assert.equal(displayWidth('待办ab'), 6);
  assert.equal(padEnd('待办', 6), '待办  ');
  assert.equal(padEnd('abcdef', 3), 'abcdef');
});
