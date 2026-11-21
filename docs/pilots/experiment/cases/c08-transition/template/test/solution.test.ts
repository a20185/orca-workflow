/** c08-transition 冻结测试（验收唯一权威；题面见 ../spec.md）。 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { InvalidTransitionError, resolveTransition, UnknownStateError } from '../src/solution.ts';

const TABLE = {
  DECLARED: { start: 'ACTIVE', cancel: 'CANCELLED' },
  ACTIVE: { submit: 'REVIEW', fail: 'FAILED' },
  REVIEW: { accept: 'DONE', request_changes: 'ACTIVE' },
};

test('合法迁移返回下一状态', () => {
  assert.equal(resolveTransition(TABLE, 'DECLARED', 'start'), 'ACTIVE');
  assert.equal(resolveTransition(TABLE, 'ACTIVE', 'submit'), 'REVIEW');
  assert.equal(resolveTransition(TABLE, 'REVIEW', 'accept'), 'DONE');
});

test('同一状态多事件各自独立', () => {
  assert.equal(resolveTransition(TABLE, 'DECLARED', 'cancel'), 'CANCELLED');
  assert.equal(resolveTransition(TABLE, 'DECLARED', 'start'), 'ACTIVE');
});

test('未知状态抛 UnknownStateError（name/消息）', () => {
  assert.throws(() => resolveTransition(TABLE, 'GHOST', 'start'), {
    name: 'UnknownStateError',
    message: '未知状态: GHOST',
  });
  assert.throws(() => resolveTransition(TABLE, 'DONE', 'accept'), {
    name: 'UnknownStateError',
    message: '未知状态: DONE',
  });
});

test('非法迁移抛 InvalidTransitionError（name/消息）', () => {
  assert.throws(() => resolveTransition(TABLE, 'ACTIVE', 'accept'), {
    name: 'InvalidTransitionError',
    message: '非法迁移: ACTIVE --accept-->',
  });
});

test('事件表为空对象时按非法迁移处理', () => {
  assert.throws(() => resolveTransition({ EMPTY: {} }, 'EMPTY', 'go'), {
    name: 'InvalidTransitionError',
    message: '非法迁移: EMPTY --go-->',
  });
});

test('目标态不校验是否在其他迁移中出现', () => {
  const table = { A: { go: '任意目标态' }, B: {} };
  assert.equal(resolveTransition(table, 'A', 'go'), '任意目标态');
});

test('错误类型是 Error 子类（可 instanceof 判定）', () => {
  assert.throws(() => resolveTransition(TABLE, 'GHOST', 'x'), (err: unknown) => err instanceof UnknownStateError);
  assert.throws(() => resolveTransition(TABLE, 'ACTIVE', 'x'), (err: unknown) => err instanceof InvalidTransitionError);
  assert.throws(() => resolveTransition(TABLE, 'GHOST', 'x'), (err: unknown) => err instanceof Error);
});

test('table 非对象抛 RangeError', () => {
  for (const table of [null, undefined, 'str', [1, 2], 42]) {
    assert.throws(() => resolveTransition(table as never, 'A', 'go'), {
      name: 'RangeError',
      message: 'table 必须是对象',
    });
  }
});

test('空字符串事件同样按存在性判定', () => {
  const table = { A: { '': 'B' } };
  assert.equal(resolveTransition(table, 'A', ''), 'B');
  assert.throws(() => resolveTransition(TABLE, 'ACTIVE', ''), {
    name: 'InvalidTransitionError',
    message: '非法迁移: ACTIVE ---->',
  });
});
