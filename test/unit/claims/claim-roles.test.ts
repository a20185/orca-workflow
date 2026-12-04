/**
 * 任务书角色配置的认领端单测（假 Orca 端口，不启动任何 worker）：
 * - 执行者写成对象：agent、模型、推理强度交给 workerStart，启动尝试回执记下三者；
 * - 不写 agentPolicy：执行者默认 omp；旧写法照旧启动 opencode，入参与回执里都没有
 *   model/effort 键；
 * - agent 不在 Orca 已安装名单：认领被拒，不建工作区、不建容器、不预置信任、不启动
 *   worker、不消耗启动尝试次数；名单查不到或查询挂起同样拒绝；
 * - 角色与通道的冲突、研究和实验任务书写了模型或强度，都在登记时就被拒，到不了认领；
 *   点名的 agent 是 opencode、claude、codex 之一时，通道照旧生效；
 * - 等待安装名单期间任务被取消：以最新状态为准，认领被拒，不建任何资源。
 */
import fs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { OrcaAdapterError } from '../../../src/adapters/orca.ts';
import { isUncertainOutcome } from '../../../src/services/ports.ts';
import { createClaimService } from '../../../src/services/claims.ts';
import { createFakeHost, declareSampleTask, expectGovError, sampleSpec, type FakeHost } from './testing.ts';

const ARTIFACT_ROOT = join(homedir(), '.gov-claim-roles-artifact');

const ALL_INSTALLED = ['claude', 'codex', 'opencode', 'omp'];

function makeService(h: FakeHost) {
  return createClaimService({
    db: h.db,
    config: h.config,
    orca: h.orca,
    jj: h.jj,
    env: h.env,
    trustProvision: h.trust.provision,
    stepTimeoutMs: h.deps.stepTimeoutMs,
  });
}

function attemptEvents(db: DatabaseSync, taskId: string): Record<string, unknown>[] {
  return db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'claim_worker_start'")
    .all(taskId)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
}

/** 认领在任何资源创建之前被拒时应当成立的事实；expectedStatus 是被拒之后任务应有的状态。 */
function assertRejectedBeforeAnyResource(h: FakeHost, taskId: string, expectedStatus = 'DECLARED'): void {
  assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS c FROM claims WHERE task_id = ?').get(taskId)?.c), 0, '不留认领行');
  assert.equal(attemptEvents(h.db, taskId).length, 0, '不消耗 worker 启动尝试次数');
  assert.equal(h.orca.workerStartCalls.length, 0, '不启动 worker');
  assert.equal(h.jj.workspaceAddCalls.length, 0, '不建工作区');
  assert.equal(h.env.createCalls.length, 0, '不建容器');
  assert.equal(h.trust.provisionCalls.length, 0, '不预置信任');
  assert.equal(
    String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status),
    expectedStatus,
    '被拒不改任务状态',
  );
}

function withoutAgentPolicy(spec: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...spec };
  delete copy['agentPolicy'];
  return copy;
}

function v2EngineeringSpec(taskId: string, stageChannels: Record<string, string>): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId,
    problem: '工程任务的角色配置',
    inScope: ['src/a'],
    outOfScope: ['src/b'],
    nonGoals: ['不改评审路径'],
    workType: 'engineering',
    complexity: 'simple',
    stageChannels,
    riskLevel: 'low',
    ownedPaths: ['src/a'],
    repoId: 'demo',
    target: { kind: 'top-level', bookmark: 'main' },
    baseCommitId: '1'.repeat(40),
    acceptanceCriteria: [
      { type: 'manual', criterionId: 'man-1', config: { description: '人工验收' } },
    ],
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxReviewRounds: 2, maxWallSeconds: 3_600, maxEvidenceBytes: 1_048_576 },
  };
}

/** agentPolicy 传 undefined 表示任务书里不写这个字段。 */
function researchSpec(
  h: FakeHost,
  taskId: string,
  agentPolicy: Record<string, unknown> | undefined,
  stageChannels: Record<string, string>,
): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId,
    problem: '研究任务的角色配置',
    inScope: ['角色配置'],
    outOfScope: ['实现'],
    nonGoals: ['不改生产管线'],
    workType: 'research',
    complexity: 'simple',
    stageChannels,
    sourceScope: ['docs'],
    runRoot: join(dirname(h.config.repos[0]!.hostPath), `role-run-${taskId}`),
    artifactRoot: ARTIFACT_ROOT,
    ...(agentPolicy === undefined ? {} : { agentPolicy }),
    budget: { maxSources: 5, maxSourceBytes: 10_000, maxWallSeconds: 3_600 },
  };
}

function orcaTaskId(h: FakeHost, taskId: string): string {
  return String(h.db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(taskId)?.orca_task_id);
}

test('执行者写成对象：agent、模型、强度交给 workerStart，启动尝试回执记下三者', async () => {
  const h = createFakeHost();
  try {
    const executor = { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4', effort: 'max' };
    const { taskId } = await declareSampleTask(h, { ...sampleSpec(), agentPolicy: { executor, reviewer: 'codex' } });
    const claim = await makeService(h).claim('cap-coord-role', { taskId });
    assert.equal(claim.status, 'DISPATCHED');
    assert.equal(h.orca.agentCatalog.calls, 1, '认领前核对一次安装名单');

    assert.equal(h.orca.workerStartCalls.length, 1);
    const started = h.orca.workerStartCalls[0];
    assert.ok(started !== undefined);
    assert.equal(started.task, orcaTaskId(h, taskId));
    assert.equal(started.agent, 'omp');
    assert.equal(started.model, 'zhipu-coding-plan/glm-5.4');
    assert.equal(started.effort, 'max');
    assert.deepEqual(Object.keys(started).sort(), ['agent', 'effort', 'model', 'task', 'worktree']);

    const attempts = attemptEvents(h.db, taskId);
    assert.equal(attempts.length, 1);
    assert.deepEqual(attempts[0], {
      claimId: claim.claimId,
      attempt: 1,
      agent: 'omp',
      model: 'zhipu-coding-plan/glm-5.4',
      effort: 'max',
      dispatchId: claim.dispatchId,
      state: 'ready',
      failedStage: null,
      retryOf: null,
    });

    // 步骤账本落库的是 confirm 时的回执（派工号、终端、状态），形状不随角色配置变。
    const step = h.db
      .prepare('SELECT status, receipt_json FROM operations WHERE request_id = ?')
      .get(`claim:${claim.claimId}:worker-start`);
    assert.ok(step !== undefined, '步骤账本应有一行');
    assert.equal(String(step.status), 'CONFIRMED');
    assert.deepEqual(JSON.parse(String(step.receipt_json)), {
      httpStatus: 200,
      body: {
        ok: true,
        stage: 'worker-start',
        refs: { dispatchId: claim.dispatchId, terminalHandle: claim.terminalHandle, state: 'ready' },
      },
    });
  } finally {
    h.dispose();
  }
});

test('只给 model 不给 effort：模型照常透传，入参与回执里都没有 effort 键', async () => {
  const h = createFakeHost();
  try {
    const { taskId } = await declareSampleTask(h, {
      ...sampleSpec(),
      agentPolicy: { executor: { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4' } },
    });
    const claim = await makeService(h).claim('cap-coord-model-only', { taskId });
    assert.equal(claim.status, 'DISPATCHED');
    assert.deepEqual(Object.keys(h.orca.workerStartCalls[0] ?? {}).sort(), ['agent', 'model', 'task', 'worktree']);
    assert.equal(h.orca.workerStartCalls[0]?.model, 'zhipu-coding-plan/glm-5.4');
    const attempt = attemptEvents(h.db, taskId)[0];
    assert.equal(attempt?.['model'], 'zhipu-coding-plan/glm-5.4');
    assert.equal(Object.hasOwn(attempt ?? {}, 'effort'), false);
  } finally {
    h.dispose();
  }
});

test('不写 agentPolicy 时执行者默认 omp；只写评审者时执行者同样取默认值', async () => {
  const h = createFakeHost();
  try {
    const absent = await declareSampleTask(h, withoutAgentPolicy(sampleSpec({ taskId: 'gt-role-default' })));
    await makeService(h).claim('cap-coord-default', { taskId: absent.taskId });
    assert.equal(h.orca.workerStartCalls[0]?.agent, 'omp');

    const half = await declareSampleTask(h, {
      ...sampleSpec({ taskId: 'gt-role-half' }),
      agentPolicy: { reviewer: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' } },
    });
    await makeService(h).claim('cap-coord-half', { taskId: half.taskId });
    assert.equal(h.orca.workerStartCalls[1]?.agent, 'omp');

    // 执行者没写模型和强度：入参与回执里都没有这两个键。
    for (const taskId of [absent.taskId, half.taskId]) {
      for (const attempt of attemptEvents(h.db, taskId)) {
        assert.equal(Object.hasOwn(attempt, 'model'), false);
        assert.equal(Object.hasOwn(attempt, 'effort'), false);
      }
    }
    for (const started of h.orca.workerStartCalls) {
      assert.equal(Object.hasOwn(started, 'model'), false);
      assert.equal(Object.hasOwn(started, 'effort'), false);
    }
  } finally {
    h.dispose();
  }
});

test('旧写法照旧：执行者启动 opencode，入参与启动尝试回执里都没有 model/effort 键', async () => {
  const h = createFakeHost();
  try {
    const { taskId } = await declareSampleTask(h);
    const claim = await makeService(h).claim('cap-coord-legacy', { taskId });
    assert.equal(h.orca.workerStartCalls[0]?.agent, 'opencode');
    assert.deepEqual(Object.keys(h.orca.workerStartCalls[0] ?? {}).sort(), ['agent', 'task', 'worktree']);
    assert.deepEqual(attemptEvents(h.db, taskId), [
      {
        claimId: claim.claimId,
        attempt: 1,
        agent: 'opencode',
        dispatchId: claim.dispatchId,
        state: 'ready',
        failedStage: null,
        retryOf: null,
      },
    ]);
  } finally {
    h.dispose();
  }
});

test('agent 不在 Orca 已安装名单：认领被拒，不建工作区、不建容器、不预置信任、不启动 worker，不消耗启动尝试次数', async () => {
  const h = createFakeHost();
  try {
    h.orca.agentCatalog.installedAgents = ['claude', 'codex', 'opencode'];
    const explicit = await declareSampleTask(h, {
      ...sampleSpec({ taskId: 'gt-role-noinstall' }),
      agentPolicy: { executor: 'antigravity', reviewer: 'claude' },
    });
    await expectGovError(makeService(h).claim('cap-coord', { taskId: explicit.taskId }), 'E_AGENT_NOT_INSTALLED', '拒绝启动: antigravity');
    assert.equal(h.orca.agentCatalog.calls, 1, '认领前核对一次安装名单');
    assertRejectedBeforeAnyResource(h, explicit.taskId);

    // 默认值同样要核对：不写执行者就是 omp，omp 没装就拒，不换一个装了的 agent 启动。
    const byDefault = await declareSampleTask(h, withoutAgentPolicy(sampleSpec({ taskId: 'gt-role-default-noinstall' })));
    await expectGovError(makeService(h).claim('cap-coord', { taskId: byDefault.taskId }), 'E_AGENT_NOT_INSTALLED', '拒绝启动: omp');
    assertRejectedBeforeAnyResource(h, byDefault.taskId);

    // 装上以后同一个任务可以认领，之前被拒的几次没有留下启动尝试。
    h.orca.agentCatalog.installedAgents = [...ALL_INSTALLED, 'antigravity'];
    const claim = await makeService(h).claim('cap-coord', { taskId: byDefault.taskId });
    assert.equal(claim.status, 'DISPATCHED');
    assert.equal(h.orca.workerStartCalls[0]?.agent, 'omp');
    assert.equal(attemptEvents(h.db, byDefault.taskId).length, 1);
  } finally {
    h.dispose();
  }
});

test('安装名单查不到时同样拒绝：Orca 报错原样上抛；查询挂起到时报 E_ORCA_CALL_FAILED。两种情况都没有任何副作用', async () => {
  const broken = createFakeHost();
  try {
    broken.orca.agentCatalog.error = new OrcaAdapterError('E_ORCA_RUNTIME_DOWN', 'Orca runtime 未就绪', { verb: 'status' });
    const { taskId } = await declareSampleTask(broken);
    await expectGovError(makeService(broken).claim('cap-coord', { taskId }), 'E_ORCA_RUNTIME_DOWN', 'Orca runtime 未就绪');
    assertRejectedBeforeAnyResource(broken, taskId);
  } finally {
    broken.dispose();
  }

  const hung = createFakeHost();
  try {
    hung.orca.agentCatalog.hang = true;
    const { taskId } = await declareSampleTask(hung, sampleSpec({ taskId: 'gt-role-hang' }));
    const err = await expectGovError(makeService(hung).claim('cap-coord', { taskId }), 'E_ORCA_CALL_FAILED', '安装名单查询超时');
    assert.equal(isUncertainOutcome(err), false, '查询只读，超时不算结果不确定');
    assertRejectedBeforeAnyResource(hung, taskId);
  } finally {
    hung.dispose();
  }
});

test('等待安装名单期间任务被取消：以最新状态为准，认领被拒，不建任何资源', async () => {
  const h = createFakeHost();
  try {
    const { taskId } = await declareSampleTask(h, sampleSpec({ taskId: 'gt-role-cancelled' }));
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    h.orca.agentCatalog.gate = gate;

    const pending = makeService(h).claim('cap-coord', { taskId });
    assert.equal(h.orca.agentCatalog.calls, 1, '认领已停在安装名单查询上');
    // 等待期间任务被取消。
    h.db.prepare("UPDATE tasks SET status = 'CANCELLED' WHERE task_id = ?").run(taskId);
    release();

    await expectGovError(pending, 'E_CLAIM_STATE_INVALID', 'CANCELLED');
    assertRejectedBeforeAnyResource(h, taskId, 'CANCELLED');
  } finally {
    h.dispose();
  }
});

/** 登记在解析阶段被拒：不写任务行，也不向 Orca 登记。 */
async function expectRegistrationRejected(h: FakeHost, spec: Record<string, unknown>, code: string, needle: string): Promise<void> {
  await expectGovError(declareSampleTask(h, spec), code, needle);
  assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS c FROM tasks').get()?.c), 0, '不写任务行');
  assert.equal(h.orca.taskCreateCalls.length, 0, '不向 Orca 登记');
  assert.equal(h.orca.agentCatalog.calls, 0, '不查询安装名单');
}

test('工程任务：角色与 executor 阶段通道的冲突在登记时就被拒，到不了认领', async () => {
  const h = createFakeHost();
  try {
    await expectRegistrationRejected(
      h,
      v2EngineeringSpecWith('gt-role-chan-object', { executor: { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4', effort: 'max' } }, { executor: 'chan-a' }),
      'E_ROLE_CHANNEL_CONFLICT',
      '通道和 agent 对象只能选一种',
    );
    // 不写执行者（按默认值启动）时同样不能和通道并存。
    await expectRegistrationRejected(
      h,
      v2EngineeringSpecWith('gt-role-chan-default', undefined, { executor: 'chan-a' }),
      'E_ROLE_CHANNEL_CONFLICT',
      '任务书没有写执行者',
    );
    // 点名的 agent 不是 opencode、claude、codex 之一：字符串和对象都拒。
    await expectRegistrationRejected(
      h,
      v2EngineeringSpecWith('gt-role-chan-omp', { executor: 'omp' }, { executor: 'chan-a' }),
      'E_ROLE_CHANNEL_CONFLICT',
      '执行者点名的是 omp',
    );

    // 点名的 agent 是三个之一：通道照旧生效，认领时核对的是通道的 harness（claude）。
    const stringRole = await declareSampleTask(
      h,
      v2EngineeringSpecWith('gt-role-chan-string', { executor: 'opencode', reviewer: 'claude' }, { executor: 'chan-a' }),
    );
    const claim = await makeService(h).claim('cap-coord', { taskId: stringRole.taskId });
    assert.equal(claim.status, 'DISPATCHED');
    const settingsPath = h.config.channels?.[0]?.settingsPath;
    assert.ok(settingsPath !== undefined);
    assert.equal(h.orca.workerStartCalls[0]?.agent, `claude --settings ${settingsPath}`);
    assert.equal(h.orca.agentCatalog.calls, 1);
  } finally {
    h.dispose();
  }
});

/** v2 engineering 任务书：执行者和评审者的写法、executor 阶段通道都可以指定。 */
function v2EngineeringSpecWith(
  taskId: string,
  agentPolicy: Record<string, unknown> | undefined,
  stageChannels: Record<string, string>,
): Record<string, unknown> {
  const spec = v2EngineeringSpec(taskId, stageChannels);
  return agentPolicy === undefined ? withoutAgentPolicy(spec) : { ...spec, agentPolicy };
}

test('研究任务：写了模型或强度、点名的 agent 不在三个之内又有 executor 通道，都在登记时被拒；旧写法的通道照旧生效', async () => {
  const h = createFakeHost();
  try {
    const settingsPath = h.config.channels?.[0]?.settingsPath;
    assert.ok(settingsPath !== undefined);
    await expectRegistrationRejected(
      h,
      researchSpec(h, 'gt-role-research-model', { executor: { agent: 'omp', model: 'm' }, reviewer: 'claude' }, {}),
      'E_SPEC_INVALID',
      '研究和实验任务还不支持给执行者指定模型和推理强度',
    );
    await expectRegistrationRejected(
      h,
      researchSpec(h, 'gt-role-research-chan-omp', { executor: 'omp', reviewer: 'claude' }, { executor: 'chan-a' }),
      'E_ROLE_CHANNEL_CONFLICT',
      '执行者点名的是 omp',
    );
    // 采集启动读的也是执行者角色：给 collector 阶段声明通道时按同一条规则判断。
    await expectRegistrationRejected(
      h,
      researchSpec(h, 'gt-role-research-collector-omp', { executor: 'omp', reviewer: 'claude' }, { collector: 'chan-a' }),
      'E_ROLE_CHANNEL_CONFLICT',
      '阶段 collector 声明了通道 chan-a，执行者点名的是 omp',
    );

    // 点名的 agent 是三个之一：executor 阶段的通道照旧生效，不传模型和强度。
    const withChannel = await declareSampleTask(
      h,
      researchSpec(h, 'gt-role-research-chan', { executor: 'opencode', reviewer: 'claude' }, { executor: 'chan-a' }),
    );
    await makeService(h).claim('cap-coord', { taskId: withChannel.taskId });
    assert.equal(h.orca.workerStartCalls[0]?.agent, `claude --settings ${settingsPath}`);
    assert.equal(Object.hasOwn(h.orca.workerStartCalls[0] ?? {}, 'model'), false);

    // 给 collector 阶段声明通道、点名 opencode：登记通过，认领这一处读的是 executor 阶段，不受影响。
    const withCollector = await declareSampleTask(
      h,
      researchSpec(h, 'gt-role-research-collector', { executor: 'opencode', reviewer: 'claude' }, { collector: 'chan-a' }),
    );
    await makeService(h).claim('cap-coord', { taskId: withCollector.taskId });
    assert.equal(h.orca.workerStartCalls.at(-1)?.agent, 'opencode');

    // 只写 agent 的对象可以登记：认领按这个 agent 启动，不带模型和强度。
    const agentOnly = await declareSampleTask(
      h,
      researchSpec(h, 'gt-role-research-plain', { executor: { agent: 'omp' }, reviewer: 'claude' }, {}),
    );
    await makeService(h).claim('cap-coord', { taskId: agentOnly.taskId });
    assert.deepEqual(Object.keys(h.orca.workerStartCalls.at(-1) ?? {}).sort(), ['agent', 'task', 'worktree']);
    assert.equal(h.orca.workerStartCalls.at(-1)?.agent, 'omp');
  } finally {
    fs.rmSync(ARTIFACT_ROOT, { recursive: true, force: true });
    h.dispose();
  }
});

test('研究任务同样核对安装名单：agent 没装就拒，不创建 runRoot，不启动 worker', async () => {
  const h = createFakeHost();
  try {
    h.orca.agentCatalog.installedAgents = ['claude', 'codex', 'opencode'];
    const notInstalled = await declareSampleTask(
      h,
      researchSpec(h, 'gt-role-research-noinstall', { executor: 'antigravity', reviewer: 'claude' }, {}),
    );
    await expectGovError(makeService(h).claim('cap-coord', { taskId: notInstalled.taskId }), 'E_AGENT_NOT_INSTALLED', '拒绝启动: antigravity');
    assertRejectedBeforeAnyResource(h, notInstalled.taskId);
    assert.equal(fs.existsSync(String(notInstalled.spec['runRoot'])), false, '不应创建 runRoot');
  } finally {
    fs.rmSync(ARTIFACT_ROOT, { recursive: true, force: true });
    h.dispose();
  }
});
