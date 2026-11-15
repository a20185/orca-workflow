/**
 * T6.2 生产 JjChildAdvancePort 集成测试（真实 jj CLI；src/adapters/jj.ts 的
 * isAncestorOrEqual / advanceWorkingCopy，语义与 T4.2 children 夹具同口径但
 * 直接打生产适配器）：
 * - 祖先 / 相等 / 非祖先三态判定（`a::b` 区间非空口径）；
 * - expectedCurrent 不匹配拒绝覆盖（E_JJ_TARGET_MOVED，工作副本原地不动）；
 * - 成功快进返回工作副本新锚与 op 回执。
 *
 * 资源边界：/tmp 临时 colocated 仓 + 一个临时 workspace，结束回基准；不依赖
 * Orca/Docker，独立于 children.test.ts 的共享轨道。
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createJjAdapter, JjAdapterError } from '../../../src/adapters/jj.ts';
import type { GovConfig } from '../../../src/config.ts';

const execFileAsync = promisify(execFile);

function resolveJjBin(): string {
  const envBin = process.env['GOV_IT_JJ_BIN'];
  if (envBin !== undefined && envBin.length > 0) {
    return envBin;
  }
  for (const candidate of ['/opt/homebrew/bin/jj', '/usr/local/bin/jj']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'jj';
}

const jjBin = resolveJjBin();
const stamp = `${Date.now()}`;
const tmpRoot = fs.mkdtempSync(join('/', 'tmp', `gov-t62it-${stamp}-`));
const repoDir = join(tmpRoot, 'repo');
const wsParentDir = join(tmpRoot, 'ws-parent');

const config: GovConfig = {
  schemaVersion: 1,
  repos: [{ repoId: 'it-repo', hostPath: repoDir, targets: ['main'] }],
  archiveRoot: join(tmpRoot, 'archive'),
};

const adapter = createJjAdapter({ repoRoot: repoDir, config });

function jjRaw(dir: string, args: readonly string[]): Promise<{ stdout: string }> {
  return execFileAsync(jjBin, [...args], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
}

async function rawCommitId(dir: string, revset: string): Promise<string> {
  const { stdout } = await jjRaw(dir, ['log', '-r', revset, '--no-graph', '-T', 'commit_id']);
  const id = stdout.trim();
  assert.match(id, /^[0-9a-f]{40}$/, `raw revset ${revset} 应解析到 commit id`);
  return id;
}

function expectJjError(fn: () => unknown | Promise<unknown>): Promise<JjAdapterError> {
  return Promise.resolve()
    .then(fn)
    .then(
      () => {
        throw new Error('预期 JjAdapterError，实际正常返回');
      },
      (err: unknown) => {
        assert.ok(err instanceof JjAdapterError, `预期 JjAdapterError，实际: ${String(err)}`);
        return err;
      },
    );
}

// 跨用例锚：base（main 上的基线）、child（子任务提交，base 的后代）、
// parentRevision（父工作副本自己的工作副本锚——workspace add 在 rev 之上生成
// 新工作副本提交，与 children 流程「拆分时快照锁定」同口径）。
const anchors = { base: '', child: '', parentRevision: '' };

after(async () => {
  try {
    await adapter.workspaceForget('ws-parent').catch(() => undefined);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('铺轨：colocated 仓 + base/child 两代提交 + 父工作副本锚定', async () => {
  await jjRaw(tmpRoot, ['git', 'init', '--colocate', repoDir]);
  fs.mkdirSync(join(repoDir, 'src', 'a'), { recursive: true });
  fs.writeFileSync(join(repoDir, 'src', 'a', 'keep.txt'), 'base\n');
  await jjRaw(repoDir, ['commit', '-m', 'base']);
  anchors.base = await rawCommitId(repoDir, '@-');
  await jjRaw(repoDir, ['bookmark', 'create', 'main', '-r', anchors.base]);

  fs.writeFileSync(join(repoDir, 'src', 'a', 'child.txt'), 'child\n');
  await jjRaw(repoDir, ['commit', '-m', 'child']);
  anchors.child = await rawCommitId(repoDir, '@-');
  assert.notEqual(anchors.child, anchors.base);

  await adapter.workspaceAdd({ name: 'ws-parent', path: wsParentDir, rev: anchors.base });
  // workspace add 后 @ 是 base 之上的新工作副本提交（含空 WIP 的锚）。
  anchors.parentRevision = await rawCommitId(wsParentDir, '@');
  assert.notEqual(anchors.parentRevision, anchors.base);
});

test('isAncestorOrEqual：相等、祖先为 true；反向非祖先为 false', async () => {
  const equal = await adapter.isAncestorOrEqual({ ancestor: anchors.base, descendant: anchors.base });
  assert.deepEqual(equal, { ok: true, result: true }, '相等即真');

  const ancestor = await adapter.isAncestorOrEqual({ ancestor: anchors.base, descendant: anchors.child });
  assert.deepEqual(ancestor, { ok: true, result: true }, 'base 是 child 的祖先');

  const reverse = await adapter.isAncestorOrEqual({ ancestor: anchors.child, descendant: anchors.base });
  assert.deepEqual(reverse, { ok: true, result: false }, '反向非祖先为假');
});

test('advanceWorkingCopy：expectedCurrent 不匹配拒绝覆盖（E_JJ_TARGET_MOVED，副本不动）', async () => {
  const wrong = 'f'.repeat(40);
  const err = await expectJjError(() =>
    adapter.advanceWorkingCopy({ dir: wsParentDir, rev: anchors.child, expectedCurrent: wrong }),
  );
  assert.equal(err.code, 'E_JJ_TARGET_MOVED');
  assert.equal(err.detail.current, anchors.parentRevision);
  assert.equal(err.detail.expected, wrong);
  const still = await rawCommitId(wsParentDir, '@');
  assert.equal(still, anchors.parentRevision, '拒绝路径不得移动工作副本');
});

test('advanceWorkingCopy：expectedCurrent 匹配时快进成功，返回新锚与 op 回执', async () => {
  const result = await adapter.advanceWorkingCopy({
    dir: wsParentDir,
    rev: anchors.child,
    expectedCurrent: anchors.parentRevision,
  });
  assert.equal(result.ok, true);
  assert.equal(result.commitId, anchors.child, '工作副本新锚即目标提交');
  assert.ok(result.opIds.length > 0, '必须携带 op 回执');
  for (const opId of result.opIds) {
    assert.match(opId, /^[0-9a-f]{48,}$/, `op id 形态: ${opId}`);
  }
  const after = await rawCommitId(wsParentDir, '@');
  assert.equal(after, anchors.child);
});

test('快进后再推进：旧锁定版本已失配，同样拒绝（不二次覆盖）', async () => {
  const err = await expectJjError(() =>
    adapter.advanceWorkingCopy({ dir: wsParentDir, rev: anchors.base, expectedCurrent: anchors.parentRevision }),
  );
  assert.equal(err.code, 'E_JJ_TARGET_MOVED');
  assert.equal(err.detail.current, anchors.child, '报出现值，供调用方改锚重试');
});
