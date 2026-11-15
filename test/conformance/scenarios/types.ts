/**
 * 一致性场景定义：一场景 = 一独立 rail（简报验收规则），按七类组织。
 * run 内部经 ctx.check 记录结论级检查；首个 check 失败即终止该场景（抛
 * ScenarioFailure），套件继续执行后续场景（无首个失败即停止）。
 */
import type { Category } from '../harness.ts';
import type { ScenarioCtx } from '../fixture.ts';

export interface ScenarioDef {
  readonly id: string;
  readonly category: Category;
  readonly name: string;
  readonly run: (ctx: ScenarioCtx) => Promise<void>;
}
