/**
 * test/unit/research 共用测试设施：真实迁移库 + 临时根目录 + 假端口。
 *
 * 复用 test/unit/claims 的假适配器（Orca/jj/环境/信任）；FakeResearchOrca 在
 * 假 Orca 之上补 workerStop（研究来源停止路径用的消息扩展端口动词）。
 * research 任务书的 runRoot/artifactRoot 落在临时根下（临时区守卫可过）。
 */
import fs from 'node:fs';
import os, { homedir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { GovConfig } from '../../../src/config.ts';
import { GovError } from '../../../src/domain/errors.ts';
import type { OrcaMessagingPort } from '../../../src/services/ports.ts';
import type { WorkerSettleReceipt } from '../../../src/adapters/orca.ts';
import { FakeOrca, openClaimsTestDb } from '../claims/testing.ts';
import type { ResearchHandlersDeps, ResearchService } from '../../../src/services/research.ts';
import { createResearchService } from '../../../src/services/research.ts';

export class FakeResearchOrca extends FakeOrca implements OrcaMessagingPort {
  readonly workerStopCalls: string[] = [];
  failNextWorkerStop: Error | null = null;

  async sendToDispatch(input: {
    readonly dispatch: string;
    readonly type: 'status' | 'merge_ready' | 'question';
    readonly subject: string;
    readonly body: string;
  }): Promise<{ ok: true; raw: unknown }> {
    return { ok: true, raw: { dispatch: input.dispatch, type: input.type } };
  }

  async workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.workerStopCalls.push(dispatch);
    if (this.failNextWorkerStop !== null) {
      const err = this.failNextWorkerStop;
      this.failNextWorkerStop = null;
      throw err;
    }
    return {
      ok: true,
      raw: {
        dispatchId: dispatch,
        state: 'closed_agent_terminal',
        alreadySettled: false,
        processAction: 'none',
      },
    };
  }
}

export interface ResearchHost {
  readonly db: DatabaseSync;
  readonly config: GovConfig;
  readonly orca: FakeResearchOrca;
  readonly root: string;
  /** 交付目录在临时区之外（任务书路径校验要求），dispose 时删除。 */
  readonly artifactRoot: string;
  readonly deps: ResearchHandlersDeps;
  /** 时钟可控的研究服务（墙钟预算测试用）。 */
  clock: { nowMs: number };
  service(dbOverride?: DatabaseSync): ResearchService;
  dispose(): void;
}

export function researchSpec(
  root: string,
  overrides: {
    readonly taskId?: string;
    readonly maxSources?: number;
    readonly maxSourceBytes?: number;
    readonly maxWallSeconds?: number;
    readonly stageChannels?: Record<string, string>;
    readonly artifactRoot?: string;
  } = {},
): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId: overrides.taskId ?? 'gt-research-1',
    problem: '为单位测试实现的研究任务',
    inScope: ['模型路由候选调研'],
    outOfScope: ['实现代码'],
    nonGoals: ['不引入新依赖'],
    workType: 'research',
    complexity: 'simple',
    stageChannels: overrides.stageChannels ?? {},
    sourceScope: ['官方文档', '内部实验记录'],
    runRoot: path.join(root, 'run'),
    // 交付目录必须在临时区之外（parseWorkflowSpec 校验）；调用方传宿主的
    // artifactRoot（home 下点目录，dispose 删除）。
    artifactRoot: overrides.artifactRoot ?? path.join(root, 'artifact'),
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: {
      maxSources: overrides.maxSources ?? 3,
      maxSourceBytes: overrides.maxSourceBytes ?? 102_400,
      maxWallSeconds: overrides.maxWallSeconds ?? 3_600,
    },
  };
}

/** 走研究服务真实声明 + 认领铺一个 COLLECTING 研究任务（artifactRoot 用宿主侧交付目录）。 */
export async function setupCollectingTask(
  host: ResearchHost,
  overrides: Parameters<typeof researchSpec>[1] = {},
): Promise<{ taskId: string; claimId: string }> {
  const spec = researchSpec(host.root, { ...overrides, artifactRoot: host.artifactRoot });
  const declared = await host.service().declareResearch({ spec, session: 'cap-research-decl' });
  const claimed = await host.service().claimResearch('cap-research-coord', { taskId: declared.taskId });
  return { taskId: declared.taskId, claimId: claimed.claimId };
}

export function createResearchHost(options: { readonly stepTimeoutMs?: number } = {}): ResearchHost {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-research-test-'));
  const root = fs.realpathSync(rawRoot);
  fs.mkdirSync(path.join(root, 'channels'), { recursive: true });
  fs.writeFileSync(path.join(root, 'channels', 'chan-collect.settings.json'), '{}\n');
  const config: GovConfig = {
    schemaVersion: 1,
    repos: [{ repoId: 'demo', hostPath: path.join(root, 'repo'), targets: ['main'] }],
    archiveRoot: path.join(root, 'archive'),
    channels: [
      { channelId: 'chan-collect', settingsPath: path.join(root, 'channels', 'chan-collect.settings.json') },
    ],
  };
  const db = openClaimsTestDb();
  const orca = new FakeResearchOrca();
  const clock = { nowMs: Date.parse('2026-11-17T08:00:00.000Z') };
  // artifactRoot 必须在临时区之外（任务书校验）：home 下点目录，dispose 删除
  // （P1.1 claim-v2 测试同款先例）。
  const artifactRoot = path.join(
    homedir(),
    `.gov-research-test-artifact-${randomBytes(6).toString('hex')}`,
  );
  const deps: ResearchHandlersDeps = {
    config,
    orca,
    jj: {
      workspaceAdd: async () => ({ ok: true, name: 'n', path: '/tmp/n', opIds: [] }),
      workspaceForget: async () => ({ ok: true, name: 'n', opIds: [] }),
    },
    env: {
      create: async () => {
        throw new GovError('E_ENV_CREATE_FAILED', '研究任务不建容器（不应到达）');
      },
      setWritable: async () => {
        throw new GovError('E_ENV_SWITCH_FAILED', '研究任务不切写权限（不应到达）');
      },
      setReadonly: async () => {
        throw new GovError('E_ENV_SWITCH_FAILED', '研究任务不切写权限（不应到达）');
      },
      destroy: async () => ({ ok: true, destroyed: true, resourceId: 'e', existed: true }),
    },
    stepTimeoutMs: options.stepTimeoutMs ?? 50,
  };
  return {
    db,
    config,
    orca,
    root,
    artifactRoot,
    deps,
    clock,
    service(dbOverride?: DatabaseSync) {
      return createResearchService({
        db: dbOverride ?? db,
        config,
        orca,
        jj: deps.jj,
        env: deps.env,
        stepTimeoutMs: deps.stepTimeoutMs,
        now: () => new Date(clock.nowMs),
      });
    },
    dispose() {
      db.close();
      fs.rmSync(rawRoot, { recursive: true, force: true });
      fs.rmSync(artifactRoot, { recursive: true, force: true });
    },
  };
}
