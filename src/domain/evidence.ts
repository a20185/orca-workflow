/**
 * 工作流证据域（P1.2）：research/experiment 任务的四类不可改写证据记录。
 *
 * - 四类：source（研究来源）/ run-receipt（实验运行回执）/ metric（指标）/
 *   decision（决策）。记录只增不改；修正以新记录追加并经 correctsEvidenceId
 *   引用被修正记录（同任务、同类别、且目标尚未被其他记录修正——保证「当前
 *   证据集 = 未被修正的记录」良定义；修正链只能沿链尾延伸）。
 * - 本模块只定义记录形状与解析；持久化、终态冻结、门槛校验归
 *   services/workflow-state.ts。
 * - 内容哈希仅在确有产物时携带（64 位小写 hex），读取方按 §13.8 复验；
 *   不要求每条证据都有产物（decision 等结论型证据通常没有）。
 */
import { z } from 'zod';
import { formatZodIssues, GovError } from './errors.ts';
import { nonEmptyText } from './task-spec.ts';

export const WORKFLOW_EVIDENCE_KINDS = ['source', 'run-receipt', 'metric', 'decision'] as const;
export type WorkflowEvidenceKind = (typeof WORKFLOW_EVIDENCE_KINDS)[number];

/** 64 位小写十六进制摘要（sha256）；只校验形状，语义由使用方复验原内容。 */
const sha256HexPattern = /^[0-9a-f]{64}$/;
const contentHashSchema = z.string().regex(sha256HexPattern, { message: 'contentHash 必须是 64 位小写 hex sha256' });

/** 修正引用：证据 id（gwe_ 前缀由服务层生成，域层只要求非空引用形状）。 */
const correctsRefSchema = z.string().min(1);

export const sourceEvidenceSchema = z.strictObject({
  kind: z.literal('source'),
  summary: nonEmptyText,
  uri: z.string().min(1).optional(),
  sourceBytes: z.number().int().min(0).optional(),
  contentHash: contentHashSchema.optional(),
  correctsEvidenceId: correctsRefSchema.optional(),
});

export const runReceiptEvidenceSchema = z.strictObject({
  kind: z.literal('run-receipt'),
  summary: nonEmptyText,
  runId: nonEmptyText,
  outcome: z.enum(['completed', 'failed', 'aborted']),
  exitCode: z.number().int().optional(),
  contentHash: contentHashSchema.optional(),
  correctsEvidenceId: correctsRefSchema.optional(),
});

export const metricEvidenceSchema = z.strictObject({
  kind: z.literal('metric'),
  summary: nonEmptyText,
  name: nonEmptyText,
  value: z.number(),
  unit: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  correctsEvidenceId: correctsRefSchema.optional(),
});

export const decisionEvidenceSchema = z.strictObject({
  kind: z.literal('decision'),
  summary: nonEmptyText,
  decidedBy: z.string().min(1).optional(),
  correctsEvidenceId: correctsRefSchema.optional(),
});

export const workflowEvidenceSchema = z.discriminatedUnion('kind', [
  sourceEvidenceSchema,
  runReceiptEvidenceSchema,
  metricEvidenceSchema,
  decisionEvidenceSchema,
]);

export type WorkflowEvidenceRecord = z.infer<typeof workflowEvidenceSchema>;

/**
 * 解析一条工作流证据记录：未知字段、错误类别、缺失必填、hash 形状不符均抛
 * E_REQUEST_INVALID（证据记录按动作载荷口径校验，不按任务书口径）。
 */
export function parseWorkflowEvidence(input: unknown): WorkflowEvidenceRecord {
  const parsed = workflowEvidenceSchema.safeParse(input);
  if (!parsed.success) {
    throw new GovError('E_REQUEST_INVALID', `工作流证据记录校验失败: ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}
