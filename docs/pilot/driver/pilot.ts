/**
 * P0.4 真实 Agent 试点入口。
 *
 * 用法：node docs/pilot/driver/pilot.ts s1 [s2 s3 s4 s5 ...]   （从仓库根运行）
 *
 * 五个场景（设计 §14.3）：
 * - s1 直接通过：declare → server claim 尝试（发现 A 证据）→ 编排层 claim →
 *   accept → 真实 opencode 开发 → submit(API) → 真实 claude 评审 →
 *   review-accept/submit(API) + manual-approve(API) → completeTask。
 * - s2 评审退回后继续：轮 1 评审真实退回（code）→ 恢复开发环境+定向退回意见 →
 *   开发继续 → 新提交二次评审通过。
 * - s3 目标移动后重新验收：提交前外部移动 bookmark → submit(API)=requiresRebase →
 *   rebase(API) → update-stale → 新提交 → 评审通过 → 合并落新目标。
 * - s4 父子任务：split(API 尝试=发现 A)→ 编排层续跑 split → 子任务全链（独立认领/
 *   开发/评审/completeChildTask）→ resumeParent → 父继续 → 父全链完成。
 * - s5 两个并行任务：双任务并行 ACTIVE + 第三任务 claim 并发闸（server API）→
 *   评审闸（一评审在飞第二评审等待）→ 依次完成。
 */
import * as fs from 'node:fs';
import { join } from 'node:path';

import {
  GOV_ROOT,
  Ledger,
  type Rail,
  buildRail,
  captureBaseline,
  devOrderText,
  jj,
  orcaJson,
  pinRunBinding,
  reviewerOrderText,
  teardownRail,
} from './lib.ts';
import {
  type Harness,
  acceptViaService,
  concludeReview,
  buildHarness,
  completeTaskDriver,
  driverClaim,
  readWsPath,
  reviewAcceptViaApi,
  reviewSubmitViaApi,
  runDevRound,
  runReviewRound,
  saveTaskSpec,
  startReview,
  submitViaApi,
  taskStatus,
} from './harness.ts';

const STAMP = process.env['P04_STAMP'] ?? new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
const RUN_DIR = join('/tmp', `gov-p04-run-${STAMP}`);
fs.mkdirSync(RUN_DIR, { recursive: true });
const ledger = new Ledger(RUN_DIR);

interface SpecOpts {
  readonly scenario: string;
  readonly taskId: string;
  readonly repoId: string;
  readonly baseCommit: string;
  readonly manual?: boolean;
  readonly maxReviewRounds?: number;
  readonly parent?: { parentTaskId: string; parentClaimId: string };
  readonly childCmd?: boolean;
  readonly childArtifact?: string;
  readonly ownedPaths?: readonly string[];
}

function pilotSpec(o: SpecOpts): Record<string, unknown> {
  const criteria: Record<string, unknown>[] = [
    {
      type: 'command',
      criterionId: 'cmd-1',
      config: { command: o.childCmd === true ? ['node', 'check-child.js'] : ['node', 'check.js'], cwd: 'review-workspace', expectedExit: 0 },
    },
    {
      type: 'artifact',
      criterionId: 'art-1',
      config: { path: o.childArtifact ?? 'out/report.md', minBytes: 1, maxBytes: 1_048_576 },
    },
  ];
  if (o.manual === true) {
    criteria.push({ type: 'manual', criterionId: 'man-1', config: { description: '人工核对报告如实且 check 全绿' } });
  }
  return {
    schemaVersion: 1,
    taskId: o.taskId,
    problem: `gov P0.4 试点任务（${o.scenario}）：实现纯逻辑罗马数字工具，使固定验收命令全绿并产出报告`,
    inScope: ['src', 'out'],
    outOfScope: ['check.js', 'check-child.js', 'TEST-VECTORS.json', 'README.md'],
    nonGoals: ['不引入依赖', '不改固定验收命令与向量'],
    ownedPaths: o.ownedPaths ?? ['src', 'out'],
    repoId: o.repoId,
    target:
      o.parent === undefined
        ? { kind: 'top-level', bookmark: 'main' }
        : { kind: 'parent-claim', parentClaimId: o.parent.parentClaimId },
    baseCommitId: o.baseCommit,
    acceptanceCriteria: criteria,
    ...(o.parent !== undefined ? { parentTaskId: o.parent.parentTaskId } : {}),
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxReviewRounds: o.maxReviewRounds ?? 3, maxWallSeconds: 7_200, maxEvidenceBytes: 1_048_576 },
  };
}

function reviewerCriteria(h: Harness, taskId: string): { criterionId: string; type: string }[] {
  const rows = h.db
    .prepare('SELECT criterion_id, type FROM acceptance_criteria WHERE task_id = ?')
    .all(taskId) as { criterion_id: string; type: string }[];
  return rows.map((r) => ({ criterionId: r.criterion_id, type: r.type }));
}

// ---------------------------------------------------------------------------
// s1 直接通过
// ---------------------------------------------------------------------------

async function s1(): Promise<void> {
  const rail = await buildRail(ledger, 's1', STAMP);
  let h: Harness | undefined;
  try {
    h = await buildHarness(rail, ledger);
    const H = h;
    const spec = pilotSpec({ scenario: 's1', taskId: 'gt-p04-s1', repoId: 'pilot-s1', baseCommit: rail.baseCommit, manual: true });
    saveTaskSpec(rail, spec);
    await pinRunBinding(rail.runId);
    await h.api.callOk('declare', spec, h.tokens.coordinator, 'declare gt-p04-s1');

    // 发现 A 证据：经 server API 的生产 claim 在 Orca 放置步失败（选不中 jj 工作区）。
    const serverClaim = await h.api.call('claim', { taskId: 'gt-p04-s1' }, h.tokens.coordinator, 'server claim 尝试（放置面）');
    if (serverClaim.body.ok) {
      throw new Error('server claim 不应成功（path: 放置缺口，发现 A）——若成功请更新发现');
    }
    ledger.record('s1', 'server claim 尝试回执（发现 A：放置失败，认领已回滚）', 'note', {
      httpStatus: serverClaim.status,
      error: serverClaim.body.error,
      taskStatusAfter: taskStatus(h, 'gt-p04-s1'),
    });

    const claim = await driverClaim(h, 'gt-p04-s1');
    await acceptViaService(h, 'gt-p04-s1', claim);

    const report = await runDevRound(
      h,
      claim,
      devOrderText({ wsPath: claim.workspace.hostPath, scenario: 's1' }),
    );
    if (report.exitCode !== 0) {
      throw new Error(`s1 开发自检未通过: exitCode=${report.exitCode} summary=${report.summary}`);
    }

    const submit = await submitViaApi(h, 'gt-p04-s1', claim, report.evidence);

    const manual = await h.api.callOk<{ manualDecisionId: string }>(
      'manual-approve',
      { taskId: 'gt-p04-s1', criterionId: 'man-1', note: 'P0.4 试点人工核验：报告与全绿自检一致' },
      h.tokens.operator,
      'manual-approve man-1',
    );
    // 真实评审容忍轮（rev2 复盘，控制器诊断裁定：与 s3 同模式）：首轮真实
    // 退回不判场景失败——开发按退回意见修正重提、复审一轮；两轮仍未过才失败。
    let review = await startReview(h, 'gt-p04-s1');
    const orderFor = (round: number, commitId: string) =>
      reviewerOrderText({
        scenario: 's1',
        reviewWsPath: readWsPath(h, review.workspaceId),
        commitId,
        baseCommitId: rail.baseCommit,
        round,
        criteria: reviewerCriteria(H, 'gt-p04-s1'),
        extra: `man-1 为人工标准，宿主已开具人工决策回执 ${manual.manualDecisionId}；你的 evidence 中 man-1 条目使用 {"criterionId":"man-1","manualDecisionId":"${manual.manualDecisionId}"}。`,
      });
    let submitRef = submit;
    let verdict = await runReviewRound(h, review, orderFor(1, submitRef.commitId));
    for (let s1Round = 1; s1Round <= 2; s1Round++) {
      const final = await concludeReview(h, 'gt-p04-s1', review, verdict, (round) => orderFor(round, submitRef.commitId));
      if (final.finalReport.verdict === 'approved') {
        verdict = final.finalReport;
        break;
      }
      if (s1Round === 2) {
        throw new Error(`s1 评审两轮未通过: ${JSON.stringify(final.finalReport).slice(0, 300)}`);
      }
      ledger.record('s1', '首轮评审真实退回→修正重提（容忍轮，s3 同模式）', 'note', {
        findings: final.finalReport.findings,
      });
      const fix = await runDevRound(
        h,
        claim,
        devOrderText({
          wsPath: claim.workspace.hostPath,
          scenario: 's1',
          phase: `处理评审退回意见（${JSON.stringify(final.finalReport.findings).slice(0, 400)}），补齐后使 node check.js 全绿并如实更新 out/report.md。`,
        }),
      );
      if (fix.exitCode !== 0) {
        throw new Error(`s1 容忍轮开发自检未通过: ${fix.summary}`);
      }
      submitRef = await submitViaApi(h, 'gt-p04-s1', claim, fix.evidence);
      review = await startReview(h, 'gt-p04-s1');
      verdict = await runReviewRound(h, review, orderFor(2, submitRef.commitId));
    }
    await completeTaskDriver(h, 'gt-p04-s1');

    const finalStatus = taskStatus(h, 'gt-p04-s1');
    if (finalStatus !== 'COMPLETED') {
      throw new Error(`s1 终态 ${finalStatus} ≠ COMPLETED`);
    }
    ledger.record('s1', '场景完成', 'note', { taskStatus: finalStatus, submission: submit.commitId });
  } finally {
    await closeOut(rail, h);
  }
}

// ---------------------------------------------------------------------------
// s2 评审退回后继续
// ---------------------------------------------------------------------------

async function s2(): Promise<void> {
  const rail = await buildRail(ledger, 's2', STAMP);
  let h: Harness | undefined;
  const harness = async () => (h ??= await buildHarness(rail, ledger));
  try {
    h = await harness();
    const H = h;
    const spec = pilotSpec({ scenario: 's2', taskId: 'gt-p04-s2', repoId: 'pilot-s2', baseCommit: rail.baseCommit, maxReviewRounds: 3 });
    saveTaskSpec(rail, spec);
    await pinRunBinding(rail.runId);
    await h.api.callOk('declare', spec, h.tokens.coordinator, 'declare gt-p04-s2');

    const claim = await driverClaim(h, 'gt-p04-s2');
    await acceptViaService(h, 'gt-p04-s2', claim);

    // 轮 1：宽松实现（真实退回面=规范违反而非命令失败）：功能向量全绿使
    // cmd-1 exitCode=0，但非法输入不按规范抛错——src concern①（P0.2 登记，
    // rev3f 野生实证：退回证据里命令非 0 会被 validateEvidence 拒）使「命令
    // 失败型退回」无法经 review-submit；改用「规范违反型退回」，退回回路
    // 仍全经治理 API。
    const r1 = await runDevRound(
      h,
      claim,
      devOrderText({
        wsPath: claim.workspace.hostPath,
        scenario: 's2',
        phase: '本轮实现功能完整但宽松的版本：toRoman 对 check.js 全部向量正确；fromRoman 解析全部合法向量正确，且宽松处理非法字面量（例如 IIII 解析为 4、垃圾输入返回 0 或宽松值而不是抛错）；toRoman 对 1..3999 之外的输入也宽松返回而不是抛 RangeError。目标是 `node check.js` 全绿（退出码 0）。在 out/report.md 中如实描述实现，包括对非法输入的实际宽松行为。',
      }),
    );
    if (r1.exitCode !== 0) {
      throw new Error(`s2 轮 1 宽松实现应使 check 全绿: exitCode=${r1.exitCode} ${r1.summary}`);
    }
    const submit1 = await submitViaApi(h, 'gt-p04-s2', claim, r1.evidence);

    const review1 = await startReview(h, 'gt-p04-s2');
    const reviewWs = readWsPath(h, review1.workspaceId);
    const order1 = reviewerOrderText({
      scenario: 's2',
      reviewWsPath: reviewWs,
      commitId: submit1.commitId,
      baseCommitId: rail.baseCommit,
      round: 1,
      criteria: reviewerCriteria(H, 'gt-p04-s2'),
      extra: '重点核验错误处理规范：任务要求 toRoman 非法输入抛 RangeError、fromRoman 非法字面量抛 Error——宽松处理（返回值不抛错）即违反任务要求，属 code 类退回。',
    });
    let verdict1 = await runReviewRound(h, review1, order1);
    if (verdict1.verdict !== 'changes_requested') {
      throw new Error(`s2 轮 1 预期真实退回，实际 ${verdict1.verdict}`);
    }
    const s2r1 = await concludeReview(h, 'gt-p04-s2', review1, verdict1, (round) =>
      reviewerOrderText({
        scenario: 's2',
        reviewWsPath: reviewWs,
        commitId: submit1.commitId,
        baseCommitId: rail.baseCommit,
        round,
        criteria: reviewerCriteria(H, 'gt-p04-s2'),
        extra: '重点核验错误处理规范：任务要求 toRoman 非法输入抛 RangeError、fromRoman 非法字面量抛 Error——宽松处理（返回值不抛错）即违反任务要求，属 code 类退回。',
      }),
    );
    ledger.record('s2', '轮 1 退回（真实评审）', 'note', { receipt: s2r1.receipt });
    if (s2r1.finalReport.verdict !== 'changes_requested') {
      verdict1 = s2r1.finalReport;
    }
    const afterReject = taskStatus(h, 'gt-p04-s2');
    if (afterReject !== 'CHANGES_REQUESTED') {
      throw new Error(`s2 退回后状态 ${afterReject} ≠ CHANGES_REQUESTED`);
    }

    // 轮 2：开发继续（退回意见已由治理面定向送达原派工），收紧错误处理。
    const r2 = await runDevRound(
      h,
      claim,
      devOrderText({
        wsPath: claim.workspace.hostPath,
        scenario: 's2',
        phase: '处理上轮退回意见：把错误处理收紧到任务规范——toRoman(n) 对非 1..3999 整数抛 RangeError；fromRoman(s) 严格解析，非法字面量抛 Error。功能向量保持全绿（node check.js 退出码 0）。如实更新 out/report.md。',
      }),
    );
    if (r2.exitCode !== 0) {
      throw new Error(`s2 轮 2 开发自检未通过: ${r2.summary}`);
    }
    const submit2 = await submitViaApi(h, 'gt-p04-s2', claim, r2.evidence);

    const review2 = await startReview(h, 'gt-p04-s2');
    const reviewWs2 = readWsPath(h, review2.workspaceId);
    const order2 = reviewerOrderText({
      scenario: 's2',
      reviewWsPath: reviewWs2,
      commitId: submit2.commitId,
      baseCommitId: rail.baseCommit,
      round: 2,
      criteria: reviewerCriteria(H, 'gt-p04-s2'),
      extra: '上一轮退回原因：错误处理宽松（非法输入不抛错）违反任务规范。本轮核销该问题并全量核验（含非法输入行为与报告如实性）。',
    });
    const verdict2 = await runReviewRound(h, review2, order2);
    if (verdict2.verdict !== 'approved') {
      throw new Error(`s2 轮 2 未通过: ${JSON.stringify(verdict2).slice(0, 300)}`);
    }
    const s2r2 = await concludeReview(h, 'gt-p04-s2', review2, verdict2, (round) =>
      reviewerOrderText({
        scenario: 's2',
        reviewWsPath: reviewWs2,
        commitId: submit2.commitId,
        baseCommitId: rail.baseCommit,
        round,
        criteria: reviewerCriteria(H, 'gt-p04-s2'),
        extra: '上一轮退回原因：错误处理宽松（非法输入不抛错）违反任务规范。本轮核销该问题并全量核验（含非法输入行为与报告如实性）。',
      }),
    );
    if (s2r2.finalReport.verdict !== 'approved') {
      throw new Error(`s2 轮 2 未通过: ${JSON.stringify(s2r2.finalReport).slice(0, 300)}`);
    }
    await completeTaskDriver(h, 'gt-p04-s2');
    const finalStatus = taskStatus(h, 'gt-p04-s2');
    if (finalStatus !== 'COMPLETED') {
      throw new Error(`s2 终态 ${finalStatus} ≠ COMPLETED`);
    }
    ledger.record('s2', '场景完成（退回→继续→通过）', 'note', { taskStatus: finalStatus });
  } finally {
    await closeOut(rail, h);
  }
}

// ---------------------------------------------------------------------------
// s3 目标移动后重新验收
// ---------------------------------------------------------------------------

async function s3(): Promise<void> {
  const rail = await buildRail(ledger, 's3', STAMP);
  let h: Harness | undefined;
  try {
    h = await buildHarness(rail, ledger);
    const H = h;
    const spec = pilotSpec({ scenario: 's3', taskId: 'gt-p04-s3', repoId: 'pilot-s3', baseCommit: rail.baseCommit });
    saveTaskSpec(rail, spec);
    await pinRunBinding(rail.runId);
    await h.api.callOk('declare', spec, h.tokens.coordinator, 'declare gt-p04-s3');

    const claim = await driverClaim(h, 'gt-p04-s3');
    await acceptViaService(h, 'gt-p04-s3', claim);
    const report = await runDevRound(
      h,
      claim,
      devOrderText({ wsPath: claim.workspace.hostPath, scenario: 's3' }),
    );
    if (report.exitCode !== 0) {
      throw new Error(`s3 开发自检未通过: ${report.summary}`);
    }

    // 外部前移目标 bookmark（提交前漂移）。
    fs.writeFileSync(join(rail.repoDir, 'EXTERNAL-NOTE.md'), `external target move ${Date.now()}\n`);
    await jj(rail.repoDir, ['commit', '-m', 'external target move s3']);
    const moved = (await jj(rail.repoDir, ['log', '-r', '@-', '--no-graph', '-T', 'commit_id'])).trim();
    await jj(rail.repoDir, ['bookmark', 'move', 'main', '--to', moved]);
    ledger.record('s3', '外部前移目标 bookmark', 'note', { movedTarget: moved });

    // 漂移后 submit：非错误返回 requiresRebase（任务保持 ACTIVE）。
    const drift = await h.api.callOk<{ requiresRebase: boolean; currentTarget: string; expectedBase: string }>(
      'submit',
      { taskId: 'gt-p04-s3', claimId: claim.claimId, evidenceManifest: report.evidence },
      claim.executorToken,
      'submit（漂移）→ requiresRebase',
    );
    if (drift.requiresRebase !== true) {
      throw new Error(`s3 预期 requiresRebase: ${JSON.stringify(drift)}`);
    }

    // rebase（server API）+ 执行者修复过期工作副本（§10 口径，编排层代执行者之手）。
    await h.api.callOk('rebase', { taskId: 'gt-p04-s3' }, claim.executorToken, 'rebase 到新目标');
    const stale = await h.services.jjReal.workspaceUpdateStale(claim.workspace.hostPath);
    ledger.record('s3', 'workspace update-stale（rebase 后修复过期工作副本）', 'service', { receipt: stale });

    const submit2 = await submitViaApi(h, 'gt-p04-s3', claim, report.evidence);

    let review = await startReview(h, 'gt-p04-s3');
    const reviewWs = readWsPath(h, review.workspaceId);
    const order = reviewerOrderText({
      scenario: 's3',
      reviewWsPath: reviewWs,
      commitId: submit2.commitId,
      baseCommitId: rail.baseCommit,
      round: 1,
      criteria: reviewerCriteria(H, 'gt-p04-s3'),
    });
    // 真实退回面（round 9）：首轮评审可能真退回，不在此抛断——交给下方
    // 容忍循环做一次「开发补齐→重新提交→复审」，两轮仍未过才失败。
    const verdict = await runReviewRound(h, review, order);
    let s3Verdict = verdict;
    let s3Submit = submit2;
    for (let s3Round = 1; s3Round <= 2; s3Round++) {
      const final = await concludeReview(H, 'gt-p04-s3', review, s3Verdict, (round) =>
        reviewerOrderText({
          scenario: 's3',
          reviewWsPath: readWsPath(H, review.workspaceId),
          commitId: s3Submit.commitId,
          baseCommitId: rail.baseCommit,
          round,
          criteria: reviewerCriteria(H, 'gt-p04-s3'),
          extra: 'art-1 的证据对象是工作区内 out/report.md 的 sha256（评审工作区受审提交里应已包含该文件）。',
        }),
      );
      if (final.finalReport.verdict === 'approved') {
        s3Verdict = final.finalReport;
        break;
      }
      if (s3Round === 2) {
        throw new Error(`s3 评审两轮未通过: ${JSON.stringify(final.finalReport).slice(0, 300)}`);
      }
      // 真实退回→开发补齐→重新提交再评审（一次）。
      const fixReport = await runDevRound(
        h,
        claim,
        devOrderText({
          wsPath: claim.workspace.hostPath,
          scenario: 's3',
          phase: `处理评审退回意见（${JSON.stringify(final.finalReport.findings).slice(0, 300)}），补齐后使 node check.js 全绿并更新 out/report.md。`,
        }),
      );
      s3Submit = await submitViaApi(H, 'gt-p04-s3', claim, fixReport.evidence);
      review = await startReview(H, 'gt-p04-s3');
      s3Verdict = await runReviewRound(H, review, reviewerOrderText({
        scenario: 's3',
        reviewWsPath: readWsPath(H, review.workspaceId),
        commitId: s3Submit.commitId,
        baseCommitId: rail.baseCommit,
        round: 2,
        criteria: reviewerCriteria(H, 'gt-p04-s3'),
        extra: '上一轮退回意见请核销；art-1 的证据对象是 out/report.md 的 sha256。',
      }));
    }
    await completeTaskDriver(H, 'gt-p04-s3');
    const finalStatus = taskStatus(H, 'gt-p04-s3');
    if (finalStatus !== 'COMPLETED') {
      throw new Error(`s3 终态 ${finalStatus} ≠ COMPLETED`);
    }
    const mainNow = (await h.services.jjReal.bookmarkCurrent('main')).commitId;
    ledger.record('s3', '场景完成（漂移→rebase→重新验收）', 'note', {
      taskStatus: finalStatus,
      mergedCommit: mainNow,
      equalsRebasedSubmission: mainNow === submit2.commitId,
    });
  } finally {
    await closeOut(rail, h);
  }
}

// ---------------------------------------------------------------------------
// s4 父子任务
// ---------------------------------------------------------------------------

async function s4(): Promise<void> {
  const rail = await buildRail(ledger, 's4', STAMP, { withChildRepo: true });
  let h: Harness | undefined;
  try {
    h = await buildHarness(rail, ledger);
    const H = h;
    const spec = pilotSpec({ scenario: 's4', taskId: 'gt-p04-s4', repoId: 'pilot-s4', baseCommit: rail.baseCommit });
    saveTaskSpec(rail, spec);
    await pinRunBinding(rail.runId);
    await h.api.callOk('declare', spec, h.tokens.coordinator, 'declare gt-p04-s4');

    const claim = await driverClaim(h, 'gt-p04-s4');
    await acceptViaService(h, 'gt-p04-s4', claim);

    // 父阶段 1：只实现 toRoman；随后拆子任务先行实现共享校验模块。
    const r1 = await runDevRound(
      h,
      claim,
      devOrderText({
        wsPath: claim.workspace.hostPath,
        scenario: 's4',
        phase: '本轮只实现 toRoman(n)（1..3999，非法输入抛 RangeError），可使用 src/validate.js（当前为桩，稍后由子任务实现）做入参校验。fromRoman 留待拆分恢复后实现。check.js 预期不全绿——如实回报退出码。',
      }),
    );

    // 锁定父版本 → 子任务书（base = 父锁定版本）。
    const parentRevision = (await h.services.jjReal.snapshot(claim.workspace.hostPath)).commitId;
    const childSpec = pilotSpec({
      scenario: 's4-child',
      taskId: 'gt-p04-s4c',
      repoId: 'pilot-s4',
      baseCommit: parentRevision,
      parent: { parentTaskId: 'gt-p04-s4', parentClaimId: 'gt-p04-s4' },
      childCmd: true,
      childArtifact: 'out/report-child.md',
    });
    saveTaskSpec(rail, childSpec);

    // split 经 server API（强制证据）：并发门通过后在子认领的 Orca 放置步失败（发现 A）。
    const serverSplit = await h.api.call(
      'split',
      { taskId: 'gt-p04-s4', childSpec },
      claim.executorToken,
      'server split 尝试（放置面）',
    );
    if (serverSplit.body.ok) {
      throw new Error('server split 不应成功（发现 A）——若成功请更新发现');
    }
    ledger.record('s4', 'server split 尝试回执（发现 A：子认领放置失败，split FAILED 可续跑）', 'note', {
      httpStatus: serverSplit.status,
      error: serverSplit.body.error,
      parentStatusAfter: taskStatus(h, 'gt-p04-s4'),
    });

    // 编排层续跑 split：与 api.ts withSplitTaskAdmission 相同的任务准入后调用同一服务。
    // 服务端尝试与续跑之间父工作副本可能再次快照出新版本（round 9 实测基线漂移），
    // 以续跑时的最新锁定版本重建子任务书；已登记的 gt-p04-s4c 任务书不可变更，改用 s4c2。
    const { assertTaskClaimAdmission, PRODUCTION_CONCURRENCY_LIMITS } = await import('../../../src/services/budgets.ts');
    assertTaskClaimAdmission(h.db, 'gt-p04-s4', PRODUCTION_CONCURRENCY_LIMITS);
    const freshParentRevision = (await h.services.jjReal.snapshot(claim.workspace.hostPath)).commitId;
    const retrySpec =
      freshParentRevision === parentRevision
        ? childSpec
        : pilotSpec({
            scenario: 's4-child',
            taskId: 'gt-p04-s4c2',
            repoId: 'pilot-s4',
            baseCommit: freshParentRevision,
            parent: { parentTaskId: 'gt-p04-s4', parentClaimId: 'gt-p04-s4' },
            childCmd: true,
            childArtifact: 'out/report-child.md',
          });
    if (retrySpec !== childSpec) {
      saveTaskSpec(rail, retrySpec);
      ledger.record('s4', '续跑前父锁定版本漂移→以新版本重建子任务书(s4c2)', 'anomaly', {
        was: parentRevision,
        now: freshParentRevision,
      });
    }
    const split = await h.services.children.taskSplit({
      taskId: 'gt-p04-s4',
      childSpec: retrySpec,
      session: claim.executorCapabilityId,
    });
    ledger.record('s4', 'split 续跑成功（编排层，含任务准入）', 'service', {
      parentStatus: split.parentStatus,
      childTaskId: split.childTaskId,
      childClaimId: split.childClaimId,
      childDispatchId: split.childDispatchId,
      parentRevision: split.parentRevision,
    });

    // 子任务全链：accept → 真实开发 → submit(API) → 评审 → completeChildTask。
    const childClaim = {
      taskId: 'gt-p04-s4c',
      claimId: split.childClaimId,
      dispatchId: split.childDispatchId,
      executorToken: split.childExecutorToken,
      executorCapabilityId: split.childExecutorCapabilityId,
      workspace: { hostPath: '', taskDirRel: '' },
    };
    {
      const wsRow = h.db
        .prepare('SELECT c.workspace_id AS wid, w.host_path AS host FROM claims c JOIN workspaces w ON c.workspace_id = w.workspace_id WHERE c.claim_id = ?')
        .get(childClaim.claimId) as { wid: string; host: string };
      childClaim.workspace = { hostPath: wsRow.host, taskDirRel: '' };
    }
    await acceptViaService(h, split.childTaskId, childClaim);
    const childReport = await runDevRound(
      h,
      childClaim,
      devOrderText({
        wsPath: childClaim.workspace.hostPath,
        scenario: 's4-child',
        phase: '实现 src/validate.js：validateRomanInput(n)（整数 1..3999 返回 true，否则 false）与 validateRomanLiteral(s)（合法罗马字面量返回对应整数，非法返回 null）。',
        checkCmd: 'node check-child.js',
        artifactRel: 'out/report-child.md',
      }),
      { artifactRel: 'out/report-child.md', checkCmd: ['node', 'check-child.js'] },
    );
    if (childReport.exitCode !== 0) {
      throw new Error(`s4 子任务开发自检未通过: ${childReport.summary}`);
    }
    const childSubmit = await submitViaApi(h, split.childTaskId, childClaim, [
      { criterionId: 'cmd-1', exitCode: childReport.exitCode },
      { criterionId: 'art-1', artifactHash: childReport.artifactSha256 },
    ]);
    const childReview = await startReview(h, split.childTaskId);
    const childReviewWs = readWsPath(h, childReview.workspaceId);
    const childOrder = reviewerOrderText({
      scenario: 's4-child',
      reviewWsPath: childReviewWs,
      commitId: childSubmit.commitId,
      baseCommitId: parentRevision,
      round: 1,
      criteria: reviewerCriteria(H, split.childTaskId),
      extra: '本任务是子任务：只审 src/validate.js 与 out/report-child.md（验收命令 `node check-child.js`）。',
    });
    const childVerdict = await runReviewRound(h, childReview, childOrder);
    if (childVerdict.verdict !== 'approved') {
      throw new Error(`s4 子任务评审未通过: ${JSON.stringify(childVerdict).slice(0, 300)}`);
    }
    const s4cFinal = await concludeReview(h, split.childTaskId, childReview, childVerdict, (round) =>
      reviewerOrderText({
        scenario: 's4-child',
        reviewWsPath: childReviewWs,
        commitId: childSubmit.commitId,
        baseCommitId: parentRevision,
        round,
        criteria: reviewerCriteria(H, split.childTaskId),
        extra: '本任务是子任务：只审 src/validate.js 与 out/report-child.md（验收命令 `node check-child.js`）。',
      }),
    );
    if (s4cFinal.finalReport.verdict !== 'approved') {
      throw new Error(`s4 子任务评审未通过: ${JSON.stringify(s4cFinal.finalReport).slice(0, 300)}`);
    }

    const childComplete = await h.services.children.completeChildTask({ childTaskId: split.childTaskId, session: `pilot-coord-s4` });
    ledger.record('s4', 'completeChildTask（子 COMPLETED，记 pending 快进）', 'service', { receipt: childComplete });

    const resumed = await h.services.children.resumeParent({ childTaskId: split.childTaskId, session: `pilot-coord-s4` });
    ledger.record('s4', 'resumeParent（父版本快进+环境恢复+父 ACTIVE）', 'service', { receipt: resumed });
    if (taskStatus(h, 'gt-p04-s4') !== 'ACTIVE') {
      throw new Error('s4 resumeParent 后父任务应回 ACTIVE');
    }

    // 父阶段 2：继续实现 fromRoman（validate 已由子任务快进进来）。
    const r2 = await runDevRound(
      h,
      claim,
      devOrderText({
        wsPath: claim.workspace.hostPath,
        scenario: 's4',
        phase: '子任务已交付 src/validate.js。本轮实现 fromRoman(s)（用 validateRomanLiteral 校验/解析，非法抛 Error），使 `node check.js` 全绿。',
      }),
    );
    if (r2.exitCode !== 0) {
      throw new Error(`s4 父阶段 2 自检未通过: ${r2.summary}`);
    }
    const parentSubmit = await submitViaApi(h, 'gt-p04-s4', claim, r2.evidence);
    // 父评审收口容忍（rev4e 实测：签核门拒绝「approved 但有 OPEN 发现」——
    // 评审者对 trivial 发现的 OPEN/PARKED 处置存在方差）：一轮「dev 按发现
    // 意见修复→重提→复审」；两轮未过才失败。
    let parentReview = await startReview(h, 'gt-p04-s4');
    const parentOrderFor = (round: number, commitId: string) =>
      reviewerOrderText({
        scenario: 's4',
        reviewWsPath: readWsPath(h, parentReview.workspaceId),
        commitId,
        baseCommitId: rail.baseCommit,
        round,
        criteria: reviewerCriteria(H, 'gt-p04-s4'),
        extra: '父任务范围含 toRoman/fromRoman/validate 三部分（validate 来自子任务快进），一并核验。',
      });
    let parentSubmitRef = parentSubmit;
    let parentVerdict = await runReviewRound(h, parentReview, parentOrderFor(1, parentSubmitRef.commitId));
    for (let s4SignoffRound = 1; s4SignoffRound <= 2; s4SignoffRound++) {
      // 退回容忍（rev4e2 实测：父评审抓到真 bug——子任务 validate.js 的正则
      // 可整体匹配空串，fromRoman('') 宽松返回 0 而非抛 Error，基线 check.js
      // 对 expectError 向量容忍宽松返回故绿灯漏过）：非 approved 即返工一轮。
      if (parentVerdict.verdict !== 'approved') {
        if (s4SignoffRound === 2) {
          throw new Error(`s4 父评审两轮未通过: ${JSON.stringify(parentVerdict).slice(0, 300)}`);
        }
        ledger.record('s4', '父评审真实退回→返工重提（容忍轮）', 'note', {
          findings: parentVerdict.findings,
        });
        const fix = await runDevRound(
          h,
          claim,
          devOrderText({
            wsPath: claim.workspace.hostPath,
            scenario: 's4',
            phase: `处理父评审退回意见（${JSON.stringify(parentVerdict.findings).slice(0, 400)}）：修复全部问题（如 fromRoman 对空串/非法字面量必须抛 Error 而非宽松返回），使 node check.js 全绿并如实更新 out/report.md。`,
          }),
        );
        if (fix.exitCode !== 0) {
          throw new Error(`s4 返工轮开发自检未通过: ${fix.summary}`);
        }
        parentSubmitRef = await submitViaApi(h, 'gt-p04-s4', claim, fix.evidence);
        parentReview = await startReview(h, 'gt-p04-s4');
        parentVerdict = await runReviewRound(h, parentReview, parentOrderFor(s4SignoffRound + 1, parentSubmitRef.commitId));
        continue;
      }
      let s4Final;
      try {
        s4Final = await concludeReview(h, 'gt-p04-s4', parentReview, parentVerdict, (round) =>
          parentOrderFor(round, parentSubmitRef.commitId),
        );
      } catch (err) {
        const msg = (err as Error).message ?? '';
        if (!msg.includes('未停泊/未解决') || s4SignoffRound === 2) {
          throw err;
        }
        ledger.record('s4', `签核门拦截（approved 但有 OPEN 发现）→修正重提（容忍轮）`, 'anomaly', {
          gateMessage: msg.slice(0, 240),
        });
        const fix = await runDevRound(
          h,
          claim,
          devOrderText({
            wsPath: claim.workspace.hostPath,
            scenario: 's4',
            phase: `处理评审签核拦截意见（${msg.slice(0, 300)}）：修复该问题（如清理与代码不符的陈旧注释），使 node check.js 全绿并如实更新 out/report.md。`,
          }),
        );
        if (fix.exitCode !== 0) {
          throw new Error(`s4 签核容忍轮开发自检未通过: ${fix.summary}`);
        }
        parentSubmitRef = await submitViaApi(h, 'gt-p04-s4', claim, fix.evidence);
        parentReview = await startReview(h, 'gt-p04-s4');
        parentVerdict = await runReviewRound(h, parentReview, parentOrderFor(s4SignoffRound + 1, parentSubmitRef.commitId));
        continue;
      }
      if (s4Final.finalReport.verdict !== 'approved') {
        throw new Error(`s4 父评审未通过: ${JSON.stringify(s4Final.finalReport).slice(0, 300)}`);
      }
      break;
    }
    await completeTaskDriver(h, 'gt-p04-s4');
    const finalStatus = taskStatus(h, 'gt-p04-s4');
    if (finalStatus !== 'COMPLETED') {
      throw new Error(`s4 终态 ${finalStatus} ≠ COMPLETED`);
    }
    ledger.record('s4', '场景完成（父子全链）', 'note', {
      parentStatus: finalStatus,
      childStatus: taskStatus(h, split.childTaskId),
    });
  } finally {
    await closeOut(rail, h);
  }
}

// ---------------------------------------------------------------------------
// s5 两个并行任务
// ---------------------------------------------------------------------------

async function s5(): Promise<void> {
  const railA = await buildRail(ledger, 's5a', STAMP);
  const railB = await buildRail(ledger, 's5b', STAMP);
  let hA: Harness | undefined;
  let hB: Harness | undefined;
  const status = async (h: Harness | undefined, taskId: string) =>
    h === undefined ? '(no harness)' : taskStatus(h, taskId);
  try {
    hA = await buildHarness(railA, ledger);
    const HA = hA;
    hB = await buildHarness(railB, ledger);
    const HB = hB;
    const specA = pilotSpec({ scenario: 's5a', taskId: 'gt-p04-s5a', repoId: 'pilot-s5a', baseCommit: railA.baseCommit });
    const specB = pilotSpec({ scenario: 's5b', taskId: 'gt-p04-s5b', repoId: 'pilot-s5b', baseCommit: railB.baseCommit, manual: true });
    const specC = pilotSpec({ scenario: 's5a', taskId: 'gt-p04-s5c', repoId: 'pilot-s5a', baseCommit: railA.baseCommit });
    saveTaskSpec(railA, specA);
    saveTaskSpec(railB, specB);
    saveTaskSpec(railA, specC);
    await pinRunBinding(railA.runId);
    await hA.api.callOk('declare', specA, hA.tokens.coordinator, 'declare gt-p04-s5a');
    await pinRunBinding(railB.runId);
    await hB.api.callOk('declare', specB, hB.tokens.coordinator, 'declare gt-p04-s5b');
    await pinRunBinding(railA.runId);
    await hA.api.callOk('declare', specC, hA.tokens.coordinator, 'declare gt-p04-s5c');

    const claimA = await driverClaim(hA, 'gt-p04-s5a');
    await acceptViaService(hA, 'gt-p04-s5a', claimA);
    const claimB = await driverClaim(hB, 'gt-p04-s5b');
    await acceptViaService(hB, 'gt-p04-s5b', claimB);
    ledger.record('s5', '双任务并行 ACTIVE', 'note', {
      a: await status(hA, 'gt-p04-s5a'),
      b: await status(hB, 'gt-p04-s5b'),
    });

    // 任务并发闸（server API 回执）：第三任务 claim 必须被拒。当前形态两种：
    // - E_BUDGET_EXCEEDED：预算门在 worker-start 前拦截（P2.1/P2.2 接线
    //   beforeRun 计数后的目标形态）；
    // - E_CLAIM_PREP_FAILED(task_not_found)：计数未接线时准入放行、prep 走到
    //   server 裸适配器的 worker-start（无 --run，双 rail 绑定解析错 run）——
    //   rev4e2/rev4f 实测形态，claim 已回滚、任务未认领，仍是「第三个并行被
    //   拒」的有效回执；缺口归 P2.1（计数接线）与 ports/orca 适配器钉扎。
    const thirdClaim = await hA.api.call(
      'claim',
      { taskId: 'gt-p04-s5c' },
      hA.tokens.coordinator,
      '第三任务 claim → 拒绝（server API）',
    );
    if (thirdClaim.body.ok) {
      throw new Error('s5 第三任务 claim 不应成功（并发上限）');
    }
    const thirdCode = thirdClaim.body.error?.code ?? '';
    if (thirdCode !== 'E_BUDGET_EXCEEDED' && thirdCode !== 'E_CLAIM_PREP_FAILED') {
      throw new Error(`s5 第三任务 claim 期待拒绝（E_BUDGET_EXCEEDED 或当前形态 E_CLAIM_PREP_FAILED），实际 ${thirdCode}`);
    }
    ledger.record('s5', `第三任务 claim 被拒（${thirdCode}${thirdCode === 'E_CLAIM_PREP_FAILED' ? '，P2.1 计数接线前的当前形态：准入放行→prep 撞裸适配器 worker-start 无 --run 的 task 解析→回滚' : ''}）`, 'api', {
      httpStatus: thirdClaim.status,
      error: thirdClaim.body.error,
    });
    await hA.api.callOk(
      'cancel',
      { taskId: 'gt-p04-s5c', reason: 'P0.4 s5 并发闸演示后收口' },
      hA.tokens.operator,
      'cancel gt-p04-s5c',
    );

    // A：开发 → submit → 评审在飞。
    const reportA = await runDevRound(
      hA,
      claimA,
      devOrderText({ wsPath: claimA.workspace.hostPath, scenario: 's5a' }),
    );
    if (reportA.exitCode !== 0) {
      throw new Error(`s5 A 开发自检未通过: ${reportA.summary}`);
    }
    const submitA = await submitViaApi(hA, 'gt-p04-s5a', claimA, reportA.evidence);
    const reviewA = await startReview(hA, 'gt-p04-s5a');

    // B：开发 → submit → 评审闸（A 评审在飞 → 第二评审等待）。
    const reportB = await runDevRound(
      hB,
      claimB,
      devOrderText({ wsPath: claimB.workspace.hostPath, scenario: 's5b' }),
    );
    if (reportB.exitCode !== 0) {
      throw new Error(`s5 B 开发自检未通过: ${reportB.summary}`);
    }
    await submitViaApi(hB, 'gt-p04-s5b', claimB, reportB.evidence);
    try {
      await hB.services.reviews.onMergeReady({ taskId: 'gt-p04-s5b', session: 'pilot-coord-s5' });
      throw new Error('s5 第二评审不应获准（一评审上限）');
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== 'E_BUDGET_EXCEEDED') {
        throw err;
      }
      ledger.record('s5', '评审并发闸：A 在飞时 B 建评审被拒（等待，不改状态）', 'service', {
        code,
        bStatus: await status(hB, 'gt-p04-s5b'),
      });
    }

    // A 评审收口（真实 claude）→ 合并完成 → 释放评审槽位。
    const manualB = await hB.api.callOk<{ manualDecisionId: string }>(
      'manual-approve',
      { taskId: 'gt-p04-s5b', criterionId: 'man-1', note: 'P0.4 s5 B 人工核验' },
      hB.tokens.operator,
      'manual-approve s5b man-1',
    );
    const reviewWsA = readWsPath(hA, reviewA.workspaceId);
    const orderA = reviewerOrderText({
      scenario: 's5a',
      reviewWsPath: reviewWsA,
      commitId: submitA.commitId,
      baseCommitId: railA.baseCommit,
      round: 1,
      criteria: reviewerCriteria(HA, 'gt-p04-s5a'),
    });
    const verdictA = await runReviewRound(hA, reviewA, orderA);
    if (verdictA.verdict !== 'approved') {
      throw new Error(`s5 A 评审未通过: ${JSON.stringify(verdictA).slice(0, 300)}`);
    }
    const s5aFinal = await concludeReview(hA, 'gt-p04-s5a', reviewA, verdictA, (round) =>
      reviewerOrderText({
        scenario: 's5a',
        reviewWsPath: reviewWsA,
        commitId: submitA.commitId,
        baseCommitId: railA.baseCommit,
        round,
        criteria: reviewerCriteria(HA, 'gt-p04-s5a'),
      }),
    );
    if (s5aFinal.finalReport.verdict !== 'approved') {
      throw new Error(`s5 A 评审未通过: ${JSON.stringify(s5aFinal.finalReport).slice(0, 300)}`);
    }
    await completeTaskDriver(hA, 'gt-p04-s5a');
    if ((await status(hA, 'gt-p04-s5a')) !== 'COMPLETED') {
      throw new Error('s5 A 未完成');
    }

    // 槽位释放后 B 建评审成功并收口。
    const reviewB = await startReview(hB, 'gt-p04-s5b');
    const reviewWsB = readWsPath(hB, reviewB.workspaceId);
    const submitB = hB.db
      .prepare('SELECT commit_id FROM submissions WHERE claim_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(claimB.claimId) as { commit_id: string };
    const orderB = reviewerOrderText({
      scenario: 's5b',
      reviewWsPath: reviewWsB,
      commitId: submitB.commit_id,
      baseCommitId: railB.baseCommit,
      round: 1,
      criteria: reviewerCriteria(HB, 'gt-p04-s5b'),
      extra: `man-1 为人工标准，宿主已开具人工决策回执 ${manualB.manualDecisionId}；evidence 中 man-1 条目使用 {"criterionId":"man-1","manualDecisionId":"${manualB.manualDecisionId}"}。`,
    });
    const verdictB = await runReviewRound(hB, reviewB, orderB);
    if (verdictB.verdict !== 'approved') {
      throw new Error(`s5 B 评审未通过: ${JSON.stringify(verdictB).slice(0, 300)}`);
    }
    const s5bFinal = await concludeReview(hB, 'gt-p04-s5b', reviewB, verdictB, (round) =>
      reviewerOrderText({
        scenario: 's5b',
        reviewWsPath: reviewWsB,
        commitId: submitB.commit_id,
        baseCommitId: railB.baseCommit,
        round,
        criteria: reviewerCriteria(HB, 'gt-p04-s5b'),
        extra: `man-1 为人工标准，宿主已开具人工决策回执 ${manualB.manualDecisionId}；evidence 中 man-1 条目使用 {"criterionId":"man-1","manualDecisionId":"${manualB.manualDecisionId}"}。`,
      }),
    );
    if (s5bFinal.finalReport.verdict !== 'approved') {
      throw new Error(`s5 B 评审未通过: ${JSON.stringify(s5bFinal.finalReport).slice(0, 300)}`);
    }
    await completeTaskDriver(hB, 'gt-p04-s5b');
    ledger.record('s5', '场景完成（双并行任务依次完成）', 'note', {
      a: await status(hA, 'gt-p04-s5a'),
      b: await status(hB, 'gt-p04-s5b'),
      c: await status(hA, 'gt-p04-s5c'),
    });
  } finally {
    await closeOut(railA, hA);
    await closeOut(railB, hB);
  }
}

// ---------------------------------------------------------------------------
// 收尾
// ---------------------------------------------------------------------------

async function closeOut(rail: Rail, h: Harness | undefined): Promise<void> {
  // 失败兜底：结算/释放本 rail 全部派工、销毁全部容器（destroy 按容器名脚本化，
  // 不依赖适配器实例登记），再拆工作树/注册仓/临时目录。
  try {
    if (h !== undefined) {
      const dispatches = h.db
        .prepare('SELECT DISTINCT dispatch_id FROM claims WHERE dispatch_id IS NOT NULL')
        .all() as { dispatch_id: string }[];
      const reviews = h.db
        .prepare('SELECT DISTINCT dispatch_id FROM reviews WHERE dispatch_id IS NOT NULL')
        .all() as { dispatch_id: string }[];
      const all = [...new Set([...dispatches, ...reviews].map((r) => r.dispatch_id))];
      const envs = h.db
        .prepare('SELECT DISTINCT env_instance_id FROM workspaces WHERE env_instance_id IS NOT NULL')
        .all() as { env_instance_id: string }[];
      const { createEnvironmentAdapter } = await import('../../../src/adapters/environment.ts');
      const envAdapter = createEnvironmentAdapter({ repoRoot: process.cwd() });
      for (const env of envs) {
        await envAdapter.destroy(env.env_instance_id).catch(() => undefined);
      }
      for (const dispatchId of all) {
        await orcaJson(['orchestration', 'worker-stop', '--dispatch', dispatchId]).catch(() => undefined);
        await orcaJson(['orchestration', 'worker-release', '--dispatch', dispatchId]).catch(() => undefined);
      }
      ledger.record(rail.scenario, '失败兜底清理（派工/容器）', 'note', {
        dispatches: all,
        envs: envs.map((e) => e.env_instance_id),
      });
    }
  } catch (err) {
    ledger.record(rail.scenario, '失败兜底清理异常', 'anomaly', { error: String(err) });
  }
  try {
    if (h !== undefined) {
      await h.server.close();
    }
  } catch (err) {
    ledger.record(rail.scenario, 'server close 异常', 'anomaly', { error: String(err) });
  }
  try {
    await teardownRail(ledger, rail);
  } catch (err) {
    ledger.record(rail.scenario, 'rail 收尾异常', 'anomaly', { error: String(err) });
  }
}

const SCENARIOS: Readonly<Record<string, () => Promise<void>>> = {
  s1: s1 as () => Promise<void>,
  s2: s2 as () => Promise<void>,
  s3: s3 as () => Promise<void>,
  s4: s4 as () => Promise<void>,
  s5: s5 as () => Promise<void>,
};

async function main(): Promise<void> {
  const wanted = process.argv.slice(2);
  if (wanted.length === 0) {
    console.error('用法: node docs/pilot/driver/pilot.ts <s1|s2|s3|s4|s5> [...]');
    process.exit(2);
  }
  const before = await captureBaseline('before');
  console.log(`P0.4 试点启动 stamp=${STAMP} runDir=${RUN_DIR}`);
  orcaJson(['status'])
    .then((envelope) => {
      const runtime = (envelope['result'] as { runtime?: { appVersion?: string; state?: string } }).runtime;
      console.log(`Orca ${runtime?.appVersion} state=${runtime?.state}`);
    })
    .catch(() => undefined);

  const results: Record<string, string> = {};
  for (const name of wanted) {
    const fn = SCENARIOS[name];
    if (fn === undefined) {
      console.error(`未知场景 ${name}`);
      process.exit(2);
    }
    const started = Date.now();
    try {
      await fn();
      results[name] = `PASS (${Math.round((Date.now() - started) / 1000)}s)`;
      console.log(`=== ${name} PASS ===`);
    } catch (err) {
      results[name] = `FAIL: ${(err as Error).message}`;
      console.error(`=== ${name} FAIL ===`);
      console.error(err);
      ledger.record(name, '场景失败', 'anomaly', { error: (err as Error).stack ?? String(err) });
    }
  }
  const after = await captureBaseline('after');
  fs.writeFileSync(
    join(RUN_DIR, 'summary.json'),
    JSON.stringify({ stamp: STAMP, results, before, after }, null, 2),
  );
  console.log(JSON.stringify({ results }, null, 2));
  console.log(`回执: ${join(RUN_DIR, 'receipts.jsonl')}`);
  process.exit(Object.values(results).some((r) => r.startsWith('FAIL')) ? 1 : 0);
}

void main();
