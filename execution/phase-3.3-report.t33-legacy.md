# Phase 3.3（T3.3）实施报告 —— 快进合并、归档和清理

- **Status**: DONE
- **Commit**: `febf1d5`（master，17 files，+2780/-3）
- **验证**: `pnpm check` 全绿（typecheck + 单测 **173** 条，含新增 config archiveRoot 用例）；`pnpm test:integration` 全绿 **53** 条 = 既有 45 保持 + 新增生命周期 8 场景；结束回基准断言全过（docker ps -a 容器零残留、jj workspace 清单只剩 default、Orca 工作树/注册仓零残留、claude 信任种子清除）。

## 交付物

### src/services/merges.ts — confirmMerge 五步 + completeTask 正常完成链

1. **按目标串行**：进程内互斥（`repoId/bookmark` 键链式 promise）。
2. **复核**：`jj.bookmarkCurrent` 必须等于评审基线（`lastKnownTargetCommit`：最近 task_rebase 的 newBase，无则任务书 baseCommitId）。不符 → `target_moved` 迁移 APPROVED→CHANGES_REQUESTED + `E_JJ_TARGET_MOVED`，旧签核失效。移动瞬间的二次前移由 moveBookmarkFF 适配器双保险同码处理。
3. **快进 + 读回**：`moveBookmarkFF` → `bookmarkCurrent == submission.commitId` + `opLogReceipt(3)`。任何不一致/调用失败/超时 → operations 行 `UNCERTAIN`（requestId `merge:<submissionId>:<attempt>`，attempt 计数保证可重试）+ `E_MERGE_UNCERTAIN`，不清理任何资源、不回滚，blockedReason `merge_uncertain` 转人工。`E_JJ_NOT_FAST_FORWARD`（不变量破坏防御路径）单列 blockedReason 不动状态。
4. **任务 →MERGED**：merges 行（submission_id 唯一键，崩溃重入复用既有行）+ merged_commit_id + `merge_confirmed` 迁移。合并后恢复：`snapshot(devWs) == submission.commitId` 否则 blockedReason `workspace_diverged` + `E_WORKSPACE_DIVERGED`（**已确认合并不回滚**，集成 ③ 实证 bookmark 跟随分叉改写也绝不回退基线）；一致 → `env.resume` + `claim_done_eligible` 事件置位（worker_done 门控归 T5.1）。
5. **worker 消失路径**：`orca.workerStop(dispatch)` 幂等结算（集成 ① 断言 alreadySettled）；uncertain 时 workerShow 取正面退出证据后才 workerAbandon；结算失败不阻断合并（dispatch 项在清理台账兜底）。

`completeTask` = confirmMerge → archive → consumeCleanupIntents → scheduleCleanup(full) → runCleanup → `complete` 迁移 COMPLETED。清理有失败项时抛 `E_CLEANUP_FAILED`，任务保持 MERGED + cleanup_pending，修复后重跑幂等续走（confirmMerge/archive/runCleanup 全部可重入，集成 ④⑤ 实证）。

### src/services/cleanup.ts — §8.6 资源台账 + 归档 + 意图消费者

- **迁移 2**（追加，不改既有表）：`cleanup_items(id, kind, env|workspace|dispatch|terminal, ref_id, task_id, expected_state, status pending|done|failed, last_error)` + task 索引；id 由 `(taskId, kind, refId)` sha256 确定性派生，重复登记被主键去重。
- `scheduleCleanup(taskId, scope)`：scope = review / claim / full（full = 认领侧 4 项 + 最新评审侧 3 项）；资源事实从库内行推导，不信任意图事件载荷快照。
- `runCleanup`：固定顺序 **dispatch → terminal → env → workspace**；每项幂等（done 跳过；`jj workspace forget` 的 "No workspace named" 视为已注销；Orca stop/release 幂等；env.destroy 容器缺席为成功）；单项失败记 failed+lastError 并**继续其他项**；未清完任务保持 `cleanup_pending`。dispatch 项动作 = workerStop + workerRelease（无条件先 stop 再 release，不猜状态枚举——stop 对已结算派工返回 alreadySettled 无进程动作，T2.1+本阶段探针双实证）；terminal 项 refId 取派工 id（workerStop 是关闭 agent 终端的真实动作，终端句柄无独立结算动词）。
- **门控**（仅认领侧项）：任务须到收尾面（终态或 MERGED/COMPLETED）+ `task_archived` 事件存在 + 无 ACTIVE 写入者（claim 就地 RELEASED（正常完成）/ FENCED（失败、取消、被替代））。评审侧资源销毁不依赖任务结局（无门控）。
- `archiveTask`：`archiveRoot/<taskId>/` 落 `task-spec.json`（任务书全文）+ `db-snapshot.json`（task/claims（不含 token_hash）/workspaces（含评审侧）/submissions/reviews/findings/evidence/merges/events）+ `operations.json`（claim 步骤账本 + merge 账本回执，均已机械遮蔽令牌）+ `evidence/<criterion>__<file>`（artifact 标准按最新评审证据行哈希校验后复制；缺失/不符如实记 manifest，不伪造产物）+ `archive-manifest.json`。失败 → blockedReason cleanup_pending + `E_ARCHIVE_FAILED`，不删任何资源。幂等（task_archived 事件为真源）。
- `consumeCleanupIntents`：消费 T3.2 已发的 cleanup_intent 事件——`task_failed|task_cancelled|task_superseded` → full；其余（评审结论受理/中止/rebase 作废）→ review 范围。

### 其它

- **errors.ts**：追加 `E_MERGE_UNCERTAIN`、`E_ARCHIVE_FAILED`、`E_CLEANUP_FAILED`。目标移动**复用 `E_JJ_TARGET_MOVED`**（简报二选一，选复用：适配器已按同一语义抛出，服务层不再造平行码；报告此处注明）。
- **ports.ts**：追加 `JjMergePort`（moveBookmarkFF + opLogReceipt）与 `OrcaSettlementPort`（workerStop 收窄回执类型 + workerShow/workerAbandon/workerRelease），均 extends 既有端口 + 编译期同形守卫；T3.1/T3.2 假适配器不受影响。
- **config.ts**：`archiveRoot` 必填绝对路径（同步 config 测试 + 全部 GovConfig fixture 一行机械补列）。
- **api.ts**：**未新增动作接线**——roles.ts 动作白名单不在本任务文件所有权内，confirmMerge/completeTask/cleanup 按简报定位为 gov 内部入口（T4/T5 编排消费），非阻塞缺口。

### 集成测试 test/integration/lifecycle/（真实 Orca/jj/Docker，fail-loud）

八场景全绿（单文件运行 ~135s，全套件 ~120s）：① 正常完成全链（评审经 T3.2 服务真实走：reviewAccept/reviewSubmit 服务直调 + 测试持 reviewer 令牌绑定；merge_readback CONFIRMED 证据、归档产物与哈希、资源零残留、claim RELEASED）＋评审结论受理即销毁评审资源；⑥ 重复 runCleanup 全 done 零新调用；② 外部前移 → E_JJ_TARGET_MOVED + CHANGES_REQUESTED + cancel 后全量清理（claim FENCED）；③ 合并后 devWs 外部改动 → WORKSPACE_DIVERGED、MERGED 保留、bookmark 不回滚、资源保留转人工；④ archiveRoot 只读 → E_ARCHIVE_FAILED + cleanup_pending + 资源保留，修复后幂等续走 COMPLETED；⑤ destroy 注入失败 → 单项 failed 可重试、dispatch/terminal/workspace 照常，重试后 COMPLETED；⑦ task fail → 全量清理回执（artifact 未产出如实记 missing）；⑧ 受控 worker 真实执行「check 一次 + worker_done --outcome succeeded」（claude，最小真实模型用量），自然结算后清理 stop alreadySettled=true + 直接释放。

## 夹具适配记录（简报裁定「以既有为准适配并记录」，全部经独立探针实证）

1. **claims 的 `path:` 工作树选择器 vs 真实 Orca**：`workerStart --worktree path:<gov jj 工作区>` 报 `selector_not_found`——Orca 只接受已注册工作树。夹具 Shim 把执行派工翻译为**同仓 new-child 工作树**（真实 dispatch 载体）+ claude 代理 + 信任种子。**opencode 在本机 agent_readiness 超时**（探针实证 lastError=timeout），claude 为 T2.1 已验证路径。→ T6.x 需要在服务层重新裁定执行派工的工作树策略。
2. **评审派工脚本化**（简报明示）：Shim 对评审 agent 返回脚本化 ready 回执，身份不命中禁任；其 stop/release 同样脚本化。
3. **jj workspace add --rev 语义 vs T3.2 结审 tree 检查**：真实 jj 把工作副本放在 rev 的**新子提交**上，而 reviewSubmit 要求 `snapshot(评审工作区) == 受审提交`。夹具在评审工作区创建后追加 `jj edit -r <受审提交>`（探针实证：与开发工作副本共享该提交稳定、无 stale、bookmark 与 forget 均不受影响）。→ T6.x 需在服务或适配层弥合该检查口径。
4. **T2.3 create.sh 的 .git 遮蔽假设**：纯 jj workspace 无 `.git` 目录，`--tmpfs /work/.git` 挂载点缺失导致 docker run 硬失败（OCI read-only file system）。夹具在 workspaceAdd 后补空 `.git` 目录作挂载点（空目录不入快照）。→ create.sh 是否改为按存在性挂载归 T2.3 owner 裁定。

另：全套件并发下，orca-adapter 集成文件与生命周期文件争用**共享协调者终端的 Run 绑定**（consumer_fenced）。已适配：⑧ 先用 workerShow（绑定无关）轮询自然结束，再从 workerShow 的 `dispatch.runId`（passthrough）取派工归属 Run 做 run-use + 消息对账。

## Concerns（不阻塞，供后续任务消化）

- 上述 4 项夹具适配对应的真实服务层缺口（`path:` 选择器、评审工作副本口径、opencode 就绪、.git 遮蔽）都只在集成夹具内消化，T6.x「真实适配器注入与全链」必须正面解决。
- merges/cleanup 未接 API 面（roles.ts 不在所有权内）；T5.1 启动器/恢复编排消费这些内部入口时如需 operator 动作，需扩白名单。
- ⑤ 的失败注入只覆盖 env 项；dispatch/workspace 项的失败路径靠幂等语义 + ⑥ 的零重调断言间接覆盖，未逐项注入。
