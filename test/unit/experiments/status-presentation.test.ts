/**
 * P1.2 疑虑 1 呈现映射单测（P2.2 登记）：run 任务（research/experiment）到达
 * 工作流终态后 tasks.status 停留 ACTIVE 是账面事实——status 摘要以 presentedStatus
 * 呈现工作流业务态、nextStep 按工作流态给出可执行文案；engineering 任务逐字
 * 保持工程映射（workflow=null、presentedStatus=任务行状态）。
 */
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { createStatusService } from '../../../src/services/status.ts';
import { createClaimService } from '../../../src/services/claims.ts';
import { createResearchHost, type ResearchHost } from '../research/testing.ts';
import { createExperimentHost, type ExperimentHost } from './testing.ts';
import { validDesign } from './testing.ts';

const hosts: Array<ResearchHost | ExperimentHost> = [];

after(async () => {
  for (const h of hosts) {
    h.dispose();
  }
});

test('research DONE 后：任务行 ACTIVE（账面事实），presentedStatus/nextStep 按工作流终态呈现', async () => {
  const h = createResearchHost();
  hosts.push(h);
  const service = h.service();
  const declared = await service.declareResearch({
    spec: {
      ...(await import('../research/testing.ts')).researchSpec(h.root, {
        artifactRoot: h.artifactRoot,
        taskId: 'gt-status-research-done',
      }),
    },
    session: 'cap-d',
  });
  const claimed = await service.claimResearch('cap-c', { taskId: declared.taskId });
  // run 任务的任务行在执行者 accept 后才 ACTIVE——P1.2 疑虑 1 的前提形态。
  await createClaimService({
    db: h.db,
    config: h.config,
    orca: h.orca,
    jj: h.deps.jj,
    env: h.deps.env,
    stepTimeoutMs: h.deps.stepTimeoutMs,
  }).accept({ taskId: declared.taskId, claimId: claimed.claimId, tokenClaimId: claimed.claimId, session: 'cap-e' });
  await service.dispatchSource('cap-c', { taskId: declared.taskId, sourceId: 'src-1' });
  await service.completeSource('cap-e', {
    taskId: declared.taskId,
    sourceId: 'src-1',
    summary: '来源事实',
    bytes: 10,
  });
  await service.beginAnalysis('cap-e', declared.taskId);
  await service.recordDecision('cap-e', declared.taskId, { outcome: 'adopt', rationale: 'r' });
  await service.submitForDecisionReview('cap-e', declared.taskId);
  await service.concludeDecisionReview('cap-r', { taskId: declared.taskId, accept: true });

  const summary = createStatusService({ db: h.db, config: h.config }).summarize(declared.taskId);
  assert.equal(String(summary.task.status), 'ACTIVE', '任务行无 ACTIVE→COMPLETED 边，停留 ACTIVE 是账面事实');
  assert.equal(summary.workflow?.workType, 'research');
  assert.equal(summary.workflow?.status, 'DONE');
  assert.equal(summary.presentedStatus, 'DONE');
  assert.ok(summary.nextStep.includes('研究流程已完成'), `nextStep 应按工作流终态: ${summary.nextStep}`);
});

test('experiment DECIDED/PARKED 后：presentedStatus 按工作流态；进行态沿任务行', async () => {
  const h = createExperimentHost();
  hosts.push(h);
  const service = h.service();
  const { experimentSpec } = await import('./testing.ts');
  const declared = await service.declareExperiment({
    spec: experimentSpec(h.root, { artifactRoot: h.artifactRoot, taskId: 'gt-status-experiment' }),
    session: 'cap-d',
  });
  const claimed = await service.claimExperiment('cap-c', { taskId: declared.taskId });
  await createClaimService({
    db: h.db,
    config: h.config,
    orca: h.orca,
    jj: h.deps.jj,
    env: h.deps.env,
    stepTimeoutMs: h.deps.stepTimeoutMs,
  }).accept({ taskId: declared.taskId, claimId: claimed.claimId, tokenClaimId: claimed.claimId, session: 'cap-e' });
  await service.lockDesign('cap-c', declared.taskId, validDesign());
  await service.beginRuns('cap-c', declared.taskId);

  // 进行态：presentedStatus 沿任务行（ACTIVE），nextStep 按实验工作流语义。
  let summary = createStatusService({ db: h.db, config: h.config }).summarize(declared.taskId);
  assert.equal(summary.presentedStatus, 'ACTIVE');
  assert.ok(summary.nextStep.includes('按锁定设计的臂派发运行'), `进行态 nextStep: ${summary.nextStep}`);

  // 走到 DECIDED。
  await service.dispatchRun('cap-c', { taskId: declared.taskId, runId: 'run-b', armId: 'baseline' });
  await service.completeRun('cap-e', {
    taskId: declared.taskId,
    runId: 'run-b',
    summary: '回执',
    outcome: 'completed',
    bytes: 10,
  });
  await service.beginEvaluation('cap-e', declared.taskId);
  await service.evaluateRuns('cap-judge', { taskId: declared.taskId });
  await service.recordDecision('cap-e', declared.taskId, { outcome: 'adopt', rationale: '采用，转新工程任务' });
  await service.submitForReportReview('cap-e', declared.taskId);
  await service.concludeReportReview('cap-r', { taskId: declared.taskId, verdict: 'accept' });

  summary = createStatusService({ db: h.db, config: h.config }).summarize(declared.taskId);
  assert.equal(String(summary.task.status), 'ACTIVE');
  assert.equal(summary.workflow?.workType, 'experiment');
  assert.equal(summary.workflow?.status, 'DECIDED');
  assert.equal(summary.presentedStatus, 'DECIDED');
  assert.ok(summary.nextStep.includes('编排层新建工程任务'), `DECIDED nextStep: ${summary.nextStep}`);
});

test('engineering 任务不受呈现映射影响（workflow=null，presentedStatus=任务行）', async () => {
  const h = createExperimentHost();
  hosts.push(h);
  const { declareTask } = await import('../../../src/services/tasks.ts');
  const { sampleSpec } = await import('../claims/testing.ts');
  await declareTask(
    { db: h.db, config: h.config, orca: h.orca },
    { spec: sampleSpec({ taskId: 'gt-status-eng' }), session: 'cap-d' },
  );
  const summary = createStatusService({ db: h.db, config: h.config }).summarize('gt-status-eng');
  assert.equal(summary.workflow, null);
  assert.equal(summary.presentedStatus, 'DECLARED');
  assert.ok(summary.nextStep.includes('claim'), `工程 nextStep 逐字保持: ${summary.nextStep}`);
});
