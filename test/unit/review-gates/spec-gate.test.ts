/**
 * P2.3 规格门单测（accept 授权检查）：仅 v2 engineering medium/high 在写权限
 * 切换前要求规格评审 READY 或操作员豁免；low/v1 保持原路径。含复杂度×风险
 * 交叉矩阵的 complex+low 方向（simple+high 方向在 final-gate.test.ts 的三段链
 * 用例中覆盖）。
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  engineeringRiskTier,
  latestSpecReview,
  recordSpecGateExemption,
  recordSpecReview,
} from '../../../src/services/review-gates.ts';
import { expectGovError } from '../claims/testing.ts';
import { sampleReviewSpec } from '../reviews/testing.ts';
import {
  createGatesHost,
  expectGovThrow,
  engineeringV2Spec,
  makeClaimService,
  setupDispatchedV2,
  taskEventsOf,
  taskStatusOf,
  type GatesHost,
} from './testing.ts';

test('engineeringRiskTier：v2 engineering 返回 riskLevel；v1 无档位（不凭空推断）', async () => {
  const h = createGatesHost();
  try {
    const high = await setupDispatchedV2(h, engineeringV2Spec({ taskId: 'gt-gate-tier-high', riskLevel: 'high' }));
    assert.equal(engineeringRiskTier(h.db, high.taskId, h.config), 'high');
    const low = await setupDispatchedV2(h, engineeringV2Spec({ taskId: 'gt-gate-tier-low', riskLevel: 'low' }));
    assert.equal(engineeringRiskTier(h.db, low.taskId, h.config), 'low');
    const v1 = await setupDispatchedV2(h, sampleReviewSpec({ taskId: 'gt-gate-tier-v1' }));
    assert.equal(engineeringRiskTier(h.db, v1.taskId, h.config), null, 'v1 无 riskLevel 可读');
  } finally {
    h.dispose();
  }
});

test('medium：规格评审缺失 → accept 拒 NOT_READY，不调 setWritable、不开账本单、状态不动', async () => {
  const h = createGatesHost();
  try {
    const spec = engineeringV2Spec({ taskId: 'gt-gate-medium-missing', riskLevel: 'medium' });
    const dispatched = await setupDispatchedV2(h, spec);
    const writableBefore = h.env.setWritableCalls.length;

    const err = await expectGovError(
      makeClaimService(h).accept({
        taskId: dispatched.taskId,
        claimId: dispatched.claimId,
        tokenClaimId: dispatched.claimId,
        session: 'cap-exec-1',
      }),
      'E_REQUEST_INVALID',
      'NOT_READY',
    );
    assert.ok(err.message.includes('规格评审缺失'), err.message);
    assert.equal(h.env.setWritableCalls.length, writableBefore, '规格门未过不得调用 setWritable');
    assert.equal(
      Number(h.db.prepare("SELECT COUNT(*) AS c FROM operations WHERE request_id LIKE 'claim:%:accept-writable:%'").get()?.c),
      0,
      '拒绝发生在账本开单之前',
    );
    assert.equal(taskStatusOf(h.db, dispatched.taskId), 'DECLARED', '任务不动');
    assert.equal(
      String(h.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(dispatched.claimId)?.status),
      'DISPATCHED',
      '认领不动',
    );
  } finally {
    h.dispose();
  }
});

test('medium：规格评审 NOT_READY 同样阻断（未豁免不得进入实现）', async () => {
  const h = createGatesHost();
  try {
    const spec = engineeringV2Spec({ taskId: 'gt-gate-medium-notready', riskLevel: 'medium' });
    const dispatched = await setupDispatchedV2(h, spec);
    recordSpecReview(h.db, h.config, {
      taskId: dispatched.taskId,
      verdict: 'NOT_READY',
      reviewer: 'spec-rev-1',
      reportRef: 'gov-test://spec-notready',
      notes: '范围与所有权矛盾',
    });
    await expectGovError(
      makeClaimService(h).accept({
        taskId: dispatched.taskId,
        claimId: dispatched.claimId,
        tokenClaimId: dispatched.claimId,
        session: 'cap-exec-1',
      }),
      'E_REQUEST_INVALID',
      'NOT_READY',
    );
    assert.equal(h.env.setWritableCalls.length, 0, 'NOT_READY 未豁免不得切写权限');
  } finally {
    h.dispose();
  }
});

test('medium：NOT_READY → 修订后 READY（latest 现行）→ accept 放行且切写权限', async () => {
  const h = createGatesHost();
  try {
    const spec = engineeringV2Spec({ taskId: 'gt-gate-medium-ready', riskLevel: 'medium' });
    const dispatched = await setupDispatchedV2(h, spec);
    recordSpecReview(h.db, h.config, {
      taskId: dispatched.taskId,
      verdict: 'NOT_READY',
      reviewer: 'spec-rev-1',
      reportRef: 'gov-test://spec-notready',
    });
    const latest = recordSpecReview(h.db, h.config, {
      taskId: dispatched.taskId,
      verdict: 'READY',
      reviewer: 'spec-rev-2',
      reportRef: 'gov-test://spec-ready',
    });
    assert.equal(latestSpecReview(h.db, dispatched.taskId)?.verdict, 'READY', 'latest 为现行结论');

    const accepted = await makeClaimService(h).accept({
      taskId: dispatched.taskId,
      claimId: dispatched.claimId,
      tokenClaimId: dispatched.claimId,
      session: 'cap-exec-1',
    });
    assert.equal(accepted.status, 'ACTIVE');
    assert.equal(accepted.taskStatus, 'ACTIVE');
    assert.equal(h.env.setWritableCalls.length, 1, '规格门通过后正常切换写权限');
  } finally {
    h.dispose();
  }
});

test('high（complexity=simple）：simple+high 仍走规格门——缺失被阻断， READY 后放行', async () => {
  const h = createGatesHost();
  try {
    const spec = engineeringV2Spec({ taskId: 'gt-gate-simple-high', riskLevel: 'high', complexity: 'simple' });
    const dispatched = await setupDispatchedV2(h, spec);
    await expectGovError(
      makeClaimService(h).accept({
        taskId: dispatched.taskId,
        claimId: dispatched.claimId,
        tokenClaimId: dispatched.claimId,
        session: 'cap-exec-1',
      }),
      'E_REQUEST_INVALID',
      'NOT_READY',
    );
    recordSpecReview(h.db, h.config, {
      taskId: dispatched.taskId,
      verdict: 'READY',
      reviewer: 'spec-rev-1',
      reportRef: 'gov-test://spec-ready',
    });
    const accepted = await makeClaimService(h).accept({
      taskId: dispatched.taskId,
      claimId: dispatched.claimId,
      tokenClaimId: dispatched.claimId,
      session: 'cap-exec-1',
    });
    assert.equal(accepted.status, 'ACTIVE', 'simple+high 规格门通过后照常 accept');
  } finally {
    h.dispose();
  }
});

test('复杂度交叉矩阵 complex+low：不因复杂度额外加闸门——无规格回执仍可 accept', async () => {
  const h = createGatesHost();
  try {
    const spec = engineeringV2Spec({ taskId: 'gt-gate-complex-low', riskLevel: 'low', complexity: 'complex' });
    const dispatched = await setupDispatchedV2(h, spec);
    assert.equal(latestSpecReview(h.db, dispatched.taskId), null, 'low 无实现前规格回执要求');
    const accepted = await makeClaimService(h).accept({
      taskId: dispatched.taskId,
      claimId: dispatched.claimId,
      tokenClaimId: dispatched.claimId,
      session: 'cap-exec-1',
    });
    assert.equal(accepted.status, 'ACTIVE');
    assert.equal(accepted.taskStatus, 'ACTIVE', 'complex+low 走一次实现后终审的原路径');
  } finally {
    h.dispose();
  }
});

test('v1：无规格回执 accept/写权限行为不变（原路径逐字保持）', async () => {
  const h = createGatesHost();
  try {
    const spec = sampleReviewSpec({ taskId: 'gt-gate-v1' });
    const dispatched = await setupDispatchedV2(h, spec);
    const accepted = await makeClaimService(h).accept({
      taskId: dispatched.taskId,
      claimId: dispatched.claimId,
      tokenClaimId: dispatched.claimId,
      session: 'cap-exec-1',
    });
    assert.equal(accepted.status, 'ACTIVE');
    assert.equal(accepted.taskStatus, 'ACTIVE');
    assert.equal(h.env.setWritableCalls.length, 1, 'v1 写权限切换照常发生');
  } finally {
    h.dispose();
  }
});

test('操作员豁免：三要素齐一才受理，记录可审计（operator_exemptions 行 + 事件）', async () => {
  const h = createGatesHost();
  try {
    const spec = engineeringV2Spec({ taskId: 'gt-gate-exempt', riskLevel: 'medium' });
    const dispatched = await setupDispatchedV2(h, spec);
    assert.throws(() =>
      recordSpecGateExemption(h.db, h.config, { taskId: dispatched.taskId, operator: '  ', reason: 'r' }),
    );
    assert.throws(() =>
      recordSpecGateExemption(h.db, h.config, { taskId: dispatched.taskId, operator: 'op-1', reason: '' }),
    );
    const exemption = recordSpecGateExemption(h.db, h.config, {
      taskId: dispatched.taskId,
      operator: 'op-alice',
      reason: '试点窗口内豁免：规格评审延后补做',
    });
    assert.ok(exemption.exemptionId.startsWith('gox_'));
    assert.ok(exemption.exemptedAt.length > 0, '豁免三要素含时间');

    const row = h.db
      .prepare('SELECT gate, operator, reason FROM operator_exemptions WHERE exemption_id = ?')
      .get(exemption.exemptionId) as Record<string, unknown>;
    assert.equal(row['gate'], 'spec_review');
    assert.equal(row['operator'], 'op-alice');
    const events = taskEventsOf(h.db, dispatched.taskId, 'wf_operator_exemption');
    assert.equal(events.length, 1, '豁免与 P1.2 同事件流审计');
    assert.equal(events[0]?.['gate'], 'spec_review');

    const accepted = await makeClaimService(h).accept({
      taskId: dispatched.taskId,
      claimId: dispatched.claimId,
      tokenClaimId: dispatched.claimId,
      session: 'cap-exec-1',
    });
    assert.equal(accepted.status, 'ACTIVE', '豁免放行写权限切换');
    assert.equal(h.env.setWritableCalls.length, 1);
  } finally {
    h.dispose();
  }
});

test('recordSpecReview 校验：low/v1 拒、缺 reviewer/reportRef 拒、非 DECLARED（实现已开始）拒', async () => {
  const h = createGatesHost();
  try {
    const low = await setupDispatchedV2(h, engineeringV2Spec({ taskId: 'gt-gate-rec-low', riskLevel: 'low' }));
    expectGovThrow(() => recordSpecReview(h.db, h.config, {
          taskId: low.taskId,
          verdict: 'READY',
          reviewer: 'spec-rev-1',
          reportRef: 'r',
        }), 'E_REQUEST_INVALID', '不设工程规格门');
    const medium = await setupDispatchedV2(h, engineeringV2Spec({ taskId: 'gt-gate-rec-med', riskLevel: 'medium' }));
    assert.throws(() =>
      recordSpecReview(h.db, h.config, { taskId: medium.taskId, verdict: 'READY', reviewer: '', reportRef: 'r' }),
    );
    assert.throws(() =>
      recordSpecReview(h.db, h.config, { taskId: medium.taskId, verdict: 'READY', reviewer: 's', reportRef: ' ' }),
    );
    // 实现已开始（豁免放行 accept → ACTIVE）后规格评审不再受理：规格评审是实现前动作。
    recordSpecGateExemption(h.db, h.config, { taskId: medium.taskId, operator: 'op-1', reason: '豁免后已进入实现' });
    await makeClaimService(h).accept({
      taskId: medium.taskId,
      claimId: medium.claimId,
      tokenClaimId: medium.claimId,
      session: 'cap-exec-1',
    });
    assert.equal(taskStatusOf(h.db, medium.taskId), 'ACTIVE');
    expectGovThrow(() => recordSpecReview(h.db, h.config, {
          taskId: medium.taskId,
          verdict: 'READY',
          reviewer: 'spec-rev-1',
          reportRef: 'r',
        }), 'E_REQUEST_INVALID', 'DECLARED');
  } finally {
    h.dispose();
  }
});
