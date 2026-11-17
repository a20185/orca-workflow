/**
 * P2.2 实验流程集成夹具（test/integration/experiments/）。
 *
 * 真实面：真实文件库（迁移全量）、真实配置文件（loadConfig 全链解析）、
 * 真实通道 settings 文件在盘（P1.3 fail-closed 存在性校验的真实前提）、
 * 真实 runRoot/artifactRoot 落盘与交付物。
 * 假面（简报约束：不调真实模型）：Orca 端口整体脚本化——taskCreate/workerStart/
 * 结算动词均返回回执形状，不派生任何进程；执行/评测通道是空 JSON settings
 * 文件；评测端口是确定性假件。本套件不占用共享 Orca daemon（串行窗口内零
 * daemon 依赖）。
 */
import fs from 'node:fs';
import os, { homedir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { loadConfig, type GovConfig } from '../../../src/config.ts';
import { openDatabase } from '../../../src/db/database.ts';
import { migrate } from '../../../src/db/migrations.ts';
import type {
  RunReceipt,
  WorkerListReceipt,
  WorkerSettleReceipt,
  WorkerShowReceipt,
} from '../../../src/adapters/orca.ts';
import type { OrcaSettlementPort } from '../../../src/services/ports.ts';
import { FakeOrca } from '../../unit/claims/testing.ts';
import { FakeResearchOrca } from '../../unit/research/testing.ts';
import { FakeJudge } from '../../unit/experiments/testing.ts';
import type {
  ExperimentHandlersDeps,
  ExperimentService,
} from '../../../src/services/experiments.ts';
import { createExperimentService } from '../../../src/services/experiments.ts';

/** 全动词脚本化假 Orca（含清理/结算/事实面）：任何调用都不派生进程。 */
export class FakeIntegrationExperimentOrca extends FakeResearchOrca implements OrcaSettlementPort {
  readonly workerReleaseCalls: string[] = [];
  listedWorkers: readonly { readonly dispatchId: string; readonly taskId: string; readonly state: string }[] = [];

  private settleReceipt(dispatch: string): WorkerSettleReceipt {
    return { dispatchId: dispatch, state: 'settled', alreadySettled: true, processAction: 'none' };
  }

  async workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.workerStopCalls.push(dispatch);
    return { ok: true, raw: this.settleReceipt(dispatch) };
  }

  async workerShow(dispatch: string): Promise<{ ok: true; raw: WorkerShowReceipt }> {
    throw new Error(`实验集成不应调用 workerShow: ${dispatch}`);
  }

  async workerAbandon(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    throw new Error(`实验集成不应调用 workerAbandon: ${dispatch}`);
  }

  async workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.workerReleaseCalls.push(dispatch);
    return { ok: true, raw: this.settleReceipt(dispatch) };
  }

  async workerList(
    input?: { readonly run?: string; readonly limit?: number } | undefined,
  ): Promise<{ ok: true; raw: WorkerListReceipt }> {
    void input;
    return {
      ok: true,
      raw: {
        workers: this.listedWorkers.map((worker) => ({
          dispatchId: worker.dispatchId,
          taskId: worker.taskId,
          state: worker.state,
          workerState: worker.state,
          dispatchStatus: worker.state,
          agentTerminalHandle: null,
        })),
      } as unknown as WorkerListReceipt,
    };
  }

  async runUse(runId: string): Promise<{ ok: true; raw: RunReceipt }> {
    throw new Error(`实验集成不应调用 runUse: ${runId}`);
  }

  async runCurrent(): Promise<{ ok: true; raw: RunReceipt }> {
    throw new Error('实验集成不应调用 runCurrent');
  }
}

export interface ExperimentIntegrationHost {
  readonly db: DatabaseSync;
  readonly config: GovConfig;
  readonly orca: FakeIntegrationExperimentOrca;
  readonly judge: FakeJudge;
  readonly root: string;
  readonly runRoot: string;
  readonly artifactRoot: string;
  readonly deps: ExperimentHandlersDeps;
  service(): ExperimentService;
  dispose(): void;
}

export async function createExperimentIntegrationHost(
  taskId: string,
  options: { readonly stepTimeoutMs?: number } = {},
): Promise<ExperimentIntegrationHost> {
  void taskId;
  const rawRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gov-experiment-it-')));
  const runRoot = path.join(rawRoot, 'run');
  // 交付目录必须在临时区之外：home 下点目录，dispose 删除。
  const artifactRoot = path.join(homedir(), `.gov-experiment-it-artifact-${randomBytes(6).toString('hex')}`);
  fs.mkdirSync(path.join(rawRoot, 'channels'), { recursive: true });
  const runSettings = path.join(rawRoot, 'channels', 'chan-run.settings.json');
  const judgeSettings = path.join(rawRoot, 'channels', 'chan-judge.settings.json');
  fs.writeFileSync(runSettings, '{}\n', 'utf8');
  fs.writeFileSync(judgeSettings, '{}\n', 'utf8');
  const configPath = path.join(rawRoot, 'gov.config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        repos: [{ repoId: 'demo', hostPath: path.join(rawRoot, 'repo'), targets: ['main'] }],
        archiveRoot: path.join(rawRoot, 'archive'),
        channels: [
          { channelId: 'chan-run', settingsPath: runSettings },
          { channelId: 'chan-judge', settingsPath: judgeSettings },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  const config = await loadConfig(configPath);
  const db = openDatabase(path.join(rawRoot, 'gov.db'));
  migrate(db);
  const orca = new FakeIntegrationExperimentOrca();
  const judge = new FakeJudge();
  const deps: ExperimentHandlersDeps = {
    config,
    orca,
    judge,
    jj: {
      workspaceAdd: async () => ({ ok: true, name: 'n', path: '/tmp/n', opIds: [] }),
      workspaceForget: async () => ({ ok: true, name: 'n', opIds: [] }),
    },
    env: {
      create: async () => {
        throw new Error('实验任务不建容器（不应到达）');
      },
      setWritable: async () => {
        throw new Error('实验任务不切写权限（不应到达）');
      },
      setReadonly: async () => {
        throw new Error('实验任务不切写权限（不应到达）');
      },
      destroy: async () => ({ ok: true, destroyed: true, resourceId: 'e', existed: true }),
    },
    stepTimeoutMs: options.stepTimeoutMs ?? 60,
  };
  return {
    db,
    config,
    orca,
    judge,
    root: rawRoot,
    runRoot,
    artifactRoot,
    deps,
    service() {
      return createExperimentService({
        db,
        config,
        orca,
        jj: deps.jj,
        env: deps.env,
        judge,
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

export function integrationExperimentSpec(
  host: ExperimentIntegrationHost,
  overrides: {
    readonly taskId: string;
    readonly maxRuns?: number;
    readonly maxConcurrentRuns?: number;
    readonly maxRunSeconds?: number;
    readonly maxWallSeconds?: number;
    readonly maxEvidenceBytes?: number;
    readonly stageChannels?: Record<string, string>;
  },
): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId: overrides.taskId,
    problem: '集成场景对照实验任务',
    inScope: ['对照实验链路'],
    outOfScope: ['实现'],
    nonGoals: ['不调真实模型'],
    workType: 'experiment',
    complexity: 'simple',
    stageChannels: overrides.stageChannels ?? { runner: 'chan-run' },
    baseline: '现行 v1 提示词组装',
    metrics: ['任务成功率'],
    runRoot: host.runRoot,
    artifactRoot: host.artifactRoot,
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: {
      maxRuns: overrides.maxRuns ?? 4,
      maxConcurrentRuns: overrides.maxConcurrentRuns ?? 2,
      maxRunSeconds: overrides.maxRunSeconds ?? 600,
      maxWallSeconds: overrides.maxWallSeconds ?? 3_600,
      maxEvidenceBytes: overrides.maxEvidenceBytes ?? 1_048_576,
    },
  };
}

/** 集成用最小合法设计（与单元面同形）。 */
export function integrationDesign(): Record<string, unknown> {
  return {
    primaryVariable: '提示词组装策略',
    fixedInputs: ['同一冻结 fixture 集'],
    sampleStrategy: '冻结回放集逐例配对',
    stoppingRule: '两臂各满一次运行即停',
    arms: [
      { armId: 'baseline', isBaseline: true, value: 'v1 组装' },
      { armId: 'variant-a', isBaseline: false, value: 'v2 分段组装' },
    ],
  };
}
