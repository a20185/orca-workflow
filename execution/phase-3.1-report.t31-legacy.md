# Phase 3.1（T3.1）实施报告 —— 实现声明、指派认领和接受

- **Status**: DONE
- **Commit**: `3a4f6b0` feat(gov): T3.1 声明/认领/接受服务（端口注入、并发唯一、不确定阻断、信任门与重试上限）
- **验证**: `pnpm check` 全绿 = typecheck 0 错 + 单测 142/142（既有 114 全保持 + 新增 28，目标 ≥18）
- **文件**: `src/services/{ports,tasks,claims,workspaces}.ts`、`test/unit/claims/`（5 个测试文件 + fakes）、`src/domain/errors.ts`（+5 码）、`test/unit/domain/errors.test.ts`（同步）、`src/api.ts`（3 行接线 + deps 插槽）。`git status` 干净，无越界文件。

## 交付内容

### ports.ts（端口注入形态）
- `OrcaPort`（taskCreate/workerStart）、`JjPort`（workspaceAdd/workspaceForget）、`EnvPort`（create/setWritable/setReadonly/destroy）、`TrustProvision`/`TrustHandle`——与 T2.x 适配器同形；文件内附编译期同形守卫（真实适配器实例赋给端口类型，签名漂移在 typecheck 即报）。
- 结局分类器：`isWorkerStartReady`（state='ready'，T2.1 实测口径）、`isTrustGateFailure`（state=failed 且 failedStage=agent_readiness/含 trust）、`isUncertainOutcome`（E_TIMEOUT 或 detail.exitCode='TIMEOUT' 即 exec 杀进程形态）。
- 服务层四文件零 `node:child_process` import；一切外部动作经端口。

### tasks.ts（declare）
- 任务书 T1.1 全量校验（parseTaskSpec）→ 事务写 tasks（DECLARED/specHash/targetJson/declaredSession=令牌 capabilityId）+ acceptance_criteria（requires_manual 按 manual 型置位）+ `declared` 事件 → 非事务 `orca.taskCreate`（摘要 = taskId + specHash + 验收标准列表；首版无 deps/parent）回填 orcaTaskId。
- taskCreate 失败 → tasks.blockedReason='orca_task_create_failed'，换新 requestId 可重试；同 taskId 同 specHash 重复声明幂等返回（键序无关），异任务书 E_REQUEST_INVALID。

### workspaces.ts（claim 第 2–4 步 + 默认信任预置）
- `prepareWorkspace`：jj workspace（名 `gt-<taskId slug>-<短随机>`，base=spec.baseCommitId，realpath 归一）→ workspaces 行 → env.create（服务层先建可写子目录 `<claimId slug>-w`，满足 T2.3 create 前置）回填 env_instance_id/env_status='running' → `trustProvision(wsRealPath)`。每步经 StepLedger 落 operations 回执。
- 确定失败逆序回滚（含从 create 错误 detail.resourceId 尽力 destroy 残留容器、jj forget、受 wsRoot 前缀守卫的宿主目录删除、workspaces 行标 rolled_back）；结果不确定不清理、抛 E_CLAIM_UNCERTAIN。
- `createDefaultTrustProvision`：向 `$CLAUDE_CONFIG_DIR/.claude.json`（缺省 `~/.claude`）projects 表写 `hasTrustDialogAccepted:true`（与 T2.1 集成测试 seedClaudeWorkspaceTrust 同口径）；已信任不写盘（幂等）；cleanup 只撤销本次增量（新建条目删除、补写 flag 移除），原子写（tmp+rename）。

### claims.ts（claim / accept / listClaims）
- claim 前置链：任务存在且 DECLARED、orca_task_id 非空、worker 尝试计数 <3、trust_gate 阻断须带 retryOf、无存活认领（先查后插 + T1.2 部分唯一索引兜底 → E_CLAIM_EXISTS）。
- 事务插 claims 行（PREPARING）→ prepareWorkspace → `orca.workerStart({task, worktree: 'path:<realpath>', agent: spec.agentPolicy.executor, retryOf?})`（服务内单步超时，默认 25s < 宿主 30s，保证 UNCERTAIN 在进程内落库）→ 成功原子提交：claims DISPATCHED（dispatchId/terminalHandle/claimerSession/token_hash/workspace_id）+ tasks.current_claim_id + executor 令牌（executor 动作集、绑 taskId+claimId、ttl=spec.budget.maxWallSeconds）。
- 失败处置：确定失败 → ledger.fail + prepared.cleanup（trust→env→jj 逆序）+ `claim_released` 事件 + 删认领行 + E_CLAIM_PREP_FAILED（带阶段名）；workerStart 挂起/exec 超时 → ledger.uncertain + claims UNCERTAIN + E_CLAIM_UNCERTAIN，资源不清理、第二认领被唯一索引挡住；信任门首死（failedStage=agent_readiness/trust）→ blockedReason=trust_gate、不盲重试（单次调用）、释放认领、提示 UI 信任后 retryOf 重派；3 次尝试耗尽 → blockedReason=retry_exhausted + E_CLAIM_RETRY_EXHAUSTED（第 4 次入口即拒）。
- accept：令牌 claimId 必须匹配（否则 E_CLAIM_STATE_INVALID）；claim 必须 DISPATCHED、任务 DECLARED；`env.setWritable`（带 accept-writable:N 步骤回执）成功 → claims ACTIVE + 任务 accept 事件 → ACTIVE，返回 hostPath/taskDirRel/ownedPaths 提示；失败 → 显式 `env.setReadonly` 回退（被断言）+ claims UNCERTAIN + blockedReason=writable_switch_failed + E_ENV_SWITCH_FAILED 转人工（UNCERTAIN 认领同时阻断第二认领）。
- `listClaims(taskId)`：历史认领查询（含 RELEASED/UNCERTAIN 保留行）。
- 步骤账本：requestId = `claim:<claimId>:<stage>`（accept 带尝试序号），requestHash=canonicalRequestHash(requestId,'claim',refs)——人工经 operation-resume 处置时有逐段确定性回执。

### api.ts 接线
`registerCoreHandlers` 增可选 `claimDeps?: ClaimHandlersDeps`；提供时注册 declare/claim/accept 三个 handler（各一行）。真实适配器注入归 T6.x；未注入时行为与 T1.3 完全一致（既有 server 测试 501 断言不受影响）。

### 错误码
追加并同步测试：`E_CLAIM_EXISTS | E_CLAIM_PREP_FAILED | E_CLAIM_UNCERTAIN | E_CLAIM_RETRY_EXHAUSTED | E_CLAIM_STATE_INVALID`。

### 单测清单（28 条，test/unit/claims/）
declare 5：成功落库/幂等（键序无关）/非法拒收不写库/登记失败可重试清标记/同 id 异书拒绝。
claim 14：成功全链（DISPATCHED+令牌绑定与 ttl+四步 CONFIRMED 回执+worktree path: 形态+信任先于 worker）/并发唯一拒二（A 挂在 workspace 步）/workspace·env·trust 三阶段逐一失败干净回滚可重认领/workerStart 挂起超时与 exec 超时均 UNCERTAIN 阻断且资源不清理/信任门首死单次调用+blockedReason/无 retryOf 拒绝+带 retryOf 重派成功清标记/3 次耗尽（第 4 次入口拒、恰 3 次外部调用）/非 DECLARED 拒/claim 后 setWritable 零调用/声明事件损坏拒绝且无外部动作/handler 载荷校验。
accept 5：成功（双 ACTIVE+setWritable 一次+ownedPaths 提示+事件 actor）/令牌不匹配（含未绑定）/PREPARING 拒/重复 accept 拒且不再触外部/setWritable 失败（setReadonly 回退被断言+UNCERTAIN+writable_switch_failed+阻断第二认领）。
history 2：UNCERTAIN 保留可查、人工 RELEASED 后仍可查且放行新认领/准备期失败认领行删除但 events 留 claim_released。
trust 2：默认信任预置幂等+cleanup 撤销增量（新建/补写两形态）。

## 与简报的字面偏差（既有实现约束下的适配，均已在代码注释标注）

1. **「计数存 claims 行」→ 事件行计数**：T1.2 claims 表无重试计数/blocked_reason 列，迁移不在本任务文件所有权内。worker 启动尝试以 `events(type='claim_worker_start')` 为真源（含不确定结局，每次调用计一次）；blockedReason 统一落 `tasks.blocked_reason`（trust_gate / retry_exhausted / writable_switch_failed / orca_task_create_failed）。
2. **任务书持久真源**：tasks 表无 spec 载荷列。declare 事务内把完整 canonical 任务书写入 `declared` 事件；claim/accept 经 `loadDeclaredSpec` 读回并重过 schema + specHash 比对（库内漂移即 E_REQUEST_INVALID）。claim 载荷因此只需 `{taskId, retryOf?}`。
3. **「删 claims 行（回 RELEASED 记录）」的实现读法**：PREPARING 无 →RELEASED 合法出边（T1.2 状态机），准备期失败 = 删 claims 行 + events 落 `claim_released` 记录（含阶段与回滚残误）；RELEASED/UNCERTAIN 保留行由「认领已 DISPATCHED 后」的生命周期（T3.2+/人工 resolve）产生，listClaims 全量可查。
4. **connection 回填**：workspaces 表无 connection 列；envInstanceId 落 workspaces.env_instance_id，完整 connection 落 env 步骤 operations 回执 refs。
5. **api.ts 三行接线的前提**：三个 handler 工厂在 services 内实现，api.ts 通过可选 `claimDeps` 插槽注册（未注入不注册，保持 T1.3 行为）；这比简报多了一个 deps 参数位，属接线必要最小改动。

## 遗留与提示（不阻塞）

- `orca.taskCreate` 的 TaskReceipt.status 未见 'ready' 以外的启动前置语义校验（首版无 deps/parent，可分派性由声明侧保证）；T4.2 split 扩展时需补依赖检查。
- 默认 trustProvision 的 flag 名（`hasTrustDialogAccepted`）以 T2.1 集成测试同口径冻结；T6.x 全链时若 Claude Code 信任表结构变化需在此处校准。
- 服务内单步超时默认 25s（必须 < 宿主 30s 信封超时）——若 T6.x 宿主超时调整，需同步此默认。
