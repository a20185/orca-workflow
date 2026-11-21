/** c05-retry-backoff 冻结测试（验收唯一权威；题面见 ../spec.md）。 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { retryWithBackoff } from '../src/solution.ts';

function fakeSleep(): { readonly sleep: (ms: number) => Promise<void>; readonly calls: number[] } {
  const calls: number[] = [];
  return {
    calls,
    sleep: async (ms) => {
      calls.push(ms);
    },
  };
}

test('首次成功不 sleep，task 收到 attempt=1', async () => {
  const { sleep, calls } = fakeSleep();
  const attempts: number[] = [];
  const result = await retryWithBackoff(
    async (attempt) => {
      attempts.push(attempt);
      return 'ok';
    },
    { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000, sleep },
  );
  assert.equal(result, 'ok');
  assert.deepEqual(attempts, [1]);
  assert.deepEqual(calls, []);
});

test('第 1 次失败第 2 次成功：sleep 一次 baseDelayMs', async () => {
  const { sleep, calls } = fakeSleep();
  let callsCount = 0;
  const result = await retryWithBackoff(
    async () => {
      callsCount += 1;
      if (callsCount === 1) throw new Error('boom');
      return 'recovered';
    },
    { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000, sleep },
  );
  assert.equal(result, 'recovered');
  assert.deepEqual(calls, [100]);
});

test('指数退避序列并按 maxDelayMs 钳制', async () => {
  const { sleep, calls } = fakeSleep();
  let failures = 0;
  await retryWithBackoff(
    async () => {
      failures += 1;
      if (failures < 5) throw new Error(`fail ${failures}`);
      return 'done';
    },
    { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 250, sleep },
  );
  assert.deepEqual(calls, [100, 200, 250, 250], 'delay(n)=min(base*2^(n-1),max)');
});

test('尝试耗尽抛最后一次错误，sleep 次数=maxAttempts-1', async () => {
  const { sleep, calls } = fakeSleep();
  const errors = ['e1', 'e2', 'e3'];
  let attempt = 0;
  await assert.rejects(
    retryWithBackoff(
      async () => {
        throw new Error(errors[attempt++] ?? 'overflow');
      },
      { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 10, sleep },
    ),
    (err: unknown) => err instanceof Error && err.message === 'e3',
  );
  assert.deepEqual(calls, [10, 10]);
});

test('jitter 按即将到来的尝试序注入', async () => {
  const { sleep, calls } = fakeSleep();
  const jitterArgs: number[] = [];
  let failures = 0;
  await retryWithBackoff(
    async () => {
      failures += 1;
      if (failures < 3) throw new Error('x');
      return 'ok';
    },
    {
      maxAttempts: 3,
      baseDelayMs: 100,
      maxDelayMs: 1000,
      jitter: (upcoming) => {
        jitterArgs.push(upcoming);
        return 7;
      },
      sleep,
    },
  );
  assert.deepEqual(jitterArgs, [2, 3]);
  assert.deepEqual(calls, [107, 207]);
});

test('非法 maxAttempts 抛 RangeError', async () => {
  const { sleep } = fakeSleep();
  for (const maxAttempts of [0, -1, 2.5]) {
    await assert.rejects(
      retryWithBackoff(async () => 'x', { maxAttempts, baseDelayMs: 1, maxDelayMs: 1, sleep }),
      { name: 'RangeError', message: 'maxAttempts 必须为正整数' },
    );
  }
});

test('非法 delay 抛 RangeError', async () => {
  const { sleep } = fakeSleep();
  await assert.rejects(
    retryWithBackoff(async () => 'x', { maxAttempts: 1, baseDelayMs: -1, maxDelayMs: 1, sleep }),
    { name: 'RangeError', message: 'delay 必须为非负整数' },
  );
  await assert.rejects(
    retryWithBackoff(async () => 'x', { maxAttempts: 1, baseDelayMs: 1.5, maxDelayMs: 1, sleep }),
    { name: 'RangeError', message: 'delay 必须为非负整数' },
  );
});

test('baseDelayMs > maxDelayMs 抛 RangeError', async () => {
  const { sleep } = fakeSleep();
  await assert.rejects(
    retryWithBackoff(async () => 'x', { maxAttempts: 1, baseDelayMs: 5, maxDelayMs: 4, sleep }),
    { name: 'RangeError', message: 'baseDelayMs 必须 ≤ maxDelayMs' },
  );
});

test('task 序号 1 起始递增', async () => {
  const { sleep } = fakeSleep();
  const seen: number[] = [];
  await retryWithBackoff(
    async (attempt) => {
      seen.push(attempt);
      if (attempt < 3) throw new Error('retry');
      return attempt;
    },
    { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0, sleep },
  );
  assert.deepEqual(seen, [1, 2, 3]);
});
