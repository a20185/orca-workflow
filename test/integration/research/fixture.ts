/**
 * P2.1 研究流程集成夹具（test/integration/research/）。
 *
 * 真实面：真实文件库（迁移全量）、真实配置文件（loadConfig 全链解析）、
 * 真实通道 settings 文件在盘（P1.3 fail-closed 存在性校验的真实前提）、
 * 真实 runRoot/artifactRoot 落盘与交付物。
 * 假面（简报约束：不调真实模型）：Orca 端口整体脚本化——taskCreate/workerStart/
 * 结算动词均返回回执形状，不派生任何进程；采集通道是空 JSON settings 文件。
 * 本套件不占用共享 Orca daemon（串行窗口内零 daemon 依赖）。
 */
import fs from 'node:fs';
import os, { homedir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { loadConfig, type GovConfig } from '../../../src/config.ts';
import { openDatabase } from '../../../src/db/database.ts';
import { migrate } from '../../../src/db/migrations.ts';
import type { WorkerSettleReceipt, WorkerShowReceipt } from '../../../src/adapters/orca.ts';
import type { OrcaSettlementPort } from '../../../src/services/ports.ts';
import { FakeOrca } from '../../unit/claims/testing.ts';
import type { ResearchHandlersDeps, ResearchService } from '../../../src/services/research.ts';
import { createResearchService } from '../../../src/services/research.ts';

/** 全动词脚本化假 Orca（含清理/结算面）：任何调用都不派生进程。 */
export class FakeIntegrationOrca extends FakeOrca implements OrcaSettlementPort {
  readonly workerStopCalls: string[] = [];
  readonly workerReleaseCalls: string[] = [];

  private settleReceipt(dispatch: string): WorkerSettleReceipt {
    return { dispatchId: dispatch, state: 'settled', alreadySettled: true, processAction: 'none' };
  }

  async workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.workerStopCalls.push(dispatch);
    return { ok: true, raw: this.settleReceipt(dispatch) };
  }

  async workerShow(dispatch: string): Promise<{ ok: true; raw: WorkerShowReceipt }> {
    throw new Error(`研究集成不应调用 workerShow: ${dispatch}`);
  }

  async workerAbandon(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    throw new Error(`研究集成不应调用 workerAbandon: ${dispatch}`);
  }

  async workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.workerReleaseCalls.push(dispatch);
    return { ok: true, raw: this.settleReceipt(dispatch) };
  }

  async sendToDispatch(input: { readonly dispatch: string }): Promise<{ ok: true; raw: unknown }> {
    return { ok: true, raw: { dispatch: input.dispatch } };
  }
}

export interface ResearchIntegrationHost {
  readonly db: DatabaseSync;
  readonly config: GovConfig;
  readonly orca: FakeIntegrationOrca;
  readonly root: string;
  readonly runRoot: string;
  readonly artifactRoot: string;
  readonly deps: ResearchHandlersDeps;
  service(): ResearchService;
  dispose(): void;
}

export async function createResearchIntegrationHost(
  taskId: string,
  options: { readonly stepTimeoutMs?: number } = {},
): Promise<ResearchIntegrationHost> {
  const rawRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gov-research-it-')));
  const runRoot = path.join(rawRoot, 'run');
  // 交付目录必须在临时区之外：home 下点目录，dispose 删除。
  const artifactRoot = path.join(homedir(), `.gov-research-it-artifact-${randomBytes(6).toString('hex')}`);
  fs.mkdirSync(path.join(rawRoot, 'channels'), { recursive: true });
  const settingsPath = path.join(rawRoot, 'channels', 'chan-collect.settings.json');
  fs.writeFileSync(settingsPath, '{}\n', 'utf8');
  const configPath = path.join(rawRoot, 'gov.config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        repos: [{ repoId: 'demo', hostPath: path.join(rawRoot, 'repo'), targets: ['main'] }],
        archiveRoot: path.join(rawRoot, 'archive'),
        channels: [{ channelId: 'chan-collect', settingsPath }],
      },
      null,
      2,
    ),
    'utf8',
  );
  const config = await loadConfig(configPath);
  const db = openDatabase(path.join(rawRoot, 'gov.db'));
  migrate(db);
  const orca = new FakeIntegrationOrca();
  const deps: ResearchHandlersDeps = {
    config,
    orca,
    jj: {
      workspaceAdd: async () => ({ ok: true, name: 'n', path: '/tmp/n', opIds: [] }),
      workspaceForget: async () => ({ ok: true, name: 'n', opIds: [] }),
    },
    env: {
      create: async () => {
        throw new Error('研究任务不建容器（不应到达）');
      },
      setWritable: async () => {
        throw new Error('研究任务不切写权限（不应到达）');
      },
      setReadonly: async () => {
        throw new Error('研究任务不切写权限（不应到达）');
      },
      destroy: async () => ({ ok: true, destroyed: true, resourceId: 'e', existed: true }),
    },
    stepTimeoutMs: options.stepTimeoutMs ?? 60,
  };
  return {
    db,
    config,
    orca,
    root: rawRoot,
    runRoot,
    artifactRoot,
    deps,
    service() {
      return createResearchService({
        db,
        config,
        orca,
        jj: deps.jj,
        env: deps.env,
        stepTimeoutMs: deps.stepTimeoutMs,
      });
    },
    dispose() {
      db.close();
      fs.rmSync(rawRoot, { recursive: true, force: true });
      fs.rmSync(artifactRoot, { recursive: true, force: true });
    },
  };
}

export function integrationResearchSpec(
  host: ResearchIntegrationHost,
  overrides: {
    readonly taskId: string;
    readonly maxSources?: number;
    readonly maxSourceBytes?: number;
    readonly maxWallSeconds?: number;
  },
): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId: overrides.taskId,
    problem: '集成场景研究任务',
    inScope: ['采集分析链路'],
    outOfScope: ['实现'],
    nonGoals: ['不调真实模型'],
    workType: 'research',
    complexity: 'simple',
    stageChannels: { collector: 'chan-collect' },
    sourceScope: ['官方文档'],
    runRoot: host.runRoot,
    artifactRoot: host.artifactRoot,
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: {
      maxSources: overrides.maxSources ?? 3,
      maxSourceBytes: overrides.maxSourceBytes ?? 1_048_576,
      maxWallSeconds: overrides.maxWallSeconds ?? 3_600,
    },
  };
}
