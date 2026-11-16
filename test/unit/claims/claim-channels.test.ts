/**
 * P1.3 claim 通道接线单测（假 Orca 端口；约束 6 必测项）：
 * - settings 经 agent Command 到达启动入口：v2 任务书 stageChannels.executor
 *   解析为 `claude --settings <绝对路径>`，FakeOrca 记录的 agent 值原样携带
 *   （workerStart 只收 harness/agent，无 settings 参数）；
 * - v1/无通道行为不变：agent 即 agentPolicy.executor（opencode）；
 * - 通道失效 fail-closed 在资源创建之前：不消耗尝试次数、不留认领行与目录；
 * - 审计面：claim_worker_start 事件携带 agent 与通道回执；prompt_set_hash 事件
 *   v2 记录版本 2 + profile hash + profile/complexity，v1 逐字保持；
 * - Run 钉扎：config.orcaRunId 提供时 workerStart 收到 run。
 */
import fs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createClaimService } from '../../../src/services/claims.ts';
import {
  PROMPT_SET_HASH_EVENT_TYPE,
  PROMPT_SET_V2_VERSION,
  promptSetHash,
  promptSetV2Hash,
} from '../../../src/prompts/prompt-set.ts';
import { createFakeHost, declareSampleTask, expectGovError, type FakeHost } from './testing.ts';

const ARTIFACT_ROOT = join(homedir(), '.gov-claim-channels-artifact');

function makeService(h: FakeHost, config = h.config) {
  return createClaimService({
    db: h.db,
    config,
    orca: h.orca,
    jj: h.jj,
    env: h.env,
    trustProvision: h.trust.provision,
    stepTimeoutMs: h.deps.stepTimeoutMs,
  });
}

function researchSpecWithChannel(
  h: FakeHost,
  overrides: { readonly taskId?: string; readonly executorChannel?: string | undefined } = {},
): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId: overrides.taskId ?? 'gt-chan-research',
    problem: '调研通道注入链路',
    inScope: ['通道注入'],
    outOfScope: ['实现'],
    nonGoals: ['不改生产管线'],
    workType: 'research',
    complexity: 'medium',
    stageChannels:
      overrides.executorChannel === undefined ? {} : { executor: overrides.executorChannel },
    sourceScope: ['docs'],
    runRoot: join(dirname(h.config.repos[0]!.hostPath), 'chan-run'),
    artifactRoot: ARTIFACT_ROOT,
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxSources: 5, maxSourceBytes: 10_000, maxWallSeconds: 3_600 },
  };
}

function cleanupArtifactRoot(): void {
  fs.rmSync(ARTIFACT_ROOT, { recursive: true, force: true });
}

test('v2 executor 通道：settings 经 agent Command 到达启动入口（假 Orca 断言）', async () => {
  const h = createFakeHost();
  try {
    const { taskId } = await declareSampleTask(h, researchSpecWithChannel(h, { executorChannel: 'chan-a' }));
    const claim = await makeService(h).claim('cap-coord-chan', { taskId });

    assert.equal(h.orca.workerStartCalls.length, 1);
    const started = h.orca.workerStartCalls[0];
    assert.ok(started !== undefined);
    const expectedSettings = h.config.channels?.[0]?.settingsPath;
    assert.ok(expectedSettings !== undefined);
    // workerStart 只收 harness/agent：settings 只存在于 agent Command 字符串里，
    // 是已配置通道的绝对路径（无 ~、无 shell 拼接）。
    assert.equal(started.agent, `claude --settings ${expectedSettings}`);
    assert.ok(started.agent.startsWith('claude --settings /'));

    // 审计面 1：claim_worker_start 事件携带 agent 与通道回执。
    const attemptRows = h.db
      .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ?')
      .all(taskId, 'claim_worker_start');
    assert.equal(attemptRows.length, 1);
    const attempt = JSON.parse(String(attemptRows[0]?.payload_json)) as Record<string, unknown>;
    assert.equal(attempt['agent'], `claude --settings ${expectedSettings}`);
    assert.equal(attempt['channelId'], 'chan-a');
    assert.equal(attempt['settingsPath'], expectedSettings);

    // 审计面 2：v2 材料指纹事件（版本 2 + research profile hash + 档位）。
    const promptRows = h.db
      .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ?')
      .all(taskId, PROMPT_SET_HASH_EVENT_TYPE);
    assert.equal(promptRows.length, 1);
    const promptEvent = JSON.parse(String(promptRows[0]?.payload_json)) as Record<string, unknown>;
    assert.equal(promptEvent['promptSetVersion'], PROMPT_SET_V2_VERSION);
    assert.equal(promptEvent['promptSetHash'], promptSetV2Hash('research'));
    assert.equal(promptEvent['profile'], 'research');
    assert.equal(promptEvent['complexity'], 'medium');
    assert.equal(promptEvent['claimId'], claim.claimId);
  } finally {
    cleanupArtifactRoot();
    h.dispose();
  }
});

test('无通道（v1 与 v2 空条目）：agent 即 agentPolicy.executor，行为不变', async () => {
  const h = createFakeHost();
  try {
    const v1 = await declareSampleTask(h);
    await makeService(h).claim('cap-coord-v1', { taskId: v1.taskId });
    assert.equal(h.orca.workerStartCalls[0]?.agent, 'opencode');

    const v2none = await declareSampleTask(
      h,
      researchSpecWithChannel(h, { taskId: 'gt-chan-none', executorChannel: undefined }),
    );
    await makeService(h).claim('cap-coord-v2n', { taskId: v2none.taskId });
    assert.equal(h.orca.workerStartCalls[1]?.agent, 'opencode');

    // v1 任务的 prompt_set_hash 事件逐字保持（版本 1 + 根目录四模板 hash）。
    const promptEvent = JSON.parse(
      String(
        h.db
          .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ?')
          .get(v1.taskId, PROMPT_SET_HASH_EVENT_TYPE)?.payload_json,
      ),
    ) as Record<string, unknown>;
    assert.equal(promptEvent['promptSetVersion'], '1');
    assert.equal(promptEvent['promptSetHash'], promptSetHash());
    assert.equal(promptEvent['profile'], undefined);
  } finally {
    cleanupArtifactRoot();
    h.dispose();
  }
});

test('通道文件缺失：fail-closed 在认领行与目录创建之前（不消耗尝试次数）', async () => {
  const h = createFakeHost();
  const spec = researchSpecWithChannel(h, { taskId: 'gt-chan-missing', executorChannel: 'chan-b' });
  try {
    const settingsPath = h.config.channels?.[1]?.settingsPath;
    assert.ok(settingsPath !== undefined);
    fs.rmSync(settingsPath);
    const { taskId } = await declareSampleTask(h, spec);
    await expectGovError(makeService(h).claim('cap-coord-miss', { taskId }), 'E_CHANNEL_NOT_CONFIGURED', '不存在');
    // 无认领行、无 worker 启动尝试事件、无派工调用、未创建 runRoot。
    assert.equal(
      h.db.prepare('SELECT COUNT(*) AS c FROM claims WHERE task_id = ?').get(taskId)?.c,
      0,
    );
    assert.equal(
      h.db.prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'claim_worker_start'").get(taskId)?.c,
      0,
    );
    assert.equal(h.orca.workerStartCalls.length, 0);
    assert.equal(fs.existsSync(spec['runRoot'] as string), false, '不应创建 runRoot');
  } finally {
    cleanupArtifactRoot();
    h.dispose();
  }
});

test('Run 钉扎：config.orcaRunId 提供时 workerStart 收到 run，缺省不传', async () => {
  const h = createFakeHost();
  try {
    const pinned = { ...h.config, orcaRunId: 'run_pinned_cfg' };
    const { taskId } = await declareSampleTask(
      h,
      researchSpecWithChannel(h, { taskId: 'gt-chan-run', executorChannel: 'chan-a' }),
    );
    await makeService(h, pinned).claim('cap-coord-run', { taskId });
    assert.equal(h.orca.workerStartCalls[0]?.run, 'run_pinned_cfg');

    const second = await declareSampleTask(
      h,
      researchSpecWithChannel(h, { taskId: 'gt-chan-run2', executorChannel: 'chan-a' }),
    );
    await makeService(h).claim('cap-coord-run2', { taskId: second.taskId });
    assert.equal(h.orca.workerStartCalls[1]?.run, undefined);
  } finally {
    cleanupArtifactRoot();
    h.dispose();
  }
});
