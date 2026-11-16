/**
 * P1.3 模型通道单测：通道注册解析、settings 绝对路径纪律与 agent Command 生成。
 *
 * 契约锚点（约束 5）：
 * - 通道是候选不是默认：无 channelId 时 agent 原样返回 harness，绝无「类型→模型」
 *   的默认路由；
 * - settings 只经 agent Command（claude --settings <绝对路径>）注入；路径纪律：
 *   绝对路径、拒绝 ~ 形态、派发期存在性 fail-closed；
 * - 未登记通道 fail-closed（E_CHANNEL_NOT_CONFIGURED），不静默降级为无通道启动。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { GovConfig } from '../../../src/config.ts';
import { GovError } from '../../../src/domain/errors.ts';
import { resolveChannel, resolveStageAgentLaunch } from '../../../src/services/model-channels.ts';

function buildConfig(settingsPath: string, channelId = 'chan-x'): GovConfig {
  return {
    schemaVersion: 1,
    repos: [{ repoId: 'demo', hostPath: '/tmp/gov-demo-repo', targets: ['main'] }],
    archiveRoot: '/tmp/gov-demo-archive',
    channels: [{ channelId, settingsPath }],
  };
}

function tempSettings(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-model-channels-'));
  const settingsPath = path.join(dir, name);
  fs.writeFileSync(settingsPath, '{}\n');
  return settingsPath;
}

test('resolveChannel：已登记且文件存在 → 返回通道登记', () => {
  const settingsPath = tempSettings('chan-x.settings.json');
  const channel = resolveChannel(buildConfig(settingsPath), 'chan-x');
  assert.equal(channel.channelId, 'chan-x');
  assert.equal(channel.settingsPath, settingsPath);
  fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
});

test('resolveChannel：未登记通道 fail-closed（E_CHANNEL_NOT_CONFIGURED）', () => {
  const settingsPath = tempSettings('chan-x.settings.json');
  try {
    assert.throws(
      () => resolveChannel(buildConfig(settingsPath), 'chan-missing'),
      (err: unknown) => err instanceof GovError && err.code === 'E_CHANNEL_NOT_CONFIGURED' && err.message.includes('未在配置中登记'),
    );
  } finally {
    fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
  }
});

test('resolveChannel：settings 文件缺失 fail-closed（不得以无配置模型启动）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-model-channels-'));
  const settingsPath = path.join(dir, 'absent.settings.json');
  try {
    assert.throws(
      () => resolveChannel(buildConfig(settingsPath), 'chan-x'),
      (err: unknown) => err instanceof GovError && err.code === 'E_CHANNEL_NOT_CONFIGURED' && err.message.includes('不存在'),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveChannel：settings 路径含 ~ 段 fail-closed（拒绝 ~ 形态）', () => {
  // 配置 schema 层已要求 / 开头；此处覆盖防御层——绝对路径中出现 ~/ 段同样拒绝。
  const settingsPath = tempSettings('chan-x.settings.json');
  const tildePath = `${path.dirname(settingsPath)}/~/chan.settings.json`;
  try {
    assert.throws(
      () => resolveChannel(buildConfig(tildePath), 'chan-x'),
      (err: unknown) => err instanceof GovError && err.code === 'E_CHANNEL_NOT_CONFIGURED' && err.message.includes('~'),
    );
  } finally {
    fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
  }
});

test('resolveStageAgentLaunch：channelId 缺省 → agent 即 harness，无回执（v1 行为不变，无默认路由）', () => {
  const config = buildConfig(tempSettings('chan-x.settings.json'), 'chan-x');
  const launch = resolveStageAgentLaunch(config, 'opencode', undefined);
  assert.equal(launch.agent, 'opencode');
  assert.equal(launch.receipt, undefined);
  // channels 未配置时同样不发明通道：agent 原样返回。
  const noChannels: GovConfig = {
    schemaVersion: 1,
    repos: [{ repoId: 'demo', hostPath: '/tmp/gov-demo-repo', targets: ['main'] }],
    archiveRoot: '/tmp/gov-demo-archive',
  };
  assert.equal(resolveStageAgentLaunch(noChannels, 'claude', undefined).agent, 'claude');
});

test('resolveStageAgentLaunch：提供通道 → 生成 claude --settings <绝对路径> agent Command 与回执', () => {
  const settingsPath = tempSettings('chan-x.settings.json');
  try {
    const config = buildConfig(settingsPath);
    const launch = resolveStageAgentLaunch(config, 'opencode', 'chan-x');
    assert.equal(launch.agent, `claude --settings ${settingsPath}`);
    assert.ok(launch.receipt !== undefined);
    assert.equal(launch.receipt.channelId, 'chan-x');
    assert.equal(launch.receipt.settingsPath, settingsPath);
    assert.equal(launch.receipt.harness, 'claude');
    assert.equal(launch.receipt.agentCommand, launch.agent);
    // settings 注入的是绝对路径，不是 ~ 缩写。
    assert.ok(launch.agent.startsWith('claude --settings /'), 'agent Command 必须携带绝对路径');
  } finally {
    fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
  }
});

test('resolveStageAgentLaunch：通道未登记 fail-closed，绝不静默降级为无通道启动', () => {
  const settingsPath = tempSettings('chan-x.settings.json');
  try {
    assert.throws(
      () => resolveStageAgentLaunch(buildConfig(settingsPath), 'opencode', 'chan-other'),
      (err: unknown) => err instanceof GovError && err.code === 'E_CHANNEL_NOT_CONFIGURED',
    );
  } finally {
    fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
  }
});
