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
 * - 任务书角色配置：换发认领与 mid-prepare 续跑两处重派把执行者的模型和强度交给
 *   workerStart，attempt 事件记下三者；agent 不在已安装名单、名单查询失败或挂起时，
 *   在 FENCE 旧认领、修复工作区行之前被拒；等待名单期间任务被取消时不续跑、不换发；
 *   等待期间另一路处置了同一个操作、执行者提交了、另一路换发做完了，也都停下；
 *   任务还在 DECLARED 时换发会再查一次名单，第二次失败停在什么状态、怎么恢复。
 */
import fs from 'node:fs';
import path from 'node:path';
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { GovError } from '../../../src/domain/errors.ts';
import {
  OrcaAdapterError,
  type WorkerListReceipt,
  type WorkerSettleReceipt,
  type WorkerShowReceipt,
} from '../../../src/adapters/orca.ts';
import { declareTask } from '../../../src/services/tasks.ts';
import { createClaimService } from '../../../src/services/claims.ts';
import { createRecoveryService, RECOVERY_EVENT_TYPES, type RecoveryService, type ResumeResult } from '../../../src/services/recovery.ts';
import { applyTaskTransition } from '../../../src/state/task-machine.ts';
import { recordSpecGateExemption } from '../../../src/services/review-gates.ts';
import { isUncertainOutcome, type OrcaSettlementPort, type OrcaFactsPort } from '../../../src/services/ports.ts';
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

/** stepTimeoutMs 缺省 40ms；需要让请求在名单查询上停过这个时长的用例自己放宽。 */
function host(stepTimeoutMs = 40): Host {
  const base = createFakeHost({ stepTimeoutMs });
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

// ---------------------------------------------------------------------------
// 任务书角色配置：换发认领与 mid-prepare 续跑两处重派
// ---------------------------------------------------------------------------

const ALL_INSTALLED = ['claude', 'codex', 'opencode', 'omp'];

/** 把 v2 engineering 任务书的执行者换成指定写法；传 undefined 表示任务书里不写 agentPolicy。 */
function withExecutorRole(
  spec: Record<string, unknown>,
  executor: Record<string, unknown> | string | undefined,
): Record<string, unknown> {
  if (executor === undefined) {
    const absent = { ...spec };
    delete absent['agentPolicy'];
    return absent;
  }
  return { ...spec, agentPolicy: { ...(spec['agentPolicy'] as Record<string, unknown>), executor } };
}

/** 铺到 ACTIVE，执行者的写法由调用方指定。返回旧认领号。 */
async function driveActiveWithExecutor(
  h: Host,
  taskId: string,
  executor: Record<string, unknown> | string | undefined,
): Promise<string> {
  await declareTask(
    { db: h.host.db, config: h.host.config, orca: h.orca },
    { spec: withExecutorRole(v2EngSpec(taskId, 'low'), executor), session: 'cap-decl' },
  );
  const claim = await claimService(h).claim('cap-coord', { taskId });
  await claimService(h).accept({ taskId, claimId: claim.claimId, tokenClaimId: claim.claimId, session: 'cap-exec' });
  return claim.claimId;
}

function claimStatus(h: Host, claimId: string): string {
  return String(h.host.db.prepare('SELECT status FROM claims WHERE claim_id = ?').get(claimId)?.status);
}

function taskStatusOf(h: Host, taskId: string): string {
  return String(h.host.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId)?.status);
}

function currentClaimId(h: Host, taskId: string): string {
  return String(h.host.db.prepare('SELECT current_claim_id FROM tasks WHERE task_id = ?').get(taskId)?.current_claim_id);
}

function revokedCapabilities(h: Host, claimId: string): number {
  return Number(
    h.host.db.prepare('SELECT COUNT(*) AS c FROM capabilities WHERE claim_id = ? AND revoked_at IS NOT NULL').get(claimId)?.c ?? 0,
  );
}

/** 造一个可以由测试放行的门闩，让请求停在安装名单查询上。 */
function installedQueryGate(): { readonly promise: Promise<void>; readonly release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  return { promise, release };
}

/** 换发认领被拒后应当成立的事实：旧认领、令牌、派工都没动，也没有新派工。 */
function assertReplaceRejectedBeforeAnyChange(h: Host, taskId: string, oldClaimId: string, startsBefore: number): void {
  assert.equal(claimStatus(h, oldClaimId), 'ACTIVE', '拒绝时旧认领状态未变');
  assert.equal(currentClaimId(h, taskId), oldClaimId, 'current_claim_id 未动');
  assert.equal(revokedCapabilities(h, oldClaimId), 0, '令牌未被撤销');
  assert.deepEqual(h.orca.workerStopCalls, [], '旧派工未被停掉');
  assert.deepEqual(h.orca.workerReleaseCalls, [], '旧派工未被释放');
  assert.equal(h.orca.workerStartCalls.length, startsBefore, '没有新的派工');
  assert.equal(attemptEvents(h.host.db, taskId).length, 1, '不消耗启动尝试次数');
  assert.equal(taskStatusOf(h, taskId), 'ACTIVE', '任务状态未变');
}

/**
 * 铺 v2 low 任务到 workspace 段 UNCERTAIN（mid-prepare 崩溃窗口），完成一次查明，
 * 返回 confirm-done 所需的引用。认领保持 UNCERTAIN、任务 DECLARED。
 */
async function hangAtWorkspaceStep(h: Host, taskId: string): Promise<{
  readonly claimId: string;
  readonly rec: RecoveryService;
  readonly operationId: string;
  readonly verificationId: string;
}> {
  const claimId = String(h.host.db.prepare('SELECT claim_id FROM claims WHERE task_id = ?').get(taskId)?.claim_id);
  assert.equal(claimStatus(h, claimId), 'UNCERTAIN');
  // 查明面：jj 清单里恰好一个任务前缀 workspace、任务名下恰一个派工 → DONE。
  const orcaTaskId = String(h.host.db.prepare('SELECT orca_task_id FROM tasks WHERE task_id = ?').get(taskId)?.orca_task_id);
  h.orca.listedWorkers = [{ dispatchId: `disp-known-${taskId}`, taskId: orcaTaskId, state: 'ready' }];
  h.jj.listed = [
    { name: `gt-${taskId}-recovered`, path: path.join(h.host.config.repos[0]!.hostPath, '.gov-workspaces', `${taskId}-recovered`) },
  ];
  const rec = recovery(h);
  const operationId = String(
    h.host.db.prepare('SELECT operation_id FROM operations WHERE request_id = ?').get(`claim:${claimId}:workspace`)?.operation_id,
  );
  const verified = await rec.operationResume({ operationId, action: 'verify-external', session: 'cap-op' }) as Extract<
    ResumeResult,
    { readonly action: 'verify-external' }
  >;
  assert.equal(verified.classification, 'EXTERNAL_DONE');
  return { claimId, rec, operationId, verificationId: verified.verificationId };
}

/** 登记、认领到 workspace 段 UNCERTAIN，再查明。executor 是执行者的写法。 */
async function parkAtWorkspaceStep(
  h: Host,
  taskId: string,
  executor: Record<string, unknown> | string | undefined = 'opencode',
): Promise<Awaited<ReturnType<typeof hangAtWorkspaceStep>>> {
  await declareTask(
    { db: h.host.db, config: h.host.config, orca: h.orca },
    { spec: withExecutorRole(v2EngSpec(taskId, 'low'), executor), session: 'cap-decl' },
  );
  h.jj.failNextAddUncertain = true;
  await expectGovError(claimService(h).claim('cap-coord', { taskId }), 'E_CLAIM_UNCERTAIN');
  return hangAtWorkspaceStep(h, taskId);
}

/** 续跑被拒后应当成立的事实：没有新建任何资源，认领保持 UNCERTAIN，操作仍可恢复。 */
function assertResumeRejectedBeforeAnyResource(h: Host, taskId: string, claimId: string, operationId: string): void {
  assert.equal(Number(h.host.db.prepare('SELECT COUNT(*) AS c FROM workspaces').get()?.c), 0, '未写入工作区行');
  assert.equal(h.host.env.createCalls.length, 0, '未建容器');
  assert.equal(h.host.trust.provisionCalls.length, 0, '未预置信任');
  assert.equal(h.orca.workerStartCalls.length, 0, '未启动 worker');
  assert.equal(attemptEvents(h.host.db, taskId).length, 0, '不消耗启动尝试次数');
  assert.equal(claimStatus(h, claimId), 'UNCERTAIN', '认领保持 UNCERTAIN');
  assert.equal(taskStatusOf(h, taskId), 'DECLARED');
  assert.equal(
    String(h.host.db.prepare('SELECT status FROM operations WHERE operation_id = ?').get(operationId)?.status),
    'UNCERTAIN',
    '操作保持可恢复',
  );
}

// -- 换发认领（replaceExecutor） ------------------------------------------------

test('换发认领：执行者对象带的模型和强度随重派交给 workerStart，attempt 事件记下三者', async () => {
  const h = host();
  const taskId = 'gt-rec-replace-role';
  const oldClaimId = await driveActiveWithExecutor(h, taskId, { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4', effort: 'max' });
  const result = await recovery(h).replaceExecutor({ taskId, session: 'cap-op' });
  assert.notEqual(result.newClaimId, oldClaimId);
  const started = h.orca.workerStartCalls.at(-1);
  assert.ok(started !== undefined, '换发应重派 worker');
  assert.deepEqual(started, {
    task: started.task,
    worktree: started.worktree,
    agent: 'omp',
    model: 'zhipu-coding-plan/glm-5.4',
    effort: 'max',
    retryOf: result.retryOf,
  });
  const replaced = attemptEvents(h.host.db, taskId).find((a) => a['claimId'] === result.newClaimId);
  assert.equal(replaced?.['agent'], 'omp');
  assert.equal(replaced?.['model'], 'zhipu-coding-plan/glm-5.4');
  assert.equal(replaced?.['effort'], 'max');
  assert.equal(replaced?.['retryOf'], result.retryOf);
});

test('换发认领：只给 model 不给 effort 时只透传 model', async () => {
  const h = host();
  const taskId = 'gt-rec-replace-model-only';
  await driveActiveWithExecutor(h, taskId, { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4' });
  await recovery(h).replaceExecutor({ taskId, session: 'cap-op' });
  const started = h.orca.workerStartCalls.at(-1);
  assert.equal(started?.model, 'zhipu-coding-plan/glm-5.4');
  assert.equal(Object.hasOwn(started ?? {}, 'effort'), false);
  const last = attemptEvents(h.host.db, taskId).at(-1);
  assert.equal(last?.['model'], 'zhipu-coding-plan/glm-5.4');
  assert.equal(Object.hasOwn(last ?? {}, 'effort'), false);
});

test('换发认领：不写执行者时按默认值 omp 重派；旧写法的入参和回执里没有 model/effort 键', async () => {
  const h = host();
  const taskId = 'gt-rec-replace-default';
  const oldClaimId = await driveActiveWithExecutor(h, taskId, undefined);
  const result = await recovery(h).replaceExecutor({ taskId, session: 'cap-op' });
  assert.notEqual(result.newClaimId, oldClaimId);
  assert.deepEqual(Object.keys(h.orca.workerStartCalls.at(-1) ?? {}).sort(), ['agent', 'retryOf', 'task', 'worktree']);
  assert.equal(h.orca.workerStartCalls.at(-1)?.agent, 'omp');
  assert.equal(Object.hasOwn(attemptEvents(h.host.db, taskId).at(-1) ?? {}, 'model'), false);
});

test('换发认领：旧写法（字符串 opencode）重派时不带 model、effort 键', async () => {
  const h = host();
  const taskId = 'gt-rec-replace-legacy';
  await driveActiveWithExecutor(h, taskId, 'opencode');
  const result = await recovery(h).replaceExecutor({ taskId, session: 'cap-op' });
  const started = h.orca.workerStartCalls.at(-1);
  assert.ok(started !== undefined, '换发应重派 worker');
  assert.deepEqual(started, { task: started.task, worktree: started.worktree, agent: 'opencode', retryOf: result.retryOf });
  const replaced = attemptEvents(h.host.db, taskId).find((a) => a['claimId'] === result.newClaimId);
  assert.deepEqual(replaced, {
    claimId: result.newClaimId,
    attempt: 2,
    agent: 'opencode',
    dispatchId: result.newDispatchId,
    state: 'ready',
    failedStage: null,
    retryOf: result.retryOf,
  });
});

test('换发认领：执行者 agent 不在已安装名单 → 在 FENCE 旧认领、撤销令牌之前被拒；装上后重试成功', async () => {
  const h = host();
  const taskId = 'gt-rec-replace-noinstall';
  const oldClaimId = await driveActiveWithExecutor(h, taskId, { agent: 'omp', model: 'm', effort: 'max' });
  const startsBefore = h.orca.workerStartCalls.length;

  h.orca.agentCatalog.installedAgents = ['claude', 'codex', 'opencode'];
  await expectGovError(recovery(h).replaceExecutor({ taskId, session: 'cap-op' }), 'E_AGENT_NOT_INSTALLED', '拒绝启动: omp');
  assertReplaceRejectedBeforeAnyChange(h, taskId, oldClaimId, startsBefore);

  h.orca.agentCatalog.installedAgents = [...ALL_INSTALLED];
  const result = await recovery(h).replaceExecutor({ taskId, session: 'cap-op' });
  assert.notEqual(result.newClaimId, oldClaimId);
  assert.equal(claimStatus(h, result.newClaimId), 'ACTIVE');
  assert.equal(claimStatus(h, oldClaimId), 'FENCED');
});

test('换发认领：名单查询失败或挂起 → 同样在 FENCE 旧认领之前被拒，旧认领、令牌、派工都没动', async () => {
  const broken = host();
  const brokenTask = 'gt-rec-replace-orca-down';
  const brokenClaim = await driveActiveWithExecutor(broken, brokenTask, 'opencode');
  const brokenStarts = broken.orca.workerStartCalls.length;
  broken.orca.agentCatalog.error = new OrcaAdapterError('E_ORCA_RUNTIME_DOWN', 'Orca runtime 未就绪', { verb: 'status' });
  await expectGovError(recovery(broken).replaceExecutor({ taskId: brokenTask, session: 'cap-op' }), 'E_ORCA_RUNTIME_DOWN');
  assertReplaceRejectedBeforeAnyChange(broken, brokenTask, brokenClaim, brokenStarts);

  const hung = host();
  const hungTask = 'gt-rec-replace-hang';
  const hungClaim = await driveActiveWithExecutor(hung, hungTask, 'opencode');
  const hungStarts = hung.orca.workerStartCalls.length;
  hung.orca.agentCatalog.hang = true;
  const err = await expectGovError(
    recovery(hung).replaceExecutor({ taskId: hungTask, session: 'cap-op' }),
    'E_ORCA_CALL_FAILED',
    '安装名单查询超时',
  );
  assert.equal(isUncertainOutcome(err), false, '查询只读，超时不算结果不确定');
  assertReplaceRejectedBeforeAnyChange(hung, hungTask, hungClaim, hungStarts);
});

test('换发认领：等待安装名单期间任务被取消 → 被拒，旧认领、令牌、派工都没动', async () => {
  const h = host();
  const taskId = 'gt-rec-replace-cancelled';
  const oldClaimId = await driveActiveWithExecutor(h, taskId, 'opencode');
  const startsBefore = h.orca.workerStartCalls.length;
  const gate = installedQueryGate();
  h.orca.agentCatalog.gate = gate.promise;

  const pending = recovery(h).replaceExecutor({ taskId, session: 'cap-op' });
  assert.deepEqual(h.orca.workerStopCalls, [], '名单查询排在结算旧派工之前');
  h.host.db.prepare("UPDATE tasks SET status = 'CANCELLED' WHERE task_id = ?").run(taskId);
  gate.release();

  await expectGovError(pending, 'E_RECOVERY_STATE_INVALID', 'CANCELLED');
  assert.equal(claimStatus(h, oldClaimId), 'ACTIVE', '旧认领未被 FENCE');
  assert.equal(currentClaimId(h, taskId), oldClaimId, 'current_claim_id 未动');
  assert.equal(revokedCapabilities(h, oldClaimId), 0, '令牌未被撤销');
  assert.equal(h.orca.workerStartCalls.length, startsBefore, '没有新的派工');
});

test('换发认领（任务还在 DECLARED）：后面 claim 里的第二次名单查询失败 → 任务停在 DECLARED、旧认领已 FENCED；直接 claim 可以恢复', async () => {
  const h = host();
  const taskId = 'gt-rec-replace-declared-second-query';
  await declareTask({ db: h.host.db, config: h.host.config, orca: h.orca }, { spec: v2EngSpec(taskId, 'low'), session: 'cap-decl' });
  // accept 切写权限结果不确定：认领 UNCERTAIN 且带派工号，current_claim_id 已写入，任务
  // 停在 DECLARED。这是 DECLARED 分支走得通的状态：只有 ACTIVE 和 UNCERTAIN 的认领能被
  // FENCE，而准备阶段的不确定发生在 current_claim_id 写入之前。
  const first = await claimService(h).claim('cap-coord', { taskId });
  const oldDispatchId = String(h.host.db.prepare('SELECT dispatch_id FROM claims WHERE claim_id = ?').get(first.claimId)?.dispatch_id);
  h.host.env.failSetWritable = new GovError('E_TIMEOUT', '切写权限结果不确定');
  await expectGovError(
    claimService(h).accept({ taskId, claimId: first.claimId, tokenClaimId: first.claimId, session: 'cap-exec' }),
    'E_CLAIM_UNCERTAIN',
  );
  const oldClaimId = first.claimId;
  assert.equal(claimStatus(h, oldClaimId), 'UNCERTAIN');
  assert.equal(currentClaimId(h, taskId), oldClaimId);
  assert.equal(taskStatusOf(h, taskId), 'DECLARED');

  // 前置检查是第 N 次查询，claim 里的是第 N+1 次；只让第 N+1 次失败。
  h.orca.agentCatalog.error = new GovError('E_ORCA_CALL_FAILED', '安装名单查询超时(agent installed, 40ms)，没有启动任何 worker');
  h.orca.agentCatalog.errorOnCall = h.orca.agentCatalog.calls + 2;
  await expectGovError(recovery(h).replaceExecutor({ taskId, session: 'cap-op' }), 'E_ORCA_CALL_FAILED', '安装名单查询超时');

  // 停成的样子：任务 DECLARED，current_claim_id 仍指向已 FENCE 的旧认领，没有新认领，没有新派工。
  assert.equal(taskStatusOf(h, taskId), 'DECLARED');
  assert.equal(currentClaimId(h, taskId), oldClaimId, 'current_claim_id 仍指向旧认领');
  assert.equal(claimStatus(h, oldClaimId), 'FENCED');
  assert.equal(Number(h.host.db.prepare('SELECT COUNT(*) AS c FROM claims WHERE task_id = ?').get(taskId)?.c), 1, '没有新认领');
  assert.equal(h.orca.workerStartCalls.length, 1, '没有新派工');

  // 评审第二轮之后，这种状态也可以再调用一次 replace-executor：入口按「当前认领已隔离、名下
  // 没有活着的认领」放行，不再被认领状态检查拒绝。这里让嵌套认领里的第二次名单查询再失败
  // 一次，确认它走到那一步才失败，停成的样子没有变。经 replace-executor 恢复的用例在
  // command-route.test.ts 里；这里恢复仍走下面直接 claim 的那条路。
  h.orca.agentCatalog.errorOnCall = h.orca.agentCatalog.calls + 2;
  await expectGovError(recovery(h).replaceExecutor({ taskId, session: 'cap-op' }), 'E_ORCA_CALL_FAILED', '安装名单查询超时');
  assert.equal(taskStatusOf(h, taskId), 'DECLARED');
  assert.equal(claimStatus(h, oldClaimId), 'FENCED');
  assert.equal(Number(h.host.db.prepare('SELECT COUNT(*) AS c FROM claims WHERE task_id = ?').get(taskId)?.c), 1, '没有新认领');
  assert.equal(h.orca.workerStartCalls.length, 1, '没有新派工');

  // 恢复办法：协调会话直接再调用 claim（带原来的 retryOf）。FENCED 的认领不算存活
  // 认领，claim 不受影响。
  h.orca.agentCatalog.error = null;
  h.orca.agentCatalog.errorOnCall = null;
  const recovered = await claimService(h).claim('cap-coord', { taskId, retryOf: oldDispatchId });
  assert.equal(recovered.status, 'DISPATCHED');
  assert.notEqual(recovered.claimId, oldClaimId);
  assert.equal(currentClaimId(h, taskId), recovered.claimId);
  assert.equal(h.orca.workerStartCalls.length, 2, '恢复后只多启动了一个 worker');
  assert.equal(h.orca.workerStartCalls.at(-1)?.retryOf, oldDispatchId);
});

// -- mid-prepare 续跑（resumePreparation） --------------------------------------

test('mid-prepare 续跑：执行者对象带的模型和强度随续跑的 worker-start 交给 Orca，attempt 事件记下三者', async () => {
  const h = host();
  const taskId = 'gt-rec-resume-role';
  const { claimId, rec, operationId, verificationId } = await parkAtWorkspaceStep(h, taskId, {
    agent: 'omp',
    model: 'zhipu-coding-plan/glm-5.4',
    effort: 'max',
  });

  const confirmed = await rec.operationResume({ operationId, action: 'confirm-done', session: 'cap-op', verificationRef: verificationId });
  assert.ok(confirmed.action === 'confirm-done');
  assert.deepEqual(Object.keys(h.orca.workerStartCalls.at(-1) ?? {}).sort(), ['agent', 'effort', 'model', 'task', 'worktree']);
  assert.equal(h.orca.workerStartCalls.at(-1)?.agent, 'omp');
  assert.equal(h.orca.workerStartCalls.at(-1)?.model, 'zhipu-coding-plan/glm-5.4');
  assert.equal(h.orca.workerStartCalls.at(-1)?.effort, 'max');
  const last = attemptEvents(h.host.db, taskId).at(-1);
  assert.deepEqual(
    last === undefined ? undefined : { agent: last['agent'], model: last['model'], effort: last['effort'], state: last['state'] },
    { agent: 'omp', model: 'zhipu-coding-plan/glm-5.4', effort: 'max', state: 'ready' },
  );
  assert.equal(claimStatus(h, claimId), 'ACTIVE');
});

test('mid-prepare 续跑：旧写法（字符串 opencode）的入参和回执里没有 model/effort 键', async () => {
  const h = host();
  const taskId = 'gt-rec-resume-legacy';
  const { claimId, rec, operationId, verificationId } = await parkAtWorkspaceStep(h, taskId, 'opencode');
  const confirmed = await rec.operationResume({ operationId, action: 'confirm-done', session: 'cap-op', verificationRef: verificationId });
  assert.ok(confirmed.action === 'confirm-done');
  assert.deepEqual(Object.keys(h.orca.workerStartCalls.at(-1) ?? {}).sort(), ['agent', 'task', 'worktree']);
  assert.equal(h.orca.workerStartCalls.at(-1)?.agent, 'opencode');
  assert.equal(Object.hasOwn(attemptEvents(h.host.db, taskId).at(-1) ?? {}, 'model'), false);
  assert.equal(claimStatus(h, claimId), 'ACTIVE');
});

test('mid-prepare 续跑：执行者 agent 不在已安装名单 → 续跑被拒，不建环境、不预置信任、不启动 worker；装上后重试成功', async () => {
  const h = host();
  const taskId = 'gt-rec-resume-noinstall';
  const { claimId, rec, operationId, verificationId } = await parkAtWorkspaceStep(h, taskId);

  h.orca.agentCatalog.installedAgents = ['claude', 'codex', 'omp'];
  await expectGovError(
    rec.operationResume({ operationId, action: 'confirm-done', session: 'cap-op', verificationRef: verificationId }),
    'E_AGENT_NOT_INSTALLED',
    '拒绝启动: opencode',
  );
  assertResumeRejectedBeforeAnyResource(h, taskId, claimId, operationId);

  h.orca.agentCatalog.installedAgents = [...ALL_INSTALLED];
  const confirmed = await rec.operationResume({ operationId, action: 'confirm-done', session: 'cap-op', verificationRef: verificationId });
  assert.ok(confirmed.action === 'confirm-done');
  assert.equal(claimStatus(h, claimId), 'ACTIVE');
});

test('mid-prepare 续跑：名单查询失败或挂起 → 同样被拒，认领保持 UNCERTAIN，操作仍可恢复', async () => {
  const broken = host();
  const brokenTask = 'gt-rec-resume-orca-down';
  const brokenPark = await parkAtWorkspaceStep(broken, brokenTask);
  broken.orca.agentCatalog.error = new OrcaAdapterError('E_ORCA_RUNTIME_DOWN', 'Orca runtime 未就绪', { verb: 'status' });
  await expectGovError(
    brokenPark.rec.operationResume({ operationId: brokenPark.operationId, action: 'confirm-done', session: 'cap-op', verificationRef: brokenPark.verificationId }),
    'E_ORCA_RUNTIME_DOWN',
  );
  assertResumeRejectedBeforeAnyResource(broken, brokenTask, brokenPark.claimId, brokenPark.operationId);

  const hung = host();
  const hungTask = 'gt-rec-resume-hang';
  const hungPark = await parkAtWorkspaceStep(hung, hungTask);
  hung.orca.agentCatalog.hang = true;
  const err = await expectGovError(
    hungPark.rec.operationResume({ operationId: hungPark.operationId, action: 'confirm-done', session: 'cap-op', verificationRef: hungPark.verificationId }),
    'E_ORCA_CALL_FAILED',
    '安装名单查询超时',
  );
  assert.equal(isUncertainOutcome(err), false, '查询只读，超时不算结果不确定');
  assertResumeRejectedBeforeAnyResource(hung, hungTask, hungPark.claimId, hungPark.operationId);
});

test('mid-prepare 续跑：等待安装名单期间任务被取消 → 不续跑，不建环境、不预置信任、不启动 worker', async () => {
  const h = host();
  const taskId = 'gt-rec-resume-cancelled';
  const { claimId, rec, operationId, verificationId } = await parkAtWorkspaceStep(h, taskId);
  const gate = installedQueryGate();
  h.orca.agentCatalog.gate = gate.promise;

  const pending = rec.operationResume({ operationId, action: 'confirm-done', session: 'cap-op', verificationRef: verificationId });
  assert.equal(Number(h.host.db.prepare('SELECT COUNT(*) AS c FROM workspaces').get()?.c), 0, '名单查询排在修复工作区行之前');
  h.host.db.prepare("UPDATE tasks SET status = 'CANCELLED' WHERE task_id = ?").run(taskId);
  gate.release();

  await expectGovError(pending, 'E_RECOVERY_STATE_INVALID', 'CANCELLED');
  assert.equal(h.host.env.createCalls.length, 0, '未建容器');
  assert.equal(h.host.trust.provisionCalls.length, 0, '未预置信任');
  assert.equal(h.orca.workerStartCalls.length, 0, '未启动 worker');
  assert.equal(claimStatus(h, claimId), 'UNCERTAIN', '认领保持 UNCERTAIN');
  assert.equal(
    String(h.host.db.prepare('SELECT status FROM operations WHERE operation_id = ?').get(operationId)?.status),
    'UNCERTAIN',
    '操作保持可恢复',
  );
});

function operationStatus(h: Host, operationId: string): string {
  return String(h.host.db.prepare('SELECT status FROM operations WHERE operation_id = ?').get(operationId)?.status);
}

test('mid-prepare 续跑：等待安装名单期间另一路对同一个操作做了 mark-failed → 不续跑，不建环境、不预置信任、不启动 worker', async () => {
  // 另一路的查明里有重读等待，这个宿主的步骤时限放宽，让停在查询上的请求不被时限打断。
  const h = host(30_000);
  const taskId = 'gt-rec-resume-disposed';
  const parked = await parkAtWorkspaceStep(h, taskId);
  const gate = installedQueryGate();
  h.orca.agentCatalog.gate = gate.promise;

  const pending = parked.rec.operationResume({
    operationId: parked.operationId,
    action: 'confirm-done',
    session: 'cap-op',
    verificationRef: parked.verificationId,
  });
  // 等待期间：另一路查明「外部不存在」（它看到的工作区清单是空的），随后把操作标记为
  // 失败。任务状态不变，认领 FENCED，操作 FAILED。
  const registered = h.jj.listed;
  h.jj.listed = [];
  const absent = (await parked.rec.operationResume({
    operationId: parked.operationId,
    action: 'verify-external',
    session: 'cap-op',
  })) as Extract<ResumeResult, { readonly action: 'verify-external' }>;
  assert.equal(absent.classification, 'EXTERNAL_ABSENT');
  await parked.rec.operationResume({
    operationId: parked.operationId,
    action: 'mark-failed-retryable',
    session: 'cap-op',
    verificationRef: absent.verificationId,
  });
  assert.equal(claimStatus(h, parked.claimId), 'FENCED');
  assert.equal(operationStatus(h, parked.operationId), 'FAILED');
  assert.equal(taskStatusOf(h, taskId), 'DECLARED', '只看任务状态发现不了这次处置');
  // 停在查询上的那一路看到的仍然是第一次查明的样子：工作区清单恢复成已注册。这样
  // 没有复查的话，续跑会一路走到建环境、预置信任、启动 worker，用例才看得出区别。
  h.jj.listed = registered;

  gate.release();
  await expectGovError(pending, 'E_RECOVERY_STATE_INVALID');
  assert.equal(h.host.env.createCalls.length, 0, '未建容器');
  assert.equal(h.host.trust.provisionCalls.length, 0, '未预置信任');
  assert.equal(h.orca.workerStartCalls.length, 0, '未启动 worker');
  assert.equal(attemptEvents(h.host.db, taskId).length, 0, '不消耗启动尝试次数');
});

test('mid-prepare 续跑：等待期间认领已不是结果不确定，或操作已有处置记录 → 不续跑', async () => {
  // 认领已 FENCED 而操作行还没更新，是 mark-failed 中途崩溃会留下的状态。处置记录已写
  // 而操作行没更新，现有的处置路径不会产生，这里直接改库构造，单独验证这一条判断。
  const disposals: Array<
    readonly [label: string, mutate: (h: Host, parked: Awaited<ReturnType<typeof parkAtWorkspaceStep>>) => void, needle: string]
  > = [
    [
      '认领已 FENCED',
      (h, parked) => {
        h.host.db.prepare("UPDATE claims SET status = 'FENCED' WHERE claim_id = ?").run(parked.claimId);
      },
      '认领状态 FENCED 不是结果不确定',
    ],
    [
      '操作已有处置记录',
      (h, parked) => {
        const payload = JSON.stringify({ operationId: parked.operationId, category: 'claim-workspace', summary: {} });
        h.host.db
          .prepare('INSERT INTO events (task_id, type, actor, payload_json, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(taskIdOf(h, parked), RECOVERY_EVENT_TYPES.confirmed, 'cap-op', payload, 'synthetic', new Date().toISOString());
      },
      '已被另一路处置',
    ],
  ];
  for (const [label, mutate, needle] of disposals) {
    const h = host();
    const taskId = `gt-rec-resume-${label === '认领已 FENCED' ? 'claim-fenced' : 'has-disposition'}`;
    const parked = await parkAtWorkspaceStep(h, taskId);
    const gate = installedQueryGate();
    h.orca.agentCatalog.gate = gate.promise;
    const pending = parked.rec.operationResume({
      operationId: parked.operationId,
      action: 'confirm-done',
      session: 'cap-op',
      verificationRef: parked.verificationId,
    });
    mutate(h, parked);
    gate.release();

    await expectGovError(pending, 'E_RECOVERY_STATE_INVALID', needle);
    assert.equal(h.host.env.createCalls.length, 0, `${label}：未建容器`);
    assert.equal(h.host.trust.provisionCalls.length, 0, `${label}：未预置信任`);
    assert.equal(h.orca.workerStartCalls.length, 0, `${label}：未启动 worker`);
  }
});

function taskIdOf(h: Host, parked: Awaited<ReturnType<typeof parkAtWorkspaceStep>>): string {
  return String(h.host.db.prepare('SELECT task_id FROM claims WHERE claim_id = ?').get(parked.claimId)?.task_id);
}

test('换发认领：等待安装名单期间执行者提交了，任务变成 REVIEW_REQUESTED → 不换发，旧认领、令牌、派工都没动', async () => {
  const h = host();
  const taskId = 'gt-rec-replace-submitted';
  const oldClaimId = await driveActiveWithExecutor(h, taskId, 'opencode');
  const startsBefore = h.orca.workerStartCalls.length;
  const gate = installedQueryGate();
  h.orca.agentCatalog.gate = gate.promise;

  const pending = recovery(h).replaceExecutor({ taskId, session: 'cap-op' });
  // 等待期间执行者提交：走真实的任务状态机，ACTIVE → REVIEW_REQUESTED。
  applyTaskTransition(h.host.db, taskId, 'submit', { actor: 'cap-exec', payload: {} });
  gate.release();

  await expectGovError(pending, 'E_RECOVERY_STATE_INVALID', '等待安装名单期间状态变了');
  assert.equal(taskStatusOf(h, taskId), 'REVIEW_REQUESTED', '任务停在提交后的状态');
  assert.equal(claimStatus(h, oldClaimId), 'ACTIVE', '旧认领未被 FENCE');
  assert.equal(currentClaimId(h, taskId), oldClaimId, 'current_claim_id 未动');
  assert.equal(revokedCapabilities(h, oldClaimId), 0, '令牌未被撤销');
  assert.deepEqual(h.orca.workerStopCalls, [], '旧派工未被结算');
  assert.equal(h.orca.workerStartCalls.length, startsBefore, '没有派发新执行者');
});

test('换发认领：等待安装名单期间另一次换发已经做完 → 不再结算旧派工，不重复换发', async () => {
  const h = host();
  const taskId = 'gt-rec-replace-raced';
  const oldClaimId = await driveActiveWithExecutor(h, taskId, 'opencode');
  const firstGate = installedQueryGate();
  h.orca.agentCatalog.gate = firstGate.promise;
  const pending = recovery(h).replaceExecutor({ taskId, session: 'cap-op' });

  // 等待期间另一次换发做完：它的名单查询不再停在门闩上。旧认领 FENCED，新认领 ACTIVE。
  h.orca.agentCatalog.gate = null;
  const other = await recovery(h).replaceExecutor({ taskId, session: 'cap-op' });
  assert.equal(claimStatus(h, oldClaimId), 'FENCED');
  assert.equal(claimStatus(h, other.newClaimId), 'ACTIVE');
  const stopsAfterOther = h.orca.workerStopCalls.length;
  const startsAfterOther = h.orca.workerStartCalls.length;

  firstGate.release();
  const err = await expectGovError(pending, 'E_RECOVERY_STATE_INVALID', '等待安装名单期间状态变了');
  assert.ok(err.message.includes(`当前认领 ${oldClaimId} 变成 ${other.newClaimId}`), err.message);
  assert.equal(h.orca.workerStopCalls.length, stopsAfterOther, '没有再结算一次旧派工');
  assert.equal(h.orca.workerStartCalls.length, startsAfterOther, '没有再派发新执行者');
  assert.equal(currentClaimId(h, taskId), other.newClaimId, '当前认领仍是另一次换发建的那个');
  assert.equal(claimStatus(h, other.newClaimId), 'ACTIVE');
});
