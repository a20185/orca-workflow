/**
 * P1.3 评审者阶段通道消费面单测（codex-loop iter1 补登项）：
 * - reviews 的评审者派工此前用裸 agentPolicy.reviewer，stageChannels['reviewer']
 *   可通过 parse 却在派发侧被静默忽略——现与 claims 的 executor 接线同构：
 *   resolveStageAgentLaunch 在任何资源动作之前解析，通道失效 fail-closed；
 * - 通道生效时 workerStart 收到 `claude --settings <绝对路径>` agent Command，
 *   review_created 审计事件携带 agent 与通道回执（channelId/settingsPath）；
 * - v1/无通道行为不变（agent 即 agentPolicy.reviewer）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { GovConfig } from '../../../src/config.ts';
import { createReviewService } from '../../../src/services/reviews.ts';
import {
  createReviewHost,
  setupActiveTask,
  submitForReview,
  expectGovError,
  taskEvents,
  type ReviewHost,
} from './testing.ts';

/** v2 engineering（low：不触发 P2.3 规格门，聚焦 reviewer 通道面）。 */
function v2EngineeringSpec(
  taskId: string,
  reviewerChannel: string | undefined,
): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId,
    problem: '评审者通道接线验证任务',
    inScope: ['src/a'],
    outOfScope: ['src/b'],
    nonGoals: ['不引入新框架'],
    workType: 'engineering',
    complexity: 'simple',
    riskLevel: 'low',
    stageChannels: reviewerChannel === undefined ? {} : { reviewer: reviewerChannel },
    ownedPaths: ['src/a'],
    repoId: 'demo',
    target: { kind: 'top-level', bookmark: 'main' },
    baseCommitId: '1'.repeat(40),
    acceptanceCriteria: [
      {
        type: 'command',
        criterionId: 'cmd-1',
        config: { command: ['pnpm', 'test'], cwd: 'review-workspace', expectedExit: 0 },
      },
    ],
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxReviewRounds: 2, maxWallSeconds: 3_600, maxEvidenceBytes: 1_048_576 },
  };
}

interface ChannelHost {
  readonly host: ReviewHost;
  readonly settingsPath: string;
  dispose(): void;
}

/** 评审宿主 + 已登记的 chan-reviewer 通道（settings 文件可选择性不落盘）。 */
function channelHost(withSettingsFile: boolean): ChannelHost {
  const host = createReviewHost();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-reviewer-chan-'));
  const settingsPath = path.join(dir, 'chan-reviewer.settings.json');
  if (withSettingsFile) {
    fs.writeFileSync(settingsPath, '{}\n', 'utf8');
  }
  // GovConfig.channels 是可选可变字段：宿主配置补登记通道（引用面与注入面同源）。
  (host.config as GovConfig).channels = [{ channelId: 'chan-reviewer', settingsPath }];
  return {
    host,
    settingsPath,
    dispose() {
      host.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('reviewer 通道 settings 缺失：建评审 fail-closed，在任何资源动作之前拒绝', async () => {
  const { host, dispose } = channelHost(false);
  try {
    const task = await setupActiveTask(host, v2EngineeringSpec('gt-rev-chan-missing', 'chan-reviewer'));
    await submitForReview(host, task);
    const reviews = createReviewService({
      db: host.db,
      config: host.config,
      orca: host.orca,
      jj: host.jj,
      env: host.env,
      stepTimeoutMs: host.stepTimeoutMs,
    });
    await expectGovError(reviews.onMergeReady({ taskId: task.taskId, session: 'gov-poll' }), 'E_CHANNEL_NOT_CONFIGURED');
    // fail-closed 位置：未暂停开发环境、未派发评审者、治理状态不动。
    assert.equal(host.env.suspendCalls.length, 0, '未暂停开发环境');
    assert.equal(host.orca.workerStartCalls.filter((c) => c.agent !== 'opencode').length, 0, '未派发评审者');
    assert.equal(
      String(host.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId)?.status),
      'REVIEW_REQUESTED',
    );
  } finally {
    dispose();
  }
});

test('reviewer 通道生效：评审者以 claude --settings 启动，created 事件带通道回执', async () => {
  const { host, settingsPath, dispose } = channelHost(true);
  try {
    const task = await setupActiveTask(host, v2EngineeringSpec('gt-rev-chan-live', 'chan-reviewer'));
    await submitForReview(host, task);
    const reviews = createReviewService({
      db: host.db,
      config: host.config,
      orca: host.orca,
      jj: host.jj,
      env: host.env,
      stepTimeoutMs: host.stepTimeoutMs,
    });
    const session = await reviews.onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
    assert.ok(session.reviewId.startsWith('grv_'));
    const reviewerStart = host.orca.workerStartCalls.find((c) => c.agent !== 'opencode');
    assert.ok(reviewerStart !== undefined, '评审者派工应发生');
    assert.equal(reviewerStart?.agent, `claude --settings ${settingsPath}`);
    const created = taskEvents(host, task.taskId, 'review_created')[0];
    assert.equal(created?.['agent'], `claude --settings ${settingsPath}`);
    assert.equal(created?.['channelId'], 'chan-reviewer');
    assert.equal(created?.['settingsPath'], settingsPath);
  } finally {
    dispose();
  }
});

test('v1/无通道：评审者 agent 即 agentPolicy.reviewer，行为逐字保持', async () => {
  const host = createReviewHost();
  try {
    const v1 = await setupActiveTask(host, {
      schemaVersion: 1,
      taskId: 'gt-rev-chan-v1',
      problem: 'v1 评审者派工',
      inScope: ['src/a'],
      outOfScope: ['src/b'],
      nonGoals: ['不改'],
      ownedPaths: ['src/a'],
      repoId: 'demo',
      target: { kind: 'top-level', bookmark: 'main' },
      baseCommitId: '1'.repeat(40),
      acceptanceCriteria: [
        {
          type: 'command',
          criterionId: 'cmd-1',
          config: { command: ['pnpm', 'test'], cwd: 'review-workspace', expectedExit: 0 },
        },
      ],
      agentPolicy: { executor: 'opencode', reviewer: 'claude' },
      budget: { maxReviewRounds: 2, maxWallSeconds: 3_600, maxEvidenceBytes: 1_048_576 },
    });
    await submitForReview(host, v1);
    const reviews = createReviewService({
      db: host.db,
      config: host.config,
      orca: host.orca,
      jj: host.jj,
      env: host.env,
      stepTimeoutMs: host.stepTimeoutMs,
    });
    await reviews.onMergeReady({ taskId: v1.taskId, session: 'gov-poll' });
    const reviewerStart = host.orca.workerStartCalls.find((c) => c.agent === 'claude');
    assert.ok(reviewerStart !== undefined, 'v1 评审者以裸 harness claude 派工');
    const created = taskEvents(host, v1.taskId, 'review_created')[0];
    assert.equal(created?.['agent'], 'claude');
    assert.equal(created?.['channelId'], undefined);
  } finally {
    host.dispose();
  }
});
