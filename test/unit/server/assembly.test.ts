/**
 * T6.2 生产 server 装配单测：startServer 现场构造真实适配器并装配
 * claimDeps/reviewDeps/childrenDeps——12 个动作（declare、claim、accept、
 * submit、fail、cancel、rebase、review-request、review-accept、review-submit、
 * manual-approve、split）经 HTTP 真实可达（行为探针：命中 handler 内的库级/
 * 载荷校验错误，而不是 501 E_ACTION_UNIMPLEMENTED「只在类型层出现」）；
 * 并验证任务并发准入在生产装配下生效。
 */
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { insertClaim, insertTask } from '../state/testing.ts';
import { bootHost, call, createHostPaths, expectError, expectOk, type TestHost } from '../api/testing.ts';
import { assembleProductionCoreDeps } from '../../../src/server.ts';
import type { GovConfig } from '../../../src/config.ts';
import { DETERMINISTIC_METRIC_NAMES } from '../../../src/services/judge-deterministic.ts';
import type { JudgeDesignView, JudgeOutput } from '../../../src/services/judge.ts';

let shared: TestHost | undefined;

async function host(): Promise<TestHost> {
  if (shared === undefined) {
    shared = await bootHost(createHostPaths());
  }
  return shared;
}

interface RoleTokens {
  readonly operator: string;
  readonly coordinator: string;
  readonly executor: string;
  readonly reviewer: string;
}

async function roleTokens(h: TestHost): Promise<RoleTokens> {
  // executor/reviewer 动作全部落在具体任务上，签发必须绑定 taskId（§令牌模型）。
  // 绑定与探针同用 gt-probe（capabilities.task_id 有外键，先落任务行）。
  const probeTaskId = 'gt-probe';
  const existing = h.db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(probeTaskId);
  if (existing === undefined) {
    insertTask(h.db, probeTaskId, 'DECLARED');
  }
  const issue = async (role: 'coordinator' | 'executor' | 'reviewer'): Promise<string> => {
    const result = expectOk(
      await call(h, {
        token: h.operatorToken,
        action: 'token-issue',
        payload: {
          role,
          ...(role === 'executor' || role === 'reviewer' ? { taskId: probeTaskId } : {}),
        },
      }),
    );
    return String(result['token']);
  };
  return {
    operator: h.operatorToken,
    coordinator: await issue('coordinator'),
    executor: await issue('executor'),
    reviewer: await issue('reviewer'),
  };
}

test('生产装配：12 个动作全部注册可达（行为探针逐个命中 handler 内校验，而非 501）', async () => {
  const h = await host();
  const tokens = await roleTokens(h);
  // gt-probe 是 DECLARED、无 Orca 登记、无认领、无验收标准的任务：每个探针
  // 都命中 handler/服务内部的库级校验（动作真实可达），而非 501 未注册。
  const probes: ReadonlyArray<{ readonly action: string; readonly token: string; readonly payload: unknown; readonly code: string }> = [
    { action: 'declare', token: tokens.coordinator, payload: { spec: {} }, code: 'E_SPEC_INVALID' },
    { action: 'claim', token: tokens.coordinator, payload: { taskId: 'gt-probe' }, code: 'E_CLAIM_STATE_INVALID' },
    { action: 'accept', token: tokens.executor, payload: { taskId: 'gt-probe' }, code: 'E_CLAIM_STATE_INVALID' },
    {
      action: 'submit',
      token: tokens.executor,
      payload: { taskId: 'gt-probe', claimId: 'gc-none', evidenceManifest: [] },
      code: 'E_SUBMIT_INVALID',
    },
    { action: 'fail', token: tokens.executor, payload: { taskId: 'gt-probe' }, code: 'E_SUBMIT_INVALID' },
    { action: 'rebase', token: tokens.executor, payload: { taskId: 'gt-probe' }, code: 'E_REQUEST_INVALID' },
    {
      action: 'review-request',
      token: tokens.executor,
      payload: { taskId: 'gt-probe', claimId: 'gc-none' },
      code: 'E_REVIEW_REQUEST_INVALID',
    },
    { action: 'review-accept', token: tokens.reviewer, payload: { taskId: 'gt-probe', reviewId: 'grv-none' }, code: 'E_REVIEW_FORBIDDEN' },
    {
      action: 'review-submit',
      token: tokens.reviewer,
      payload: { taskId: 'gt-probe', reviewId: 'grv-none', verdict: 'approved', findings: [], evidence: [], reportRef: 'r' },
      code: 'E_REVIEW_FORBIDDEN',
    },
    { action: 'manual-approve', token: tokens.operator, payload: { taskId: 'gt-probe', criterionId: 'c' }, code: 'E_REQUEST_INVALID' },
    { action: 'cancel', token: tokens.operator, payload: { taskId: 'gt-none' }, code: 'E_NOT_FOUND' },
    { action: 'split', token: tokens.executor, payload: { taskId: 'gt-probe', childSpec: {} }, code: 'E_REQUEST_INVALID' },
  ];
  assert.equal(probes.length, 12);
  for (const probe of probes) {
    // 未注册动作会得到 501 E_ACTION_UNIMPLEMENTED；这里逐个断言命中 handler
    // 内的校验错误（200 之外的领域错误码），证明注册路径真实存在。
    const result = await call(h, {
      token: probe.token,
      action: probe.action,
      payload: probe.payload,
    });
    expectError(result, probe.code);
    assert.notEqual(result.status, 501, `动作 ${probe.action} 不应是未实现`);
  }
});

test('v2 任务书经生产装配 declare 路由：research/experiment/engineering 校验分支真实可达', async () => {
  const h = await host();
  const tokens = await roleTokens(h);
  const v2Research: Record<string, unknown> = {
    schemaVersion: 2,
    taskId: 'gt-probe-v2r',
    problem: '调研探针',
    inScope: ['模型路由'],
    outOfScope: ['实现'],
    nonGoals: ['不写代码'],
    workType: 'research',
    complexity: 'simple',
    stageChannels: {},
    sourceScope: ['官方文档'],
    runRoot: '/tmp/gov-probe-v2-run',
    artifactRoot: '/srv/delivery/gov-probe-v2',
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxSources: 5, maxSourceBytes: 102_400, maxWallSeconds: 600 },
  };
  const v2Engineering: Record<string, unknown> = {
    schemaVersion: 2,
    taskId: 'gt-probe-v2e',
    problem: '工程探针',
    inScope: ['src/'],
    outOfScope: ['docs/'],
    nonGoals: ['不换模型'],
    workType: 'engineering',
    complexity: 'medium',
    stageChannels: {},
    riskLevel: 'ultra',
    ownedPaths: ['src/a.ts'],
    repoId: 'demo',
    target: { kind: 'top-level', bookmark: 'main' },
    baseCommitId: '1f'.repeat(20),
    acceptanceCriteria: [
      { type: 'manual', criterionId: 'm1', config: { description: '人工验收' } },
    ],
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxReviewRounds: 2, maxWallSeconds: 600, maxEvidenceBytes: 102_400 },
  };
  const v2Experiment: Record<string, unknown> = {
    schemaVersion: 2,
    taskId: 'gt-probe-v2x',
    problem: '实验探针',
    inScope: ['模型路由'],
    outOfScope: ['实现'],
    nonGoals: ['不写代码'],
    workType: 'experiment',
    complexity: 'simple',
    stageChannels: {},
    baseline: 'main 当前实现',
    metrics: ['通过数'],
    runRoot: '/tmp/gov-probe-v2x-run',
    artifactRoot: '/srv/delivery/gov-probe-v2x',
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: {
      maxRuns: 4,
      maxConcurrentRuns: 2,
      maxRunSeconds: 600,
      maxWallSeconds: 600,
      maxEvidenceBytes: 102_400,
    },
  };

  // 该宿主配置未登记任何通道：任何 stageChannels 引用都应 E_CHANNEL_NOT_CONFIGURED。
  const probes: ReadonlyArray<{ readonly name: string; readonly spec: Record<string, unknown>; readonly code: string }> = [
    { name: 'research 缺来源范围', spec: { ...v2Research, sourceScope: undefined }, code: 'E_SPEC_INVALID' },
    {
      name: 'research 引用未配置通道',
      spec: { ...v2Research, stageChannels: { collect: 'chan-none' } },
      code: 'E_CHANNEL_NOT_CONFIGURED',
    },
    { name: 'engineering 未知 riskLevel', spec: v2Engineering, code: 'E_RISK_LEVEL_INVALID' },
    {
      name: 'experiment 引用未配置通道',
      spec: { ...v2Experiment, stageChannels: { runner: 'chan-none' } },
      code: 'E_CHANNEL_NOT_CONFIGURED',
    },
  ];
  for (const probe of probes) {
    // declare 的 payload 即任务书本体（createDeclareHandler 直接以 payload 为 spec）。
    const result = await call(h, {
      token: tokens.coordinator,
      action: 'declare',
      payload: probe.spec,
    });
    expectError(result, probe.code);
    assert.notEqual(result.status, 501, `v2 declare 路由(${probe.name})不应是未实现`);
  }
});

test('生产装配：claim 在两任务占用时经 HTTP 阻断（E_BUDGET_EXCEEDED 等待，不触适配器）', async () => {
  const h = await host();
  const tokens = await roleTokens(h);
  insertTask(h.db, 'gt-slot-1', 'ACTIVE');
  insertTask(h.db, 'gt-slot-2', 'ACTIVE');
  insertClaim(h.db, 'gc-slot-1', 'gt-slot-1', 'ACTIVE');
  insertClaim(h.db, 'gc-slot-2', 'gt-slot-2', 'ACTIVE');
  insertTask(h.db, 'gt-server-wait', 'DECLARED');
  h.db.prepare('UPDATE tasks SET orca_task_id = ? WHERE task_id = ?').run('ot-server-wait', 'gt-server-wait');

  expectError(
    await call(h, {
      token: tokens.coordinator,
      action: 'claim',
      payload: { taskId: 'gt-server-wait' },
    }),
    'E_BUDGET_EXCEEDED',
  );
  assert.equal(
    Number(h.db.prepare("SELECT COUNT(*) AS c FROM claims WHERE task_id = 'gt-server-wait'").get()?.c),
    0,
    '等待不留认领行',
  );
  assert.equal(
    String(h.db.prepare("SELECT status FROM tasks WHERE task_id = 'gt-server-wait'").get()?.status),
    'DECLARED',
    '治理状态不变',
  );
});

test('status 动作：T6.2 起返回 nextStep 与 notifications，原字段保持', async () => {
  const h = await host();
  const tokens = await roleTokens(h);
  insertTask(h.db, 'gt-status-rich', 'DECLARED');
  const result = expectOk(
    await call(h, { token: tokens.coordinator, action: 'status', payload: { taskId: 'gt-status-rich' } }),
  );
  assert.equal((result['task'] as Record<string, unknown>)['status'], 'DECLARED');
  assert.equal(result['currentClaim'], null);
  assert.equal(typeof result['nextStep'], 'string');
  assert.ok(String(result['nextStep']).length > 0);
  assert.ok(Array.isArray(result['notifications']));
});

test('P3.2 生产装配：experimentDeps 注入确定性 judge（接线锁定 + 独立路径重算一致）', async () => {
  // 纯构造装配（适配器构造仅做只读探测，不派生进程、不写盘），不启服务器、不触 daemon。
  const config: GovConfig = {
    schemaVersion: 1,
    repos: [{ repoId: 'demo', hostPath: '/srv/repos/demo', targets: ['main'] }],
    archiveRoot: '/tmp/gov-unit-assembly-archive',
  };
  const deps = assembleProductionCoreDeps(config, '/tmp/gov-unit-assembly-config.json');
  const judge = deps.experimentDeps?.judge;
  assert.ok(judge !== undefined, '生产装配必须注入确定性 judge（删除注入本测试必须红）');
  assert.ok(deps.researchDeps !== undefined && deps.claimDeps !== undefined, '其余装配面保持完整');

  // 接线行为锁定：同一评分输入，装配 judge 的输出在指标目录内逐指标合法，
  // 且 judgeId 为输入内容寻址（离线复核路径与 P3.2 试点 judge 一致）。
  const design: JudgeDesignView = {
    baseline: 'deepseek 通道',
    metrics: [...DETERMINISTIC_METRIC_NAMES],
    primaryVariable: '模型通道',
    fixedInputs: ['同一 case 序列'],
    sampleStrategy: '8 case × 2 臂配对',
    stoppingRule: 'case 序列跑完或预算耗尽',
    arms: [
      { armId: 'deepseek', isBaseline: true, value: 'deepseek' },
      { armId: 'kimi-for-coding', isBaseline: false, value: 'kimi-for-coding' },
    ],
  };
  const runs = [
    {
      runId: 'probe-1',
      armId: 'deepseek',
      outcome: 'completed' as const,
      summary: JSON.stringify({ costTokens: 100, latencyMs: 1000, attempt: 1, scopeViolation: false }),
      exitCode: 0,
      contentHash: null,
    },
  ];
  const output = (await judge.evaluate({ design, runs })) as JudgeOutput;
  assert.equal(output.metrics.length, DETERMINISTIC_METRIC_NAMES.length);
  for (const metric of output.metrics) {
    assert.equal(metric.denominator, 1);
    assert.equal(metric.scored + metric.missing + metric.degraded + metric.failed, 1, `${metric.metric} 四分类齐全`);
  }
  assert.ok(output.judgeId.startsWith('judge-det-'), 'judgeId 内容寻址前缀');
  const replay = (await judge.evaluate({ design, runs })) as JudgeOutput;
  assert.deepEqual(replay, output, '同一评分输入重算逐字一致');
});

after(async () => {
  await shared?.dispose();
});
