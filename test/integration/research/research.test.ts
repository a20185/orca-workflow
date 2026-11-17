/**
 * P2.1 研究流程集成测试：真实文件库 + 真实配置文件 + 真实通道 settings 文件 +
 * 真实 runRoot/artifactRoot 落盘；Orca 面脚本化（假来源夹具，不调真实模型、
 * 不占用共享 Orca daemon）。
 *
 * 覆盖：采集→分析→决定→DONE 主线（含交付物与终态清理组合）、预算停车与
 * 恢复、来源超时的不无限等待、双层取消。清理机制单元面（归档/根目录销毁）
 * 由 test/unit/cleanup/runroot-boundary.test.ts 锁定，此处验证研究服务驱动的
 * 组合路径。
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readWorkflowStatus } from '../../../src/services/workflow-state.ts';
import { createClaimService } from '../../../src/services/claims.ts';
import { consumeCleanupIntents, runCleanup } from '../../../src/services/cleanup.ts';
import {
  createResearchIntegrationHost,
  integrationResearchSpec,
  type ResearchIntegrationHost,
} from './fixture.ts';

async function declareAndClaim(h: ResearchIntegrationHost, spec: Record<string, unknown>) {
  const service = h.service();
  const declared = await service.declareResearch({ spec, session: 'cap-it-decl' });
  const claimed = await service.claimResearch('cap-it-coord', { taskId: declared.taskId });
  return { service, taskId: declared.taskId, claimId: claimed.claimId };
}

test('集成主线：采集→分析→报告→决定→DONE→终态清理组合（假通道/假来源）', async () => {
  const h = await createResearchIntegrationHost('gt-research-it-main');
  try {
    const { service, taskId, claimId } = await declareAndClaim(
      h,
      integrationResearchSpec(h, { taskId: 'gt-research-it-main', maxSources: 2 }),
    );
    assert.equal(readWorkflowStatus(h.db, taskId).status, 'COLLECTING');

    // 采集：两来源经 beforeSource 准入 + 假来源 worker 启动 + 事实落证。
    const dispatchA = await service.dispatchSource('cap-it-coord', { taskId, sourceId: 'src-docs' });
    assert.equal(dispatchA.status, 'DISPATCHED');
    // 采集通道是真实在盘的 settings 文件（假通道：空 JSON，无模型语义）。
    const startCall = h.orca.workerStartCalls.at(-1);
    assert.ok(startCall?.agent?.startsWith('claude --settings '));
    const completeA = await service.completeSource('cap-it-exec', {
      taskId,
      sourceId: 'src-docs',
      summary: '官方文档事实：settings 注入只接受绝对路径',
      uri: 'https://example.com/docs',
      bytes: 400,
    });
    assert.equal(completeA.status, 'RECORDED');
    await service.dispatchSource('cap-it-coord', { taskId, sourceId: 'src-bench' });
    const completeB = await service.completeSource('cap-it-exec', {
      taskId,
      sourceId: 'src-bench',
      summary: '内部基准记录事实',
      bytes: 600,
    });
    assert.equal(completeB.status, 'RECORDED');

    // 分析：受支持主张引用来源证据，无来源断言显式 unknown。
    await service.beginAnalysis('cap-it-exec', taskId);
    const analysis = await service.recordAnalysis('cap-it-exec', taskId, {
      topic: '注入安全性',
      claims: [
        { text: '绝对路径注入已由文档证实', sourceEvidenceIds: [completeA.evidenceId], unknown: false },
        { text: '旧版兼容行为待证', sourceEvidenceIds: [], unknown: true },
      ],
    });
    assert.ok(fs.existsSync(analysis.artifactPath));
    assert.ok(analysis.artifactPath.startsWith(h.artifactRoot));
    const report = await service.recordReport('cap-it-exec', taskId, {
      kind: 'report',
      markdown: '# 集成研究报告\n\n结论：采纳。\n',
    });
    assert.ok(fs.existsSync(report.artifactPath));

    // 决策评审：决定证据 + 接受 → DONE（不经实验、不经合并）。
    await service.submitForDecisionReview('cap-it-exec', taskId);
    await service.recordDecision('cap-it-exec', taskId, {
      outcome: 'adopt',
      rationale: '链路证据充分',
      decidedBy: 'it-board',
    });
    const accepted = await service.concludeDecisionReview('cap-it-rev', { taskId, accept: true });
    assert.equal(accepted.to, 'DONE');
    assert.equal(
      Number(h.db.prepare('SELECT COUNT(*) AS c FROM merges').get()?.c),
      0,
      '研究终态不产生合并行',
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
    assert.equal(fs.existsSync(path.join(h.artifactRoot, 'research', 'report.md')), true, '交付物保留');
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

test('集成预算：来源数超限停车、迟到证据保留、resume 重入', async () => {
  const h = await createResearchIntegrationHost('gt-research-it-budget');
  try {
    const { service, taskId } = await declareAndClaim(
      h,
      integrationResearchSpec(h, { taskId: 'gt-research-it-budget', maxSources: 1 }),
    );
    const first = await service.dispatchSource('cap-it-coord', { taskId, sourceId: 'src-only' });
    assert.equal(first.status, 'DISPATCHED');
    const second = await service.dispatchSource('cap-it-coord', { taskId, sourceId: 'src-next' });
    assert.equal(second.status, 'PARKED');
    assert.equal(readWorkflowStatus(h.db, taskId).status, 'PARKED');
    // 停车后已完成证据仍可补录（PARKED 收证据，不丢事实）。
    const late = await service.completeSource('cap-it-exec', {
      taskId,
      sourceId: 'src-only',
      summary: '迟到完成的来源事实',
      bytes: 100,
    });
    assert.equal(late.status, 'RECORDED');
    const resumed = await service.resumeResearch('cap-it-op', taskId);
    assert.equal(resumed.to, 'COLLECTING');
    // 预算账本可审：admitted/usage/parked 三类事件齐备。
    for (const type of ['budget_source_admitted', 'budget_source_usage', 'budget_parked']) {
      assert.ok(
        h.db.prepare('SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = ?').get(taskId, type)?.c,
        `缺预算事件 ${type}`,
      );
    }
  } finally {
    h.dispose();
  }
});

test('集成超时：假来源挂起 → 检查点停止 + UNCERTAIN 账本 + PARKED，不无限等待', async () => {
  const h = await createResearchIntegrationHost('gt-research-it-hang', { stepTimeoutMs: 50 });
  try {
    // 剧本按调用序号消耗：script[0]=认领 ready，script[1]=来源挂起。
    h.orca.script.push({ kind: 'ready' }, { kind: 'hang' });
    const { service, taskId } = await declareAndClaim(
      h,
      integrationResearchSpec(h, { taskId: 'gt-research-it-hang' }),
    );
    const began = Date.now();
    const result = await service.dispatchSource('cap-it-coord', { taskId, sourceId: 'src-hang' });
    assert.ok(Date.now() - began < 5_000, '不得无限等待');
    assert.equal(result.status, 'PARKED');
    assert.equal(readWorkflowStatus(h.db, taskId).status, 'PARKED');
    const op = h.db
      .prepare('SELECT status FROM operations WHERE request_id = ?')
      .get(`research:${taskId}:source:src-hang:1`);
    assert.equal(String(op?.status), 'UNCERTAIN', '恢复面沿用 operations（无第二套机制）');
  } finally {
    h.dispose();
  }
});

test('集成取消：工作流与任务行双层收口', async () => {
  const h = await createResearchIntegrationHost('gt-research-it-cancel');
  try {
    const { service, taskId } = await declareAndClaim(
      h,
      integrationResearchSpec(h, { taskId: 'gt-research-it-cancel' }),
    );
    const cancelled = await service.cancelResearch('cap-it-op', taskId);
    assert.equal(cancelled.to, 'CANCELLED');
    assert.equal(readWorkflowStatus(h.db, taskId).status, 'CANCELLED');
    assert.equal(
      String(h.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status),
      'CANCELLED',
    );
  } finally {
    h.dispose();
  }
});
