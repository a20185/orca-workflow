/** c03-rle-json 冻结测试（验收唯一权威；题面见 ../spec.md）。 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { runLengthDecode, runLengthEncode } from '../src/solution.ts';

test('基本编码：相邻相同字符合并为游程', () => {
  assert.equal(runLengthEncode('aaabb'), '[[3,"a"],[2,"b"]]');
  assert.equal(runLengthEncode('a'), '[[1,"a"]]');
  assert.equal(runLengthEncode('ab'), '[[1,"a"],[1,"b"]]');
});

test('空串编码为 []', () => {
  assert.equal(runLengthEncode(''), '[]');
});

test('不相邻的相同字符是独立游程', () => {
  assert.equal(runLengthEncode('aba'), '[[1,"a"],[1,"b"],[1,"a"]]');
});

test('数字字符作为普通字符参与游程', () => {
  assert.equal(runLengthEncode('a11'), '[[1,"a"],[2,"1"]]');
});

test('解码基本形状', () => {
  assert.equal(runLengthDecode('[[3,"a"],[2,"b"]]'), 'aaabb');
  assert.equal(runLengthDecode('[]'), '');
});

test('解码展开 count 个 char', () => {
  assert.equal(runLengthDecode('[[12,"x"]]'), 'x'.repeat(12));
});

test('往返一致：混合串（数字/符号/空格）', () => {
  const input = 'aabbbccccz9911 !!\n\n\t';
  assert.equal(runLengthDecode(runLengthEncode(input)), input);
});

test('往返一致：单字符与长游程', () => {
  for (const input of ['z', 'q'.repeat(500), '汉'.repeat(3) + 'ab']) {
    assert.equal(runLengthDecode(runLengthEncode(input)), input);
  }
});

test('非法 JSON 抛 FormatError（非法 RLE 编码）', () => {
  for (const bad of ['not json', '[[3,"a"]', '{"a":1}', '"str"']) {
    assert.throws(() => runLengthDecode(bad), { name: 'FormatError', message: '非法 RLE 编码' });
  }
});

test('元素形状非法抛 FormatError', () => {
  for (const bad of ['[[0,"a"]]', '[[1.5,"a"]]', '[["1","a"]]', '[[1,"ab"]]', '[[1]]', '["a"]', '[[1,2]]', '[null]']) {
    assert.throws(() => runLengthDecode(bad), { name: 'FormatError', message: '非法 RLE 编码' });
  }
});
