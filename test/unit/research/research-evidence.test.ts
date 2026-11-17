/**
 * P2.1 研究证据语义单测：采集只记来源事实、分析主张回溯到来源、无来源断言
 * 标未知、来源与主张互查、决定四值与报告交付面。
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  appendResearchSource,
  buildResearchClaimIndex,
  listResearchSources,
  recordResearchAnalysis,
  recordResearchDecision,
  recordResearchReport,
  RESEARCH_DECISION_OUTCOMES,
  verifyResearchReportContent,
} from '../../../src/services/research-evidence.ts';
import { applyWorkflowTransition } from '../../../src/services/workflow-state.ts';
import { createResearchHost, setupCollectingTask, type ResearchHost } from './testing.ts';
import { expectGovError } from '../claims/testing.ts';

const hosts: ResearchHost[] = [];

function host(): ResearchHost {
  const h = createResearchHost();
  hosts.push(h);
  return h;
}

after(async () => {
  for (const h of hosts) {
    h.dispose();
  }
});

async function sourceFixture(h: ResearchHost): Promise<{ taskId: string; sourceA: string; sourceB: string }> {
  const { taskId } = await setupCollectingTask(h, { taskId: 'gt-evidence-1' });
  const a = await appendResearchSource(
    h.db,
    taskId,
    { summary: '来源 A 事实', uri: 'https://a.example/x', sourceBytes: 100 },
    'cap-collect',
  );
  const b = await appendResearchSource(h.db, taskId, { summary: '来源 B 事实', sourceBytes: 200 }, 'cap-collect');
  return { taskId, sourceA: a.evidenceId, sourceB: b.evidenceId };
}

test('appendResearchSource：只落 source 事实记录；负字节拒绝；状态门 COLLECTING/PARKED', async () => {
  const h = host();
  const { taskId } = await sourceFixture(h);
  await expectGovError(
    (async () =>
      appendResearchSource(h.db, taskId, { summary: 'x', sourceBytes: -1 }, 'cap-c'))(),
    'E_REQUEST_INVALID',
    '非负整数',
  );
  // 进入 ANALYZING 后采集记录被拒（采集段只产来源事实）。
  applyWorkflowTransition(h.db, taskId, 'advance', { actor: 'cap-e' });
  await expectGovError(
    (async () => appendResearchSource(h.db, taskId, { summary: '迟到' }, 'cap-c'))(),
    'E_REQUEST_INVALID',
    '来源事实记录',
  );
  const list = listResearchSources(h.db, taskId);
  assert.equal(list.sources.length, 2);
  assert.equal(list.totalSourceBytes, 300);
});

test('recordResearchAnalysis：受支持主张必须引用现行 source 证据；未知主张不得携带引用', async () => {
  const h = host();
  const { taskId, sourceA } = await sourceFixture(h);
  applyWorkflowTransition(h.db, taskId, 'advance', { actor: 'cap-e' }); // ANALYZING

  // 裸断言（无引用且未标 unknown）拒绝。
  await expectGovError(
    (async () =>
      recordResearchAnalysis({ db: h.db, config: h.config }, taskId, {
        topic: 't',
        claims: [{ text: '无来源支持的断言', sourceEvidenceIds: [], unknown: false }],
      }, 'cap-a'))(),
    'E_REQUEST_INVALID',
    '必须引用现行 source 证据或显式标 unknown',
  );
  // unknown 主张携带引用拒绝（二值对偶）。
  await expectGovError(
    (async () =>
      recordResearchAnalysis({ db: h.db, config: h.config }, taskId, {
        topic: 't',
        claims: [{ text: '挂引用的未知', sourceEvidenceIds: [sourceA], unknown: true }],
      }, 'cap-a'))(),
    'E_REQUEST_INVALID',
    '不得携带来源引用',
  );
  // 引用不存在/非本任务证据拒绝。
  await expectGovError(
    (async () =>
      recordResearchAnalysis({ db: h.db, config: h.config }, taskId, {
        topic: 't',
        claims: [{ text: '引用幽灵来源', sourceEvidenceIds: ['gwe_ghost'], unknown: false }],
      }, 'cap-a'))(),
    'E_REQUEST_INVALID',
    '不是本任务现行 source 证据',
  );

  const receipt = await recordResearchAnalysis({ db: h.db, config: h.config }, taskId, {
    topic: '通道注入安全性',
    claims: [
      { text: 'settings 经 agent Command 注入', sourceEvidenceIds: [sourceA], unknown: false },
      { text: '旧版 Orca 兼容行为未证实', sourceEvidenceIds: [], unknown: true },
    ],
  }, 'cap-a');
  assert.equal(receipt.claimCount, 2);
  assert.equal(receipt.supportedCount, 1);
  assert.equal(receipt.unknownCount, 1);
  assert.ok(receipt.artifactPath.startsWith(h.artifactRoot));
  const artifact = JSON.parse(fs.readFileSync(receipt.artifactPath, 'utf8')) as {
    claims: { sourceEvidenceIds: string[]; unknown: boolean }[];
  };
  assert.deepEqual(artifact.claims[0]?.sourceEvidenceIds, [sourceA]);
});

test('buildResearchClaimIndex：来源与主张双向互查，未知项单列', async () => {
  const h = host();
  const { taskId, sourceA, sourceB } = await sourceFixture(h);
  applyWorkflowTransition(h.db, taskId, 'advance', { actor: 'cap-e' });
  await recordResearchAnalysis({ db: h.db, config: h.config }, taskId, {
    topic: 'T1',
    claims: [
      { text: '主张甲', sourceEvidenceIds: [sourceA, sourceB], unknown: false },
      { text: '主张乙', sourceEvidenceIds: [sourceB], unknown: false },
    ],
  }, 'cap-a');
  await recordResearchAnalysis({ db: h.db, config: h.config }, taskId, {
    topic: 'T2',
    claims: [{ text: '待证事项', sourceEvidenceIds: [], unknown: true }],
  }, 'cap-a');

  const index = buildResearchClaimIndex(h.db, taskId);
  // 来源 → 主张。
  assert.deepEqual(
    (index.claimsBySource.get(sourceA) ?? []).map((c) => c.text),
    ['主张甲'],
  );
  assert.deepEqual(
    (index.claimsBySource.get(sourceB) ?? []).map((c) => c.text),
    ['主张甲', '主张乙'],
  );
  // 主张 → 来源。
  const first = index.claims[0];
  assert.equal(first?.text, '主张甲');
  assert.deepEqual(first?.sourceEvidenceIds, [sourceA, sourceB]);
  assert.equal(index.unknownCount, 1);
  assert.equal(index.claims.filter((c) => c.unknown)[0]?.text, '待证事项');
});

test('recordResearchDecision：四值枚举校验 + 证据与结构化事件双落', async () => {
  const h = host();
  const { taskId } = await sourceFixture(h);
  applyWorkflowTransition(h.db, taskId, 'advance', { actor: 'cap-e' });
  applyWorkflowTransition(h.db, taskId, 'advance', { actor: 'cap-e' }); // DECISION_REVIEW
  await expectGovError(
    (async () => recordResearchDecision(h.db, taskId, { outcome: 'maybe', rationale: 'r' }, 'cap-d'))(),
    'E_REQUEST_INVALID',
    'outcome',
  );
  const receipt = await recordResearchDecision(
    h.db,
    taskId,
    { outcome: 'continue-experiment', rationale: '需要对照实验确认', decidedBy: 'board' },
    'cap-d',
  );
  assert.ok(RESEARCH_DECISION_OUTCOMES.includes(receipt.outcome));
  const row = h.db
    .prepare('SELECT payload_json FROM workflow_evidence WHERE evidence_id = ?')
    .get(receipt.evidenceId);
  assert.ok(row, '决定证据行存在');
  const payload = JSON.parse(String(row.payload_json)) as { kind: string; summary: string };
  assert.equal(payload.kind, 'decision');
  assert.ok(payload.summary.startsWith('continue-experiment: '));
  const event = h.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'research_decision_recorded'")
    .get(taskId);
  assert.ok(event, '决定事件存在');
  const eventPayload = JSON.parse(String(event.payload_json)) as { outcome: string; evidenceId: string };
  assert.equal(eventPayload.outcome, 'continue-experiment');
  assert.equal(eventPayload.evidenceId, receipt.evidenceId);
});

test('recordResearchReport：report/ADR 写 artifactRoot，事件可复验内容', async () => {
  const h = host();
  const { taskId } = await sourceFixture(h);
  applyWorkflowTransition(h.db, taskId, 'advance', { actor: 'cap-e' });
  await expectGovError(
    (async () => recordResearchReport({ db: h.db, config: h.config }, taskId, { kind: 'paper', markdown: 'x' }, 'cap-a'))(),
    'E_REQUEST_INVALID',
    '报告类别',
  );
  const markdown = '# ADR-001\n\n采纳绝对路径 settings 注入。\n';
  const receipt = await recordResearchReport({ db: h.db, config: h.config }, taskId, { kind: 'adr', markdown }, 'cap-a');
  assert.equal(receipt.kind, 'adr');
  assert.equal(receipt.artifactPath, path.join(h.artifactRoot, 'research', 'adr.md'));
  assert.equal(fs.readFileSync(receipt.artifactPath, 'utf8'), markdown);
  const event = h.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'research_report_recorded'")
    .get(taskId);
  assert.ok(event, '报告事件存在');
  const payload = JSON.parse(String(event.payload_json)) as { contentHash: string; bytes: number };
  assert.ok(verifyResearchReportContent(markdown, payload.contentHash));
  assert.ok(!verifyResearchReportContent(`${markdown}tampered`, payload.contentHash));
  assert.equal(payload.bytes, Buffer.byteLength(markdown, 'utf8'));
});

test('非 research 任务在证据语义面被拒', async () => {
  const h = host();
  const { declareTask } = await import('../../../src/services/tasks.ts');
  const { sampleSpec } = await import('../claims/testing.ts');
  const declared = await declareTask(
    { db: h.db, config: h.config, orca: h.orca },
    { spec: sampleSpec({ taskId: 'gt-evidence-eng' }), session: 'cap-d' },
  );
  await expectGovError(
    (async () => listResearchSources(h.db, declared.taskId))(),
    'E_REQUEST_INVALID',
    '只适用 research 任务',
  );
});
