/**
 * claude 工作区信任种子（与 test/integration/lifecycle/fixture.ts 同口径的最小
 * 重实现；docs/ 不依赖 test/）。reviewer 派工落在 Orca 自建工作树，claude TUI
 * 首启信任对话会吃掉注入 prompt——预先写入 hasTrustDialogAccepted 条目。
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFile, rename, writeFile } from 'node:fs/promises';

const TRUST_FLAG = 'hasTrustDialogAccepted';

function claudeConfigFile(): string {
  const dir = process.env['CLAUDE_CONFIG_DIR'];
  return join(dir && dir.length > 0 ? dir : join(homedir(), '.claude'), '.claude.json');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 与生命周期夹具 seedClaudeWorkspaceTrust 相同的补写语义（幂等、不覆盖他键）。 */
export function seedClaudeWorkspaceTrust(paths: readonly string[]): string[] {
  const file = claudeConfigFile();
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    doc = {};
  }
  if (!isRecord(doc['projects'])) {
    doc['projects'] = {};
  }
  const projects = doc['projects'] as Record<string, unknown>;
  const seeded: string[] = [];
  for (const p of paths) {
    const entry = projects[p];
    if (isRecord(entry) && entry[TRUST_FLAG] === true) {
      continue;
    }
    projects[p] = { ...(isRecord(entry) ? entry : {}), [TRUST_FLAG]: true };
    seeded.push(p);
  }
  if (seeded.length > 0) {
    fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  }
  return seeded;
}

/** 撤销本次试点种下的条目（只删 flag 为 false 后的空条目/flag 本身，尽量保守）。 */
export async function removePilotTrustSeeds(prefix: string): Promise<string[]> {
  const file = claudeConfigFile();
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return [];
  }
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return [];
  }
  const projects = doc['projects'];
  if (!isRecord(projects)) {
    return [];
  }
  const removed: string[] = [];
  for (const key of Object.keys(projects)) {
    if (!key.includes(prefix)) {
      continue;
    }
    const entry = projects[key];
    if (!isRecord(entry)) {
      continue;
    }
    delete entry[TRUST_FLAG];
    if (Object.keys(entry).length === 0) {
      delete projects[key];
    }
    removed.push(key);
  }
  if (removed.length > 0) {
    const tmp = `${file}.gov-p04-${randomBytes(4).toString('hex')}`;
    await writeFile(tmp, JSON.stringify(doc, null, 2));
    await rename(tmp, file);
  }
  return removed;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
