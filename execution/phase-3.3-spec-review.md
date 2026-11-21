# P3.3 规格阶段独立评审（M2 submit 重放 manifest 一致性门）

- **评审对象**：`22bd16e`（docs/pilots/engineering/m2-submit-replay/ 全部 + execution/phase-3.3-report.md）
- **评审身份**：独立规格评审者（≠ deepseek 实现者、≠ Codex 实现评审、≠ T5 独立总审）
- **评审方式**：只读；对照 `src/services/submissions.ts` @ `507e282` 逐锚点核验；KIMI 原始信封核验
- **Verdict**：**APPROVE**（规格 READY，可进入 deepseek 实现）

---

## 1. 两分支时序承诺不对称是否如实（对照问题 1）

**属实，守住账本不可篡改。** 源码核验：

- `:435` `applyTaskTransition` 在 try 块外、INSERT 之前执行，`:429-430` 注释钉死「自带事务边界、返回即提交」——raced 守卫在物理上不可能先于 `:435` 事件（catch 于 `:449` 才进入）。
- ADR「决定」节（adr-0001-replay-manifest-gate.md:27-38）明确 asymmetry：前置重放=先于一切副作用（阻止）；raced=先于回执返回（显形），并逐字禁止把守卫前移至 `:435` 之前。
- ADR「边界」节（:66-69）把「删除/补偿 `:435` 已提交事件」定性为篡改事件账本、比原缺陷更严重，并写入 plan T4 核验点（plan.md:56-60）。

未发现任何「raced 能阻止已提交副作用」的残留承诺；KIMI R1 修订已完整落入 ADR 正文而非仅回执。**账本不可篡改进约束成立。**

## 2. 哈希级比对方案的充分性与边界（对照问题 2）

**充分且不过界。**

- 锚点语义与首提口径同源（`:434` `sha256Hex(canonicalJson(...))`，守卫函数复用同文件既有 `sha256Hex`/`canonicalJson`，src/services/submissions.ts:32/:52 已存在）。
- `E_REQUEST_INVALID` 为既有错误码（src/ 内 8 处使用），「不新增错误码」承诺可验证。
- 边界四项（首提路径、review-submit artifact 比对、表结构、错误码）在 ADR :60-66 与 plan T2 Files 边界（仅 `src/services/submissions.ts`）双重钉死；KIMI 越界扫描 5 点已转化为 T2 锚点钉与 T4 核验点，其中第 5 点（删除/补偿 `:435` 事件）定位准确。

## 3. 验收锁定完整性与 raced 测试形态（对照问题 3）

**四项锁定齐全**（ADR :72-84）：同 claim+commit+同 manifest 幂等逐字不破（锚定既有测试 :75/:287/:363，已抽验存在且语义相符）；异 manifest 拒绝；前置分支三不变量（tasks.status / submit 事件数 / submissions 行数，含先记基线再断言的程序要求）；raced 只拒绝/显形、不改历史。

**raced 不可确定触发 → 直接单测可接受，规格阶段不必增加受控注入形态。** 理由：

- 守卫为两分支共用的同文件模块级纯函数，raced 专属逻辑仅是「SELECT 增补列 + catch 内调用」的薄接线；逻辑面由单测确定性覆盖，接线面由 T4 Codex 核验点（锚点在 `:454` 后、`:455` 前、未前移）覆盖——双层覆盖对此最小修复面足够。
- 引入受控注入（mock jj 时序制造 UNIQUE 冲撞）会扩大测试装置面，与「最小修复」取向不符；留作后续加固选项即可。

附带一处事实澄清（不影响 verdict）：`:355` SELECT 与 `:446` INSERT 之间存在多处 `await`（diffPaths/conflictList/bookmarkCurrent），raced 在受控 mock 下并非绝对不可达，只是 plan 未选择这条更贵的路——这是可接受的取舍，不是覆盖缺口。

**Minor-1**：plan T3 用例 3 的「raced 端到端仅断言不返回幂等回执 + 行数不变」在未选受控注入的现实下不可执行，建议实现段把该句标注为「条件性/不可达时以守卫单测 + T4 接线核验为准」，防止实现者为凑断言伪造路径。

## 4. 三段评审链与身份分离（对照问题 4）

**明确。** plan T1-T6 逐段钉死：规格评审（本段，READY 门）→ 实现评审（deepseek 实现 + Codex 评审，T4）→ 独立总审（T5，第三身份、不可自我签核）→ 快进合并仅在 T5 READY 后（T6），且「合并不自动部署（deployment_decision_pending 人工决定点逐字保持）」在报告与 plan 双写。本评审者身份与 p3-3-implementer 及后续两段互不重合。与 brief 的 accept rule（simple+high 不降档、三段链证据齐全）逐项对齐。

## 5. wire 模型披露对「KIMI 方案」效度的影响（对照问题 5）

**披露诚实且完整，不需重跑，不阻塞。** 核验：

- 原始信封 `kimi-spec-20261121-raw.json` 内 `modelUsage` 含 `k3.1-pro[1m]`（2 处），stderr 留有 `[claude-code:unrecognized_model] {"model":"k3.1-pro[1m]"}` 旁证——披露与原始证据一致，非事后粉饰。
- brief 原文即「KIMI 为试点候选，**实际以评审配置为准**」；kimi.json profile 把 opus 层路由至 k3.1-pro 正是「评审配置」的真实语义，方案段由该配置下的真实模型产出，符合 brief。
- 效度影响限于试点证据标签：本段产出物是规格文档，其正确性已由本次独立评审逐锚点证实（第 1-3 节），模型身份不构成对规格内容的背书链缺口。**Important 观察（非阻塞）**：建议控制器在 phase-3.3-report.md 终审回执中保留一句「方案段实际 wire 模型 = k3.1-pro[1m]（kimi.json opus 路由）」，使试点「KIMI 方案」的语义在最终报告里同样如实，与规格段披露口径一致。

## 6. 发现汇总

| 级别 | 发现 |
|---|---|
| Critical | 无 |
| Important | （观察，非缺陷）方案段实际 wire 模型为 k3.1-pro[1m] 而非 kimi-for-coding——披露已如实且与原始信封一致，不重跑；要求终审回执延续同一披露口径 |
| Minor-1 | plan T3 用例 3 的 raced 端到端断言在未选受控注入下不可执行，实现段应标注为条件性，防止伪造覆盖 |
| Minor-2 | 报告/基线称「四条既有语义钉（:75/:287/:363 等）」但只列三条锚点，计数表述与清单不齐，实现段以测试文件实际枚举为准 |

## 结论

规格阶段 **READY**：ADR 如实区分两分支时序承诺且守住账本不可篡改；哈希级比对方案最小且边界清晰；验收四项锁定齐全；三段链与身份分离明确；模型披露诚实。允许进入 deepseek 实现（T2/T3）。
