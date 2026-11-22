/**
 * T3.2 submit 单测：成功全链、重复提交幂等、路径越界/冲突残留拒绝、目标移动
 * requiresRebase、状态门，以及信封级同 requestId 幂等重放。
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { GovError } from '../../../src/domain/errors.ts';
import {
  assertReplayManifestMatches,
  canonicalJson,
  isSubmitAccepted,
  sha256Hex,
} from '../../../src/services/submissions.ts';
import type { TokenInfo } from '../../../src/auth.ts';
import {
  beginOperation,
  canonicalRequestHash,
  finalizeOperation,
} from '../../../src/operations.ts';
import { createHandlerRegistry, registerCoreHandlers, type ActionContext } from '../../../src/api.ts';
import {
  BASE_COMMIT,
  MOVED_TARGET,
  SECOND_COMMIT,
  createReviewHost,
  defaultManifest,
  expectGovError,
  makeReviewService,
  makeSubmissionService,
  sampleReviewSpec,
  setupActiveTask,
  taskStatus,
  type ReviewHost,
} from './testing.ts';

const SESSION = 'cap-exec-1';

/** 首提后走一轮退回：建评审 → 接受 → changes_requested，任务落到 CHANGES_REQUESTED。 */
async function driveToChangesRequested(
  h: ReviewHost,
  task: { readonly taskId: string },
  reasonClass: 'code' | 'evidence' | 'process' = 'code',
): Promise<void> {
  const reviews = makeReviewService(h);
  const session = await reviews.onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
  await reviews.reviewAccept({
    taskId: task.taskId,
    reviewId: session.reviewId,
    tokenReviewId: session.reviewId,
    session: session.reviewerCapabilityId ?? 'reviewer',
  });
  await reviews.reviewSubmit({
    taskId: task.taskId,
    reviewId: session.reviewId,
    tokenReviewId: session.reviewId,
    session: session.reviewerCapabilityId ?? 'reviewer',
    payload: {
      verdict: 'changes_requested',
      reasonClass,
      findings: [{ severity: 'medium', note: '首轮回退', disposition: 'OPEN' }],
      evidence: [{ criterionId: 'cmd-1', exitCode: 1 }],
      reportRef: 'gov-test://reject-drift',
    },
  });
  assert.equal(taskStatus(h, task.taskId), 'CHANGES_REQUESTED');
}

test('submit 成功全链：submissions 行 + manifest 哈希 + submit 事件（commitId/treeId/清单）+ REVIEW_REQUESTED', async () => {
  const h = createReviewHost();
  try {
    const task = await setupActiveTask(h);
    const result = await makeSubmissionService(h).submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    if (!isSubmitAccepted(result)) {
      throw new Error(`submit 应被受理: ${JSON.stringify(result)}`);
    }

    assert.equal(result.taskStatus, 'REVIEW_REQUESTED');
    assert.equal(result.commitId, BASE_COMMIT);
    assert.ok(result.submissionId.startsWith('gsu_'));
    assert.equal(taskStatus(h, task.taskId), 'REVIEW_REQUESTED');

    const row = h.db.prepare('SELECT * FROM submissions WHERE submission_id = ?').get(result.submissionId);
    assert.equal(row?.claim_id, task.claimId);
    assert.equal(row?.commit_id, BASE_COMMIT);
    assert.ok(String(row?.dev_evidence_manifest_hash ?? '').match(/^[0-9a-f]{64}$/));

    const submitEvent = h.db
      .prepare('SELECT actor, payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq DESC')
      .get(task.taskId, 'submit');
    assert.equal(submitEvent?.actor, SESSION);
    const payload = JSON.parse(String(submitEvent?.payload_json)) as {
      commitId: string;
      treeId: string;
      evidenceManifest: unknown[];
    };
    assert.equal(payload.commitId, BASE_COMMIT);
    assert.equal(payload.treeId, result.treeId);
    assert.equal(payload.evidenceManifest.length, 2);
  } finally {
    h.dispose();
  }
});

test('submit 重复（同 claim 同 commit）：幂等返回原回执，不重复建行', async () => {
  const h = createReviewHost();
  try {
    const task = await setupActiveTask(h);
    const service = makeSubmissionService(h);
    const first = await service.submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    if (!isSubmitAccepted(first)) {
      throw new Error(`submit 应被受理: ${JSON.stringify(first)}`);
    }
    const second = await service.submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    if (!isSubmitAccepted(second)) {
      throw new Error(`重复提交应幂等返回: ${JSON.stringify(second)}`);
    }
    assert.equal(second.submissionId, first.submissionId);
    assert.equal(second.idempotentReplay, true);
    const count = h.db
      .prepare('SELECT COUNT(*) AS c FROM submissions WHERE claim_id = ?')
      .get(task.claimId);
    assert.equal(Number(count?.c), 1);
  } finally {
    h.dispose();
  }
});

test('submit 路径越界：E_JJ_PATH_OUT_OF_SCOPE 拒绝且状态不动、无 submissions 行', async () => {
  const h = createReviewHost();
  try {
    const task = await setupActiveTask(h);
    h.jj.nextDiffPathsError = new GovError('E_JJ_PATH_OUT_OF_SCOPE', 'diff 路径超出任务 ownedPaths: src/b');
    await expectGovError(
      makeSubmissionService(h).submit({
        taskId: task.taskId,
        claimId: task.claimId,
        tokenClaimId: task.claimId,
        session: SESSION,
        evidenceManifest: defaultManifest(),
      }),
      'E_JJ_PATH_OUT_OF_SCOPE',
    );
    assert.equal(taskStatus(h, task.taskId), 'ACTIVE');
    const count = h.db.prepare('SELECT COUNT(*) AS c FROM submissions').get();
    assert.equal(Number(count?.c), 0);
  } finally {
    h.dispose();
  }
});

test('submit 冲突残留：E_JJ_CONFLICT 拒绝（rebase 后未解决场景）', async () => {
  const h = createReviewHost();
  try {
    const task = await setupActiveTask(h);
    h.jj.conflictsByRev.set(BASE_COMMIT, ['src/a/merge.rs    2-sided conflict']);
    await expectGovError(
      makeSubmissionService(h).submit({
        taskId: task.taskId,
        claimId: task.claimId,
        tokenClaimId: task.claimId,
        session: SESSION,
        evidenceManifest: defaultManifest(),
      }),
      'E_JJ_CONFLICT',
    );
    assert.equal(taskStatus(h, task.taskId), 'ACTIVE');
    const count = h.db.prepare('SELECT COUNT(*) AS c FROM submissions').get();
    assert.equal(Number(count?.c), 0);
  } finally {
    h.dispose();
  }
});

test('submit 目标移动：返回 requiresRebase + currentTarget，任务不动', async () => {
  const h = createReviewHost();
  try {
    const task = await setupActiveTask(h);
    h.jj.bookmarkCommit = MOVED_TARGET;
    const result = await makeSubmissionService(h).submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    assert.ok('requiresRebase' in result, `应返回 requiresRebase: ${JSON.stringify(result)}`);
    assert.equal(result.requiresRebase, true);
    assert.equal(result.currentTarget, MOVED_TARGET);
    assert.equal(result.expectedBase, BASE_COMMIT);
    assert.equal(taskStatus(h, task.taskId), 'ACTIVE');
    const count = h.db.prepare('SELECT COUNT(*) AS c FROM submissions').get();
    assert.equal(Number(count?.c), 0);
  } finally {
    h.dispose();
  }
});

test('submit 状态门：REVIEW_REQUESTED 下不同 commit 的第二次提交 E_SUBMIT_INVALID；令牌不绑认领同样拒', async () => {
  const h = createReviewHost();
  try {
    const task = await setupActiveTask(h);
    const service = makeSubmissionService(h);
    await service.submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    h.jj.advanceHead(task.devWsPath, SECOND_COMMIT);
    await expectGovError(
      service.submit({
        taskId: task.taskId,
        claimId: task.claimId,
        tokenClaimId: task.claimId,
        session: SESSION,
        evidenceManifest: defaultManifest(),
      }),
      'E_SUBMIT_INVALID',
    );
    await expectGovError(
      service.submit({
        taskId: task.taskId,
        claimId: task.claimId,
        tokenClaimId: null,
        session: SESSION,
        evidenceManifest: defaultManifest(),
      }),
      'E_SUBMIT_INVALID',
      '令牌未绑定',
    );
  } finally {
    h.dispose();
  }
});

test('submit 回执幂等重放（同 requestId）：信封第二次调用原样回放，不重执行', async () => {
  const h = createReviewHost();
  try {
    const task = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-unit-replay' }));

    // 复刻 server.ts routeRequest 的账本顺序：authenticate(省略) → beginOperation
    // → handler → finalizeOperation；同 requestId 二次调用走 replay 分支。
    const registry = createHandlerRegistry();
    registerCoreHandlers(registry, {
      config: h.config,
      configPath: '(test)',
      reviewDeps: { orca: h.orca, jj: h.jj, env: h.env, stepTimeoutMs: h.stepTimeoutMs },
    });
    const handler = registry.lookup('submit');
    assert.ok(handler !== undefined, 'submit handler 应已注册');
    const submitHandler: (ctx: ActionContext) => Promise<unknown> = handler;
    const token: TokenInfo = {
      capabilityId: SESSION,
      role: 'executor',
      taskId: task.taskId,
      claimId: task.claimId,
      reviewId: null,
      actions: ['submit'],
      expiresAt: null,
    };
    const payload = { taskId: task.taskId, evidenceManifest: defaultManifest() };

    async function dispatch(requestId: string): Promise<{ status: number; body: unknown }> {
      const requestHash = canonicalRequestHash(requestId, 'submit', payload);
      const begin = beginOperation(h.db, { requestId, requestHash, kind: 'submit' });
      if (begin.type === 'replay') {
        return { status: begin.receipt?.httpStatus ?? 500, body: begin.receipt?.body };
      }
      if (begin.type === 'in_flight') {
        return { status: 400, body: { ok: false, error: { code: 'E_REQUEST_INVALID' } } };
      }
      const ctx: ActionContext = {
        db: h.db,
        dbPath: '(test)',
        config: h.config,
        configPath: '(test)',
        token,
        payload,
      };
      const body = { ok: true, result: await submitHandler(ctx) };
      finalizeOperation(h.db, begin.operationId, 'CONFIRMED', { httpStatus: 200, body });
      return { status: 200, body };
    }

    const first = await dispatch('req-submit-replay-1');
    assert.equal(first.status, 200);
    const second = await dispatch('req-submit-replay-1');
    assert.equal(second.status, 200);
    assert.deepEqual(second.body, first.body);

    const ops = h.db
      .prepare('SELECT status, kind, current_step FROM operations WHERE request_id = ?')
      .get('req-submit-replay-1');
    assert.equal(ops?.status, 'CONFIRMED');
    assert.equal(ops?.kind, 'submit');
    const submissions = h.db.prepare('SELECT COUNT(*) AS c FROM submissions').get();
    assert.equal(Number(submissions?.c), 1, '重放不得产生第二行提交');
  } finally {
    h.dispose();
  }
});

test('submit 重放清单一致门（同 manifest）：前置重放分支放行，幂等回执逐字不破', async () => {
  const h = createReviewHost();
  try {
    const task = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-unit-manifest-same' }));
    const service = makeSubmissionService(h);
    const first = await service.submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    if (!isSubmitAccepted(first)) {
      throw new Error(`submit 应被受理: ${JSON.stringify(first)}`);
    }
    // 用户终批 2026-11-22：ADR-0001『逐字保持』范围收窄为非代码退回——本例退回
    // 类取 evidence（材料类），同 manifest 重放照旧放行；code 类见下例拒绝钉。
    await driveToChangesRequested(h, task, 'evidence');

    // 同 claim+commit、同 manifest：守卫放行，发现 P 的补迁移语义原样生效。
    const replay = await service.submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    if (!isSubmitAccepted(replay)) {
      throw new Error(`同清单重放应幂等受理: ${JSON.stringify(replay)}`);
    }
    assert.deepEqual(replay, {
      taskId: task.taskId,
      submissionId: first.submissionId,
      claimId: task.claimId,
      commitId: first.commitId,
      treeId: first.treeId,
      taskStatus: 'REVIEW_REQUESTED',
      idempotentReplay: true,
    });
    assert.equal(taskStatus(h, task.taskId), 'REVIEW_REQUESTED');
  } finally {
    h.dispose();
  }
});

test('submit 重放清单一致门（异 manifest）：前置重放分支 E_REQUEST_INVALID，三不变量不动', async () => {
  const h = createReviewHost();
  try {
    const task = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-unit-manifest-drift' }));
    const service = makeSubmissionService(h);
    const first = await service.submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    if (!isSubmitAccepted(first)) {
      throw new Error(`submit 应被受理: ${JSON.stringify(first)}`);
    }
    await driveToChangesRequested(h, task);

    // 首提后基线计数：异 manifest 重放不得再写补迁移事件/新增提交行。
    const baselineStatus = taskStatus(h, task.taskId);
    const baselineSubmitEvents = h.db
      .prepare('SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = ?')
      .get(task.taskId, 'submit');
    const baselineSubmissions = h.db
      .prepare('SELECT COUNT(*) AS c FROM submissions WHERE claim_id = ?')
      .get(task.claimId);
    assert.equal(Number(baselineSubmitEvents?.c), 1);
    assert.equal(Number(baselineSubmissions?.c), 1);

    await expectGovError(
      service.submit({
        taskId: task.taskId,
        claimId: task.claimId,
        tokenClaimId: task.claimId,
        session: SESSION,
        evidenceManifest: [{ criterionId: 'cmd-1', exitCode: 0 }, { criterionId: 'art-1', artifactHash: 'hash-other' }],
      }),
      'E_REQUEST_INVALID',
      '前置重放',
    );

    assert.equal(taskStatus(h, task.taskId), baselineStatus, '守卫拒绝不得改变任务状态');
    const afterSubmitEvents = h.db
      .prepare('SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = ?')
      .get(task.taskId, 'submit');
    assert.equal(Number(afterSubmitEvents?.c), Number(baselineSubmitEvents?.c), '守卫拒绝不得写入重放 submit 事件');
    const afterSubmissions = h.db
      .prepare('SELECT COUNT(*) AS c FROM submissions WHERE claim_id = ?')
      .get(task.claimId);
    assert.equal(Number(afterSubmissions?.c), Number(baselineSubmissions?.c), '守卫拒绝不得新增提交行');
  } finally {
    h.dispose();
  }
});

test('重放清单守卫单测：同哈希放行 / 异哈希 E_REQUEST_INVALID 带分支标识 / 自身零 DB 副作用', async () => {
  const h = createReviewHost();
  try {
    const manifest = defaultManifest();
    const rowHash = sha256Hex(canonicalJson(manifest));
    const drifted = [{ criterionId: 'cmd-1', exitCode: 1 }];

    assert.equal(assertReplayManifestMatches(rowHash, manifest, 'pre-check'), undefined, '同哈希放行');
    assert.equal(assertReplayManifestMatches(rowHash, manifest, 'raced'), undefined, '同哈希放行（raced 分支）');

    await expectGovError(
      Promise.resolve().then(() => assertReplayManifestMatches(rowHash, drifted, 'pre-check')),
      'E_REQUEST_INVALID',
      '前置重放',
    );
    await expectGovError(
      Promise.resolve().then(() => assertReplayManifestMatches(rowHash, drifted, 'raced')),
      'E_REQUEST_INVALID',
      'raced 重放',
    );
    // 行内哈希缺失（历史行）同样失败关闭，不放行无锚点重放。
    await expectGovError(
      Promise.resolve().then(() => assertReplayManifestMatches(null, manifest, 'pre-check')),
      'E_REQUEST_INVALID',
      '前置重放',
    );

    // 守卫入参不含 db、不写任何表：三类计数全程为零。
    for (const table of ['tasks', 'events', 'submissions'] as const) {
      const count = h.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get();
      assert.equal(Number(count?.c), 0, `守卫不得写入 ${table}`);
    }
  } finally {
    h.dispose();
  }
});

test('终批 2026-11-22：code 类退回后同 commit 同 manifest 重放被拒（需新 commit/新 manifest）', async () => {
  const h = createReviewHost();
  try {
    const task = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-unit-replay-code' }));
    const service = makeSubmissionService(h);
    const first = await service.submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    if (!isSubmitAccepted(first)) {
      throw new Error(`submit 应被受理: ${JSON.stringify(first)}`);
    }
    // 首轮评审退回（code 类，P0.4 rev3f/rev4 场景）：任务 → CHANGES_REQUESTED。
    const reviews = makeReviewService(h);
    const session = await reviews.onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
    await reviews.reviewAccept({
      taskId: task.taskId,
      reviewId: session.reviewId,
      tokenReviewId: session.reviewId,
      session: session.reviewerCapabilityId ?? 'reviewer',
    });
    await reviews.reviewSubmit({
      taskId: task.taskId,
      reviewId: session.reviewId,
      tokenReviewId: session.reviewId,
      session: session.reviewerCapabilityId ?? 'reviewer',
      payload: {
        verdict: 'changes_requested',
        reasonClass: 'code',
        findings: [{ severity: 'medium', note: '首轮回退', disposition: 'OPEN' }],
        evidence: [{ criterionId: 'cmd-1', exitCode: 1 }],
        reportRef: 'gov-test://reject-1',
      },
    });
    assert.equal(taskStatus(h, task.taskId), 'CHANGES_REQUESTED');
    const baselineSubmitEvents = Number(
      h.db.prepare('SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = ?').get(task.taskId, 'submit')?.c,
    );

    // 用户终批 2026-11-22：ADR-0001『逐字保持』范围收窄为非代码退回——code 类
    // 退回不接受同 commit 同 manifest 原样重入评审。
    await expectGovError(
      service.submit({
        taskId: task.taskId,
        claimId: task.claimId,
        tokenClaimId: task.claimId,
        session: SESSION,
        evidenceManifest: defaultManifest(),
      }),
      'E_REQUEST_INVALID',
      'code 类退回',
    );
    assert.equal(taskStatus(h, task.taskId), 'CHANGES_REQUESTED', '拒绝不改任务状态');
    assert.equal(
      Number(h.db.prepare('SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = ?').get(task.taskId, 'submit')?.c),
      baselineSubmitEvents,
      '拒绝不得写入重放 submit 事件',
    );

    // 拒绝不是死路：新 commit 重提走首提路径，回路可再入。
    h.jj.advanceHead(task.devWsPath, SECOND_COMMIT);
    const renewed = await service.submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    if (!isSubmitAccepted(renewed)) {
      throw new Error(`新 commit 重提应受理: ${JSON.stringify(renewed)}`);
    }
    assert.equal(renewed.idempotentReplay, false);
    assert.equal(renewed.commitId, SECOND_COMMIT);
    assert.equal(taskStatus(h, task.taskId), 'REVIEW_REQUESTED');
    const round2 = await reviews.onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
    assert.equal(round2.idempotentReplay, false, '新提交的评审真实建立');
  } finally {
    h.dispose();
  }
});

test('发现 P（非 code 退回逐字保持）：evidence 类退回下重交同 commit——重放补跑 submit 迁移，回执与终态一致，评审回路可再入', async () => {
  const h = createReviewHost();
  try {
    const task = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-unit-replay-reject' }));
    const service = makeSubmissionService(h);
    const first = await service.submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    if (!isSubmitAccepted(first)) {
      throw new Error(`submit 应被受理: ${JSON.stringify(first)}`);
    }
    // 首轮评审退回（evidence 类材料退回）：任务 → CHANGES_REQUESTED。
    const reviews = makeReviewService(h);
    const session = await reviews.onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
    await reviews.reviewAccept({
      taskId: task.taskId,
      reviewId: session.reviewId,
      tokenReviewId: session.reviewId,
      session: session.reviewerCapabilityId ?? 'reviewer',
    });
    await reviews.reviewSubmit({
      taskId: task.taskId,
      reviewId: session.reviewId,
      tokenReviewId: session.reviewId,
      session: session.reviewerCapabilityId ?? 'reviewer',
      payload: {
        verdict: 'changes_requested',
        reasonClass: 'evidence',
        findings: [{ severity: 'medium', note: '首轮回退', disposition: 'OPEN' }],
        evidence: [{ criterionId: 'cmd-1', exitCode: 1 }],
        reportRef: 'gov-test://reject-1',
      },
    });
    assert.equal(taskStatus(h, task.taskId), 'CHANGES_REQUESTED');

    // 同 claim 同 commit 重交（修复前：不迁移且虚报 REVIEW_REQUESTED，随后
    // onMergeReady 被「状态仍 CHANGES_REQUESTED」拒绝，三连死同墙）。
    const replay = await service.submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    if (!isSubmitAccepted(replay)) {
      throw new Error(`重交应幂等受理: ${JSON.stringify(replay)}`);
    }
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.submissionId, first.submissionId);
    assert.equal(replay.taskStatus, 'REVIEW_REQUESTED');
    assert.equal(taskStatus(h, task.taskId), 'REVIEW_REQUESTED', '重放补跑迁移，回执与 DB 终态一致');

    // 回路再入验证：建评审不再被状态门拒绝。
    const round2 = await reviews.onMergeReady({ taskId: task.taskId, session: 'gov-poll' });
    assert.ok(round2.reviewId.length > 0);
    assert.equal(round2.idempotentReplay, false, '新一轮评审真实建立');

    // 对照：已在 IN_REVIEW 时重交同 commit——迁移不适用，回执如实报 DB 实况。
    await reviews.reviewAccept({
      taskId: task.taskId,
      reviewId: round2.reviewId,
      tokenReviewId: round2.reviewId,
      session: round2.reviewerCapabilityId ?? 'reviewer',
    });
    const inReview = await service.submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    if (!isSubmitAccepted(inReview)) {
      throw new Error(`IN_REVIEW 重交应幂等回执: ${JSON.stringify(inReview)}`);
    }
    assert.equal(inReview.taskStatus, 'IN_REVIEW', '迁移不适用时不再虚报 REVIEW_REQUESTED');
    assert.equal(taskStatus(h, task.taskId), 'IN_REVIEW');
  } finally {
    h.dispose();
  }
});

test('终批复核门漏口（快照窗口竞态）：A 暂停快照期间 B 提交被 code 退回，A 恢复后按实况被 code 门拒', async () => {
  const h = createReviewHost();
  try {
    const task = await setupActiveTask(h, sampleReviewSpec({ taskId: 'gt-unit-replay-race' }));
    const service = makeSubmissionService(h);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.jj.nextSnapshotGate = { promise: gate, release };

    // A：入口读到任务状态 ACTIVE 后暂停在快照步（窗口开启；A 的快照是首调用）。
    const pendingA = service.submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    await new Promise((resolve) => setImmediate(resolve));

    // B：同一 claim 同一 commit 在窗口内完成首提，并被 code 类退回。
    const first = await service.submit({
      taskId: task.taskId,
      claimId: task.claimId,
      tokenClaimId: task.claimId,
      session: SESSION,
      evidenceManifest: defaultManifest(),
    });
    if (!isSubmitAccepted(first)) {
      throw new Error(`B 提交应受理: ${JSON.stringify(first)}`);
    }
    await driveToChangesRequested(h, task, 'code');
    const baselineSubmitEvents = Number(
      h.db.prepare('SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = ?').get(task.taskId, 'submit')?.c,
    );

    // A 恢复：快照返回同一 commit——重放分支若沿用入口读到的旧 ACTIVE（修复前）
    // 会跳过 code 拒绝门，把同 commit 同 manifest 补迁移进 REVIEW_REQUESTED；
    // 修复后按等待后的实况 CHANGES_REQUESTED 同步过门被拒。
    release!();
    await expectGovError(pendingA, 'E_REQUEST_INVALID', 'code 类退回');
    assert.equal(taskStatus(h, task.taskId), 'CHANGES_REQUESTED', '竞态拒绝不改任务状态');
    assert.equal(
      Number(h.db.prepare('SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = ?').get(task.taskId, 'submit')?.c),
      baselineSubmitEvents,
      '竞态拒绝不得写入重放 submit 事件',
    );
  } finally {
    h.dispose();
  }
});
