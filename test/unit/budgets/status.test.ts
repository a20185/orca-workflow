/**
 * T6.2 状态摘要与通知单测：
 * - 下一步映射（每个状态与已知阻塞原因都有可执行文案）；
 * - 异常通知幂等（消息重复不新增治理事实）；
 * - 状态变化通知从迁移事件推导、普通进度不进入通知面；
 * - 通知投递失败不改治理状态、不中断调用方；重复推送按回执去重。
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { insertClaim, insertTask, openMigratedMemoryDb } from '../state/testing.ts';
import { applyTaskTransition } from '../../../src/state/task-machine.ts';
import {
  createStatusService,
  deriveStatusChangeNotifications,
  listExceptionNotifications,
  nextStepForBlockedReason,
  nextStepForTask,
  NOTIFICATION_EVENT_TYPES,
  recordExceptionNotification,
  type NotificationDelivery,
} from '../../../src/services/status.ts';
import { createFakeHost, declareSampleTask, sampleSpec } from '../claims/testing.ts';

/** claims/reviews/children/tasks 现役全部阻塞原因（下一步映射必须全覆盖）。 */
const KNOWN_BLOCKED_REASONS = [
  'trust_gate',
  'retry_exhausted',
  'writable_switch_failed',
  'env_suspend_failed',
  'no_reviewer',
  'review_budget_exhausted',
  'workspace_diverged',
  'env_resume_failed',
  'parent_workspace_diverged',
  'parent_advance_failed',
  'child_claim_failed',
  'orca_task_create_failed',
] as const;

test('已知阻塞原因与全部任务状态都有非空可执行下一步', () => {
  for (const reason of KNOWN_BLOCKED_REASONS) {
    const step = nextStepForBlockedReason(reason);
    assert.ok(step.length > 0, `阻塞原因 ${reason} 缺下一步`);
    assert.ok(!step.includes('未知'), `已知原因 ${reason} 不应落未知分支`);
  }
  const unknown = nextStepForBlockedReason('brand_new_reason');
  assert.ok(unknown.includes('brand_new_reason'), '未知原因的下一步要带原因原文');

  const db = openMigratedMemoryDb();
  const statuses = [
    'DECLARED', 'ACTIVE', 'WAITING_CHILD', 'REVIEW_REQUESTED', 'IN_REVIEW',
    'CHANGES_REQUESTED', 'APPROVED', 'MERGED', 'COMPLETED', 'FAILED', 'CANCELLED', 'SUPERSEDED',
  ] as const;
  for (const [i, status] of statuses.entries()) {
    const taskId = `gt-ns-${i}`;
    insertTask(db, taskId, status);
    assert.ok(nextStepForTask(db, taskId).length > 0, `状态 ${status} 缺下一步`);
  }
  // 阻塞原因优先于状态。
  insertTask(db, 'gt-ns-blocked', 'DECLARED');
  db.prepare('UPDATE tasks SET blocked_reason = ? WHERE task_id = ?').run('trust_gate', 'gt-ns-blocked');
  assert.ok(nextStepForTask(db, 'gt-ns-blocked').includes('信任'), '异常现场的下一步来自阻塞原因映射');
  db.close();
});

test('异常通知幂等：同 dedupeKey 只落一条（消息重复不新增治理事实）', () => {
  const db = openMigratedMemoryDb();
  insertTask(db, 'gt-notify-dup', 'DECLARED');
  const first = recordExceptionNotification(db, {
    taskId: 'gt-notify-dup',
    session: 'cap-coord',
    dedupeKey: 'trust_gate:gcl_x',
    subject: 'worker 启动信任门首死',
    detail: 'state=failed failedStage=trust',
  });
  assert.deepEqual(first, { recorded: true, reason: 'new' });
  const second = recordExceptionNotification(db, {
    taskId: 'gt-notify-dup',
    session: 'cap-coord',
    dedupeKey: 'trust_gate:gcl_x',
    subject: 'worker 启动信任门首死',
    detail: '重复送达的同一条消息',
  });
  assert.deepEqual(second, { recorded: false, reason: 'duplicate' });
  const views = listExceptionNotifications(db, 'gt-notify-dup');
  assert.equal(views.length, 1);
  assert.equal(views[0]?.dedupeKey, 'trust_gate:gcl_x');
  assert.ok(views[0]?.nextStep.includes('信任'), '异常通知携带可执行下一步');
  db.close();
});

test('状态变化通知从迁移事件推导；普通进度事件不进入通知面', () => {
  const db = openMigratedMemoryDb();
  insertTask(db, 'gt-derive', 'DECLARED');
  applyTaskTransition(db, 'gt-derive', 'accept', { actor: 'cap-exec' });
  // 普通进度：claim_worker_start 类自由事件不是迁移。
  db.prepare(
    "INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, 'claim_worker_start', 'cap-coord', '{}', NULL, ?)",
  ).run('gt-derive', new Date().toISOString());
  applyTaskTransition(db, 'gt-derive', 'submit', { actor: 'cap-exec' });

  const all = deriveStatusChangeNotifications(db, 'gt-derive');
  assert.deepEqual(
    all.map((n) => [n.event, n.fromStatus, n.toStatus]),
    [
      ['accept', 'DECLARED', 'ACTIVE'],
      ['submit', 'ACTIVE', 'REVIEW_REQUESTED'],
    ],
  );
  const since = all[0] !== undefined ? all[0].seq : 0;
  assert.deepEqual(
    deriveStatusChangeNotifications(db, 'gt-derive', since).map((n) => n.event),
    ['submit'],
    'sinceSeq 水位之后只返回新增变化',
  );
  db.close();
});

/** 治理表快照：通知推送前后必须逐字节一致。 */
function governanceSnapshot(db: DatabaseSync): string {
  return JSON.stringify(db.prepare('SELECT * FROM tasks ORDER BY task_id').all()) +
    JSON.stringify(db.prepare('SELECT * FROM claims ORDER BY claim_id').all());
}

test('通知投递失败：记 failed 回执、不改治理状态、不中断推送循环', async () => {
  const db = openMigratedMemoryDb();
  insertTask(db, 'gt-notify-fail', 'DECLARED');
  applyTaskTransition(db, 'gt-notify-fail', 'accept', { actor: 'cap-exec' });
  applyTaskTransition(db, 'gt-notify-fail', 'submit', { actor: 'cap-exec' });
  recordExceptionNotification(db, {
    taskId: 'gt-notify-fail',
    session: 'cap-coord',
    dedupeKey: 'no_reviewer:gt-notify-fail',
    subject: '无可用评审者',
    detail: '候选均命中身份禁任',
  });
  const before = governanceSnapshot(db);

  let calls = 0;
  const failing: NotificationDelivery = {
    async deliver() {
      calls += 1;
      throw new Error('模拟投递通道失败');
    },
  };
  const service = createStatusService({ db, config: fakeConfig(), delivery: failing });
  const summary = await service.pushNotifications('gt-notify-fail', 'cap-coord');
  assert.equal(calls, 3, '状态变化 2 条 + 异常 1 条各尝试一次');
  assert.equal(summary.failed, 3);
  assert.equal(summary.delivered, 0);
  assert.equal(summary.ledgerOnly, false);

  const deliveryRows = db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ?')
    .all('gt-notify-fail', NOTIFICATION_EVENT_TYPES.delivery)
    .map((row) => JSON.parse(String(row.payload_json)) as { outcome?: string });
  assert.equal(deliveryRows.length, 3);
  assert.ok(deliveryRows.every((row) => row.outcome === 'failed'));
  assert.equal(governanceSnapshot(db), before, '通知失败不改变治理状态');
  db.close();
});

test('投递幂等：已送达的不再重发；未配置投递面时只落账本', async () => {
  const db = openMigratedMemoryDb();
  insertTask(db, 'gt-notify-ok', 'DECLARED');
  applyTaskTransition(db, 'gt-notify-ok', 'accept', { actor: 'cap-exec' });
  const delivered: string[] = [];
  const delivery: NotificationDelivery = {
    async deliver(input) {
      delivered.push(input.subject);
    },
  };
  const service = createStatusService({ db, config: fakeConfig(), delivery });
  const first = await service.pushNotifications('gt-notify-ok', 'cap-coord');
  assert.equal(first.delivered, 1);
  const second = await service.pushNotifications('gt-notify-ok', 'cap-coord');
  assert.equal(second.attempted, 0, '重复推送按回执去重（消息重复不重发）');
  assert.equal(second.skippedDelivered, 1);
  assert.deepEqual(delivered.length, 1);

  const ledgerOnly = createStatusService({ db, config: fakeConfig() });
  const third = await ledgerOnly.pushNotifications('gt-notify-ok', 'cap-coord');
  assert.deepEqual(third, { attempted: 0, delivered: 0, failed: 0, skippedDelivered: 0, ledgerOnly: true });
  db.close();
});

test('summarize：摘要含阻塞原因、下一步与两类通知（普通进度不在内）', async () => {
  const host = createFakeHost();
  try {
    await declareSampleTask(host, sampleSpec({ taskId: 'gt-summarize' }));
    insertClaim(host.db, 'gc-sum', 'gt-summarize', 'DISPATCHED');
    host.db.prepare('UPDATE tasks SET current_claim_id = ?, blocked_reason = ? WHERE task_id = ?').run(
      'gc-sum',
      'trust_gate',
      'gt-summarize',
    );
    const summary = createStatusService({ db: host.db, config: host.config }).summarize('gt-summarize');
    assert.equal(summary.task.taskId, 'gt-summarize');
    assert.equal(summary.task.blockedReason, 'trust_gate');
    assert.equal(summary.currentClaim?.claimId, 'gc-sum');
    assert.ok(summary.nextStep.includes('信任'));
    const exception = summary.notifications.find((n) => 'dedupeKey' in n);
    assert.equal(exception, undefined, '未被记录的阻塞不伪造通知');
    recordExceptionNotification(host.db, {
      taskId: 'gt-summarize',
      session: 'cap-coord',
      dedupeKey: 'trust_gate:gc-sum',
      subject: 'worker 启动信任门首死',
      detail: 'state=failed failedStage=trust',
    });
    const updated = createStatusService({ db: host.db, config: host.config }).summarize('gt-summarize');
    const recorded = updated.notifications.find((n) => 'dedupeKey' in n);
    assert.ok(recorded !== undefined, '异常通知进入摘要');
  } finally {
    host.dispose();
  }
});

function fakeConfig() {
  return {
    schemaVersion: 1 as const,
    repos: [{ repoId: 'demo', hostPath: '/tmp/gov-status-test-repo', targets: ['main'] }],
    archiveRoot: '/tmp/gov-status-test-archive',
  };
}
