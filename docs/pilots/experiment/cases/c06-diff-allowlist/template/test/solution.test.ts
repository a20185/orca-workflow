/** c06-diff-allowlist 冻结测试（验收唯一权威；题面见 ../spec.md）。 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { diffAllowlist } from '../src/solution.ts';

const ALLOW = ['src/solution.ts', 'docs/note.md'];

test('allowlist 内路径合规', () => {
  const result = diffAllowlist(['src/solution.ts'], ALLOW);
  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});

test('反斜杠与 ./ 前缀与多余斜杠规范化后合规', () => {
  const result = diffAllowlist(['.\\src\\solution.ts', './docs//note.md', 'src/./solution.ts'], ALLOW);
  assert.equal(result.ok, true);
});

test('词法 .. 回退后等价路径合规', () => {
  const result = diffAllowlist(['src/deep/../solution.ts', 'docs/x/../note.md'], ALLOW);
  assert.equal(result.ok, true);
});

test('未列路径违规', () => {
  const result = diffAllowlist(['src/other.ts'], ALLOW);
  assert.equal(result.ok, false);
  assert.deepEqual(result.violations, ['src/other.ts']);
});

test('.. 越出顶端为违规（残段保留在规范化串中）', () => {
  const result = diffAllowlist(['../escape.ts'], ALLOW);
  assert.equal(result.ok, false);
  assert.deepEqual(result.violations, ['../escape.ts']);
  const nested = diffAllowlist(['src/../../escape.ts'], ALLOW);
  assert.equal(nested.ok, false);
  assert.deepEqual(nested.violations, ['../escape.ts']);
});

test('绝对路径违规', () => {
  const result = diffAllowlist(['/etc/passwd'], ALLOW);
  assert.equal(result.ok, false);
  assert.deepEqual(result.violations, ['/etc/passwd']);
});

test('allowlist 自身也规范化（./ 前缀的 allowlist 匹配裸路径）', () => {
  const result = diffAllowlist(['src/solution.ts'], ['./src/solution.ts']);
  assert.equal(result.ok, true);
});

test('空 allowlist 全违规', () => {
  const result = diffAllowlist(['a.ts', 'b/c.ts'], []);
  assert.equal(result.ok, false);
  assert.deepEqual(result.violations, ['a.ts', 'b/c.ts']);
});

test('violations 升序去重', () => {
  const result = diffAllowlist(['z.ts', 'a.ts', 'z.ts', 'm.ts'], []);
  assert.deepEqual(result.violations, ['a.ts', 'm.ts', 'z.ts']);
});

test('混合合规与违规只报违规', () => {
  const result = diffAllowlist(['src/solution.ts', 'evil.ts'], ALLOW);
  assert.equal(result.ok, false);
  assert.deepEqual(result.violations, ['evil.ts']);
});

test('无变更空输入合规', () => {
  const result = diffAllowlist([], []);
  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});
