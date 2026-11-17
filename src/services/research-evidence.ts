/**
 * 研究证据语义（P2.1）：research 任务四类证据之上的采集/分析/决策纪律。
 *
 * 职责边界（对应简报验收）：
 * - 采集只记录来源事实：appendResearchSource 只落 kind=source 的事实记录
 *   （摘要/uri/字节数/内容摘要），不夹带分析结论；记录态仅 COLLECTING/PARKED
 *   （PARKED 仍收迟到来源——「保留已完成证据」优先于状态收口）。
 * - 分析可回溯到来源：recordResearchAnalysis 逐主张校验引用——受支持主张必须
 *   ≥1 条本任务现行 source 证据引用；无来源支持的主张必须显式 unknown 且不得
 *   携带引用（二值对偶，杜绝「挂着引用的未知」与「裸断言」两种漂移）。
 *   校验后的分析以交付物落 artifactRoot（retain），事件留互查索引。
 * - 来源与主张互查：buildResearchClaimIndex 从事件真源重建 双向索引
 *   （来源 → 引用它的主张；主张 → 它引用的来源）与未知项清单。
 * - 决定四值：adopt/continue-experiment/to-engineering/shelve，以 decision
 *   证据（P1.2 冻结 schema）+ 结构化事件双落：证据 summary 携带结论前缀，
 *   事件携带机器可读 outcome 供编排层派生后续任务。
 * - 报告/ADR：recordResearchReport 只写 artifactRoot 交付目录与事件回执，
 *   不写 runRoot（过程目录 destroy 须先归档，交付物不进临时区）。
 *
 * 持久化复用 P1.2 的 workflow_evidence/events，不新增表；本模块零外部调用。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { GovError } from '../domain/errors.ts';
import type { GovConfig } from '../config.ts';
import {
  appendWorkflowEvidence,
  listWorkflowEvidence,
  readWorkflowStatus,
  type WorkflowEvidenceRow,
} from './workflow-state.ts';
import { asRunOrientedSpec } from '../domain/workflow-spec.ts';
import { loadDeclaredSpecAny, readTaskWorkType } from './tasks.ts';
import { recordTaskEvent, sha256Hex } from './submissions.ts';

/** 研究证据语义的事件 type（events 表自由 type，claim_worker_start 先例）。 */
export const RESEARCH_EVIDENCE_EVENT_TYPES = {
  analysisRecorded: 'research_analysis_recorded',
  decisionRecorded: 'research_decision_recorded',
  reportRecorded: 'research_report_recorded',
} as const;

/** 研究决定四值（简报 Outputs：采用/继续实验/转工程/搁置）。 */
export const RESEARCH_DECISION_OUTCOMES = [
  'adopt',
  'continue-experiment',
  'to-engineering',
  'shelve',
] as const;
export type ResearchDecisionOutcome = (typeof RESEARCH_DECISION_OUTCOMES)[number];

/** 分析记录态：分析在 ANALYZING 进行；DECISION_REVIEW 允许补交（终审材料）。 */
const ANALYSIS_ALLOWED_STATUSES = ['ANALYZING', 'DECISION_REVIEW'] as const;

export interface ResearchSourceInput {
  readonly summary: string;
  readonly uri?: string | undefined;
  readonly sourceBytes?: number | undefined;
  readonly contentHash?: string | undefined;
}

function requireResearchTask(db: DatabaseSync, taskId: string): void {
  if (readTaskWorkType(db, taskId) !== 'research') {
    throw new GovError('E_REQUEST_INVALID', `研究证据语义只适用 research 任务: ${taskId}`);
  }
}

function requireStatusIn(
  db: DatabaseSync,
  taskId: string,
  allowed: readonly string[],
  what: string,
): string {
  const { status } = readWorkflowStatus(db, taskId);
  if (!allowed.includes(status)) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `${what} 在工作流状态 ${status} 不可用(允许 ${allowed.join('/')}): ${taskId}`,
    );
  }
  return status;
}

/** 采集事实落证：只走 source 类（parse 层拒绝其他类别），不夹带分析字段。 */
export function appendResearchSource(
  db: DatabaseSync,
  taskId: string,
  input: ResearchSourceInput,
  actor: string,
): WorkflowEvidenceRow {
  requireResearchTask(db, taskId);
  requireStatusIn(db, taskId, ['COLLECTING', 'PARKED'], '来源事实记录');
  if (input.sourceBytes !== undefined && (!Number.isInteger(input.sourceBytes) || input.sourceBytes < 0)) {
    throw new GovError('E_REQUEST_INVALID', `sourceBytes 必须是非负整数: ${String(input.sourceBytes)}`);
  }
  return appendWorkflowEvidence(
    db,
    taskId,
    {
      kind: 'source',
      summary: input.summary,
      ...(input.uri !== undefined ? { uri: input.uri } : {}),
      ...(input.sourceBytes !== undefined ? { sourceBytes: input.sourceBytes } : {}),
      ...(input.contentHash !== undefined ? { contentHash: input.contentHash } : {}),
    },
    actor,
  );
}

// ---------------------------------------------------------------------------
// 来源清单
// ---------------------------------------------------------------------------

export interface ResearchSourceList {
  readonly taskId: string;
  readonly sources: readonly WorkflowEvidenceRow[];
  readonly totalSourceBytes: number;
}

/** 来源清单 = 现行 source 证据集（未被修正），字节合计以记录值为准。 */
export function listResearchSources(db: DatabaseSync, taskId: string): ResearchSourceList {
  requireResearchTask(db, taskId);
  const sources = listWorkflowEvidence(db, taskId).current.filter((row) => row.kind === 'source');
  const totalSourceBytes = sources.reduce((sum, row) => {
    const bytes = (row.record as { sourceBytes?: unknown }).sourceBytes;
    return sum + (typeof bytes === 'number' ? bytes : 0);
  }, 0);
  return { taskId, sources, totalSourceBytes };
}

// ---------------------------------------------------------------------------
// 分析（可回溯到来源；无来源支持标未知）
// ---------------------------------------------------------------------------

export interface ResearchSourceClaim {
  /** 主张文本（非空）。 */
  readonly text: string;
  /** 引用的本任务现行 source 证据 ID；unknown 主张必须为空。 */
  readonly sourceEvidenceIds: readonly string[];
  /** true = 显式未知：无来源支持，不得携带引用。 */
  readonly unknown: boolean;
}

export interface ResearchAnalysisNote {
  readonly topic: string;
  readonly claims: readonly ResearchSourceClaim[];
}

export interface ResearchAnalysisReceipt {
  readonly taskId: string;
  readonly topic: string;
  /** 交付物绝对路径（artifactRoot 之下，retain 语义）。 */
  readonly artifactPath: string;
  readonly claimCount: number;
  readonly supportedCount: number;
  readonly unknownCount: number;
}

function currentSourceEvidenceIds(db: DatabaseSync, taskId: string): Set<string> {
  return new Set(
    listWorkflowEvidence(db, taskId)
      .current.filter((row) => row.kind === 'source')
      .map((row) => row.evidenceId),
  );
}

/**
 * 记录一条分主题分析笔记：先逐主张校验引用（受支持 ⇔ 引用现行 source 证据；
 * 未知 ⇔ 零引用），再把校验后的笔记作为交付物写入 artifactRoot，并留
 * research_analysis_recorded 事件（互查索引的真源）。
 */
export function recordResearchAnalysis(
  deps: { readonly db: DatabaseSync; readonly config: GovConfig },
  taskId: string,
  note: ResearchAnalysisNote,
  actor: string,
): ResearchAnalysisReceipt {
  const db = deps.db;
  requireResearchTask(db, taskId);
  requireStatusIn(db, taskId, ANALYSIS_ALLOWED_STATUSES, '分析记录');
  if (note.topic.trim().length === 0) {
    throw new GovError('E_REQUEST_INVALID', '分析笔记 topic 不得为空');
  }
  if (note.claims.length === 0) {
    throw new GovError('E_REQUEST_INVALID', '分析笔记至少含一条主张');
  }
  const knownSources = currentSourceEvidenceIds(db, taskId);
  const citations: Array<readonly string[]> = [];
  let supportedCount = 0;
  let unknownCount = 0;
  for (const [index, claim] of note.claims.entries()) {
    if (claim.text.trim().length === 0) {
      throw new GovError('E_REQUEST_INVALID', `主张 ${index + 1} 文本不得为空`);
    }
    if (claim.unknown) {
      if (claim.sourceEvidenceIds.length > 0) {
        throw new GovError(
          'E_REQUEST_INVALID',
          `未知主张(${claim.text.slice(0, 24)}…)不得携带来源引用——无来源支持的断言只标未知`,
        );
      }
      unknownCount += 1;
    } else {
      if (claim.sourceEvidenceIds.length === 0) {
        throw new GovError(
          'E_REQUEST_INVALID',
          `主张(${claim.text.slice(0, 24)}…)无来源支持: 必须引用现行 source 证据或显式标 unknown`,
        );
      }
      for (const evidenceId of claim.sourceEvidenceIds) {
        if (!knownSources.has(evidenceId)) {
          throw new GovError(
            'E_REQUEST_INVALID',
            `主张(${claim.text.slice(0, 24)}…)引用的不是本任务现行 source 证据: ${evidenceId}`,
          );
        }
      }
      supportedCount += 1;
    }
    citations.push(claim.sourceEvidenceIds);
  }

  const spec = asRunOrientedSpec(loadDeclaredSpecAny(db, taskId, deps.config));
  const prior = db
    .prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = ?")
    .get(taskId, RESEARCH_EVIDENCE_EVENT_TYPES.analysisRecorded);
  const seq = Number(prior?.c ?? 0) + 1;
  const analysisDir = join(spec.artifactRoot, 'research', 'analysis');
  mkdirSync(analysisDir, { recursive: true });
  const artifactPath = join(analysisDir, `${String(seq).padStart(3, '0')}.json`);
  const artifact = {
    taskId,
    topic: note.topic,
    recordedBy: actor,
    recordedAt: new Date().toISOString(),
    claims: note.claims.map((claim) => ({
      text: claim.text,
      sourceEvidenceIds: [...claim.sourceEvidenceIds],
      unknown: claim.unknown,
    })),
  };
  writeFileSync(artifactPath, JSON.stringify(artifact, null, 2), 'utf8');
  recordTaskEvent(db, taskId, RESEARCH_EVIDENCE_EVENT_TYPES.analysisRecorded, actor, {
    topic: note.topic,
    artifactPath,
    claimCount: note.claims.length,
    supportedCount,
    unknownCount,
    // 事件是互查索引的真源：主张文本与引用一并入账，索引不依赖交付物在盘。
    texts: note.claims.map((claim) => claim.text),
    citations: note.claims.map((claim) => [...claim.sourceEvidenceIds]),
  });
  return {
    taskId,
    topic: note.topic,
    artifactPath,
    claimCount: note.claims.length,
    supportedCount,
    unknownCount,
  };
}

export interface ResearchClaimIndex {
  readonly taskId: string;
  /** source 证据 ID → 引用它的主张（来源 → 主张方向）。 */
  readonly claimsBySource: ReadonlyMap<string, readonly { readonly topic: string; readonly text: string }[]>;
  /** 主张 → 引用的来源（主张 → 来源方向）；unknown 主张引用为空。 */
  readonly claims: readonly {
    readonly topic: string;
    readonly text: string;
    readonly sourceEvidenceIds: readonly string[];
    readonly unknown: boolean;
  }[];
  readonly unknownCount: number;
}

/** 来源与主张互查：从 research_analysis_recorded 事件真源重建双向索引。 */
export function buildResearchClaimIndex(db: DatabaseSync, taskId: string): ResearchClaimIndex {
  requireResearchTask(db, taskId);
  const rows = db
    .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq ASC')
    .all(taskId, RESEARCH_EVIDENCE_EVENT_TYPES.analysisRecorded);
  const claims: ResearchClaimIndex['claims'][number][] = [];
  const bySource = new Map<string, { topic: string; text: string }[]>();
  let unknownCount = 0;
  for (const row of rows) {
    let payload: {
      topic?: unknown;
      texts?: unknown;
      citations?: unknown;
    };
    try {
      payload = JSON.parse(String(row.payload_json)) as { topic?: unknown; texts?: unknown; citations?: unknown };
    } catch {
      continue; // 损坏行跳过：索引以可解析账本为准（events 读取先例）
    }
    const topic = typeof payload.topic === 'string' ? payload.topic : '(topic 缺失)';
    const texts = Array.isArray(payload.texts) ? payload.texts.map(String) : [];
    const citations = Array.isArray(payload.citations)
      ? payload.citations.map((ids) => (Array.isArray(ids) ? ids.map(String) : []))
      : [];
    for (const [index, text] of texts.entries()) {
      const ids = citations[index] ?? [];
      const unknown = ids.length === 0;
      if (unknown) {
        unknownCount += 1;
      }
      claims.push({ topic, text, sourceEvidenceIds: ids, unknown });
      for (const id of ids) {
        const list = bySource.get(id) ?? [];
        list.push({ topic, text });
        bySource.set(id, list);
      }
    }
  }
  return { taskId, claimsBySource: bySource, claims, unknownCount };
}

// ---------------------------------------------------------------------------
// 决定（四值）与报告/ADR
// ---------------------------------------------------------------------------

export interface ResearchDecisionInput {
  readonly outcome: string;
  readonly rationale: string;
  readonly decidedBy?: string | undefined;
}

export interface ResearchDecisionReceipt {
  readonly taskId: string;
  readonly outcome: ResearchDecisionOutcome;
  readonly evidenceId: string;
}

/**
 * 记录研究决定：outcome 四值校验后落 decision 证据（summary 携带结论前缀，
 * schema 保持 P1.2 冻结形状）+ research_decision_recorded 结构化事件。
 */
export function recordResearchDecision(
  db: DatabaseSync,
  taskId: string,
  input: ResearchDecisionInput,
  actor: string,
): ResearchDecisionReceipt {
  requireResearchTask(db, taskId);
  requireStatusIn(db, taskId, ['ANALYZING', 'DECISION_REVIEW'], '研究决定记录');
  if (!(RESEARCH_DECISION_OUTCOMES as readonly string[]).includes(input.outcome)) {
    throw new GovError(
      'E_REQUEST_INVALID',
      `研究决定 outcome 必须是 ${RESEARCH_DECISION_OUTCOMES.join('/')}: ${input.outcome}`,
    );
  }
  if (input.rationale.trim().length === 0) {
    throw new GovError('E_REQUEST_INVALID', '研究决定必须携带理由(rationale)');
  }
  const outcome = input.outcome as ResearchDecisionOutcome;
  const row = appendWorkflowEvidence(
    db,
    taskId,
    {
      kind: 'decision',
      summary: `${outcome}: ${input.rationale}`,
      ...(input.decidedBy !== undefined ? { decidedBy: input.decidedBy } : {}),
    },
    actor,
  );
  recordTaskEvent(db, taskId, RESEARCH_EVIDENCE_EVENT_TYPES.decisionRecorded, actor, {
    outcome,
    rationale: input.rationale,
    evidenceId: row.evidenceId,
    ...(input.decidedBy !== undefined ? { decidedBy: input.decidedBy } : {}),
  });
  return { taskId, outcome, evidenceId: row.evidenceId };
}

export const RESEARCH_REPORT_KINDS = ['report', 'adr'] as const;
export type ResearchReportKind = (typeof RESEARCH_REPORT_KINDS)[number];

export interface ResearchReportReceipt {
  readonly taskId: string;
  readonly kind: ResearchReportKind;
  readonly artifactPath: string;
  readonly bytes: number;
}

/**
 * 报告或 ADR 交付：正文写入 artifactRoot/research/<kind>.md（retain 目录），
 * 事件回执记录路径/字节数/内容摘要——内容摘要供读取方复验文件未被改动，
 * 与归档清单的逐文件哈希互为独立校验面。
 */
export function recordResearchReport(
  deps: { readonly db: DatabaseSync; readonly config: GovConfig },
  taskId: string,
  input: { readonly kind: string; readonly markdown: string },
  actor: string,
): ResearchReportReceipt {
  const db = deps.db;
  requireResearchTask(db, taskId);
  requireStatusIn(db, taskId, ANALYSIS_ALLOWED_STATUSES, '报告/ADR 记录');
  if (!(RESEARCH_REPORT_KINDS as readonly string[]).includes(input.kind)) {
    throw new GovError('E_REQUEST_INVALID', `报告类别必须是 ${RESEARCH_REPORT_KINDS.join('/')}: ${input.kind}`);
  }
  if (input.markdown.trim().length === 0) {
    throw new GovError('E_REQUEST_INVALID', '报告正文不得为空');
  }
  const kind = input.kind as ResearchReportKind;
  const spec = asRunOrientedSpec(loadDeclaredSpecAny(db, taskId, deps.config));
  const reportDir = join(spec.artifactRoot, 'research');
  mkdirSync(reportDir, { recursive: true });
  const artifactPath = join(reportDir, `${kind}.md`);
  writeFileSync(artifactPath, input.markdown, 'utf8');
  const bytes = Buffer.byteLength(input.markdown, 'utf8');
  recordTaskEvent(db, taskId, RESEARCH_EVIDENCE_EVENT_TYPES.reportRecorded, actor, {
    kind,
    artifactPath,
    bytes,
    contentHash: sha256Hex(input.markdown),
  });
  return { taskId, kind, artifactPath, bytes };
}

/** 事件回执里的内容摘要复验助手（读取方按 §13.8 复验语义）。 */
export function verifyResearchReportContent(markdown: string, expectedHash: string): boolean {
  return sha256Hex(markdown) === expectedHash;
}
