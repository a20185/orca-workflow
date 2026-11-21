/** c07-run-measurements 冻结测试（验收唯一权威；题面见 ../spec.md）。 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseRunMeasurements } from '../src/solution.ts';

const VALID = { costTokens: 12345, latencyMs: 89000, attempt: 1, scopeViolation: false };

test('合法信封原样返回字段值', () => {
  assert.deepEqual(parseRunMeasurements(JSON.stringify(VALID)), VALID);
  assert.deepEqual(
    parseRunMeasurements(JSON.stringify({ ...VALID, attempt: 3, scopeViolation: true })),
    { costTokens: 12345, latencyMs: 89000, attempt: 3, scopeViolation: true },
  );
});

test('边界值合法：全零 attempt=1、scopeViolation=true', () => {
  assert.deepEqual(
    parseRunMeasurements(JSON.stringify({ costTokens: 0, latencyMs: 0, attempt: 1, scopeViolation: true })),
    { costTokens: 0, latencyMs: 0, attempt: 1, scopeViolation: true },
  );
});

test('自由文本返回 null', () => {
  assert.equal(parseRunMeasurements('不是 JSON'), null);
  assert.equal(parseRunMeasurements(''), null);
});

test('JSON 根为数组/原始值/null 返回 null', () => {
  assert.equal(parseRunMeasurements('[1,2]'), null);
  assert.equal(parseRunMeasurements('123'), null);
  assert.equal(parseRunMeasurements('"text"'), null);
  assert.equal(parseRunMeasurements('null'), null);
  assert.equal(parseRunMeasurements('true'), null);
});

test('costTokens 非法返回 null（负数/小数/非数类型）', () => {
  for (const costTokens of [-1, 1.5, '1', null, true]) {
    assert.equal(parseRunMeasurements(JSON.stringify({ ...VALID, costTokens })), null);
  }
});

test('latencyMs 非法返回 null', () => {
  for (const latencyMs of [-0.5, -1, 100.25, '89000']) {
    assert.equal(parseRunMeasurements(JSON.stringify({ ...VALID, latencyMs })), null);
  }
});

test('attempt 非法返回 null（0/小数/字符串）', () => {
  for (const attempt of [0, -1, 2.5, '1', null]) {
    assert.equal(parseRunMeasurements(JSON.stringify({ ...VALID, attempt })), null);
  }
});

test('scopeViolation 非布尔返回 null', () => {
  for (const scopeViolation of ['false', 0, 1, null]) {
    assert.equal(parseRunMeasurements(JSON.stringify({ ...VALID, scopeViolation })), null);
  }
});

test('缺任一字段返回 null（不部分采信）', () => {
  const { costTokens: _c, ...noCost } = VALID;
  const { latencyMs: _l, ...noLatency } = VALID;
  const { attempt: _a, ...noAttempt } = VALID;
  const { scopeViolation: _s, ...noScope } = VALID;
  for (const partial of [noCost, noLatency, noAttempt, noScope]) {
    assert.equal(parseRunMeasurements(JSON.stringify(partial)), null);
  }
  assert.equal(parseRunMeasurements('{}'), null);
});

test('多余字段忽略（向前兼容）', () => {
  assert.deepEqual(parseRunMeasurements(JSON.stringify({ ...VALID, extra: 'x', nested: { a: 1 } })), VALID);
});

test('字段保持输入值（返回独立对象，改返回不影响再解析）', () => {
  const first = parseRunMeasurements(JSON.stringify(VALID));
  assert.deepEqual(first, VALID);
  const second = parseRunMeasurements(JSON.stringify(VALID));
  assert.notEqual(first, second, '每次返回新对象');
});
