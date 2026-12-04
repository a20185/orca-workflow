/**
 * 任务书角色的启动命令（command）在登记时的校验：
 * - 字段：写了 command 可以登记，解析结果原样保留；command 不能和 model、effort 并存；
 *   这时 agent 只能写 claude；command 不能是空的或只有空白，也不能含换行；
 * - 和通道冲突：角色对应阶段声明了通道时，角色不能再写 command（E_ROLE_CHANNEL_CONFLICT）；
 * - 研究和实验任务不接命令路线（E_SPEC_INVALID）；
 * - 四种拒绝用的都是已有的错误码，没有新增；不写 command 的角色，规则和此前一样。
 * 证据里的例子：design.md 第 1、2 节。
 */
import { strict as assert } from 'node:assert';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { GovConfig } from '../../../src/config.ts';
import { GovError, type GovErrorCode } from '../../../src/domain/errors.ts';
import { normalizeAgentRole, parseTaskSpec } from '../../../src/domain/task-spec.ts';
import { assertAgentRoleUsableInSpec, parseTaskSpecAny } from '../../../src/domain/workflow-spec.ts';

const config: GovConfig = {
  schemaVersion: 1,
  repos: [{ repoId: 'demo', hostPath: '/srv/repos/demo', targets: ['main', 'feat-x'] }],
  archiveRoot: '/tmp/gov-unit-spec-archive',
  channels: [
    { channelId: 'chan-a', settingsPath: '/srv/gov/channels/chan-a.settings.json' },
    { channelId: 'chan-b', settingsPath: '/srv/gov/channels/chan-b.settings.json' },
  ],
};

const COMMAND = 'cglm --model glm-5.4 --effort low';

function validSpec(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    taskId: 'gt-0001',
    problem: '修复并发认领时的死锁',
    inScope: ['src/queue/', 'src/claim/'],
    outOfScope: ['docs/'],
    nonGoals: ['不更换数据库'],
    ownedPaths: ['src/queue/claim.ts'],
    repoId: 'demo',
    target: { kind: 'top-level', bookmark: 'main' },
    baseCommitId: '1f'.repeat(20),
    acceptanceCriteria: [
      {
        type: 'command',
        criterionId: 'ac-cmd',
        config: { command: ['pnpm', 'test'], cwd: 'review-workspace', expectedExit: 0 },
      },
    ],
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxReviewRounds: 3, maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 },
  };
}

function engineeringV2(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId: 'gt-v2-eng-command',
    problem: '给角色写启动命令的工程任务',
    inScope: ['src/a'],
    outOfScope: ['docs/'],
    nonGoals: ['不做别的'],
    workType: 'engineering',
    complexity: 'simple',
    stageChannels: {},
    riskLevel: 'low',
    ownedPaths: ['src/a'],
    repoId: 'demo',
    target: { kind: 'top-level', bookmark: 'main' },
    baseCommitId: '1f'.repeat(20),
    acceptanceCriteria: [
      {
        type: 'command',
        criterionId: 'ac-cmd',
        config: { command: ['pnpm', 'test'], cwd: 'review-workspace', expectedExit: 0 },
      },
    ],
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxReviewRounds: 3, maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 },
    ...overrides,
  };
}

function researchV2(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId: 'gt-v2-res-command',
    problem: '调研模型路由的业界实践',
    inScope: ['模型路由策略'],
    outOfScope: ['本仓实现'],
    nonGoals: ['不改代码'],
    workType: 'research',
    complexity: 'simple',
    stageChannels: {},
    sourceScope: ['官方文档与设计文档'],
    runRoot: join(tmpdir(), 'gov-command-role-run'),
    artifactRoot: '/srv/delivery/gov-command-role',
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxSources: 30, maxSourceBytes: 50_000_000, maxWallSeconds: 7_200 },
    ...overrides,
  };
}

function experimentV2(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId: 'gt-v2-exp-command',
    problem: '对照验证提示词深度对交付质量的影响',
    inScope: ['src/prompts/'],
    outOfScope: ['docs/'],
    nonGoals: ['不更换基线实现'],
    workType: 'experiment',
    complexity: 'simple',
    stageChannels: {},
    baseline: 'main 分支当前提示词',
    metrics: ['验收测试通过数'],
    runRoot: join(tmpdir(), 'gov-command-role-run'),
    artifactRoot: '/srv/delivery/gov-command-role',
    agentPolicy: { executor: 'opencode', reviewer: 'codex' },
    budget: {
      maxRuns: 6,
      maxConcurrentRuns: 2,
      maxRunSeconds: 1_800,
      maxWallSeconds: 86_400,
      maxEvidenceBytes: 2_000_000,
    },
    ...overrides,
  };
}

function expectCode(code: GovErrorCode, fn: () => unknown, label = ''): GovError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof GovError, `${label}应抛 GovError，实际抛出: ${String(err)}`);
    assert.equal(err.code, code, `${label}${(err as GovError).message}`);
    return err;
  }
  assert.fail(`${label}应抛 GovError(${code})，但调用成功`);
}

const commandRole = { agent: 'claude', command: COMMAND };

test('写了 command 的角色可以登记，解析结果原样保留，不补别的键', () => {
  const reviewerRole = { agent: 'claude', command: 'ckim --model k3.1-pro --effort high' };
  const input = { ...validSpec(), agentPolicy: { executor: commandRole, reviewer: reviewerRole } };
  const spec = parseTaskSpec(input, config);
  assert.deepEqual(spec.agentPolicy, { executor: { agent: 'claude', command: COMMAND }, reviewer: reviewerRole });
  assert.deepEqual(Object.keys(spec.agentPolicy?.executor as object), ['agent', 'command'], '没有 model、effort 键');
  // 命令原样保留：gov 不解析、不改写、不裁剪。
  assert.equal(spec.agentPolicy?.executor.command, COMMAND);
  assert.deepEqual(parseTaskSpecAny(input, config), spec, '经统一入口登记是同一个结果');
});

test('normalizeAgentRole 把 command 带出来', () => {
  assert.deepEqual(normalizeAgentRole({ executor: commandRole }, 'executor'), { agent: 'claude', command: COMMAND });
  assert.deepEqual(normalizeAgentRole({ executor: { agent: 'omp', model: 'm', effort: 'max' } }, 'executor'), {
    agent: 'omp',
    model: 'm',
    effort: 'max',
  });
  assert.deepEqual(normalizeAgentRole(undefined, 'executor'), { agent: 'omp' }, '不写 command 的角色结果里没有这个键');
});

test('v2 engineering 任务书的角色也可以写 command', () => {
  const spec = parseTaskSpecAny(engineeringV2({ agentPolicy: { executor: commandRole } }), config);
  assert.ok(spec.schemaVersion === 2 && spec.workType === 'engineering');
  assert.deepEqual(spec.agentPolicy, { executor: commandRole });
});

test('command 和 model 不能同时写，command 和 effort 不能同时写（E_SPEC_INVALID）', () => {
  for (const [policy, needle] of [
    [{ executor: { agent: 'claude', command: COMMAND, model: 'glm-5.4' } }, '写了 command 就不能再写 model'],
    [{ executor: { agent: 'claude', command: COMMAND, effort: 'max' } }, '写了 command 就不能再写 effort'],
    [{ executor: { agent: 'claude', command: COMMAND, model: 'glm-5.4', effort: 'max' } }, '写了 command 就不能再写 model'],
    [{ reviewer: { agent: 'claude', command: COMMAND, effort: 'high' } }, '写了 command 就不能再写 effort'],
  ] as const) {
    const err = expectCode('E_SPEC_INVALID', () => parseTaskSpec({ ...validSpec(), agentPolicy: policy }, config));
    assert.ok(err.message.includes(needle), err.message);
    assert.ok(err.message.includes('agentPolicy.'), `应指向出错的字段: ${err.message}`);
  }
  // 两个都写了时两条都报出来。
  const both = expectCode(
    'E_SPEC_INVALID',
    () => parseTaskSpec({ ...validSpec(), agentPolicy: { executor: { agent: 'claude', command: COMMAND, effort: 'max' } } }, config),
  );
  assert.ok(both.message.includes('写了 command 就不能再写 effort'), both.message);
  assert.ok(!both.message.includes('effort 只有在给了 model'), `有 command 时不再报 effort 依赖 model: ${both.message}`);
});

test('写了 command 时 agent 只能写 claude（E_SPEC_INVALID）', () => {
  for (const agent of ['omp', 'codex', 'opencode', 'antigravity', 'Claude', 'claude ']) {
    const err = expectCode(
      'E_SPEC_INVALID',
      () => parseTaskSpec({ ...validSpec(), agentPolicy: { executor: { agent, command: COMMAND } } }, config),
    );
    assert.ok(err.message.includes('写了 command 时 agent 只能写 claude'), `${agent}: ${err.message}`);
  }
});

test('command 不能是空的或只有空白；只写 command 不写 agent 也拒', () => {
  for (const policy of [
    { executor: { agent: 'claude', command: '' } },
    { executor: { agent: 'claude', command: '   ' } },
    { executor: { agent: 'claude', command: '\t\n' } },
    { reviewer: { agent: 'claude', command: ' ' } },
  ]) {
    const err = expectCode('E_SPEC_INVALID', () => parseTaskSpec({ ...validSpec(), agentPolicy: policy }, config));
    assert.ok(err.message.includes('必须含非空白字符'), err.message);
  }
  const noAgent = expectCode('E_SPEC_INVALID', () => parseTaskSpec({ ...validSpec(), agentPolicy: { executor: { command: COMMAND } } }, config));
  assert.ok(noAgent.message.includes('agentPolicy.executor: '), noAgent.message);
});

test('command 含换行时登记就拒绝，执行者和评审者都一样', () => {
  // Orca 把命令敲进一个新开的登录 shell，换行等于按回车。只靠适配层拦的话，含换行的命令要到
  // 认领时建好工作区和容器之后才失败。
  for (const policy of [
    { executor: { agent: 'claude', command: 'cglm --model glm-5.4\nclaude --effort low' } },
    { executor: { agent: 'claude', command: 'cglm --model glm-5.4\r' } },
    { reviewer: { agent: 'claude', command: 'ckim\n' } },
  ]) {
    const err = expectCode('E_SPEC_INVALID', () => parseTaskSpec({ ...validSpec(), agentPolicy: policy }, config));
    assert.ok(err.message.includes('启动命令必须写成一行，不能含换行'), err.message);
  }
  // 首尾的空白、中间的多个空格不是换行，原样保留。
  const spaced = '  cglm   --model glm-5.4  ';
  const spec = parseTaskSpec({ ...validSpec(), agentPolicy: { executor: { agent: 'claude', command: spaced } } }, config);
  assert.deepEqual(spec.agentPolicy, { executor: { agent: 'claude', command: spaced } });
});

test('角色对应阶段声明了通道时，角色不能再写 command（E_ROLE_CHANNEL_CONFLICT）', () => {
  const executorChannel = expectCode(
    'E_ROLE_CHANNEL_CONFLICT',
    () => parseTaskSpecAny(engineeringV2({ stageChannels: { executor: 'chan-a' }, agentPolicy: { executor: commandRole } }), config),
  );
  assert.ok(executorChannel.message.includes('阶段 executor 声明了通道 chan-a'), executorChannel.message);
  assert.ok(executorChannel.message.includes('又写了 command'), executorChannel.message);
  assert.ok(executorChannel.message.includes('这里写的命令不起作用'), executorChannel.message);
  assert.ok(executorChannel.message.includes('删掉 executor 阶段的通道'), executorChannel.message);

  const reviewerChannel = expectCode(
    'E_ROLE_CHANNEL_CONFLICT',
    () =>
      parseTaskSpecAny(
        engineeringV2({ stageChannels: { reviewer: 'chan-b' }, agentPolicy: { reviewer: { agent: 'claude', command: 'ckim --model k3.1-pro' } } }),
        config,
      ),
  );
  assert.ok(reviewerChannel.message.includes('阶段 reviewer 声明了通道 chan-b'), reviewerChannel.message);
  assert.ok(reviewerChannel.message.includes('又写了 command'), reviewerChannel.message);

  // 另一个阶段的通道不影响这个角色：执行者阶段有通道、评审者写命令，可以登记。
  const otherStage = parseTaskSpecAny(
    engineeringV2({ stageChannels: { executor: 'chan-a' }, agentPolicy: { executor: 'opencode', reviewer: commandRole } }),
    config,
  );
  assert.deepEqual(otherStage.agentPolicy, { executor: 'opencode', reviewer: commandRole });
});

test('研究和实验任务书的角色不能写 command（E_SPEC_INVALID）', () => {
  for (const [specOf, name] of [
    [researchV2, '研究'],
    [experimentV2, '实验'],
  ] as const) {
    for (const [policy, role] of [
      [{ executor: commandRole }, '执行者'],
      [{ reviewer: commandRole }, '评审者'],
    ] as const) {
      const err = expectCode('E_SPEC_INVALID', () => parseTaskSpecAny(specOf({ agentPolicy: policy }), config), `${name}任务`);
      assert.ok(err.message.includes(`研究和实验任务还不支持给${role}指定启动命令`), `${name}: ${err.message}`);
      assert.ok(err.message.includes('去掉它，只写 agent'), err.message);
    }
  }
});

test('启动点的第二道防线用的是同一个函数：规则不一致的角色对象在启动点同样被拒', () => {
  const spec = parseTaskSpecAny(engineeringV2({ stageChannels: { executor: 'chan-a' } }), config);
  // 绕过解析阶段，直接把写了 command 的角色对象交给启动点复查：通道并存被拒。
  const tampered = { ...spec, agentPolicy: { executor: commandRole } };
  assert.throws(
    () => assertAgentRoleUsableInSpec(tampered, 'executor'),
    (err: unknown) => err instanceof GovError && err.code === 'E_ROLE_CHANNEL_CONFLICT',
  );
  const research = parseTaskSpecAny(researchV2(), config);
  assert.throws(
    () => assertAgentRoleUsableInSpec({ ...research, agentPolicy: { executor: commandRole } }, 'executor'),
    (err: unknown) => err instanceof GovError && err.code === 'E_SPEC_INVALID',
  );
});

test('不写 command 的任务书，解析结果里没有 command 键', () => {
  const legacy = parseTaskSpec(validSpec(), config);
  assert.deepEqual(legacy.agentPolicy, { executor: 'opencode', reviewer: 'claude' });
  const object = parseTaskSpec(
    { ...validSpec(), agentPolicy: { executor: { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4', effort: 'max' } } },
    config,
  );
  assert.deepEqual(object.agentPolicy, { executor: { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4', effort: 'max' } });
  assert.equal(Object.hasOwn(object.agentPolicy?.executor as object, 'command'), false);
});
