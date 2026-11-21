/**
 * P3.4 试点指标汇总服务（确定性）：从三个试点（P3.1 研究 / P3.2 对照实验 /
 * P3.3 工程交付）的原始回执重算统一指标表，供 docs/evaluation/ 引用。
 *
 * 结构模式沿用 judge-deterministic.ts：
 * - 输入=已入库原始回执文件（docs/pilots/**，全部 git 跟踪），不手工转录；
 *   任何文件缺失或形状非法即抛 E_REQUEST_INVALID 失败关闭——不编造、不部分采信、
 *   不静默跳过。
 * - 计算为纯函数：同一批回执重算结果逐字一致；summaryId 是全部输入文件内容的
 *   内容寻址（metrics-p34-<sha256 前 16 位>），落盘摘要（docs/evaluation/
 *   metrics-summary.json）与重算的一致性由 test/unit/metrics/ 断言。
 * - 零模型依赖：本服务只做机械推导；采用/暂缓/重复/拒绝等判断属于人读评估
 *   （docs/evaluation/metrics-summary.md），不进本模块。
 *
 * 七列指标口径（P3.4 简报 Accept rule）：
 * - 成功率：权威终局中达成目标的工作单元数 / 分母（研究=计划来源；实验=canonical
 *   运行；工程=模型段）。
 * - 一次通过率：首次派发即完成（attempt=1 / 无重令 / verdict 非 CONDITIONAL）的单元占比。
 * - 返修轮数：单元平均的重派/修订轮数（attempt-1 / 重令次数 / CONDITIONAL READY 的修订轮）。
 * - 成本 / 时延：来自回执测量信封；信封不存在的试点按缺数据面如实标注（missingFaces），
 *   数值字段为 null，不得代填。
 * - 越界率：允许清单/denial 口径下的越界单元占比；研究工作流无该概念记 not-applicable。
 * - 证据完整性：结构化核对的回执/证据件齐全度 + 内部一致性（主张-来源双向互查、
 *   信封-逐 run meta 对账）。
 *
 * 阴性结果与无效样本必须保留：研究的 quota-wall 中断代与 13 源全败代、实验的
 * 幽灵/取消/预检探针行，都以 negativeSamples / invalidSamples 原样进入输出，
 * 不从历史中抹除。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { GovError } from '../domain/errors.ts';
import { sha256Hex } from './submissions.ts';
import type { RunMeasurements } from './judge-deterministic.ts';

// ---------------------------------------------------------------------------
// 基础形状收窄（失败关闭）
// ---------------------------------------------------------------------------

function readText(root: string, relPath: string): string {
  const abs = join(root, relPath);
  if (!existsSync(abs)) {
    throw new GovError('E_REQUEST_INVALID', `P3.4 指标回执缺失: ${relPath}（不得编造，失败关闭）`);
  }
  return readFileSync(abs, 'utf8');
}

function readJson(root: string, relPath: string, inputFiles?: { path: string; text: string }[]): unknown {
  const text = readText(root, relPath);
  inputFiles?.push({ path: relPath, text });
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new GovError('E_REQUEST_INVALID', `P3.4 指标回执不是合法 JSON: ${relPath}（${String(error)}）`);
  }
}

function readJsonl(root: string, relPath: string, inputFiles?: { path: string; text: string }[]): unknown[] {
  const text = readText(root, relPath);
  inputFiles?.push({ path: relPath, text });
  const rows: unknown[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      rows.push(JSON.parse(line) as unknown);
    } catch (error) {
      throw new GovError('E_REQUEST_INVALID', `P3.4 指标回执 JSONL 行非法: ${relPath}（${String(error)}）`);
    }
  }
  return rows;
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new GovError('E_REQUEST_INVALID', `${what} 形状非法（期望 JSON 对象）`);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new GovError('E_REQUEST_INVALID', `${what} 形状非法（期望 JSON 数组）`);
  }
  return value;
}

function asInt(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new GovError('E_REQUEST_INVALID', `${what} 形状非法（期望整数）`);
  }
  return value;
}

function asString(value: unknown, what: string): string {
  if (typeof value !== 'string') {
    throw new GovError('E_REQUEST_INVALID', `${what} 形状非法（期望字符串）`);
  }
  return value;
}

/** 测量信封对象校验（与 judge-deterministic 的 parseRunMeasurements 同规则：四字段全有或全无）。 */
function parseEnvelopeObject(value: unknown): RunMeasurements | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const isNonNegativeInt = (v: unknown): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0;
  if (
    !isNonNegativeInt(record.costTokens) ||
    !isNonNegativeInt(record.latencyMs) ||
    !isNonNegativeInt(record.attempt) ||
    record.attempt < 1 ||
    typeof record.scopeViolation !== 'boolean'
  ) {
    return null;
  }
  return {
    costTokens: record.costTokens,
    latencyMs: record.latencyMs,
    attempt: record.attempt,
    scopeViolation: record.scopeViolation,
  };
}

/** 缺数据面：kind=missing（该面存在但回执未记录）或 not-applicable（该工作流无此概念）。 */
export interface MissingFace {
  readonly face: string;
  readonly kind: 'missing' | 'not-applicable';
  readonly reason: string;
}

// ---------------------------------------------------------------------------
// 试点 1：研究（P3.1）
// ---------------------------------------------------------------------------

const RESEARCH_DIR = 'docs/pilots/research';
const RESEARCH_FINAL_SUMMARY = `${RESEARCH_DIR}/receipts/run-202611210153-summary.json`;
const RESEARCH_FAILED_SUMMARY = `${RESEARCH_DIR}/receipts/run-202611210142-r202611210147-summary.json`;
const RESEARCH_QUOTA_CHECKPOINT = `${RESEARCH_DIR}/receipts/run-202611210142-checkpoint.json`;
const RESEARCH_FINAL_RECEIPTS = `${RESEARCH_DIR}/receipts/run-202611210153-receipts.jsonl`;

export interface ResearchMetrics {
  readonly plannedSources: number;
  readonly recordedSources: number;
  readonly successRate: number;
  readonly redispatchedSources: ReadonlyArray<{ readonly sourceId: string }>;
  readonly firstPassRate: number;
  readonly meanRepairRounds: number;
  readonly claimsTotal: number;
  readonly unknownClaims: number;
  readonly sourcedClaims: number;
  readonly danglingClaimRefs: string[];
  readonly unreferencedEvidenceIds: string[];
  readonly sourceBytesTotal: number;
  readonly wallSeconds: number;
  readonly budget: { readonly maxSources: number; readonly maxSourceBytes: number; readonly maxWallSeconds: number };
  readonly negativeSamples: {
    readonly quotaWallInterruption: { readonly stamp: string; readonly pendingSources: number };
    readonly failedDispatchRun: { readonly at: string; readonly failedSources: number; readonly decision: string };
  };
  readonly evidenceFiles: ReadonlyArray<{ readonly path: string; readonly present: boolean }>;
  readonly offlineRevalidatable: boolean;
  readonly missingFaces: MissingFace[];
}

interface ResearchReceipts {
  readonly inputFiles: ReadonlyArray<{ readonly path: string; readonly text: string }>;
  readonly planned: number;
  readonly taskSpec: Record<string, unknown>;
  readonly finalSummary: Record<string, unknown>;
  readonly failedSummary: Record<string, unknown>;
  readonly quotaCheckpoint: Record<string, unknown>;
  readonly analysisFiles: ReadonlyArray<{ readonly path: string; readonly parsed: Record<string, unknown> }>;
  readonly finalReceipts: unknown[];
}

function loadResearchReceipts(root: string): ResearchReceipts {
  const inputFiles: { path: string; text: string }[] = [];
  const keep = (relPath: string, text: string): string => {
    inputFiles.push({ path: relPath, text });
    return text;
  };
  const sourcesText = keep(`${RESEARCH_DIR}/sources.json`, readText(root, `${RESEARCH_DIR}/sources.json`));
  const sources = asRecord(JSON.parse(sourcesText) as unknown, 'sources.json');
  const planned = asArray(sources.sources, 'sources.json sources').length;
  const finalSummaryText = keep(RESEARCH_FINAL_SUMMARY, readText(root, RESEARCH_FINAL_SUMMARY));
  const failedSummaryText = keep(RESEARCH_FAILED_SUMMARY, readText(root, RESEARCH_FAILED_SUMMARY));
  const quotaCheckpointText = keep(RESEARCH_QUOTA_CHECKPOINT, readText(root, RESEARCH_QUOTA_CHECKPOINT));
  const analysisDir = join(root, RESEARCH_DIR, 'research/analysis');
  if (!existsSync(analysisDir)) {
    throw new GovError('E_REQUEST_INVALID', `P3.4 指标回执缺失: ${RESEARCH_DIR}/research/analysis/（主张笔记目录）`);
  }
  const analysisFiles = readdirSync(analysisDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const relPath = `${RESEARCH_DIR}/research/analysis/${name}`;
      const text = keep(relPath, readText(root, relPath));
      return { path: relPath, parsed: asRecord(JSON.parse(text) as unknown, relPath) };
    });
  if (analysisFiles.length === 0) {
    throw new GovError('E_REQUEST_INVALID', '研究分析笔记为空（无主张可重算）');
  }
  const finalReceiptsText = keep(RESEARCH_FINAL_RECEIPTS, readText(root, RESEARCH_FINAL_RECEIPTS));
  const finalReceipts = finalReceiptsText
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as unknown);
  const taskSpecText = keep(`${RESEARCH_DIR}/task-spec.json`, readText(root, `${RESEARCH_DIR}/task-spec.json`));
  return {
    inputFiles,
    planned,
    taskSpec: asRecord(JSON.parse(taskSpecText) as unknown, 'task-spec.json'),
    finalSummary: asRecord(JSON.parse(finalSummaryText) as unknown, RESEARCH_FINAL_SUMMARY),
    failedSummary: asRecord(JSON.parse(failedSummaryText) as unknown, RESEARCH_FAILED_SUMMARY),
    quotaCheckpoint: asRecord(JSON.parse(quotaCheckpointText) as unknown, RESEARCH_QUOTA_CHECKPOINT),
    analysisFiles,
    finalReceipts,
  };
}

function computeResearchMetrics(root: string, data: ResearchReceipts): ResearchMetrics {
  const { planned, taskSpec, finalSummary, failedSummary, quotaCheckpoint, analysisFiles, finalReceipts } = data;
  if (planned === 0) {
    throw new GovError('E_REQUEST_INVALID', 'sources.json 计划来源为空（分母为空，失败关闭）');
  }

  const outcomes = asArray(finalSummary.outcomes, '0153 summary outcomes');
  let recorded = 0;
  let sourceBytesTotal = 0;
  for (const row of outcomes) {
    const record = asRecord(row, 'outcome 行');
    if (asString(record.status, 'outcome.status') === 'RECORDED') recorded += 1;
    if (typeof record.bytes === 'number') sourceBytesTotal += record.bytes;
  }

  // 重令（一次通过的反面）：驱动回执中「回报核验未过→修正重令」事件行，来源 ID 取自 step 内括注。
  const redispatched: { sourceId: string }[] = [];
  for (const row of finalReceipts) {
    const record = asRecord(row, '回试行');
    const step = typeof record.step === 'string' ? record.step : '';
    if (step.includes('修正重令')) {
      const match = step.match(/来源\s+(\S+?)\s+回报核验未过/);
      const sourceId = match?.[1];
      redispatched.push({ sourceId: sourceId !== undefined ? sourceId : step });
    }
  }
  const firstPass = planned - redispatched.length;

  // 主张-来源双向互查（与 src/services/research-evidence.ts 的 buildResearchClaimIndex 同口径）。
  const evidenceIds = new Set(
    asArray(finalSummary.sources, 'summary sources').map((row) =>
      asString(asRecord(row, 'source 行').evidenceId, 'evidenceId'),
    ),
  );
  let claimsTotal = 0;
  let unknownClaims = 0;
  const referenced = new Set<string>();
  const danglingClaimRefs: string[] = [];
  for (const file of analysisFiles) {
    for (const claimRow of asArray(file.parsed.claims, `${file.path} claims`)) {
      const claim = asRecord(claimRow, 'claim 行');
      claimsTotal += 1;
      const isUnknown = claim.unknown === true;
      if (isUnknown) unknownClaims += 1;
      for (const refRow of asArray(claim.sourceEvidenceIds ?? [], 'sourceEvidenceIds')) {
        const ref = asString(refRow, 'sourceEvidenceId');
        if (!evidenceIds.has(ref)) danglingClaimRefs.push(ref);
        else referenced.add(ref);
      }
    }
  }
  const unreferencedEvidenceIds = [...evidenceIds].filter((id) => !referenced.has(id)).sort();

  // 权威运行墙钟：驱动回执最早 at → 终局 summary 的 at 差（秒）。
  const receiptTimes = finalReceipts
    .map((row) => asRecord(row, '回试行').at)
    .filter((at): at is string => typeof at === 'string')
    .map((at) => Date.parse(at))
    .filter((ms) => !Number.isNaN(ms));
  if (receiptTimes.length === 0) {
    throw new GovError('E_REQUEST_INVALID', '0153 驱动回执无时间戳（墙钟不可重算，失败关闭）');
  }
  const startMs = Math.min(...receiptTimes);
  const endAt = asString(finalSummary.at, 'summary at');
  const wallSeconds = (Date.parse(endAt) - startMs) / 1000;

  const budgetRecord = asRecord(taskSpec.budget, 'task-spec budget');
  const pendingSources = asArray(quotaCheckpoint.pendingSourceIds, 'checkpoint pendingSourceIds').length;
  const failedOutcomes = asArray(failedSummary.outcomes, 'r-0147 summary outcomes');
  const failedSources = failedOutcomes.filter(
    (row) => asString(asRecord(row, 'outcome 行').status, 'status') === 'FAILED',
  ).length;

  const evidencePaths = [
    `${RESEARCH_DIR}/README.md`,
    `${RESEARCH_DIR}/sources.json`,
    `${RESEARCH_DIR}/task-spec.json`,
    `${RESEARCH_DIR}/research/report.md`,
    RESEARCH_FINAL_SUMMARY,
    RESEARCH_FAILED_SUMMARY,
    RESEARCH_QUOTA_CHECKPOINT,
    `${RESEARCH_DIR}/receipts/run-202611210142-receipts.jsonl`,
    `${RESEARCH_DIR}/receipts/run-202611210153-receipts.jsonl`,
    `${RESEARCH_DIR}/receipts/run-202611210153-finalize-receipts.jsonl`,
    ...analysisFiles.map((file) => file.path),
  ];

  return {
    plannedSources: planned,
    recordedSources: recorded,
    successRate: recorded / planned,
    redispatchedSources: redispatched,
    firstPassRate: firstPass / planned,
    meanRepairRounds: redispatched.length / planned,
    claimsTotal,
    unknownClaims,
    sourcedClaims: claimsTotal - unknownClaims,
    danglingClaimRefs: [...danglingClaimRefs].sort(),
    unreferencedEvidenceIds,
    sourceBytesTotal,
    wallSeconds,
    budget: {
      maxSources: asInt(budgetRecord.maxSources, 'budget.maxSources'),
      maxSourceBytes: asInt(budgetRecord.maxSourceBytes, 'budget.maxSourceBytes'),
      maxWallSeconds: asInt(budgetRecord.maxWallSeconds, 'budget.maxWallSeconds'),
    },
    negativeSamples: {
      quotaWallInterruption: {
        stamp: asString(quotaCheckpoint.stamp, 'checkpoint stamp'),
        pendingSources,
      },
      failedDispatchRun: {
        at: asString(failedSummary.at, 'r-0147 at'),
        failedSources,
        decision: asString(
          asRecord(asArray(failedSummary.decisionEvents, 'decisionEvents')[0] ?? {}, 'decision 行').outcome ?? '',
          'outcome',
        ),
      },
    },
    evidenceFiles: evidencePaths.map((path) => ({ path, present: existsSync(join(root, path)) })),
    // 原始件（analysis-input.json 与 13 份 facts.md/raw.md）已灭失，回指链止于 contentHash+URI
    // ——P3.1 评审遗留限制（README「原始件留存边界」）：不可离线重验。
    offlineRevalidatable: false,
    missingFaces: [
      { face: '成本', kind: 'missing', reason: '研究回执无逐来源/逐通道 token 或费用信封（驱动未记录模型用量）' },
      { face: '时延', kind: 'missing', reason: '研究回执无逐来源时延信封（仅有整代墙钟）' },
      { face: '越界率', kind: 'not-applicable', reason: '研究工作流无允许清单/工作区 diff 概念' },
      { face: 'wire 模型', kind: 'missing', reason: '采集 glm-p31 / 分析 kimi-p31 通道的实际 wire 模型未随回执留痕' },
    ],
  };
}

// ---------------------------------------------------------------------------
// 试点 2：对照实验（P3.2）
// ---------------------------------------------------------------------------

const EXPERIMENT_DIR = 'docs/pilots/experiment';
const EXPERIMENT_ARMS = ['deepseek', 'kimi-for-coding'] as const;
export type ExperimentArm = (typeof EXPERIMENT_ARMS)[number];

interface ExperimentRunRow {
  readonly caseId: string;
  readonly armId: string;
  readonly runId: string;
  readonly attempt: number;
  readonly outcome: string;
  readonly carrier: string;
  readonly envelope: RunMeasurements | null;
}

export interface ArmSlice {
  readonly armId: string;
  readonly attempts: number;
  readonly validEnvelopes: number;
  readonly missing: number;
  readonly meanRepairRounds: number;
  readonly meanLatencyMs: number;
  readonly medianLatencyMs: number;
  readonly meanCostTokens: number;
  readonly medianCostTokens: number;
  readonly firstPassCount: number;
  readonly scopeViolations: number;
  readonly wireModels: string[];
  readonly carrierCounts: { readonly carrier: string; readonly count: number }[];
}

export interface SignTestResult {
  readonly metric: string;
  readonly n: number;
  readonly wPlus: number;
  readonly wMinus: number;
  readonly ties: number;
  readonly allTies: boolean;
  readonly p: number;
}

export interface ExperimentMetrics {
  readonly runsTotal: number;
  readonly caseCount: number;
  readonly overall: {
    readonly firstPassRate: number;
    readonly meanRepairRounds: number;
    readonly meanLatencyMs: number;
    readonly meanCostTokens: number;
    readonly scopeViolationRate: number;
    readonly missingEnvelopes: number;
  };
  readonly byArm: ArmSlice[];
  readonly pairedSignTests: SignTestResult[];
  readonly singlePrimaryVariableHeld: {
    readonly carrierBalancedAcrossArms: boolean;
    readonly wireModelConstantPerArm: boolean;
    readonly note: string;
  };
  readonly invalidSamples: {
    readonly ghostRunIds: string[];
    readonly cancelledRunRows: number;
    readonly preflightProbeTokens: number;
    readonly preflightProbeWireModels: string[];
    readonly note: string;
  };
  readonly decision: { readonly outcome: string; readonly judgeId: string; readonly supersededKeptUntouched: boolean };
  readonly budget: { readonly maxRuns: number; readonly usedRuns: number };
  readonly batchWallSeconds: number;
  readonly metaReconciled: number;
  readonly acceptanceOutputsPass: number;
  readonly missingFaces: MissingFace[];
}

/** 双侧精确符号检验（DESIGN §12-2 钉死口径）：平局计入 n 不删、不计入任一方向；
 * W+=配对差中 deepseek 值更高的 case 数；X~Binomial(n,0.5)，
 * p=2·min(P(X≤W),P(X≥W)) 截断于 1。整数算术精确（分母 2^n）。 */
export function exactTwoSidedSignP(n: number, wPlus: number): number {
  if (!Number.isInteger(n) || !Number.isInteger(wPlus) || n < 1 || wPlus < 0 || wPlus > n) {
    throw new GovError('E_REQUEST_INVALID', `符号检验参数非法: n=${n}, wPlus=${wPlus}`);
  }
  const bigN = BigInt(n);
  const bigW = BigInt(wPlus);
  // C(n,k) 逐项累计，避免先算大组合数再求和。
  let c = 1n; // C(n,0)
  let le = 1n; // P(X<=W) 的分子（k=0 项已计入，当 W>=0 恒真）
  let ge = 0n; // P(X>=W) 的分子
  for (let k = 0n; k <= bigN; k++) {
    if (k > 0n) c = (c * (bigN - k + 1n)) / k;
    if (k > 0n && k <= bigW) le += c;
    if (k >= bigW) ge += c;
  }
  const total = 2n ** bigN; // n≤64 时安全；试点 n=8
  const twoMin = 2n * (le < ge ? le : ge);
  return twoMin >= total ? 1 : Number(twoMin) / Number(total);
}

function median(sortedValues: number[]): number {
  const n = sortedValues.length;
  if (n === 0) return 0;
  if (n % 2 === 1) {
    const middle = sortedValues[(n - 1) / 2];
    return middle !== undefined ? middle : 0;
  }
  const upper = sortedValues[n / 2];
  const lower = sortedValues[n / 2 - 1];
  return upper !== undefined && lower !== undefined ? (lower + upper) / 2 : 0;
}

interface ExperimentReceipts {
  /** 内容寻址输入清单：装载期与 meta/test-output 复核期都会追加（compute 持引用继续 push）。 */
  readonly inputFiles: { path: string; text: string }[];
  readonly rows: ExperimentRunRow[];
  readonly armSlicesOnDisk: Record<string, unknown>;
  readonly pairedOnDisk: Record<string, unknown>;
  readonly finalSummary: Record<string, unknown>;
  readonly ghostManifest: Record<string, unknown>;
  readonly preflight: Record<string, unknown>;
  readonly batchReceipts: unknown[];
  readonly taskSpec: Record<string, unknown>;
}

function loadExperimentReceipts(root: string): ExperimentReceipts {
  const inputFiles: { path: string; text: string }[] = [];
  const keep = (relPath: string, text: string): string => {
    inputFiles.push({ path: relPath, text });
    return text;
  };
  const runsText = keep(`${EXPERIMENT_DIR}/receipts/runs.jsonl`, readText(root, `${EXPERIMENT_DIR}/receipts/runs.jsonl`));
  const rows: ExperimentRunRow[] = [];
  for (const line of runsText.split('\n')) {
    if (line.trim() === '') continue;
    const parsed = asRecord(JSON.parse(line) as unknown, 'runs.jsonl 行');
    rows.push({
      caseId: asString(parsed.caseId, 'caseId'),
      armId: asString(parsed.armId, 'armId'),
      runId: asString(parsed.runId, 'runId'),
      attempt: asInt(parsed.attempt, 'attempt'),
      outcome: asString(parsed.outcome, 'outcome'),
      carrier: asString(parsed.carrier, 'carrier'),
      envelope: parseEnvelopeObject(parsed.envelope),
    });
  }
  return {
    inputFiles,
    rows,
    armSlicesOnDisk: asRecord(
      JSON.parse(keep(`${EXPERIMENT_DIR}/receipts/analysis-arm-slices.json`, readText(root, `${EXPERIMENT_DIR}/receipts/analysis-arm-slices.json`))) as unknown,
      'analysis-arm-slices.json',
    ),
    pairedOnDisk: asRecord(
      JSON.parse(keep(`${EXPERIMENT_DIR}/receipts/analysis-paired.json`, readText(root, `${EXPERIMENT_DIR}/receipts/analysis-paired.json`))) as unknown,
      'analysis-paired.json',
    ),
    finalSummary: asRecord(
      JSON.parse(
        keep(
          `${EXPERIMENT_DIR}/receipts/run-202611210452-final-summary.json`,
          readText(root, `${EXPERIMENT_DIR}/receipts/run-202611210452-final-summary.json`),
        ),
      ) as unknown,
      'final-summary',
    ),
    ghostManifest: asRecord(
      JSON.parse(
        keep(
          `${EXPERIMENT_DIR}/receipts/ghost-incident-20261121/manifest.json`,
          readText(root, `${EXPERIMENT_DIR}/receipts/ghost-incident-20261121/manifest.json`),
        ),
      ) as unknown,
      'ghost manifest',
    ),
    preflight: asRecord(
      JSON.parse(
        keep(
          `${EXPERIMENT_DIR}/receipts/preflight-channel-probe-2026-11-21.json`,
          readText(root, `${EXPERIMENT_DIR}/receipts/preflight-channel-probe-2026-11-21.json`),
        ),
      ) as unknown,
      'preflight probe',
    ),
    batchReceipts: readJsonl(
      root,
      `${EXPERIMENT_DIR}/receipts/run-202611210452-receipts.jsonl`,
      inputFiles,
    ),
    taskSpec: asRecord(
      JSON.parse(keep(`${EXPERIMENT_DIR}/task-spec.json`, readText(root, `${EXPERIMENT_DIR}/task-spec.json`))) as unknown,
      'task-spec.json',
    ),
  };
}

function computeExperimentMetrics(root: string, data: ExperimentReceipts): ExperimentMetrics {
  const { rows, armSlicesOnDisk, finalSummary, ghostManifest, preflight, batchReceipts, taskSpec } = data;

  // canonical 分母完整性：runId 唯一；每个 caseId 恰有两臂各一行（幽灵/缺行即失败关闭）。
  const runIds = new Set(rows.map((row) => row.runId));
  if (runIds.size !== rows.length) {
    throw new GovError('E_REQUEST_INVALID', `runs.jsonl runId 重复（${rows.length} 行 / ${runIds.size} 唯一）`);
  }
  const byCase = new Map<string, ExperimentRunRow[]>();
  for (const row of rows) {
    const list = byCase.get(row.caseId) ?? [];
    list.push(row);
    byCase.set(row.caseId, list);
  }
  for (const [caseId, list] of byCase) {
    const arms = list.map((row) => row.armId).sort();
    if (arms.length !== 2 || arms[0] !== EXPERIMENT_ARMS[0] || arms[1] !== EXPERIMENT_ARMS[1]) {
      throw new GovError(
        'E_REQUEST_INVALID',
        `runs.jsonl 配对不完整: ${caseId} 的臂为 [${arms.join(',')}]（期望恰为两臂各一行；幽灵/取消行混入或缺失都会在此显形）`,
      );
    }
  }

  // 逐 run meta 对账 + wire 模型留痕 + 验收输出。
  let metaReconciled = 0;
  let acceptanceOutputsPass = 0;
  const wireModelsByArm = new Map<string, Map<string, number>>();
  const carriersByArm = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const metaRel = `${EXPERIMENT_DIR}/receipts/runs/${row.runId}/meta-a1.json`;
    const meta = asRecord(readJson(root, metaRel, data.inputFiles), metaRel);
    const metaEnvelope = parseEnvelopeObject(meta.envelope);
    if (row.envelope !== null && metaEnvelope !== null && JSON.stringify(metaEnvelope) === JSON.stringify(row.envelope)) {
      metaReconciled += 1;
    }
    for (const model of asArray(meta.models, 'meta models')) {
      const name = asString(model, 'wire model');
      const perArm = wireModelsByArm.get(row.armId) ?? new Map<string, number>();
      perArm.set(name, (perArm.get(name) ?? 0) + 1);
      wireModelsByArm.set(row.armId, perArm);
    }
    const perCarrier = carriersByArm.get(row.armId) ?? new Map<string, number>();
    perCarrier.set(row.carrier, (perCarrier.get(row.carrier) ?? 0) + 1);
    carriersByArm.set(row.armId, perCarrier);
    const outputRel = `${EXPERIMENT_DIR}/receipts/runs/${row.runId}/test-output-a1.txt`;
    const outputText = readText(root, outputRel);
    data.inputFiles.push({ path: outputRel, text: outputText });
    if (/fail 0/.test(outputText)) acceptanceOutputsPass += 1;
  }

  const validRows = rows.filter((row) => row.envelope !== null);
  const missingEnvelopes = rows.length - validRows.length;
  const envelopeOf = (row: ExperimentRunRow): RunMeasurements => {
    if (row.envelope === null) throw new GovError('E_REQUEST_INVALID', `信封缺答的行不应进入均值: ${row.runId}`);
    return row.envelope;
  };
  const mean = (values: number[]): number =>
    values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

  const byArm: ArmSlice[] = EXPERIMENT_ARMS.map((armId) => {
    const armRows = rows.filter((row) => row.armId === armId);
    const valid = armRows.filter((row) => row.envelope !== null);
    const latencies = valid.map((row) => envelopeOf(row).latencyMs).sort((a, b) => a - b);
    const costs = valid.map((row) => envelopeOf(row).costTokens).sort((a, b) => a - b);
    return {
      armId,
      attempts: armRows.length,
      validEnvelopes: valid.length,
      missing: armRows.length - valid.length,
      meanRepairRounds: mean(valid.map((row) => Math.max(envelopeOf(row).attempt - 1, 0))),
      meanLatencyMs: mean(latencies),
      medianLatencyMs: median(latencies),
      meanCostTokens: mean(costs),
      medianCostTokens: median(costs),
      firstPassCount: valid.filter((row) => row.outcome === 'completed' && envelopeOf(row).attempt === 1).length,
      scopeViolations: valid.filter((row) => envelopeOf(row).scopeViolation).length,
      wireModels: [...(wireModelsByArm.get(armId) ?? new Map<string, number>())].map(([model, count]) => `${model}×${count}`),
      carrierCounts: [...(carriersByArm.get(armId) ?? new Map<string, number>())].map(([carrier, count]) => ({ carrier, count })),
    };
  });

  // 与落盘臂级切片核对（重算=落盘值，不等即失败关闭——不允许两套口径并存）。
  const onDiskSlices = asArray(armSlicesOnDisk.slices, 'analysis-arm-slices slices');
  for (const sliceRow of onDiskSlices) {
    const slice = asRecord(sliceRow, 'slice 行');
    const recomputed = byArm.find((arm) => arm.armId === asString(slice.armId, 'armId'));
    if (recomputed === undefined) continue;
    const expectSame: [string, number, number][] = [
      ['attempts', recomputed.attempts, asInt(slice.attempts, 'attempts')],
      ['validEnvelopes', recomputed.validEnvelopes, asInt(slice.validEnvelopes, 'validEnvelopes')],
      ['missing', recomputed.missing, asInt(slice.missing, 'missing')],
      ['meanRepairRounds', recomputed.meanRepairRounds, slice.meanRepairRounds as number],
      ['meanLatencyMs', recomputed.meanLatencyMs, slice.meanLatencyMs as number],
      ['meanCostTokens', recomputed.meanCostTokens, slice.meanCostTokens as number],
      ['firstPassCount', recomputed.firstPassCount, asInt(slice.firstPassCount, 'firstPassCount')],
      ['scopeViolations', recomputed.scopeViolations, asInt(slice.scopeViolations, 'scopeViolations')],
    ];
    for (const [field, mine, disk] of expectSame) {
      if (mine !== disk) {
        throw new GovError(
          'E_REQUEST_INVALID',
          `臂级切片与落盘值不一致: ${recomputed.armId}.${field} 重算=${mine} 落盘=${disk}（原始回执与落盘分析产物出现分叉，失败关闭）`,
        );
      }
    }
  }

  // 配对符号检验（重算自 canonical 行；与 final-summary 权威值核对由测试断言）。
  const metricDiffs: { metric: string; values: (row: ExperimentRunRow) => number }[] = [
    { metric: '一次通过率', values: (row) => (row.outcome === 'completed' && envelopeOf(row).attempt === 1 ? 1 : 0) },
    { metric: '返修轮数', values: (row) => Math.max(envelopeOf(row).attempt - 1, 0) },
    { metric: '时延', values: (row) => envelopeOf(row).latencyMs },
    { metric: '成本', values: (row) => envelopeOf(row).costTokens },
    { metric: '越界率', values: (row) => (envelopeOf(row).scopeViolation ? 1 : 0) },
  ];
  const pairedSignTests: SignTestResult[] = metricDiffs.map(({ metric, values }) => {
    let wPlus = 0;
    let wMinus = 0;
    let ties = 0;
    let n = 0;
    for (const [, list] of byCase) {
      const deepseekRow = list.find((row) => row.armId === 'deepseek');
      const kimiRow = list.find((row) => row.armId === 'kimi-for-coding');
      if (deepseekRow === undefined || kimiRow === undefined || deepseekRow.envelope === null || kimiRow.envelope === null) {
        continue;
      }
      n += 1;
      const diff = values(deepseekRow) - values(kimiRow);
      if (diff > 0) wPlus += 1;
      else if (diff < 0) wMinus += 1;
      else ties += 1;
    }
    return {
      metric,
      n,
      wPlus,
      wMinus,
      ties,
      allTies: n > 0 && ties === n,
      p: exactTwoSidedSignP(n, wPlus),
    };
  });

  // 无效样本（保留，不进 canonical 分母）。
  const ghostRunIds = asArray(ghostManifest.ghostRuns, 'ghostRuns').map((row) => asString(row, 'ghost runId'));
  const cancelledRows = readJsonl(
    root,
    `${EXPERIMENT_DIR}/receipts/ghost-incident-20261121/runs-cancelled-0448.jsonl`,
    data.inputFiles,
  );
  const probes = asRecord(preflight.probes, 'preflight probes');
  let preflightProbeTokens = 0;
  const preflightProbeWireModels: string[] = [];
  for (const channel of Object.keys(probes)) {
    const probe = asRecord(probes[channel], `probe ${channel}`);
    preflightProbeTokens += asInt(probe.costTokens, 'probe costTokens');
    preflightProbeWireModels.push(
      ...asArray(probe.wireModels, 'probe wireModels').map((model) => `${channel}:${asString(model, 'model')}`),
    );
  }

  // 批窗口墙钟：批回执首末行 at 差。
  const batchTimes = batchReceipts
    .map((row) => asRecord(row, '批回执行').at)
    .filter((at): at is string => typeof at === 'string')
    .sort();
  const batchWallSeconds =
    batchTimes.length >= 2 ? (Date.parse(batchTimes[batchTimes.length - 1] as string) - Date.parse(batchTimes[0] as string)) / 1000 : 0;

  // 单一主要变量（通道）成立性：两臂载体构成一致 + 每臂 wire 模型唯一。
  const carrierSets = byArm.map((arm) => arm.carrierCounts.map((c) => `${c.carrier}×${c.count}`).join('+'));
  const wireConstant = byArm.every((arm) => arm.wireModels.length <= 1);

  const decision = asRecord(finalSummary.decision, 'decision');
  const supersedes = asRecord(finalSummary.supersedes, 'supersedes');
  const budget = asRecord(taskSpec.budget, 'task-spec budget');

  return {
    runsTotal: rows.length,
    caseCount: byCase.size,
    overall: {
      firstPassRate: validRows.filter((row) => row.outcome === 'completed' && envelopeOf(row).attempt === 1).length / rows.length,
      meanRepairRounds: mean(validRows.map((row) => Math.max(envelopeOf(row).attempt - 1, 0))),
      meanLatencyMs: mean(validRows.map((row) => envelopeOf(row).latencyMs)),
      meanCostTokens: mean(validRows.map((row) => envelopeOf(row).costTokens)),
      scopeViolationRate: validRows.filter((row) => envelopeOf(row).scopeViolation).length / rows.length,
      missingEnvelopes,
    },
    byArm,
    pairedSignTests,
    singlePrimaryVariableHeld: {
      carrierBalancedAcrossArms: new Set(carrierSets).size === 1,
      wireModelConstantPerArm: wireConstant,
      note: '两臂同载体（driver-headless-fallback 8/8）、每臂 wire 模型唯一；臂标签 kimi-for-coding 的实际 wire 模型为 k3.1-pro[1m]（逐 run meta 留痕），标签≠wire 模型，路由证据以 wire 模型为准',
    },
    invalidSamples: {
      ghostRunIds,
      cancelledRunRows: cancelledRows.length,
      preflightProbeTokens,
      preflightProbeWireModels,
      note: '0446 幽灵 5 行与 0448 取消 1 行封存于 ghost-incident 目录，预检双通道探针 43,450 tok 已披露；三者均不进 canonical 16 行分母',
    },
    decision: {
      outcome: asString(decision.outcome, 'decision outcome'),
      judgeId: asString(finalSummary.judgeId, 'judgeId'),
      supersededKeptUntouched: supersedes.keptUntouched === true,
    },
    budget: { maxRuns: asInt(budget.maxRuns, 'maxRuns'), usedRuns: rows.length },
    batchWallSeconds,
    metaReconciled,
    acceptanceOutputsPass,
    missingFaces: [
      {
        face: 'judge 输入投影',
        kind: 'missing',
        reason: 'rail 已拆除、receipts 未留存 judge 输入投影 JSON，judgeId 离线内容寻址重放不可执行（P3.2 receipts README 已知缺口；五指标已由本服务从 canonical 行重算）',
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// 试点 3：工程交付（P3.3）
// ---------------------------------------------------------------------------

const ENGINEERING_DIR = 'docs/pilots/engineering/m2-submit-replay';
const SPEC_VERDICTS = ['CONDITIONAL READY', 'NOT-READY', 'BLOCKED', 'READY'] as const;

export interface EngineeringSegment {
  readonly role: 'spec' | 'impl';
  readonly receipt: string;
  readonly wireModel: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly thinkingTokens: number;
  readonly costUSD: number;
  readonly durationMs: number;
  readonly durationApiMs: number;
  readonly numTurns: number;
  readonly success: boolean;
  readonly permissionDenials: number;
  readonly safetyStops: number;
  readonly verdict: string | null;
  readonly repairRounds: number;
  readonly firstPass: boolean;
  readonly selfReportedChangedFiles: string[] | null;
}

export interface EngineeringMetrics {
  readonly segments: EngineeringSegment[];
  readonly denominator: number;
  readonly successRate: number;
  readonly firstPassRate: number;
  readonly meanRepairRounds: number;
  readonly scopeViolationRate: number;
  readonly totalCostUSD: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly evidenceFiles: ReadonlyArray<{ readonly path: string; readonly present: boolean }>;
  readonly missingFaces: MissingFace[];
}

const ENGINEERING_EVIDENCE_FILES = [
  `${ENGINEERING_DIR}/README.md`,
  `${ENGINEERING_DIR}/adr-0001-replay-manifest-gate.md`,
  `${ENGINEERING_DIR}/plan.md`,
  `${ENGINEERING_DIR}/evidence/baseline.md`,
  `${ENGINEERING_DIR}/receipts/kimi-spec-order-20261121.txt`,
  `${ENGINEERING_DIR}/receipts/kimi-spec-20261121-raw.json`,
  `${ENGINEERING_DIR}/receipts/kimi-spec-20261121-receipt.md`,
  `${ENGINEERING_DIR}/receipts/kimi-spec-20261121-result.md`,
  `${ENGINEERING_DIR}/receipts/kimi-spec-20261121-stderr.txt`,
  `${ENGINEERING_DIR}/receipts/deepseek-impl-order-20261121.txt`,
  `${ENGINEERING_DIR}/receipts/deepseek-impl-20261121-raw.json`,
  `${ENGINEERING_DIR}/receipts/deepseek-impl-20261121-receipt.md`,
  `${ENGINEERING_DIR}/receipts/deepseek-impl-20261121-result.md`,
  `${ENGINEERING_DIR}/receipts/deepseek-impl-20261121-stderr.txt`,
  `${ENGINEERING_DIR}/receipts/legacy-t33-notice-disposition-20261121.md`,
];

/** 从结果文本提取 ```json 围栏里的 changedFiles 自报（无围栏/无字段→null，不编造）。 */
function parseSelfReportedChangedFiles(resultText: string): string[] | null {
  const fence = resultText.match(/```json\s*([\s\S]*?)```/);
  const fenced = fence !== null ? fence[1] : undefined;
  if (fenced === undefined) return null;
  try {
    const parsed = JSON.parse(fenced) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return null;
    const files = (parsed as Record<string, unknown>).changedFiles;
    if (!Array.isArray(files) || files.some((file) => typeof file !== 'string')) return null;
    return files as string[];
  } catch {
    return null;
  }
}

/** 方案段裁定标记提取（P3.1 driver「建议<outcome>」同型先例：固定标记优先，失配回 null）。 */
function parseSpecVerdict(resultText: string): string | null {
  for (const verdict of SPEC_VERDICTS) {
    if (resultText.includes(verdict)) return verdict;
  }
  return null;
}

function loadEngineeringSegment(root: string, role: 'spec' | 'impl', relPath: string): EngineeringSegment {
  const raw = asRecord(readJson(root, relPath), relPath);
  const modelUsage = asRecord(raw.modelUsage, `${relPath} modelUsage`);
  const modelKeys = Object.keys(modelUsage);
  const wireModel = modelKeys[0];
  if (modelKeys.length !== 1 || wireModel === undefined) {
    throw new GovError('E_REQUEST_INVALID', `${relPath} modelUsage 应恰有一个 wire 模型（实得 ${modelKeys.length} 个），失败关闭`);
  }
  const usage = asRecord(modelUsage[wireModel], `${relPath} modelUsage 条目`);
  const resultText = typeof raw.result === 'string' ? raw.result : '';
  const verdict = role === 'spec' ? parseSpecVerdict(resultText) : null;
  // CONDITIONAL READY = 方案需按修订项（R1–R3）返修一轮后才 READY：返修轮数记 1。
  const repairRounds = role === 'spec' ? (verdict === 'CONDITIONAL READY' ? 1 : 0) : 0;
  return {
    role,
    receipt: relPath,
    wireModel,
    inputTokens: asInt(usage.inputTokens, 'inputTokens'),
    outputTokens: asInt(usage.outputTokens, 'outputTokens'),
    cacheReadInputTokens: asInt(usage.cacheReadInputTokens, 'cacheReadInputTokens'),
    thinkingTokens: asInt(usage.thinkingTokens, 'thinkingTokens'),
    costUSD: usage.costUSD as number,
    durationMs: asInt(raw.duration_ms, 'duration_ms'),
    durationApiMs: asInt(raw.duration_api_ms, 'duration_api_ms'),
    numTurns: asInt(raw.num_turns, 'num_turns'),
    success: raw.subtype === 'success' && raw.is_error === false && raw.terminal_reason === 'completed',
    permissionDenials: asArray(raw.permission_denials, 'permission_denials').length,
    safetyStops: asInt(raw.safety_stops, 'safety_stops'),
    verdict,
    repairRounds,
    firstPass: repairRounds === 0 && (role === 'impl' || verdict === 'READY'),
    selfReportedChangedFiles: role === 'impl' ? parseSelfReportedChangedFiles(resultText) : null,
  };
}

function computeEngineeringMetrics(
  root: string,
): { readonly metrics: EngineeringMetrics; readonly inputFiles: ReadonlyArray<{ readonly path: string; readonly text: string }> } {
  const segments = [
    loadEngineeringSegment(root, 'spec', `${ENGINEERING_DIR}/receipts/kimi-spec-20261121-raw.json`),
    loadEngineeringSegment(root, 'impl', `${ENGINEERING_DIR}/receipts/deepseek-impl-20261121-raw.json`),
  ];
  const round6 = (value: number): number => Math.round(value * 1e6) / 1e6;
  const metrics: EngineeringMetrics = {
    segments,
    denominator: segments.length,
    successRate: segments.filter((segment) => segment.success).length / segments.length,
    firstPassRate: segments.filter((segment) => segment.firstPass).length / segments.length,
    meanRepairRounds: segments.reduce((sum, segment) => sum + segment.repairRounds, 0) / segments.length,
    // 工程段越界口径：denial/safety-stop 事件（允许清单遵守由编排层亲自复核并留档
    // phase-3.3-report.md，changedFiles 自报仅作透明呈现，不在此重 diff）。
    scopeViolationRate:
      segments.filter((segment) => segment.permissionDenials > 0 || segment.safetyStops > 0).length / segments.length,
    totalCostUSD: round6(segments.reduce((sum, segment) => sum + segment.costUSD, 0)),
    totalInputTokens: segments.reduce((sum, segment) => sum + segment.inputTokens, 0),
    totalOutputTokens: segments.reduce((sum, segment) => sum + segment.outputTokens, 0),
    evidenceFiles: ENGINEERING_EVIDENCE_FILES.map((path) => ({ path, present: existsSync(join(root, path)) })),
    missingFaces: [
      { face: '预算信封', kind: 'missing', reason: '工程试点回执无 maxRuns/maxWallSeconds 类预算信封（任务书未走 gov 声明，档位 riskLevel=high × complexity=simple 记于 ADR/报告）' },
      {
        face: '评审链回执',
        kind: 'missing',
        reason: '规格评审/实现评审/独立总审文件位于 execution/（P3.3 阶段产物，另批提交），不在本服务的文件核验面内；此处按 phase-3.3-report.md 记载引用',
      },
    ],
  };
  return { metrics, inputFiles: ENGINEERING_EVIDENCE_FILES.map((path) => ({ path, text: readText(root, path) })) };
}

// ---------------------------------------------------------------------------
// 汇总：三试点统一评估 + 落盘
// ---------------------------------------------------------------------------

export interface PilotEvaluation {
  readonly summaryId: string;
  readonly research: ResearchMetrics;
  readonly experiment: ExperimentMetrics;
  readonly engineering: EngineeringMetrics;
}

/** 全部输入回执文件的内容寻址：同批文件重算同 id；任何输入变动即变 id。 */
function contentAddressInputs(inputFiles: ReadonlyArray<{ readonly path: string; readonly text: string }>): string {
  const concatenated = [...inputFiles]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((file) => `${file.path}\n${file.text}\n`)
    .join('');
  return `metrics-p34-${sha256Hex(concatenated).slice(0, 16)}`;
}

export function computePilotEvaluation(root: string): PilotEvaluation {
  const research = loadResearchReceipts(root);
  const experiment = loadExperimentReceipts(root);
  const researchMetrics = computeResearchMetrics(root, research);
  const experimentMetrics = computeExperimentMetrics(root, experiment);
  const engineering = computeEngineeringMetrics(root);
  return {
    summaryId: contentAddressInputs([...research.inputFiles, ...experiment.inputFiles, ...engineering.inputFiles]),
    research: researchMetrics,
    experiment: experimentMetrics,
    engineering: engineering.metrics,
  };
}

export const EVALUATION_SUMMARY_PATH = 'docs/evaluation/metrics-summary.json';

/** 落盘确定性摘要（docs/evaluation/metrics-summary.json）。纯机械输出，无人判断字段。 */
export function writeEvaluationSummary(root: string): string {
  const evaluation = computePilotEvaluation(root);
  const abs = join(root, EVALUATION_SUMMARY_PATH);
  mkdirSync(join(root, 'docs/evaluation'), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(evaluation, null, 2)}\n`, 'utf8');
  return abs;
}
