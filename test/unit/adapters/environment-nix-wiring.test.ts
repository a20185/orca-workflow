/**
 * I2 接线单测（P0.6）：create/destroy 挂 gov-nix 入口。
 * 替身面：stub create.sh/destroy.sh（回合法 recipe/destroy JSON，不碰 docker）
 * + stub gov-nix（argv 落日志，回执形态可控）。断言三件事：
 * 1) create 成功 → 以 envInstanceId 为 taskId 调 gc-root-register，回执上浮；
 * 2) register 失败（含 nix-missing/gcroot-scan-dir 等失败关闭 stage）不阻断
 *    create——容器面是核心契约，nix 面结果原样挂 receipt；
 * 3) destroy 成功 → 同 taskId 调 gc-root-remove；gov-nix 缺席也不阻断 destroy。
 */
import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEnvironmentAdapter } from '../../../src/adapters/environment.ts';

/** stub create.sh：校验参数形态后回 SSH-mode recipe（resourceId 固定，便于断言 taskId）。 */
const STUB_CREATE = `#!/bin/bash
if [ "$#" -ne 2 ] || [ ! -d "$1/$2" ]; then
  printf '%s\\n' '{"schemaVersion":1,"ok":false,"stage":"args","message":"bad args"}'
  exit 1
fi
printf '%s\\n' '{"schemaVersion":1,"connection":{"type":"ssh","host":"127.0.0.1","port":2222,"username":"task","projectRoot":"/work"},"userData":{"resourceId":"gov-vm-stub-1","containerId":"cid-1"}}'
`;

/** stub destroy.sh：stdin 生命周期 JSON → 幂等销毁回执。 */
const STUB_DESTROY = `#!/bin/bash
read -r LINE
RID="$(printf '%s' "$LINE" | sed -nE 's/.*"resourceId"[[:space:]]*:[[:space:]]*"([^"]+)".*/\\1/p')"
printf '{"destroyed":true,"resourceId":"%s","existed":true}\\n' "$RID"
`;

/** stub gov-nix：argv 追加落日志；GOV_STUB_NIX_FAIL=1 时回失败关闭回执并 exit 1。 */
const STUB_GOV_NIX = `#!/bin/bash
printf '%s\\n' "$*" >> "$GOV_STUB_NIX_LOG"
if [ "$1" = "gc-root-register" ] && [ "\${GOV_STUB_NIX_FAIL:-}" = "1" ]; then
  printf '%s\\n' '{"schemaVersion":1,"ok":false,"stage":"nix-missing","message":"nix 不在 PATH"}'
  exit 1
fi
if [ "$1" = "gc-root-register" ]; then
  printf '%s\\n' '{"schemaVersion":1,"ok":true,"stage":"gc-root-register","taskId":"'"$2"'","scanName":"gov-nix-x-00000000","root":"/state/gcroots.d/gov-nix-x-00000000","scanLink":"/scan/gov-nix-x-00000000","storePath":"/nix/store/aaaa-stub-tools","replaced":0}'
  exit 0
fi
if [ "$1" = "gc-root-remove" ]; then
  printf '%s\\n' '{"schemaVersion":1,"ok":true,"stage":"gc-root-remove","taskId":"'"$2"'","removed":1}'
  exit 0
fi
exit 2
`;

async function makeAdapterEnv(opts: { withGovNix: boolean }) {
  const base = await mkdtemp(join(tmpdir(), 'gov-nixwire-'));
  const scriptsDir = join(base, 'orca-vm');
  const nixDir = join(base, 'nix');
  const ws = join(base, 'ws');
  const taskRel = 'task-a';
  const log = join(base, 'gov-nix-calls.log');
  await mkdir(scriptsDir);
  await mkdir(nixDir);
  await mkdir(join(ws, taskRel), { recursive: true });
  await writeFile(join(scriptsDir, 'create.sh'), STUB_CREATE, { mode: 0o755 });
  await writeFile(join(scriptsDir, 'destroy.sh'), STUB_DESTROY, { mode: 0o755 });
  if (opts.withGovNix) {
    await writeFile(join(nixDir, 'gov-nix'), STUB_GOV_NIX, { mode: 0o755 });
  }
  const adapter = createEnvironmentAdapter({
    repoRoot: base,
    scriptsDir,
    nixDir,
    execTimeoutMs: 30_000,
  });
  // 替身开关经 process.env 注入（适配器子进程环境继承自当前进程；测试文件
  // 间进程隔离，文件内串行，不互扰）。
  process.env['GOV_STUB_NIX_LOG'] = log;
  return { base, adapter, ws, taskRel, log };
}

test('create 成功 → gc-root-register 以 envInstanceId 调用，回执挂 receipt', async () => {
  const e = await makeAdapterEnv({ withGovNix: true });
  try {
    const receipt = await e.adapter.create({ workspaceHostPath: e.ws, taskDirRel: e.taskRel });
    assert.equal(receipt.envInstanceId, 'gov-vm-stub-1');
    assert.equal(receipt.nixRoot?.ok, true, JSON.stringify(receipt.nixRoot));
    assert.equal(receipt.nixRoot?.stage, 'gc-root-register');
    assert.equal(receipt.nixRoot?.taskId, 'gov-vm-stub-1', 'taskId 必须是 envInstanceId（destroy 同值闭环）');
    assert.equal(receipt.nixRoot?.scanName, 'gov-nix-x-00000000');
    assert.equal(receipt.nixRoot?.storePath, '/nix/store/aaaa-stub-tools');
    const calls = await readFile(e.log, 'utf8');
    assert.equal(calls.trim(), 'gc-root-register gov-vm-stub-1');
  } finally {
    await rm(e.base, { recursive: true, force: true });
  }
});

test('register 失败关闭不阻断 create：nixRoot.ok=false 且 stage 上浮', async () => {
  const e = await makeAdapterEnv({ withGovNix: true });
  process.env['GOV_STUB_NIX_FAIL'] = '1';
  try {
    const receipt = await e.adapter.create({ workspaceHostPath: e.ws, taskDirRel: e.taskRel });
    assert.equal(receipt.ok, true, '容器面 create 必须成功');
    assert.equal(receipt.nixRoot?.ok, false);
    assert.equal(receipt.nixRoot?.stage, 'nix-missing', '失败 stage 原样上浮，不静默');
  } finally {
    delete process.env['GOV_STUB_NIX_FAIL'];
    await rm(e.base, { recursive: true, force: true });
  }
});

test('destroy 成功 → gc-root-remove 以同 taskId 调用；幂等 destroy 同样清理', async () => {
  const e = await makeAdapterEnv({ withGovNix: true });
  try {
    await e.adapter.create({ workspaceHostPath: e.ws, taskDirRel: e.taskRel });
    const destroyed = await e.adapter.destroy('gov-vm-stub-1');
    assert.equal(destroyed.destroyed, true);
    assert.equal(destroyed.nixRoot?.ok, true);
    assert.equal(destroyed.nixRoot?.removed, 1);
    assert.equal(destroyed.nixRoot?.taskId, 'gov-vm-stub-1');
    const calls = (await readFile(e.log, 'utf8')).trim().split('\n');
    assert.deepEqual(calls, ['gc-root-register gov-vm-stub-1', 'gc-root-remove gov-vm-stub-1']);
  } finally {
    await rm(e.base, { recursive: true, force: true });
  }
});

test('gov-nix 入口缺席：create/destroy 均不失败，回执 stage=gov-nix-invocation', async () => {
  const e = await makeAdapterEnv({ withGovNix: false });
  try {
    const receipt = await e.adapter.create({ workspaceHostPath: e.ws, taskDirRel: e.taskRel });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.nixRoot?.ok, false);
    assert.equal(receipt.nixRoot?.stage, 'gov-nix-invocation');
    const destroyed = await e.adapter.destroy('gov-vm-stub-1');
    assert.equal(destroyed.destroyed, true);
    assert.equal(destroyed.nixRoot?.ok, false);
    assert.equal(destroyed.nixRoot?.stage, 'gov-nix-invocation');
  } finally {
    await rm(e.base, { recursive: true, force: true });
  }
});
