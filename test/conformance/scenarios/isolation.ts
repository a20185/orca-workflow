/**
 * 一致性场景——隔离（设计 §14.1.9、§14.2 环境边界的运行时面）：
 * - cfm-x1 任务环境边界：评审在飞时开发环境被暂停（docker pause 全冻结、exec 被
 *   daemon 拒绝）；容器非特权、任务用户 1000:1000；合并恢复有回执；两侧环境在
 *   收尾后销毁。guard/sudoers 的完整隔离面由 test:isolation 独立承载，此处只验
 *   一致性场景运行时实际可观察的边界事实。
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { promisify } from 'node:util';
import { strict as assert } from 'node:assert';
import { manualApprove } from '../../../src/services/evidence.ts';
import {
  completeFromApproved,
  driveToActive,
  reviewsFor,
  taskStatusOf,
  writeWorkAndSubmit,
  type ScenarioCtx,
} from '../fixture.ts';
import { envExists } from '../../integration/lifecycle/fixture.ts';
import type { ScenarioDef } from './types.ts';

const execFileAsync = promisify(execFile);

function dockerBin(): string {
  for (const candidate of ['/usr/local/bin/docker', '/opt/homebrew/bin/docker']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'docker';
}

async function dockerInspectField(envId: string, format: string): Promise<string> {
  const { stdout } = await execFileAsync(dockerBin(), ['inspect', '--format', format, envId], { timeout: 30_000, encoding: 'utf8' });
  return stdout.trim();
}

export const isolationScenarios: readonly ScenarioDef[] = [
  {
    id: 'cfm-x1',
    category: 'isolation',
    name: '环境隔离边界：评审期开发环境冻结（pause+exec 拒绝）、容器非特权 1000:1000、恢复/销毁有回执',
    async run(ctx) {
      const active = await ctx.check('铺到 ACTIVE（开发环境 running）', () => driveToActive(ctx.rail, ctx.shared));
      ctx.id('claim', active.claimId);
      ctx.id('dispatch', active.dispatchId);
      ctx.id('devEnv', active.devEnvId);
      await ctx.check('开发容器存在且未暂停', async () => {
        assert.equal(await envExists(active.devEnvId), true);
        assert.equal(await dockerInspectField(active.devEnvId, '{{.State.Paused}}'), 'false');
      });
      await ctx.check('容器加固事实：非特权 + 任务用户 1000:1000', async () => {
        assert.equal(await dockerInspectField(active.devEnvId, '{{.HostConfig.Privileged}}'), 'false');
        assert.equal(await dockerInspectField(active.devEnvId, '{{.Config.User}}'), '1000:1000');
      });

      const submitted = await ctx.check('写工作文件 + submit', () => writeWorkAndSubmit(ctx, active));
      ctx.rail.jj.armEditOnNextRevAdd = true;
      const reviews = reviewsFor(ctx.rail, ctx.shared);
      const session = await ctx.check('onMergeReady 建评审 → 开发环境被暂停', () =>
        reviews.onMergeReady({ taskId: ctx.rail.taskId, session: 'gov-cfm-poll' }),
      );
      ctx.id('review', session.reviewId);
      const reviewWsId = String(
        ctx.shared.db.prepare('SELECT workspace_id FROM reviews WHERE review_id = ?').get(session.reviewId)?.workspace_id,
      );
      const reviewEnv = String(
        (
          ctx.shared.db.prepare('SELECT env_instance_id FROM workspaces WHERE workspace_id = ?').get(reviewWsId) as
            | { env_instance_id?: string }
            | undefined
        )?.env_instance_id ?? '',
      );
      ctx.id('reviewEnv', reviewEnv);
      await ctx.check('开发容器 State.Paused = true（评审在飞即 §14.1.9 暂停）', () =>
        dockerInspectField(active.devEnvId, '{{.State.Paused}}').then((v) => assert.equal(v, 'true')),
      );
      await ctx.check('暂停容器上 docker exec 被 daemon 拒绝（非零退出）', async () => {
        let code: number | null = null;
        try {
          await execFileAsync(dockerBin(), ['exec', active.devEnvId, 'true'], { timeout: 30_000, encoding: 'utf8' });
        } catch (err) {
          code = (err as { code?: number }).code ?? null;
        }
        assert.notEqual(code, null, '暂停容器 exec 应抛错');
        assert.notEqual(code, 0, '暂停容器 exec 应失败');
      });
      await ctx.check('评审环境独立存在且运行（不同容器）', async () => {
        assert.ok(reviewEnv.length > 0 && reviewEnv !== active.devEnvId);
        assert.equal(await envExists(reviewEnv), true);
        assert.equal(await dockerInspectField(reviewEnv, '{{.State.Running}}'), 'true');
      });
      await ctx.check('暂停回执事件留档（dev_env_suspended）', () => {
        const rows = ctx.shared.db
          .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'dev_env_suspended'")
          .all(ctx.rail.taskId);
        assert.equal(rows.length, 1);
      });

      const capability = session.reviewerCapabilityId;
      if (capability === null) {
        throw new Error('评审回执缺 reviewerCapabilityId');
      }
      await ctx.check('评审通过 → APPROVED（开发环境保持暂停，不提前恢复）', async () => {
        await reviews.reviewAccept({ taskId: ctx.rail.taskId, reviewId: session.reviewId, tokenReviewId: session.reviewId, session: capability });
        const manual = manualApprove(
          { db: ctx.shared.db },
          { taskId: ctx.rail.taskId, criterionId: 'man-1', session: 'gov-cfm-op', note: '一致性场景人工核验' },
        );
        const verdict = await reviews.reviewSubmit({
          taskId: ctx.rail.taskId,
          reviewId: session.reviewId,
          tokenReviewId: session.reviewId,
          session: capability,
          payload: {
            verdict: 'approved',
            findings: [],
            evidence: [
              { criterionId: 'cmd-1', exitCode: 0 },
              { criterionId: 'art-1', artifactHash: submitted.artHash },
              { criterionId: 'man-1', manualDecisionId: manual.manualDecisionId },
            ],
            reportRef: `gov-cfm://${ctx.rail.taskId}/review-report`,
          },
        });
        assert.equal(verdict.taskStatus, 'APPROVED');
      });

      await ctx.check('合并收尾 → COMPLETED，恢复回执（merge_dev_env_resumed）留档', async () => {
        await completeFromApproved(ctx);
        assert.equal(taskStatusOf(ctx.shared, ctx.rail.taskId), 'COMPLETED');
        const rows = ctx.shared.db
          .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'merge_dev_env_resumed'")
          .all(ctx.rail.taskId);
        assert.equal(rows.length, 1);
      });
      await ctx.check('两侧环境销毁（docker 无残留）', async () => {
        assert.equal(await envExists(active.devEnvId), false);
        assert.equal(await envExists(reviewEnv), false);
      });
    },
  },
];
