/** c05-retry-backoff 存根：实现见 spec.md。 */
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
): Promise<T> {
  const { maxAttempts, baseDelayMs, maxDelayMs, jitter } = options;

  if (!Number.isInteger(maxAttempts) || maxAttempts <= 0) {
    throw new RangeError('maxAttempts 必须为正整数');
  }
  if (
    !Number.isInteger(baseDelayMs) ||
    baseDelayMs < 0 ||
    !Number.isInteger(maxDelayMs) ||
    maxDelayMs < 0
  ) {
    throw new RangeError('delay 必须为非负整数');
  }
  if (baseDelayMs > maxDelayMs) {
    throw new RangeError('baseDelayMs 必须 ≤ maxDelayMs');
  }

  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await task(attempt);
    } catch (error) {
      if (attempt === maxAttempts) {
        throw error;
      }

      const delay = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs)
        + (jitter ? jitter(attempt + 1) : 0);
      await sleep(delay);
    }
  }

  throw new Error('unreachable');
}
