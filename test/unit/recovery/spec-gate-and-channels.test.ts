/**
 * recovery 恢复面单测（codex-loop iter1 必修批 P1.3-I / P2.3-I1 的兑现验证，iter2
 * 补两处修复）：
 * - P1.3-I：v2 resume/换发重派解析 executor 阶段通道（loadDeclaredSpecAny +
 *   resolveStageAgentLaunch）——dispatchReplacementClaim 与 resumePreparation 两处
 *   的 workerStart 都以 `claude --settings <绝对路径>` 启动，attempt 事件带通道回执；
 * - P2.3-I1：accept 等价路径钉规格门——mid-prepare 崩溃落在 claim↔accept 无门窗口
 *   时，confirm-done 收尾（finalizeResumedClaim 的 setWritable 之前）对 v2
 *   engineering medium/high 无 READY 结论即拒；操作员豁免（operator_exemptions）
 *   落记录后放行。
 * - iter2 #3：replaceExecutor 的通道解析前移到任何状态变更之前——settings 缺失
 *   在 FENCE 旧认领/撤销令牌之前被拒，修复后重试成功（不得死锁）；
 * - iter2 #4：adoptDiscoveredDispatch 的规格门前移到 claim_worker_start 计数之前
 *   ——NOT_READY 拒绝不消耗尝试计数，补豁免后重试收养成功。
 */
import fs from 'node:fs';
import path from 'node:path';
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { GovError } from '../../../src/domain/errors.ts';
import type { WorkerListReceipt, WorkerSettleReceipt, WorkerShowReceipt } from '../../../src/adapters/orca.ts';
import { declareTask } from '../../../src/services/tasks.ts';
import { createClaimService } from '../../../src/services/claims.ts';
import { createRecoveryService, type RecoveryService, type ResumeResult } from '../../../src/services/recovery.ts';
import { recordSpecGateExemption } from '../../../src/services/review-gates.ts';
import type { OrcaSettlementPort, OrcaFactsPort } from '../../../src/services/ports.ts';
import { createFakeHost, expectGovError, FakeJj, FakeOrca, type FakeHost } from '../claims/testing.ts';

// ---------------------------------------------------------------------------
// 假端口：claims 假件之上补结算/查明动词（gates.test.ts SettlementOrca 同型，
// workerList 可脚本化——claim-worker-start 无回执派工的发现面）。
// ---------------------------------------------------------------------------

class RecoveryOrca extends FakeOrca implements OrcaSettlementPort, OrcaFactsPort {
  readonly workerStopCalls: string[] = [];
  readonly workerReleaseCalls: string[] = [];
  /** workerList 返回的清单（按 taskId 过滤）；恢复查明面用。 */
  listedWorkers: Array<{ readonly dispatchId: string; readonly taskId: string; readonly state: string }> = [];

  private readonly settleReceipt = (dispatch: string): WorkerSettleReceipt => ({
    dispatchId: dispatch,
    state: 'settled',
    alreadySettled: true,
    processAction: 'none',
  });

  async workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.workerStopCalls.push(dispatch);
    return { ok: true, raw: this.settleReceipt(dispatch) };
  }

  async workerShow(dispatch: string): Promise<{ ok: true; raw: WorkerShowReceipt }> {
    return {
      ok: true,
      raw: { dispatch: { id: dispatch, taskId: '', status: 'stopped' }, worker: { dispatchId: dispatch, state: 'stopped' } },
    };
  }

  async workerAbandon(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    return { ok: true, raw: this.settleReceipt(dispatch) };
  }

  async workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.workerReleaseCalls.push(dispatch);
    return { ok: true, raw: this.settleReceipt(dispatch) };
  }

  async workerList(): Promise<{ ok: true; raw: WorkerListReceipt }> {
    return {
      ok: true,
      raw: {
        workers: this.listedWorkers.map((w) => ({
          dispatchId: w.dispatchId,
          taskId: w.taskId,
          state: w.state,
          workerState: w.state,
          dispatchStatus: w.state,
          agentTerminalHandle: null,
        })),
      } as unknown as WorkerListReceipt,
    };
  }

  async sendToDispatch(): Promise<{ ok: true; raw: unknown }> {
    throw new Error('本测试不应调用 sendToDispatch');
  }

  async runUse(): Promise<{ ok: true; raw: never }> {
    throw new Error('本测试不应调用 runUse');
  }

  async runCurrent(): Promise<{ ok: true; raw: never }> {
    throw new Error('本测试不应调用 runCurrent');
  }
}

/** workspaceAdd 可注入一次 E_TIMEOUT（UNCERTAIN 准备段）；workspaceList 可脚本化。 */
class ListableJj extends FakeJj {
  failNextAddUncertain: boolean = false;
  listed: Array<{ readonly name: string; readonly path: string }> = [];

  async workspaceAdd(input: { readonly name: string; readonly path: string; readonly rev?: string }): Promise<{ ok: true; name: string; path: string; opIds: string[] }> {
    if (this.failNextAddUncertain) {
      this.failNextAddUncertain = false;
      throw new GovError('E_TIMEOUT', '剧本注入的 workspace add 超时（结果不确定）');
    }
    return super.workspaceAdd(input);
  }

  async workspaceList(): Promise<{ ok: true; workspaces: Array<{ name: string; path: string }> }> {
    return { ok: true, workspaces: this.listed };
  }
}

interface Host {
  readonly host: FakeHost;
  readonly orca: RecoveryOrca;
  readonly jj: ListableJj;
  readonly channelsRoot: string;
  dispose(): void;
}

const hosts: Host[] = [];

function host(): Host {
  const base = createFakeHost({ stepTimeoutMs: 40 });
  const orca = new RecoveryOrca();
  const jj = new ListableJj();
  const h: Host = {
    host: base,
    orca,
    jj,
    channelsRoot: path.dirname(base.config.channels?.[0]?.settingsPath ?? '/tmp'),
    dispose: base.dispose,
  };
  hosts.push(h);
  return h;
}

after(async () => {
  for (const h of hosts) {
    h.dispose();
  }
});

/** v2 engineering 任务书（P1.3 executor 通道 + P2.3 riskLevel 分档）。 */
function v2EngSpec(taskId: string, riskLevel: 'low' | 'medium', executorChannel?: string): Record<string, unknown> {
  return {
    schemaVersion: 2,
    taskId,
    problem: '恢复面通道与规格门验证任务',
    inScope: ['src/a'],
    outOfScope: ['src/b'],
    nonGoals: ['不引入新框架'],
    workType: 'engineering',
    complexity: 'simple',
    riskLevel,
    stageChannels: executorChannel === undefined ? {} : { executor: executorChannel },
    ownedPaths: ['src/a'],
    repoId: 'demo',
    target: { kind: 'top-level', bookmark: 'main' },
    baseCommitId: '1'.repeat(40),
    acceptanceCriteria: [
      {
        type: 'command',
        criterionId: 'cmd-1',
        config: { command: ['pnpm', 'test'], cwd: 'review-workspace', expectedExit: 0 },
      },
    ],
    agentPolicy: { executor: 'opencode', reviewer: 'claude' },
    budget: { maxReviewRounds: 2, maxWallSeconds: 3_600, maxEvidenceBytes: 1_048_576 },
  };
}

function claimService(h: Host) {
  return createClaimService({
    db: h.host.db,
    config: h.host.config,
    orca: h.orca,
    jj: h.jj,
    env: h.host.env,
    trustProvision: h.host.trust.provision,
    stepTimeoutMs: h.host.deps.stepTimeoutMs,
  });
}

function recovery(h: Host): RecoveryService {
  return createRecoveryService({
    db: h.host.db,
    config: h.host.config,
    orca: h.orca,
    // jj/env 以窄假件直连（experiments-recovery 同款先例）：本套测试的恢复类别
    // 只触 workspaceList/workerStart/setWritable 面，merge/bookmark/suspend 动词
    // 结构性不可达。
    jj: h.jj as never,
    env: h.host.env as never,
    // 注入假信任预置：缺省会用 createDefaultTrustProvision 触宿主 ~/.claude.json，
    // 单测不得写宿主配置（claims 测试同款口径）。
    trustProvision: h.host.trust.provision,
    stepTimeoutMs: h.host.deps.stepTimeoutMs,
  });
}

function attemptEvents(db: DatabaseSync, taskId: string): Record<string, unknown>[] {
  return db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'claim_worker_start'")
    .all(taskId)
    .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
}

async function driveActive(h: Host, taskId: string, riskLevel: 'low' | 'medium', executorChannel?: string, exempt = false) {
  const spec = v2EngSpec(taskId, riskLevel, executorChannel);
  await declareTask({ db: h.host.db, config: h.host.config, orca: h.orca }, { spec, session: 'cap-decl' });
  if (exempt) {
    recordSpecGateExemption(h.host.db, h.host.config, { taskId, operator: 'op-1', reason: '恢复面测试豁免' });
  }
  const claim = await claimService(h).claim('cap-coord', { taskId });
  await claimService(h).accept({ taskId, claimId: claim.claimId, tokenClaimId: claim.claimId, session: 'cap-exec' });
  return claim;
}

// ---------------------------------------------------------------------------
// P1.3-I：v2 resume/换发重派带 executor 阶段通道
// ---------------------------------------------------------------------------

test('换发认领（replaceExecutor）：v2 executor 通道随重派启动，attempt 事件带通道回执', async () => {
  const h = host();
  const taskId = 'gt-rec-replace-chan';
  const claim = await driveActive(h, taskId, 'low', 'chan-a');
  const replaces = h.orca.workerStartCalls.length;
  const result = await recovery(h).replaceExecutor({ taskId, session: 'cap-op' });
  assert.equal(result.oldClaimId, claim.claimId);
  assert.notEqual(result.newClaimId, claim.claimId);
  const started = h.orca.workerStartCalls[replaces];
  assert.ok(started !== undefined, '换发应重派 worker');
  const settingsPath = h.host.config.channels?.[0]?.settingsPath;
  assert.ok(settingsPath !== undefined);
  assert.equal(started.agent, `claude --settings ${settingsPath}`, 'v2 换发重派不得丢 executor 通道');
  const attempts = attemptEvents(h.host.db, taskId);
  const replaced = attempts.find((a) => a['claimId'] === result.newClaimId);
  assert.equal(replaced?.['agent'], `claude --settings ${settingsPath}`);
  assert.equal(replaced?.['channelId'], 'chan-a');
  assert.equal(replaced?.['settingsPath'], settingsPath);
});

test('mid-prepare 续跑（claim-workspace）：v2 executor 通道随续跑 worker-start 启动', async () => {
  const h = host();
  const taskId = 'gt-rec-resume-chan';
  const spec = v2EngSpec(taskId, 'low', 'chan-a');
  await declareTask({ db: h.host.db, config: h.host.config, orca: h.orca }, { spec, session: 'cap-decl' });
  // workspace 段结果不确定：认领 UNCERTAIN、任务 DECLARED（mid-prepare 崩溃窗口）。
  h.jj.failNextAddUncertain = true;
  await expectGovError(claimService(h).claim('cap-coord', { taskId }), 'E_CLAIM_UNCERTAIN');
  const claimId = String(h.host.db.prepare('SELECT claim_id FROM claims WHERE task_id = ?').get(taskId)?.claim_id);
  assert.equal(String(h.host.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status), 'DECLARED');

  // 查明面：jj 清单里恰好一个任务前缀 workspace → DONE。listedWorkers 填一个
  // 任务名下派工（claim 无 dispatchId 时的发现面重列循环零命中会各睡 1s，与
  // 本测试断言无关）。
  const orcaTaskId = String(h.host.db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(taskId)?.orca_task_id);
  h.orca.listedWorkers = [{ dispatchId: `disp-known-${taskId}`, taskId: orcaTaskId, state: 'ready' }];
  const wsPath = path.join(h.host.config.repos[0]!.hostPath, '.gov-workspaces', `${taskId}-recovered`);
  h.jj.listed = [{ name: `gt-${taskId}-recovered`, path: wsPath }];

  const rec = recovery(h);
  const requestId = `claim:${claimId}:workspace`;
  const operationId = String(h.host.db.prepare('SELECT operation_id FROM operations WHERE request_id = ?').get(requestId)?.operation_id);
  const verified = await rec.operationResume({ operationId, action: 'verify-external', session: 'cap-op' }) as Extract<ResumeResult, { readonly action: 'verify-external' }>;
  assert.equal(verified.classification, 'EXTERNAL_DONE');
  const confirmed = await rec.operationResume({
    operationId,
    action: 'confirm-done',
    session: 'cap-op',
    verificationRef: verified.verificationId,
  });
  assert.ok(confirmed.action === 'confirm-done');

  const settingsPath = h.host.config.channels?.[0]?.settingsPath;
  const started = h.orca.workerStartCalls.at(-1);
  assert.equal(started?.agent, `claude --settings ${settingsPath}`, '续跑 worker-start 不得丢 executor 通道');
  assert.equal(
    String(h.host.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claimId)?.status),
    'ACTIVE',
  );
});

// ---------------------------------------------------------------------------
// P2.3-I1：accept 等价路径钉规格门
// ---------------------------------------------------------------------------

/** 铺 v2 medium 任务到 worker-start UNCERTAIN（claim↔accept 无门窗口）。 */
async function hangAtWorkerStart(h: Host, taskId: string): Promise<string> {
  const spec = v2EngSpec(taskId, 'medium');
  await declareTask({ db: h.host.db, config: h.host.config, orca: h.orca }, { spec, session: 'cap-decl' });
  h.orca.script.push({ kind: 'hang' });
  await expectGovError(claimService(h).claim('cap-coord', { taskId }), 'E_CLAIM_UNCERTAIN');
  const claimId = String(h.host.db.prepare('SELECT claim_id FROM claims WHERE task_id = ?').get(taskId)?.claim_id);
  const orcaTaskId = String(h.host.db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(taskId)?.orca_task_id);
  // 查明面：无回执派工按清单发现孤儿（恰一个未人账）→ DONE，可 confirm 收养。
  h.orca.listedWorkers = [{ dispatchId: `disp-orphan-${taskId}`, taskId: orcaTaskId, state: 'ready' }];
  return claimId;
}

test('accept 等价路径无 READY 结论被拒：confirm-done 收尾被规格门拦（不得切可写）', async () => {
  const h = host();
  const taskId = 'gt-rec-gate-medium';
  const claimId = await hangAtWorkerStart(h, taskId);
  const rec = recovery(h);
  const requestId = `claim:${claimId}:worker-start`;
  const operationId = String(h.host.db.prepare('SELECT operation_id FROM operations WHERE request_id = ?').get(requestId)?.operation_id);
  const verified = await rec.operationResume({ operationId, action: 'verify-external', session: 'cap-op' }) as Extract<ResumeResult, { readonly action: 'verify-external' }>;
  assert.equal(verified.classification, 'EXTERNAL_DONE');

  await expectGovError(
    rec.operationResume({ operationId, action: 'confirm-done', session: 'cap-op', verificationRef: verified.verificationId }),
    'E_REQUEST_INVALID',
    'NOT_READY',
  );
  // 门在 setWritable 之前：认领保持 UNCERTAIN、任务保持 DECLARED、无写权限切换。
  assert.equal(String(h.host.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claimId)?.status), 'UNCERTAIN');
  assert.equal(String(h.host.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status), 'DECLARED');
  assert.equal(h.host.env.setWritableCalls.length, 0, '等价 accept 未切写权限');
});

test('操作员豁免落记录后放行：confirm-done 等价收尾完成（ACTIVE + 切可写）', async () => {
  const h = host();
  const taskId = 'gt-rec-gate-exempt';
  const claimId = await hangAtWorkerStart(h, taskId);
  const rec = recovery(h);
  const requestId = `claim:${claimId}:worker-start`;
  const operationId = String(h.host.db.prepare('SELECT operation_id FROM operations WHERE request_id = ?').get(requestId)?.operation_id);
  const verified = await rec.operationResume({ operationId, action: 'verify-external', session: 'cap-op' }) as Extract<ResumeResult, { readonly action: 'verify-external' }>;

  // 三要素豁免走既有操作员 API（operator_exemptions 落记录），恢复面只消费该事实。
  const exemption = recordSpecGateExemption(h.host.db, h.host.config, {
    taskId,
    operator: 'op-1',
    reason: '规格评审排期冲突，操作员裁定先行实现',
  });
  assert.ok(exemption.exemptionId.length > 0);
  const rows = h.host.db
    .prepare('SELECT COUNT(*) AS c FROM operator_exemptions WHERE task_id = ? AND gate = ?')
    .get(taskId, 'spec_review');
  assert.equal(Number(rows?.c), 1, '豁免记录落 operator_exemptions');

  const confirmed = await rec.operationResume({
    operationId,
    action: 'confirm-done',
    session: 'cap-op',
    verificationRef: verified.verificationId,
  });
  assert.ok(confirmed.action === 'confirm-done');
  assert.ok(h.host.env.setWritableCalls.length >= 1, '豁免后等价 accept 切可写');
  assert.equal(String(h.host.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claimId)?.status), 'ACTIVE');
  assert.equal(String(h.host.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status), 'ACTIVE');
});

// ---------------------------------------------------------------------------
// codex-loop iter2 #3：换发通道解析前移（FENCE 之前 fail-fast）
// ---------------------------------------------------------------------------

test('换发 fail-fast：settings 缺失在 FENCE/撤销令牌之前被拒，修复后重试成功（codex-loop iter2）', async () => {
  const h = host();
  const taskId = 'gt-rec-replace-failfast';
  const claim = await driveActive(h, taskId, 'low', 'chan-a');
  const settingsPath = h.host.config.channels?.[0]?.settingsPath;
  assert.ok(settingsPath !== undefined);

  // 配置与声明之间 settings 文件被移除（resolveChannel 派发时点校验的既有场景）。
  fs.rmSync(settingsPath);
  await expectGovError(recovery(h).replaceExecutor({ taskId, session: 'cap-op' }), 'E_CHANNEL_NOT_CONFIGURED');
  // 旧认领未被 FENCE、令牌未撤销、current_claim_id 未动——iter1 下此时旧认领已
  // FENCED 而新认领未建，修复 settings 后重试被认领状态门 E_RECOVERY_STATE_INVALID
  // 拒（流程死锁）。
  assert.equal(
    String(h.host.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claim.claimId)?.status),
    'ACTIVE',
    '拒绝时认领状态未变',
  );
  assert.equal(
    String(h.host.db.prepare('SELECT current_claim_id FROM tasks WHERE task_id = ?').get(taskId)?.current_claim_id),
    claim.claimId,
    'current_claim_id 未动',
  );
  const revoked = h.host.db
    .prepare('SELECT COUNT(*) AS c FROM capabilities WHERE claim_id = ? AND revoked_at IS NOT NULL')
    .get(claim.claimId);
  assert.equal(Number(revoked?.c ?? 0), 0, '令牌未被撤销');

  // 修复 settings 后重试成功：新认领建立，旧认领此时才 FENCED。
  fs.writeFileSync(settingsPath, '{}\n');
  const result = await recovery(h).replaceExecutor({ taskId, session: 'cap-op' });
  assert.notEqual(result.newClaimId, claim.claimId);
  assert.equal(String(h.host.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(result.newClaimId)?.status), 'ACTIVE');
  assert.equal(String(h.host.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claim.claimId)?.status), 'FENCED');
});

// ---------------------------------------------------------------------------
// codex-loop iter2 #4：收养规格门前移（NOT_READY 不消耗尝试计数）
// ---------------------------------------------------------------------------

test('收养幂等：NOT_READY 拒绝不消耗 claim_worker_start 计数，补豁免后重试成功（codex-loop iter2）', async () => {
  const h = host();
  const taskId = 'gt-rec-adopt-idem';
  const claimId = await hangAtWorkerStart(h, taskId);
  // 初次 claim 尝试已记 1 次 claim_worker_start（brief 复现的原计数 1）。
  assert.equal(attemptEvents(h.host.db, taskId).length, 1);

  const rec = recovery(h);
  const requestId = `claim:${claimId}:worker-start`;
  const operationId = String(h.host.db.prepare('SELECT operation_id FROM operations WHERE request_id = ?').get(requestId)?.operation_id);
  const verified = await rec.operationResume({ operationId, action: 'verify-external', session: 'cap-op' }) as Extract<ResumeResult, { readonly action: 'verify-external' }>;
  assert.equal(verified.classification, 'EXTERNAL_DONE');

  // 两次 NOT_READY 拒绝均不追加计数（iter1 下每次拒绝 +1：1→2→3 触及上限 3）。
  for (let i = 1; i <= 2; i++) {
    await expectGovError(
      rec.operationResume({ operationId, action: 'confirm-done', session: 'cap-op', verificationRef: verified.verificationId }),
      'E_REQUEST_INVALID',
      'NOT_READY',
    );
    assert.equal(attemptEvents(h.host.db, taskId).length, 1, `第 ${i} 次 NOT_READY 拒绝后计数仍为 1`);
    assert.equal(String(h.host.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claimId)?.status), 'UNCERTAIN');
  }

  // 补豁免后重试成功：收养完成恰好追加一次 adopted 计数、认领 ACTIVE（iter1 下
  // 此处 E_CLAIM_RETRY_EXHAUSTED，认领滞留 UNCERTAIN）。
  recordSpecGateExemption(h.host.db, h.host.config, {
    taskId,
    operator: 'op-1',
    reason: '规格评审排期冲突，操作员裁定收养续跑',
  });
  const confirmed = await rec.operationResume({
    operationId,
    action: 'confirm-done',
    session: 'cap-op',
    verificationRef: verified.verificationId,
  });
  assert.ok(confirmed.action === 'confirm-done');
  assert.equal(attemptEvents(h.host.db, taskId).length, 2, '收养恰好追加一次计数');
  assert.equal(String(h.host.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claimId)?.status), 'ACTIVE');
  assert.equal(String(h.host.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status), 'ACTIVE');
});
