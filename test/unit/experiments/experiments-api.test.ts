/**
 * P2.2 api.ts 实验路由单测：experiment 任务的 declare/claim/cancel 经注册表到达
 * 实验服务；experimentDeps 缺省时明确 E_ACTION_UNIMPLEMENTED（不误走工程路径）；
 * engineering/research 任务行为逐字保持。
 */
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import type { TokenInfo } from '../../../src/auth.ts';
import {
  createHandlerRegistry,
  registerCoreHandlers,
  type ActionContext,
  type CoreHandlerDeps,
} from '../../../src/api.ts';
import { readWorkflowStatus } from '../../../src/services/workflow-state.ts';
import { createExperimentHost, experimentSpec, type ExperimentHost } from './testing.ts';
import { createResearchHost, researchSpec, type ResearchHost } from '../research/testing.ts';
import { expectGovError } from '../claims/testing.ts';

const hosts: Array<ExperimentHost | ResearchHost> = [];

function host(): ExperimentHost {
  const h = createExperimentHost();
  hosts.push(h);
  return h;
}

const coordinatorToken: TokenInfo = {
  capabilityId: 'cap-coord',
  role: 'coordinator',
  taskId: null,
  claimId: null,
  reviewId: null,
  actions: ['declare', 'claim', 'status'],
  expiresAt: null,
};

const operatorToken: TokenInfo = {
  capabilityId: 'cap-op',
  role: 'operator',
  taskId: null,
  claimId: null,
  reviewId: null,
  actions: ['cancel'],
  expiresAt: null,
};

function ctxFor(
  h: ExperimentHost,
  payload: unknown,
  token: TokenInfo = coordinatorToken,
): ActionContext {
  return {
    db: h.db,
    dbPath: ':memory:',
    config: h.config,
    configPath: '(test)',
    token,
    payload,
  };
}

function coreDeps(h: ExperimentHost, withExperiment: boolean): CoreHandlerDeps {
  return {
    config: h.config,
    configPath: '(test)',
    claimDeps: {
      config: h.config,
      orca: h.orca,
      jj: h.deps.jj,
      env: h.deps.env,
      stepTimeoutMs: h.deps.stepTimeoutMs,
    },
    // cancel 注册在 reviewDeps 块：路由测试不触真实 jj/env 面，扩展端口以 never 适配。
    reviewDeps: {
      orca: h.orca,
      jj: h.deps.jj as never,
      env: h.deps.env as never,
    },
    researchDeps: h.deps,
    ...(withExperiment ? { experimentDeps: h.deps } : {}),
  };
}

after(async () => {
  for (const h of hosts) {
    h.dispose();
  }
});

test('experimentDeps 缺省：experiment declare/claim/cancel 明确未实现，不落工程路径', async () => {
  const h = host();
  const registry = createHandlerRegistry();
  registerCoreHandlers(registry, coreDeps(h, false));

  const spec = experimentSpec(h.root, { artifactRoot: h.artifactRoot, taskId: 'gt-exp-route-1' });
  const declare = registry.lookup('declare');
  assert.ok(declare);
  await expectGovError(declare(ctxFor(h, spec)), 'E_ACTION_UNIMPLEMENTED', '实验流程服务未装配');
  // 不误走工程路径：无任务行、无声明事件。
  assert.equal(h.db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE task_id = 'gt-exp-route-1'").get()?.c, 0);

  // claim：先以 base 路径铺一个 experiment 任务行（不经路由），再断言路由拒绝。
  const { declareTask } = await import('../../../src/services/tasks.ts');
  await declareTask(
    { db: h.db, config: h.config, orca: h.orca },
    { spec, session: 'cap-d' },
  );
  h.db.prepare("UPDATE tasks SET orca_task_id = 'ot-1' WHERE task_id = 'gt-exp-route-1'").run();
  const claim = registry.lookup('claim');
  assert.ok(claim);
  await expectGovError(claim(ctxFor(h, { taskId: 'gt-exp-route-1' })), 'E_ACTION_UNIMPLEMENTED', '实验流程服务未装配');
  const cancel = registry.lookup('cancel');
  assert.ok(cancel);
  await expectGovError(
    cancel(ctxFor(h, { taskId: 'gt-exp-route-1' }, operatorToken)),
    'E_ACTION_UNIMPLEMENTED',
    '实验流程服务未装配',
  );
});

test('experimentDeps 注入：experiment declare/claim 到达实验服务（工作流 start 真实发生）', async () => {
  const h = host();
  const registry = createHandlerRegistry();
  registerCoreHandlers(registry, coreDeps(h, true));

  const spec = experimentSpec(h.root, { artifactRoot: h.artifactRoot, taskId: 'gt-exp-route-2' });
  const declare = registry.lookup('declare');
  assert.ok(declare);
  const declared = (await declare(ctxFor(h, spec))) as { taskId: string; workType: string };
  assert.equal(declared.workType, 'experiment');
  assert.equal(declared.taskId, 'gt-exp-route-2');

  const claim = registry.lookup('claim');
  assert.ok(claim);
  const claimed = (await claim(ctxFor(h, { taskId: 'gt-exp-route-2' }))) as {
    workType: string;
    workflow: { status: string };
  };
  assert.equal(claimed.workType, 'experiment');
  assert.equal(claimed.workflow.status, 'DESIGN_REVIEW');
  assert.equal(readWorkflowStatus(h.db, 'gt-exp-route-2').status, 'DESIGN_REVIEW');

  const cancel = registry.lookup('cancel');
  assert.ok(cancel);
  const cancelled = (await cancel(ctxFor(h, { taskId: 'gt-exp-route-2' }, operatorToken))) as { to: string };
  assert.equal(cancelled.to, 'CANCELLED');
});

test('engineering 任务不因 experimentDeps 缺省而受影响（declare 走 base）', async () => {
  const h = host();
  const registry = createHandlerRegistry();
  registerCoreHandlers(registry, coreDeps(h, false));
  const { sampleSpec } = await import('../claims/testing.ts');
  const declare = registry.lookup('declare');
  assert.ok(declare);
  const declared = (await declare(ctxFor(h, sampleSpec({ taskId: 'gt-exp-route-eng' })))) as {
    taskId: string;
  };
  assert.equal(declared.taskId, 'gt-exp-route-eng');
  // v2 engineering 任务书同样走 base（路由只拦截 experiment）。
  const v2Engineering = {
    ...sampleSpec({ taskId: 'gt-exp-route-eng2' }),
    schemaVersion: 2,
    workType: 'engineering',
    complexity: 'simple',
    stageChannels: {},
    riskLevel: 'low',
  };
  const declared2 = (await declare(ctxFor(h, v2Engineering))) as { taskId: string };
  assert.equal(declared2.taskId, 'gt-exp-route-eng2');
});

test('experiment 路由不动 research 路由：research 任务仍到达研究服务', async () => {
  const researchHost = createResearchHost();
  hosts.push(researchHost);
  const registry = createHandlerRegistry();
  registerCoreHandlers(registry, {
    config: researchHost.config,
    configPath: '(test)',
    claimDeps: {
      config: researchHost.config,
      orca: researchHost.orca,
      jj: researchHost.deps.jj,
      env: researchHost.deps.env,
      stepTimeoutMs: researchHost.deps.stepTimeoutMs,
    },
    reviewDeps: {
      orca: researchHost.orca,
      jj: researchHost.deps.jj as never,
      env: researchHost.deps.env as never,
    },
    researchDeps: researchHost.deps,
    experimentDeps: {
      config: researchHost.config,
      orca: researchHost.orca,
      jj: researchHost.deps.jj,
      env: researchHost.deps.env,
    },
  });
  const spec = researchSpec(researchHost.root, {
    artifactRoot: researchHost.artifactRoot,
    taskId: 'gt-exp-route-research',
  });
  const ctx: ActionContext = {
    db: researchHost.db,
    dbPath: ':memory:',
    config: researchHost.config,
    configPath: '(test)',
    token: coordinatorToken,
    payload: spec,
  };
  const declare = registry.lookup('declare');
  assert.ok(declare);
  const declared = (await declare(ctx)) as { workType: string };
  assert.equal(declared.workType, 'research');
});

test('claim 路由对不存在的任务保持 base 的 E_NOT_FOUND 语义', async () => {
  const h = host();
  const registry = createHandlerRegistry();
  registerCoreHandlers(registry, coreDeps(h, true));
  const claim = registry.lookup('claim');
  assert.ok(claim);
  await expectGovError(claim(ctxFor(h, { taskId: 'gt-no-such' })), 'E_NOT_FOUND');
});
