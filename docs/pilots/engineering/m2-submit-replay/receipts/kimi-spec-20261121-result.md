四份材料已读完，以下为方案回执。引用短名对照：`ADR` = `docs/pilots/engineering/m2-submit-replay/adr-0001-replay-manifest-gate.md`，`plan` = 同目录 `plan.md`，`baseline` = 同目录 `evidence/baseline.md`，`submissions.ts` = `src/services/submissions.ts`（@ 507e282）。

---

## ① 方案裁定

**认可「哈希比对失败关闭门」，且明确否定「不改更对」**：维持现状即保留静默漂移——两分支漂移今天不落事件、不改状态、不回错误，首次显形只能等到 review-submit 且首提现场不可考（`baseline:49-54`）；宽松校验被正确否决，因为它就是 M2 缺陷本身（`ADR:42`）。哈希级比对而非条目 diff 也正确：锚点即哈希（`submissions.ts:434`），条目比对是 review-submit 既有职责，引入第二套清单语义属越界（`ADR:32-34,43`）。

但 ADR 有**一处物理不可达的承诺必须修订**，它会在实现评审时爆炸，故列为本回执最贵问题：

**R1（必须修订）：决定节「任何状态迁移、事件写入、回执返回之前」对 raced 分支不成立。** raced 分支位于首提 INSERT 的 catch 块内（`submissions.ts:449-466`），本请求的 submit 事件与状态迁移已在 `:435` 的 `applyTaskTransition` 完成，且该调用自带事务边界、返回时已提交（`:429-430` 注释）——catch 内的守卫在物理上只能先于 raced 回执返回（`:455-463`），无法先于事件写入。修订为：前置重放分支承诺不变（守卫先于一切副作用）；raced 分支承诺降级为「先于回执返回、不新增 submissions 行」，并如实标注本请求 `:435` 事件不可撤回，raced 守卫的价值定位是**漂移显形**而非漂移阻止——这与 baseline 的修复动机一致（把显形时点从 review-submit 提前到 submit，`baseline:51-54`）。

**R2（必须修订）：验收 3「同 2 的不变量口径」需拆分。** 验收 2 的三不变量（`ADR:61-62`）在前置重放分支端到端成立（守卫在 `:360` 迁移前抛错）；但 raced 端到端的 submit 事件数与 tasks.status 已被 `:435` 改变，这是首提路径既有时序而非守卫缺陷，不得据此要求实现者撤回。验收 3 应改为：守卫函数直接单测断言「同 hash 放行 / 异 hash 抛 `E_REQUEST_INVALID` / 守卫自身零 DB 副作用」，raced 端到端仅断言「不返回幂等回执 + submissions 行数不变」。

**R3（措辞补全）**：raced 行的 SELECT 同样只取 `submission_id, tree_id`（`submissions.ts:451-453`），无比对材料；ADR 与 plan 均应写明该 SELECT 与 `:355-357` 一样需增补 `dev_evidence_manifest_hash` 列。

备选表中「两分支共用模块内守卫函数」的采纳予以背书：raced 分支无法经公共路径确定性触发，直接单测公共函数是唯一确定性测试面，同文件模块级函数不构成新分层（`ADR:46`）。

## ② 计划拆解裁定

**T2：方向完备，两处缺口，无过度。**
- 前置重放守卫位置正确：`:355-357` SELECT 增补列 + 任何迁移/回执前调用（`plan:21-23`），锚点即 `:357` 命中判定后、`:360-371` 补迁移前，满足失败关闭先于副作用。
- 缺口 1：未写 raced SELECT（`:451-453`）也需增补列（同 R3）。
- 缺口 2：raced 守卫锚点未钉行号，应写明「catch 内 `:454` 行命中后、`:455` return 前」，防止实现者把守卫挪进 try 块或 `:435` 之前（越界，见 ③）。
- 「两处错误信息须区分分支来源」（`plan:24`）必要且与边界兼容：只能靠 `GovError` 的 message 文本区分，不得新增错误码（`ADR:53`）。

**T3：三例骨架完备，一处口径错位，一处重叠。**
- 用例 2「异 manifest 走公共 submit 路径」（`plan:35`）措辞应收紧为「前置重放分支：首提后同 claim+commit、异 manifest 再 submit」，并先记录首提后基线计数再断言三不变量。
- 用例 3 的「三不变量口径」（`plan:37`）错位：守卫是纯比对函数，单测内无 DB 可断言，应按 R2 改为「错误码 + 分支标识 message + 零副作用」。
- 用例 1 与既有 `:75`「同 claim 同 commit 幂等返回原回执」（`baseline:41`）高度重叠；既有多例逐字绿已写入 Gate（`plan:38`），新增例仅在带有增量断言（如显式对照「异 manifest 拒、同 manifest 放」）时保留，否则属重复建设。此为非阻塞项。
- 可选补充（非阻塞）：IN_REVIEW 状态下异 manifest 重放拒绝变体，可证明守卫位于状态分支（`:360`）之前；单例已能钉住守卫位置，不强制。

**回滚口径不一致（小）**：plan 允许 T3「紧随提交」（`plan:30`），则 ADR「单提交 revert 即完全回滚」（`ADR:69`）不成立——只 revert 实现提交会让引用守卫函数的测试编译失败。结论段回滚按「revert T2+T3 两提交（同提交则单提交）」写。

## ③ 越界风险扫描（按 ADR 边界节 `ADR:48-55` 逐条）

1. **首提路径逐字不动（`ADR:50`）——最高风险点。** 实现者若为兑现「raced 先于事件写入」而把比对前移到 `:435` 之前、或在首提路径加预查 SELECT，既不可能（`:435` 前无法知道是否 raced）又直接越界；raced 守卫只能落在 catch（`:449-466`）内。次级风险：为复用而挪动 `:434` 的 manifestHash 计算位置或改动 `:446-448` INSERT 列序，均属首提路径变动，禁止。
2. **review-submit 比对不动（`ADR:51`）**：plan 边界仅 `submissions.ts`（`plan:20`），物理隔离，风险低；须防实现者「顺手」加锚点交叉校验。
3. **无表结构变更（`ADR:52`）**：两处 SELECT 增补列合规；滑出形态是新增「重放入参哈希」审计列，plan 未提，实现评审须拦。
4. **不新增错误码（`ADR:53`）**：与 T2「错误信息区分分支」并存时，最易滑成新增 `E_REPLAY_MANIFEST_MISMATCH` 之类枚举；只允许 message 文本区分。
5. **守卫失败不产生新事件（`ADR:54-55`）——最危险误读点。** 前置重放可满足（守卫在 `:360` 前抛错）；但 raced 路径下本请求 `:435` 事件（载荷含入参 manifest）已落库，「漂移尝试不落库」对 raced 端到端不成立。该条只能解读为「守卫自身不写拒绝审计事件」；实现者若为「补齐」此边界去删除或补偿 `:435` 已写事件，即篡改事件账本，是比原缺陷更严重的越界。此点与 R1 同源，须写入 T4 评审核验点。

## ④ 方案结论段（供 phase-3.3-report.md 引用）

```
P3.3 M2 方案结论（KIMI 方案段，基于 submissions.ts @ 507e282）

决定复述：认可 ADR-0001「哈希比对失败关闭门」，按 R1/R2 修订口径执行——
两条幂等重放分支以 sha256Hex(canonicalJson(input.evidenceManifest)) 比对行内
dev_evidence_manifest_hash，不一致抛 GovError('E_REQUEST_INVALID')，一致则
既有重放语义逐字保持。前置重放分支守卫先于一切副作用；raced 分支守卫先于
回执返回，本请求 submit 事件已随首提迁移（src/services/submissions.ts:435）
落库且事务已提交不可撤回（:429-430），raced 守卫价值为漂移显形而非阻止。

守卫锚点：
- 前置重放：submissions.ts:355-357 SELECT 增补 dev_evidence_manifest_hash 列；
  守卫位于 :357 命中后、:360-371 补迁移与 :373-381 回执之前。
- raced UNIQUE：:451-453 SELECT 同步增补该列；守卫位于 catch 内 :454 行命中后、
  :455-463 回执之前；不得前移至 :435 之前或改动首提路径。
- 公共守卫为同文件模块级函数；两分支仅以 message 文本区分，不新增错误码。

三不变量（异 manifest 拒绝时）：
- 前置重放端到端：tasks.status 不变；events 表 submit 事件数不变；
  submissions 行数不变。
- raced 分支：以守卫函数直接单测为口径（同 hash 放行 / 异 hash 抛
  E_REQUEST_INVALID / 守卫零 DB 副作用）；raced 端到端仅断言不返回幂等回执、
  submissions 行数不变，不断言 submit 事件数与 tasks.status 不变（:435 既有
  时序所致，非守卫缺陷）。

同 manifest 回归钉：既有用例 :75 / :287 / :363 逐字绿，新增拒绝路径不改变
任何既有回执字段（含发现 P 补迁移、IN_REVIEW 如实回执）。

回滚口径：revert T2 实现提交与 T3 测试提交（同提交则单提交 revert）即完全
回滚；无迁移、无新表、无新事件类型；守卫落地前已受理的幂等回执不追溯。
```

**方案段裁定：CONDITIONAL READY**——ADR 按 R1/R2/R3 修订、plan 按 ② 补两处缺口后，规格评审可 READY；修订全部发生在文档措辞与测试口径层，不改变门的方向与最小修复面。