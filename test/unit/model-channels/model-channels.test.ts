/**
 * P1.3 模型通道单测：通道注册解析、settings 绝对路径纪律与 agent Command 生成。
 *
 * 契约锚点（约束 5）：
 * - 通道是候选不是默认：无 channelId 时 agent 原样返回 harness，绝无「类型→模型」
 *   的默认路由；
 * - settings 只经 agent Command（claude --settings <绝对路径>）注入；路径纪律：
 *   绝对路径、拒绝 ~ 形态、派发期存在性 fail-closed；
 * - 未登记通道 fail-closed（E_CHANNEL_NOT_CONFIGURED），不静默降级为无通道启动。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { GovConfig } from '../../../src/config.ts';
import { GovError, type GovErrorCode } from '../../../src/domain/errors.ts';
import { parseTaskSpec } from '../../../src/domain/task-spec.ts';
import {
  parseWorkflowSpec,
  type EngineeringSpec,
  type RunOrientedSpec,
  type TaskSpecAny,
} from '../../../src/domain/workflow-spec.ts';
import { resolveChannel, resolveRoleLaunch, resolveStageAgentLaunch } from '../../../src/services/model-channels.ts';
import { isUncertainOutcome, type OrcaPort } from '../../../src/services/ports.ts';

function buildConfig(settingsPath: string, channelId = 'chan-x'): GovConfig {
  return {
    schemaVersion: 1,
    repos: [{ repoId: 'demo', hostPath: '/tmp/gov-demo-repo', targets: ['main'] }],
    archiveRoot: '/tmp/gov-demo-archive',
    channels: [{ channelId, settingsPath }],
  };
}

function tempSettings(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-model-channels-'));
  const settingsPath = path.join(dir, name);
  fs.writeFileSync(settingsPath, '{}\n');
  return settingsPath;
}

test('resolveChannel：已登记且文件存在 → 返回通道登记', () => {
  const settingsPath = tempSettings('chan-x.settings.json');
  const channel = resolveChannel(buildConfig(settingsPath), 'chan-x');
  assert.equal(channel.channelId, 'chan-x');
  assert.equal(channel.settingsPath, settingsPath);
  fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
});

test('resolveChannel：未登记通道 fail-closed（E_CHANNEL_NOT_CONFIGURED）', () => {
  const settingsPath = tempSettings('chan-x.settings.json');
  try {
    assert.throws(
      () => resolveChannel(buildConfig(settingsPath), 'chan-missing'),
      (err: unknown) => err instanceof GovError && err.code === 'E_CHANNEL_NOT_CONFIGURED' && err.message.includes('未在配置中登记'),
    );
  } finally {
    fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
  }
});

test('resolveChannel：settings 文件缺失 fail-closed（不得以无配置模型启动）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-model-channels-'));
  const settingsPath = path.join(dir, 'absent.settings.json');
  try {
    assert.throws(
      () => resolveChannel(buildConfig(settingsPath), 'chan-x'),
      (err: unknown) => err instanceof GovError && err.code === 'E_CHANNEL_NOT_CONFIGURED' && err.message.includes('不存在'),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveChannel：settings 路径含 ~ 段 fail-closed（拒绝 ~ 形态）', () => {
  // 配置 schema 层已要求 / 开头；此处覆盖防御层——绝对路径中出现 ~/ 段同样拒绝。
  const settingsPath = tempSettings('chan-x.settings.json');
  const tildePath = `${path.dirname(settingsPath)}/~/chan.settings.json`;
  try {
    assert.throws(
      () => resolveChannel(buildConfig(tildePath), 'chan-x'),
      (err: unknown) => err instanceof GovError && err.code === 'E_CHANNEL_NOT_CONFIGURED' && err.message.includes('~'),
    );
  } finally {
    fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
  }
});

test('resolveStageAgentLaunch：channelId 缺省 → agent 即 harness，无回执（v1 行为不变，无默认路由）', () => {
  const config = buildConfig(tempSettings('chan-x.settings.json'), 'chan-x');
  const launch = resolveStageAgentLaunch(config, 'opencode', undefined);
  assert.equal(launch.agent, 'opencode');
  assert.equal(launch.receipt, undefined);
  // channels 未配置时同样不发明通道：agent 原样返回。
  const noChannels: GovConfig = {
    schemaVersion: 1,
    repos: [{ repoId: 'demo', hostPath: '/tmp/gov-demo-repo', targets: ['main'] }],
    archiveRoot: '/tmp/gov-demo-archive',
  };
  assert.equal(resolveStageAgentLaunch(noChannels, 'claude', undefined).agent, 'claude');
});

test('resolveStageAgentLaunch：提供通道 → 生成 claude --settings <绝对路径> agent Command 与回执', () => {
  const settingsPath = tempSettings('chan-x.settings.json');
  try {
    const config = buildConfig(settingsPath);
    const launch = resolveStageAgentLaunch(config, 'opencode', 'chan-x');
    assert.equal(launch.agent, `claude --settings ${settingsPath}`);
    assert.ok(launch.receipt !== undefined);
    assert.equal(launch.receipt.channelId, 'chan-x');
    assert.equal(launch.receipt.settingsPath, settingsPath);
    assert.equal(launch.receipt.harness, 'claude');
    assert.equal(launch.receipt.agentCommand, launch.agent);
    // settings 注入的是绝对路径，不是 ~ 缩写。
    assert.ok(launch.agent.startsWith('claude --settings /'), 'agent Command 必须携带绝对路径');
  } finally {
    fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
  }
});

test('resolveStageAgentLaunch：通道未登记 fail-closed，绝不静默降级为无通道启动', () => {
  const settingsPath = tempSettings('chan-x.settings.json');
  try {
    assert.throws(
      () => resolveStageAgentLaunch(buildConfig(settingsPath), 'opencode', 'chan-other'),
      (err: unknown) => err instanceof GovError && err.code === 'E_CHANNEL_NOT_CONFIGURED',
    );
  } finally {
    fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 任务书角色配置：resolveRoleLaunch（复查结构性规则 → 阶段通道 → 核对 agent 已安装）
// ---------------------------------------------------------------------------

const roleConfig: GovConfig = {
  schemaVersion: 1,
  repos: [{ repoId: 'demo', hostPath: '/tmp/gov-demo-repo', targets: ['main'] }],
  archiveRoot: '/tmp/gov-demo-archive',
  channels: [{ channelId: 'chan-role', settingsPath: '/tmp/gov-demo-archive/chan-role.settings.json' }],
};

class CatalogOrca implements OrcaPort {
  /** agentInstalled 返回的名单。 */
  installedAgents: string[] = ['claude', 'codex', 'opencode', 'omp'];
  agentInstalledCalls = 0;
  failAgentInstalled: Error | null = null;
  /** true 时 agentInstalled 永不返回。 */
  hang = false;

  async taskCreate(): Promise<never> {
    throw new Error('本测试不应调用 taskCreate');
  }

  async workerStart(): Promise<never> {
    throw new Error('本测试不应调用 workerStart');
  }

  async agentInstalled(): Promise<{ ok: true; raw: { agents: Array<{ id: string }> } }> {
    this.agentInstalledCalls += 1;
    if (this.failAgentInstalled !== null) {
      throw this.failAgentInstalled;
    }
    if (this.hang) {
      return new Promise<{ ok: true; raw: { agents: Array<{ id: string }> } }>(() => {});
    }
    return { ok: true, raw: { agents: this.installedAgents.map((id) => ({ id })) } };
  }
}

type AgentPolicyInput = Record<string, unknown> | undefined;

/** v1 工程任务书；agentPolicy 传 undefined 表示任务书里不写这个字段。 */
function v1Spec(agentPolicy: AgentPolicyInput = undefined): Record<string, unknown> {
  return {
    schemaVersion: 1,
    taskId: 'gt-role-v1',
    problem: '角色解析',
    inScope: ['src/a'],
    outOfScope: ['src/b'],
    nonGoals: ['不改'],
    ownedPaths: ['src/a'],
    repoId: 'demo',
    target: { kind: 'top-level', bookmark: 'main' },
    baseCommitId: '1'.repeat(40),
    acceptanceCriteria: [{ type: 'manual', criterionId: 'man-1', config: { description: '人工验收' } }],
    ...(agentPolicy === undefined ? {} : { agentPolicy }),
    budget: { maxReviewRounds: 2, maxWallSeconds: 3_600, maxEvidenceBytes: 1_048_576 },
  };
}

/** v2 任务书：engineering 保留 v1 的工程字段；research/experiment 换成各自的必填字段。 */
function v2Spec(
  workType: 'engineering' | 'research' | 'experiment',
  agentPolicy: AgentPolicyInput,
  stageChannels: Record<string, string>,
): Record<string, unknown> {
  if (workType === 'engineering') {
    return { ...v1Spec(agentPolicy), schemaVersion: 2, workType, complexity: 'simple', stageChannels, riskLevel: 'low' };
  }
  const runBudget =
    workType === 'research'
      ? { maxSources: 5, maxSourceBytes: 10_000, maxWallSeconds: 3_600 }
      : { maxRuns: 1, maxConcurrentRuns: 1, maxRunSeconds: 60, maxWallSeconds: 3_600, maxEvidenceBytes: 1024 };
  return {
    schemaVersion: 2,
    taskId: `gt-role-${workType}`,
    problem: '角色解析',
    inScope: ['src/a'],
    outOfScope: ['src/b'],
    nonGoals: ['不改'],
    workType,
    complexity: 'simple',
    stageChannels,
    ...(agentPolicy === undefined ? {} : { agentPolicy }),
    ...(workType === 'research' ? { sourceScope: ['docs'] } : { baseline: 'main', metrics: ['m'] }),
    runRoot: path.join(os.tmpdir(), 'gov-model-channels-role-run'),
    artifactRoot: '/srv/delivery/gov-model-channels-role',
    budget: runBudget,
  };
}

/** 走一遍真实解析（v1/v2 分发），拿到启动点实际拿到的任务书对象。 */
function parse(spec: Record<string, unknown>): TaskSpecAny {
  return spec.schemaVersion === 1 ? parseTaskSpec(spec, roleConfig) : parseWorkflowSpec(spec, roleConfig);
}

/** 把任务书对象改成「没有写 agentPolicy」的样子，保留原有的类型。 */
function omitPolicy<T extends { agentPolicy?: unknown }>(spec: T): T {
  const copy: Record<string, unknown> = { ...(spec as unknown as Record<string, unknown>) };
  delete copy['agentPolicy'];
  return copy as T;
}

/** 查询时限给一个足够大的值，用例不会等到超时；超时另有专门用例。 */
const NO_TIMEOUT_MS = 10_000;

/** 一份没有通道的 v2 engineering 任务书，解析后的对象，供下面的用例改写。 */
function engineeringBase(): EngineeringSpec {
  const spec = parse(v2Spec('engineering', { executor: 'opencode', reviewer: 'claude' }, {}));
  assert.ok(spec.schemaVersion === 2 && spec.workType === 'engineering');
  return spec;
}

/** 一份没有通道的 v2 research/experiment 任务书，解析后的对象。 */
function runBase(workType: 'research' | 'experiment'): RunOrientedSpec {
  const spec = parse(v2Spec(workType, { executor: 'opencode', reviewer: 'claude' }, {}));
  assert.ok(spec.schemaVersion === 2 && spec.workType === workType);
  return spec;
}

test('resolveRoleLaunch：对象角色、没有通道 → agent、模型、强度原样带出，核对的是 agent 名', async () => {
  const orca = new CatalogOrca();
  const launch = await resolveRoleLaunch(
    roleConfig,
    orca,
    parse(v1Spec({ executor: { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4', effort: 'max' }, reviewer: 'codex' })),
    'executor',
    NO_TIMEOUT_MS,
  );
  assert.deepEqual(launch, { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4', effort: 'max', receipt: undefined });
  assert.equal(orca.agentInstalledCalls, 1);
  // 只写 model 不写 effort：只带 model。只写 agent 的对象：两个键都没有。
  assert.deepEqual(
    await resolveRoleLaunch(roleConfig, orca, parse(v1Spec({ executor: { agent: 'omp', model: 'm' } })), 'executor', NO_TIMEOUT_MS),
    { agent: 'omp', model: 'm', receipt: undefined },
  );
  const agentOnly = await resolveRoleLaunch(roleConfig, orca, parse(v1Spec({ executor: { agent: 'omp' } })), 'executor', NO_TIMEOUT_MS);
  assert.deepEqual(agentOnly, { agent: 'omp', receipt: undefined });
  assert.equal(Object.hasOwn(agentOnly, 'model'), false);
});

test('resolveRoleLaunch：字符串角色和没写角色 → 只有 agent（没写时用默认值）', async () => {
  const orca = new CatalogOrca();
  assert.deepEqual(
    await resolveRoleLaunch(roleConfig, orca, parse(v1Spec({ executor: 'opencode', reviewer: 'codex' })), 'executor', NO_TIMEOUT_MS),
    { agent: 'opencode', receipt: undefined },
  );
  assert.deepEqual(
    await resolveRoleLaunch(roleConfig, orca, parse(v1Spec({ executor: 'opencode', reviewer: 'codex' })), 'reviewer', NO_TIMEOUT_MS),
    { agent: 'codex', receipt: undefined },
  );
  // 不写 agentPolicy：执行者默认 omp，评审者默认 claude。只写一半时另一半同样取默认值。
  assert.deepEqual(await resolveRoleLaunch(roleConfig, orca, parse(v1Spec(undefined)), 'executor', NO_TIMEOUT_MS), {
    agent: 'omp',
    receipt: undefined,
  });
  assert.deepEqual(await resolveRoleLaunch(roleConfig, orca, parse(v1Spec(undefined)), 'reviewer', NO_TIMEOUT_MS), {
    agent: 'claude',
    receipt: undefined,
  });
  assert.deepEqual(await resolveRoleLaunch(roleConfig, orca, parse(v1Spec({ reviewer: 'codex' })), 'executor', NO_TIMEOUT_MS), {
    agent: 'omp',
    receipt: undefined,
  });
});

test('resolveRoleLaunch：角色点名的 agent 是 opencode、claude、codex 之一并有通道 → 通道照旧生效，核对的是通道的 harness', async () => {
  const settingsPath = tempSettings('chan-role.settings.json');
  const config: GovConfig = { ...roleConfig, channels: [{ channelId: 'chan-role', settingsPath }] };
  try {
    // 点名的 agent 没安装也不要紧：通道生效时它不参与启动，查的是通道的 harness。
    const orca = new CatalogOrca();
    orca.installedAgents = ['claude'];
    for (const executor of ['opencode', { agent: 'opencode' }]) {
      const launch = await resolveRoleLaunch(
        config,
        orca,
        parse(v2Spec('engineering', { executor, reviewer: 'claude' }, { executor: 'chan-role' })),
        'executor',
        NO_TIMEOUT_MS,
      );
      assert.equal(launch.agent, `claude --settings ${settingsPath}`);
      assert.equal(launch.receipt?.harness, 'claude');
      assert.equal(launch.receipt?.channelId, 'chan-role');
      assert.equal(Object.hasOwn(launch, 'model'), false);
    }
    assert.equal(orca.agentInstalledCalls, 2);

    // 通道的 harness 没安装时同样拒绝：有通道启动的是 harness。
    const noClaude = new CatalogOrca();
    noClaude.installedAgents = ['omp', 'opencode'];
    await assert.rejects(
      resolveRoleLaunch(config, noClaude, parse(v2Spec('engineering', { executor: 'opencode' }, { executor: 'chan-role' })), 'executor', NO_TIMEOUT_MS),
      (err: unknown) => err instanceof GovError && err.code === 'E_AGENT_NOT_INSTALLED' && err.message.includes('拒绝启动: claude'),
    );
  } finally {
    fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
  }
});

test('resolveRoleLaunch 是第二道防线：角色与通道的冲突在启动点按同一套规则拒绝，不调用 Orca', async () => {
  // 这些任务书在登记时就会被拒，正常情况下到不了启动点。这里直接改写解析后的对象，
  // 验证启动点自己的判断和登记时一致。
  const settingsPath = tempSettings('chan-role.settings.json');
  const config: GovConfig = { ...roleConfig, channels: [{ channelId: 'chan-role', settingsPath }] };
  try {
    const cases: Array<
      [kind: 'executor' | 'reviewer', spec: TaskSpecAny, code: GovErrorCode, needles: string[]]
    > = [
      [
        'executor',
        { ...engineeringBase(), agentPolicy: { executor: { agent: 'omp', model: 'm', effort: 'max' } }, stageChannels: { executor: 'chan-role' } },
        'E_ROLE_CHANNEL_CONFLICT',
        ['阶段 executor 声明了通道 chan-role，执行者角色又写了 model、effort', '通道和 agent 对象只能选一种', '把 executor 写成 opencode、claude、codex 之一'],
      ],
      [
        'reviewer',
        { ...engineeringBase(), agentPolicy: { reviewer: { agent: 'codex', model: 'gpt-6.2-sol' } }, stageChannels: { reviewer: 'chan-role' } },
        'E_ROLE_CHANNEL_CONFLICT',
        ['阶段 reviewer 声明了通道 chan-role，评审者角色又写了 model'],
      ],
      [
        'executor',
        { ...omitPolicy(engineeringBase()), stageChannels: { executor: 'chan-role' } },
        'E_ROLE_CHANNEL_CONFLICT',
        ['任务书没有写执行者', '默认的 omp 不起作用', '要用默认的 omp，删掉 executor 阶段的通道'],
      ],
      [
        'executor',
        { ...engineeringBase(), agentPolicy: { executor: 'omp' }, stageChannels: { executor: 'chan-role' } },
        'E_ROLE_CHANNEL_CONFLICT',
        ['执行者点名的是 omp', 'omp 不起作用', '要用 omp，删掉 executor 阶段的通道'],
      ],
      [
        'executor',
        { ...engineeringBase(), agentPolicy: { executor: { agent: 'antigravity' } }, stageChannels: { executor: 'chan-role' } },
        'E_ROLE_CHANNEL_CONFLICT',
        ['执行者点名的是 antigravity'],
      ],
      [
        'reviewer',
        { ...omitPolicy(engineeringBase()), stageChannels: { reviewer: 'chan-role' } },
        'E_ROLE_CHANNEL_CONFLICT',
        ['任务书没有写评审者', '默认的 claude 不起作用'],
      ],
    ];
    for (const [kind, spec, code, needles] of cases) {
      const orca = new CatalogOrca();
      await assert.rejects(resolveRoleLaunch(config, orca, spec, kind, NO_TIMEOUT_MS), (err: unknown) => {
        assert.ok(err instanceof GovError, String(err));
        assert.equal(err.code, code);
        for (const needle of needles) {
          assert.ok(err.message.includes(needle), `错误信息应含「${needle}」: ${err.message}`);
        }
        return true;
      });
      assert.equal(orca.agentInstalledCalls, 0, '拒绝发生在核对安装名单之前');
    }

    // 角色与阶段一一对应：评审者写了模型，只有 reviewer 阶段的通道才和它冲突。
    const orca = new CatalogOrca();
    const base = engineeringBase();
    assert.deepEqual(
      await resolveRoleLaunch(
        config,
        orca,
        { ...base, agentPolicy: { executor: 'opencode', reviewer: { agent: 'codex', model: 'gpt-6.2-sol' } }, stageChannels: { executor: 'chan-role' } },
        'reviewer',
        NO_TIMEOUT_MS,
      ),
      { agent: 'codex', model: 'gpt-6.2-sol', receipt: undefined },
    );
    // 同一份任务书的执行者是字符串 opencode：executor 阶段的通道对它照旧生效。
    assert.equal(
      (
        await resolveRoleLaunch(
          config,
          orca,
          { ...base, agentPolicy: { executor: 'opencode', reviewer: 'codex' }, stageChannels: { executor: 'chan-role' } },
          'executor',
          NO_TIMEOUT_MS,
        )
      ).receipt?.channelId,
      'chan-role',
    );
    // reviewer 阶段的通道只作用于评审者，不影响写了模型的执行者。
    assert.deepEqual(
      await resolveRoleLaunch(
        config,
        orca,
        { ...base, agentPolicy: { executor: { agent: 'omp', model: 'm' }, reviewer: 'claude' }, stageChannels: { reviewer: 'chan-role' } },
        'executor',
        NO_TIMEOUT_MS,
      ),
      { agent: 'omp', model: 'm', receipt: undefined },
    );
  } finally {
    fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
  }
});

test('resolveRoleLaunch 是第二道防线：研究和实验任务的角色规则与登记时一致', async () => {
  const settingsPath = tempSettings('chan-role.settings.json');
  const config: GovConfig = { ...roleConfig, channels: [{ channelId: 'chan-role', settingsPath }] };
  try {
    for (const workType of ['research', 'experiment'] as const) {
      const base = runBase(workType);
      // 研究和实验任务还不支持给角色写模型和强度：执行者和评审者都一样。
      const withModel: Array<[RunOrientedSpec['agentPolicy'], kind: 'executor' | 'reviewer']> = [
        [{ executor: { agent: 'omp', model: 'm' } }, 'executor'],
        [{ executor: 'opencode', reviewer: { agent: 'codex', model: 'gpt' } }, 'reviewer'],
      ];
      for (const [agentPolicy, kind] of withModel) {
        await assert.rejects(resolveRoleLaunch(config, new CatalogOrca(), { ...base, agentPolicy }, kind, NO_TIMEOUT_MS), (err: unknown) => {
          assert.ok(err instanceof GovError, String(err));
          assert.equal(err.code, 'E_SPEC_INVALID');
          assert.ok(err.message.includes('研究和实验任务还不支持给'), err.message);
          return true;
        });
      }
      // 这两类任务只有执行者这一对：点名的 agent 不在三个之内，又声明了 executor 阶段通道时拒绝。
      await assert.rejects(
        resolveRoleLaunch(config, new CatalogOrca(), { ...base, agentPolicy: { executor: 'omp' }, stageChannels: { executor: 'chan-role' } }, 'executor', NO_TIMEOUT_MS),
        (err: unknown) => err instanceof GovError && err.code === 'E_ROLE_CHANNEL_CONFLICT' && err.message.includes('点名的是 omp'),
      );
      // 能登记的写法照常解析：字符串 opencode 加 executor 通道时通道生效；只写 agent 的对象不带模型和强度。
      assert.equal(
        (
          await resolveRoleLaunch(
            config,
            new CatalogOrca(),
            parse(v2Spec(workType, { executor: 'opencode', reviewer: 'claude' }, { executor: 'chan-role' })),
            'executor',
            NO_TIMEOUT_MS,
          )
        ).agent,
        `claude --settings ${settingsPath}`,
        workType,
      );
      assert.deepEqual(
        await resolveRoleLaunch(roleConfig, new CatalogOrca(), parse(v2Spec(workType, { executor: { agent: 'omp' } }, {})), 'executor', NO_TIMEOUT_MS),
        { agent: 'omp', receipt: undefined },
        workType,
      );

      // 采集、运行两个阶段也是执行者的对应阶段：点名别的 agent 又给它们声明了通道，启动点同样拒绝。
      const workStage = workType === 'research' ? 'collector' : 'runner';
      await assert.rejects(
        resolveRoleLaunch(
          config,
          new CatalogOrca(),
          { ...base, agentPolicy: { executor: 'omp' }, stageChannels: { [workStage]: 'chan-role' } },
          'executor',
          NO_TIMEOUT_MS,
        ),
        (err: unknown) =>
          err instanceof GovError &&
          err.code === 'E_ROLE_CHANNEL_CONFLICT' &&
          err.message.includes(`阶段 ${workStage} 声明了通道 chan-role，执行者点名的是 omp`),
      );
      // 点名三个之一时不受影响。认领这一处读的是 executor 阶段，那里没有通道，按点名的 agent 启动。
      assert.deepEqual(
        await resolveRoleLaunch(
          config,
          new CatalogOrca(),
          { ...base, agentPolicy: { executor: 'opencode' }, stageChannels: { [workStage]: 'chan-role' } },
          'executor',
          NO_TIMEOUT_MS,
        ),
        { agent: 'opencode', receipt: undefined },
        workType,
      );
    }
  } finally {
    fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
  }
});

test('resolveRoleLaunch：agent 不在已安装名单 → E_AGENT_NOT_INSTALLED（对象、字符串、默认值三种来源都查）', async () => {
  const orca = new CatalogOrca();
  orca.installedAgents = ['claude', 'codex', 'opencode'];
  const cases: Array<[Record<string, unknown> | undefined, kind: 'executor' | 'reviewer', agent: string]> = [
    [{ executor: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' } }, 'executor', 'antigravity'],
    [{ executor: 'claude --settings /tmp/x.json' }, 'executor', 'claude --settings /tmp/x.json'],
    // 不写执行者 = 默认 omp：omp 没装也要拒，不能换一个装了的 agent 启动。
    [undefined, 'executor', 'omp'],
  ];
  for (const [agentPolicy, kind, agent] of cases) {
    await assert.rejects(resolveRoleLaunch(roleConfig, orca, parse(v1Spec(agentPolicy)), kind, NO_TIMEOUT_MS), (err: unknown) => {
      assert.ok(err instanceof GovError, String(err));
      assert.equal(err.code, 'E_AGENT_NOT_INSTALLED');
      assert.ok(err.message.includes(`拒绝启动: ${agent}`), err.message);
      assert.ok(err.message.includes('已安装: claude, codex, opencode'), err.message);
      return true;
    });
  }
});

test('resolveRoleLaunch：名单查询失败 → 原错误上抛，不当作已安装', async () => {
  const orca = new CatalogOrca();
  orca.failAgentInstalled = new Error('Orca runtime 未就绪');
  await assert.rejects(resolveRoleLaunch(roleConfig, orca, parse(v1Spec(undefined)), 'executor', NO_TIMEOUT_MS), /Orca runtime 未就绪/);
});

test('resolveRoleLaunch：名单查询挂起 → 到时限抛 E_ORCA_CALL_FAILED，写明是安装名单查询超时，不算结果不确定', async () => {
  const orca = new CatalogOrca();
  orca.hang = true;
  let threw: unknown;
  try {
    await resolveRoleLaunch(roleConfig, orca, parse(v1Spec(undefined)), 'executor', 20);
  } catch (err) {
    threw = err;
  }
  assert.ok(threw instanceof GovError, `应抛 GovError，实际: ${String(threw)}`);
  assert.equal(threw.code, 'E_ORCA_CALL_FAILED');
  assert.ok(threw.message.includes('安装名单查询超时'), threw.message);
  assert.equal(isUncertainOutcome(threw), false, '查询只读，超时后什么都没发生，不能按结果不确定分诊');
});
