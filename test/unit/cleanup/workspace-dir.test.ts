/**
 * 删除 gov 的工作区目录（cleanup.ts 的 removeGovWorkspaceDir，认领回滚、建评审失败、恢复面
 * 标记失败、任务收尾四处共用）。
 *
 * 以前七处各写一遍「拿配置里的仓库路径拼出 .gov-workspaces，再和 realpath 之后的工作区路径比
 * 前缀」，比不上就跳过删除，也不报错。配置里的仓库路径是符号链接时一定比不上（2026-11-29 实测：
 * /tmp 和 /private/tmp），目录就留下来了。现在比较之前先把拼出来的根换成真实路径；仍然比不上
 * 时不删，把原因返回给调用方。
 *
 * macOS 的系统临时目录本身就是符号链接（/tmp、/var → /private/…），所以这里再另建一个符号链接，
 * 保证用例在哪个系统上都是带着符号链接走的。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { GovError } from '../../../src/domain/errors.ts';
import { declareTask } from '../../../src/services/tasks.ts';
import { createClaimService } from '../../../src/services/claims.ts';
import { archiveTask, removeGovWorkspaceDir, runCleanup, scheduleCleanup } from '../../../src/services/cleanup.ts';
import { READY_SCREEN, TerminalSettlementOrca } from '../command-launch/testing.ts';
import { createFakeHost, sampleSpec, type FakeHost } from '../claims/testing.ts';

interface Sandbox {
  /** 真实的仓库目录。 */
  readonly realRepo: string;
  /** 指向真实仓库目录的符号链接，配置里写它。 */
  readonly linkedRepo: string;
  /** 不在仓库下的目录，用来测守卫拦住的情况。 */
  readonly elsewhere: string;
  dispose(): void;
}

function sandbox(t: TestContext): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-wsdir-test-'));
  const realRepo = path.join(root, 'real', 'repo');
  fs.mkdirSync(realRepo, { recursive: true });
  const linkedRepo = path.join(root, 'link-to-repo');
  fs.symlinkSync(realRepo, linkedRepo, 'dir');
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(path.join(elsewhere, 'ws-outside'), { recursive: true });
  fs.writeFileSync(path.join(elsewhere, 'ws-outside', 'keep.txt'), 'keep');
  const sandbox: Sandbox = {
    realRepo,
    linkedRepo,
    elsewhere,
    dispose(): void {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
  t.after(() => sandbox.dispose());
  return sandbox;
}

function makeWorkspace(parent: string, name: string): string {
  const dir = path.join(parent, '.gov-workspaces', name);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  return fs.realpathSync(dir);
}

test('配置里的仓库路径是符号链接：工作区在 gov 的工作区根下，删掉', async (t) => {
  const s = sandbox(t);
  const workspace = makeWorkspace(s.realRepo, 'ws-1');
  assert.ok(!workspace.startsWith(`${s.linkedRepo}/`), '用例的前提：拼出来的路径和工作区的真实路径前缀对不上');

  const problem = await removeGovWorkspaceDir({ workspaceHostPath: workspace, repoHostPath: s.linkedRepo });

  assert.equal(problem, null);
  assert.equal(fs.existsSync(workspace), false, '目录已删除');
});

test('工作区根还不存在时对仓库路径做 realpath，再拼上根', async (t) => {
  const s = sandbox(t);
  // 工作区根还不存在，工作区路径自然也还不存在：删除视为完成。工作区路径是真实路径，和 gov
  // 记在工作区行里的一样。
  const missing = path.join(fs.realpathSync(s.realRepo), '.gov-workspaces', 'ws-not-created');
  assert.equal(await removeGovWorkspaceDir({ workspaceHostPath: missing, repoHostPath: s.linkedRepo }), null);
  // 仓库路径带 .. 和符号链接：对它做 realpath 之后再拼上根，和工作区的真实路径对得上。
  const workspace = makeWorkspace(s.realRepo, 'ws-2');
  assert.equal(await removeGovWorkspaceDir({ workspaceHostPath: workspace, repoHostPath: path.join(s.linkedRepo, '..', 'link-to-repo') }), null);
  assert.equal(fs.existsSync(workspace), false);
});

test('工作区不在 gov 的工作区根下：不删，返回原因', async (t) => {
  const s = sandbox(t);
  const outside = fs.realpathSync(path.join(s.elsewhere, 'ws-outside'));

  const problem = await removeGovWorkspaceDir({ workspaceHostPath: outside, repoHostPath: s.linkedRepo });

  assert.ok(problem !== null, '应当返回原因');
  assert.ok(problem.includes('工作区不在 gov 的工作区根下，没有删除'), String(problem));
  assert.ok(problem.includes(outside), String(problem));
  assert.equal(fs.existsSync(path.join(outside, 'keep.txt')), true, '目录没有动');
});

test('仓库路径不存在：不删，返回原因', async (t) => {
  const s = sandbox(t);
  const outside = fs.realpathSync(path.join(s.elsewhere, 'ws-outside'));

  const problem = await removeGovWorkspaceDir({
    workspaceHostPath: outside,
    repoHostPath: path.join(s.elsewhere, 'no-such-repo'),
  });

  assert.ok(problem !== null);
  assert.ok(problem.includes('找不到仓库目录'), String(problem));
  assert.equal(fs.existsSync(path.join(outside, 'keep.txt')), true);
});

test('删除时遇到别的错误照抛，不把它当成原因字符串咽下去', async (t) => {
  if (process.getuid?.() === 0) {
    t.skip('root 不受目录权限位约束，这条用例造不出删除失败');
    return;
  }
  const s = sandbox(t);
  const workspace = makeWorkspace(s.realRepo, 'ws-ro');
  // 工作区根不可写：目录里面的内容删得掉，最后删它自己这一步失败，错误不是 ENOTEMPTY。
  const wsRoot = path.dirname(workspace);
  fs.chmodSync(wsRoot, 0o500);
  try {
    await assert.rejects(
      removeGovWorkspaceDir({ workspaceHostPath: workspace, repoHostPath: s.linkedRepo }),
      (err: unknown) => {
        const code = (err as NodeJS.ErrnoException).code;
        return code === 'EACCES' || code === 'EPERM' || code === 'ENOTEMPTY';
      },
      '删除失败要抛出来',
    );
  } finally {
    fs.chmodSync(wsRoot, 0o700);
  }
});

// ---------------------------------------------------------------------------
// 调用方：回滚错误里记下原因，清理项记失败
// ---------------------------------------------------------------------------

function taskEvents(host: FakeHost, taskId: string, type: string): Record<string, unknown>[] {
  return host.db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC')
    .all(taskId, type)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
}

test('认领准备失败回滚：配置里的仓库路径是符号链接时，工作区目录也删掉', async (t) => {
  const s = sandbox(t);
  const host = createFakeHost({ stepTimeoutMs: 200 });
  t.after(() => host.dispose());
  // 让假 jj 把工作区建在用例自己的仓库下：经过符号链接建，假件记下的是真实路径。
  const linkedRepo = s.linkedRepo;
  const real = s.realRepo;
  host.jj.workspaceAdd = async (input) => {
    fs.mkdirSync(path.join(real, '.gov-workspaces'), { recursive: true });
    const dir = fs.mkdtempSync(path.join(linkedRepo, '.gov-workspaces', `${input.name}-`));
    host.jj.createdDirs.push(fs.realpathSync(dir));
    return { ok: true, name: input.name, path: dir, opIds: ['op-add'] };
  };
  const firstRepo = host.config.repos[0];
  assert.ok(firstRepo !== undefined);
  host.config.repos[0] = { repoId: firstRepo.repoId, hostPath: linkedRepo, targets: [...firstRepo.targets] };
  const taskId = 'gt-wsdir-rollback';
  await declareTask({ db: host.db, config: host.config, orca: host.orca }, { spec: sampleSpec({ taskId }), session: 'cap-decl' });
  host.env.failNextCreate = new GovError('E_ENV_CREATE_FAILED', '剧本注入的建容器失败');

  let caught: unknown;
  try {
    await createClaimService({ ...host.deps, db: host.db, config: host.config }).claim('cap-coord', { taskId });
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof GovError, `应当失败: ${String(caught)}`);
  assert.equal(caught.code, 'E_CLAIM_PREP_FAILED');
  assert.ok(!caught.message.includes('回滚残误'), `目录删掉了，没有残误: ${caught.message}`);
  assert.equal(host.jj.createdDirs.length, 1);
  assert.equal(fs.existsSync(host.jj.createdDirs[0] ?? ''), false, '工作区目录已删除');
  assert.deepEqual(taskEvents(host, taskId, 'claim_released').map((event) => event['stage']), ['prepare']);
  const workspace = host.db.prepare('SELECT cleanup_status FROM workspaces').get();
  assert.equal(String(workspace?.cleanup_status), 'rolled_back');
});

test('认领准备失败回滚：工作区不在 gov 的工作区根下时不删，原因记进回滚错误', async (t) => {
  const s = sandbox(t);
  const host = createFakeHost({ stepTimeoutMs: 200 });
  t.after(() => host.dispose());
  // 适配器回了一个异位路径（不在 .gov-workspaces 下）：宁可残留，也不误删。
  const stray = path.join(s.elsewhere, 'ws-stray');
  fs.mkdirSync(path.join(stray, 'src'), { recursive: true });
  fs.writeFileSync(path.join(stray, 'src', 'a.ts'), 'x');
  host.jj.workspaceAdd = async (input) => ({ ok: true, name: input.name, path: stray, opIds: ['op-add'] });
  const taskId = 'gt-wsdir-rollback-outside';
  await declareTask({ db: host.db, config: host.config, orca: host.orca }, { spec: sampleSpec({ taskId }), session: 'cap-decl' });
  host.env.failNextCreate = new GovError('E_ENV_CREATE_FAILED', '剧本注入的建容器失败');

  let caught: unknown;
  try {
    await createClaimService({ ...host.deps, db: host.db }).claim('cap-coord', { taskId });
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof GovError, `应当失败: ${String(caught)}`);
  assert.ok(caught.message.includes('回滚残误'), caught.message);
  assert.ok(caught.message.includes('工作区不在 gov 的工作区根下，没有删除'), caught.message);
  assert.ok(caught.message.includes(fs.realpathSync(stray)), caught.message);
  assert.equal(fs.existsSync(path.join(stray, 'src', 'a.ts')), true, '异位目录没有动');
  // 认领行照样回滚，任务回到可认领；目录留在原地的原因只在上面那条错误信息里。
  assert.equal(host.db.prepare('SELECT COUNT(*) AS c FROM claims').get()?.c, 0);
  assert.equal(host.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status, 'DECLARED');
});

test('任务收尾的工作区项：工作区不在 gov 的工作区根下时这一项记失败，写明原因，不记成已回收', async (t) => {
  const s = sandbox(t);
  const host = createFakeHost({ stepTimeoutMs: 200 });
  t.after(() => host.dispose());
  const orca = new TerminalSettlementOrca();
  const taskId = 'gt-wsdir-cleanup-outside';
  await declareTask(
    { db: host.db, config: host.config, orca },
    { spec: { ...sampleSpec({ taskId }), agentPolicy: { executor: { agent: 'claude', command: 'cglm --model glm-5.4 --effort low' }, reviewer: 'claude' } }, session: 'cap-decl' },
  );
  orca.terminals.screens = [READY_SCREEN];
  const claim = await createClaimService({ ...host.deps, db: host.db, orca, commandReadyTimeoutMs: 200 }).claim('cap-coord', { taskId });
  assert.ok(claim.workType === 'engineering');
  host.db.prepare('UPDATE tasks SET status = ? WHERE task_id = ?').run('CANCELLED', taskId);
  // 工作区行的路径被改到了仓库之外。
  const outside = fs.realpathSync(path.join(s.elsewhere, 'ws-outside'));
  host.db.prepare('UPDATE workspaces SET host_path = ? WHERE workspace_id = ?').run(outside, claim.workspace.workspaceId);
  const deps = { db: host.db, config: host.config, jj: host.jj, env: host.env, orca, stepTimeoutMs: 200 };
  scheduleCleanup(deps, taskId, { kind: 'full' }, 'gov-op');
  await archiveTask(deps, { taskId, actor: 'gov-op' });

  const receipt = await runCleanup(deps, { taskId, actor: 'gov-op' });

  const workspaceItem = receipt.items.find((item) => item.kind === 'workspace');
  assert.equal(workspaceItem?.status, 'failed', JSON.stringify(receipt.items));
  assert.ok(String(workspaceItem?.lastError).includes('工作区目录没有删除'), String(workspaceItem?.lastError));
  assert.ok(String(workspaceItem?.lastError).includes('工作区不在 gov 的工作区根下'), String(workspaceItem?.lastError));
  assert.equal(fs.existsSync(path.join(outside, 'keep.txt')), true, '目录没有动');
  assert.equal(host.db.prepare('SELECT cleanup_status FROM workspaces').get()?.cleanup_status, null, '没有记成已回收');
  assert.equal(host.db.prepare('SELECT blocked_reason FROM tasks WHERE task_id = ?').get(taskId)?.blocked_reason, 'cleanup_pending');
});
