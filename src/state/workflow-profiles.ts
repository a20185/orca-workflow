/**
 * 工作流档案状态机（P1.2）：research / experiment 各自的按类型状态机。
 *
 * 迁移表是唯一真源：合法边按简报任务全文逐字落，未列出的边一律拒绝。
 * 研究五态（COLLECTING/ANALYZING/DECISION_REVIEW/DONE/PARKED）与实验六态
 * （DESIGN_REVIEW/RUNNING/BENCHMARKING/REPORT_REVIEW/DECIDED/PARKED）之外，
 * DECLARED 是两机的共同入口（任务声明后、首个工作流事件前），CANCELLED 是
 * 共同业务终态。DONE/DECIDED/CANCELLED 终态无出边；PARKED 非终态，可经
 * 人工/预算恢复（resume）重入或被取消。
 *
 * 事件语义（两机共用词汇，含义由所在状态决定）：
 * - start：进入首个工作态（DECLARED→COLLECTING / DECLARED→DESIGN_REVIEW）；
 * - advance：段内前进（收集完→分析、分析完→送决策；设计过→运行、运行完→
 *   基准、基准完→送报告评审）；
 * - review_accept / review_reject / park：终审结论（研究 DECISION_REVIEW、
 *   实验 REPORT_REVIEW）——接受、退回或挂起；
 * - rerun：实验终审退回重跑（预算内，REPORT_REVIEW→RUNNING）；
 * - budget_exhausted：预算耗尽进 PARKED（不自动重试，恢复走 resume）；
 * - cancel：人工取消进 CANCELLED；
 * - resume：PARKED 重入（研究回 COLLECTING、实验回 DESIGN_REVIEW）。
 *
 * 本模块纯数据 + 纯函数（不触库）：落库、事件记录、NOT_READY 门槛与豁免
 * 归 services/workflow-state.ts。
 */
import { GovError } from '../domain/errors.ts';
import type { WorkType } from '../domain/workflow-spec.ts';

export const RESEARCH_WORKFLOW_STATUSES = [
  'DECLARED',
  'COLLECTING',
  'ANALYZING',
  'DECISION_REVIEW',
  'DONE',
  'PARKED',
  'CANCELLED',
] as const;

export const EXPERIMENT_WORKFLOW_STATUSES = [
  'DECLARED',
  'DESIGN_REVIEW',
  'RUNNING',
  'BENCHMARKING',
  'REPORT_REVIEW',
  'DECIDED',
  'PARKED',
  'CANCELLED',
] as const;

export type ResearchWorkflowStatus = (typeof RESEARCH_WORKFLOW_STATUSES)[number];
export type ExperimentWorkflowStatus = (typeof EXPERIMENT_WORKFLOW_STATUSES)[number];
export type WorkflowStatus = ResearchWorkflowStatus | ExperimentWorkflowStatus;

/** 业务终态：无出边，任何事件（含 cancel/resume）都非法。 */
export const WORKFLOW_TERMINAL_STATUSES = ['DONE', 'DECIDED', 'CANCELLED'] as const;
export type WorkflowTerminalStatus = (typeof WORKFLOW_TERMINAL_STATUSES)[number];

export const WORKFLOW_EVENTS = [
  'start',
  'advance',
  'review_accept',
  'review_reject',
  'rerun',
  'park',
  'budget_exhausted',
  'cancel',
  'resume',
] as const;

export type WorkflowEvent = (typeof WORKFLOW_EVENTS)[number];

/**
 * 研究机合法边（15 条）：主线 DECLARED→COLLECTING→ANALYZING→DECISION_REVIEW
 * →DONE/PARKED；退回 DECISION_REVIEW→ANALYZING；预算耗尽（COLLECTING/
 * ANALYZING/DECISION_REVIEW）→PARKED；人工取消（任何非终态）→CANCELLED；
 * PARKED→COLLECTING 重入。
 */
export const RESEARCH_TRANSITIONS: Readonly<
  Record<ResearchWorkflowStatus, Partial<Record<WorkflowEvent, ResearchWorkflowStatus>>>
> = {
  DECLARED: {
    start: 'COLLECTING',
    cancel: 'CANCELLED',
  },
  COLLECTING: {
    advance: 'ANALYZING',
    budget_exhausted: 'PARKED',
    cancel: 'CANCELLED',
  },
  ANALYZING: {
    advance: 'DECISION_REVIEW',
    budget_exhausted: 'PARKED',
    cancel: 'CANCELLED',
  },
  DECISION_REVIEW: {
    review_accept: 'DONE',
    review_reject: 'ANALYZING',
    park: 'PARKED',
    budget_exhausted: 'PARKED',
    cancel: 'CANCELLED',
  },
  DONE: {},
  PARKED: {
    resume: 'COLLECTING',
    cancel: 'CANCELLED',
  },
  CANCELLED: {},
};

/**
 * 实验机合法边（19 条）：主线 DECLARED→DESIGN_REVIEW→RUNNING→BENCHMARKING
 * →REPORT_REVIEW→DECIDED/PARKED；终审退回两级——设计退回 REPORT_REVIEW
 * →DESIGN_REVIEW、预算内重跑 REPORT_REVIEW→RUNNING；预算耗尽（DESIGN_REVIEW/
 * RUNNING/BENCHMARKING/REPORT_REVIEW）→PARKED；取消→CANCELLED；PARKED
 * →DESIGN_REVIEW 重入。
 */
export const EXPERIMENT_TRANSITIONS: Readonly<
  Record<ExperimentWorkflowStatus, Partial<Record<WorkflowEvent, ExperimentWorkflowStatus>>>
> = {
  DECLARED: {
    start: 'DESIGN_REVIEW',
    cancel: 'CANCELLED',
  },
  DESIGN_REVIEW: {
    advance: 'RUNNING',
    budget_exhausted: 'PARKED',
    cancel: 'CANCELLED',
  },
  RUNNING: {
    advance: 'BENCHMARKING',
    budget_exhausted: 'PARKED',
    cancel: 'CANCELLED',
  },
  BENCHMARKING: {
    advance: 'REPORT_REVIEW',
    budget_exhausted: 'PARKED',
    cancel: 'CANCELLED',
  },
  REPORT_REVIEW: {
    review_accept: 'DECIDED',
    review_reject: 'DESIGN_REVIEW',
    rerun: 'RUNNING',
    park: 'PARKED',
    budget_exhausted: 'PARKED',
    cancel: 'CANCELLED',
  },
  DECIDED: {},
  PARKED: {
    resume: 'DESIGN_REVIEW',
    cancel: 'CANCELLED',
  },
  CANCELLED: {},
};

export interface WorkflowMachine {
  readonly workType: 'research' | 'experiment';
  readonly statuses: readonly WorkflowStatus[];
  readonly transitions: Readonly<Record<string, Partial<Record<WorkflowEvent, WorkflowStatus>>>>;
}

/** 按 workType 取机：engineering 任务不属于工作流档案（走任务状态机）。 */
export function workflowMachineFor(workType: WorkType): WorkflowMachine {
  if (workType === 'research') {
    return { workType, statuses: RESEARCH_WORKFLOW_STATUSES, transitions: RESEARCH_TRANSITIONS };
  }
  if (workType === 'experiment') {
    return { workType, statuses: EXPERIMENT_WORKFLOW_STATUSES, transitions: EXPERIMENT_TRANSITIONS };
  }
  throw new GovError(
    'E_REQUEST_INVALID',
    `engineering 任务不适用工作流状态机(研究/实验专用): ${workType}`,
  );
}

export interface WorkflowTransitionEdge {
  readonly workType: 'research' | 'experiment';
  readonly from: WorkflowStatus;
  readonly event: WorkflowEvent;
  readonly to: WorkflowStatus;
}

function flattenEdges(
  workType: 'research' | 'experiment',
  transitions: Readonly<Record<string, Partial<Record<WorkflowEvent, WorkflowStatus>>>>,
): WorkflowTransitionEdge[] {
  return Object.entries(transitions).flatMap(([from, byEvent]) =>
    Object.entries(byEvent).map(([event, to]) => ({
      workType,
      from: from as WorkflowStatus,
      event: event as WorkflowEvent,
      to: to as WorkflowStatus,
    })),
  );
}

/** 展平的合法边全集（研究 15 + 实验 19），供逐边断言与上层遍历使用。 */
export const RESEARCH_TRANSITION_EDGES: readonly WorkflowTransitionEdge[] = flattenEdges(
  'research',
  RESEARCH_TRANSITIONS,
);

export const EXPERIMENT_TRANSITION_EDGES: readonly WorkflowTransitionEdge[] = flattenEdges(
  'experiment',
  EXPERIMENT_TRANSITIONS,
);

/** 纯函数迁移解析：未知事件或该状态无此出边抛 E_TRANSITION_INVALID。 */
export function resolveWorkflowTransition(
  machine: WorkflowMachine,
  from: WorkflowStatus,
  event: WorkflowEvent,
): WorkflowStatus {
  if (!(WORKFLOW_EVENTS as readonly string[]).includes(event)) {
    throw new GovError('E_TRANSITION_INVALID', `未知工作流事件: ${String(event)}`);
  }
  if (!machine.statuses.includes(from)) {
    throw new GovError(
      'E_TRANSITION_INVALID',
      `状态 ${from} 不属于 ${machine.workType} 工作流机: ${machine.statuses.join('/')}`,
    );
  }
  const byEvent = machine.transitions[from];
  const to = byEvent === undefined ? undefined : byEvent[event];
  if (to === undefined) {
    throw new GovError(
      'E_TRANSITION_INVALID',
      `非法工作流迁移: ${from} --${event}--> (${machine.workType})`,
    );
  }
  return to;
}

export function isWorkflowTerminal(status: WorkflowStatus): status is WorkflowTerminalStatus {
  return (WORKFLOW_TERMINAL_STATUSES as readonly string[]).includes(status);
}
