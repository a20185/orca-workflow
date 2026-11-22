# ADR-0001：submit 幂等重放的 manifest 一致性失败关闭门

- 状态：草案（待独立规格评审 READY）
- 日期：2026-11-21
- 档位声明：**riskLevel=high，complexity=simple**——simple+high 不降档，
  走「规格评审 → 实现评审 → 独立总审」三段链（P2.3 review-gates 规约）。
- 取证：`evidence/baseline.md`（src/services/submissions.ts @ 507e282）

## 背景

submit 的两条幂等重放路径（前置重放 `:355-379`、raced UNIQUE `:445-459`）
在返回幂等回执前不校验入参 `evidenceManifest` 与行内
`dev_evidence_manifest_hash` 的一致。前置重放分支在 ACTIVE/
CHANGES_REQUESTED 下还会以入参清单再写一条 submit 事件，使事件载荷
（review-submit 的清单来源）与行内锚点静默分叉。登记见 transfer-registry M2。

## 决定

在两个重放分支返回幂等回执之前，计算
`sha256Hex(canonicalJson(input.evidenceManifest))` 并与既有行的
`dev_evidence_manifest_hash` 比对：

- 一致：现有重放路径**逐字保持**（含发现 P 的补迁移语义、IN_REVIEW
  如实回执、tree_id 回填口径）。
- 不一致：抛 `GovError('E_REQUEST_INVALID', …)` 失败关闭。

两分支的守卫时序承诺**不对称**（KIMI 方案段 R1 修订，物理时序所致）：

- **前置重放分支**（`:355-379`）：守卫先于一切副作用——先于
  `:360-371` 的补迁移事件写入与 `:372-379` 的回执返回；`:355-357`
  的 SELECT 增补 `dev_evidence_manifest_hash` 列以提供比对材料。
- **raced UNIQUE 分支**（`:445-459`）：守卫位于 catch 内 `:454` 行命中
  后、`:455-463` 回执返回前；`:451-453` 的 raced SELECT 同步增补该列。
  本请求的 submit 事件与状态迁移已随首提路径 `:435`
  `applyTaskTransition`（自带事务边界、返回即提交，`:425-429`）落库
  **不可撤回**——raced 守卫的价值是**漂移显形**（把显形时点从
  review-submit 提前到 submit 现场），不是漂移阻止；不得为兑现对称
  承诺而把守卫前移至 `:435` 之前（物理不可达且越首提边界）。

## 判据

1. **失败关闭**：漂移只会在 review-submit 阶段显形且首提现场不可考，
   唯一安全取向是入口拒绝（仓内惯例：证据链缺陷失败关闭）。
2. **哈希级比对**：锚点即哈希（`:434` 首提口径），重放校验沿用同一
   摘要语义；不做条目级内容 diff（那是 review-submit 的既有职责，
   且越出最小修复面）。
3. **同 manifest 逐字不破**：四条既有重放语义钉（baseline.md §四）全量
   保持，新增拒绝路径不得改变其任何回执字段。

## 备选与取舍

| 备选 | 裁定 | 理由 |
|---|---|---|
| 仅记警告仍放行的宽松校验 | 否 | 即 M2 缺陷本身，漂移依旧静默 |
| 条目级内容 diff 后拒绝 | 否 | 越界：引入第二套清单语义；哈希是既有锚点 |
| 重放以新 manifest 覆盖行内哈希 | 否 | 篡改已落库证据链历史，锚点失去意义 |
| 迁移/事件先写、比对后置补偿 | 否 | 失败关闭必须先于副作用，否则仍有半写窗口 |
| 两分支共用模块内守卫函数 | **采纳** | raced 分支无法经公共路径确定性触发，公共函数可直接单测；同文件模块级函数，不新增分层 |

## 边界（不得越界）

- 首提（非重放）路径语义、字段、顺序逐字不动；
- review-submit 的 artifact 比对逻辑不动；
- 不改 submissions 表结构、无迁移；
- 错误码用 `E_REQUEST_INVALID`，不新增错误码枚举；
- 守卫失败不产生任何新事件——解读为「守卫自身不写拒绝审计事件」；
  前置重放分支满足，raced 分支本请求 `:435` 事件系首提路径既有落库
  而非守卫产生。**严禁**为「补齐」此边界去删除或补偿 `:435` 已提交
  事件——那是篡改事件账本，比原缺陷更严重（实现评审 T4 必查）。

## 验收

1. 同 claim+commit+同 manifest：幂等回执与既有测试逐字不破（含发现 P
   补迁移例、IN_REVIEW 例）；
2. 异 manifest、前置重放分支（首提后同 claim+commit、异 manifest 再走
   submit 公共路径）：`E_REQUEST_INVALID`；三不变量成立——`tasks.status`
   不变、`events` 表 submit 事件数不变、submissions 行数不变（先记录
   首提后基线计数再断言）；
3. raced 分支守卫（KIMI 方案段 R2 修订口径）：以公共守卫函数直接单测
   断言「同 hash 放行 / 异 hash 抛 `E_REQUEST_INVALID`（message 带分支
   标识）/ 守卫自身零 DB 副作用」；raced 端到端仅断言「不返回幂等回执 +
   submissions 行数不变」——`:435` 事件与状态迁移系首提路径既有时序，
   不在 raced 守卫的不变量范围；
4. `pnpm check`（typecheck + 全量单测）绿。

## 回滚

revert T2 实现提交与 T3 测试提交（若同提交则单提交 revert）即完全回滚：
无迁移、无新表、无新事件类型；守卫落地前已受理的重放回执不受影响
（守卫只新增拒绝路径，不追溯）。

## 评审链

- 规格评审（本阶段）：本 ADR + plan.md + KIMI 方案回执；
- 实现评审：deepseek 实现 diff + Codex 实现评审；
- 独立总审：身份与规格评审、实现评审互不相同的第三段。

## 方案段回执处置（KIMI，2026-11-21）

回执裁定 **CONDITIONAL READY**：R1/R2/R3 全部采纳并已修订进本文
（决定节 raced 时序承诺降级为漂移显形、验收 3 拆分口径、raced SELECT
增补列）；越界扫描 5 点中第 1、5 点为最高风险，已分别写入 T2 锚点钉
与 T4 评审核验点。回执原件：`receipts/kimi-spec-20261121-result.md`。

## 终批修正（用户终批 2026-11-22，追加登记——上文历史正文不改）

**ADR-0001『逐字保持』的范围收窄为非代码退回。**同 commit 同 manifest
重放且任务当前态为 CHANGES_REQUESTED 时，按最近一次评审退回的
reasonClass 分流（reject 事件载荷为真源，查询面与 reviews.ts
reviewRequest 同口径）：

- `code`（代码缺陷类）：重放拒绝（`E_REQUEST_INVALID`，message 注明需
  新 commit/新 manifest 修正后重提）——代码缺陷必须以新版本重提，不得
  原样重入评审；
- `evidence` / `process`（材料/流程类）与无退回记录（如 target_moved
  入 CHANGES_REQUESTED）：保留发现 P 的补迁移放行，重放语义逐字保持。

manifest 一致性守卫本身（哈希比对、失败关闭、两分支时序承诺）不受此
修正影响，仍在重放入口最前。
