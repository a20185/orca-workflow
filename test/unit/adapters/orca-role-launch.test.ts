/**
 * 任务书角色配置的适配层单测（假 CLI，不依赖真实 Orca 桌面，也不启动任何 worker）：
 * - workerStart 的 model/effort：有值才传 --model/--effort，紧跟 --agent；没值时 argv
 *   与加入这两个参数之前逐字一致；空的或只有空白、复用终端（terminal）时都直接拒绝；
 * - agentInstalled：派生 `agent installed --json`，返回 agents[].id；回执结构不对或
 *   Orca 报错时失败，不放行；
 * - 动词白名单只放行 agent installed，agent 的其他子命令仍被拒。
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

/** 各用例放场景文件和调用记录的临时目录，全部用例结束后删除。 */
const scenarioDirs: string[] = [];

function installScenario(rules: Record<string, ScenarioRule>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-orca-role-'));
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

function workerStartArgv(logPath: string): string[] {
  const call = readLoggedArgv(logPath).find((argv) => argv[0] === 'orchestration' && argv[1] === 'worker-start');
  assert.ok(call !== undefined, '应派生 worker-start');
  return call;
}

after(() => {
  for (const dir of scenarioDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const STATUS_READY: ScenarioRule = {
  envelope: { ok: true, result: { app: { running: true }, runtime: { state: 'ready', reachable: true } } },
};

const WORKER_READY: ScenarioRule = {
  envelope: {
    ok: true,
    result: { runId: 'run_role', taskId: 'task_role', dispatchId: 'ctx_role', state: 'ready', terminal: 'term_role' },
  },
};

function workerStartScenario(): string {
  return installScenario({ status: STATUS_READY, 'orchestration worker-start': WORKER_READY });
}

test('workerStart：带 model 与 effort 时传 --model/--effort，紧跟 --agent，各是一个 argv 元素', async () => {
  const logPath = workerStartScenario();
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });
  await adapter.workerStart({
    task: 'task_role',
    worktree: 'path:/tmp/w',
    agent: 'omp',
    model: 'zhipu-coding-plan/glm-5.4:max',
    effort: 'max',
  });
  assert.deepEqual(workerStartArgv(logPath), [
    'orchestration',
    'worker-start',
    '--task',
    'task_role',
    '--agent',
    'omp',
    '--model',
    'zhipu-coding-plan/glm-5.4:max',
    '--effort',
    'max',
    '--worktree',
    'path:/tmp/w',
    '--json',
  ]);
});

test('workerStart：不带 model/effort 时 argv 与此前逐字一致', async () => {
  const logPath = workerStartScenario();
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });
  await adapter.workerStart({ task: 'task_role', worktree: 'path:/tmp/w', agent: 'claude', retryOf: 'ctx_old' });
  assert.deepEqual(workerStartArgv(logPath), [
    'orchestration',
    'worker-start',
    '--task',
    'task_role',
    '--retry-of',
    'ctx_old',
    '--agent',
    'claude',
    '--worktree',
    'path:/tmp/w',
    '--json',
  ]);
});

test('workerStart：只给 model 或只给 effort 时，只传对应的那一个', async () => {
  let logPath = workerStartScenario();
  await createOrcaAdapter({ orcaPath: FAKE_CLI }).workerStart({
    task: 'task_role',
    worktree: 'path:/tmp/w',
    agent: 'codex',
    model: 'gpt-6.2-sol',
  });
  let argv = workerStartArgv(logPath);
  assert.equal(argv[argv.indexOf('--model') + 1], 'gpt-6.2-sol');
  assert.ok(!argv.includes('--effort'), '没给 effort 就不传 --effort');

  logPath = workerStartScenario();
  await createOrcaAdapter({ orcaPath: FAKE_CLI }).workerStart({
    task: 'task_role',
    worktree: 'path:/tmp/w',
    agent: 'claude',
    effort: 'max',
  });
  argv = workerStartArgv(logPath);
  assert.equal(argv[argv.indexOf('--effort') + 1], 'max');
  assert.ok(!argv.includes('--model'), '没给 model 就不传 --model');
});

test('workerStart：model/effort 与 terminal 搭配被拒（E_REQUEST_INVALID），不派生进程', async () => {
  const logPath = workerStartScenario();
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });
  for (const input of [
    { task: 'task_role', worktree: 'path:/tmp/w', terminal: 'term_1', model: 'glm-5.4' },
    { task: 'task_role', worktree: 'path:/tmp/w', terminal: 'term_1', effort: 'max' },
  ]) {
    await assert.rejects(adapter.workerStart(input), (err: unknown) => {
      assert.ok(err instanceof GovError);
      assert.equal(err.code, 'E_REQUEST_INVALID');
      assert.ok(err.message.includes('model/effort'), err.message);
      return true;
    });
  }
  // 参数校验先于 runtime 就绪探测：一次进程都不派生。
  assert.deepEqual(readLoggedArgv(logPath), []);
});

test('workerStart：model、effort 是空的或只有空白时被拒（E_REQUEST_INVALID），不派生进程', async () => {
  const logPath = workerStartScenario();
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });
  for (const input of [
    { task: 'task_role', worktree: 'path:/tmp/w', agent: 'claude', model: '' },
    { task: 'task_role', worktree: 'path:/tmp/w', agent: 'claude', model: '   ' },
    { task: 'task_role', worktree: 'path:/tmp/w', agent: 'claude', model: '\t\n' },
    { task: 'task_role', worktree: 'path:/tmp/w', agent: 'claude', effort: '' },
    { task: 'task_role', worktree: 'path:/tmp/w', agent: 'claude', model: 'gpt-6.2-sol', effort: ' ' },
  ]) {
    await assert.rejects(adapter.workerStart(input), (err: unknown) => {
      assert.ok(err instanceof GovError, String(err));
      assert.equal(err.code, 'E_REQUEST_INVALID');
      assert.ok(err.message.includes('不能是空的或只有空白'), err.message);
      return true;
    });
  }
  assert.deepEqual(readLoggedArgv(logPath), []);
});

test('agentInstalled：派生 agent installed --json，返回 agents[].id，多余字段保留', async () => {
  // 回执形状取自 2026-11-27 的真实输出（Orca 1.4.267）。
  const logPath = installScenario({
    status: STATUS_READY,
    agent: {
      envelope: {
        id: 'req-1',
        ok: true,
        result: {
          agents: [
            { id: 'claude', name: 'Claude', default: true },
            { id: 'omp', name: 'OMP', default: false },
            { id: 'antigravity', name: 'Antigravity', default: false },
          ],
        },
        _meta: { runtimeId: 'runtime-1' },
      },
    },
  });
  const listed = await createOrcaAdapter({ orcaPath: FAKE_CLI }).agentInstalled();
  assert.equal(listed.ok, true);
  assert.deepEqual(
    listed.raw.agents.map((agent) => agent.id),
    ['claude', 'omp', 'antigravity'],
  );
  assert.equal(listed.raw.agents[0]?.name, 'Claude');
  assert.ok(readLoggedArgv(logPath).some((argv) => argv.join(' ') === 'agent installed --json'));
});

test('agentInstalled：回执缺 agents 或 ok:false 时失败，不放行', async () => {
  const malformed = installScenario({
    status: STATUS_READY,
    agent: { envelope: { ok: true, result: { installed: [{ id: 'claude' }] } } },
  });
  await assert.rejects(createOrcaAdapter({ orcaPath: FAKE_CLI }).agentInstalled(), (err: unknown) => {
    assert.ok(err instanceof OrcaAdapterError);
    assert.equal(err.code, 'E_ORCA_SCHEMA');
    return true;
  });

  const errored = installScenario({
    status: STATUS_READY,
    agent: { envelope: { ok: false, error: { code: 'runtime_unreachable', message: 'Orca 未运行' } }, exitCode: 1 },
  });
  await assert.rejects(createOrcaAdapter({ orcaPath: FAKE_CLI }).agentInstalled(), (err: unknown) => {
    assert.ok(err instanceof OrcaAdapterError);
    assert.equal(err.code, 'E_ORCA_CALL_FAILED');
    assert.equal(err.detail.orcaErrorCode, 'runtime_unreachable');
    return true;
  });
});

test('动词白名单：只放行 agent installed，agent 的其他子命令仍被拒且不派生进程', () => {
  assert.doesNotThrow(() => assertOrcaVerbAllowed(['agent', 'installed', '--json']));
  for (const args of [['agent', 'launch', '--agent', 'claude'], ['agent', 'list', '--json']]) {
    assert.throws(
      () => assertOrcaVerbAllowed(args),
      (err: unknown) => err instanceof OrcaAdapterError && err.code === 'E_ORCA_FORBIDDEN_VERB',
      `应拒绝: ${args.join(' ')}`,
    );
  }
});
