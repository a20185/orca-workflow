/** c04-event-buffer 冻结测试（验收唯一权威；题面见 ../spec.md）。 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createEventBuffer } from '../src/solution.ts';

test('append 入缓冲并返回 true，size 增长', () => {
  const buffer = createEventBuffer();
  assert.equal(buffer.append({ seq: 1, type: 'a' }), true);
  assert.equal(buffer.append({ seq: 2, type: 'b' }), true);
  assert.equal(buffer.size, 2);
});

test('重复 seq 返回 false 且不改动缓冲', () => {
  const buffer = createEventBuffer();
  buffer.append({ seq: 1, type: 'a', payload: 'first' });
  assert.equal(buffer.append({ seq: 1, type: 'b', payload: 'second' }), false);
  assert.equal(buffer.size, 1);
  assert.equal(buffer.drain()[0]?.payload, 'first', '原事件不被覆盖');
});

test('seq 非正整数抛 RangeError', () => {
  const buffer = createEventBuffer();
  for (const seq of [0, -1, 1.5, NaN]) {
    assert.throws(() => buffer.append({ seq, type: 'a' }), { name: 'RangeError', message: 'seq 必须是正整数' });
  }
});

test('drain 默认 fromSeq=1：升序返回并清空缓冲', () => {
  const buffer = createEventBuffer();
  buffer.append({ seq: 3, type: 'c' });
  buffer.append({ seq: 1, type: 'a' });
  buffer.append({ seq: 2, type: 'b' });
  const drained = buffer.drain();
  assert.deepEqual(
    drained.map((event) => event.seq),
    [1, 2, 3],
  );
  assert.equal(buffer.size, 0);
  assert.deepEqual(buffer.drain(), [], '再次 drain 为空');
});

test('drain(fromSeq) 只取 seq >= fromSeq，更小 seq 留在缓冲', () => {
  const buffer = createEventBuffer();
  buffer.append({ seq: 1, type: 'a' });
  buffer.append({ seq: 5, type: 'b' });
  buffer.append({ seq: 9, type: 'c' });
  const drained = buffer.drain(5);
  assert.deepEqual(
    drained.map((event) => event.seq),
    [5, 9],
  );
  assert.equal(buffer.size, 1);
  assert.deepEqual(
    buffer.drain().map((event) => event.seq),
    [1],
  );
});

test('drain 的 fromSeq 非正整数抛 RangeError', () => {
  const buffer = createEventBuffer();
  for (const fromSeq of [0, -2, 2.5]) {
    assert.throws(() => buffer.drain(fromSeq), { name: 'RangeError', message: 'seq 必须是正整数' });
  }
});

test('drain 之后对应事件移出，新事件同 seq 可再入缓冲', () => {
  const buffer = createEventBuffer();
  buffer.append({ seq: 1, type: 'a' });
  buffer.drain();
  assert.equal(buffer.append({ seq: 1, type: 'reused' }), true);
  assert.equal(buffer.size, 1);
});

test('payload 引用透传（对象不拷贝）', () => {
  const buffer = createEventBuffer();
  const payload = { nested: { value: 42 } };
  buffer.append({ seq: 1, type: 'a', payload });
  assert.equal(buffer.drain()[0]?.payload, payload);
});

test('事件不含 payload 字段时 drained 同样可读', () => {
  const buffer = createEventBuffer();
  buffer.append({ seq: 7, type: 'noop' });
  const drained = buffer.drain();
  assert.equal(drained[0]?.seq, 7);
  assert.equal(drained[0]?.type, 'noop');
});
