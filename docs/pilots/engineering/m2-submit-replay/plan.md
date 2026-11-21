# M2 实施计划（submit 重放 manifest 一致性门）

- 档位：riskLevel=high × complexity=simple（三段评审链不降档）
- 前置：ADR-0001（adr-0001-replay-manifest-gate.md）规格评审 READY
- 意图总述：在 submit 两条幂等重放分支入口加同一失败关闭守卫——
  入参 evidenceManifest 的 canonical sha256 与行内
  `dev_evidence_manifest_hash` 不一致即 `E_REQUEST_INVALID`，先于任何
  副作用；一致则现有路径逐字保持。

## T1 规格阶段（本步，不含代码）

- Files：`docs/pilots/engineering/m2-submit-replay/`（ADR、本计划、
  `evidence/baseline.md`、`receipts/`）
- Inputs：transfer-registry M2；submissions.ts @ 507e282 两分支取证
- Outputs：ADR + 计划 + KIMI 方案回执（载体/模型/token 留证）
- Gate：独立规格评审 READY（身份与后续实现评审、总审互不相同）

## T2 实现（deepseek）

- Files（边界）：仅 `src/services/submissions.ts`
- 内容：模块级守卫函数（同文件，不新增分层）；前置重放分支在
  `:355-357` 的 SELECT 增补 `dev_evidence_manifest_hash` 列，守卫调用
  锚定于「:357 命中判定后、:360-371 补迁移与 :372-379 回执之前」；
  raced UNIQUE 分支 `:451-453` 的 raced SELECT 同步增补该列，守卫锚定
  于「catch 内 `:454` 行命中后、`:455-463` 回执返回前」。**禁止**把
  raced 守卫前移进 try 块或 `:435` 之前（物理不可达且越首提边界）。
  两处守卫仅以 `GovError` message 文本区分分支来源，不新增错误码。
- Inputs：ADR-0001 决定节（含 KIMI R1 修订的不对称时序承诺）+
  baseline.md
- Outputs：实现 diff（单提交）
- Gate：`pnpm typecheck` 绿；`pnpm test` 全量绿（新增拒绝路径不得
  破坏任何既有测试）

## T3 测试（与 T2 同提交——ADR 回滚口径按单提交 revert 写死，消灭
「只 revert 实现提交导致测试编译失败」的缝隙）

- Files（边界）：仅 `test/unit/reviews/submissions.test.ts`
- 用例（意图级，3 例）：
  1. 前置重放分支同 manifest 回归钉：首提后同 claim+commit、同 manifest
     再 submit → 幂等回执逐字不破，且与「异 manifest 拒」形成放行/拒绝
     对照（KIMI 裁定：仅带此增量断言时保留，否则与既有 `:75` 重复）；
  2. 前置重放分支异 manifest：首提后同 claim+commit、异 manifest 再
     submit → `E_REQUEST_INVALID`；先记录首提后基线计数，再断言
     tasks.status / submit 事件数 / submissions 行数三不变量；
  3. raced 分支守卫（KIMI R2 口径 + 规格评审 Minor-1 处置）：实证面为
     两分支共用的模块级纯守卫单测——同 hash 放行 / 异 hash 抛
     `E_REQUEST_INVALID`（message 带分支标识）/ 守卫自身零 DB 副作用。
     **条件性说明（非已执行实证）**：raced 端到端理论上仅断言「不返回
     幂等回执 + submissions 行数不变」，但该路径当前无法确定性触发
     （不经公共路径可达），不得把该端到端断言写成已执行证据；其正确性
     证据 = 本用例守卫单测 + T4 评审对「守卫锚点未前移（catch 内
     `:454` 后、`:455` 前）」的接线核验。不断言 submit 事件数与
     tasks.status（`:435` 首提既有时序，非守卫缺陷）。
- Gate：三例全过；既有重放语义钉四例——`:75`（同 claim 同 commit 幂
  等）、`:220`（同 requestId 信封级重放不重执行）、`:287`（发现 P 补迁
  移，含 `:363` IN_REVIEW 子断言）——逐字绿；
  `pnpm check` 全绿

## T4 实现评审（Codex）

- 对象：T2+T3 提交 diff
- 核验点：守卫先于副作用（前置重放）；raced 守卫锚点在 catch 内
  `:454` 后、`:455` 前，未前移；两分支错误信息可区分且无新错误码；
  **未删除/补偿 `:435` 已提交事件**（篡改账本级越界，KIMI 扫描第 5
  点）；无越界面（首提路径/review-submit/表结构逐字未动）；测试断言
  覆盖三不变量与守卫零副作用
- Gate：Codex 实现评审通过（问题清单闭环或评审 READY）

## T5 独立总审

- 对象：T4 之后的完整实现面
- 身份：与规格评审、实现评审互不相同的第三段（不可自我签核）
- Gate：总审 READY，回执绑定被审提交

## T6 合并与清理

- 快进合并仅在 T5 READY 后；合并不自动部署（deployment_decision_pending
  人工决定点逐字保持）
- 清理回执：分支/workspace/临时目录/注册项清点写入 phase-3.3-report.md

## 全程纪律

- 不切分支、不改写历史、不推送（控制器约束 1）；
- 真实模型调用留 receipts，缺答不编造（P3.x 必含）；
- 串行执行，不与 P0.6/P3.2 任何在途面共享回执文件。
