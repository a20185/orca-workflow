/**
 * P2.2 实验流程集成测试：真实文件库 + 真实配置文件 + 真实通道 settings 文件 +
 * 真实 runRoot/artifactRoot 落盘；Orca 面脚本化（假执行夹具，不调真实模型、
 * 不占用共享 Orca daemon）；评测是确定性假件（评测与实现分离的通道面真实在盘）。
 *
 * 覆盖：设计锁定→双臂运行→独立评测→报告→决定→DECIDED→终态清理组合、预算
 * 停车与恢复（迟到证据保留）、运行超时的不无限等待、并发满载等待、双层取消。
 * 清理机制单元面（归档/根目录销毁）由 test/unit/cleanup/runroot-boundary.test.ts
 * 锁定，此处验证实验服务驱动的组合路径。
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readWorkflowStatus } from '../../../src/services/workflow-state.ts';
import { createClaimService } from '../../../src/services/claims.ts';
import { consumeCleanupIntents, runCleanup } from '../../../src/services/cleanup.ts';
import {
  createExperimentIntegrationHost,
  integrationDesign,
  integrationExperimentSpec,
  type ExperimentIntegrationHost,
} from './fixture.ts';

async function declareClaimLockRun(
  h: ExperimentIntegrationHost,
  spec: Record<string, unknown>,
): Promise<{ taskId: string; claimId: string }> {
  const service = h.service();
  const declared = await service.declareExperiment({ spec, session: 'cap-it-decl' });
  const claimed = await service.claimExperiment('cap-it-coord', { taskId: declared.taskId });
  await service.lockDesign('cap-it-coord', declared.taskId, integrationDesign());
  await service.beginRuns('cap-it-coord', declared.taskId);
  return { taskId: declared.taskId, claimId: claimed.claimId };
}

test('集成主线：设计→双臂运行→评测→报告→决定→DECIDED→终态清理组合（假通道/假执行/假评测）', async () => {
  const h = await createExperimentIntegrationHost('gt-experiment-it-main');
  try {
    const { taskId, claimId } = await declareClaimLockRun(
      h,
      integrationExperimentSpec(h, { taskId: 'gt-experiment-it-main' }),
    );
    assert.equal(readWorkflowStatus(h.db, taskId).status, 'RUNNING');

    // 双臂运行：执行通道是真实在盘的 settings 文件（假通道：空 JSON）。
    for (const [runId, armId] of [
      ['run-base', 'baseline'],
      ['run-variant', 'variant-a'],
    ] as const) {
      const dispatched = await h.service().dispatchRun('cap-it-coord', { taskId, runId, armId });
      assert.equal(dispatched.status, 'DISPATCHED');
      const startCall = h.orca.workerStartCalls.at(-1);
      assert.ok(startCall?.agent?.startsWith('claude --settings '));
      assert.ok(startCall?.worktree?.includes(`runs/${runId}`));
      const completed = await h.service().completeRun('cap-it-exec', {
        taskId,
        runId,
        summary: `${armId} 臂 40 例运行回执`,
        outcome: 'completed',
        exitCode: 0,
        bytes: 400,
      });
      assert.equal(completed.status, 'RECORDED');
    }

    // 独立评测（假件）：评分/分母/失败样本落 metric 证据与事件。
    await h.service().beginEvaluation('cap-it-exec', taskId);
    const judged = await h.service().evaluateRuns('cap-it-judge', { taskId });
    assert.equal(judged.runsEvaluated, 2);

    const report = await h.service().recordReport('cap-it-exec', taskId, {
      markdown: '# 集成实验分析报告\n\n结论：变体臂无增益，保留现行。\n',
    });
    assert.ok(fs.existsSync(report.artifactPath));
    assert.ok(fs.existsSync(path.join(h.artifactRoot, 'experiment', 'design.json')));

    // 报告评审：决定证据 + 接受 → DECIDED（不经合并、不自动转工程）。
    await h.service().submitForReportReview('cap-it-exec', taskId);
    await h.service().recordDecision('cap-it-exec', taskId, {
      outcome: 'reject',
      rationale: '阴性结论：无增益',
      decidedBy: 'it-board',
    });
    const accepted = await h.service().concludeReportReview('cap-it-rev', { taskId, verdict: 'accept' });
    assert.equal(accepted.to, 'DECIDED');
    assert.equal(
      Number(h.db.prepare('SELECT COUNT(*) AS c FROM merges').get()?.c),
      0,
      '实验终态不产生合并行',
    );

    // 终态清理组合：意图消费 → 全量收尾（前置归档 → runRoot 销毁、交付保留、认领 RELEASED）。
    const claimService = createClaimService({
      db: h.db,
      config: h.config,
      orca: h.orca,
      jj: h.deps.jj,
      env: h.deps.env,
      stepTimeoutMs: h.deps.stepTimeoutMs,
    });
    await claimService.accept({ taskId, claimId, tokenClaimId: claimId, session: 'cap-it-exec' });
    const cleanupDeps = {
      db: h.db,
      config: h.config,
      jj: h.deps.jj,
      env: h.deps.env,
      orca: h.orca,
      stepTimeoutMs: h.deps.stepTimeoutMs,
    };
    consumeCleanupIntents(cleanupDeps, { taskId, actor: 'cap-it-op' });
    await runCleanup(cleanupDeps, { taskId, actor: 'cap-it-op' });
    assert.equal(fs.existsSync(h.runRoot), false, 'runRoot 已销毁（过程数据）');
    assert.equal(fs.existsSync(path.join(h.artifactRoot, 'experiment', 'report.md')), true, '交付物保留');
    assert.equal(fs.existsSync(path.join(h.artifactRoot, 'experiment', 'design.json')), true, '锁定设计保留');
    assert.equal(
      String(h.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claimId)?.status),
      'RELEASED',
    );
    assert.ok(
      h.db.prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'task_archived'").get(taskId),
      '前置归档已发生',
    );
  } finally {
    h.dispose();
  }
});

test('集成预算：运行数超限停车、迟到证据保留、resume 重入后设计锁定存续', async () => {
  const h = await createExperimentIntegrationHost('gt-experiment-it-budget');
  try {
    const { taskId } = await declareClaimLockRun(
      h,
      integrationExperimentSpec(h, { taskId: 'gt-experiment-it-budget', maxRuns: 1 }),
    );
    const first = await h.service().dispatchRun('cap-it-coord', { taskId, runId: 'run-only', armId: 'baseline' });
    assert.equal(first.status, 'DISPATCHED');
    const second = await h.service().dispatchRun('cap-it-coord', { taskId, runId: 'run-next', armId: 'variant-a' });
    assert.equal(second.status, 'PARKED');
    assert.equal(readWorkflowStatus(h.db, taskId).status, 'PARKED');
    // 停车后已完成运行证据仍可补录（PARKED 收证据，不丢事实）。
    const late = await h.service().completeRun('cap-it-exec', {
      taskId,
      runId: 'run-only',
      summary: '迟到完成的运行回执',
      outcome: 'completed',
      bytes: 100,
    });
    assert.equal(late.status, 'RECORDED');
    const resumed = await h.service().resumeExperiment('cap-it-op', taskId);
    assert.equal(resumed.to, 'DESIGN_REVIEW');
    const again = await h.service().beginRuns('cap-it-op', taskId);
    assert.equal(again.to, 'RUNNING');
    // 预算账本可审：admitted/usage/parked 三类事件齐备。
    for (const type of ['budget_run_admitted', 'budget_run_usage', 'budget_parked']) {
      assert.ok(
        h.db.prepare('SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = ?').get(taskId, type)?.c,
        `缺预算事件 ${type}`,
      );
    }
  } finally {
    h.dispose();
  }
});

test('集成超时：假运行挂起 → 检查点停止 + UNCERTAIN 账本 + PARKED，不无限等待', async () => {
  const h = await createExperimentIntegrationHost('gt-experiment-it-hang', { stepTimeoutMs: 50 });
  try {
    // 剧本按调用序号消耗：script[0]=认领 ready，script[1]=运行挂起。
    h.orca.script.push({ kind: 'ready' }, { kind: 'hang' });
    const { taskId } = await declareClaimLockRun(
      h,
      integrationExperimentSpec(h, { taskId: 'gt-experiment-it-hang' }),
    );
    const began = Date.now();
    const result = await h.service().dispatchRun('cap-it-coord', { taskId, runId: 'run-hang', armId: 'baseline' });
    assert.ok(Date.now() - began < 5_000, '不得无限等待');
    assert.equal(result.status, 'PARKED');
    assert.equal(readWorkflowStatus(h.db, taskId).status, 'PARKED');
    const op = h.db
      .prepare('SELECT status FROM operations WHERE request_id = ?')
      .get(`experiment:${taskId}:run:run-hang:1`);
    assert.equal(String(op?.status), 'UNCERTAIN', '恢复面沿用 operations（无第二套机制）');
  } finally {
    h.dispose();
  }
});

test('集成并发：maxConcurrentRuns 满载等待信号，运行结束释放槽位', async () => {
  const h = await createExperimentIntegrationHost('gt-experiment-it-conc');
  try {
    const { taskId } = await declareClaimLockRun(
      h,
      integrationExperimentSpec(h, {
        taskId: 'gt-experiment-it-conc',
        maxConcurrentRuns: 1,
        maxRuns: 4,
      }),
    );
    const service = h.service();
    const first = await service.dispatchRun('cap-it-coord', { taskId, runId: 'run-1', armId: 'baseline' });
    assert.equal(first.status, 'DISPATCHED');
    await assert.rejects(
      service.dispatchRun('cap-it-coord', { taskId, runId: 'run-2', armId: 'variant-a' }),
      /并发运行已达上限/,
    );
    assert.equal(readWorkflowStatus(h.db, taskId).status, 'RUNNING', '等待不改状态');
    await service.completeRun('cap-it-exec', {
      taskId,
      runId: 'run-1',
      summary: '回执',
      outcome: 'completed',
      bytes: 10,
    });
    const second = await service.dispatchRun('cap-it-coord', { taskId, runId: 'run-2', armId: 'variant-a' });
    assert.equal(second.status, 'DISPATCHED');
  } finally {
    h.dispose();
  }
});

test('集成取消：工作流与任务行双层收口', async () => {
  const h = await createExperimentIntegrationHost('gt-experiment-it-cancel');
  try {
    const service = h.service();
    const declared = await service.declareExperiment({
      spec: integrationExperimentSpec(h, { taskId: 'gt-experiment-it-cancel' }),
      session: 'cap-it-decl',
    });
    await service.claimExperiment('cap-it-coord', { taskId: declared.taskId });
    const cancelled = await service.cancelExperiment('cap-it-op', declared.taskId);
    assert.equal(cancelled.to, 'CANCELLED');
    assert.equal(readWorkflowStatus(h.db, declared.taskId).status, 'CANCELLED');
    assert.equal(
      String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(declared.taskId)?.status),
      'CANCELLED',
    );
  } finally {
    h.dispose();
  }
});
