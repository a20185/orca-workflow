/**
 * test/unit/experiments 共用测试设施：真实迁移库 + 临时根目录 + 假端口。
 *
 * 复用 test/unit/claims 的假适配器；FakeExperimentOrca 在假 Orca 之上补恢复面
 * 事实动词（workerList 脚本化——research/experiment 派发步骤的 verify-external
 * 查明面按任务名下未人账派工分类）。experiment 任务书的 runRoot/artifactRoot
 * 落在临时根下（临时区守卫可过；artifactRoot 在 home 点目录，dispose 删除）。
 */
import fs from 'node:fs';
import os, { homedir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { GovConfig } from '../../../src/config.ts';
import { GovError } from '../../../src/domain/errors.ts';
import type { OrcaSettlementPort } from '../../../src/services/ports.ts';
import type {
  RunReceipt,
  WorkerListReceipt,
  WorkerSettleReceipt,
  WorkerShowReceipt,
  WorkerStartReceipt,
} from '../../../src/adapters/orca.ts';
import { FakeOrca, openClaimsTestDb } from '../claims/testing.ts';
import { FakeResearchOrca } from '../research/testing.ts';
import type {
  ExperimentHandlersDeps,
  ExperimentService,
} from '../../../src/services/experiments.ts';
import { createExperimentService } from '../../../src/services/experiments.ts';
import type { JudgePort } from '../../../src/services/judge.ts';

/** workerList 可脚本化的行（恢复面查明用）。 */
export interface ListedWorkerRow {
  readonly dispatchId: string;
  readonly taskId: string;
  readonly state: string;
}

export class FakeExperimentOrca extends FakeResearchOrca implements OrcaSettlementPort {
  /** workerList 返回的清单（verify-external 查明面）；按 taskId 过滤后供分类。 */
  listedWorkers: ListedWorkerRow[] = [];
  /**
   * 挂起「设闩后下一次 workerStart」的门闩（在飞清零门派发暂停窗口测试）：
   * 认领流程自身也调 workerStart，故按设闩后的下一次调用挂起，复现 dispatchRun
   * 已落启动账本（ledger.begin）、runDispatched 事件尚未落账的窗口。
   */
  nextWorkerStartGate: { readonly promise: Promise<void>; readonly release: () => void } | null = null;
  private workerStartGateArmed = false;

  override async workerStart(
    input: {
      readonly task: string;
      readonly worktree: string;
      readonly agent?: string;
      readonly terminal?: string;
      readonly retryOf?: string;
      readonly run?: string;
    },
  ): Promise<{ ok: true; raw: WorkerStartReceipt }> {
    if (this.nextWorkerStartGate !== null && !this.workerStartGateArmed) {
      this.workerStartGateArmed = true;
      await this.nextWorkerStartGate.promise;
    }
    return super.workerStart(input);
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

  async workerShow(dispatch: string): Promise<{ ok: true; raw: WorkerShowReceipt }> {
    throw new Error(`实验单测不应调用 workerShow: ${dispatch}`);
  }

  async workerAbandon(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    throw new Error(`实验单测不应调用 workerAbandon: ${dispatch}`);
  }

  async workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    throw new Error(`实验单测不应调用 workerRelease: ${dispatch}`);
  }

  async runUse(runId: string): Promise<{ ok: true; raw: RunReceipt }> {
    throw new Error(`实验单测不应调用 runUse: ${runId}`);
  }

  async runCurrent(): Promise<{ ok: true; raw: RunReceipt }> {
    throw new Error('实验单测不应调用 runCurrent');
  }
}

/** 确定性假评测端口：记录输入投影，按剧本或默认规则出合法 judge 输出。 */
export class FakeJudge implements JudgePort {
  readonly inputs: Array<{
    readonly design: unknown;
    readonly runs: readonly unknown[];
  }> = [];
  /** 剧本输出队列；耗尽后按默认规则（completed 计分、failed 计失败样本）生成。 */
  script: unknown[] = [];
  failNext: Error | null = null;
  private seq = 0;

  async evaluate(input: {
    readonly design: unknown;
    readonly runs: readonly unknown[];
  }): Promise<unknown> {
    this.inputs.push({ design: input.design, runs: [...input.runs] });
    if (this.failNext !== null) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    const scripted = this.script.shift();
    if (scripted !== undefined) {
      return scripted;
    }
    const design = input.design as { metrics: readonly string[] };
    const runs = input.runs as readonly {
      runId: string;
      outcome: 'completed' | 'failed' | 'aborted';
    }[];
    const completed = runs.filter((run) => run.outcome === 'completed');
    const notCompleted = runs.filter((run) => run.outcome !== 'completed');
    return {
      judgeId: `fake-judge-${++this.seq}`,
      metrics: design.metrics.map((metric) => ({
        metric,
        score: completed.length,
        denominator: runs.length,
        scored: completed.length,
        missing: 0,
        degraded: 0,
        failed: notCompleted.length,
      })),
      failureSamples: notCompleted.map((run) => ({
        runId: run.runId,
        reason: `outcome=${run.outcome}`,
      })),
      missingRunIds: [],
    };
  }
}

export interface ExperimentHost {
  readonly db: DatabaseSync;
  readonly config: GovConfig;
  readonly orca: FakeExperimentOrca;
  readonly judge: FakeJudge;
  readonly root: string;
  /** 交付目录在临时区之外（任务书路径校验要求），dispose 时删除。 */
  readonly artifactRoot: string;
  readonly deps: ExperimentHandlersDeps;
  /** 时钟可控的实验服务（墙钟/运行截止预算测试用）。 */
  clock: { nowMs: number };
  service(dbOverride?: DatabaseSync): ExperimentService;
  dispose(): void;
}

export function experimentSpec(
  root: string,
  overrides: {
    readonly taskId?: string;
    readonly maxRuns?: number;
    readonly maxConcurrentRuns?: number;
    readonly maxRunSeconds?: number;
    readonly maxWallSeconds?: number;
    readonly maxEvidenceBytes?: number;
    readonly stageChannels?: Record<string, string>;
    readonly artifactRoot?: string;
    readonly baseline?: string;
    readonly metrics?: readonly string[];
  } = {},
): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId: overrides.taskId ?? 'gt-experiment-1',
    problem: '为单位测试实现的对照实验任务',
    inScope: ['模型路由对照实验'],
    outOfScope: ['生产实现'],
    nonGoals: ['不引入新依赖'],
    workType: 'experiment',
    complexity: 'simple',
    stageChannels: overrides.stageChannels ?? {},
    baseline: overrides.baseline ?? '现行 v1 提示词组装',
    metrics: overrides.metrics ?? ['任务成功率', 'schema 合法率'],
    runRoot: path.join(root, 'run'),
    // 交付目录必须在临时区之外（parseWorkflowSpec 校验）；调用方传宿主的
    // artifactRoot（home 下点目录，dispose 删除）。
    artifactRoot: overrides.artifactRoot ?? path.join(root, 'artifact'),
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: {
      maxRuns: overrides.maxRuns ?? 3,
      maxConcurrentRuns: overrides.maxConcurrentRuns ?? 2,
      maxRunSeconds: overrides.maxRunSeconds ?? 600,
      maxWallSeconds: overrides.maxWallSeconds ?? 3_600,
      maxEvidenceBytes: overrides.maxEvidenceBytes ?? 102_400,
    },
  };
}

/** 最小合法设计：单主要变量、基线臂 + 一条变体臂。 */
export function validDesign(): Record<string, unknown> {
  return {
    primaryVariable: '提示词组装策略',
    fixedInputs: ['同一冻结 fixture 集', '同一模型通道参数'],
    sampleStrategy: '冻结回放集 40 例，逐例配对比较',
    stoppingRule: 'maxRuns 用尽或两臂各满 2 次运行即停',
    arms: [
      { armId: 'baseline', isBaseline: true, value: '现行 v1 组装' },
      { armId: 'variant-a', isBaseline: false, value: 'v2 分段组装' },
    ],
  };
}

/** 走实验服务真实声明 + 认领铺一个 DESIGN_REVIEW 实验任务。 */
export async function setupDesignReviewTask(
  host: ExperimentHost,
  overrides: Parameters<typeof experimentSpec>[1] = {},
): Promise<{ taskId: string; claimId: string }> {
  const spec = experimentSpec(host.root, { ...overrides, artifactRoot: host.artifactRoot });
  const declared = await host.service().declareExperiment({ spec, session: 'cap-experiment-decl' });
  const claimed = await host.service().claimExperiment('cap-experiment-coord', { taskId: declared.taskId });
  return { taskId: declared.taskId, claimId: claimed.claimId };
}

/** 铺到 RUNNING（声明→认领→锁定设计→进入运行）。 */
export async function setupRunningTask(
  host: ExperimentHost,
  overrides: Parameters<typeof experimentSpec>[1] = {},
): Promise<{ taskId: string; claimId: string }> {
  const { taskId, claimId } = await setupDesignReviewTask(host, overrides);
  const service = host.service();
  await service.lockDesign('cap-experiment-coord', taskId, validDesign());
  await service.beginRuns('cap-experiment-coord', taskId);
  return { taskId, claimId };
}

export function createExperimentHost(options: { readonly stepTimeoutMs?: number } = {}): ExperimentHost {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-experiment-test-'));
  const root = fs.realpathSync(rawRoot);
  fs.mkdirSync(path.join(root, 'channels'), { recursive: true });
  for (const channelId of ['chan-run', 'chan-judge']) {
    fs.writeFileSync(path.join(root, 'channels', `${channelId}.settings.json`), '{}\n');
  }
  const config: GovConfig = {
    schemaVersion: 1,
    repos: [{ repoId: 'demo', hostPath: path.join(root, 'repo'), targets: ['main'] }],
    archiveRoot: path.join(root, 'archive'),
    channels: [
      { channelId: 'chan-run', settingsPath: path.join(root, 'channels', 'chan-run.settings.json') },
      { channelId: 'chan-judge', settingsPath: path.join(root, 'channels', 'chan-judge.settings.json') },
    ],
  };
  const db = openClaimsTestDb();
  const orca = new FakeExperimentOrca();
  const judge = new FakeJudge();
  const clock = { nowMs: Date.parse('2026-11-17T08:00:00.000Z') };
  // artifactRoot 必须在临时区之外（任务书校验）：home 下点目录，dispose 删除
  // （P1.1 claim-v2 / P2.1 research 测试同款先例）。
  const artifactRoot = path.join(
    homedir(),
    `.gov-experiment-test-artifact-${randomBytes(6).toString('hex')}`,
  );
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
        throw new GovError('E_ENV_CREATE_FAILED', '实验任务不建容器（不应到达）');
      },
      setWritable: async () => {
        throw new GovError('E_ENV_SWITCH_FAILED', '实验任务不切写权限（不应到达）');
      },
      setReadonly: async () => {
        throw new GovError('E_ENV_SWITCH_FAILED', '实验任务不切写权限（不应到达）');
      },
      destroy: async () => ({ ok: true, destroyed: true, resourceId: 'e', existed: true }),
    },
    stepTimeoutMs: options.stepTimeoutMs ?? 50,
  };
  return {
    db,
    config,
    orca,
    judge,
    root,
    artifactRoot,
    deps,
    clock,
    service(dbOverride?: DatabaseSync) {
      return createExperimentService({
        db: dbOverride ?? db,
        config,
        orca,
        jj: deps.jj,
        env: deps.env,
        judge,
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

export { FakeOrca };
