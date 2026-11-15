/** Orca 1.4.255 新回执形状的确定性回归；假 CLI 不依赖桌面、模型或外部服务。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createOrcaAdapter } from '../../../src/adapters/orca.ts';

const FAKE_CLI = fileURLToPath(new URL('./fake-orca-cli.mjs', import.meta.url));
fs.chmodSync(FAKE_CLI, 0o755);

interface ScenarioRule {
  readonly envelope: unknown;
  readonly exitCode?: number;
}

const scenarioDirs: string[] = [];

function installScenario(rules: Record<string, ScenarioRule>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-orca-receipts-'));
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

afterEach(() => {
  for (const dir of scenarioDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  delete process.env['GOV_FAKE_ORCA_SCENARIO'];
  delete process.env['GOV_FAKE_ORCA_LOG'];
});

const STATUS_READY: ScenarioRule = {
  envelope: { ok: true, result: { app: { running: true }, runtime: { state: 'ready', reachable: true } } },
};

test('worker-start 顶层 terminal 与缺省 residualResources 归一为既有成功契约', async () => {
  installScenario({
    status: STATUS_READY,
    'orchestration worker-start': {
      envelope: {
        ok: true,
        result: {
          runId: 'run_new',
          taskId: 'task_new',
          dispatchId: 'ctx_new',
          state: 'ready',
          terminal: 'structworker_new',
        },
      },
    },
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });

  const receipt = await adapter.workerStart({ task: 'task_new', worktree: 'new-child', agent: 'claude' });

  assert.equal(receipt.raw.terminalHandle, 'structworker_new');
  assert.deepEqual(receipt.raw.residualResources, []);
});

test('worker-show 扁平状态与 worker-list 新终端字段保留真实身份', async () => {
  installScenario({
    status: STATUS_READY,
    'orchestration worker-show': {
      envelope: {
        ok: true,
        result: {
          dispatchId: 'ctx_flat',
          taskId: 'task_flat',
          runId: 'run_flat',
          state: 'failed',
          stage: 'dispatch_input',
          lastError: 'controlled failure',
        },
      },
    },
    'orchestration worker-list': {
      envelope: {
        ok: true,
        result: {
          workers: [{ dispatchId: 'ctx_flat', taskId: 'task_flat', state: 'failed', terminal: 'structworker_flat' }],
        },
      },
    },
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });

  const shown = await adapter.workerShow('ctx_flat');
  assert.deepEqual(shown.raw.dispatch, { id: 'ctx_flat', taskId: 'task_flat', runId: 'run_flat', status: 'failed' });
  assert.equal(shown.raw.worker.state, 'failed');
  assert.equal(shown.raw.worker.stage, 'dispatch_input');
  assert.equal(shown.raw.worker.lastError, 'controlled failure');

  const listed = await adapter.workerList({ run: 'run_flat' });
  assert.equal(listed.raw.workers?.[0]?.dispatchId, 'ctx_flat');
  assert.equal(listed.raw.workers?.[0]?.workerState, 'failed');
  assert.equal(listed.raw.workers?.[0]?.agentTerminalHandle, 'structworker_flat');
});

test('check 新收件箱行按请求 Run 归一，并保留对象 payload 内容', async () => {
  installScenario({
    status: STATUS_READY,
    'orchestration check': {
      envelope: {
        ok: true,
        result: {
          messages: [
            {
              id: 'msg_inbox',
              type: 'worker_done',
              from: 'ctx_inbox',
              subject: 'done',
              payload: { outcome: 'failed', dispatchId: 'ctx_inbox' },
            },
          ],
        },
      },
    },
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });

  const receipt = await adapter.checkRun({ runId: 'run_inbox' });

  assert.equal(receipt.raw.messages[0]?.id, 'msg_inbox');
  assert.equal(receipt.raw.messages[0]?.run_id, 'run_inbox');
  assert.equal(receipt.raw.messages[0]?.from_handle, 'ctx_inbox');
  assert.deepEqual(JSON.parse(receipt.raw.messages[0]?.payload ?? ''), { outcome: 'failed', dispatchId: 'ctx_inbox' });
});

test('worker-read 与 terminal-read 的 null nextCursor 归一为合法流末且不丢内容', async () => {
  installScenario({
    status: STATUS_READY,
    'orchestration worker-read': {
      envelope: {
        ok: true,
        result: {
          dispatchId: 'ctx_eof',
          source: 'terminal',
          terminal: { handle: 'structworker_eof', tail: ['worker line'], nextCursor: null },
          cursor: null,
        },
      },
    },
    terminal: {
      envelope: {
        ok: true,
        result: { terminal: { handle: 'structworker_eof', tail: ['terminal line'], nextCursor: null } },
      },
    },
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });

  const worker = await adapter.workerRead({ dispatch: 'ctx_eof', limit: 1 });
  assert.deepEqual(worker.raw.terminal?.tail, ['worker line']);
  assert.equal(worker.raw.terminal?.nextCursor, undefined);
  assert.equal(worker.raw.cursor, undefined);

  const terminal = await adapter.terminalRead({ terminal: 'structworker_eof', limit: 1 });
  assert.deepEqual(terminal.raw.terminal.tail, ['terminal line']);
  assert.equal(terminal.raw.terminal.nextCursor, undefined);
});

test('terminal-read 有续读游标时保留 nextCursor 并原样传递输入 cursor', async () => {
  const logPath = installScenario({
    status: STATUS_READY,
    terminal: {
      envelope: {
        ok: true,
        result: { terminal: { handle: 'structworker_page', tail: ['next page'], nextCursor: 'cursor_next' } },
      },
    },
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });

  const receipt = await adapter.terminalRead({ terminal: 'structworker_page', cursor: 'cursor_previous', limit: 1 });

  assert.deepEqual(receipt.raw.terminal.tail, ['next page']);
  assert.equal(receipt.raw.terminal.nextCursor, 'cursor_next');
  assert.deepEqual(readLoggedArgv(logPath).find((argv) => argv[0] === 'terminal'), [
    'terminal',
    'read',
    '--terminal',
    'structworker_page',
    '--limit',
    '1',
    '--cursor',
    'cursor_previous',
    '--json',
  ]);
});

test('send/reply 的 messageId 回执不伪造旧信封，send 参数保留类型与内容', async () => {
  const logPath = installScenario({
    status: STATUS_READY,
    'orchestration send': { envelope: { ok: true, result: { messageId: 'msg_send_new' } } },
    'orchestration reply': { envelope: { ok: true, result: { messageId: 'msg_reply_new' } } },
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });

  const sent = await adapter.sendToDispatch({ dispatch: 'ctx_target', type: 'status', subject: 'controlled subject', body: 'controlled body' });
  assert.ok('messageId' in sent.raw);
  assert.equal(sent.raw.messageId, 'msg_send_new');
  assert.ok(!('message' in sent.raw));

  const replied = await adapter.reply({ messageId: 'msg_inbound', body: 'controlled reply' });
  assert.ok('messageId' in replied.raw);
  assert.equal(replied.raw.messageId, 'msg_reply_new');
  assert.ok(!('message' in replied.raw));

  const calls = readLoggedArgv(logPath);
  assert.deepEqual(calls.find((argv) => argv[0] === 'orchestration' && argv[1] === 'send'), [
    'orchestration',
    'send',
    '--to',
    'dispatch:ctx_target',
    '--type',
    'status',
    '--subject',
    'controlled subject',
    '--body',
    'controlled body',
    '--json',
  ]);
  assert.deepEqual(calls.find((argv) => argv[0] === 'orchestration' && argv[1] === 'reply'), [
    'orchestration',
    'reply',
    '--id',
    'msg_inbound',
    '--body',
    'controlled reply',
    '--json',
  ]);
});

test('send 的 follow-up 派工回执保留新派工身份，不伪造 messageId 或旧信封', async () => {
  installScenario({
    status: STATUS_READY,
    'orchestration send': {
      envelope: {
        ok: true,
        result: {
          delivery: 'follow_up',
          followUpOf: 'ctx_settled',
          dispatchId: 'ctx_followup',
          taskId: 'task_followup',
          runId: 'run_followup',
          state: 'ready',
          terminal: 'structworker_followup',
        },
      },
    },
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });

  const sent = await adapter.sendToDispatch({ dispatch: 'ctx_settled', type: 'question', subject: 'follow up', body: 'controlled body' });

  assert.ok('followUpOf' in sent.raw);
  assert.equal(sent.raw.followUpOf, 'ctx_settled');
  assert.equal(sent.raw.dispatchId, 'ctx_followup');
  assert.equal(sent.raw.taskId, 'task_followup');
  assert.equal(sent.raw.terminal, 'structworker_followup');
  assert.ok(!('messageId' in sent.raw));
  assert.ok(!('message' in sent.raw));
});
