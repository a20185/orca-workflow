/**
 * P1.3 check 收件箱 runId 回显防护单测（假 CLI；约束 3 硬验收项）。
 *
 * P0.1 评审 Important 项：新形态消息行的 run_id 由请求 --run 注入，会把跨 Run
 * 污染消息静默改标为本 Run 消息（P0.1 集成实测：带 --run 的 checkRun 收到其他
 * Run 的消息）。新行为：
 * - 上游自带 run_id（消息行或信封顶层回显）且与请求 --run 不一致 → 不得覆写，
 *   按污染上报（E_ORCA_SCHEMA + 跨 Run 污染 message）；
 * - 上游自带 run_id 与请求一致 → 正常归一放行；
 * - 上游未带 run_id（新形态缺省）→ 按请求上下文注入（台账事实，行为不变）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createOrcaAdapter, OrcaAdapterError } from '../../../src/adapters/orca.ts';

const FAKE_CLI = fileURLToPath(new URL('./fake-orca-cli.mjs', import.meta.url));
fs.chmodSync(FAKE_CLI, 0o755);

interface ScenarioRule {
  readonly envelope: unknown;
  readonly exitCode?: number;
}

function installScenario(rules: Record<string, ScenarioRule>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-orca-runecho-'));
  const scenarioPath = path.join(dir, 'scenario.json');
  fs.writeFileSync(scenarioPath, JSON.stringify(rules));
  process.env['GOV_FAKE_ORCA_SCENARIO'] = scenarioPath;
  const logPath = path.join(dir, 'calls.log');
  process.env['GOV_FAKE_ORCA_LOG'] = logPath;
  return logPath;
}

const STATUS_READY: ScenarioRule = {
  envelope: { ok: true, result: { app: { running: true }, runtime: { state: 'ready', reachable: true } } },
};

/** 1.4.255 新形态消息行：{id, type, from, subject?, payload<object>}，run_id 缺省。 */
function inboxRow(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, type: 'status', from: 'coord-sess', subject: `s-${id}`, payload: { note: 'n' }, ...extra };
}

function checkScenario(messages: unknown[], topLevelRunId?: string): ScenarioRule {
  return {
    envelope: {
      ok: true,
      result: {
        ...(topLevelRunId !== undefined ? { runId: topLevelRunId } : {}),
        messages,
        count: messages.length,
      },
    },
  };
}

async function expectPollution(
  checkRule: ScenarioRule,
  requestedRunId: string,
  messageNeedle: string,
): Promise<void> {
  installScenario({ status: STATUS_READY, 'orchestration check': checkRule });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });
  let threw: unknown;
  try {
    await adapter.checkRun({ runId: requestedRunId });
  } catch (err) {
    threw = err;
  }
  assert.ok(threw instanceof OrcaAdapterError, `预期 OrcaAdapterError，实际: ${String(threw)}`);
  assert.equal(threw.code, 'E_ORCA_SCHEMA');
  assert.ok(threw.message.includes(messageNeedle), `message 不含 "${messageNeedle}": ${threw.message}`);
  assert.ok(threw.message.includes('跨 Run 污染'), '必须按污染上报');
}

test('信封顶层 runId 回显不一致 → 拒绝并按污染上报', async () => {
  await expectPollution(
    checkScenario([inboxRow('m1')], 'run_other'),
    'run_requested',
    'runId 回显(run_other)与请求 --run(run_requested)',
  );
});

test('新形态消息行自带 run_id 不一致 → 拒绝（不得被请求上下文覆写改标）', async () => {
  await expectPollution(
    checkScenario([inboxRow('m2', { run_id: 'run_other' })]),
    'run_requested',
    'run_id(run_other)与请求 --run(run_requested)',
  );
});

test('旧形态消息行 run_id 不一致 → 同样拒绝（共享收件箱泄漏面）', async () => {
  const legacyRow = { id: 'm3', run_id: 'run_other', type: 'status', from_handle: 'coord-sess', payload: 'p' };
  await expectPollution(
    checkScenario([legacyRow]),
    'run_requested',
    'run_id(run_other)与请求 --run(run_requested)',
  );
});

test('上游 run_id 与请求一致 → 正常放行，归一保留请求上下文', async () => {
  installScenario({
    status: STATUS_READY,
    'orchestration check': checkScenario(
      [
        inboxRow('m4', { run_id: 'run_requested' }),
        { id: 'm5', run_id: 'run_requested', type: 'status', from_handle: 'coord-sess', payload: 'p' },
      ],
      'run_requested',
    ),
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });
  const checked = await adapter.checkRun({ runId: 'run_requested' });
  assert.equal(checked.raw.messages.length, 2);
  for (const message of checked.raw.messages) {
    assert.equal(message.run_id, 'run_requested');
    assert.equal(message.from_handle, 'coord-sess');
  }
});

test('上游未带 run_id（新形态缺省）→ 按请求 --run 注入（台账事实，行为不变）', async () => {
  installScenario({
    status: STATUS_READY,
    'orchestration check': checkScenario([inboxRow('m6'), inboxRow('m7')]),
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });
  const checked = await adapter.checkRun({ runId: 'run_requested' });
  assert.equal(checked.raw.messages.length, 2);
  for (const message of checked.raw.messages) {
    assert.equal(message.run_id, 'run_requested', '缺省 run_id 应由请求上下文注入');
  }
});

test('污染在 --wait 长轮询路径同样生效', async () => {
  installScenario({
    status: STATUS_READY,
    'orchestration check': checkScenario([inboxRow('m8', { run_id: 'run_other' })]),
  });
  const adapter = createOrcaAdapter({ orcaPath: FAKE_CLI });
  await assert.rejects(
    adapter.checkRun({ runId: 'run_requested', wait: true, timeoutMs: 1_000 }),
    (err: unknown) =>
      err instanceof OrcaAdapterError && err.code === 'E_ORCA_SCHEMA' && err.message.includes('跨 Run 污染'),
  );
});
