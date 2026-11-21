# c04-event-buffer（中）

实现事件缓冲，签名冻结：

```ts
export interface BufferedEvent {
  readonly seq: number;
  readonly type: string;
  readonly payload?: unknown;
}

export interface EventBuffer {
  append(event: BufferedEvent): boolean;
  drain(fromSeq?: number): BufferedEvent[];
  readonly size: number;
}

export function createEventBuffer(): EventBuffer;
```

规则：

1. `append`：`seq` 必须是正整数，否则抛 `RangeError`（消息恰为
   `seq 必须是正整数`）；缓冲中已有同 `seq` 事件时返回 `false` 且不改动；
   否则入缓冲并返回 `true`；
2. `drain(fromSeq = 1)`：取出并返回所有 `seq >= fromSeq` 的事件，按 `seq`
   升序，同时把它们移出缓冲；`fromSeq` 不是正整数时抛 `RangeError`（消息
   恰为 `seq 必须是正整数`）；
3. `size`：缓冲内现存事件数；
4. `payload` 原样透传（引用不拷贝）。

- 允许修改/新增：`src/solution.ts`。
- 验收：工作区内 `node --test test/solution.test.ts` 全过。
- 建议时限：8 分钟。
