/**
 * P1.1 v2 任务书认领/接受单测（research/experiment 分支）：
 * - runRoot 路径全链：无 jj/env/trust，worker 以 runRoot 启动，清理台账登记
 *   run-root(destroy)/artifact-root(retain)；
 * - worker 令牌期限：min(剩余任务墙钟, 配置上限)，重派沿用同一锚定有效期；
 * - 墙钟耗尽在创建任何认领资源前拒绝（E_BUDGET_EXCEEDED，不改状态）；
 * - 确定失败回滚只删 runRoot，artifactRoot 永不删除；
 * - v2 engineering 走原 workspace 管线（投影复用）；accept 分支不切容器写权限。
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createClaimService } from '../../../src/services/claims.ts';
import {
  createFakeHost,
  declareSampleTask,
  expectGovError,
  sampleSpec,
  type FakeHost,
} from './testing.ts';

const SESSION = 'cap-coord-v2';

function makeService(h: FakeHost, options: { readonly ttlCapSeconds?: number } = {}) {
  return createClaimService({
    db: h.db,
    config: h.config,
    orca: h.orca,
    jj: h.jj,
    env: h.env,
    trustProvision: h.trust.provision,
    stepTimeoutMs: h.deps.stepTimeoutMs,
    ...(options.ttlCapSeconds !== undefined ? { workerTokenTtlCapSeconds: options.ttlCapSeconds } : {}),
  });
}

function researchSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId: 'gt-v2-research',
    problem: '调研多模型路由实践',
    inScope: ['模型路由'],
    outOfScope: ['实现'],
    nonGoals: ['不写代码'],
    workType: 'research',
    complexity: 'simple',
    stageChannels: { collect: 'chan-a' },
    sourceScope: ['官方文档'],
    runRoot: join(tmpdir(), 'gov-claims-v2-run'),
    artifactRoot: join(homedir(), '.gov-claims-v2-artifact'),
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxSources: 20, maxSourceBytes: 10_000_000, maxWallSeconds: 3_600 },
    ...overrides,
  };
}

function experimentSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const spec = researchSpec({
    taskId: 'gt-v2-experiment',
    workType: 'experiment',
    stageChannels: { run: 'chan-b' },
    baseline: 'main 当前实现',
    metrics: ['通过数'],
    budget: {
      maxRuns: 4,
      maxConcurrentRuns: 2,
      maxRunSeconds: 600,
      maxWallSeconds: 3_600,
      maxEvidenceBytes: 1_000_000,
    },
    ...overrides,
  });
  delete spec['sourceScope']; // sourceScope 只属 research 分型
  return spec;
}

function engineeringV2Spec(): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId: 'gt-v2-engineering',
    problem: '工程任务 v2',
    inScope: ['src/a'],
    outOfScope: ['docs/'],
    nonGoals: ['不换模型'],
    workType: 'engineering',
    complexity: 'medium',
    stageChannels: { implement: 'chan-a' },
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

/** 在指定任务名下注入一条历史 worker 启动尝试事件（墙钟锚点）。 */
function seedWorkerStartAnchor(h: FakeHost, taskId: string, ageSeconds: number): void {
  h.db
    .prepare(
      "INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, 'test', '{}', 'x', ?)",
    )
    .run(taskId, 'claim_worker_start', new Date(Date.now() - ageSeconds * 1000).toISOString());
}

function cleanupArtifactRoot(): void {
  fs.rmSync(join(homedir(), '.gov-claims-v2-artifact'), { recursive: true, force: true });
}

test('research 认领全链：runRoot 启动、无工作区/容器/信任、清理台账登记 destroy+retain', async () => {
  const h = createFakeHost();
  try {
    const spec = researchSpec({ runRoot: join(dirname(h.config.repos[0]!.hostPath), 'run') });
    const { taskId } = await declareSampleTask(h, spec);
    const service = makeService(h);
    const claim = await service.claim(SESSION, { taskId });

    assert.equal(claim.workType, 'research');
    assert.ok(claim.workType === 'research');
    assert.equal(claim.runRoot, (spec as { runRoot: string }).runRoot);
    assert.equal(claim.artifactRoot, (spec as { artifactRoot: string }).artifactRoot);
    assert.ok(fs.existsSync(claim.runRoot), 'runRoot 应已创建');
    assert.ok(fs.existsSync(claim.artifactRoot), 'artifactRoot 应已创建');

    // 不创建代码工作区/容器/信任条目；worker 以 runRoot 启动。
    assert.equal(h.jj.workspaceAddCalls.length, 0);
    assert.equal(h.env.createCalls.length, 0);
    assert.equal(h.trust.provisionCalls.length, 0);
    assert.equal(h.orca.workerStartCalls[0]?.worktree, `path:${claim.runRoot}`);
    assert.equal(h.orca.workerStartCalls[0]?.agent, 'opencode');

    // 认领行无工作区绑定；无 workspaces 行。
    const claimRow = h.db.prepare('SELECT workspace_id FROM claims WHERE claim_id = ?').get(claim.claimId);
    assert.equal(claimRow?.workspace_id, null);
    assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS c FROM workspaces').get()?.c), 0);

    // 清理台账：run-root=destroy、artifact-root=retain，均 pending。
    const items = h.db
      .prepare('SELECT kind, ref_id, expected_state, status FROM cleanup_items WHERE task_id = ? ORDER BY kind')
      .all(taskId);
    assert.deepEqual(
      items.map((i) => [String(i.kind), String(i.expected_state), String(i.status)]),
      [
        ['artifact-root', 'retained', 'pending'],
        ['run-root', 'destroyed', 'pending'],
      ],
    );

    // target_json 落 worktype 标记（不持久化工程 target）。
    const target = JSON.parse(String(h.db.prepare('SELECT target_json FROM tasks WHERE task_id = ?').get(taskId)?.target_json));
    assert.deepEqual(target, { kind: 'worktype', workType: 'research' });

    // 令牌期限 = 首次锚点（now）+ maxWallSeconds。
    assert.ok(claim.executorTokenExpiresAt !== null);
    const expectedExpiry = Date.now() + 3_600_000;
    assert.ok(Math.abs(Date.parse(claim.executorTokenExpiresAt) - expectedExpiry) < 5_000);
  } finally {
    h.dispose();
    cleanupArtifactRoot();
  }
});

test('experiment 令牌期限取 min(剩余墙钟, 配置上限)：重派沿用同一锚定有效期', async () => {
  const h = createFakeHost();
  try {
    const budget = { maxRuns: 4, maxConcurrentRuns: 2, maxRunSeconds: 600, maxWallSeconds: 60, maxEvidenceBytes: 1_000_000 };
    const runRoot = join(dirname(h.config.repos[0]!.hostPath), 'run');

    // 任务 A：验证 min(剩余, 上限)。锚点 30s 前，剩余 ≈30s，上限 10s。
    const { taskId: taskIdA } = await declareSampleTask(
      h,
      experimentSpec({ taskId: 'gt-v2-exp-a', runRoot, budget }),
    );
    seedWorkerStartAnchor(h, taskIdA, 30);
    const claim = await makeService(h, { ttlCapSeconds: 10 }).claim(SESSION, { taskId: taskIdA });
    assert.equal(claim.workType, 'experiment');
    const expectedCapped = Date.now() + 10_000;
    assert.ok(
      Math.abs(Date.parse(claim.executorTokenExpiresAt as string) - expectedCapped) < 5_000,
      `到期应≈now+10s（min 截断），实际 ${claim.executorTokenExpiresAt}`,
    );

    // 任务 B：同一锚定截止（剩余≈30s），未配上限 → 不重新满额 60s。
    const { taskId: taskIdB } = await declareSampleTask(
      h,
      experimentSpec({ taskId: 'gt-v2-exp-b', runRoot: `${runRoot}-b`, budget }),
    );
    seedWorkerStartAnchor(h, taskIdB, 30);
    const claimB = await makeService(h).claim(SESSION, { taskId: taskIdB });
    const expectedRemaining = Date.now() + 30_000;
    assert.ok(
      Math.abs(Date.parse(claimB.executorTokenExpiresAt as string) - expectedRemaining) < 5_000,
      `到期应≈锚点+60s（剩余≈30s，非重新满额），实际 ${claimB.executorTokenExpiresAt}`,
    );
  } finally {
    h.dispose();
    cleanupArtifactRoot();
  }
});

test('墙钟耗尽：E_BUDGET_EXCEEDED 且不留认领行/目录（不改状态、不自动重试）', async () => {
  const h = createFakeHost();
  try {
    const runRoot = join(dirname(h.config.repos[0]!.hostPath), 'run');
    const spec = researchSpec({
      runRoot,
      budget: { maxSources: 5, maxSourceBytes: 100_000, maxWallSeconds: 60 },
    });
    const { taskId } = await declareSampleTask(h, spec);
    seedWorkerStartAnchor(h, taskId, 120); // 预算 60s 已耗尽

    await expectGovError(makeService(h).claim(SESSION, { taskId }), 'E_BUDGET_EXCEEDED', '墙钟');
    assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS c FROM claims').get()?.c), 0, '不留认领行');
    assert.equal(fs.existsSync(runRoot), false, '不创建 runRoot');
    assert.equal(h.orca.workerStartCalls.length, 0);
    assert.equal(String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status), 'DECLARED');
  } finally {
    h.dispose();
    cleanupArtifactRoot();
  }
});

test('experiment 缺预算字段在声明即被拒（不触「永不过期」令牌路径）', async () => {
  const h = createFakeHost();
  try {
    const bad = experimentSpec({ runRoot: join(dirname(h.config.repos[0]!.hostPath), 'run') });
    delete ((bad as { budget: Record<string, unknown> }).budget)['maxWallSeconds'];
    await expectGovError(declareSampleTask(h, bad).then(() => undefined), 'E_SPEC_INVALID');
  } finally {
    h.dispose();
    cleanupArtifactRoot();
  }
});

test('research 认领确定失败：回滚只删 runRoot，artifactRoot 保留，台账仍登记', async () => {
  const h = createFakeHost();
  try {
    const runRoot = join(dirname(h.config.repos[0]!.hostPath), 'run');
    const artifactRoot = join(homedir(), '.gov-claims-v2-artifact');
    const { taskId } = await declareSampleTask(h, researchSpec({ runRoot, artifactRoot }));
    h.orca.script.push({ kind: 'receipt-failed', failedStage: 'worktree_create' });

    const service = makeService(h);
    await expectGovError(service.claim(SESSION, { taskId }), 'E_CLAIM_PREP_FAILED');
    assert.equal(fs.existsSync(runRoot), false, 'runRoot 应回滚删除');
    assert.equal(fs.existsSync(artifactRoot), true, 'artifactRoot 不得删除');
    assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS c FROM claims').get()?.c), 0, '认领行释放');
    assert.equal(
      Number(h.db.prepare("SELECT COUNT(*) AS c FROM cleanup_items WHERE task_id = ?").get(taskId)?.c),
      2,
      '清理台账保留（重认领幂等再登记）',
    );

    // 重认领干净走通（同锚点，目录重建）。
    const second = await service.claim(SESSION, { taskId });
    assert.equal(second.status, 'DISPATCHED');
    assert.ok(fs.existsSync(runRoot));
  } finally {
    h.dispose();
    cleanupArtifactRoot();
  }
});

test('research accept：直接翻状态、不切容器写权限、返回 runRoot/artifactRoot', async () => {
  const h = createFakeHost();
  try {
    const spec = researchSpec({ runRoot: join(dirname(h.config.repos[0]!.hostPath), 'run') });
    const { taskId } = await declareSampleTask(h, spec);
    const service = makeService(h);
    const claim = await service.claim(SESSION, { taskId });
    const accepted = await service.accept({
      taskId,
      claimId: claim.claimId,
      tokenClaimId: claim.claimId,
      session: 'cap-exec-v2',
    });

    assert.equal(accepted.status, 'ACTIVE');
    assert.equal(accepted.taskStatus, 'ACTIVE');
    assert.ok(accepted.workType === 'research');
    assert.equal(accepted.runRoot, (spec as { runRoot: string }).runRoot);
    assert.equal(accepted.artifactRoot, (spec as { artifactRoot: string }).artifactRoot);
    assert.equal(h.env.setWritableCalls.length, 0, '无容器写权限切换');
    assert.equal(h.env.setReadonlyCalls.length, 0);
  } finally {
    h.dispose();
    cleanupArtifactRoot();
  }
});

test('v2 engineering 认领走原 workspace 管线（投影复用）', async () => {
  const h = createFakeHost();
  try {
    const { taskId } = await declareSampleTask(h, engineeringV2Spec());
    const claim = await makeService(h).claim(SESSION, { taskId });

    assert.ok(claim.workType === 'engineering');
    assert.ok(claim.workspace.hostPath.length > 0);
    assert.equal(h.jj.workspaceAddCalls.length, 1);
    assert.equal(h.env.createCalls.length, 1);
    assert.equal(h.orca.workerStartCalls[0]?.agent, 'opencode');

    // 工程验收标准行照常落库。
    const criteria = h.db.prepare('SELECT COUNT(*) AS c FROM acceptance_criteria WHERE task_id = ?').get(taskId);
    assert.equal(Number(criteria?.c), 1);
  } finally {
    h.dispose();
  }
});

test('v1 任务书认领结果形状不变（回归）', async () => {
  const h = createFakeHost();
  try {
    const { taskId } = await declareSampleTask(h, sampleSpec());
    const claim = await makeService(h).claim(SESSION, { taskId });
    assert.ok(claim.workType === 'engineering');
    assert.ok(claim.workspace.workspaceId.length > 0);
  } finally {
    h.dispose();
  }
});
