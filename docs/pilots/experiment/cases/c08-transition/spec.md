# c08-transition（较难）

实现状态机迁移解析，签名冻结：

```ts
export class UnknownStateError extends Error;
export class InvalidTransitionError extends Error;

export function resolveTransition(
  table: Record<string, Readonly<Record<string, string>>>,
  from: string,
  event: string,
): string;
```

规则：

1. `table` 必须是对象（非 `null`、非数组），否则抛 `RangeError`，消息恰为
   `table 必须是对象`；
2. `from` 不在 `table` 中时抛 `UnknownStateError`——`name` 恰为
   `UnknownStateError`，消息恰为 `未知状态: <from>`；
3. `from` 在表中但 `event` 不在 `table[from]`（含 `table[from]` 为空对象）
   时抛 `InvalidTransitionError`——`name` 恰为 `InvalidTransitionError`，
   消息恰为 `非法迁移: <from> --<event>-->`；
4. 合法迁移返回 `table[from][event]`；不校验目标态是否出现在表的其他位置
   （目标态可以是任意非空字符串）。

- 允许修改/新增：`src/solution.ts`。
- 验收：工作区内 `node --test test/solution.test.ts` 全过。
- 建议时限：12 分钟。
