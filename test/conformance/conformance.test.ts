/**
 * T6.1 全量一致性套件入口（test/conformance/，fail-loud：Orca/jj/Docker 不可用直接红）。
 *
 * 执行形态（简报验收规则）：
 * - 七类场景全部默认执行、无跳过、无首个失败即停止——单场景失败记录证据束后
 *   继续后续场景（node:test 单测失败不阻断后续用例）。
 * - 每个场景一条独立 rail（buildRail 复用 lifecycle/recovery 夹具）。
 * - 轮前采集资源基准（docker gov- 容器 / /tmp gov- 目录 / Orca 工作树与派工
 *   终端面 / 测试库位置），轮后比对回基准；差异写入 delta 并判红。
 * - 每轮结果写 test/conformance/results/round-N/{results,baseline-before,
 *   baseline-after,delta,comparison}.json；存在上一轮时逐场景比对两轮一致性
 *   （结论级：状态/检查序列/残余结论；一次性外部 ID 与时延字段不比对）。
 * - after() 兜底清理沿用 lifecycle 套件的回基准安全网（容器/jj 工作区/Orca
 *   工作树与注册仓/信任种子/临时目录）。
 */
import * as fs from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { GovError } from '../../src/domain/errors.ts';
import { createOrcaAdapter, OrcaAdapterError, predictWorktreePath } from '../../src/adapters/orca.ts';
import {
  baselineReturned,
  captureBaseline,
  collectEnvironment,
  compareRounds,
  diffBaseline,
  nextRoundDir,
  previousRoundDir,
  readJson,
  writeJson,
  type RoundResults,
  type ScenarioRecord,
} from './harness.ts';
import {
  buildRail,
  createScenarioCtx,
  createSharedContext,
  probeResiduals,
  type ScenarioCtx,
} from './fixture.ts';
import { removeClaudeWorkspaceTrustSeeds, dockerPsNames, execJj } from '../integration/lifecycle/fixture.ts';
import { SCENARIOS } from './scenarios/index.ts';

const round = nextRoundDir();
const startedAt = new Date().toISOString();

// 轮前基准先于共享上下文采集：本轮创建的一切（共享临时根/rail/工作树/派工）
// 都属本轮增量，after() 全部回收后差集必须为空（worktree 过滤在轮后采集时用
// 本轮 stamp，轮前恒为空集，两边口径一致）。
const mineDispatchIds = new Set<string>();
const baselineBefore = await captureBaseline({
  stamp: 'pre-round',
  orcaReal: createOrcaAdapter(),
  mineDispatchIds,
});
writeJson(join(round.dir, 'baseline-before.json'), baselineBefore);

const shared = await createSharedContext();
const environment = await collectEnvironment(shared.orcaReal);

const records: ScenarioRecord[] = [];

function flushResults(): void {
  const finishedAt = new Date().toISOString();
  const results: RoundResults = {
    round: round.round,
    startedAt,
    finishedAt,
    environment,
    scenarios: records.map((r) => ({ ...r })),
    totals: {
      total: records.length,
      passed: records.filter((r) => r.status === 'PASS').length,
      failed: records.filter((r) => r.status === 'FAIL').length,
    },
  };
  writeJson(join(round.dir, 'results.json'), results);
}

// 场景注册（node:test 声明序执行；单场景失败不阻断后续场景）。
for (const def of SCENARIOS) {
  test(`${def.id} [${def.category}] ${def.name}`, { timeout: 600_000 }, async () => {
    const rail = await buildRail(shared, def.id.replace(/^cfm-/, ''));
    const record: ScenarioRecord = {
      id: def.id,
      category: def.category,
      name: def.name,
      status: 'PASS',
      checks: [],
      taskIds: [],
      operationIds: [],
      externalIds: {},
      residuals: [],
    };
    records.push(record);
    const ctx: ScenarioCtx = createScenarioCtx(rail, shared, record);
    let failureMessage: string | null = null;
    try {
      await def.run(ctx);
    } catch (err) {
      failureMessage = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      record.status = 'FAIL';
      record.failure = { message: failureMessage };
    }
    ctx.captureIds();
    for (const value of Object.values(record.externalIds)) {
      if (value.startsWith('ctx_')) {
        mineDispatchIds.add(value);
      }
    }
    if (record.status === 'FAIL') {
      record.residuals.push(...(await probeResiduals(rail, shared, record)));
    } else {
      // 通过场景也核对本 rail 的资源回零（结论级；兜底在 after()）。
      const residuals = await probeResiduals(rail, shared, record);
      if (residuals.length > 0) {
        record.status = 'FAIL';
        record.failure = { message: `场景通过但 rail 资源未回零: ${residuals.join('; ')}` };
        record.residuals.push(...residuals);
        failureMessage = record.failure.message;
      }
    }
    flushResults();
    if (failureMessage !== null && record.status === 'FAIL') {
      assert.fail(
        `场景 ${def.id} 失败: ${failureMessage}\n` +
          `任务: ${JSON.stringify(record.taskIds)}\n` +
          `操作: ${JSON.stringify(record.operationIds)}\n` +
          `外部 ID: ${JSON.stringify(record.externalIds)}\n` +
          `残余资源: ${JSON.stringify(record.residuals)}`,
      );
    }
  });
}

after(async () => {
  const errors: unknown[] = [];

  // 1. 容器安全网：销毁本套件全部 env（幂等），断言无残留。
  for (const envId of shared.env.createdEnvIds) {
    try {
      await shared.envReal.destroy(envId);
    } catch {
      // 已销毁（正常路径）则跳过。
    }
  }
  try {
    const leftovers: string[] = [];
    for (const envId of shared.env.createdEnvIds) {
      leftovers.push(...(await dockerPsNames(envId)));
    }
    assert.deepEqual(leftovers, [], `docker ps -a 应无本套件容器残留: ${leftovers.join(', ')}`);
  } catch (err) {
    errors.push(err);
  }

  // 2. jj 工作区安全网：注销仍登记的非 default 工作区。
  for (const rail of shared.rails) {
    try {
      const names = (await execJj(rail.repoDir, ['workspace', 'list', '-T', 'name ++ "\\n"'])).stdout
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && l !== 'default');
      for (const name of names) {
        await execJj(rail.repoDir, ['workspace', 'forget', name]).catch(() => undefined);
      }
    } catch (err) {
      errors.push(err);
    }
  }

  // 3. Orca 安全网：释放真实派工、删自建工作树、注销注册仓。
  for (const rail of shared.rails) {
    for (const dispatch of rail.orca.realStarts) {
      try {
        await shared.orcaReal.workerRelease(dispatch);
      } catch (err) {
        if (
          !(err instanceof OrcaAdapterError && (err.detail as { orcaErrorCode?: string } | undefined)?.orcaErrorCode === 'dispatch_inactive')
        ) {
          errors.push(err);
        }
      }
    }
    try {
      const listed = await shared.orcaReal.worktreeList({ repo: rail.repoDir });
      for (const wt of listed.raw.worktrees) {
        if (wt.isMainWorktree === true || !wt.path.includes('orca/workspaces')) {
          continue;
        }
        await shared.orcaReal.worktreeRm(wt.path);
      }
    } catch (err) {
      errors.push(err);
    }
    try {
      await shared.orcaReal.projectSetupDelete(rail.orcaRepoId);
    } catch (err) {
      errors.push(err);
    }
  }

  // 4. 基准断言：repo 已注销、全局工作树无本套件残留。
  try {
    for (const rail of shared.rails) {
      await shared.orcaReal.repoShow(rail.repoDir).then(
        () => assert.fail(`repo 应已注销: ${rail.repoDir}`),
        (err: unknown) => {
          assert.ok(err instanceof GovError, `repoShow 应报错: ${String(err)}`);
        },
      );
    }
    const all = await shared.orcaReal.worktreeList();
    const leaked = all.raw.worktrees.filter((w) => w.path.includes(`gov-t33it-${shared.stamp}`));
    assert.deepEqual(leaked.map((w) => w.path), [], 'Orca 工作树清单应回基准');
  } catch (err) {
    errors.push(err);
  }

  // 5. 信任种子与临时目录回收，然后才采集轮后基准（/tmp 差集口径需要）。
  const prefixes: string[] = shared.tmpRoots.map((root) => fs.realpathSync(root));
  for (const rail of shared.rails) {
    for (const name of rail.orca.realWorktreeNames) {
      prefixes.push(predictWorktreePath(rail.repoDisplayName, name));
    }
  }
  removeClaudeWorkspaceTrustSeeds(prefixes);
  shared.db.close();
  for (const root of shared.tmpRoots) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (err) {
      errors.push(err);
    }
  }

  // 6. 轮后基准比对（docker//tmp/Orca 面；派工面按本轮观测派工号判活）。
  try {
    const baselineAfter = await captureBaseline({ stamp: shared.stamp, orcaReal: shared.orcaReal, mineDispatchIds });
    writeJson(join(round.dir, 'baseline-after.json'), baselineAfter);
    const delta = diffBaseline(baselineBefore, baselineAfter);
    writeJson(join(round.dir, 'delta.json'), delta);
    assert.ok(baselineReturned(delta), `资源未回基准: ${JSON.stringify(delta)}`);
  } catch (err) {
    errors.push(err);
  }

  // 7. 结果落盘 + 两轮对照（第二轮起：与上一轮结论不一致即红——W1 门）。
  flushResults();
  const currentDir = round.dir;
  const prevDir = previousRoundDir(currentDir);
  if (prevDir !== null && prevDir !== currentDir) {
    try {
      const prev = readJson<RoundResults>(join(prevDir, 'results.json'));
      const current = readJson<RoundResults>(join(currentDir, 'results.json'));
      const comparison = compareRounds(prev, current);
      writeJson(join(currentDir, 'comparison.json'), { previous: prevDir, ...comparison });
      assert.ok(comparison.identical, `两轮结果不一致:\n${comparison.differences.map((d) => `${d.scenario}(${d.kind}): ${d.detail}`).join('\n')}`);
    } catch (err) {
      errors.push(err);
    }
  } else {
    writeJson(join(currentDir, 'comparison.json'), { skipped: '首轮无上一轮可比' });
  }

  assert.deepEqual(errors, [], `回基准阶段不应有错误: ${errors.map(String).join('; ')}`);
});
