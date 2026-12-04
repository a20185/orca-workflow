import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { GovConfig } from '../../../src/config.ts';
import { GovError, type GovErrorCode } from '../../../src/domain/errors.ts';
import { normalizeAgentRole, normalizeTaskSpec, parseTaskSpec } from '../../../src/domain/task-spec.ts';
import { parseTaskSpecAny } from '../../../src/domain/workflow-spec.ts';

const config: GovConfig = {
  schemaVersion: 1,
  repos: [{ repoId: 'demo', hostPath: '/srv/repos/demo', targets: ['main', 'feat-x'] }],
  archiveRoot: '/tmp/gov-unit-spec-archive',
};

function validCriteria(): Array<Record<string, unknown>> {
  return [
    {
      type: 'command',
      criterionId: 'ac-cmd',
      config: { command: ['pnpm', 'test'], cwd: 'review-workspace', expectedExit: 0 },
    },
    {
      type: 'artifact',
      criterionId: 'ac-artifact',
      config: { path: 'out/report.md', minBytes: 1, maxBytes: 1_048_576 },
    },
    {
      type: 'manual',
      criterionId: 'ac-manual',
      config: { description: '人工复核认领日志' },
    },
  ];
}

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
    acceptanceCriteria: validCriteria(),
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxReviewRounds: 3, maxWallSeconds: 3600, maxEvidenceBytes: 1_048_576 },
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

test('合法任务书通过解析', () => {
  const spec = parseTaskSpec(validSpec(), config);
  assert.equal(spec.taskId, 'gt-0001');
  assert.equal(spec.target.kind, 'top-level');
  assert.equal(spec.acceptanceCriteria.length, 3);
});

test('未知字段被拒：顶层 / target / budget / agentPolicy / criterion config', () => {
  const criteria = validCriteria();
  const badCriterion = {
    ...criteria[0]!,
    config: { ...(criteria[0]!.config as Record<string, unknown>), extra: true },
  };
  const cases: Array<Record<string, unknown>> = [
    { ...validSpec(), extra: 'x' },
    { ...validSpec(), target: { kind: 'top-level', bookmark: 'main', extra: 1 } },
    { ...validSpec(), budget: { maxReviewRounds: 3, maxWallSeconds: 3600, maxEvidenceBytes: 1024, extra: 1 } },
    { ...validSpec(), agentPolicy: { executor: 'opencode', reviewer: 'claude', extra: 1 } },
    { ...validSpec(), acceptanceCriteria: [badCriterion, ...criteria.slice(1)] },
  ];
  for (const spec of cases) {
    expectCode('E_SPEC_INVALID', () => parseTaskSpec(spec, config));
  }
});

test('空 ownedPaths 与空 acceptanceCriteria 被拒', () => {
  expectCode('E_SPEC_INVALID', () => parseTaskSpec({ ...validSpec(), ownedPaths: [] }, config));
  expectCode('E_SPEC_INVALID', () => parseTaskSpec({ ...validSpec(), acceptanceCriteria: [] }, config));
});

test('ownedPaths 中的绝对路径被拒（E_PATH_OUT_OF_SCOPE）', () => {
  expectCode('E_PATH_OUT_OF_SCOPE', () =>
    parseTaskSpec({ ...validSpec(), ownedPaths: ['/etc/passwd'] }, config),
  );
});

test('ownedPaths 中的 .. 段、空段被拒（E_PATH_OUT_OF_SCOPE）', () => {
  for (const bad of ['../outside.ts', 'src/../lib/x.ts', 'src//x.ts', 'src/']) {
    expectCode('E_PATH_OUT_OF_SCOPE', () => parseTaskSpec({ ...validSpec(), ownedPaths: [bad] }, config));
  }
});

test('ownedPaths 正常仓库相对路径通过，含子目录与 . 段', () => {
  const spec = parseTaskSpec({ ...validSpec(), ownedPaths: ['src/a.ts', 'docs/sub/b.md', './local.md'] }, config);
  assert.equal(spec.ownedPaths.length, 3);
});

test('artifact 验收标准的绝对 path 被拒（E_PATH_OUT_OF_SCOPE）', () => {
  const criteria = validCriteria();
  const bad = {
    ...criteria[1]!,
    config: { ...(criteria[1]!.config as Record<string, unknown>), path: '/tmp/leak.txt' },
  };
  expectCode('E_PATH_OUT_OF_SCOPE', () =>
    parseTaskSpec({ ...validSpec(), acceptanceCriteria: [criteria[0]!, bad] }, config),
  );
});

test('repoId 未在 GovConfig.repos 配置被拒（E_REPO_NOT_CONFIGURED）', () => {
  expectCode('E_REPO_NOT_CONFIGURED', () =>
    parseTaskSpec({ ...validSpec(), repoId: 'not-configured' }, config),
  );
});

test('top-level 目标缺 bookmark 被拒（判别联合结构错误）', () => {
  expectCode('E_SPEC_INVALID', () =>
    parseTaskSpec({ ...validSpec(), target: { kind: 'top-level' } }, config),
  );
});

test('top-level 目标出现 parentClaimId 即拒', () => {
  expectCode('E_SPEC_INVALID', () =>
    parseTaskSpec(
      { ...validSpec(), target: { kind: 'top-level', bookmark: 'main', parentClaimId: 'gt-0002' } },
      config,
    ),
  );
});

test('top-level bookmark 不在 repo.targets 被拒（E_TARGET_INVALID）', () => {
  expectCode('E_TARGET_INVALID', () =>
    parseTaskSpec({ ...validSpec(), target: { kind: 'top-level', bookmark: 'unknown-branch' } }, config),
  );
});

test('top-level bookmark 命中 repo.targets 通过', () => {
  const spec = parseTaskSpec({ ...validSpec(), target: { kind: 'top-level', bookmark: 'feat-x' } }, config);
  assert.ok(spec.target.kind === 'top-level');
  assert.equal(spec.target.bookmark, 'feat-x');
});

test('parent-claim 缺 parentClaimId、带 bookmark、前缀不符均被拒', () => {
  expectCode('E_SPEC_INVALID', () =>
    parseTaskSpec({ ...validSpec(), target: { kind: 'parent-claim' } }, config),
  );
  expectCode('E_SPEC_INVALID', () =>
    parseTaskSpec(
      { ...validSpec(), target: { kind: 'parent-claim', parentClaimId: 'gt-0002', bookmark: 'main' } },
      config,
    ),
  );
  expectCode('E_SPEC_INVALID', () =>
    parseTaskSpec({ ...validSpec(), target: { kind: 'parent-claim', parentClaimId: 'gc-0042' } }, config),
  );
});

test('parent-claim 携带 gt- 前缀 parentClaimId 通过', () => {
  const spec = parseTaskSpec(
    { ...validSpec(), target: { kind: 'parent-claim', parentClaimId: 'gt-0042' } },
    config,
  );
  assert.ok(spec.target.kind === 'parent-claim');
  assert.equal(spec.target.parentClaimId, 'gt-0042');
});

test('criterionId 重复被拒（E_CRITERIA_INVALID）', () => {
  const criteria = validCriteria();
  const dup = { ...criteria[2]!, criterionId: 'ac-cmd' };
  expectCode('E_CRITERIA_INVALID', () =>
    parseTaskSpec({ ...validSpec(), acceptanceCriteria: [criteria[0]!, dup] }, config),
  );
});

test('budget 下界：恰好达标通过，差 1 或非整数被拒', () => {
  parseTaskSpec(
    {
      ...validSpec(),
      budget: { maxReviewRounds: 1, maxWallSeconds: 60, maxEvidenceBytes: 1024 },
    },
    config,
  );
  for (const budget of [
    { maxReviewRounds: 0, maxWallSeconds: 60, maxEvidenceBytes: 1024 },
    { maxReviewRounds: 1, maxWallSeconds: 59, maxEvidenceBytes: 1024 },
    { maxReviewRounds: 1, maxWallSeconds: 60, maxEvidenceBytes: 1023 },
    { maxReviewRounds: 1.5, maxWallSeconds: 60, maxEvidenceBytes: 1024 },
  ]) {
    expectCode('E_SPEC_INVALID', () => parseTaskSpec({ ...validSpec(), budget }, config));
  }
});

test('taskId 与可选父级字段必须是 gt- 前缀；baseCommitId 须为 40/64 位 hex', () => {
  expectCode('E_SPEC_INVALID', () => parseTaskSpec({ ...validSpec(), taskId: 'task-1' }, config));
  expectCode('E_SPEC_INVALID', () =>
    parseTaskSpec({ ...validSpec(), parentTaskId: 'parent-1' }, config),
  );
  expectCode('E_SPEC_INVALID', () =>
    parseTaskSpec({ ...validSpec(), supersedesTaskId: 'old-1' }, config),
  );
  expectCode('E_SPEC_INVALID', () =>
    parseTaskSpec({ ...validSpec(), baseCommitId: 'zz'.repeat(20) }, config),
  );
  expectCode('E_SPEC_INVALID', () =>
    parseTaskSpec({ ...validSpec(), baseCommitId: '1f'.repeat(39) }, config),
  );

  const ok = parseTaskSpec(
    { ...validSpec(), parentTaskId: 'gt-0000', supersedesTaskId: 'gt-0009', baseCommitId: 'ab'.repeat(32) },
    config,
  );
  assert.equal(ok.parentTaskId, 'gt-0000');
});

test('agentPolicy 三种写法都能解析：字符串、对象、不写；解析结果原样保留写法', () => {
  // 字符串只有 agent 名：登记时不限制取值，也不查安装名单。
  for (const executor of ['opencode', 'claude', 'codex', 'omp', 'antigravity', 'any-agent']) {
    const spec = parseTaskSpec({ ...validSpec(), agentPolicy: { executor, reviewer: 'claude' } }, config);
    assert.equal(spec.agentPolicy?.executor, executor);
  }

  // 对象写法：agent 必填，model 与 effort 可选。
  const full = parseTaskSpec(
    {
      ...validSpec(),
      agentPolicy: {
        executor: { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4', effort: 'max' },
        reviewer: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' },
      },
    },
    config,
  );
  assert.deepEqual(full.agentPolicy, {
    executor: { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4', effort: 'max' },
    reviewer: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' },
  });
  const agentOnly = parseTaskSpec(
    { ...validSpec(), agentPolicy: { executor: { agent: 'omp' }, reviewer: { agent: 'claude' } } },
    config,
  );
  assert.deepEqual(agentOnly.agentPolicy, { executor: { agent: 'omp' }, reviewer: { agent: 'claude' } });
  assert.deepEqual(Object.keys(agentOnly.agentPolicy?.executor as object), ['agent'], '没给的 model/effort 不补键');
  const modelOnly = parseTaskSpec(
    { ...validSpec(), agentPolicy: { executor: { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4' } } },
    config,
  );
  assert.deepEqual(modelOnly.agentPolicy, { executor: { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4' } });

  // 不写：整个 agentPolicy 可以没有，也可以只写一半；解析结果里同样没有，不补默认值。
  const withoutPolicy: Record<string, unknown> = { ...validSpec() };
  delete withoutPolicy['agentPolicy'];
  const absent = parseTaskSpec(withoutPolicy, config);
  assert.equal(Object.hasOwn(absent, 'agentPolicy'), false, '不写 agentPolicy 时解析结果不带这个键');
  const half = parseTaskSpec({ ...validSpec(), agentPolicy: { reviewer: { agent: 'codex' } } }, config);
  assert.deepEqual(half.agentPolicy, { reviewer: { agent: 'codex' } });
  assert.deepEqual(parseTaskSpec({ ...validSpec(), agentPolicy: {} }, config).agentPolicy, {});
});

test('agentPolicy 对象写法的约束：只给 effort 不给 model 被拒，多出的字段被拒', () => {
  // effort 依赖 model：两个角色都适用。
  for (const policy of [
    { executor: { agent: 'omp', effort: 'max' } },
    { reviewer: { agent: 'claude', effort: 'high' } },
  ]) {
    const err = expectCode('E_SPEC_INVALID', () => parseTaskSpec({ ...validSpec(), agentPolicy: policy }, config));
    assert.ok(err.message.includes('effort 只有在给了 model 时才能给'), err.message);
  }

  // 角色对象是严格的：多一个字段就拒。
  for (const policy of [
    { executor: { agent: 'omp', settings: '/tmp/x.json' } },
    { executor: { agent: 'omp', model: 'm', effort: 'max', env: { A: '1' } } },
    { reviewer: { agent: 'claude', apiKey: 'sk-...' } },
    { executor: { agent: 'omp' }, extra: true },
  ]) {
    expectCode('E_SPEC_INVALID', () => parseTaskSpec({ ...validSpec(), agentPolicy: policy }, config));
  }

  // 形状不对也拒：agent 缺失。
  for (const policy of [{ executor: { model: 'm' } }]) {
    expectCode('E_SPEC_INVALID', () => parseTaskSpec({ ...validSpec(), agentPolicy: policy }, config));
  }
});

test('agent、model、effort 必须含非空白字符：空串和纯空白都被拒', () => {
  for (const policy of [
    { executor: '   ' },
    { executor: '\t\n' },
    { executor: { agent: '' } },
    { executor: { agent: '   ' } },
    { executor: { agent: 'omp', model: ' ' } },
    { executor: { agent: 'omp', model: 'm', effort: '\t' } },
    { reviewer: ' ' },
    { reviewer: { agent: 'claude', effort: '' } },
  ]) {
    const err = expectCode('E_SPEC_INVALID', () => parseTaskSpec({ ...validSpec(), agentPolicy: policy }, config));
    assert.ok(err.message.includes('必须含非空白字符'), `应指出非空白要求: ${err.message}`);
  }
  // 取值原样保留，不裁剪：前后带空白但含非空白字符的值能登记，启动时由安装名单核对拦住。
  const padded = parseTaskSpec({ ...validSpec(), agentPolicy: { executor: ' omp ' } }, config);
  assert.equal(padded.agentPolicy?.executor, ' omp ');
});

test('角色键名写错或类型不对时，错误信息指出角色该怎么写、错在哪个字段', () => {
  const howToWrite = '角色要写成 agent 名（字符串），或者 { agent, model?, effort? } 对象';
  for (const [policy, field] of [
    [{ executor: { agnet: 'omp' } }, 'agentPolicy.executor'],
    [{ executor: 42 }, 'agentPolicy.executor'],
    [{ executor: null }, 'agentPolicy.executor'],
    [{ executor: ['omp'] }, 'agentPolicy.executor'],
    [{ executor: {} }, 'agentPolicy.executor'],
    [{ reviewer: { agent: 1 } }, 'agentPolicy.reviewer'],
    [{ reviewer: true }, 'agentPolicy.reviewer'],
  ] as const) {
    const err = expectCode('E_SPEC_INVALID', () => parseTaskSpec({ ...validSpec(), agentPolicy: policy }, config));
    assert.ok(err.message.includes(howToWrite), `应说明角色的写法: ${err.message}`);
    assert.ok(err.message.includes(`${field}: `), `应指向出错字段: ${err.message}`);
  }
});

test('v1 没有通道、也一定是工程任务：角色写了模型和强度照常登记', () => {
  const input = {
    ...validSpec(),
    agentPolicy: { executor: { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4', effort: 'max' } },
  };
  const spec = parseTaskSpec(input, config);
  assert.deepEqual(spec.agentPolicy, { executor: { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4', effort: 'max' } });
  assert.deepEqual(parseTaskSpecAny(input, config), spec, '经统一入口登记是同一个结果');
});

test('normalizeAgentRole：给一个角色，返回 { agent, model?, effort? }；没写的用默认值', () => {
  // 对象：原样带出。
  assert.deepEqual(normalizeAgentRole({ executor: { agent: 'omp', model: 'zhipu/glm-5.4', effort: 'max' } }, 'executor'), {
    agent: 'omp',
    model: 'zhipu/glm-5.4',
    effort: 'max',
  });
  assert.deepEqual(normalizeAgentRole({ executor: { agent: 'omp' } }, 'executor'), { agent: 'omp' });
  // 字符串：只有 agent。
  assert.deepEqual(normalizeAgentRole({ executor: 'opencode' }, 'executor'), { agent: 'opencode' });
  assert.deepEqual(normalizeAgentRole({ reviewer: 'codex' }, 'reviewer'), { agent: 'codex' });
  // 不写：执行者默认 omp，评审者默认 claude。
  assert.deepEqual(normalizeAgentRole(undefined, 'executor'), { agent: 'omp' });
  assert.deepEqual(normalizeAgentRole(undefined, 'reviewer'), { agent: 'claude' });
  assert.deepEqual(normalizeAgentRole({}, 'executor'), { agent: 'omp' });
  // 只写一半：写了的那个保留，另一半取默认值。
  assert.deepEqual(
    normalizeAgentRole({ reviewer: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' } }, 'reviewer'),
    { agent: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' },
  );
  assert.deepEqual(normalizeAgentRole({ reviewer: { agent: 'codex' } }, 'executor'), { agent: 'omp' });
});

test('旧写法任务书的解析结果与改动前一致：specHash 逐字相同（已登记任务靠它读回）', () => {
  // 下面三个哈希是改动 agentPolicy 之前，由当时的 schema 解析同样的任务书算出来的。
  // loadDeclaredSpecAny 会用解析结果重算 specHash 并和 tasks 行比对，结果一变旧任务就读不回来。
  const claude = parseTaskSpec(validSpec(), config);
  assert.deepEqual(claude.agentPolicy, { executor: 'opencode', reviewer: 'claude' });
  assert.equal(normalizeTaskSpec(claude).specHash, 'a9335cfcb84b6c472a0c72c3d014ac36bc0b70476e58d360151fe749e6ba83d5');

  const codex = parseTaskSpec({ ...validSpec(), agentPolicy: { executor: 'opencode', reviewer: 'codex' } }, config);
  assert.deepEqual(codex.agentPolicy, { executor: 'opencode', reviewer: 'codex' });
  assert.equal(normalizeTaskSpec(codex).specHash, '359b06005193bf9840a2172944183d4717e8ce5c8ba74ba5333b59eb010f26c7');

  // 对象写法只写 agent 时，与字符串写法是两份不同的任务书内容（哈希不同），但启动参数相同。
  const objectForm = parseTaskSpec(
    { ...validSpec(), agentPolicy: { executor: { agent: 'opencode' }, reviewer: { agent: 'claude' } } },
    config,
  );
  assert.notEqual(normalizeTaskSpec(objectForm).specHash, normalizeTaskSpec(claude).specHash);
  assert.deepEqual(normalizeAgentRole(objectForm.agentPolicy, 'executor'), normalizeAgentRole(claude.agentPolicy, 'executor'));
});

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

test('specHash 确定性：同内容不同键序得到相同 canonical 与哈希', () => {
  const a = normalizeTaskSpec(parseTaskSpec(validSpec(), config));
  const reordered = reverseKeysDeep(validSpec());
  const b = normalizeTaskSpec(parseTaskSpec(reordered, config));
  assert.match(a.specHash, /^[0-9a-f]{64}$/);
  assert.equal(a.canonical, b.canonical);
  assert.equal(a.specHash, b.specHash);
});

test('specHash 对内容变化敏感', () => {
  const a = normalizeTaskSpec(parseTaskSpec(validSpec(), config));
  const mutated = { ...validSpec(), problem: '另一个问题陈述' };
  const b = normalizeTaskSpec(parseTaskSpec(mutated, config));
  assert.notEqual(a.specHash, b.specHash);
});
