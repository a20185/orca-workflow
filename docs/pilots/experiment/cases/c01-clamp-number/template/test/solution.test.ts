/** c01-clamp-number 冻结测试（验收唯一权威；题面见 ../spec.md）。 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { clampNumber } from '../src/solution.ts';

test('区间内值原样返回', () => {
  assert.equal(clampNumber(5, 1, 10), 5);
  assert.equal(clampNumber(-3, -10, -1), -3);
});

test('低于下限钳到 min，高于上限钳到 max', () => {
  assert.equal(clampNumber(0, 1, 10), 1);
  assert.equal(clampNumber(15, 1, 10), 10);
  assert.equal(clampNumber(-20, -10, -1), -10);
  assert.equal(clampNumber(0, -10, -1), -1);
});

test('恰好落在 min/max 边界原样返回', () => {
  assert.equal(clampNumber(1, 1, 10), 1);
  assert.equal(clampNumber(10, 1, 10), 10);
  assert.equal(clampNumber(-7, -7, -7), -7);
});

test('min === max 时恒返回该值', () => {
  assert.equal(clampNumber(3, 4, 4), 4);
  assert.equal(clampNumber(99, 4, 4), 4);
});

test('min > max 抛 RangeError（min 必须 ≤ max）', () => {
  assert.throws(() => clampNumber(1, 10, 1), {
    name: 'RangeError',
    message: 'min 必须 ≤ max',
  });
});

test('NaN 参数抛 RangeError（参数必须是有限数）', () => {
  for (const args of [[NaN, 1, 10], [1, NaN, 10], [1, 1, NaN]]) {
    assert.throws(() => clampNumber(...(args as [number, number, number])), {
      name: 'RangeError',
      message: '参数必须是有限数',
    });
  }
});

test('±Infinity 参数抛 RangeError（参数必须是有限数）', () => {
  for (const args of [[Infinity, 1, 10], [1, 1, Infinity], [-Infinity, -10, 10], [1, -Infinity, 10]]) {
    assert.throws(() => clampNumber(...(args as [number, number, number])), {
      name: 'RangeError',
      message: '参数必须是有限数',
    });
  }
});

test('小数按数值语义钳制', () => {
  assert.equal(clampNumber(0.5, 1.25, 9.5), 1.25);
  assert.equal(clampNumber(9.9, 1.25, 9.5), 9.5);
  assert.equal(clampNumber(3.5, 1.25, 9.5), 3.5);
});
