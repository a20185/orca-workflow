/**
 * P1.3 Run 钉扎单测（假 CLI，不依赖真实 Orca 桌面；约束 3b 必测项）。
 *
 * P1.1 integration ③ 实锤：worker-start 未钉 --run 时解析机器级当前 run 绑定，
 * 并行/收尾期其他会话的编排调用会翻转该绑定 → task_not_found 串扰。本套断言：
 * - 适配器构造期 runId：task-create 与 worker-start 的 argv 都显式含 --run；
 * - 逐调用 run：workerStart 的 input.run 同样落 argv，且覆盖构造期默认；
 * - 两者皆无：argv 不含 --run（旧解析行为，调用面清单见 phase-1.3 报告）；
 * - 绑定管理动词（run-use/run-current）不受钉扎影响。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createOrcaAdapter } from '../../../src/adapters/orca.ts';

const FAKE_CLI = fileURLToPath(new URL('./fake-orca-cli.mjs', import.meta.url));
fs.chmodSync(FAKE_CLI, 0o755);

interface ScenarioRule {
  readonly envelope: unknown;
  readonly exitCode?: number;
}

function installScenario(rules: Record<string, ScenarioRule>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-orca-runpin-'));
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

const STATUS_READY: ScenarioRule = {
  envelope: { ok: true, result: { app: { running: true }, runtime: { state: 'ready', reachable: true } } },
};

const TASK_CREATED: ScenarioRule = {
  envelope: { ok: true, result: { taskId: 'task_pin', status: 'ready' } },
};

const WORKER_READY: ScenarioRule = {
  envelope: {
    ok: true,
    result: {
      runId: 'run_pinned',
      taskId: 'task_pin',
      dispatchId: 'ctx_pin',
      state: 'ready',
      terminal: 'term_pin',
    },
  },
};

function hasFlag(argv: readonly string[], flag: string): boolean {
  return argv.includes(flag);
}

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

test('构造期 runId：worker-start 与 task-create 的 argv 都钉住 --run', async () => {
  const logPath = installScenario({
    status: STATUS_READY,
    'orchestration task-create': TASK_CREATED,
    'orchestration worker-start': WORKER_READY,
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI, runId: 'run_pinned' });

  const started = await adapter.workerStart({ task: 'task_pin', worktree: 'path:/tmp/w', agent: 'claude' });
  assert.equal(started.raw.state, 'ready');
  await adapter.taskCreate({ spec: 'spec text' });

  const calls = readLoggedArgv(logPath);
  const workerCall = calls.find((argv) => argv[0] === 'orchestration' && argv[1] === 'worker-start');
  const taskCall = calls.find((argv) => argv[0] === 'orchestration' && argv[1] === 'task-create');
  assert.ok(workerCall !== undefined, '应派生 worker-start');
  assert.ok(taskCall !== undefined, '应派生 task-create');
  assert.equal(flagValue(workerCall, '--run'), 'run_pinned', 'worker-start argv 必须含 --run <runId>');
  assert.equal(flagValue(taskCall, '--run'), 'run_pinned', 'task-create argv 必须含 --run <runId>');
});

test('逐调用 run：workerStart 的 input.run 落 argv', async () => {
  const logPath = installScenario({
    status: STATUS_READY,
    'orchestration worker-start': WORKER_READY,
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });
  await adapter.workerStart({ task: 'task_pin', worktree: 'path:/tmp/w', agent: 'claude', run: 'run_caller' });
  const workerCall = readLoggedArgv(logPath).find((argv) => argv[1] === 'worker-start');
  assert.ok(workerCall !== undefined);
  assert.equal(flagValue(workerCall, '--run'), 'run_caller');
});

test('逐调用 run 覆盖构造期默认', async () => {
  const logPath = installScenario({
    status: STATUS_READY,
    'orchestration worker-start': WORKER_READY,
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI, runId: 'run_default' });
  await adapter.workerStart({ task: 'task_pin', worktree: 'path:/tmp/w', agent: 'claude', run: 'run_override' });
  const workerCall = readLoggedArgv(logPath).find((argv) => argv[1] === 'worker-start');
  assert.ok(workerCall !== undefined);
  assert.equal(flagValue(workerCall, '--run'), 'run_override');
  const runCount = workerCall.filter((token) => token === '--run').length;
  assert.equal(runCount, 1, '--run 只组一次');
});

test('无钉扎：argv 不含 --run（旧解析行为保留，供无法得知 run 的调用面）', async () => {
  const logPath = installScenario({
    status: STATUS_READY,
    'orchestration worker-start': WORKER_READY,
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });
  await adapter.workerStart({ task: 'task_pin', worktree: 'path:/tmp/w', agent: 'claude' });
  const workerCall = readLoggedArgv(logPath).find((argv) => argv[1] === 'worker-start');
  assert.ok(workerCall !== undefined);
  assert.ok(!hasFlag(workerCall, '--run'));
});

test('绑定管理动词不受钉扎：run-use/run-current 不携带 --run', async () => {
  const logPath = installScenario({
    status: STATUS_READY,
    'orchestration run-use': { envelope: { ok: true, result: { runId: 'run_pinned', objective: 'o' } } },
    'orchestration run-current': { envelope: { ok: true, result: { runId: 'run_pinned', objective: 'o' } } },
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI, runId: 'run_pinned' });
  await adapter.runUse('run_pinned');
  await adapter.runCurrent();
  const calls = readLoggedArgv(logPath).filter((argv) => argv[0] === 'orchestration');
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.ok(!hasFlag(call, '--run'), `${call.slice(0, 2).join(' ')} 不应携带 --run`);
  }
});

test('agent Command 原样单元素转发：--settings 绝对路径经 agent 值到达启动入口', async () => {
  const logPath = installScenario({
    status: STATUS_READY,
    'orchestration worker-start': WORKER_READY,
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI, runId: 'run_pinned' });
  const agentCommand = 'claude --settings /Users/test/.cenv/chan.settings.json';
  await adapter.workerStart({ task: 'task_pin', worktree: 'path:/tmp/w', agent: agentCommand });
  const workerCall = readLoggedArgv(logPath).find((argv) => argv[1] === 'worker-start');
  assert.ok(workerCall !== undefined);
  const agentIndex = workerCall.indexOf('--agent');
  assert.ok(agentIndex >= 0, 'argv 应含 --agent');
  // agent Command 是单个 argv 元素（execFile 无 shell、无拼接、无词切分）。
  assert.equal(workerCall[agentIndex + 1], agentCommand);
});
