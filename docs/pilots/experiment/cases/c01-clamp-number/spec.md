# c01-clamp-number（简单）

实现数值钳位函数，签名冻结：

```ts
export function clampNumber(value: number, min: number, max: number): number;
```

规则：

1. `min > max` 时抛 `RangeError`，消息恰为 `min 必须 ≤ max`；
2. `value`/`min`/`max` 任一不是有限数（`NaN`、`Infinity`、`-Infinity`）时抛
   `RangeError`，消息恰为 `参数必须是有限数`；
3. 其余情况返回 `value` 钳制到 `[min, max]` 的结果（小于 `min` 返回 `min`，
   大于 `max` 返回 `max`，区间内原样返回）。

- 允许修改/新增：`src/solution.ts`（模板已给存根）。
- 验收：工作区内 `node --test test/solution.test.ts` 全过。
- 建议时限：5 分钟。
