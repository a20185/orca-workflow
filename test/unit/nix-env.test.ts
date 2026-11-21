import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { chmod, lstat, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const flakeDir = join(repoRoot, 'deploy/nix');

/** 运行 gov-nix，返回退出码与 stdout/stderr（不抛错，供失败关闭断言）。 */
async function runGovNix(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const r = await exec(script, args, { env: { ...process.env, ...env } });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

/** 解析 gov-nix 的单行 JSON 回执并断言「stdout 恰好一行 JSON」契约。 */
function parseReceipt(stdout: string, label: string): Record<string, unknown> {
  const lines = stdout.split('\n').filter((l) => l.length > 0);
  assert.equal(lines.length, 1, `${label} stdout 应只有一行 JSON，实际：${stdout}`);
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}

const hasNix = await exec('nix', ['--version'])
  .then(() => true)
  .catch(() => false);

/**
 * 测试替身 nix：只模拟 gov-nix 依赖的 nix 子集（version/config show/
 * eval 两个探针/build -o/develop -c），调用参数落 GOV_STUB_LOG。替身只在
 * 测试临时目录里存在，不进入交付面；行为开关（GOV_STUB_*）逐用例注入。
 */
const STUB_NIX = `#!/bin/bash
printf '%s\\n' "$*" >> "$GOV_STUB_LOG"
if [ -n "\${GOV_STUB_VERSION:-}" ]; then echo "nix (Nix) \${GOV_STUB_VERSION}"; exit 0; fi
case "$*" in
  --version)
    echo "nix (Nix) 2.28.3" ;;
  *'config show system'*)
    echo "system = aarch64-darwin" ;;
  *'probe.toolPackageNames'*)
    if [ "\${GOV_STUB_EVAL_MODE:-}" = stale ]; then
      echo "error: flake input requires lock file changes (use -r to recreate)" >&2; exit 1
    fi
    if [ "\${GOV_STUB_EVAL_MODE:-}" = error ]; then
      echo "error: undefined variable 'foo'" >&2; exit 1
    fi
    echo '["nodejs_24","git","jujutsu","ripgrep"]' ;;
  *'probe.results.aarch64-darwin'*)
    if [ "\${GOV_STUB_RESULTS_MODE:-}" = missing ]; then
      echo '{"nodejs_24":true,"git":true,"jujutsu":false,"ripgrep":true}'
    else
      echo '{"nodejs_24":true,"git":true,"jujutsu":true,"ripgrep":true}'
    fi ;;
  *build*)
    if [ "\${GOV_STUB_BUILD_FAIL:-}" = 1 ]; then echo "error: build failed" >&2; exit 1; fi
    out=""; prev=""
    for a in "$@"; do if [ "$prev" = "-o" ]; then out="$a"; fi; prev="$a"; done
    rm -f "$out"
    ln -s /nix/store/aaaaaaaa-stub-gov-task-tools "$out" ;;
  *develop*)
    saw_c=0; cmd=()
    for a in "$@"; do
      if [ "$saw_c" = 1 ]; then cmd+=("$a"); continue; fi
      if [ "$a" = "-c" ]; then saw_c=1; fi
    done
    if [ "$saw_c" = 1 ]; then exec "\${cmd[@]}"; fi
    exit 0 ;;
  *)
    echo "stub nix: unhandled args: $*" >&2; exit 64 ;;
esac
`;

/** 组装一次性环境：deploy/nix 临时副本（可选带 flake.lock）+ stub nix + 空状态。 */
async function makeEnv(opts: { withLock: boolean }) {
  const base = await mkdtemp(join(tmpdir(), 'gov-nix-test-'));
  const dir = join(base, 'nix');
  const bin = join(base, 'bin');
  const state = join(base, 'state');
  const scan = join(base, 'scan');
  const log = join(base, 'calls.log');
  await mkdir(dir);
  await mkdir(bin);
  await mkdir(state);
  await mkdir(scan);
  await writeFile(join(dir, 'flake.nix'), await readFile(join(flakeDir, 'flake.nix')));
  await writeFile(join(dir, 'gov-nix'), await readFile(join(flakeDir, 'gov-nix'), 'utf8'), {
    mode: 0o755,
  });
  if (opts.withLock) {
    await writeFile(
      join(dir, 'flake.lock'),
      '{"nodes":{"root":{"inputs":{"nixpkgs":"nixpkgs"}}},"root":"root","version":7}\n',
    );
  }
  await writeFile(join(bin, 'nix'), STUB_NIX, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env.PATH}`,
    GOV_NIX_STATE_DIR: state,
    GOV_NIX_GCROOTS_SCAN_DIR: scan,
    GOV_STUB_LOG: log,
  };
  const script = join(dir, 'gov-nix');
  return { base, dir, bin, state, scan, log, env, script };
}

test('flake.nix 静态结构：nixpkgs 锁定 ref、工具面清单与括号平衡（非 nix 评估）', async () => {
  const src = await readFile(join(flakeDir, 'flake.nix'), 'utf8');
  assert.ok(src.includes('github:NixOS/nixpkgs/nixos-25.05'), 'nixpkgs 输入应锁 nixos-25.05 分支（rev 由 lock 钉）');
  assert.ok(
    src.includes('toolPackageNames = [ "nodejs_24" "git" "jujutsu" "ripgrep" ]'),
    '工具清单应保持单一真源字面量',
  );
  assert.ok(!src.includes('\t'), 'flake.nix 不使用制表符');
  const balance = (s: string, open: string, close: string) =>
    [...s].reduce((acc, c) => (c === open ? acc + 1 : c === close ? acc - 1 : acc), 0);
  assert.equal(balance(src, '{', '}'), 0, '花括号应平衡');
  assert.equal(balance(src, '(', ')'), 0, '圆括号应平衡');
  assert.equal(balance(src, '[', ']'), 0, '方括号应平衡');
});

test('无 nix 宿主（真实环境）：preflight/env/register 失败关闭于 nix-missing，不回退系统包', { skip: hasNix }, async () => {
  for (const args of [['preflight'], ['env'], ['gc-root-register', 'gt-x']]) {
    const r = await runGovNix(join(flakeDir, 'gov-nix'), args);
    assert.notEqual(r.code, 0, `${args.join(' ')} 应非零退出`);
    const receipt = parseReceipt(r.stdout, args.join(' '));
    assert.equal(receipt.ok, false);
    assert.equal(receipt.stage, 'nix-missing');
  }
});

test('有 nix 宿主（真实环境）：preflight 结果落在已知 stage 集内（无伪造通过）', { skip: !hasNix }, async () => {
  const r = await runGovNix(join(flakeDir, 'gov-nix'), ['preflight']);
  const receipt = parseReceipt(r.stdout, 'preflight');
  const stages = new Set([
    'nix-version',
    'lock-missing',
    'lock-stale',
    'eval',
    'nix-store',
    'nix-config',
    'package-missing',
    'preflight',
  ]);
  assert.ok(stages.has(receipt.stage as string), `未预期 stage：${r.stdout}`);
});

test('preflight 全门通过（stub）：回执带版本与系统', async () => {
  const e = await makeEnv({ withLock: true });
  const r = await runGovNix(e.script, ['preflight'], e.env);
  assert.equal(r.code, 0, r.stderr);
  const receipt = parseReceipt(r.stdout, 'preflight');
  assert.equal(receipt.ok, true);
  assert.equal(receipt.stage, 'preflight');
  assert.equal(receipt.nixVersion, '2.28.3');
  assert.equal(receipt.system, 'aarch64-darwin');
  await rm(e.base, { recursive: true, force: true });
});

test('lock 缺失（stub nix 在场）：失败关闭于 lock-missing，而非无锁评估', async () => {
  const e = await makeEnv({ withLock: false });
  const r = await runGovNix(e.script, ['preflight'], e.env);
  assert.equal(r.code, 1);
  assert.equal(parseReceipt(r.stdout, 'preflight').stage, 'lock-missing');
  await rm(e.base, { recursive: true, force: true });
});

test('lock 不新鲜与评估失败分类（stub）：lock-stale / eval 各自命中', async () => {
  const stale = await makeEnv({ withLock: true });
  const rs = await runGovNix(stale.script, ['preflight'], { ...stale.env, GOV_STUB_EVAL_MODE: 'stale' });
  assert.equal(parseReceipt(rs.stdout, 'stale').stage, 'lock-stale');
  await rm(stale.base, { recursive: true, force: true });

  const broken = await makeEnv({ withLock: true });
  const rb = await runGovNix(broken.script, ['preflight'], { ...broken.env, GOV_STUB_EVAL_MODE: 'error' });
  assert.equal(parseReceipt(rb.stdout, 'error').stage, 'eval');
  await rm(broken.base, { recursive: true, force: true });
});

test('工具属性名缺失（stub）：package-missing 点名缺失工具', async () => {
  const e = await makeEnv({ withLock: true });
  const r = await runGovNix(e.script, ['preflight'], { ...e.env, GOV_STUB_RESULTS_MODE: 'missing' });
  const receipt = parseReceipt(r.stdout, 'preflight');
  assert.equal(receipt.stage, 'package-missing');
  assert.ok(String(receipt.message).includes('jujutsu'), '应点名 jujutsu');
  await rm(e.base, { recursive: true, force: true });
});

test('nix 版本过低（stub）：失败关闭于 nix-version', async () => {
  const e = await makeEnv({ withLock: true });
  const r = await runGovNix(e.script, ['preflight'], { ...e.env, GOV_STUB_VERSION: '2.9.3' });
  assert.equal(parseReceipt(r.stdout, 'preflight').stage, 'nix-version');
  await rm(e.base, { recursive: true, force: true });
});

test('gc root 生命周期（stub）：两个任务 ID 一一对应、可各自独立删除、幂等', async () => {
  const e = await makeEnv({ withLock: true });

  // 登记两个任务。
  for (const taskId of ['gt-alpha', 'gt-beta']) {
    const r = await runGovNix(e.script, ['gc-root-register', taskId], e.env);
    assert.equal(r.code, 0, r.stderr);
    const receipt = parseReceipt(r.stdout, `register ${taskId}`);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.taskId, taskId);
    assert.ok(String(receipt.root).startsWith(join(e.state, 'gcroots.d')), 'root 落状态目录');
    assert.ok(String(receipt.scanLink).startsWith(e.scan), '间接 root 落扫描目录');
    assert.equal(String(receipt.storePath).startsWith('/nix/store/'), true, 'storePath 指向 store');
    const rootStat = await lstat(String(receipt.root));
    assert.ok(rootStat.isSymbolicLink(), 'root 应为符号链接');
  }

  // 一一对应：registry 每任务恰一行，scanName 互不相同，文件各自存在。
  const registry = (await readFile(join(e.state, 'registry.jsonl'), 'utf8'))
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as { taskId: string; scanName: string; root: string; scanLink: string });
  assert.deepEqual(
    registry.map((x) => x.taskId).sort(),
    ['gt-alpha', 'gt-beta'],
    'registry 两行两任务',
  );
  assert.equal(new Set(registry.map((x) => x.scanName)).size, 2, 'scanName 不碰撞');
  const scanEntries = (await readdir(e.scan)).sort();
  assert.deepEqual(scanEntries, registry.map((x) => x.scanName).sort(), '扫描目录条目与登记一一对应');

  // list 反映两个 root 且存活。
  const rl = await runGovNix(e.script, ['gc-root-list'], e.env);
  const listReceipt = parseReceipt(rl.stdout, 'list');
  const roots = listReceipt.roots as Array<{ taskId: string; live: boolean }>;
  assert.equal(roots.length, 2);
  assert.ok(roots.every((x) => x.live));

  // 独立删除 gt-alpha：gt-beta 的 root、registry 行、扫描链接原样保留。
  const rmA = await runGovNix(e.script, ['gc-root-remove', 'gt-alpha'], e.env);
  assert.equal(parseReceipt(rmA.stdout, 'remove').removed, 1);
  const afterRemove = (await readFile(join(e.state, 'registry.jsonl'), 'utf8'))
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as { taskId: string });
  assert.deepEqual(afterRemove.map((x) => x.taskId), ['gt-beta'], '只剩 gt-beta');
  const scanAfter = (await readdir(e.scan)).sort();
  const beta = registry.find((x) => x.taskId === 'gt-beta')!;
  assert.deepEqual(scanAfter, [beta.scanName], '扫描目录只剩 gt-beta 的链接');
  assert.ok((await lstat(beta.root)).isSymbolicLink(), 'gt-beta 的 root 未被波及');

  // 幂等：再删 gt-alpha 报 removed:0；gt-beta 仍存活。
  const rmA2 = await runGovNix(e.script, ['gc-root-remove', 'gt-alpha'], e.env);
  assert.equal(parseReceipt(rmA2.stdout, 'remove-again').removed, 0);
  assert.ok((await lstat(beta.root)).isSymbolicLink());

  // 重复登记（upsert）：registry 仍单行，replaced 标记置位。
  const re = await runGovNix(e.script, ['gc-root-register', 'gt-beta'], e.env);
  assert.equal(parseReceipt(re.stdout, 're-register').replaced, 1);
  const linesAfterUpsert = (await readFile(join(e.state, 'registry.jsonl'), 'utf8'))
    .split('\n')
    .filter((l) => l.length > 0);
  assert.equal(linesAfterUpsert.length, 1);

  await rm(e.base, { recursive: true, force: true });
});

test('sanitize 同形 taskId 不碰撞（stub）：空格与下划线版本获得不同 root', async () => {
  const e = await makeEnv({ withLock: true });
  const r1 = await runGovNix(e.script, ['gc-root-register', 'gt x'], e.env);
  const r2 = await runGovNix(e.script, ['gc-root-register', 'gt_x'], e.env);
  const n1 = parseReceipt(r1.stdout, 'gt x').scanName;
  const n2 = parseReceipt(r2.stdout, 'gt_x').scanName;
  assert.notEqual(n1, n2, '哈希后缀必须区分同形 taskId');
  const only2 = await runGovNix(e.script, ['gc-root-remove', 'gt x'], e.env);
  assert.equal(parseReceipt(only2.stdout, 'remove').removed, 1);
  assert.ok((await lstat(String(parseReceipt(r2.stdout, 'keep').root))).isSymbolicLink(), 'gt_x root 完好');
  await rm(e.base, { recursive: true, force: true });
});

test('构建失败（stub）：gcroot-build 失败关闭，不留 registry 行与扫描链接', async () => {
  const e = await makeEnv({ withLock: true });
  const r = await runGovNix(e.script, ['gc-root-register', 'gt-fail'], { ...e.env, GOV_STUB_BUILD_FAIL: '1' });
  assert.equal(r.code, 1);
  assert.equal(parseReceipt(r.stdout, 'register-fail').stage, 'gcroot-build');
  assert.deepEqual(await readdir(e.scan), [], '扫描目录不应有残留链接');
  const rl = await runGovNix(e.script, ['gc-root-list'], e.env);
  assert.equal((parseReceipt(rl.stdout, 'list').roots as unknown[]).length, 0);
  await rm(e.base, { recursive: true, force: true });
});

test('扫描目录不可写（stub）：失败关闭于 gcroot-scan-dir 且 out-link 无残留', async () => {
  const e = await makeEnv({ withLock: true });
  const blocker = join(e.base, 'blocker');
  await writeFile(blocker, 'x'); // 常规文件占住父路径，mkdir -p 必败
  const r = await runGovNix(e.script, ['gc-root-register', 'gt-scan'], {
    ...e.env,
    GOV_NIX_GCROOTS_SCAN_DIR: join(blocker, 'sub'),
  });
  assert.equal(r.code, 1);
  assert.equal(parseReceipt(r.stdout, 'register-scan').stage, 'gcroot-scan-dir');
  // I1 同口径：扫描目录失败时本次建立的 out-link 必须回收。
  assert.deepEqual(await readdir(join(e.state, 'gcroots.d')), [], 'gcroots.d 不应有残留 out-link');
  await rm(e.base, { recursive: true, force: true });
});

test('registry 损坏行（stub）：register 失败关闭于 registry 且无孤儿残留；remove 同样失败关闭', async () => {
  const e = await makeEnv({ withLock: true });
  await writeFile(join(e.state, 'registry.jsonl'), 'not-json\n');
  const rr = await runGovNix(e.script, ['gc-root-register', 'gt-corrupt'], e.env);
  assert.equal(parseReceipt(rr.stdout, 'register-corrupt').stage, 'registry');
  // P0.5 评审 I1：upsert 失败分支必须补偿清理本次建立的 out-link 与扫描链接，
  // 不留 registry 视野之外的孤儿 gc root（此前只断言 stage，未断言无残留）。
  assert.deepEqual(await readdir(e.scan), [], '扫描目录不应有残留链接');
  assert.deepEqual(await readdir(join(e.state, 'gcroots.d')), [], 'gcroots.d 不应有残留 out-link');
  const rd = await runGovNix(e.script, ['gc-root-remove', 'gt-corrupt'], e.env);
  assert.equal(parseReceipt(rd.stdout, 'remove-corrupt').stage, 'registry');
  await rm(e.base, { recursive: true, force: true });
});

test('registry 损坏 + 重复登记（stub）：replaced 路径保留上一轮有效 root 不误删', async () => {
  const e = await makeEnv({ withLock: true });
  const first = await runGovNix(e.script, ['gc-root-register', 'gt-keep'], e.env);
  assert.equal(parseReceipt(first.stdout, 'first').ok, true);
  const root = String(parseReceipt(first.stdout, 'first').root);
  const scanLink = String(parseReceipt(first.stdout, 'first').scanLink);
  // 在已有有效登记之后追加损坏行：upsert 必失败，但旧链接属上一轮有效登记，
  // 补偿清理不得波及（registry 旧行仍在，gc-root-remove 可正常处置）。
  const reg = join(e.state, 'registry.jsonl');
  await writeFile(reg, `${await readFile(reg, 'utf8')}not-json\n`);
  const second = await runGovNix(e.script, ['gc-root-register', 'gt-keep'], e.env);
  assert.equal(parseReceipt(second.stdout, 'second').stage, 'registry');
  const rootStat = await lstat(root);
  assert.ok(rootStat.isSymbolicLink(), '上一轮 out-link 必须保留');
  const scanStat = await lstat(scanLink);
  assert.ok(scanStat.isSymbolicLink(), '上一轮扫描链接必须保留');
  await rm(e.base, { recursive: true, force: true });
});

test('scan-link 重建失败（stub）：replaced=1 时旧 scan-link 保留，旧登记 GC 保护不丢', { skip: process.getuid?.() === 0 }, async () => {
  const e = await makeEnv({ withLock: true });
  const first = await runGovNix(e.script, ['gc-root-register', 'gt-keep'], e.env);
  assert.equal(parseReceipt(first.stdout, 'first').ok, true);
  const root = String(parseReceipt(first.stdout, 'first').root);
  const scanLink = String(parseReceipt(first.stdout, 'first').scanLink);
  const regBefore = await readFile(join(e.state, 'registry.jsonl'), 'utf8');
  // 失败面特征测试（P0.6 终验 Important-1）：只读目录让重登记的建链必败，
  // 断言旧登记原样保留。注意 chmod 注入同时让 rm 与 ln 失败，旧实现下
  // rm 静默落空、本用例同样全绿——「ln 失败×replaced=1」组合由下一用例
  // （PATH 假 ln 注入）作有牙齿的回归守卫。
  await chmod(e.scan, 0o555);
  const second = await runGovNix(e.script, ['gc-root-register', 'gt-keep'], e.env);
  await chmod(e.scan, 0o755); // 恢复可写，保证后续断言与清理可执行
  assert.equal(parseReceipt(second.stdout, 'second').stage, 'gcroot-scan-dir');
  assert.ok((await lstat(scanLink)).isSymbolicLink(), '旧 scan-link 必须原样保留（GC 保护不丢）');
  assert.ok((await lstat(root)).isSymbolicLink(), '旧 out-link 必须保留');
  assert.equal(await readFile(join(e.state, 'registry.jsonl'), 'utf8'), regBefore, 'registry 旧行不变');
  assert.deepEqual(await readdir(e.scan), [basename(scanLink)], '扫描目录无临时残留');
  await rm(e.base, { recursive: true, force: true });
});

test('scan-link 重建 ln 失败（stub）：ln 失败×replaced=1 时旧 scan-link 保留（M-1 回归）', async () => {
  const e = await makeEnv({ withLock: true });
  const first = await runGovNix(e.script, ['gc-root-register', 'gt-keep'], e.env);
  assert.equal(parseReceipt(first.stdout, 'first').ok, true);
  const root = String(parseReceipt(first.stdout, 'first').root);
  const scanLink = String(parseReceipt(first.stdout, 'first').scanLink);
  const regBefore = await readFile(join(e.state, 'registry.jsonl'), 'utf8');

  // P0.6 终验 Important-1 的修法：PATH 前置假 ln，仅对本次 scan-link 重建
  // （旧实现的 scan_link 目标、新实现的 .gov-nix-swap-* 临时建链名）返回 1，
  // 其余调用透传真身——旧代码下旧 rm 已成功删掉旧链、本用例断言红；
  // 新代码下建临时链失败、只回收本次新建物、旧链不动、断言绿。
  // 假 ln 运行时从 PATH 摘掉自身所在目录再 exec，无需预知真身路径。
  const fakeLn = `#!/bin/bash
self_dir="\$(cd "\$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
new_path=""
IFS=':'
for d in \$PATH; do
  [ "\$d" = "\$self_dir" ] && continue
  if [ -z "\$new_path" ]; then new_path="\$d"; else new_path="\$new_path:\$d"; fi
done
unset IFS
PATH="\$new_path"
export PATH
last="\${@: -1}"
case "\$last" in
  "\$GOV_FAKE_LN_SCAN_LINK"|"\$GOV_FAKE_LN_SCAN_DIR"/.gov-nix-swap-*)
    printf 'fake-ln: injected failure for %s\\n' "\$last" >&2
    exit 1 ;;
esac
exec ln "\$@"
`;
  await writeFile(join(e.bin, 'ln'), fakeLn, { mode: 0o755 });
  const second = await runGovNix(e.script, ['gc-root-register', 'gt-keep'], {
    ...e.env,
    GOV_FAKE_LN_SCAN_LINK: scanLink,
    GOV_FAKE_LN_SCAN_DIR: e.scan,
  });
  assert.equal(parseReceipt(second.stdout, 'second').stage, 'gcroot-scan-dir');
  assert.ok((await lstat(scanLink)).isSymbolicLink(), '旧 scan-link 必须原样保留（GC 保护不丢）');
  assert.ok((await lstat(root)).isSymbolicLink(), '旧 out-link 必须保留');
  assert.equal(await readFile(join(e.state, 'registry.jsonl'), 'utf8'), regBefore, 'registry 旧行不变');
  assert.deepEqual(await readdir(e.scan), [basename(scanLink)], '扫描目录无临时残留');
  await rm(e.base, { recursive: true, force: true });
});

test('非法 taskId：usage 失败关闭', async () => {
  const e = await makeEnv({ withLock: true });
  for (const bad of [['gc-root-register', ''], ['gc-root-register', 'a/b'], ['gc-root-remove', ''], ['gc-root-register']]) {
    const r = await runGovNix(e.script, bad, e.env);
    assert.equal(r.code, 1, `${bad.join(' ')} 应非零退出`);
    assert.equal(parseReceipt(r.stdout, bad.join(' ')).stage, 'usage');
  }
  await rm(e.base, { recursive: true, force: true });
});

test('env -c（stub）：直通执行子命令，develop 带 --no-update-lock-file 与 .#gov，回执走 stderr', async () => {
  const e = await makeEnv({ withLock: true });
  const r = await runGovNix(e.script, ['env', '-c', 'node', '--version'], e.env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^v\d+\./, 'stdout 归子命令（node 版本）');
  const receipt = JSON.parse(r.stderr.split('\n').filter((l) => l.length > 0)[0]!) as { stage: string };
  assert.equal(receipt.stage, 'env');
  const calls = await readFile(e.log, 'utf8');
  assert.match(calls, /develop \.#gov --no-update-lock-file -c sh -c node --version/, 'develop 参数面按锁文件（-c 经 sh 解释复合命令）');
  await rm(e.base, { recursive: true, force: true });
});

test('子命令未知：usage 退出码 2', async () => {
  const r = await runGovNix(join(flakeDir, 'gov-nix'), ['nope']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /用法/);
});
