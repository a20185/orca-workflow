/**
 * 两轮对照的离线复核入口（与套件内自动对照同一函数）：
 *   node test/conformance/compare.ts <roundDirA> <roundDirB>
 * 退出码 0 = 两轮一致；1 = 不一致（差异打印到 stdout）。
 */
import { join } from 'node:path';
import process from 'node:process';
import { compareRounds, readJson, type RoundResults } from './harness.ts';

const [dirA, dirB] = process.argv.slice(2);
if (dirA === undefined || dirB === undefined) {
  console.error('用法: node test/conformance/compare.ts <roundDirA> <roundDirB>');
  process.exit(2);
}
const a = readJson<RoundResults>(join(dirA, 'results.json'));
const b = readJson<RoundResults>(join(dirB, 'results.json'));
const result = compareRounds(a, b);
if (result.identical) {
  console.log(`两轮一致：${a.scenarios.length} 个场景（round ${a.round} vs round ${b.round}）`);
} else {
  console.error(`两轮不一致（${result.differences.length} 处）：`);
  for (const diff of result.differences) {
    console.error(`- ${diff.scenario} [${diff.kind}] ${diff.detail}`);
  }
  process.exit(1);
}
