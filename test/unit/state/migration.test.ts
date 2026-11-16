import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase, withTransaction } from '../../../src/db/database.ts';
import { MIGRATIONS, migrate } from '../../../src/db/migrations.ts';
import { GovError } from '../../../src/domain/errors.ts';
import { assertWriteRejects, T0, insertTask, openMigratedMemoryDb, openMigratedTmpDb } from './testing.ts';

const EXPECTED_TABLES = [
  'tasks',
  'acceptance_criteria',
  'claims',
  'workspaces',
  'submissions',
  'reviews',
  'findings',
  'evidence',
  'merges',
  'operations',
  'events',
  'capabilities',
  // 迁移 2（T3.3 §8.6）：资源台账。
  'cleanup_items',
  // 迁移 4（P1.2）：工作流档案（状态行、四类证据、操作员豁免）。
  'workflow_states',
  'workflow_evidence',
  'operator_exemptions',
];

function objectNames(db: ReturnType<typeof openDatabase>, kind: 'table' | 'index' | 'trigger') {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%'")
    .all(kind)
    .map((row) => String(row.name))
    .sort();
}

test('migrate 建齐 §6.2 全部 16 张记录表 + migrations + 业务索引与触发器', () => {
  const db = openMigratedMemoryDb();
  const tables = objectNames(db, 'table');
  for (const name of [...EXPECTED_TABLES, 'migrations']) {
    assert.ok(tables.includes(name), `缺表: ${name}`);
  }
  assert.equal(tables.length, EXPECTED_TABLES.length + 1);

  const indexes = objectNames(db, 'index');
  for (const name of [
    'uq_claims_live_per_task',
    'uq_submissions_claim_commit',
    'uq_reviews_conclusive_per_submission',
    'uq_operations_request',
    'ix_cleanup_items_task',
    'ix_workflow_evidence_task',
    'ix_operator_exemptions_task',
  ]) {
    assert.ok(indexes.includes(name), `缺索引: ${name}`);
  }

  const triggers = objectNames(db, 'trigger');
  for (const name of [
    'trg_operations_request_hash_insert_guard',
    'trg_operations_request_hash_update_guard',
  ]) {
    assert.ok(triggers.includes(name), `缺触发器: ${name}`);
  }
});

test('重复 migrate 幂等：同连接二次执行无新增', () => {
  const db = openMigratedMemoryDb();
  migrate(db);
  migrate(db);
  const rows = db.prepare('SELECT id FROM migrations ORDER BY id').all();
  assert.deepEqual(
    rows.map((row) => Number(row.id)),
    MIGRATIONS.map((m) => m.id),
  );
});

test('重启后重新打开：迁移幂等且既有数据完好', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gov-restart-'));
  const file = join(dir, 'gov.db');
  try {
    const first = openDatabase(file);
    migrate(first);
    insertTask(first, 'gt-restart');
    first.close();

    const reopened = openDatabase(file);
    migrate(reopened);
    const rows = reopened.prepare('SELECT id FROM migrations ORDER BY id').all();
    assert.deepEqual(
      rows.map((row) => Number(row.id)),
      MIGRATIONS.map((m) => m.id),
    );
    assert.ok(reopened.prepare("SELECT 1 AS ok FROM tasks WHERE task_id = 'gt-restart'").get());
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移集 id 从 1 起连续（前缀校验的前提）', () => {
  MIGRATIONS.forEach((migration, i) => {
    assert.equal(migration.id, i + 1);
  });
});

test('降级打开（库中有本程序未知的迁移 id）抛 E_DB_MIGRATION', () => {
  const db = openMigratedMemoryDb();
  db.prepare('INSERT INTO migrations (id, applied_at) VALUES (?, ?)').run(99, T0);
  assert.throws(
    () => migrate(db),
    (err: unknown) => {
      assert.ok(err instanceof GovError);
      assert.equal(err.code, 'E_DB_MIGRATION');
      assert.ok(err.message.includes('迁移版本不一致'));
      return true;
    },
  );
});

test('迁移漂移（跳号导致已应用序列非前缀）抛 E_DB_MIGRATION', () => {
  const db = openMigratedMemoryDb();
  db.exec('DELETE FROM migrations');
  db.prepare('INSERT INTO migrations (id, applied_at) VALUES (?, ?)').run(2, T0);
  assert.throws(
    () => migrate(db),
    (err: unknown) => {
      assert.ok(err instanceof GovError);
      assert.equal(err.code, 'E_DB_MIGRATION');
      return true;
    },
  );
});

test('文件库打开即 WAL + 外键强制', () => {
  const tmp = openMigratedTmpDb();
  const journal = tmp.db.prepare('PRAGMA journal_mode').get();
  const fk = tmp.db.prepare('PRAGMA foreign_keys').get();
  assert.equal(String(journal?.journal_mode), 'wal');
  assert.equal(Number(fk?.foreign_keys), 1);
  tmp.close();
});

// ---------------------------------------------------------------------------
// 迁移 3（P1.1）：cleanup_items kind 扩展 run-root/artifact-root（表重建）
// ---------------------------------------------------------------------------

test('迁移 3 升级路径：迁移 2 的既有台账行原样保留，新 kind 可写入，索引重建', () => {
  const db = openDatabase(':memory:');
  // 手工铺到迁移 2（模拟旧版本库），并预置一行旧 kind 台账。migrations 表由
  // migrate() 自建（不在任何迁移 SQL 内），此处同样手工补齐。
  db.exec('CREATE TABLE IF NOT EXISTS migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  db.exec(MIGRATIONS[0]!.sql);
  db.exec(MIGRATIONS[1]!.sql);
  db.prepare('INSERT INTO migrations (id, applied_at) VALUES (1, ?)').run(T0);
  db.prepare('INSERT INTO migrations (id, applied_at) VALUES (2, ?)').run(T0);
  db.prepare(
    "INSERT INTO cleanup_items (id, kind, ref_id, task_id, expected_state, status, last_error, created_at, updated_at) VALUES ('gci-old', 'env', 'env-1', 'gt-old', 'destroyed', 'done', NULL, ?, ?)",
  ).run(T0, T0);

  migrate(db);

  const oldRow = db.prepare("SELECT kind, status FROM cleanup_items WHERE id = 'gci-old'").get();
  assert.deepEqual([String(oldRow?.kind), String(oldRow?.status)], ['env', 'done'], '旧数据经表重建后保留');

  // 新 kind 通过 CHECK；迁移 3 后 run-root/artifact-root 可登记。
  db.prepare(
    "INSERT INTO cleanup_items (id, kind, ref_id, task_id, expected_state, status, created_at, updated_at) VALUES ('gci-run', 'run-root', '/tmp/x', 'gt-new', 'destroyed', 'pending', ?, ?)",
  ).run(T0, T0);
  db.prepare(
    "INSERT INTO cleanup_items (id, kind, ref_id, task_id, expected_state, status, created_at, updated_at) VALUES ('gci-art', 'artifact-root', '/srv/d', 'gt-new', 'retained', 'pending', ?, ?)",
  ).run(T0, T0);
  assert.throws(() =>
    db.prepare(
      "INSERT INTO cleanup_items (id, kind, ref_id, task_id, expected_state, status, created_at, updated_at) VALUES ('gci-bad', 'bogus', 'x', 'gt-new', 'x', 'pending', ?, ?)",
    ).run(T0, T0),
  /CHECK constraint failed/, '未知 kind 仍被 CHECK 拒绝');

  assert.ok(objectNames(db, 'index').includes('ix_cleanup_items_task'), '任务索引随表重建恢复');
  db.close();
});

test('迁移 3 幂等：升级后重复 migrate 不再改表、数据不动', () => {
  const db = openMigratedMemoryDb();
  db.prepare(
    "INSERT INTO cleanup_items (id, kind, ref_id, task_id, expected_state, status, created_at, updated_at) VALUES ('gci-idem', 'run-root', '/tmp/y', 'gt-idem', 'destroyed', 'pending', ?, ?)",
  ).run(T0, T0);
  migrate(db);
  migrate(db);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM cleanup_items WHERE id = 'gci-idem'").get()?.c, 1);
  db.close();
});

// ---------------------------------------------------------------------------
// 迁移 4（P1.2）：workflow_states / workflow_evidence / operator_exemptions
// ---------------------------------------------------------------------------

test('迁移 4 升级路径：迁移 3 库上建三表，枚举/外键/自引用约束生效', () => {
  const db = openDatabase(':memory:');
  db.exec('CREATE TABLE IF NOT EXISTS migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  db.exec(MIGRATIONS[0]!.sql);
  db.exec(MIGRATIONS[1]!.sql);
  db.exec(MIGRATIONS[2]!.sql);
  db.prepare('INSERT INTO migrations (id, applied_at) VALUES (1, ?)').run(T0);
  db.prepare('INSERT INTO migrations (id, applied_at) VALUES (2, ?)').run(T0);
  db.prepare('INSERT INTO migrations (id, applied_at) VALUES (3, ?)').run(T0);
  insertTask(db, 'gt-wf-up');

  migrate(db);

  // work_type 枚举：engineering 拒（工作流档案只属 research/experiment）。
  db.prepare(
    "INSERT INTO workflow_states (task_id, work_type, status, updated_at) VALUES ('gt-wf-up', 'research', 'COLLECTING', ?)",
  ).run(T0);
  assertWriteRejects(
    db,
    "INSERT INTO workflow_states (task_id, work_type, status, updated_at) VALUES ('gt-wf-up-2', 'engineering', 'ACTIVE', ?)",
    [T0],
    'CHECK constraint failed',
    'engineering 不得写入 workflow_states',
  );

  // 四类证据枚举 + 自引用修正链 + 任务外键。
  db.prepare(
    "INSERT INTO workflow_evidence (evidence_id, task_id, kind, payload_json, recorded_by, recorded_at) VALUES ('gwe-1', 'gt-wf-up', 'decision', '{}', 'op', ?)",
  ).run(T0);
  db.prepare(
    "INSERT INTO workflow_evidence (evidence_id, task_id, kind, payload_json, corrects_evidence_id, recorded_by, recorded_at) VALUES ('gwe-2', 'gt-wf-up', 'decision', '{}', 'gwe-1', 'op', ?)",
  ).run(T0);
  assertWriteRejects(
    db,
    "INSERT INTO workflow_evidence (evidence_id, task_id, kind, payload_json, recorded_by, recorded_at) VALUES ('gwe-bad', 'gt-wf-up', 'intuition', '{}', 'op', ?)",
    [T0],
    'CHECK constraint failed',
    '未知证据类别必须被 CHECK 拒绝',
  );
  assertWriteRejects(
    db,
    "INSERT INTO workflow_evidence (evidence_id, task_id, kind, payload_json, corrects_evidence_id, recorded_by, recorded_at) VALUES ('gwe-orphan', 'gt-wf-up', 'decision', '{}', 'gwe-none', 'op', ?)",
    [T0],
    'FOREIGN KEY',
    '修正引用必须指向已存在的证据行',
  );
  assertWriteRejects(
    db,
    "INSERT INTO workflow_evidence (evidence_id, task_id, kind, payload_json, recorded_by, recorded_at) VALUES ('gwe-fk', 'gt-none', 'metric', '{}', 'op', ?)",
    [T0],
    'FOREIGN KEY',
    '证据行必须归属真实任务',
  );

  // 豁免三要素列存在且非空约束由服务层把门；此处验证表可用 + 任务外键。
  db.prepare(
    "INSERT INTO operator_exemptions (exemption_id, task_id, gate, operator, reason, exempted_at) VALUES ('gox-1', 'gt-wf-up', 'review_accept', 'op-1', '人工裁量', ?)",
  ).run(T0);
  assertWriteRejects(
    db,
    "INSERT INTO operator_exemptions (exemption_id, task_id, gate, operator, reason, exempted_at) VALUES ('gox-fk', 'gt-none', 'review_accept', 'op-1', 'x', ?)",
    [T0],
    'FOREIGN KEY',
    '豁免行必须归属真实任务',
  );
  db.close();
});

test('迁移 4 幂等：升级后重复 migrate 数据不动', () => {
  const db = openMigratedMemoryDb();
  insertTask(db, 'gt-wf-idem');
  db.prepare(
    "INSERT INTO workflow_states (task_id, work_type, status, updated_at) VALUES ('gt-wf-idem', 'experiment', 'RUNNING', ?)",
  ).run(T0);
  migrate(db);
  migrate(db);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM workflow_states").get()?.c, 1);
  assert.equal(
    String(db.prepare("SELECT status FROM workflow_states WHERE task_id = 'gt-wf-idem'").get()?.status),
    'RUNNING',
  );
  db.close();
});

test('withTransaction：成功提交、抛错整体回滚', () => {
  const db = openMigratedMemoryDb();
  withTransaction(db, (tx) => {
    insertTask(tx, 'gt-tx-ok');
  });
  assert.ok(db.prepare("SELECT 1 AS ok FROM tasks WHERE task_id = 'gt-tx-ok'").get());

  assert.throws(() =>
    withTransaction(db, (tx) => {
      insertTask(tx, 'gt-tx-bad');
      throw new Error('boom');
    }),
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE task_id = 'gt-tx-bad'").get()?.c,
    0,
  );
  // 回滚后连接可继续正常使用（无悬挂事务）。
  withTransaction(db, (tx) => {
    insertTask(tx, 'gt-tx-after');
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM tasks').get()?.c, 2);
});
