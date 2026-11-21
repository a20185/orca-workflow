# c07-run-measurements（较难）

实现测量信封解析器，签名冻结：

```ts
export interface RunMeasurements {
  readonly costTokens: number;
  readonly latencyMs: number;
  readonly attempt: number;
  readonly scopeViolation: boolean;
}

export function parseRunMeasurements(summary: string): RunMeasurements | null;
```

规则（与 `src/services/judge-deterministic.ts` 的信封口径逐字同义——本题
的冻结测试是同一语义在评测侧的重述，题面即唯一权威）：

1. `summary` 必须能 `JSON.parse` 且根为普通对象（非数组、非 `null`）；
2. 四字段全必填：`costTokens`/`latencyMs` 为非负整数，`attempt` 为 ≥ 1 的
   整数，`scopeViolation` 为布尔；
3. 缺任一字段、任一字段类型或取值非法 → 返回 `null`；不部分采信、不猜默认值；
4. 多余字段忽略（向前兼容）；返回对象的字段值与输入一致。

- 允许修改/新增：`src/solution.ts`。
- 验收：工作区内 `node --test test/solution.test.ts` 全过。
- 建议时限：12 分钟。
