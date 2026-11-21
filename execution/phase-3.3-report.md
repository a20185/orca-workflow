# Phase 3.3（P3.3）实施报告 —— 工程交付试点（submit 重放 manifest 一致性门）

- **Status**: IMPL_DONE（规格 APPROVE + 实现/测试完成并亲自复核；**等 Codex 实现评审**，评审前不合并、不部署）
- **选题**: 控制器从候选表确认 **M2 submit 重放 manifest 漂移**（transfer-registry 登记项；不并选 R1/M3）
- **档位**: riskLevel=high × complexity=simple——simple+high 不降档，三段评审链（本试点即 P2.3 review-gates 首个真实消费者）
- **产物根**: `docs/pilots/engineering/m2-submit-replay/`
- **旧文本**: 本文件覆盖旧 T3.3 报告（合并/归档/清理，febf1d5），旧内容由 `execution/phase-3.3-report.t33-legacy.md` 保留（convention 同 P3.1）

## 评审链状态

| 段 | 身份 | 状态 |
|---|---|---|
| 规格评审 | 独立评审者 | **APPROVE**（通过记录 e0e9a4e；两个 Minor 已处置：plan T3 用例 3 改为条件性说明+实证面声明；语义钉修正为四枚 `:75`/`:220`/`:287`+`:363` 子断言） |
| 实现 | deepseek 实现段（真实模型） | **完成**（本节） |
| 实现评审 | Codex | **待派** |
| 独立总审 | 第三身份（不可自我签核） | 未开始 |

## 实现面（src/services/submissions.ts，唯一生产改动文件）

- 模块级导出纯守卫 `assertReplayManifestMatches(rowManifestHash, evidenceManifest, branch)`：`sha256Hex(canonicalJson(manifest))` 与行内哈希比对，不一致抛 `E_REQUEST_INVALID`，message 带分支标识（前置重放/raced 重放）；零 DB 访问、零事件、零状态副作用。
- 前置重放分支（原 `:355-357`）：SELECT 增补 `dev_evidence_manifest_hash`，守卫位于命中判定后、补迁移与回执之前——先于一切副作用（阻止语义）。
- raced UNIQUE 分支（原 `:451-453`）：raced SELECT 同步增补该列，守卫位于 catch 内行命中后、return 之前——**未前移**；本请求 `:435` 首提事件已提交不可撤回，此守卫价值为漂移显形（ADR-0001 不对称时序承诺，KIMI R1 修订口径）。
- 首提路径（迁移/哈希计算/INSERT 列序）、review-submit 比对、表结构、错误码枚举逐字未动。

## 测试面（test/unit/reviews/submissions.test.ts，唯一测试改动文件）

新增三例，与 plan T3 逐条对应：

1. 同 manifest 前置重放：幂等回执 `deepEqual` 逐字钉 + 状态钉，与用例 2 构成放行/拒绝对照；
2. 异 manifest 前置重放：`E_REQUEST_INVALID`（message 含「前置重放」），先取基线计数再断言三不变量——tasks.status / submit 事件数 / submissions 行数均不动；
3. 守卫直接单测：同哈希放行（两分支）/ 异哈希抛错带分支标识 / NULL 行内哈希失败关闭钉 / 守卫零 DB 副作用（三表计数为零）。

**无 raced 端到端伪造实证**（该路径不可确定性触发；实证面 = 守卫单测 + T4 对守卫锚点未前移的接线核验，规格评审 Minor-1 口径）。既有语义钉四枚 `:75`/`:220`/`:287`（含 `:363` IN_REVIEW 子断言）逐字绿。

## 验证门（编排层亲自跑，非转述实现者）

| 门 | 结果 |
|---|---|
| `pnpm check`（typecheck + 全量单测） | 绿；473 = 472 过 + 1 skip（既有「无 nix 宿主」）+ 0 失败 |
| `pnpm test:isolation` | 38/38（实现者未跑，编排层补跑闭环） |
| `pnpm test:conformance` | 11/11 |
| `pnpm test:integration` | 105/105 |

## 真实模型回执（两段均如实披露，见 receipts/）

- KIMI 方案段：headless `claude --settings ~/.cenv/kimi.json`；**实际 wire 模型 k3.1-pro[1m]**（profile opus 层路由，非 kimi-for-coding）；in 26328/out 10216；裁定 CONDITIONAL READY，R1/R2/R3 全部采纳修订。
- deepseek 实现段：headless `claude --settings ~/.cenv/local.json`；**实际 wire 模型 deepseek-v4.1-flash[1m]**（本地中继，P3.2 同臂通道）；in 70051/out 37172，costUSD 2.180483，43 turns；自报计数与编排层复核一致。

## 历史通知处置

team-lead 转交 Orca 通知「gov T3.3 集成测试自然完成」（task_5829735f0d1c）：判定为 legacy T3.3 历史通知，仅记录——当前 P3.3 未在 gov 声明任何任务，措辞只匹配旧 T3.3 集成面，不进 M2 分母、不重开旧阶段。记录：`receipts/legacy-t33-notice-disposition-20261121.md`。

## Concerns（供 Codex 实现评审）

1. NULL 行内哈希失败关闭分支：`dev_evidence_manifest_hash` 列 schema 可空（migrations.ts:74 无 NOT NULL），现行写入路径恒非空——NULL 分支属防御性失败关闭且已单测钉住；请评审终裁其为合理防御还是该简化的死路径。
2. `driveToChangesRequested` 测试助手：文件内私有，复用 makeReviewService 公共服务路径驱动 ACTIVE→CHANGES_REQUESTED，未改任何共享夹具；请评审确认其复用方式无隐藏状态泄漏。
3. raced 分支守卫只能靠直接单测 + 锚点接线核验兜底（无端到端实证面，规格段已裁定接受此口径）；若评审认为不足，升级路径是规格段增补而非实现段返工。
4. KIMI 方案段 wire 模型为 k3.1-pro[1m] 而非 kimi-for-coding——终审如对「KIMI 方案」效度有异议，属控制器事项，实现者不裁。

## T6 清理回执（plan T6 节收尾，控制器补记 11-21）

- 快进合并：N/A——P3.3 未在 gov 声明任何任务（见上文历史通知处置节），实现两笔（22bd16e/6a5c8a0＋eaa5f58 台账）直接提交 gov/workflow-profiles-impl，无任务工作区/分支需要快进回并；merges.ts 合并面不适用。
- deployment_decision_pending：设计内人工决定点（review-gates.ts:20-21 注释、merges.ts/status.ts 事件流），合并后不自动部署。当前保持 pending；部署与否属用户显式授权事项，提请归 P3.5 最终总结，本阶段不处置、不部署。
- 清点：分支＝无新分支；workspace＝无独立任务工作区；临时目录＝四门日志 execution/phase-3.3-final-*.log 按证据惯例保留不删，无其他临时产物；注册项＝gov 无注册（上节）；遗留进程＝终审 C 步核验无（phase-3.3-final-review.md）。
