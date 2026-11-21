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
  throw new Error('未实现');
}
