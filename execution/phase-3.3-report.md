# Phase 3.3（P3.3）实施报告 —— 工程交付试点（submit 重放 manifest 一致性门）

- **Status**: SPEC_DONE（规格阶段完成，**待独立规格评审 READY**；评审通过前不进入 deepseek 实现）
- **选题**: 控制器从候选表确认 **M2 submit 重放 manifest 漂移**（transfer-registry 登记项；不并选 R1/M3）
- **档位声明**: riskLevel=high × complexity=simple——simple+high 不降档，走「规格评审 → 实现评审 → 独立总审」三段链；本试点即 P2.3 review-gates 首个真实消费者
- **产物根**: `docs/pilots/engineering/m2-submit-replay/`（ADR / 计划 / 基线取证 / 回执）
- **旧文本**: 本文件覆盖旧 T3.3 报告（合并/归档/清理，commit febf1d5），旧内容由 `execution/phase-3.3-report.t33-legacy.md` 保留，未删除（ convention 同 P3.1）

## 规格阶段交付物

1. `evidence/baseline.md` — 基线取证：前置重放分支（`src/services/submissions.ts:355-379`）与 raced UNIQUE 分支（`:445-459`）返回幂等回执前均不比对入参 `evidenceManifest` 与行内 `dev_evidence_manifest_hash`（锚点 `:434`）；前者在 ACTIVE/CHANGES_REQUESTED 下以入参清单再写 submit 事件（`:362-371`），事件载荷与锚点静默分叉；既有语义钉 `test/unit/reviews/submissions.test.ts:75/:287/:363` 逐字保持。
2. `adr-0001-replay-manifest-gate.md` — 决定记录：两重放分支以 `sha256Hex(canonicalJson(input.evidenceManifest))` 比对行内哈希，不一致 `E_REQUEST_INVALID` 失败关闭；**两分支时序承诺不对称**（KIMI R1 修订：raced 分支位于首提 INSERT 的 catch 内，本请求 `:435` 事件已提交不可撤回，raced 守卫价值为漂移显形而非阻止，禁止前移）；哈希级比对不做条目 diff；不新增错误码、无迁移、守卫自身零 DB 副作用。
3. `plan.md` — T2 实现（仅 `src/services/submissions.ts`，守卫锚点行号钉死）+ T3 测试（与 T2 同提交；三例：同 manifest 放行/拒对照、前置重放异 manifest 三不变量、守卫函数零副作用单测）+ T4 Codex 实现评审（含「未删除/补偿 `:435` 已提交事件」核验点）+ T5 独立总审 + T6 合并清理。
4. `receipts/` — KIMI 方案段真实模型回执（指令原文、原始信封、结果文本、摘要）。

## KIMI 方案段回执（如实披露）

- 载体：headless 子进程（P3.1 先例回落形态）`claude --settings ~/.cenv/kimi.json -p … --output-format json --allowedTools Read`（只读，无文件写入）；exit=0，5 turns，335.8s。
- **实际 wire 模型：`k3.1-pro[1m]`**（kimi.json profile 将 opus 层路由至 k3.1-pro，sonnet/haiku 层为 kimi-for-coding；经 api.kimi.com/coding）。仍为 Kimi 通道真实模型，但与「kimi-for-coding」字面预期不同，显式记录不粉饰。用量：in 26328 / out 10216 tokens。
- 裁定：**CONDITIONAL READY**——认可失败关闭门、否定「不改更对」；R1（raced 时序承诺物理不可达须降级）/R2（验收 3 口径拆分）/R3（raced SELECT 增补列）全部采纳并已修订进 ADR/plan；越界扫描 5 点中「首提路径改动」「删除/补偿已提交事件（篡改账本）」为最高风险，已写入 T2 锚点钉与 T4 核验点。

## 评审链状态

| 段 | 身份 | 状态 |
|---|---|---|
| 规格评审 | 独立评审者（≠实现评审、≠总审） | **待派**（本报告+ADR+计划+KIMI 回执为对象） |
| 实现评审 | deepseek 实现 + Codex 评审 | 未开始（规格 READY 后） |
| 独立总审 | 第三身份（不可自我签核） | 未开始 |

## 边界与纪律声明

- 本阶段零生产代码改动（`git diff` 仅 docs/receipts/报告）；T2 前不动 `src/` 与 `test/`。
- 不切分支、不改写历史、不推送；真实模型调用全部留 receipts，缺答不编造。
- 守卫落地前已受理的幂等回执不追溯；合并不自动部署（deployment_decision_pending 人工决定点逐字保持）。

## Concerns（供规格评审重点核对）

1. KIMI R1 修订后两分支承诺不对称（前置=阻止，raced=显形）——规格评审须独立核对该不对称是否如实反映了 `:435` 事务边界，而非对缺陷的妥协式描述。
2. 实际 wire 模型为 k3.1-pro[1m] 而非 kimi-for-coding——若评审认为方案段模型身份影响试点效度（KIMI 方案语义），这是升级控制器的问题，不由实现者自裁。
3. raced 分支端到端不可确定性触发，其守卫正确性依赖直接单测——若规格评审认为覆盖不足，需要在 T3 增补形态（如对 raced 路径做受控注入），请在规格段提出而非实现段返工。
