/** c02-kv-lines 冻结测试（验收唯一权威；题面见 ../spec.md）。 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseKeyValueLines } from '../src/solution.ts';

test('基本 KEY=VALUE 解析', () => {
  assert.deepEqual(parseKeyValueLines('a=1\nb=2'), { a: '1', b: '2' });
});

test('空行与纯空白行跳过', () => {
  assert.deepEqual(parseKeyValueLines('a=1\n\n   \nb=2\n'), { a: '1', b: '2' });
});

test('# 注释跳过（含前导空白后的注释）', () => {
  assert.deepEqual(parseKeyValueLines('# 全行注释\na=1\n   # 缩进注释\nb=2'), { a: '1', b: '2' });
});

test('键值两侧空白被 trim', () => {
  assert.deepEqual(parseKeyValueLines('  key  =   value  '), { key: 'value' });
});

test('空值允许（KEY= 为空字符串）', () => {
  assert.deepEqual(parseKeyValueLines('empty='), { empty: '' });
  assert.deepEqual(parseKeyValueLines('empty=   '), { empty: '' });
});

test('值内可含 = 与 #（以第一个 = 分界）', () => {
  assert.deepEqual(parseKeyValueLines('expr=a=b\nnote=a # not comment'), { expr: 'a=b', note: 'a # not comment' });
});

test('重复键后者覆盖前者，键枚举序保持首次插入', () => {
  const parsed = parseKeyValueLines('a=1\nb=2\na=3');
  assert.deepEqual(parsed, { a: '3', b: '2' });
  assert.deepEqual(Object.keys(parsed), ['a', 'b']);
});

test('缺少 = 抛 SyntaxError（含 1 起始行号）', () => {
  assert.throws(() => parseKeyValueLines('a=1\nbroken line'), {
    name: 'SyntaxError',
    message: '第 2 行: 缺少 =',
  });
});

test('非法键抛 SyntaxError（数字开头）', () => {
  assert.throws(() => parseKeyValueLines('ok=1\n9bad=2'), {
    name: 'SyntaxError',
    message: '第 2 行: 非法键',
  });
});

test('非法键抛 SyntaxError（含空格/中划线以外非法字符）', () => {
  assert.throws(() => parseKeyValueLines('bad key=1'), {
    name: 'SyntaxError',
    message: '第 1 行: 非法键',
  });
  assert.throws(() => parseKeyValueLines('bad$=1'), {
    name: 'SyntaxError',
    message: '第 1 行: 非法键',
  });
});

test('键字符集边界：字母/下划线/点/连字符/数字组合合法', () => {
  assert.deepEqual(parseKeyValueLines('a.b_c-d9=v'), { 'a.b_c-d9': 'v' });
  assert.deepEqual(parseKeyValueLines('_x=1\nA9.z-q=w'), { _x: '1', 'A9.z-q': 'w' });
});
