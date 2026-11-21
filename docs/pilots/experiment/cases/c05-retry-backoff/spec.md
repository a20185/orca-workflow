# c05-retry-backoff（中）

实现指数退避重试，签名冻结：

```ts
export interface RetryOptions {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitter?: (attempt: number) => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export async function retryWithBackoff<T>(
  task: (attempt: number) => Promise<T>,
  options: RetryOptions,
): Promise<T>;
```

规则：

1. 参数校验：`maxAttempts` 必须为正整数、`baseDelayMs` 与 `maxDelayMs` 必须为
   非负整数、`baseDelayMs <= maxDelayMs`，否则抛 `RangeError`（消息分别恰为
   `maxAttempts 必须为正整数`、`delay 必须为非负整数`、
   `baseDelayMs 必须 ≤ maxDelayMs`）；
2. 第 1 次尝试前不 sleep；`task` 收到 1 起始的尝试序号；
3. 第 `n` 次失败（`n < maxAttempts`）之后、第 `n+1` 次尝试之前 sleep
   `delay = min(baseDelayMs * 2 ** (n - 1), maxDelayMs) + (jitter ? jitter(n + 1) : 0)`
   毫秒；
4. 任一次成功立即返回其结果；`maxAttempts` 次尝试均失败时抛最后一次错误；
5. `sleep` 缺省为 `(ms) => new Promise((resolve) => setTimeout(resolve, ms))`。

- 允许修改/新增：`src/solution.ts`。
- 验收：工作区内 `node --test test/solution.test.ts` 全过。
- 建议时限：10 分钟。
