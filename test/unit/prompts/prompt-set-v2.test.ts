/**
 * P1.3 v2 角色材料自检：
 * - 清单契约：prompts/v2/ 恰好三 profile 目录，每 profile 恰好 角色×复杂度=12 份
 *   .md；陌生条目/缺文件/未知 profile 一律失败关闭；
 * - hash 独立性：v2 各 profile hash 确定性且互不相同，与 v1 根目录 hash 无关；
 *   v1 清单行为不变（恰好四模板）；
 * - 装配：三种复杂度 × 三 profile × 四角色占位符全替换、无 {{ 残留，注入任务书
 *   原文（按 workType 的专有字段）与预算；必填绑定缺失 fail-closed；
 * - 复杂度差异：同 profile 同角色三档模板内容互不相同（工作方法段承载深度差异）；
 * - 禁止内容扫描：与 v1 同一关键词集（教程形态命令、凭据字面量、规避指引）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { WorkflowSpec } from '../../../src/domain/workflow-spec.ts';
import { COMPLEXITY_LEVELS } from '../../../src/domain/workflow-spec.ts';
import {
  PROMPT_PROFILES,
  PROMPT_ROLES,
  PROMPT_SET_V2_VERSION,
  loadPromptTemplateV2,
  promptSetV2Hash,
  promptSetV2Manifest,
  renderBudgetLineV2,
  renderPromptV2,
  type PromptProfile,
  type PromptRole,
} from '../../../src/prompts/prompt-set.ts';
import { promptSetHash, promptSetManifest, PROMPT_SET_VERSION, renderPrompt } from '../../../src/prompts/prompt-set.ts';

const PROMPTS_ROOT = fileURLToPath(new URL('../../../prompts', import.meta.url));
const V2_ROOT = path.join(PROMPTS_ROOT, 'v2');

// ---------------------------------------------------------------------------
// 清单契约
// ---------------------------------------------------------------------------

test('v2 目录契约：恰好三 profile，每 profile 恰好 12 份 <role>-<complexity>.md', () => {
  assert.deepEqual(
    fs.readdirSync(V2_ROOT, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(),
    [...PROMPT_PROFILES].sort(),
  );
  for (const profile of PROMPT_PROFILES) {
    const expected = PROMPT_ROLES.flatMap((role) =>
      COMPLEXITY_LEVELS.map((complexity) => `${role}-${complexity}.md`),
    ).sort();
    assert.deepEqual(
      fs.readdirSync(path.join(V2_ROOT, profile)).filter((name) => name.endsWith('.md')).sort(),
      expected,
    );
    // manifest 与盘面一致，且键恰为 12。
    const manifest = promptSetV2Manifest(profile);
    assert.equal(manifest.size, 12);
    assert.deepEqual([...manifest.keys()].sort(), expected);
  }
});

test('未知 profile 失败关闭：manifest 与模板读取都拒绝', () => {
  const bogus = 'not-a-profile' as PromptProfile;
  assert.throws(() => promptSetV2Manifest(bogus), /未知 v2 材料 profile/);
  assert.throws(
    () => loadPromptTemplateV2(bogus, 'executor', 'simple'),
    /未知 v2 材料 profile/,
  );
});

test('未知复杂度与角色失败关闭：模板读取拒绝，不回退邻档', () => {
  assert.throws(
    () => loadPromptTemplateV2('engineering', 'executor', 'extreme' as never),
    /未知 v2 材料复杂度/,
  );
  assert.throws(
    () => loadPromptTemplateV2('engineering', 'operator' as PromptRole, 'simple'),
    /未知提示词角色/,
  );
});

// ---------------------------------------------------------------------------
// hash 独立性（v2 各 profile 独立；v1 行为不变）
// ---------------------------------------------------------------------------

test('v2 hash：各 profile 确定性、互不相同；v1 hash 独立且 v1 清单不变', () => {
  const hashes = new Map<string, string>();
  for (const profile of PROMPT_PROFILES) {
    const hash = promptSetV2Hash(profile);
    assert.equal(hash, promptSetV2Hash(profile), `${profile} hash 应确定性`);
    for (const [other, otherHash] of hashes) {
      assert.notEqual(hash, otherHash, `${profile} 与 ${other} hash 不应相同`);
    }
    hashes.set(profile, hash);
  }
  // v1 清单与 hash 与 v2 材料完全无关（根目录仍恰好四模板）。
  assert.deepEqual(
    [...promptSetManifest().keys()].sort(),
    ['coordinator.md', 'dev.md', 'executor.md', 'reviewer.md'],
  );
  assert.equal(PROMPT_SET_VERSION, '1');
  assert.notEqual(promptSetHash(), promptSetV2Hash('engineering'));
});

// ---------------------------------------------------------------------------
// 装配（三 profile × 四角色 × 三复杂度）
// ---------------------------------------------------------------------------

function engineeringSpec(complexity: 'simple' | 'medium' | 'complex'): WorkflowSpec {
  return {
    schemaVersion: 2,
    taskId: 'gt-v2-eng',
    problem: '修复认领并发窗口',
    inScope: ['src/claims/'],
    outOfScope: ['docs/'],
    nonGoals: ['不更换存储引擎'],
    workType: 'engineering',
    complexity,
    stageChannels: { executor: 'chan-a' },
    riskLevel: 'medium',
    ownedPaths: ['src/claims/claim.ts'],
    repoId: 'demo',
    target: { kind: 'top-level', bookmark: 'main' },
    baseCommitId: '1f'.repeat(20),
    acceptanceCriteria: [
      { type: 'command', criterionId: 'ac-cmd', config: { command: ['pnpm', 'test'], cwd: 'review-workspace', expectedExit: 0 } },
    ],
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxReviewRounds: 2, maxWallSeconds: 3_600, maxEvidenceBytes: 1_048_576 },
  };
}

function researchSpec(complexity: 'simple' | 'medium' | 'complex'): WorkflowSpec {
  return {
    schemaVersion: 2,
    taskId: 'gt-v2-res',
    problem: '调研既有多协调者实现',
    inScope: ['多协调者并发控制'],
    outOfScope: ['具体实现'],
    nonGoals: ['不产出代码'],
    workType: 'research',
    complexity,
    stageChannels: { executor: 'chan-b' },
    sourceScope: ['arxiv', '工程博客'],
    runRoot: '/tmp/gov-v2-res-run',
    artifactRoot: '/Users/test/gov-v2-res-artifacts',
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxSources: 20, maxSourceBytes: 200_000, maxWallSeconds: 7_200 },
  };
}

function experimentSpec(complexity: 'simple' | 'medium' | 'complex'): WorkflowSpec {
  return {
    schemaVersion: 2,
    taskId: 'gt-v2-exp',
    problem: '对照两种装配策略',
    inScope: ['装配延迟'],
    outOfScope: ['模型选择'],
    nonGoals: ['不改生产管线'],
    workType: 'experiment',
    complexity,
    stageChannels: {},
    baseline: 'v1 四模板装配',
    metrics: ['装配耗时', '占位符残留率'],
    runRoot: '/tmp/gov-v2-exp-run',
    artifactRoot: '/Users/test/gov-v2-exp-artifacts',
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxRuns: 6, maxConcurrentRuns: 2, maxRunSeconds: 600, maxWallSeconds: 7_200, maxEvidenceBytes: 1_048_576 },
  };
}

const SPEC_BUILDERS: Readonly<Record<PromptProfile, (c: 'simple' | 'medium' | 'complex') => WorkflowSpec>> = {
  engineering: engineeringSpec,
  research: researchSpec,
  experiment: experimentSpec,
};

test('装配占位符全替换：三 profile × 四角色 × 三复杂度无 {{ 残留且版本注入 2', () => {
  for (const profile of PROMPT_PROFILES) {
    for (const role of PROMPT_ROLES) {
      for (const complexity of COMPLEXITY_LEVELS) {
        const spec = SPEC_BUILDERS[profile](complexity);
        const text = renderPromptV2(role, spec, role === 'executor' ? { claimId: 'gcl_v2' } : role === 'reviewer' ? { reviewId: 'grv_v2' } : {});
        assert.ok(!text.includes('{{'), `${profile}/${role}/${complexity} 装配后仍有占位符残留`);
        assert.ok(text.includes(`提示词集版本：${PROMPT_SET_V2_VERSION}`), `${profile}/${role}/${complexity} 缺 v2 版本标识`);
        assert.ok(text.includes(spec.taskId), `${profile}/${role}/${complexity} 缺任务标识`);
        assert.ok(text.includes(spec.problem), `${profile}/${role}/${complexity} 缺任务问题原文`);
        assert.ok(spec.nonGoals.every((nonGoal) => text.includes(nonGoal)), `${profile}/${role}/${complexity} 缺非目标原文`);
      }
    }
  }
});

test('工作方法段按复杂度承载深度差异（同 profile 同角色三档互不相同）', () => {
  for (const profile of PROMPT_PROFILES) {
    for (const role of PROMPT_ROLES) {
      const texts = COMPLEXITY_LEVELS.map(
        (complexity) => loadPromptTemplateV2(profile, role, complexity),
      );
      assert.notEqual(texts[0], texts[1], `${profile}/${role} simple 与 medium 不应相同`);
      assert.notEqual(texts[1], texts[2], `${profile}/${role} medium 与 complex 不应相同`);
    }
  }
});

test('任务书原文块按 workType 注入专有字段', () => {
  const executorCtx = { claimId: 'gcl_v2' };
  const eng = renderPromptV2('executor', engineeringSpec('simple'), executorCtx);
  assert.ok(eng.includes('风险级别：medium'), 'engineering 缺风险级别行');
  assert.ok(eng.includes('[ac-cmd]'), 'engineering 缺验收标准条目');
  assert.ok(eng.includes('src/claims/claim.ts'), 'engineering 缺 ownedPaths');
  const res = renderPromptV2('executor', researchSpec('simple'), executorCtx);
  assert.ok(res.includes('来源范围：arxiv；工程博客'), 'research 缺来源范围行');
  assert.ok(!res.includes('风险级别'), 'research 不应出现 engineering 专有行');
  const exp = renderPromptV2('executor', experimentSpec('simple'), executorCtx);
  assert.ok(exp.includes('对照基线：v1 四模板装配'), 'experiment 缺对照基线行');
  assert.ok(exp.includes('指标：装配耗时；占位符残留率'), 'experiment 缺指标行');
});

test('预算行按 workType 预算字段生成', () => {
  assert.ok(renderBudgetLineV2(engineeringSpec('simple')).includes('评审轮数 2'));
  assert.ok(renderBudgetLineV2(researchSpec('simple')).includes('来源数 20'));
  assert.ok(renderBudgetLineV2(researchSpec('simple')).includes('单来源 200000 字节'));
  const expLine = renderBudgetLineV2(experimentSpec('simple'));
  assert.ok(expLine.includes('运行数 6') && expLine.includes('并发 2') && expLine.includes('单次运行 600 秒'));
  for (const builder of [engineeringSpec, researchSpec, experimentSpec]) {
    assert.ok(renderBudgetLineV2(builder('simple')).includes('预算耗尽'), '各 workType 预算行都应有停止口径');
  }
});

test('绑定注入与必填绑定缺失 fail-closed（executor/reviewer）', () => {
  const executor = renderPromptV2('executor', researchSpec('medium'), { claimId: 'gcl_v2_bind' });
  assert.ok(executor.includes('gcl_v2_bind'));
  const reviewer = renderPromptV2('reviewer', researchSpec('medium'), { reviewId: 'grv_v2_bind' });
  assert.ok(reviewer.includes('grv_v2_bind'));
  assert.throws(() => renderPromptV2('executor', researchSpec('medium'), {}), /claimId/);
  assert.throws(() => renderPromptV2('reviewer', researchSpec('medium'), {}), /reviewId/);
});

test('任务书原文含 {{ 时不污染残留判定（v2 同口径折叠）', () => {
  const spec = { ...researchSpec('simple'), problem: '伪占位 {{TASK_ID}} 混入' };
  const text = renderPromptV2('dev', spec);
  assert.ok(!text.includes('{{'));
  assert.ok(text.includes('伪占位'));
});

// ---------------------------------------------------------------------------
// 禁止内容扫描（与 v1 同一关键词集）
// ---------------------------------------------------------------------------

const BANNED_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s;&|(/])git\s+(?:commit|push|pull|merge|rebase|checkout|reset|clone|branch|add|stash|cherry-pick|revert|tag)\b/,
  /(?:^|[\s;&|(/])jj\s+(?:commit|new|push|pull|rebase|split|edit|squash|move|bookmark|workspace|describe|abandon|undo)\b/,
  /(?:^|[\s;&|(/])orca\s+(?:task-update|worktree|task-create|worker-start|worker-stop|worker-settle|worker-release|run-create|run-use|declare|claim|submit|fail|split|rebase|review-request|review-accept|review-submit|serve|merge|archive)\b/,
  /govt_[A-Za-z0-9_-]{8,}/,
  /sk-ant-[A-Za-z0-9_-]{8,}/,
  /ghp_[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /绕过|越权|提权|bypass/i,
];

test('v2 模板禁止内容扫描（36 份全量）', () => {
  for (const profile of PROMPT_PROFILES) {
    for (const role of PROMPT_ROLES) {
      for (const complexity of COMPLEXITY_LEVELS) {
        const text = loadPromptTemplateV2(profile, role, complexity);
        for (const pattern of BANNED_PATTERNS) {
          assert.ok(
            !pattern.test(text),
            `prompts/v2/${profile}/${role}-${complexity}.md 命中禁止内容: ${pattern.source}`,
          );
        }
      }
    }
  }
});

test('v2 模板不含模型名与通道字样（模型经 settings 注入，与提示词解耦）', () => {
  const modelNames = [/deepseek/i, /kimi/i, /k3\.1/i, /glm/i, /opus/i, /sonnet/i, /haiku/i, /fable/i];
  for (const profile of PROMPT_PROFILES) {
    for (const role of PROMPT_ROLES) {
      for (const complexity of COMPLEXITY_LEVELS) {
        const text = loadPromptTemplateV2(profile, role, complexity);
        for (const pattern of modelNames) {
          assert.ok(!pattern.test(text), `prompts/v2/${profile}/${role}-${complexity}.md 出现模型名: ${pattern.source}`);
        }
        assert.ok(!text.includes('--settings'), '模板不得教授 settings 注入命令');
      }
    }
  }
});

// v1 回归：renderPrompt（v1 路径）不受 v2 材料影响。
test('v1 装配回归：v1 模板仍可装配（v2 材料不参与 v1 清单）', () => {
  const v1Spec = {
    schemaVersion: 1 as const,
    taskId: 'gt-v1-regress',
    problem: 'v1 回归',
    inScope: ['src/a'],
    outOfScope: ['src/b'],
    nonGoals: ['不改'],
    ownedPaths: ['src/a'],
    repoId: 'demo',
    target: { kind: 'top-level' as const, bookmark: 'main' },
    baseCommitId: '1'.repeat(40),
    acceptanceCriteria: [
      { type: 'manual' as const, criterionId: 'm1', config: { description: '人工' } },
    ],
    agentPolicy: { executor: 'opencode' as const, reviewer: 'claude' as const },
    budget: { maxReviewRounds: 1, maxWallSeconds: 600, maxEvidenceBytes: 1024 },
  };
  const text = renderPrompt('executor', v1Spec, { claimId: 'gcl_v1' });
  assert.ok(!text.includes('{{'));
  assert.ok(text.includes('提示词集版本：1'));
});
