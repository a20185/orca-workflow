/**
 * 任务书角色配置的评审端单测（假 Orca 端口，不启动任何 worker）：
 * - 评审者写成对象：agent、模型、推理强度交给 workerStart，review_created 事件记下三者；
 *   只给 model 不给 effort 时只有 model；
 * - 不写评审者时默认 claude；
 * - 评审者 agent 不在 Orca 已安装名单：建评审被拒，未暂停开发环境、未建评审工作区
 *   和容器、未派发评审者，任务保持 REVIEW_REQUESTED；名单查询失败、挂起同样拒绝；
 * - 等待安装名单期间任务状态变了：不建评审，没有任何副作用；同一提交被另一路抢先
 *   建好了评审：返回已有的那一个，不重复建资源；
 * - 角色与通道的冲突在登记时就被拒；评审者点名 claude 或 codex 时通道照旧生效，
 *   执行者的对象写法不受 reviewer 阶段通道影响。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { GovConfig } from '../../../src/config.ts';
import { OrcaAdapterError } from '../../../src/adapters/orca.ts';
import { isUncertainOutcome } from '../../../src/services/ports.ts';
import {
  createReviewHost,
  makeReviewService,
  sampleReviewSpec,
  setupActiveTask,
  submitForReview,
  expectGovError,
  taskEvents,
  taskStatus,
  type ReviewHost,
} from './testing.ts';

const ALL_INSTALLED = ['claude', 'codex', 'opencode', 'omp'];

/** 工程任务书。agentPolicy 传 undefined 表示任务书里不写这个字段。 */
function engineeringSpec(
  taskId: string,
  agentPolicy: Record<string, unknown> | undefined,
  v2StageChannels?: Record<string, string>,
): Record<string, unknown> {
  const v1: Record<string, unknown> = { ...sampleReviewSpec({ taskId }) };
  if (agentPolicy === undefined) {
    delete v1['agentPolicy'];
  } else {
    v1['agentPolicy'] = agentPolicy;
  }
  if (v2StageChannels === undefined) {
    return v1;
  }
  // low：不触发规格门，聚焦评审者的启动。
  return { ...v1, schemaVersion: 2, workType: 'engineering', complexity: 'simple', stageChannels: v2StageChannels, riskLevel: 'low' };
}

function startByAgent(host: ReviewHost, agent: string): Record<string, unknown> | undefined {
  const started = host.orca.workerStartCalls.find((call) => call.agent === agent);
  return started === undefined ? undefined : { ...started };
}

/** 建评审在任何资源动作之前被拒时应当成立的事实（before 是铺轨结束时的计数）。 */
function assertRejectedBeforeAnyResource(
  host: ReviewHost,
  taskId: string,
  before: { starts: number; workspaces: number; envs: number },
  expectedStatus = 'REVIEW_REQUESTED',
): void {
  assert.equal(host.env.suspendCalls.length, 0, '未暂停开发环境');
  assert.equal(host.jj.workspaceAddCalls.length, before.workspaces, '未建评审工作区');
  assert.equal(host.env.createCalls.length, before.envs, '未建评审容器');
  assert.equal(host.orca.workerStartCalls.length, before.starts, '未派发评审者');
  assert.equal(Number(host.db.prepare('SELECT COUNT(*) AS c FROM reviews').get()?.c), 0, '不留评审行');
  assert.equal(taskStatus(host, taskId), expectedStatus, '被拒不改任务状态');
}

function counts(host: ReviewHost): { starts: number; workspaces: number; envs: number } {
  return {
    starts: host.orca.workerStartCalls.length,
    workspaces: host.jj.workspaceAddCalls.length,
    envs: host.env.createCalls.length,
  };
}

/** 造一个可以由测试放行的门闩，让请求停在安装名单查询上。 */
function installedQueryGate(): { readonly promise: Promise<void>; readonly release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  return { promise, release };
}

test('评审者写成对象：agent、模型、强度交给 workerStart，review_created 事件记下三者', async () => {
  const host = createReviewHost();
  try {
    const reviewer = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' };
    const task = await setupActiveTask(host, engineeringSpec('gt-rev-role-object', { executor: 'opencode', reviewer }));
    await submitForReview(host, task);
    const session = await makeReviewService(host).onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
    assert.ok(session.reviewId.startsWith('grv_'));

    const reviewerStart = startByAgent(host, 'codex');
    assert.ok(reviewerStart !== undefined, '评审者派工应发生');
    assert.deepEqual(reviewerStart, {
      task: reviewerStart.task,
      worktree: reviewerStart.worktree,
      agent: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
    });
    assert.deepEqual(Object.keys(reviewerStart).sort(), ['agent', 'effort', 'model', 'task', 'worktree']);

    const created = taskEvents(host, task.taskId, 'review_created')[0];
    assert.equal(created?.['agent'], 'codex');
    assert.equal(created?.['model'], 'gpt-6.2-sol');
    assert.equal(created?.['effort'], 'xhigh');
    assert.equal(created?.['dispatchId'], session.dispatchId);
    assert.equal(created?.['channelId'], undefined);

    // 执行者仍是字符串写法：它的派工不带模型和强度。
    const executorStart = startByAgent(host, 'opencode');
    assert.ok(executorStart !== undefined);
    assert.equal(Object.hasOwn(executorStart, 'model'), false);
    assert.equal(Object.hasOwn(executorStart, 'effort'), false);
  } finally {
    host.dispose();
  }
});

test('只给 model 不给 effort：模型照常透传，入参与 review_created 事件里都没有 effort 键', async () => {
  const host = createReviewHost();
  try {
    const task = await setupActiveTask(
      host,
      engineeringSpec('gt-rev-role-model-only', { executor: 'opencode', reviewer: { agent: 'codex', model: 'gpt-6.2-sol' } }),
    );
    await submitForReview(host, task);
    await makeReviewService(host).onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
    assert.deepEqual(Object.keys(startByAgent(host, 'codex') ?? {}).sort(), ['agent', 'model', 'task', 'worktree']);
    const created = taskEvents(host, task.taskId, 'review_created')[0];
    assert.equal(created?.['model'], 'gpt-6.2-sol');
    assert.equal(Object.hasOwn(created ?? {}, 'effort'), false);
  } finally {
    host.dispose();
  }
});

test('不写评审者时默认 claude：只写执行者，或整个 agentPolicy 都不写', async () => {
  const half = createReviewHost();
  try {
    const task = await setupActiveTask(half, engineeringSpec('gt-rev-role-half', { executor: 'opencode' }));
    await submitForReview(half, task);
    await makeReviewService(half).onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
    const reviewerStart = startByAgent(half, 'claude');
    assert.ok(reviewerStart !== undefined, '评审者默认用 claude');
    assert.equal(Object.hasOwn(reviewerStart, 'model'), false);
    assert.equal(Object.hasOwn(reviewerStart, 'effort'), false);
    const created = taskEvents(half, task.taskId, 'review_created')[0];
    assert.equal(created?.['agent'], 'claude');
    assert.equal(Object.hasOwn(created ?? {}, 'model'), false);
  } finally {
    half.dispose();
  }

  const bare = createReviewHost();
  try {
    const task = await setupActiveTask(bare, engineeringSpec('gt-rev-role-bare', undefined));
    await submitForReview(bare, task);
    await makeReviewService(bare).onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
    assert.ok(startByAgent(bare, 'omp') !== undefined, '执行者默认用 omp');
    assert.ok(startByAgent(bare, 'claude') !== undefined, '评审者默认用 claude');
  } finally {
    bare.dispose();
  }
});

test('评审者 agent 不在 Orca 已安装名单：建评审被拒，未暂停开发环境、未建评审工作区和容器、未派发评审者', async () => {
  const host = createReviewHost();
  try {
    const task = await setupActiveTask(
      host,
      engineeringSpec('gt-rev-role-noinstall', {
        executor: 'opencode',
        reviewer: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
      }),
    );
    await submitForReview(host, task);
    const before = counts(host);
    host.orca.agentCatalog.installedAgents = [...ALL_INSTALLED];
    const callsBefore = host.orca.agentCatalog.calls;

    await expectGovError(
      makeReviewService(host).onMergeReady({ taskId: task.taskId, session: 'gov-poll' }),
      'E_AGENT_NOT_INSTALLED',
      '拒绝启动: antigravity',
    );
    assert.equal(host.orca.agentCatalog.calls, callsBefore + 1, '建评审前核对一次安装名单');
    assertRejectedBeforeAnyResource(host, task.taskId, before);

    // 装上以后同一个提交可以建评审。
    host.orca.agentCatalog.installedAgents = [...ALL_INSTALLED, 'antigravity'];
    const session = await makeReviewService(host).onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
    assert.ok(session.reviewId.startsWith('grv_'));
    assert.equal(startByAgent(host, 'antigravity')?.['model'], 'gemini-4-neon');
  } finally {
    host.dispose();
  }
});

test('安装名单查不到时同样拒绝：Orca 报错原样上抛；查询挂起到时报 E_ORCA_CALL_FAILED。两种情况都没有任何副作用', async () => {
  const broken = createReviewHost();
  try {
    const task = await setupActiveTask(broken, engineeringSpec('gt-rev-role-orca-down', { executor: 'opencode', reviewer: 'claude' }));
    await submitForReview(broken, task);
    const before = counts(broken);
    broken.orca.agentCatalog.error = new OrcaAdapterError('E_ORCA_RUNTIME_DOWN', 'Orca runtime 未就绪', { verb: 'status' });
    await expectGovError(makeReviewService(broken).onMergeReady({ taskId: task.taskId, session: 'gov-poll' }), 'E_ORCA_RUNTIME_DOWN');
    assertRejectedBeforeAnyResource(broken, task.taskId, before);
  } finally {
    broken.dispose();
  }

  const hung = createReviewHost();
  try {
    const task = await setupActiveTask(hung, engineeringSpec('gt-rev-role-hang', { executor: 'opencode', reviewer: 'claude' }));
    await submitForReview(hung, task);
    const before = counts(hung);
    hung.orca.agentCatalog.hang = true;
    const err = await expectGovError(
      makeReviewService(hung).onMergeReady({ taskId: task.taskId, session: 'gov-poll' }),
      'E_ORCA_CALL_FAILED',
      '安装名单查询超时',
    );
    assert.equal(isUncertainOutcome(err), false, '查询只读，超时不算结果不确定');
    assertRejectedBeforeAnyResource(hung, task.taskId, before);
  } finally {
    hung.dispose();
  }
});

test('等待安装名单期间任务被取消：不建评审，未暂停开发环境、未建工作区和容器、未派发评审者', async () => {
  const host = createReviewHost();
  try {
    const task = await setupActiveTask(host, engineeringSpec('gt-rev-role-cancelled', { executor: 'opencode', reviewer: 'claude' }));
    await submitForReview(host, task);
    const before = counts(host);
    const gate = installedQueryGate();
    host.orca.agentCatalog.gate = gate.promise;

    const pending = makeReviewService(host).onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
    assert.equal(host.env.suspendCalls.length, 0, '名单查询排在暂停开发环境之前');
    // 等待期间任务被取消。
    host.db.prepare("UPDATE tasks SET status = 'CANCELLED' WHERE task_id = ?").run(task.taskId);
    gate.release();

    await expectGovError(pending, 'E_REQUEST_INVALID', '任务状态在解析评审者期间发生变化');
    assertRejectedBeforeAnyResource(host, task.taskId, before, 'CANCELLED');
  } finally {
    host.dispose();
  }
});

test('建评审被另一路抢先：后到的 onMergeReady 在名单查询返回后发现同一提交已有评审，返回已有的，不重复建资源；先到的评审已被接受、任务状态变了也一样', async () => {
  const host = createReviewHost();
  try {
    const task = await setupActiveTask(host, engineeringSpec('gt-rev-role-raced', { executor: 'opencode', reviewer: 'claude' }));
    await submitForReview(host, task);
    const before = counts(host);
    const callsBefore = host.orca.agentCatalog.calls;
    const reviews = makeReviewService(host);

    // 两路先后进入，入口处都还没有评审行，各自的名单查询停在不同的门闩上。
    const firstGate = installedQueryGate();
    host.orca.agentCatalog.gate = firstGate.promise;
    const first = reviews.onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
    const secondGate = installedQueryGate();
    host.orca.agentCatalog.gate = secondGate.promise;
    const second = reviews.onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
    assert.equal(host.orca.agentCatalog.calls, callsBefore + 2, '两路都停在安装名单查询上');

    // 先进入的那一路先拿到名单，把评审建完。
    firstGate.release();
    const created = await first;
    assert.equal(created.idempotentReplay, false);
    assert.ok(typeof created.reviewerToken === 'string', '先到的一路拿到评审者令牌');

    // 先到的评审随即被接受，任务从 REVIEW_REQUESTED 进了 IN_REVIEW。后到的那一路这时才拿到名单。
    // 判断顺序要和入口一样，先判同一提交有没有评审，再比任务状态：状态变了也返回已有的评审。
    host.db.prepare("UPDATE tasks SET status = 'IN_REVIEW' WHERE task_id = ?").run(task.taskId);
    secondGate.release();
    const replayed = await second;
    assert.equal(replayed.idempotentReplay, true, '后到的一路拿回已有的评审，不因为任务状态变了而报错');
    assert.equal(replayed.taskStatus, 'IN_REVIEW', '返回的是此刻的任务状态');
    assert.equal(replayed.reviewId, created.reviewId);
    assert.equal(replayed.dispatchId, created.dispatchId);
    assert.equal(replayed.reviewerToken, null, '令牌只在首次创建时发过');

    assert.equal(Number(host.db.prepare('SELECT COUNT(*) AS c FROM reviews').get()?.c), 1, '只有一行评审');
    assert.equal(host.jj.workspaceAddCalls.length, before.workspaces + 1, '只建了一个评审工作区');
    assert.equal(host.env.createCalls.length, before.envs + 1, '只建了一个评审容器');
    assert.equal(host.env.suspendCalls.length, 1, '只暂停了一次开发环境');
    assert.equal(host.orca.workerStartCalls.length, before.starts + 1, '只派发了一个评审者');
  } finally {
    host.dispose();
  }
});

test('评审者对象与 reviewer 阶段通道的冲突在登记时就被拒', async () => {
  const host = createReviewHost();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-reviewer-role-'));
  const settingsPath = path.join(dir, 'chan-reviewer.settings.json');
  fs.writeFileSync(settingsPath, '{}\n', 'utf8');
  // GovConfig.channels 是可选可变字段：宿主配置补登记通道。
  (host.config as GovConfig).channels = [{ channelId: 'chan-reviewer', settingsPath }];
  try {
    await expectGovError(
      setupActiveTask(
        host,
        engineeringSpec(
          'gt-rev-role-chan-object',
          { executor: 'opencode', reviewer: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' } },
          { reviewer: 'chan-reviewer' },
        ),
      ),
      'E_ROLE_CHANNEL_CONFLICT',
      '通道和 agent 对象只能选一种',
    );
    assert.equal(Number(host.db.prepare('SELECT COUNT(*) AS c FROM tasks').get()?.c), 0, '不写任务行');
    assert.equal(host.orca.taskCreateCalls.length, 0, '不向 Orca 登记');
    assert.equal(host.orca.agentCatalog.calls, 0, '不查询安装名单');
  } finally {
    host.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('评审者点名 claude 或 codex 时 reviewer 阶段通道照旧生效；执行者的对象写法不受它影响', async () => {
  const host = createReviewHost();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-reviewer-role-'));
  const settingsPath = path.join(dir, 'chan-reviewer.settings.json');
  fs.writeFileSync(settingsPath, '{}\n', 'utf8');
  (host.config as GovConfig).channels = [{ channelId: 'chan-reviewer', settingsPath }];
  try {
    for (const reviewer of ['codex', { agent: 'claude' }]) {
      const task = await setupActiveTask(
        host,
        engineeringSpec(
          `gt-rev-role-chan-${typeof reviewer === 'string' ? reviewer : reviewer.agent}`,
          { executor: { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4', effort: 'max' }, reviewer },
          { reviewer: 'chan-reviewer' },
        ),
      );
      await submitForReview(host, task);
      const session = await makeReviewService(host).onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
      assert.ok(session.reviewId.startsWith('grv_'));
      // 评审者以通道的 agent Command 启动，不带模型和强度。
      assert.ok(
        host.orca.workerStartCalls.some((call) => call.agent === `claude --settings ${settingsPath}`),
        '评审者应以通道的 agent Command 启动',
      );
      const created = taskEvents(host, task.taskId, 'review_created').at(-1);
      assert.equal(created?.['channelId'], 'chan-reviewer');
      assert.equal(Object.hasOwn(created ?? {}, 'model'), false);
      // 执行者是对象写法，不受 reviewer 阶段通道影响：模型和强度照常带出。
      const executorStarts = host.orca.workerStartCalls.filter((call) => call.agent === 'omp');
      const executorStart = executorStarts.at(-1);
      assert.equal(executorStart?.model, 'zhipu-coding-plan/glm-5.4');
      assert.equal(executorStart?.effort, 'max');
    }
  } finally {
    host.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
