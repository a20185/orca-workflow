/**
 * T7.2 Nix 双任务隔离验证（P0.6）：真实 nix 面两任务共存、缓存共享与单任务删除。
 *
 * 边界（P0.5 已裁定，不重开）：Nix 只锁工具与依赖版本；文件权限隔离与资源
 * 限制（memory/cpu/pids）由 Docker 双层挂载 + create.sh 固定参数承担——资源
 * 上限的实测证据在 test/isolation/environment/（T5.2 ③），本套件的 nix 侧
 * 资源证据是「两任务共享同一锁定闭包」（root 同 storePath，不重复占用 store）。
 *
 * 验证门（简报逐条）：
 * - 两任务（各自独立 gc root）同时运行各自测试，均通过；
 * - 删除任务 A 的可写环境与 gc root 后，任务 B 的工具与依赖不受影响、测试
 *   继续通过；
 * - 缓存共享：同一 lock 下两任务闭包一致（storePath 相同＝第二次初始化命中
 *   缓存）、两个全新状态目录启动的工具版本输出一致；
 * - 全程无全局垃圾回收调用（静态扫描交付面 + 本套件自身命令清单双重断言）。
 *
 * 测试隔离：GOV_NIX_STATE_DIR / GOV_NIX_GCROOTS_SCAN_DIR 指到本套件临时
 * 目录——不落宿主真实状态，也不污染真实 GC 扫描目录。真 nix 缺席时整套
 * skip（不伪造通过；与 test/unit/nix-env.test.ts 的「有/无 nix 宿主」口径一致）。
 * 串行：test:isolation runner --test-concurrency=1（docker 面共享）；套件内
 * 「同时运行」是单用例内的 Promise.all，不与其它套件抢面。
 */
import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const govNix = join(repoRoot, 'deploy', 'nix', 'gov-nix');

/** 多用户 nix 安装的 profile bin 落点（Determinate/macOS）；PATH 已有 nix 时不需要。 */
const NIX_PROFILE_BIN = '/nix/var/nix/profiles/default/bin';

/** 解析 nix：先 PATH，后多用户 profile bin；两处都无 → null（套件整体 skip）。 */
async function resolveNixPathPrefix(): Promise<string | null> {
  try {
    await exec('nix', ['--version']);
    return '';
  } catch {
    try {
      accessSync(join(NIX_PROFILE_BIN, 'nix'), fsConstants.X_OK);
      await exec(join(NIX_PROFILE_BIN, 'nix'), ['--version']);
      return NIX_PROFILE_BIN;
    } catch {
      return null;
    }
  }
}

const nixPrefix = await resolveNixPathPrefix();

interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** 本套件执行过的全部命令行（无全局 GC 门的运行时证据）。 */
const commandLog: string[] = [];

async function runGovNix(args: string[], env: NodeJS.ProcessEnv): Promise<ExecResult> {
  commandLog.push(`gov-nix ${args.join(' ')}`);
  try {
    const r = await exec(govNix, args, { env, timeout: 600_000, maxBuffer: 8 * 1024 * 1024 });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

/** gov-nix 的单行 JSON 回执（stdout 恰一行）。 */
function receipt(r: ExecResult, label: string): Record<string, unknown> {
  const lines = r.stdout.split('\n').filter((l) => l.length > 0);
  assert.equal(lines.length, 1, `${label} stdout 应只有一行 JSON，实际：${r.stdout}`);
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}

/** register 回执的必带字段（缺一即套件失败，不给假数据）。 */
interface RootReceipt {
  readonly taskId: string;
  readonly scanName: string;
  readonly root: string;
  readonly scanLink: string;
  readonly storePath: string;
}

function rootReceipt(r: ExecResult, label: string): RootReceipt {
  const raw = receipt(r, label);
  const out: RootReceipt = {
    taskId: String(raw['taskId']),
    scanName: String(raw['scanName']),
    root: String(raw['root']),
    scanLink: String(raw['scanLink']),
    storePath: String(raw['storePath']),
  };
  for (const [k, v] of Object.entries(out)) {
    assert.equal(v !== 'undefined' && v.length > 0, true, `${label} 回执缺 ${k}`);
  }
  return out;
}

/** 纯逻辑任务：罗马数字转换（与试点任务族同型；无网络、无外部依赖）。 */
function writeTaskFixture(dir: string, variant: 'a' | 'b'): string {
  const check = variant === 'a'
    ? `const toRoman = (n) => {
  const table = [[1000,'M'],[900,'CM'],[500,'D'],[400,'CD'],[100,'C'],[90,'XC'],[50,'L'],[40,'XL'],[10,'X'],[9,'IX'],[5,'V'],[4,'IV'],[1,'I']];
  let out = '';
  for (const [v, s] of table) { while (n >= v) { out += s; n -= v; } }
  return out;
};
if (toRoman(1994) !== 'MCMXCIV' || toRoman(3888) !== 'MMMDCCCLXXXVIII' || toRoman(1) !== 'I') {
  throw new Error('task-a: toRoman 断言失败');
}
console.log('task-a ok');
`
    : `const fromRoman = (s) => {
  const val = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let out = 0;
  for (let i = 0; i < s.length; i++) {
    const cur = val[s.charAt(i)] ?? 0;
    const next = val[s.charAt(i + 1)] ?? 0;
    out += cur < next ? -cur : cur;
  }
  return out;
};
if (fromRoman('MCMXCIV') !== 1994 || fromRoman('MMMDCCCLXXXVIII') !== 3888 || fromRoman('I') !== 1) {
  throw new Error('task-b: fromRoman 断言失败');
}
console.log('task-b ok');
`;
  const file = join(dir, `check-${variant}.mjs`);
  writeFileSync(file, check);
  return file;
}

interface Fixture {
  readonly base: string;
  readonly state: string;
  readonly scan: string;
  readonly env: NodeJS.ProcessEnv;
  readonly taskAId: string;
  readonly taskBId: string;
  readonly taskADir: string;
  readonly taskBDir: string;
  readonly checkA: string;
  readonly checkB: string;
  readonly roots: Record<'a' | 'b', RootReceipt>;
}

let fixture: Fixture | null = null;

function fx(): Fixture {
  if (fixture === null) {
    throw new Error('fixture 未初始化');
  }
  return fixture;
}

before(async () => {
  if (nixPrefix === null) {
    return;
  }
  const base = mkdtempSync(join(tmpdir(), 'gov-nix-iso-'));
  const state = join(base, 'state');
  const scan = join(base, 'scan');
  const taskADir = join(base, 'task-a-writable');
  const taskBDir = join(base, 'task-b-writable');
  mkdirSync(state);
  mkdirSync(scan);
  mkdirSync(taskADir);
  mkdirSync(taskBDir);
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: nixPrefix === '' ? process.env.PATH ?? '' : `${nixPrefix}:${process.env.PATH ?? ''}`,
    GOV_NIX_STATE_DIR: state,
    GOV_NIX_GCROOTS_SCAN_DIR: scan,
  };
  const checkA = writeTaskFixture(taskADir, 'a');
  const checkB = writeTaskFixture(taskBDir, 'b');
  const taskAId = `gt-iso-a-${suffix}`;
  const taskBId = `gt-iso-b-${suffix}`;

  // 登记 A/B：真实 nix build + 间接 root + registry 行（失败即整个套件失败）。
  const regA = await runGovNix(['gc-root-register', taskAId], env);
  assert.equal(regA.code, 0, `register A 失败: ${regA.stdout}${regA.stderr}`);
  const regB = await runGovNix(['gc-root-register', taskBId], env);
  assert.equal(regB.code, 0, `register B 失败: ${regB.stdout}${regB.stderr}`);
  const roots = {
    a: rootReceipt(regA, 'register-a'),
    b: rootReceipt(regB, 'register-b'),
  };

  fixture = { base, state, scan, env, taskAId, taskBId, taskADir, taskBDir, checkA, checkB, roots };
});

after(async () => {
  if (fixture === null) {
    return;
  }
  const { base, env, taskAId, taskBId } = fixture;
  fixture = null;
  // 兜底清理：两个 root 逐一删除（幂等；绝不全局 GC），临时目录整体回收。
  for (const id of [taskAId, taskBId]) {
    await runGovNix(['gc-root-remove', id], env).catch(() => undefined);
  }
  rmSync(base, { recursive: true, force: true });
});

/** 任务测试在锁定工具面内运行：gov-nix env -c node <check>.mjs。 */
function runTaskCheck(which: 'a' | 'b'): Promise<ExecResult> {
  const f = fx();
  const script = which === 'a' ? f.checkA : f.checkB;
  return runGovNix(['env', '-c', 'node', script], f.env);
}

describe('T7.2 Nix 双任务隔离（真实 nix；两任务各自 gc root）', () => {
  test('前提：flake.lock 在库且 preflight 四门通过（真 nix 面）', { skip: nixPrefix === null }, async () => {
    assert.equal(existsSync(join(repoRoot, 'deploy', 'nix', 'flake.lock')), true, 'flake.lock 必须提交在库');
    const f = fx();
    const r = await runGovNix(['preflight'], f.env);
    assert.equal(r.code, 0, `preflight 失败: ${r.stdout}${r.stderr}`);
    const rcpt = receipt(r, 'preflight');
    assert.equal(rcpt.ok, true);
    assert.equal(rcpt.stage, 'preflight');
    assert.equal(typeof rcpt.nixVersion, 'string');
  });

  test('共存：两任务 root 与任务 ID 一一对应（registry 两行、扫描链接互异）', { skip: nixPrefix === null }, async () => {
    const f = fx();
    assert.equal(f.roots.a.taskId, f.taskAId);
    assert.equal(f.roots.b.taskId, f.taskBId);
    assert.notEqual(f.roots.a.scanName, f.roots.b.scanName, 'scanName 不得碰撞');
    const registry = readFileSync(join(f.state, 'registry.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as { taskId: string; scanName: string; root: string; scanLink: string });
    assert.deepEqual(registry.map((x) => x.taskId).sort(), [f.taskAId, f.taskBId], 'registry 恰两行两任务');
    const scanEntries = readdirSync(f.scan).sort();
    assert.deepEqual(scanEntries, registry.map((x) => x.scanName).sort(), '扫描目录条目与登记一一对应');
    assert.equal(existsSync(f.roots.a.root), true, 'A out-link 应存在');
    assert.equal(existsSync(f.roots.a.scanLink), true, 'A 扫描链接应存在');
    assert.equal(existsSync(f.roots.b.root), true, 'B out-link 应存在');
    assert.equal(existsSync(f.roots.b.scanLink), true, 'B 扫描链接应存在');
  });

  test('缓存共享：同一 lock 下两任务闭包一致（第二次初始化命中缓存）', { skip: nixPrefix === null }, async () => {
    const f = fx();
    assert.equal(
      f.roots.a.storePath,
      f.roots.b.storePath,
      '同 lock 两次 register 必须解析到同一 storePath（B 命中 A 的构建缓存，无重复闭包）',
    );
    // 全新状态目录两次启动：工具版本输出逐字节一致（README 验证序列同口径）。
    const versions = async (): Promise<string> => {
      const fresh = mkdtempSync(join(tmpdir(), 'gov-nix-fresh-'));
      try {
        const r = await runGovNix(
          ['env', '-c', 'node --version; jj --version; git --version; rg --version'],
          { ...f.env, GOV_NIX_STATE_DIR: fresh },
        );
        assert.equal(r.code, 0, `env -c 失败: ${r.stdout}${r.stderr}`);
        return r.stdout;
      } finally {
        rmSync(fresh, { recursive: true, force: true });
      }
    };
    assert.equal(await versions(), await versions(), '两个全新环境的工具版本输出必须一致');
  });

  test('同时运行：两任务测试并发执行且均通过', { skip: nixPrefix === null }, async () => {
    const [a, b] = await Promise.all([runTaskCheck('a'), runTaskCheck('b')]);
    assert.equal(a.code, 0, `任务 A 测试失败: ${a.stdout}${a.stderr}`);
    assert.equal(b.code, 0, `任务 B 测试失败: ${b.stdout}${b.stderr}`);
    assert.match(a.stdout, /task-a ok/);
    assert.match(b.stdout, /task-b ok/);
  });

  test('单任务删除：清 A 的可写环境与 root，B 的工具依赖与测试不受影响', { skip: nixPrefix === null }, async () => {
    const f = fx();
    // 删除任务 A 的可写环境（宿主侧目录）与 gc root（逐项，不全局 GC）。
    rmSync(f.taskADir, { recursive: true, force: true });
    const rmA = await runGovNix(['gc-root-remove', f.taskAId], f.env);
    assert.equal(rmA.code, 0, rmA.stderr);
    assert.equal(receipt(rmA, 'remove-a').removed, 1);

    // A 的登记与两条链接消失；B 的登记、root、扫描链接、storePath 原样存活。
    const registry = readFileSync(join(f.state, 'registry.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as { taskId: string; scanName: string });
    assert.deepEqual(registry.map((x) => x.taskId), [f.taskBId], '只剩任务 B 的登记');
    assert.equal(existsSync(f.roots.a.root), false, 'A out-link 应已删除');
    assert.equal(existsSync(f.roots.a.scanLink), false, 'A 扫描链接应已删除');
    assert.equal(existsSync(f.roots.b.root), true, 'B out-link 不得被波及');
    assert.equal(existsSync(f.roots.b.scanLink), true, 'B 扫描链接不得被波及');
    assert.deepEqual(readdirSync(f.scan).sort(), [f.roots.b.scanName], '扫描目录只剩 B 的链接');

    // B 的工具依赖仍在 store 中（path-info 可证），且 A 的 root 删除不触碰 B 闭包。
    commandLog.push(`nix path-info <B storePath>`);
    const info = await exec('nix', ['path-info', f.roots.b.storePath], {
      env: f.env,
      timeout: 120_000,
    }).then(
      (r) => r.stdout.trim(),
      (e) => `PATH-INFO-FAILED: ${(e as Error).message}`,
    );
    assert.equal(info, f.roots.b.storePath, 'B 的闭包必须仍然有效');

    // 清理 A 之后，B 的测试继续通过（验证门原文）。
    const b = await runTaskCheck('b');
    assert.equal(b.code, 0, `清理 A 后任务 B 测试失败: ${b.stdout}${b.stderr}`);
    assert.match(b.stdout, /task-b ok/);

    // 幂等：再删 A 报 removed:0，B 仍存活。
    const rmA2 = await runGovNix(['gc-root-remove', f.taskAId], f.env);
    assert.equal(receipt(rmA2, 'remove-a-again').removed, 0);
    assert.equal(existsSync(f.roots.b.root), true, '幂等重删不得波及 B');
  });

  test('无全局垃圾回收：交付面静态扫描 + 本套件命令清单均为零调用', { skip: nixPrefix === null }, async () => {
    // 静态面：交付脚本/适配器中除注释外不得出现全局 GC 调用。
    const targets = [
      join(repoRoot, 'deploy', 'nix', 'gov-nix'),
      join(repoRoot, 'scripts', 'orca-vm', 'create.sh'),
      join(repoRoot, 'scripts', 'orca-vm', 'destroy.sh'),
      join(repoRoot, 'src', 'adapters', 'environment.ts'),
    ];
    const gcPattern = /(nix-collect-garbage|nix\s+store\s+gc)\b/;
    for (const file of targets) {
      const code = readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => !/^\s*#/.test(l))
        .join('\n');
      assert.equal(gcPattern.test(code), false, `${file} 不得包含全局垃圾回收调用`);
    }
    // 运行时面：本套件执行过的全部命令行不含全局 GC。
    const offenders = commandLog.filter((c) => gcPattern.test(c));
    assert.deepEqual(offenders, [], `套件自身不得触发全局 GC: ${offenders.join('; ')}`);
  });
});
