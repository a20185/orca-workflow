/**
 * 命令路线的公共部分（command-launch.ts）：
 * - 就绪判断 classifyTerminalScreen：输入是 2026-11-28 在 Orca 1.4.280 上录到的三段画面和探针
 *   的逐次采样，都抄在 testing.ts 里。command not found 逐行判断；
 * - 请求剩余时间：等就绪的最晚时刻是绝对时刻；请求时间不够时不开终端、不挂派工，并且说明
 *   不是启动命令的问题；等到最后没有就绪而等待时间比配置的时限短的，信息只报四个数（这次等
 *   了多久、配置的时限、请求上限、开终端之前用掉的时间），事件记下等待和开终端之前用掉的时间，
 *   汇总只列每次各等了多久；
 * - 开终端并等就绪 openCommandTerminal：终端句柄在读画面之前就记进了步骤账本；就绪之前
 *   失败时终端由它自己先关掉；开终端结果不确定、终端关不掉时返回不确定；
 * - 释放回执和账本查找：哪些释放回执算完成，怎样从派工找到 gov 开的终端。
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { openDatabase } from '../../../src/db/database.ts';
import { migrate } from '../../../src/db/migrations.ts';
import { createStepLedger } from '../../../src/services/claims.ts';
import {
  attachBudget,
  ATTACH_RESERVE_MS,
  claimCommandTerminal,
  classifyTerminalScreen,
  commandReadyDeadlineMs,
  commandTerminalOfDispatch,
  commandWords,
  describeTruncatedReadyWaits,
  firstWordOf,
  isLaunchCommandWord,
  launchWordOf,
  MIN_LAUNCH_TIME_MS,
  MIN_READY_WAIT_MS,
  MIN_TIME_TO_READY_MS,
  notFoundWordOf,
  openCommandTerminal,
  REQUEST_BUDGET_MS,
  resolveReadyTimeoutMs,
  resolveRequestBudgetMs,
  reviewCommandTerminal,
  TERMINAL_CREATE_BUDGET_MS,
  truncatedReadyWaits,
  trustProvisionNote,
  truncatedWaitEventFields,
  unusableReleaseReason,
  type CommandTerminalDeps,
} from '../../../src/services/command-launch.ts';
import type { TrustProvision } from '../../../src/services/ports.ts';
import type { StepLedger } from '../../../src/services/workspaces.ts';
import {
  FakeClock,
  NOT_EXECUTED_SCREEN,
  orcaCallFailed,
  orcaExecTimeout,
  READY_SAMPLES,
  READY_SCREEN,
  READY_SCREEN_SHORT_RULE,
  SAFETY_CHECK_SCREEN,
  TerminalOrca,
  UNRELATED_NOT_FOUND_LINE,
} from './testing.ts';

// ---------------------------------------------------------------------------
// 就绪判断
// ---------------------------------------------------------------------------

const LAUNCH_COMMAND = 'ckim --model k3.1-pro --effort high';

test('就绪画面：状态栏有模型名和用量两行，判就绪', () => {
  assert.deepEqual(classifyTerminalScreen(READY_SCREEN, LAUNCH_COMMAND), { kind: 'ready' });
  assert.deepEqual(classifyTerminalScreen(READY_SCREEN_SHORT_RULE, LAUNCH_COMMAND), { kind: 'ready' }, '横线长短不影响');
});

test('命令没有被执行：command not found 里没找到的词就是启动命令的第一个词', () => {
  const missing = 'no_such_alias_xyz --model glm-5.4';
  const embedded = classifyTerminalScreen(
    ["➜  gt-probe no_such_alias_xyz --model glm-5.4", "zsh: command not found: no_such_alias_xyz", "➜  gt-probe git:(gt-probe)"],
    missing,
  );
  assert.deepEqual(embedded, { kind: 'command_not_executed', word: 'no_such_alias_xyz' });
  assert.deepEqual(classifyTerminalScreen(NOT_EXECUTED_SCREEN, missing), { kind: 'command_not_executed', word: 'no_such_alias_xyz' });
  // 同一段画面换一条启动命令：没找到的词不在它里面，就不算启动命令没有被执行。
  assert.equal(classifyTerminalScreen(NOT_EXECUTED_SCREEN, LAUNCH_COMMAND).kind, 'undetermined');
});

test('启动命令的第一个词是 shell 内置命令时，缺的是后面的命令，照样立即判命令没有被执行', () => {
  // exec claude …、command claude …、time claude …：启动命令按空白切开的每一个词都算，不只第一个。
  for (const builtin of ['exec', 'command', 'time']) {
    const command = `${builtin} claude --model glm-5.4`;
    assert.deepEqual(classifyTerminalScreen(['zsh: command not found: claude'], command), { kind: 'command_not_executed', word: 'claude' }, builtin);
    // 内置命令自己缺，或者少了第一个字符，也认得。
    assert.deepEqual(classifyTerminalScreen([`zsh: command not found: ${builtin}`], command), { kind: 'command_not_executed', word: builtin });
    assert.deepEqual(classifyTerminalScreen([`zsh: command not found: ${builtin.slice(1)}`], command), { kind: 'command_not_executed', word: builtin.slice(1) });
  }
  // 后面的参数缺失也算；噪声行排在不相干的命令前面，不挡它。
  assert.deepEqual(classifyTerminalScreen([UNRELATED_NOT_FOUND_LINE, 'zsh: command not found: glm-5.4'], 'time cglm --model glm-5.4'), {
    kind: 'command_not_executed',
    word: 'glm-5.4',
  });
  // 别名在、它展开后的命令缺失（别名展开成的东西 gov 不知道），这种认不出，只能等到时限。
  assert.equal(classifyTerminalScreen(['zsh: command not found: node'], 'exec cglm --model glm-5.4').kind, 'undetermined');
});

test('commandWords 和 launchWordOf：启动命令里的词，以及它少了第一个字符的形态', () => {
  assert.deepEqual(commandWords('  exec   claude --model glm-5.4  '), ['exec', 'claude', '--model', 'glm-5.4']);
  assert.deepEqual(commandWords('   '), []);
  assert.deepEqual(launchWordOf('claude', 'exec claude --model x'), { word: 'claude', position: 2, firstCharEaten: false });
  assert.deepEqual(launchWordOf('xec', 'exec claude'), { word: 'exec', position: 1, firstCharEaten: true });
  assert.deepEqual(launchWordOf('laude', 'exec claude'), { word: 'claude', position: 2, firstCharEaten: true });
  assert.equal(launchWordOf('aude', 'exec claude'), null, '少了不止一个字符不认');
  assert.equal(launchWordOf('x', 'exec a'), null, '只有一个字符的词不认去掉第一个字符的形态');
  assert.equal(launchWordOf('pyenv', 'exec claude'), null);
  assert.equal(launchWordOf('claude', ''), null);
});

test('停在安全确认上：Accessing workspace: 或 Quick safety check', () => {
  const embedded = classifyTerminalScreen(
    ["➜  ws-untrusted cglm --model glm-5.4 --effort low", " Accessing workspace:", " Quick safety check: Is this a project you created or one you trust?"],
    LAUNCH_COMMAND,
  );
  assert.deepEqual(embedded, { kind: 'safety_check' });
  assert.deepEqual(classifyTerminalScreen(SAFETY_CHECK_SCREEN, LAUNCH_COMMAND), { kind: 'safety_check' });
  assert.deepEqual(classifyTerminalScreen([' Accessing workspace:'], LAUNCH_COMMAND), { kind: 'safety_check' }, '只出现前一句也算');
  assert.deepEqual(classifyTerminalScreen([' Quick safety check: Is this a project you created or one you trust?'], LAUNCH_COMMAND), {
    kind: 'safety_check',
  });
});

test('探针的逐次采样：第 0.3 秒是空的输出流，判不出；2.9 秒起每次都是就绪', () => {
  assert.equal(READY_SAMPLES.length, 11, '探针一共采样 11 次');
  const first = READY_SAMPLES[0];
  assert.ok(first !== undefined);
  assert.equal(first.source, 'stream');
  assert.deepEqual(classifyTerminalScreen(first.lastLines, LAUNCH_COMMAND), { kind: 'undetermined' }, '终端刚开出来时读到的空输出流');
  for (const sample of READY_SAMPLES.slice(1)) {
    assert.equal(sample.source, 'screen');
    assert.deepEqual(classifyTerminalScreen(sample.lastLines, LAUNCH_COMMAND), { kind: 'ready' }, `第 ${sample.sec} 秒的采样`);
  }
});

test('判断就绪不依赖行数：画面多几行、少几行，只要状态栏那两行在就绪', () => {
  // 实测就绪画面在 10 行和 11 行之间变（phase0-probes.md 第三节）。
  for (const extra of [0, 1, 4, 30]) {
    const preamble = Array.from({ length: extra }, (_, index) => `  tip: something useful ${index}`);
    assert.deepEqual(classifyTerminalScreen([...preamble, ...READY_SCREEN], LAUNCH_COMMAND), { kind: 'ready' }, `前面多 ${extra} 行`);
  }
  // 状态栏拆在不同位置：只有模型名那一行，没有用量，不算就绪；反过来也不算。
  assert.deepEqual(classifyTerminalScreen([READY_SCREEN[2] ?? ''], LAUNCH_COMMAND), { kind: 'undetermined' });
  assert.deepEqual(classifyTerminalScreen([READY_SCREEN[3] ?? ''], LAUNCH_COMMAND), { kind: 'undetermined' });
});

test('画面带控制序列、行首行尾有空白时判断不变', () => {
  const colored = READY_SCREEN.map((line) => `\x1b[32m${line}\x1b[0m`);
  assert.deepEqual(classifyTerminalScreen(colored, LAUNCH_COMMAND), { kind: 'ready' });
  assert.deepEqual(classifyTerminalScreen(['\x1b[1m zsh: command not found: laude \x1b[0m'], 'claude --model x'), {
    kind: 'command_not_executed',
    word: 'laude',
  });
  assert.deepEqual(classifyTerminalScreen(['\x1b]0;title\x07  Accessing workspace:'], LAUNCH_COMMAND), { kind: 'safety_check' });
});

test('命令少了第一个字符：bash 写法也能带出那个词；别的画面判不出', () => {
  assert.deepEqual(classifyTerminalScreen(['bash: laude: command not found'], 'claude --model x'), { kind: 'command_not_executed', word: 'laude' });
  assert.deepEqual(classifyTerminalScreen(['bash: kim: command not found'], LAUNCH_COMMAND), { kind: 'command_not_executed', word: 'kim' });
  assert.deepEqual(classifyTerminalScreen(['/bin/sh: 3: cglm: not found'], LAUNCH_COMMAND), { kind: 'undetermined' }, 'sh 的说法没有录到过，不猜');
  assert.deepEqual(classifyTerminalScreen([], LAUNCH_COMMAND), { kind: 'undetermined' });
  assert.deepEqual(classifyTerminalScreen(['➜  gt-probe git:(gt-probe)'], LAUNCH_COMMAND), { kind: 'undetermined' }, '回到 shell 提示符，没有别的线索');
});

test('command not found 逐行判断：登录 shell 的噪声行在前、启动命令自己的那一行在后，立即认出来', () => {
  // 登录 shell 启动时报的噪声留在画面上，随后启动命令自己的 command not found 出现在下面。
  const screen = [`➜  ws ${LAUNCH_COMMAND}`, UNRELATED_NOT_FOUND_LINE, 'zsh: command not found: kim'];
  assert.deepEqual(classifyTerminalScreen(screen, LAUNCH_COMMAND), { kind: 'command_not_executed', word: 'kim' }, '噪声行不挡后面的行');
  // 只有噪声行时不算命令没有被执行，画面照常判断。
  assert.deepEqual(classifyTerminalScreen([UNRELATED_NOT_FOUND_LINE, ...READY_SCREEN], LAUNCH_COMMAND), { kind: 'ready' });
  assert.deepEqual(classifyTerminalScreen([UNRELATED_NOT_FOUND_LINE, ' Accessing workspace:'], LAUNCH_COMMAND), { kind: 'safety_check' });
  assert.deepEqual(classifyTerminalScreen([UNRELATED_NOT_FOUND_LINE], LAUNCH_COMMAND), { kind: 'undetermined' });
});

test('notFoundWordOf：zsh 和 bash 两种写法都带得出那个词，别的话不算', () => {
  assert.equal(notFoundWordOf('zsh: command not found: pyenv'), 'pyenv');
  assert.equal(notFoundWordOf('bash: laude: command not found'), 'laude');
  assert.equal(notFoundWordOf('\x1b[1m zsh: command not found: laude \x1b[0m'), 'laude', '先去掉控制序列和首尾空白');
  assert.equal(notFoundWordOf('/bin/sh: 3: cglm: not found'), null, 'sh 的说法没有录到过，不猜');
  assert.equal(notFoundWordOf('➜  gt-probe git:(gt-probe)'), null);
});

test('没找到的词是不是启动命令：等于第一个词，或者少了第一个字符', () => {
  assert.equal(firstWordOf(LAUNCH_COMMAND), 'ckim');
  assert.equal(firstWordOf(`  ${LAUNCH_COMMAND}  `), 'ckim', '首尾空白不算');
  assert.equal(isLaunchCommandWord('ckim', LAUNCH_COMMAND), true, '别名不存在');
  assert.equal(isLaunchCommandWord('kim', LAUNCH_COMMAND), true, '第一个字符被启动提示吃掉');
  assert.equal(isLaunchCommandWord('pyenv', LAUNCH_COMMAND), false, '登录 shell 启动时自己报的，不是启动命令');
  assert.equal(isLaunchCommandWord('ckimx', LAUNCH_COMMAND), false, '多一个字符也不是');
  assert.equal(isLaunchCommandWord('kim', 'kim --model x'), true);
  assert.equal(isLaunchCommandWord('m', 'kim --model x'), false, '少了不止一个字符不认');
});

// ---------------------------------------------------------------------------
// 请求剩余时间
// ---------------------------------------------------------------------------

test('等就绪的时限和请求上限：取配置的值，不是正数按没有配置处理', () => {
  assert.equal(resolveReadyTimeoutMs(undefined), 60_000);
  assert.equal(resolveReadyTimeoutMs(5_000), 5_000);
  assert.equal(resolveReadyTimeoutMs(0), 60_000);
  assert.equal(resolveReadyTimeoutMs(Number.NaN), 60_000);
  assert.equal(resolveRequestBudgetMs(undefined), REQUEST_BUDGET_MS);
  assert.equal(resolveRequestBudgetMs(300_000), 300_000, '不经宿主直接调用服务的调用方可以放宽');
  assert.equal(resolveRequestBudgetMs(0), REQUEST_BUDGET_MS);
  assert.equal(resolveRequestBudgetMs(Number.NaN), REQUEST_BUDGET_MS);
});

test('几个常数的依据：挂派工预留 13 秒是最慢一次的 1.5 倍向下取整，等就绪至少留 5 秒', () => {
  // 2026-11-29 在 Orca 1.4.280 上六次实测挂派工 8394、8328、8361、8324、8791、8735 毫秒，
  // 最慢 8791 毫秒；它的 1.5 倍是 13.2 秒，13 秒是向下取整。
  assert.equal(ATTACH_RESERVE_MS, 13_000);
  assert.equal(ATTACH_RESERVE_MS, Math.floor((8_791 * 1.5) / 1000) * 1000, '最慢一次的 1.5 倍向下取整到秒');
  assert.ok(ATTACH_RESERVE_MS / 8_791 >= 1.47, `预留只有最慢一次的 ${ATTACH_RESERVE_MS / 8_791} 倍`);
  // 开终端实测 0.2 到 0.4 秒，留 1 秒。判定就绪实测最慢一次正常启动 2.9 秒，另有一次超过
  // 6.4 秒还没有就绪，留 5 秒。
  assert.equal(TERMINAL_CREATE_BUDGET_MS, 1_000);
  assert.equal(MIN_READY_WAIT_MS, 5_000);
  assert.equal(MIN_TIME_TO_READY_MS, TERMINAL_CREATE_BUDGET_MS + MIN_READY_WAIT_MS);
  assert.equal(MIN_LAUNCH_TIME_MS, MIN_TIME_TO_READY_MS + ATTACH_RESERVE_MS);
  // 宿主单个请求 30 秒时，开终端之前的时间最多用 30 − 19 = 11 秒。
  assert.equal(REQUEST_BUDGET_MS - MIN_LAUNCH_TIME_MS, 11_000);
});

test('等就绪的最晚时刻是绝对时刻：请求开始时刻加请求上限，减去挂派工的预留', () => {
  assert.equal(commandReadyDeadlineMs(1_000_000, 30_000), 1_000_000 + 30_000 - ATTACH_RESERVE_MS);
  assert.equal(commandReadyDeadlineMs(1_000_000, 300_000), 1_000_000 + 300_000 - ATTACH_RESERVE_MS);
});

test('挂派工之前：请求剩余时间不少于预留才挂，时限取步骤时限和剩余时间里小的那个', (t) => {
  const clock = new FakeClock();
  t.mock.method(Date, 'now', () => clock.now);
  const readyDeadlineMs = commandReadyDeadlineMs(clock.now, REQUEST_BUDGET_MS);
  // 刚开始：请求剩 30 秒，步骤时限 25 秒更短。
  assert.deepEqual(attachBudgetFor(readyDeadlineMs, 25_000), { ok: true, stepTimeoutMs: 25_000 });
  // 用掉 16 秒：请求剩 14 秒，比步骤时限短，也比预留多，还挂。
  clock.advance(16_000);
  assert.deepEqual(attachBudgetFor(readyDeadlineMs, 25_000), { ok: true, stepTimeoutMs: 14_000 });
  // 用掉 17 秒：请求剩 13 秒，正好是预留，还挂。
  clock.advance(1_000);
  assert.deepEqual(attachBudgetFor(readyDeadlineMs, 25_000), { ok: true, stepTimeoutMs: ATTACH_RESERVE_MS });
  // 再少一毫秒就不挂，并且说明不是启动命令的问题、不计入启动尝试次数。
  clock.advance(1);
  const refused = attachBudgetFor(readyDeadlineMs, 25_000);
  assert.equal(refused.ok, false, JSON.stringify(refused));
  if (!refused.ok) {
    assert.ok(refused.message.includes('请求剩余时间不够，没有挂派工'), refused.message);
    assert.ok(refused.message.includes('只剩 13.0 秒'), refused.message);
    assert.ok(refused.message.includes('少于挂派工的预留 13 秒'), refused.message);
    assert.ok(refused.message.includes('不计入启动尝试次数'), refused.message);
  }
  // 请求时间早就过了：剩余时间不写成负数。
  clock.advance(60_000);
  const late = attachBudgetFor(readyDeadlineMs, 25_000);
  if (late.ok) {
    assert.fail('请求时间已过还不拒');
  } else {
    assert.ok(late.message.includes('只剩 0 秒'), late.message);
  }
});

function attachBudgetFor(readyDeadlineMs: number, stepTimeoutMs: number) {
  return attachBudget(readyDeadlineMs, stepTimeoutMs);
}

// ---------------------------------------------------------------------------
// 开终端并等就绪
// ---------------------------------------------------------------------------

/** 把四个动作按顺序记下来的假账本，单据内容也留着。 */
function recordingLedger(): StepLedger & { readonly log: string[]; readonly confirmed: Array<{ stage: string; refs: Record<string, unknown> }> } {
  const log: string[] = [];
  const confirmed: Array<{ stage: string; refs: Record<string, unknown> }> = [];
  return {
    log,
    confirmed,
    begin(stage) {
      log.push(`begin:${stage}`);
      return stage;
    },
    confirm(operationId, stage, refs) {
      log.push(`confirm:${stage}`);
      confirmed.push({ stage, refs });
    },
    fail(operationId, stage, code, message) {
      log.push(`fail:${stage}:${code}:${message}`);
    },
    uncertain(operationId, stage, message) {
      log.push(`uncertain:${stage}:${message}`);
    },
  };
}

/** 一个带终端方法的假 Orca，画面由用例摆放。 */
function orcaWithScreens(screens: Array<readonly string[]>): TerminalOrca {
  const orca = new TerminalOrca();
  orca.terminals.screens = [...screens];
  return orca;
}

const INPUT = { worktree: 'path:/tmp/gov-ws', command: 'ckim --model k3.1-pro --effort high', title: 'gov executor gt-1', refs: { taskId: 'gt-1' } };

/** 不说自己写哪个文件的信任预置。 */
const TRUST_UNKNOWN: TrustProvision = async () => ({ cleanup: async () => {} });

interface LaunchOptions {
  readonly readyTimeoutMs?: number;
  readonly command?: string;
  readonly stepTimeoutMs?: number;
  /** 等就绪的最晚时刻。不传就是一小时之后，等于不受请求时间限制。 */
  readonly readyDeadlineMs?: number;
  /** 请求开始的时刻。不传就是现在；超时的信息里要报开终端之前用掉了多少请求时间。 */
  readonly requestStartedAt?: number;
  readonly trustProvision?: Pick<TrustProvision, 'configFile'>;
}

function launch(orca: TerminalOrca, ledger: StepLedger, options: LaunchOptions = {}) {
  const deps: CommandTerminalDeps = {
    orca,
    ledger,
    stepTimeoutMs: options.stepTimeoutMs ?? 1_000,
    readyTimeoutMs: options.readyTimeoutMs ?? 1_000,
    readyDeadlineMs: options.readyDeadlineMs ?? Date.now() + 3_600_000,
    requestStartedAt: options.requestStartedAt ?? Date.now(),
  };
  return openCommandTerminal(deps, {
    ...INPUT,
    command: options.command ?? INPUT.command,
    trustNote: trustProvisionNote(options.trustProvision ?? TRUST_UNKNOWN),
  });
}

test('开出的终端句柄先记进步骤账本，再去读画面', async () => {
  const orca = orcaWithScreens([[], READY_SCREEN]);
  const ledger = recordingLedger();
  orca.terminals.afterRead = () => {
    // 第一次读画面的时候，账本里必须已经有带句柄的确认记录。
    const recorded = ledger.confirmed.find((entry) => entry.stage === 'terminal-create');
    assert.ok(recorded !== undefined, '读画面之前 terminal-create 应当已经确认');
    assert.equal(recorded.refs['terminal'], 'term-1');
    assert.equal(recorded.refs['command'], INPUT.command, '命令原样记进账本');
    assert.equal(recorded.refs['worktree'], INPUT.worktree);
    assert.equal(recorded.refs['title'], INPUT.title);
  };
  const opened = await launch(orca, ledger, { readyTimeoutMs: 200 });
  assert.ok(opened.ok);
  assert.equal(opened.terminal.handle, 'term-1');
  assert.deepEqual(ledger.log, [
    'begin:terminal-create',
    'confirm:terminal-create',
    'begin:agent-ready',
    'confirm:agent-ready',
  ]);
  const ready = ledger.confirmed.find((entry) => entry.stage === 'agent-ready');
  assert.equal(typeof ready?.refs['waitedMs'], 'number', '记下等了多久，集成测试和排障用');
  assert.equal(orca.terminals.readCalls.length, 2, '第一次读到空的输出流，第二次读到就绪画面');
  assert.equal(orca.terminals.readCalls[0]?.limit, 80);
  assert.deepEqual(orca.terminals.closeCalls, []);
});

test('就绪之前失败：终端由这里先关掉，再交给调用方', async () => {
  const cases = [
    {
      name: '命令没有被执行',
      screen: ['➜  gt-probe no_such_alias_xyz --model glm-5.4', 'zsh: command not found: no_such_alias_xyz'],
      command: 'no_such_alias_xyz --model glm-5.4',
    },
    {
      name: '停在安全确认上',
      screen: [' Accessing workspace:', ' Quick safety check: Is this a project you created or one you trust?'],
      command: INPUT.command,
    },
    { name: '一直判不出', screen: ['➜  gt-probe git:(gt-probe)'], command: INPUT.command },
  ];
  for (const { name, screen, command } of cases) {
    const orca = orcaWithScreens([screen]);
    const ledger = recordingLedger();
    const opened = await launch(orca, ledger, { readyTimeoutMs: 120, command });
    assert.ok(!opened.ok, `${name}: ${JSON.stringify(opened)}`);
    assert.equal(opened.uncertain, false, name);
    assert.equal(opened.budget, false, name);
    assert.equal(opened.stage, 'agent_ready', name);
    assert.equal(opened.code, 'E_CLAIM_PREP_FAILED', name);
    assert.deepEqual(orca.terminals.closeCalls, ['term-1'], `${name}: 就绪之前失败时终端先关掉`);
    assert.ok(ledger.log.some((line) => line.startsWith('fail:agent-ready:E_CLAIM_PREP_FAILED:')), `${name}: 等就绪的失败记进账本`);
    assert.equal(ledger.log.at(-1), 'confirm:terminal-close', `${name}: 关终端的结果记进账本`);
  }
});

test('就绪之前失败时的原因：命令没有被执行，两种可能都说出来', async () => {
  const missing = await launch(
    orcaWithScreens([['zsh: command not found: no_such_alias_xyz']]),
    recordingLedger(),
    { command: 'no_such_alias_xyz --model glm-5.4' },
  );
  assert.ok(!missing.ok);
  assert.ok(missing.message.includes('命令没有被执行'), missing.message);
  assert.ok(missing.message.includes('「command not found」'), missing.message);
  assert.ok(missing.message.includes('别名不存在'), missing.message);
  assert.ok(missing.message.includes('登录 shell'), missing.message);
  assert.ok(missing.message.includes('启动提示'), missing.message);
  assert.ok(missing.message.includes('第一个字符被它吃掉'), missing.message);
  assert.ok(missing.message.includes('「no_such_alias_xyz」'), missing.message);
  assert.ok(missing.message.includes('多半是别名不存在'), missing.message);

  // 命令的第一个字符被吃掉：ckim 变成 kim。错误信息点出少了一个字符，两种可能仍然都写着。
  const eaten = await launch(orcaWithScreens([['zsh: command not found: kim']]), recordingLedger(), {});
  assert.ok(!eaten.ok);
  assert.ok(eaten.message.includes('「kim」'), eaten.message);
  assert.ok(eaten.message.includes('比命令的第一个词「ckim」少了第一个字符'), eaten.message);
  assert.ok(eaten.message.includes('别名不存在'), eaten.message);
  assert.ok(eaten.message.includes('启动提示'), eaten.message);
});

test('和启动命令无关的 command not found：只记录，接着等；随后就绪就是就绪', async () => {
  // 登录 shell 启动时自己报的，2026-11-29 评审时在本机见到的一行。
  const withNoise = ['➜  ws ckim --model k3.1-pro', UNRELATED_NOT_FOUND_LINE];
  const readyAtOnce = await launch(orcaWithScreens([[...withNoise, ...READY_SCREEN]]), recordingLedger(), { readyTimeoutMs: 200 });
  assert.ok(readyAtOnce.ok, '那一行还留在画面上，agent 已经就绪');

  const readyLater = await launch(orcaWithScreens([withNoise, [...withNoise, ...READY_SCREEN]]), recordingLedger(), { readyTimeoutMs: 200 });
  assert.ok(readyLater.ok);
  assert.equal(readyLater.ok ? readyLater.terminal.handle : undefined, 'term-1');
});

test('和启动命令无关的 command not found，等到时限也没就绪：不立刻判失败，那一行写进超时的信息', async () => {
  const orca = orcaWithScreens([['➜  ws ckim --model k3.1-pro', UNRELATED_NOT_FOUND_LINE, '➜  ws']]);
  const opened = await launch(orca, recordingLedger(), { readyTimeoutMs: 120 });
  assert.ok(!opened.ok);
  assert.equal(opened.stage, 'agent_ready');
  assert.ok(opened.message.includes('命令没有在 0.1 秒内启动一个 agent'), opened.message);
  assert.ok(!opened.message.includes('命令没有被执行'), opened.message);
  assert.ok(opened.message.includes('等待期间终端里还出现过别的 command not found'), opened.message);
  assert.ok(opened.message.includes('pyenv'), opened.message);
  assert.ok(opened.message.includes('没找到的词不在启动命令里'), opened.message);
  assert.equal(orca.terminals.screenReads.length >= 2, true, '读到时限，不是一读到就失败');
});

test('噪声行在前、启动命令自己的 command not found 在后：一读到就判命令没有被执行，不会等到时限', async () => {
  const orca = orcaWithScreens([['➜  ws ckim --model k3.1-pro --effort high', UNRELATED_NOT_FOUND_LINE, 'zsh: command not found: kim']]);
  const opened = await launch(orca, recordingLedger(), { readyTimeoutMs: 120 });

  assert.ok(!opened.ok);
  assert.equal(opened.stage, 'agent_ready');
  assert.ok(opened.message.includes('命令没有被执行'), opened.message);
  assert.ok(opened.message.includes('「kim」'), opened.message);
  assert.ok(opened.message.includes('少了第一个字符'), opened.message);
  // 两种行分开说：这条是命令没有被执行，不把噪声行列进来。
  assert.ok(!opened.message.includes('pyenv'), opened.message);
  assert.equal(orca.terminals.screenReads.length, 1, '一读到就判出来');
  assert.deepEqual(orca.terminals.closeCalls, ['term-1']);
});

test('启动命令是 exec claude …，缺的是 claude：一读到就判命令没有被执行，信息说它是启动命令里的第 2 个词', async () => {
  // 以前只认启动命令的第一个词，这种情形被当成噪声，要到时限才失败，信息里还写着「没找到的不是启动命令」。
  const orca = orcaWithScreens([[UNRELATED_NOT_FOUND_LINE, 'zsh: command not found: claude']]);
  const opened = await launch(orca, recordingLedger(), { command: 'exec claude --model glm-5.4', readyTimeoutMs: 120 });

  assert.ok(!opened.ok);
  assert.equal(opened.stage, 'agent_ready');
  assert.ok(opened.message.includes('命令没有被执行'), opened.message);
  assert.ok(opened.message.includes('「claude」'), opened.message);
  assert.ok(opened.message.includes('它是启动命令里的第 2 个词'), opened.message);
  assert.ok(opened.message.includes('别名不存在或者程序没有安装'), opened.message);
  assert.ok(!opened.message.includes('启动提示'), `第一个词不是缺的那个，不再说启动提示的事: ${opened.message}`);
  assert.ok(!opened.message.includes('pyenv'), opened.message);
  assert.equal(orca.terminals.screenReads.length, 1, '一读到就判出来');
});

test('就绪之前失败时的原因：停在安全确认上，说明是 gov 没有预置信任，并说出信任预置写到了哪个文件', async () => {
  const orca = orcaWithScreens([[' Accessing workspace:', ' /tmp/ws', ' Quick safety check: Is this a project you created or one you trust?']]);
  const configFile = '/Users/someone/.claude/.claude.json';
  const opened = await launch(orca, recordingLedger(), {
    trustProvision: Object.assign(async () => ({ cleanup: async () => {} }), { configFile: () => configFile }),
  });
  assert.ok(!opened.ok);
  assert.ok(opened.message.includes('停在了安全确认上'), opened.message);
  assert.ok(opened.message.includes('Accessing workspace:'), opened.message);
  assert.ok(opened.message.includes('Quick safety check'), opened.message);
  assert.ok(opened.message.includes('没有预置信任'), opened.message);
  assert.ok(opened.message.includes('gov 自己的问题'), opened.message);
  assert.ok(opened.message.includes(`gov 把这个工作区的信任预置写到了 ${configFile}`), opened.message);
  assert.ok(opened.message.includes('和启动命令起的 Claude Code 读的配置文件是不是同一个'), opened.message);
  assert.ok(opened.message.includes('CLAUDE_CONFIG_DIR'), opened.message);

  // 信任预置不说自己写哪个文件：照实说不知道，仍然提醒核对。
  const unknown = await launch(orcaWithScreens([[' Accessing workspace:']]), recordingLedger(), {});
  assert.ok(!unknown.ok);
  assert.ok(unknown.message.includes('gov 不知道它写到了哪个文件'), unknown.message);
  assert.ok(unknown.message.includes('是不是同一个'), unknown.message);
});

test('等到时限还判不出：写明命令没有在多少秒内启动，带上读到的最后几行', async () => {
  const orca = orcaWithScreens([['➜  gt-probe some-output', '', 'last line']]);
  const opened = await launch(orca, recordingLedger(), { readyTimeoutMs: 120 });
  assert.ok(!opened.ok);
  assert.ok(opened.message.includes('命令没有在 0.1 秒内启动一个 agent'), opened.message);
  assert.ok(opened.message.includes('终端最后几行: ➜  gt-probe some-output | last line'), opened.message);
  assert.ok(orca.terminals.screenReads.length >= 2, '判不出就接着读到时限');
});

test('等满时限时的画面末尾最多 8 行，每行最多 160 个字符', async () => {
  const lines = Array.from({ length: 12 }, (_, index) => `  line ${index} ${'x'.repeat(200)}`);
  const opened = await launch(orcaWithScreens([lines]), recordingLedger(), { readyTimeoutMs: 120 });
  assert.ok(!opened.ok);
  const tail = /终端最后几行: (.*)。$/.exec(opened.message)?.[1]?.split(' | ') ?? [];
  assert.equal(tail.length, 8);
  assert.deepEqual(tail[0]?.slice(0, 7), 'line 4 ');
  assert.ok(tail.every((line) => line.length === 161), '160 个字符加省略号');
});

test('时限是整秒时错误信息里写整秒', async () => {
  const opened = await launch(orcaWithScreens([['➜  gt-probe']]), recordingLedger(), { readyTimeoutMs: 1_000 });
  assert.ok(!opened.ok);
  assert.ok(opened.message.includes('命令没有在 1 秒内启动一个 agent'), opened.message);
});

test('读画面失败不结束等待：记下原因读到时限，原因进错误信息', async () => {
  const orca = orcaWithScreens([READY_SCREEN]);
  orca.terminals.readErrorEvery = orcaCallFailed('terminal read', 'Orca 报错 (terminal read): runtime_down');
  const opened = await launch(orca, recordingLedger(), { readyTimeoutMs: 120 });
  assert.ok(!opened.ok);
  assert.ok(opened.message.includes('命令没有在 0.1 秒内启动一个 agent'), opened.message);
  assert.ok(opened.message.includes('最后一次读终端失败'), opened.message);
  assert.ok(opened.message.includes('runtime_down'), opened.message);
  assert.ok(orca.terminals.screenReads.length >= 2, '读失败不结束等待，接着读到时限');

  // 只失败一次：后面的画面照常读，就绪了就是就绪。
  const flaky = orcaWithScreens([[], READY_SCREEN]);
  flaky.terminals.readErrorNext = orcaCallFailed('terminal read', 'Orca 报错 (terminal read): runtime_down');
  const recovered = await launch(flaky, recordingLedger(), { readyTimeoutMs: 1_000 });
  assert.ok(recovered.ok);
});

test('开终端这一步确定失败：记失败，什么都没关，不返回不确定', async () => {
  const orca = orcaWithScreens([READY_SCREEN]);
  orca.terminals.createError = orcaCallFailed('terminal create', 'Orca 报错 (terminal create): selector_not_found selector_not_found');
  const ledger = recordingLedger();
  const opened = await launch(orca, ledger, {});
  assert.ok(!opened.ok);
  assert.equal(opened.uncertain, false);
  assert.equal(opened.budget, false);
  assert.equal(opened.stage, 'terminal_create');
  assert.equal(opened.code, 'E_ORCA_CALL_FAILED');
  assert.ok(opened.message.includes('开终端失败'), opened.message);
  assert.ok(opened.message.includes('selector_not_found'), opened.message);
  assert.equal(orca.terminals.readCalls.length, 0);
  assert.deepEqual(orca.terminals.closeCalls, []);
  assert.deepEqual(ledger.log, [
    'begin:terminal-create',
    `fail:terminal-create:E_ORCA_CALL_FAILED:${orca.terminals.createError.message}`,
  ]);
});

test('开终端这一步结果不确定：账本记结果不确定，返回不确定为真，没有终端可关', async () => {
  // 步骤时限先到：服务层判超时（E_TIMEOUT）。
  const hanging = orcaWithScreens([READY_SCREEN]);
  hanging.terminals.createHang = true;
  const hangLedger = recordingLedger();
  const timedOut = await launch(hanging, hangLedger, { stepTimeoutMs: 20 });
  assert.ok(!timedOut.ok);
  assert.equal(timedOut.uncertain, true);
  assert.equal(timedOut.stage, 'terminal_create');
  assert.equal(timedOut.code, 'E_TIMEOUT');
  assert.ok(timedOut.message.includes('开终端结果不确定'), timedOut.message);
  assert.deepEqual(hanging.terminals.closeCalls, []);
  assert.equal(hangLedger.log.at(-1)?.startsWith('uncertain:terminal-create:'), true, hangLedger.log.join(' | '));

  // 适配器的进程被超时杀死：回执永远不知道来没来。
  const killed = orcaWithScreens([READY_SCREEN]);
  killed.terminals.createError = orcaExecTimeout('terminal create', '剧本注入的 exec 超时');
  const killedLedger = recordingLedger();
  const execTimedOut = await launch(killed, killedLedger, {});
  assert.ok(!execTimedOut.ok);
  assert.equal(execTimedOut.uncertain, true);
  assert.equal(killedLedger.log.at(-1)?.startsWith('uncertain:terminal-create:'), true, killedLedger.log.join(' | '));
});

test('就绪之前失败、终端又关不掉：返回不确定为真，错误信息带着终端句柄', async () => {
  const orca = orcaWithScreens([['zsh: command not found: ckim']]);
  orca.terminals.closeError = orcaCallFailed('terminal close', 'Orca 报错 (terminal close): runtime_down');
  const ledger = recordingLedger();
  const opened = await launch(orca, ledger, {});
  assert.ok(!opened.ok);
  assert.equal(opened.uncertain, true);
  assert.ok(opened.message.includes('命令没有被执行'), opened.message);
  assert.ok(opened.message.includes('关终端 term-1 失败'), opened.message);
  assert.ok(opened.message.includes('runtime_down'), opened.message);
  // 没关掉的那一单记成结果不确定，不留成失败：人关掉终端之后还要能对它标记失败。
  assert.ok(ledger.log.some((line) => line.startsWith('uncertain:terminal-close:')), ledger.log.join(' | '));
  assert.ok(!ledger.log.includes('confirm:terminal-close'));
});

test('同一次启动里关两次终端只关一次', async () => {
  const orca = orcaWithScreens([READY_SCREEN]);
  const ledger = recordingLedger();
  const opened = await launch(orca, ledger, {});
  assert.ok(opened.ok);
  assert.deepEqual(await opened.terminal.close('first'), { ok: true });
  assert.deepEqual(await opened.terminal.close('second'), { ok: true });
  assert.deepEqual(orca.terminals.closeCalls, ['term-1']);
  assert.deepEqual(orca.terminals.statusReads, [{ terminal: 'term-1', limit: 5 }], '第二次调用不再读状态');
  assert.equal(ledger.log.filter((line) => line === 'confirm:terminal-close').length, 1);
  assert.deepEqual(ledger.confirmed.find((entry) => entry.stage === 'terminal-close')?.refs, {
    taskId: 'gt-1',
    reason: 'first',
    terminal: 'term-1',
    closed: true,
  });
});

test('关终端之前先读一次状态：终端已经退出就不再关，账本里记着它已经不在了', async () => {
  const orca = orcaWithScreens([READY_SCREEN]);
  orca.terminals.afterRead = () => {
    // 就绪之后终端自己退出了，例如派工停掉时随之退出。
    orca.terminals.markExited('term-1');
  };
  const ledger = recordingLedger();
  const opened = await launch(orca, ledger, {});
  assert.ok(opened.ok);
  assert.deepEqual(orca.terminals.statusReads, [], '启动过程里不读状态，只在关之前读');
  assert.deepEqual(await opened.terminal.close('no_longer_needed'), { ok: true });
  assert.deepEqual(orca.terminals.statusReads, [{ terminal: 'term-1', limit: 5 }], '关之前读一次状态');
  assert.deepEqual(orca.terminals.closeCalls, [], '已经退出的终端不再关');
  assert.deepEqual(ledger.confirmed.find((entry) => entry.stage === 'terminal-close')?.refs, {
    taskId: 'gt-1',
    reason: 'no_longer_needed',
    terminal: 'term-1',
    closed: true,
    alreadyExited: true,
  });
});

test('关终端之前读不到状态时照常去关：关的结果才是这一步的结果', async () => {
  const orca = orcaWithScreens([READY_SCREEN]);
  const ledger = recordingLedger();
  const opened = await launch(orca, ledger, {});
  assert.ok(opened.ok);
  orca.terminals.readErrorEvery = orcaCallFailed('terminal read', 'Orca 报错 (terminal read): runtime_down');
  assert.deepEqual(await opened.terminal.close('reason'), { ok: true }, '状态读不出来，关成功了就是关掉了');
  assert.deepEqual(orca.terminals.statusReads, [{ terminal: 'term-1', limit: 5 }], '状态读过一次，失败了');
  assert.deepEqual(orca.terminals.closeCalls, ['term-1']);
  assert.ok(ledger.log.includes('confirm:terminal-close'));
});

// ---------------------------------------------------------------------------
// 请求时间不够
// ---------------------------------------------------------------------------

test('开终端之前请求时间不够：不开终端、不记账，说明原因，不是启动命令的问题', async (t) => {
  const clock = new FakeClock();
  t.mock.method(Date, 'now', () => clock.now);
  const requestStartedAt = clock.now;
  // 建工作区、容器、信任预置用掉了 14 秒：到等就绪的最晚时刻只剩 3 秒，放不下开终端和等待（要 6 秒）。
  clock.advance(14_000);
  const readyDeadlineMs = commandReadyDeadlineMs(requestStartedAt, REQUEST_BUDGET_MS);
  const orca = orcaWithScreens([READY_SCREEN]);
  const ledger = recordingLedger();
  const opened = await launch(orca, ledger, { readyDeadlineMs });

  assert.ok(!opened.ok);
  assert.equal(opened.budget, true);
  assert.equal(opened.uncertain, false);
  assert.equal(opened.stage, 'request_budget');
  assert.equal(opened.code, 'E_CLAIM_PREP_FAILED');
  assert.ok(opened.message.includes('请求剩余时间不够，没有开终端'), opened.message);
  assert.ok(opened.message.includes('只剩 16 秒'), opened.message);
  assert.ok(opened.message.includes('命令路线至少需要 19 秒'), opened.message);
  assert.ok(opened.message.includes('等就绪至少 5 秒'), opened.message);
  assert.equal(opened.truncatedWait, null, '没有开终端，谈不上截短');
  assert.ok(opened.message.includes('不计入启动尝试次数'), opened.message);
  assert.deepEqual(orca.terminals.createCalls, [], '没有开终端');
  assert.deepEqual(ledger.log, [], '步骤账本里什么都没记');

  // 剩下的正好放得下开终端和最少的等待（6 秒）时就开。
  clock.now = readyDeadlineMs - MIN_TIME_TO_READY_MS;
  const justEnough = await launch(orcaWithScreens([READY_SCREEN]), recordingLedger(), { readyDeadlineMs });
  assert.ok(justEnough.ok);
});

test('开终端用的时间比留的多，剩下的不够等就绪：记下原因，关掉终端，按请求时间不够处理', async (t) => {
  const clock = new FakeClock();
  t.mock.method(Date, 'now', () => clock.now);
  const readyDeadlineMs = clock.now + MIN_TIME_TO_READY_MS;
  const orca = orcaWithScreens([READY_SCREEN]);
  // 实测开终端 0.2 到 0.4 秒；这里让它用掉 2.5 秒，到最晚时刻只剩 3.5 秒，不够等就绪（要 5 秒）。
  orca.terminals.clock = clock;
  orca.terminals.createMs = 2_500;
  const ledger = recordingLedger();
  const opened = await launch(orca, ledger, { readyDeadlineMs, readyTimeoutMs: 60_000 });

  assert.ok(!opened.ok);
  assert.equal(opened.budget, true);
  assert.equal(opened.uncertain, false);
  assert.equal(opened.stage, 'request_budget');
  assert.ok(opened.message.includes('请求剩余时间不够，没有等就绪'), opened.message);
  // 两个数分开说：到等就绪的最晚时刻只剩 3.5 秒，本次请求还剩 16.5 秒。
  assert.ok(opened.message.includes('到等就绪的最晚时刻只剩 3.5 秒'), opened.message);
  assert.ok(opened.message.includes('本次请求还剩 16.5 秒'), opened.message);
  assert.ok(opened.message.includes('不够等就绪（至少 5 秒）'), opened.message);
  assert.ok(opened.message.includes('不计入启动尝试次数'), opened.message);
  assert.equal(opened.truncatedWait, null, '没有等，不是截短后超时');
  assert.ok(opened.message.includes('终端已经关掉'), opened.message);
  assert.deepEqual(orca.terminals.screenReads, [], '没有读画面');
  assert.deepEqual(orca.terminals.closeCalls, ['term-1']);
  assert.ok(ledger.log.some((line) => line.startsWith('fail:agent-ready:E_CLAIM_PREP_FAILED:请求剩余时间不够')), ledger.log.join(' | '));
  assert.equal(ledger.log.at(-1), 'confirm:terminal-close');
});

test('等到最后没有就绪而等待时间比配置的时限短：信息只报四个数，不说原因', async (t) => {
  const clock = new FakeClock();
  t.mock.method(Date, 'now', () => clock.now);
  // 生产的数：请求上限 30 秒，配置的时限 60 秒。开终端之前用掉 11 秒，到等就绪的最晚时刻还剩 6 秒；
  // 每次读画面时钟走 4 秒，读两次就过了最晚时刻。
  const requestStartedAt = clock.now;
  clock.advance(11_000);
  const readyDeadlineMs = commandReadyDeadlineMs(requestStartedAt, REQUEST_BUDGET_MS);
  const orca = orcaWithScreens([['➜  gt-probe git:(gt-probe)']]);
  orca.terminals.clock = clock;
  orca.terminals.readMs = 4_000;
  const ledger = recordingLedger();
  const opened = await launch(orca, ledger, { requestStartedAt, readyDeadlineMs, readyTimeoutMs: 60_000 });

  assert.ok(!opened.ok);
  assert.equal(opened.budget, false, '终端已经开了，这一次仍然算一次启动尝试，否则会无限重试');
  assert.equal(opened.uncertain, false);
  assert.equal(opened.stage, 'agent_ready');
  assert.equal(orca.terminals.screenReads.length, 2);
  assert.ok(clock.now > readyDeadlineMs, '没有读到最晚时刻之后还接着等');
  // 四个数：这次等了 6 秒，配置的时限 60 秒，请求上限 30 秒，开终端之前用掉 11 秒。
  assert.ok(opened.message.includes('命令没有在 6 秒内启动一个 agent'), opened.message);
  assert.ok(opened.message.includes('这次等了 6 秒，配置的时限是 60 秒；本次请求的上限是 30 秒，开终端之前用掉了 11 秒'), opened.message);
  // 不说原因。生产里请求上限 30 秒、配置的时限 60 秒，每一次等就绪超时都是这一种，其中也有命令
  // 真的起不来的那一种，光看等待的时间分不出是哪一种。
  assert.ok(!opened.message.includes('是因为'), opened.message);
  assert.ok(!opened.message.includes('不能判断'), opened.message);
  assert.deepEqual(opened.truncatedWait, { waitedMs: 6_000, configuredMs: 60_000, beforeOpenMs: 11_000 });
  assert.ok(ledger.log.some((line) => line.startsWith('fail:agent-ready:E_CLAIM_PREP_FAILED:') && line.includes('开终端之前用掉了 11 秒')), ledger.log.join(' | '));
  assert.deepEqual(orca.terminals.closeCalls, ['term-1'], '终端关掉，调用方照常回滚');
});

test('开终端之前只用了 0.3 秒，等到最后也没有就绪：信息里同样只有这四个数', async (t) => {
  // 评审第三轮代入过的情形。等待短是因为请求上限减去留给挂派工的时间，和开终端之前用了多少
  // 关系不大；以前的那句因果在这种情形下不成立。
  const clock = new FakeClock();
  t.mock.method(Date, 'now', () => clock.now);
  const requestStartedAt = clock.now;
  clock.advance(300);
  const readyDeadlineMs = commandReadyDeadlineMs(requestStartedAt, REQUEST_BUDGET_MS);
  // 画面是一行状态栏加一行判断不认识的文字：有模型名那一行，没有用量那一行。
  const orca = orcaWithScreens([['[glm-5.4] │ repo git:(main)', '➜  something unrecognized']]);
  orca.terminals.clock = clock;
  orca.terminals.readMs = 20_000;
  const opened = await launch(orca, recordingLedger(), { requestStartedAt, readyDeadlineMs, readyTimeoutMs: 60_000 });

  assert.ok(!opened.ok);
  assert.equal(orca.terminals.screenReads.length, 1);
  assert.deepEqual(opened.truncatedWait, { waitedMs: 16_700, configuredMs: 60_000, beforeOpenMs: 300 });
  assert.ok(opened.message.includes('命令没有在 16.7 秒内启动一个 agent'), opened.message);
  assert.ok(opened.message.includes('这次等了 16.7 秒，配置的时限是 60 秒；本次请求的上限是 30 秒，开终端之前用掉了 0.3 秒'), opened.message);
  assert.ok(!opened.message.includes('是因为'), opened.message);
  assert.ok(!opened.message.includes('不能判断'), opened.message);
});

test('等就绪等到配置的时限才超时：信息里不提请求时间，也不带截短的事实', async () => {
  // 配置的时限 0.1 秒，到最晚时刻的时间远多于它：等待没有被请求上限截短。
  const orca = orcaWithScreens([['➜  gt-probe git:(gt-probe)']]);
  const opened = await launch(orca, recordingLedger(), { readyTimeoutMs: 120 });

  assert.ok(!opened.ok);
  assert.ok(opened.message.includes('命令没有在 0.1 秒内启动一个 agent'), opened.message);
  assert.ok(!opened.message.includes('配置的上限'), opened.message);
  assert.equal(opened.truncatedWait, null);
});

test('等就绪的时间被截短，但判出来的是别的原因：不算截短后超时', async (t) => {
  const clock = new FakeClock();
  t.mock.method(Date, 'now', () => clock.now);
  const readyDeadlineMs = clock.now + 6_000;
  // 安全确认一读就判出来，等待时间虽然被截短（6 秒，不到配置的 60 秒），失败的原因不是超时。
  // （这里的假终端不带动时钟，靠一读就判出来结束等待。）
  const safety = await launch(orcaWithScreens([[' Accessing workspace:']]), recordingLedger(), { readyDeadlineMs, readyTimeoutMs: 60_000 });
  assert.ok(!safety.ok);
  assert.equal(safety.truncatedWait, null);
  assert.ok(!safety.message.includes('配置的上限'), safety.message);
});

test('等待的时间和开终端之前用掉的时间记进事件；汇总时只列每次各等了多久', async (t) => {
  const clock = new FakeClock();
  t.mock.method(Date, 'now', () => clock.now);
  const notReady = [['➜  gt-probe git:(gt-probe)']];
  const requestStartedAt = clock.now;
  clock.advance(11_000);
  const slowOrca = orcaWithScreens(notReady);
  slowOrca.terminals.clock = clock;
  slowOrca.terminals.readMs = 4_000;
  const truncated = await launch(slowOrca, recordingLedger(), {
    requestStartedAt,
    readyDeadlineMs: commandReadyDeadlineMs(requestStartedAt, REQUEST_BUDGET_MS),
    readyTimeoutMs: 60_000,
  });
  // 等到配置的时限才超时的一次：时限 0.1 秒，到最晚时刻的时间远多于它。时钟是假的，读画面要让时钟往前走。
  const quickOrca = orcaWithScreens(notReady);
  quickOrca.terminals.clock = clock;
  quickOrca.terminals.readMs = 100;
  const notTruncated = await launch(quickOrca, recordingLedger(), { readyTimeoutMs: 120 });
  assert.ok(!truncated.ok && !notTruncated.ok);

  assert.deepEqual(truncatedWaitEventFields(truncated), { readyWaitTruncated: true, readyWaitMs: 6_000, readyTimeoutMs: 60_000, beforeOpenMs: 11_000 });
  assert.deepEqual(truncatedWaitEventFields(notTruncated), {}, '不是这一种的失败，事件里不带这四个键');

  // 汇总只列时间，不断言原因。
  const note = describeTruncatedReadyWaits([
    { waitedMs: 6_000, configuredMs: 60_000, beforeOpenMs: 11_000 },
    { waitedMs: 5_500, configuredMs: 60_000, beforeOpenMs: 12_000 },
  ]);
  assert.equal(note, '其中 2 次等就绪各等了 6 秒、5.5 秒');
  assert.equal(describeTruncatedReadyWaits([]), null, '一次都没有时没有这句话');

  // 从库里的 claim_worker_start 事件读回来：别的任务的事件、不带这些键的事件都不算。
  const db = openDatabase(':memory:');
  try {
    migrate(db);
    const insertTask = db.prepare(
      "INSERT INTO tasks (task_id, spec_hash, status, target_json, declared_session, created_at, updated_at) VALUES (?, 'h', 'ACTIVE', '{}', 's', ?, ?)",
    );
    insertTask.run('gt-t1', new Date().toISOString(), new Date().toISOString());
    insertTask.run('gt-t2', new Date().toISOString(), new Date().toISOString());
    const insertEvent = db.prepare('INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    const attempt = (claimId: string, extra: Record<string, unknown>): string => JSON.stringify({ claimId, attempt: 1, dispatchId: null, state: 'error', ...extra });
    insertEvent.run('gt-t1', 'claim_worker_start', 's', attempt('gcl_a', truncatedWaitEventFields(truncated)), 'h', new Date().toISOString());
    insertEvent.run('gt-t1', 'claim_worker_start', 's', attempt('gcl_b', truncatedWaitEventFields(notTruncated)), 'h', new Date().toISOString());
    insertEvent.run('gt-t1', 'claim_worker_start', 's', attempt('gcl_c', { readyWaitTruncated: true, readyWaitMs: 5_500, readyTimeoutMs: 60_000, beforeOpenMs: 9_000 }), 'h', new Date().toISOString());
    insertEvent.run('gt-t2', 'claim_worker_start', 's', attempt('gcl_d', truncatedWaitEventFields(truncated)), 'h', new Date().toISOString());
    insertEvent.run('gt-t1', 'claim_released', 's', JSON.stringify({ readyWaitTruncated: true }), 'h', new Date().toISOString());
    assert.deepEqual(truncatedReadyWaits(db, 'gt-t1'), [
      { waitedMs: 6_000, configuredMs: 60_000, beforeOpenMs: 11_000 },
      { waitedMs: 5_500, configuredMs: 60_000, beforeOpenMs: 9_000 },
    ]);
    assert.deepEqual(truncatedReadyWaits(db, 'gt-t2'), [{ waitedMs: 6_000, configuredMs: 60_000, beforeOpenMs: 11_000 }]);
    assert.deepEqual(truncatedReadyWaits(db, 'gt-t3'), []);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 释放回执和账本查找
// ---------------------------------------------------------------------------

test('释放回执：released、already_released、retained 加两种原因算完成，别的都不算', () => {
  assert.equal(unusableReleaseReason({ state: 'released' }), null);
  assert.equal(unusableReleaseReason({ state: 'already_released' }), null);
  assert.equal(unusableReleaseReason({ state: 'retained', reason: 'external_terminal' }), null, '挂在 gov 开的终端上的派工');
  assert.equal(unusableReleaseReason({ state: 'retained', reason: 'ownership_transferred' }), null, '终端归属转给了后续派工');
  assert.ok(unusableReleaseReason({ state: 'retained' })?.includes('释放回执是 retained，不是'), 'retained 没带原因不算完成');
  assert.ok(unusableReleaseReason({ state: 'retained', reason: 'something_new' })?.includes('retained、something_new'), '不认识的原因不算完成');
  assert.ok(unusableReleaseReason({ state: 'failed' })?.includes('释放回执是 failed'), '别的状态不算完成');
});

test('claimCommandTerminal：只认确认过的 terminal-create，账本里记着已关时 closed 为真', () => {
  const db = openDatabase(':memory:');
  try {
    migrate(db);
    assert.equal(claimCommandTerminal(db, 'gcl_none'), null);
    const ledger = createStepLedger(db, 'gcl_term');
    const createOp = ledger.begin('terminal-create', { command: 'cglm' });
    assert.equal(claimCommandTerminal(db, 'gcl_term'), null, '开单还没有确认，句柄没有落账');
    ledger.confirm(createOp, 'terminal-create', { terminal: 'term_9' });
    assert.deepEqual(claimCommandTerminal(db, 'gcl_term'), { handle: 'term_9', closed: false });
    const closeOp = ledger.begin('terminal-close', { terminal: 'term_9' });
    ledger.uncertain(closeOp, 'terminal-close', '没关掉');
    assert.deepEqual(claimCommandTerminal(db, 'gcl_term'), { handle: 'term_9', closed: false }, '没关掉的那一单不算关掉');
    const cleanupOp = ledger.begin('terminal-cleanup', { terminal: 'term_9' });
    ledger.confirm(cleanupOp, 'terminal-cleanup', { terminal: 'term_9', closed: true });
    assert.deepEqual(claimCommandTerminal(db, 'gcl_term'), { handle: 'term_9', closed: true });

    // 评审的派工：终端句柄在这个任务的 review_created 事件里，按任务号和 reviewId 找。
    const insertTask = db.prepare(
      "INSERT INTO tasks (task_id, spec_hash, status, target_json, declared_session, created_at, updated_at) VALUES (?, 'h', 'ACTIVE', '{}', 's', ?, ?)",
    );
    insertTask.run('gt-r1', new Date().toISOString(), new Date().toISOString());
    insertTask.run('gt-r2', new Date().toISOString(), new Date().toISOString());
    const insert = db.prepare('INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run('gt-r1', 'review_created', 's', JSON.stringify({ reviewId: 'grv_1', dispatchId: 'ctx_rev_1', launchTerminal: 'term_r1' }), 'h', new Date().toISOString());
    insert.run('gt-r1', 'review_created', 's', JSON.stringify({ reviewId: 'grv_2', dispatchId: 'ctx_rev_2' }), 'h', new Date().toISOString());
    // 另一个任务里有一个同名的评审号：按任务过滤，不会串。
    insert.run('gt-r2', 'review_created', 's', JSON.stringify({ reviewId: 'grv_1', dispatchId: 'ctx_other', launchTerminal: 'term_other' }), 'h', new Date().toISOString());
    assert.deepEqual(commandTerminalOfDispatch(db, 'gt-r1', 'ctx_rev_1'), {
      handle: 'term_r1',
      owner: { kind: 'review', reviewId: 'grv_1' },
    });
    assert.equal(commandTerminalOfDispatch(db, 'gt-r2', 'ctx_rev_1'), null, '派工不属于这个任务的事件');
    assert.equal(commandTerminalOfDispatch(db, 'gt-r1', 'ctx_rev_2'), null, '评审者不走命令路线时没有终端');
    assert.equal(commandTerminalOfDispatch(db, 'gt-r1', 'ctx_none'), null);
    assert.equal(reviewCommandTerminal(db, 'gt-r1', 'grv_1'), 'term_r1');
    assert.equal(reviewCommandTerminal(db, 'gt-r2', 'grv_1'), 'term_other', '同名的评审号各归各的任务');
    assert.equal(reviewCommandTerminal(db, 'gt-r1', 'grv_2'), null);
    assert.equal(reviewCommandTerminal(db, 'gt-r1', 'grv_none'), null);
  } finally {
    db.close();
  }
});
