/**
 * 命令路线在适配层传给 Orca 的参数（假 CLI，不依赖真实 Orca 桌面）：
 * - terminalCreate：terminal create --worktree path:<选择器> --title <标题> --command <命令> --json，
 *   命令是单独一个 argv 元素，原样交给 Orca，不经 shell、不解析、不补参数；
 * - terminalClose：terminal close --terminal <句柄> --json；
 * - terminalRead：画面 tail 和 status、source 原样带回；
 * - workerStart 复用终端：--terminal <句柄>，不带 --agent、--model、--effort；
 * - 启动命令不能是空的或只有空白，也不能含换行；不设长度上限；
 * - worker-release 的回执带 reason；对 gov 开的终端上还在运行的派工 worker-stop，回执是
 *   ok:false 加 result（没有 error 对象），适配层按调用失败抛出；
 * - 动词白名单只放行 terminal read、create、close，terminal 的其他子命令仍被拒，且不派生进程。
 * 回执形状取自 2026-11-28、29 两天在 Orca 1.4.280 上的探针记录（.gov/issues/
 * gt-20261127-role-command/evidence/ 下的 command-launch-probe.json 和
 * command-route-lifecycle.md）：开终端的 result 里只有 terminal 一个键。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { assertOrcaVerbAllowed, createOrcaAdapter, OrcaAdapterError } from '../../../src/adapters/orca.ts';
import { GovError } from '../../../src/domain/errors.ts';

const FAKE_CLI = fileURLToPath(new URL('./fake-orca-cli.mjs', import.meta.url));
fs.chmodSync(FAKE_CLI, 0o755);

interface ScenarioRule {
  readonly envelope: unknown;
  readonly exitCode?: number;
}

const scenarioDirs: string[] = [];

function installScenario(rules: Record<string, ScenarioRule>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-orca-terminal-'));
  scenarioDirs.push(dir);
  const scenarioPath = path.join(dir, 'scenario.json');
  fs.writeFileSync(scenarioPath, JSON.stringify(rules));
  process.env['GOV_FAKE_ORCA_SCENARIO'] = scenarioPath;
  const logPath = path.join(dir, 'calls.log');
  process.env['GOV_FAKE_ORCA_LOG'] = logPath;
  return logPath;
}

function readLoggedArgv(logPath: string): string[][] {
  if (!fs.existsSync(logPath)) {
    return [];
  }
  return fs
    .readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as string[]);
}

function callsOf(logPath: string, subVerb: string): string[][] {
  return readLoggedArgv(logPath).filter((argv) => argv[0] === 'terminal' && argv[1] === subVerb);
}

after(() => {
  for (const dir of scenarioDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const STATUS_READY: ScenarioRule = {
  envelope: { ok: true, result: { app: { running: true }, runtime: { state: 'ready', reachable: true } } },
};

const COMMAND = 'ckim --model k3.1-pro --effort high';

const CREATED: ScenarioRule = {
  envelope: { id: 'req-1', ok: true, result: { terminal: { handle: 'term_5b1c' } }, _meta: { runtimeId: 'runtime-1' } },
};

/** 读一个运行中的终端：画面末尾几行照 2026-11-29 实测的记录。 */
const READ_RUNNING: ScenarioRule = {
  envelope: {
    ok: true,
    result: {
      terminal: {
        handle: 'term_5b1c',
        tail: ['  [glm-5.4] │ repo git:(main)', '  Context ░░░░░░░░░░ 0%'],
        status: 'running',
        source: 'screen',
        nextCursor: null,
      },
    },
  },
};

test('terminalRead：关掉的终端回 status exited、来源是输出流、没有画面', async () => {
  installScenario({
    status: STATUS_READY,
    'terminal read': {
      envelope: { ok: true, result: { terminal: { handle: 'term_5b1c', tail: [], status: 'exited', source: 'stream', nextCursor: null } } },
    },
  });
  const read = await createOrcaAdapter({ orcaPath: FAKE_CLI }).terminalRead({ terminal: 'term_5b1c', limit: 5 });
  assert.equal(read.raw.terminal.status, 'exited');
  assert.equal(read.raw.terminal.source, 'stream');
  assert.deepEqual(read.raw.terminal.tail, []);
});

test('workerStop 对 gov 开的终端上还在运行的派工：回执是 ok:false 加 result，没有 error 对象，按调用失败抛出', async () => {
  // 2026-11-29 实测回执（evidence/command-route-lifecycle.md 第三节第 1 步）。
  installScenario({
    status: STATUS_READY,
    'orchestration worker-stop': {
      envelope: {
        ok: false,
        result: {
          dispatchId: 'ctx_ab12',
          state: 'stop_unknown',
          alreadySettled: false,
          processAction: 'none',
          lastError: 'The worker terminal is external; no terminal was closed.',
        },
      },
      exitCode: 1,
    },
  });
  await assert.rejects(createOrcaAdapter({ orcaPath: FAKE_CLI }).workerStop('ctx_ab12'), (err: unknown) => {
    assert.ok(err instanceof OrcaAdapterError, String(err));
    assert.equal(err.code, 'E_ORCA_CALL_FAILED');
    assert.equal(err.detail.exitCode, 1, '是确定的调用失败，不是进程被超时杀死');
    assert.equal(err.detail.orcaErrorCode, undefined, '回执里没有 error 对象，也就没有上游错误码');
    // 信息里只有「unknown」：state 和 lastError 在 result 里，适配层不读，原文留在 detail.output。
    assert.ok(err.message.includes('unknown'), err.message);
    assert.ok(String(err.detail.output).includes('The worker terminal is external'), '原文留在 detail.output');
    return true;
  });
});

test('workerRelease：retained 和它的 reason 从回执里带出来', async () => {
  // 2026-11-29 实测：挂在 gov 开的终端上的派工，释放回 retained、external_terminal。
  installScenario({
    status: STATUS_READY,
    'orchestration worker-release': {
      envelope: { ok: true, result: { dispatchId: 'ctx_ab12', state: 'retained', reason: 'external_terminal', processAction: 'none' } },
    },
  });
  const released = await createOrcaAdapter({ orcaPath: FAKE_CLI }).workerRelease('ctx_ab12');
  assert.equal(released.raw.state, 'retained');
  assert.equal(released.raw.reason, 'external_terminal');
  assert.equal(released.raw.alreadySettled, undefined);
});

test('terminalCreate：参数逐个交给 Orca，命令是单独一个 argv 元素，句柄取自 result.terminal.handle', async () => {
  const logPath = installScenario({ status: STATUS_READY, 'terminal create': CREATED });
  const created = await createOrcaAdapter({ orcaPath: FAKE_CLI }).terminalCreate({
    worktree: 'path:/tmp/gov-ws',
    title: 'gov executor gt-1',
    command: COMMAND,
  });
  assert.equal(created.ok, true);
  assert.equal(created.raw.handle, 'term_5b1c');
  assert.equal(created.raw.terminal?.handle, 'term_5b1c');
  assert.deepEqual(callsOf(logPath, 'create'), [
    [
      'terminal',
      'create',
      '--worktree',
      'path:/tmp/gov-ws',
      '--title',
      'gov executor gt-1',
      '--command',
      COMMAND,
      '--json',
    ],
  ]);
});

test('terminalCreate：命令原样交给 Orca，带引号、管道、分号也不拆开、不改动', async () => {
  const logPath = installScenario({ status: STATUS_READY, 'terminal create': CREATED });
  const command = `cc --model "glm 5.4" --effort 'max'; echo done | tee log`;
  await createOrcaAdapter({ orcaPath: FAKE_CLI }).terminalCreate({ worktree: 'path:/tmp/w', title: 't', command });
  const argv = callsOf(logPath, 'create')[0];
  assert.ok(argv !== undefined);
  assert.equal(argv[argv.indexOf('--command') + 1], command, '命令是一个 argv 元素，逐字相同');
  assert.equal(argv.length, 9);
});

test('terminalCreate：句柄在回执顶层时也认；两种都没有按结构校验失败处理', async () => {
  let logPath = installScenario({ status: STATUS_READY, 'terminal create': { envelope: { ok: true, result: { handle: 'term_top' } } } });
  const topLevel = await createOrcaAdapter({ orcaPath: FAKE_CLI }).terminalCreate({ worktree: 'path:/tmp/w', title: 't', command: 'cglm' });
  assert.equal(topLevel.raw.handle, 'term_top');

  logPath = installScenario({ status: STATUS_READY, 'terminal create': { envelope: { ok: true, result: { terminals: [{ handle: 'term_x' }] } } } });
  await assert.rejects(
    createOrcaAdapter({ orcaPath: FAKE_CLI }).terminalCreate({ worktree: 'path:/tmp/w', title: 't', command: 'cglm' }),
    (err: unknown) => {
      assert.ok(err instanceof OrcaAdapterError, String(err));
      assert.equal(err.code, 'E_ORCA_SCHEMA');
      assert.ok(err.message.includes('回执里没有终端句柄'), err.message);
      assert.ok(err.detail.output?.includes('terminals'), '失败时带着回执原文');
      return true;
    },
  );
  assert.equal(callsOf(logPath, 'create').length, 1);
});

test('terminalCreate：Orca 不认这个工作区（selector_not_found）时按调用失败抛出，带上 Orca 的错误码', async () => {
  const logPath = installScenario({
    status: STATUS_READY,
    'terminal create': {
      envelope: { ok: false, error: { code: 'selector_not_found', message: 'selector_not_found' } },
      exitCode: 1,
    },
  });
  await assert.rejects(
    createOrcaAdapter({ orcaPath: FAKE_CLI }).terminalCreate({ worktree: 'path:/tmp/unknown', title: 't', command: 'cglm' }),
    (err: unknown) => {
      assert.ok(err instanceof OrcaAdapterError, String(err));
      assert.equal(err.code, 'E_ORCA_CALL_FAILED');
      assert.equal(err.detail.orcaErrorCode, 'selector_not_found');
      assert.equal(err.detail.exitCode, 1);
      return true;
    },
  );
  assert.equal(callsOf(logPath, 'create').length, 1);
});

test('terminalCreate、terminalClose：必填参数缺失时不派生进程', async () => {
  const logPath = installScenario({
    status: STATUS_READY,
    'terminal create': CREATED,
    'terminal close': { envelope: { ok: true, result: {} } },
    'terminal read': READ_RUNNING,
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });
  for (const input of [
    { worktree: '', title: 't', command: 'cglm' },
    { worktree: 'path:/tmp/w', title: '', command: 'cglm' },
    { worktree: 'path:/tmp/w', title: 't', command: '' },
  ]) {
    await assert.rejects(adapter.terminalCreate(input), (err: unknown) => err instanceof GovError && err.code === 'E_REQUEST_INVALID');
  }
  await assert.rejects(adapter.terminalClose(''), (err: unknown) => err instanceof GovError && err.code === 'E_REQUEST_INVALID');
  // 日志文件只在第一次派生进程时才出现，单看「日志里没有」说明不了什么。所以再做一次合法调用：
  // 适配器每个实例先查一次运行时状态，日志里只有这一次查询和这一次读，才说明上面四次都没有派生。
  await adapter.terminalRead({ terminal: 'term_5b1c' });
  assert.deepEqual(readLoggedArgv(logPath), [
    ['status', '--json'],
    ['terminal', 'read', '--terminal', 'term_5b1c', '--limit', '200', '--json'],
  ], '参数校验先于派生进程');
});

test('terminalCreate：命令不能是空的或只有空白，也不能含换行；不设长度上限', async () => {
  const logPath = installScenario({ status: STATUS_READY, 'terminal create': CREATED });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });
  for (const [command, needle] of [
    ['   ', '不能是空的或只有空白'],
    ['cglm --model glm-5.4\nclaude --effort low', '不能含换行'],
    ['cglm --model glm-5.4\r', '不能含换行'],
  ] as const) {
    await assert.rejects(
      adapter.terminalCreate({ worktree: 'path:/tmp/w', title: 't', command }),
      (err: unknown) => err instanceof GovError && err.code === 'E_REQUEST_INVALID' && err.message.includes(needle),
      command,
    );
  }
  // 很长的命令原样是一个 argv 元素。
  const long = `cglm --model glm-5.4 --effort low ${'--setting x='.repeat(600)}end`;
  assert.ok(long.length > 5000);
  await adapter.terminalCreate({ worktree: 'path:/tmp/w', title: 't', command: long });
  const argv = readLoggedArgv(logPath).at(-1);
  assert.equal(argv?.[argv.indexOf('--command') + 1], long);
});

test('terminalClose：terminal close --terminal <句柄> --json，只认 ok:true', async () => {
  let logPath = installScenario({ status: STATUS_READY, 'terminal close': { envelope: { ok: true, result: { closed: true } } } });
  const closed = await createOrcaAdapter({ orcaPath: FAKE_CLI }).terminalClose('term_5b1c');
  assert.equal(closed.ok, true);
  assert.deepEqual(closed.raw, { closed: true }, '回执里有什么字段原样带回');
  assert.deepEqual(callsOf(logPath, 'close'), [['terminal', 'close', '--terminal', 'term_5b1c', '--json']]);

  logPath = installScenario({
    status: STATUS_READY,
    'terminal close': { envelope: { ok: false, error: { code: 'terminal_not_found', message: 'no such terminal' } }, exitCode: 1 },
  });
  await assert.rejects(createOrcaAdapter({ orcaPath: FAKE_CLI }).terminalClose('term_gone'), (err: unknown) => {
    assert.ok(err instanceof OrcaAdapterError, String(err));
    assert.equal(err.code, 'E_ORCA_CALL_FAILED');
    assert.equal(err.detail.orcaErrorCode, 'terminal_not_found');
    return true;
  });
});

test('terminalRead：画面 tail 和 status、source 原样带回，nextCursor 为 null 时归一成 undefined', async () => {
  const logPath = installScenario({
    status: STATUS_READY,
    'terminal read': {
      envelope: {
        ok: true,
        result: {
          terminal: {
            handle: 'term_5b1c',
            tail: ['  [glm-5.4] │ gt-probe git:(gt-probe)', '  Context ░░░░░░░░░░ 0%'],
            status: 'running',
            source: 'screen',
            nextCursor: null,
          },
        },
      },
    },
  });
  const read = await createOrcaAdapter({ orcaPath: FAKE_CLI }).terminalRead({ terminal: 'term_5b1c', limit: 80 });
  assert.equal(read.raw.terminal.handle, 'term_5b1c');
  assert.deepEqual(read.raw.terminal.tail, ['  [glm-5.4] │ gt-probe git:(gt-probe)', '  Context ░░░░░░░░░░ 0%']);
  assert.equal(read.raw.terminal.status, 'running');
  assert.equal(read.raw.terminal.source, 'screen');
  assert.equal(read.raw.terminal.nextCursor, undefined);
  assert.deepEqual(callsOf(logPath, 'read'), [['terminal', 'read', '--terminal', 'term_5b1c', '--limit', '80', '--json']]);
});

test('workerStart 复用终端：只带 --terminal，不带 --agent、--model、--effort', async () => {
  const logPath = installScenario({
    status: STATUS_READY,
    'orchestration worker-start': {
      envelope: {
        ok: true,
        result: { dispatchId: 'ctx_ab12', taskId: 'task_1', runId: 'run_1', state: 'ready', terminal: 'term_5b1c' },
      },
    },
  });
  const started = await createOrcaAdapter({ orcaPath: FAKE_CLI }).workerStart({
    task: 'task_1',
    worktree: 'path:/tmp/gov-ws',
    terminal: 'term_5b1c',
    retryOf: 'ctx_old',
    run: 'run_1',
  });
  assert.equal(started.raw.state, 'ready');
  assert.equal(started.raw.terminalHandle, 'term_5b1c', '挂派工的回执里终端句柄就是传入的那个');
  const argv = readLoggedArgv(logPath).find((call) => call[1] === 'worker-start');
  assert.ok(argv !== undefined);
  assert.deepEqual(argv, [
    'orchestration',
    'worker-start',
    '--task',
    'task_1',
    '--retry-of',
    'ctx_old',
    '--terminal',
    'term_5b1c',
    '--worktree',
    'path:/tmp/gov-ws',
    '--run',
    'run_1',
    '--json',
  ]);
});

test('动词白名单：terminal read、create、close 放行，terminal 的其他子命令仍被拒且不派生进程', async () => {
  for (const args of [
    ['terminal', 'read', '--terminal', 'term_1'],
    ['terminal', 'create', '--worktree', 'path:/tmp/w'],
    ['terminal', 'close', '--terminal', 'term_1'],
  ]) {
    assert.doesNotThrow(() => assertOrcaVerbAllowed(args), `应放行: ${args.join(' ')}`);
  }
  const logPath = installScenario({ status: STATUS_READY, 'terminal read': READ_RUNNING });
  for (const args of [
    ['terminal', 'send', '--terminal', 'term_1', '--text', 'x'],
    ['terminal', 'list', '--json'],
    ['terminal', 'kill', '--terminal', 'term_1'],
  ]) {
    assert.throws(
      () => assertOrcaVerbAllowed(args),
      (err: unknown) => err instanceof OrcaAdapterError && err.code === 'E_ORCA_FORBIDDEN_VERB',
      `应拒绝: ${args.join(' ')}`,
    );
  }
  // 白名单的检查先于派生进程。日志文件只在第一次派生进程时才出现，单看「日志里没有」说明不了
  // 什么；再做一次合法调用，日志里只有它，才说明上面被拒的三个都没有派生。
  await createOrcaAdapter({ orcaPath: FAKE_CLI }).terminalRead({ terminal: 'term_1' });
  assert.deepEqual(readLoggedArgv(logPath), [
    ['status', '--json'],
    ['terminal', 'read', '--terminal', 'term_1', '--limit', '200', '--json'],
  ]);
});
