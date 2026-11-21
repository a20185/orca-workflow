/**
 * P1.1 TaskSpec v2 单测：三分型合法解析、逐类拒绝矩阵（未知字段/错误类型/
 * 缺失必填、engineering riskLevel、stageChannels 引用、runRoot/artifactRoot
 * 资源语义）、v1→v2 读取分支（v1 逐字保持、不做 riskLevel 推断）与 v2 规范化。
 */
import { strict as assert } from 'node:assert';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import type { GovConfig } from '../../../src/config.ts';
import { GovError, type GovErrorCode } from '../../../src/domain/errors.ts';
import { normalizeTaskSpec, parseTaskSpec } from '../../../src/domain/task-spec.ts';
import {
  asEngineeringSpec,
  asRunOrientedSpec,
  parseTaskSpecAny,
  parseWorkflowSpec,
  workTypeOf,
} from '../../../src/domain/workflow-spec.ts';

const config: GovConfig = {
  schemaVersion: 1,
  repos: [{ repoId: 'demo', hostPath: '/srv/repos/demo', targets: ['main', 'feat-x'] }],
  archiveRoot: '/tmp/gov-unit-wfs-archive',
  channels: [
    { channelId: 'chan-a', settingsPath: '/srv/gov/channels/chan-a.settings.json' },
    { channelId: 'chan-b', settingsPath: '/srv/gov/channels/chan-b.settings.json' },
  ],
};

const noChannelConfig: GovConfig = { ...config, channels: undefined };

const RUN_ROOT = join(tmpdir(), 'gov-wfs-run-1');
const ARTIFACT_ROOT = '/srv/delivery/gt-wfs-1';

function engineeringV2(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId: 'gt-v2-eng',
    problem: '修复评审并发下的状态漂移',
    inScope: ['src/reviews/'],
    outOfScope: ['docs/'],
    nonGoals: ['不更换评审模型'],
    workType: 'engineering',
    complexity: 'medium',
    stageChannels: { implement: 'chan-a', review: 'chan-b' },
    riskLevel: 'high',
    ownedPaths: ['src/reviews/lock.ts'],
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
    taskId: 'gt-v2-res',
    problem: '调研多模型路由的业界实践',
    inScope: ['模型路由策略'],
    outOfScope: ['本仓实现'],
    nonGoals: ['不落地代码'],
    workType: 'research',
    complexity: 'simple',
    stageChannels: { collect: 'chan-a' },
    sourceScope: ['官方文档与设计文档', '已发表的行业实践'],
    runRoot: RUN_ROOT,
    artifactRoot: ARTIFACT_ROOT,
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxSources: 30, maxSourceBytes: 50_000_000, maxWallSeconds: 7_200 },
    ...overrides,
  };
}

function experimentV2(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId: 'gt-v2-exp',
    problem: '对照验证提示词深度对交付质量的影响',
    inScope: ['src/prompts/'],
    outOfScope: ['docs/'],
    nonGoals: ['不更换基线实现'],
    workType: 'experiment',
    complexity: 'complex',
    stageChannels: { run: 'chan-b', analyze: 'chan-a' },
    baseline: 'main 分支当前提示词（无深度分层）',
    metrics: ['验收测试通过数', '人工盲评认可率'],
    runRoot: RUN_ROOT,
    artifactRoot: ARTIFACT_ROOT,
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

function expectCode(code: GovErrorCode, fn: () => unknown): GovError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof GovError, `应抛 GovError，实际抛出: ${String(err)}`);
    assert.equal(err.code, code);
    return err;
  }
  assert.fail(`应抛 GovError(${code})，但调用成功`);
}

// ---------------------------------------------------------------------------
// 合法解析
// ---------------------------------------------------------------------------

test('v2 engineering 合法解析：riskLevel 显式提供', () => {
  const spec = parseWorkflowSpec(engineeringV2(), config);
  assert.equal(spec.workType, 'engineering');
  assert.ok(spec.workType === 'engineering');
  assert.equal(spec.riskLevel, 'high');
  assert.equal(spec.complexity, 'medium');
  assert.equal(spec.stageChannels['review'], 'chan-b');
});

test('v2 research 合法解析：来源范围 + runRoot/artifactRoot', () => {
  const spec = parseWorkflowSpec(researchV2(), config);
  assert.ok(spec.workType === 'research');
  assert.equal(spec.sourceScope.length, 2);
  assert.equal(spec.budget.maxSources, 30);
  assert.ok(!('riskLevel' in spec) || (spec as { riskLevel?: unknown }).riskLevel === undefined);
});

test('v2 experiment 合法解析：基线 + 指标 + 双层时间预算', () => {
  const spec = parseWorkflowSpec(experimentV2(), config);
  assert.ok(spec.workType === 'experiment');
  assert.equal(spec.baseline.length > 0, true);
  assert.equal(spec.metrics.length, 2);
  assert.equal(spec.budget.maxRunSeconds, 1_800);
  assert.equal(spec.budget.maxWallSeconds, 86_400);
});

test('stageChannels 允许为空对象（不引用任何通道）', () => {
  parseWorkflowSpec(engineeringV2({ stageChannels: {} }), config);
  parseWorkflowSpec(researchV2({ stageChannels: {} }), noChannelConfig);
});

// ---------------------------------------------------------------------------
// 未知字段 / 错误类型（任意类型均拒）
// ---------------------------------------------------------------------------

test('v2 未知字段被拒：顶层 / budget / agentPolicy / 工程字段混入非工程分型', () => {
  const cases: Array<Record<string, unknown>> = [
    { ...researchV2(), extra: 'x' },
    { ...experimentV2(), model: 'gpt-9' },
    researchV2({ budget: { maxSources: 5, maxSourceBytes: 1024, maxWallSeconds: 600, extra: 1 } }),
    researchV2({ agentPolicy: { executor: 'opencode', reviewer: 'claude', apiKey: 'sk-...' } }),
    // 工程字段不得混入非工程分型（不得携带工程基线）。
    researchV2({ baseCommitId: '1f'.repeat(20) }),
    researchV2({ target: { kind: 'top-level', bookmark: 'main' } }),
    researchV2({ repoId: 'demo' }),
    researchV2({ ownedPaths: ['src/a'] }),
    experimentV2({ bookmark: 'main' }),
    // riskLevel 只属 v2 engineering。
    researchV2({ riskLevel: 'low' }),
    experimentV2({ riskLevel: 'high' }),
  ];
  for (const spec of cases) {
    expectCode('E_SPEC_INVALID', () => parseWorkflowSpec(spec, config));
  }
});

test('v2 错误类型被拒：workType/complexity/stageChannels/预算/路径', () => {
  const cases: Array<Record<string, unknown>> = [
    engineeringV2({ workType: 'spec-review' }),
    engineeringV2({ complexity: 'trivial' }),
    engineeringV2({ complexity: 3 }),
    engineeringV2({ stageChannels: 'chan-a' }),
    engineeringV2({ stageChannels: { implement: 7 } }),
    engineeringV2({ budget: { maxReviewRounds: '3', maxWallSeconds: 3600, maxEvidenceBytes: 1024 } }),
    researchV2({ sourceScope: '官方文档' }),
    experimentV2({ metrics: [] }),
    researchV2({ runRoot: 42 }),
    researchV2({ artifactRoot: '' }),
  ];
  for (const spec of cases) {
    expectCode('E_SPEC_INVALID', () => parseWorkflowSpec(spec, config));
  }
});

// ---------------------------------------------------------------------------
// 按类型缺失必填：来源范围（研究）/ 基线与指标（实验）/ 预算字段
// ---------------------------------------------------------------------------

test('research 缺来源范围被拒（E_SPEC_INVALID）', () => {
  const spec = researchV2();
  delete (spec as Record<string, unknown>)['sourceScope'];
  expectCode('E_SPEC_INVALID', () => parseWorkflowSpec(spec, config));
});

test('experiment 缺基线或缺指标被拒（E_SPEC_INVALID）', () => {
  const noBaseline = experimentV2();
  delete (noBaseline as Record<string, unknown>)['baseline'];
  expectCode('E_SPEC_INVALID', () => parseWorkflowSpec(noBaseline, config));

  const noMetrics = experimentV2();
  delete (noMetrics as Record<string, unknown>)['metrics'];
  expectCode('E_SPEC_INVALID', () => parseWorkflowSpec(noMetrics, config));
});

test('按类型预算字段必填：缺任一字段或低于下界均拒', () => {
  const noMaxSources = researchV2();
  delete ((noMaxSources as { budget: Record<string, unknown> }).budget)['maxSources'];
  expectCode('E_SPEC_INVALID', () => parseWorkflowSpec(noMaxSources, config));
  expectCode('E_SPEC_INVALID', () =>
    parseWorkflowSpec(researchV2({ budget: { maxSources: 0, maxSourceBytes: 1024, maxWallSeconds: 600 } }), config),
  );

  const noMaxRunSeconds = experimentV2();
  delete ((noMaxRunSeconds as { budget: Record<string, unknown> }).budget)['maxRunSeconds'];
  expectCode('E_SPEC_INVALID', () => parseWorkflowSpec(noMaxRunSeconds, config));
  const noMaxWall = experimentV2();
  delete ((noMaxWall as { budget: Record<string, unknown> }).budget)['maxWallSeconds'];
  expectCode('E_SPEC_INVALID', () => parseWorkflowSpec(noMaxWall, config));
  expectCode('E_SPEC_INVALID', () =>
    parseWorkflowSpec(
      experimentV2({ budget: { maxRuns: 2, maxConcurrentRuns: 0, maxRunSeconds: 60, maxWallSeconds: 60, maxEvidenceBytes: 1024 } }),
      config,
    ),
  );

  expectCode('E_SPEC_INVALID', () =>
    parseWorkflowSpec(engineeringV2({ budget: { maxReviewRounds: 1, maxWallSeconds: 59, maxEvidenceBytes: 1024 } }), config),
  );
});

test('engineering 不新增预算字段：v1 形状之外的字段被拒', () => {
  expectCode('E_SPEC_INVALID', () =>
    parseWorkflowSpec(
      engineeringV2({ budget: { maxReviewRounds: 1, maxWallSeconds: 60, maxEvidenceBytes: 1024, maxRuns: 2 } }),
      config,
    ),
  );
});

// ---------------------------------------------------------------------------
// riskLevel：v2 engineering 必填且枚举受限
// ---------------------------------------------------------------------------

test('v2 engineering 缺失 riskLevel 被拒（E_RISK_LEVEL_INVALID，不凭空推断）', () => {
  const spec = engineeringV2();
  delete (spec as Record<string, unknown>)['riskLevel'];
  expectCode('E_RISK_LEVEL_INVALID', () => parseWorkflowSpec(spec, config));
});

test('v2 engineering 未知 riskLevel 被拒（E_RISK_LEVEL_INVALID）', () => {
  expectCode('E_RISK_LEVEL_INVALID', () => parseWorkflowSpec(engineeringV2({ riskLevel: 'ultra' }), config));
  expectCode('E_RISK_LEVEL_INVALID', () => parseWorkflowSpec(engineeringV2({ riskLevel: '' }), config));
});

test('riskLevel 三个合法值均可通过', () => {
  for (const level of ['low', 'medium', 'high'] as const) {
    const spec = parseWorkflowSpec(engineeringV2({ riskLevel: level }), config);
    assert.ok(spec.workType === 'engineering');
    assert.equal(spec.riskLevel, level);
  }
});

// ---------------------------------------------------------------------------
// stageChannels：引用与凭据
// ---------------------------------------------------------------------------

test('stageChannels 引用未配置通道被拒（E_CHANNEL_NOT_CONFIGURED）', () => {
  expectCode('E_CHANNEL_NOT_CONFIGURED', () =>
    parseWorkflowSpec(researchV2({ stageChannels: { collect: 'chan-z' } }), config),
  );
  expectCode('E_CHANNEL_NOT_CONFIGURED', () =>
    parseWorkflowSpec(researchV2({ stageChannels: { collect: 'chan-a' } }), noChannelConfig),
  );
});

test('stageChannels 携带路径/URL/凭据形态被拒（E_CHANNEL_NOT_CONFIGURED）', () => {
  for (const bad of ['/root/.config/settings.json', 'file:///srv/x.json', 'sk-live-abc123', 'chan-a;rm -rf /']) {
    expectCode('E_CHANNEL_NOT_CONFIGURED', () =>
      parseWorkflowSpec(researchV2({ stageChannels: { collect: bad } }), config),
    );
  }
  // 阶段名同样只接受通道引用形状。
  expectCode('E_CHANNEL_NOT_CONFIGURED', () =>
    parseWorkflowSpec(researchV2({ stageChannels: { '/etc/passwd': 'chan-a' } }), config),
  );
});

// ---------------------------------------------------------------------------
// runRoot / artifactRoot 资源语义
// ---------------------------------------------------------------------------

test('runRoot 不在系统临时区被拒（E_PATH_OUT_OF_SCOPE）', () => {
  expectCode('E_PATH_OUT_OF_SCOPE', () =>
    parseWorkflowSpec(researchV2({ runRoot: '/srv/persistent/run' }), config),
  );
});

test('runRoot 等于临时区根本身被拒（codex-loop iter1 BLOCKING）', () => {
  // 「在前缀内或等于前缀」都放行的旧口径会把整个临时区交给认领回滚/终态
  // 清理的 rmSync。resolve(tmpdir()) 是根的字面拼写（等于根即拒）；/tmp 在
  // iter3 单一根口径下因「根外」同样拒（本机 TMPDIR 非 /tmp 时）。
  expectCode('E_PATH_OUT_OF_SCOPE', () => parseWorkflowSpec(researchV2({ runRoot: '/tmp' }), config));
  expectCode('E_PATH_OUT_OF_SCOPE', () =>
    parseWorkflowSpec(researchV2({ runRoot: resolve(tmpdir()) }), config),
  );
  expectCode('E_PATH_OUT_OF_SCOPE', () =>
    parseWorkflowSpec(experimentV2({ runRoot: '/tmp' }), config),
  );
  // 临时区下的子目录照常放行（RUN_ROOT 即 tmpdir() 下子目录）。
  parseWorkflowSpec(researchV2({ runRoot: join(tmpdir(), 'gov-ok-sub') }), config);
});

test('临时区根单一来源：TMPDIR=/tmp/shared 时 /tmp 前缀不再放行（codex-loop iter3 BLOCKING）', () => {
  // 口径（iter3 定案，废止 iter2 的多前缀任一匹配）：放行根只有 TMPDIR 声明
  // 的那一个目录（+realpath 拼写归一）。iter2 集合 {/tmp/shared, /tmp} 曾让
  // /tmp/gov-run-1（在 /tmp 下但在真实临时区 TMPDIR 之外）经 /tmp 前缀获准
  // 进入三处删除守卫。
  const prevTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = '/tmp/shared';
  try {
    // TMPDIR 根本身：拒（等于根，rmSync 即删整个临时区——iter1 主案保持）。
    expectCode('E_PATH_OUT_OF_SCOPE', () =>
      parseWorkflowSpec(researchV2({ runRoot: '/tmp/shared' }), config),
    );
    expectCode('E_PATH_OUT_OF_SCOPE', () =>
      parseWorkflowSpec(experimentV2({ runRoot: '/tmp/shared' }), config),
    );
    // 另一根拼写 /tmp：不在 TMPDIR 之下，同样拒。
    expectCode('E_PATH_OUT_OF_SCOPE', () => parseWorkflowSpec(researchV2({ runRoot: '/tmp' }), config));
    // 在 /tmp 下但在真实临时区（TMPDIR）之外：拒——iter3 主案。
    expectCode('E_PATH_OUT_OF_SCOPE', () =>
      parseWorkflowSpec(researchV2({ runRoot: '/tmp/gov-run-1' }), config),
    );
    expectCode('E_PATH_OUT_OF_SCOPE', () =>
      parseWorkflowSpec(experimentV2({ runRoot: '/tmp/gov-run-1' }), config),
    );
    // TMPDIR 下的真子目录照常放行。
    parseWorkflowSpec(researchV2({ runRoot: '/tmp/shared/gov-run-1' }), config);
  } finally {
    if (prevTmpdir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = prevTmpdir;
    }
  }
});

test('TMPDIR 深层嵌套：祖先目录不是临时区根，不放行（codex-loop iter3）', () => {
  // TMPDIR=/tmp/shared/nested 时，旧口径前缀集 {/tmp/shared/nested, /tmp/shared,
  // /tmp} 互相嵌套——单一根口径下 /tmp/shared 与 /tmp 都是根外路径，一律拒。
  const prevTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = '/tmp/shared/nested';
  try {
    expectCode('E_PATH_OUT_OF_SCOPE', () =>
      parseWorkflowSpec(researchV2({ runRoot: '/tmp/shared' }), config),
    );
    expectCode('E_PATH_OUT_OF_SCOPE', () => parseWorkflowSpec(researchV2({ runRoot: '/tmp' }), config));
    // 根下真子目录放行。
    parseWorkflowSpec(researchV2({ runRoot: '/tmp/shared/nested/gov-run-1' }), config);
  } finally {
    if (prevTmpdir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = prevTmpdir;
    }
  }
});

test('artifactRoot 位于系统临时区被拒（E_PATH_OUT_OF_SCOPE）', () => {
  expectCode('E_PATH_OUT_OF_SCOPE', () =>
    parseWorkflowSpec(researchV2({ artifactRoot: join(tmpdir(), 'delivery') }), config),
  );
});

test('runRoot 与 artifactRoot 相同或嵌套被拒（E_PATH_OUT_OF_SCOPE）', () => {
  expectCode('E_PATH_OUT_OF_SCOPE', () =>
    parseWorkflowSpec(researchV2({ artifactRoot: RUN_ROOT }), config),
  );
  expectCode('E_PATH_OUT_OF_SCOPE', () =>
    parseWorkflowSpec(researchV2({ artifactRoot: `${RUN_ROOT}/out` }), config),
  );
  expectCode('E_PATH_OUT_OF_SCOPE', () =>
    parseWorkflowSpec(researchV2({ runRoot: `${ARTIFACT_ROOT}/run` }), config),
  );
});

test('runRoot/artifactRoot 非规范绝对路径被拒', () => {
  expectCode('E_SPEC_INVALID', () => parseWorkflowSpec(researchV2({ runRoot: 'relative/run' }), config));
  expectCode('E_PATH_OUT_OF_SCOPE', () =>
    parseWorkflowSpec(researchV2({ artifactRoot: '/srv/a/../b' }), config),
  );
  expectCode('E_PATH_OUT_OF_SCOPE', () => parseWorkflowSpec(researchV2({ artifactRoot: '/srv/x/' }), config));
  // 根路径先被 schema 长度下界拒绝（min(2)），走 E_SPEC_INVALID。
  expectCode('E_SPEC_INVALID', () => parseWorkflowSpec(researchV2({ artifactRoot: '/' }), config));
});

// ---------------------------------------------------------------------------
// v1→v2 读取分支（迁移）
// ---------------------------------------------------------------------------

function validV1(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    taskId: 'gt-v1-0001',
    problem: '修复并发认领时的死锁',
    inScope: ['src/queue/'],
    outOfScope: ['docs/'],
    nonGoals: ['不更换数据库'],
    ownedPaths: ['src/queue/claim.ts'],
    repoId: 'demo',
    target: { kind: 'top-level', bookmark: 'main' },
    baseCommitId: '1f'.repeat(20),
    acceptanceCriteria: [
      { type: 'manual', criterionId: 'ac-manual', config: { description: '人工复核' } },
    ],
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxReviewRounds: 3, maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 },
  };
}

test('v1 解析逐字保持：parseTaskSpec 拒绝 v2 载荷，v1 继续按工程语义处理', () => {
  const v1 = parseTaskSpec(validV1(), config);
  assert.equal(v1.schemaVersion, 1);
  expectCode('E_SPEC_INVALID', () => parseTaskSpec(researchV2(), config));

  const any = parseTaskSpecAny(validV1(), config);
  assert.equal(any.schemaVersion, 1);
  assert.equal(workTypeOf(any), 'engineering');
});

test('读取分支不推断 v1 的 riskLevel/complexity/stageChannels', () => {
  const v1 = parseTaskSpecAny(validV1(), config);
  const eng = asEngineeringSpec(v1);
  assert.ok(!('riskLevel' in eng));
  assert.ok(!('complexity' in eng));
  assert.ok(!('stageChannels' in eng));
});

test('v2 engineering 投影为 v1 形状（工程管线零改动复用）', () => {
  const eng = parseTaskSpecAny(engineeringV2(), config);
  assert.equal(workTypeOf(eng), 'engineering');
  const view = asEngineeringSpec(eng);
  assert.equal(view.schemaVersion, 1);
  assert.equal(view.taskId, 'gt-v2-eng');
  assert.equal(view.baseCommitId, '1f'.repeat(20));
  assert.deepEqual([...view.ownedPaths], ['src/reviews/lock.ts']);
  assert.deepEqual(view.budget, { maxReviewRounds: 3, maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 });
});

test('asEngineeringSpec/asRunOrientedSpec 对不合分型明确拒绝（E_REQUEST_INVALID）', () => {
  const research = parseTaskSpecAny(researchV2(), config);
  expectCode('E_REQUEST_INVALID', () => asEngineeringSpec(research));
  const v1 = parseTaskSpecAny(validV1(), config);
  expectCode('E_REQUEST_INVALID', () => asRunOrientedSpec(v1));
  const run = asRunOrientedSpec(research);
  assert.equal(run.workType, 'research');
});

test('parseTaskSpecAny：未知 schemaVersion 与非对象输入被拒', () => {
  expectCode('E_SPEC_INVALID', () => parseTaskSpecAny({ ...researchV2(), schemaVersion: 3 }, config));
  expectCode('E_SPEC_INVALID', () => parseTaskSpecAny('not-an-object', config));
  expectCode('E_SPEC_INVALID', () => parseTaskSpecAny({}, config));
});

// ---------------------------------------------------------------------------
// v2 规范化
// ---------------------------------------------------------------------------

function reverseKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(reverseKeysDeep);
  }
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).reverse()) {
      out[key] = reverseKeysDeep(source[key]);
    }
    return out;
  }
  return value;
}

test('v2 specHash 确定性：同内容不同键序得到相同哈希；内容变化敏感', () => {
  const a = normalizeTaskSpec(parseWorkflowSpec(experimentV2(), config));
  const b = normalizeTaskSpec(parseWorkflowSpec(reverseKeysDeep(experimentV2()) as Record<string, unknown>, config));
  assert.match(a.specHash, /^[0-9a-f]{64}$/);
  assert.equal(a.specHash, b.specHash);
  const c = normalizeTaskSpec(parseWorkflowSpec(experimentV2({ problem: '另一个问题' }), config));
  assert.notEqual(a.specHash, c.specHash);
});
