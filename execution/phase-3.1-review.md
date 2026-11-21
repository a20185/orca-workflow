# P3.1 研究试点独立评审（只读）

- **Verdict**: APPROVE_WITH_CONCERNS（0 Critical / 2 Important / 6 Minor）
- **评审日期**: 2026-11-21
- **评审对象**: docs/pilots/research/ 全部产物 + execution/phase-3.1-brief.md + execution/transfer-registry.md P3.x 纪律段
- **评审方式**: 独立只读；未修改 src/、未提交、未启动 daemon/三门验证、未调用真实模型
- **注意**: execution/phase-3.1-report.md 为旧 T3.1 实施报告（与 phase-3.1-report.t31-legacy.md 逐字节相同），不作为本轮依据；本轮以 docs/pilots/research/ 实际产物为准

## 逐题回答

### 1) 13 源齐全性与主张可回指性

**齐全，三处一致。** sources.json 计划 13 源；run-202611210153-summary.json 的 outcomes 13 条全部 RECORDED；report.md §1 来源表的 evidenceId/URI/字节数与 summary.sources 逐条吻合（抽查 13/13：如 langgraph-human-in-loop 33,806 字节、gwe_sKX8M-VrV6klYCVN，两处一致）。总字节 296,901（手动加总 13 项），预算内（≤2,000,000）。

**主张-来源双向互查成立。** analysis/*.json 五件共 63 条主张的全部引用 ID ∈ 13 个已落证 evidenceId，无悬挂引用；反向 13 个 evidenceId 每源至少被 1 条主张引用。服务层强制存在：src/services/research-evidence.ts:316 以 `ids.length === 0` 判定 unknown，与 README 声明的口径一致。

**无法复核的缺口（明示）**:
- raw.md / facts.md / analysis-input.json 未随产物交付（report.md §0 声明综合范围以 analysis-input.json 为准，但该文件不在 docs/pilots/research/ 内；rail 拆除时随 /private/tmp 删除）。回指链止于 contentHash + URI + 事实摘要，独立重验需重新抓取 URI 对原文复算。
- 两处哈希由 driver 实测代填（run-202611210153-receipts.jsonl 第 14、19 行"回报哈希/字节与实测不符→实测值代填（发现 K 口径）"），留痕透明，采集器自述"留空未编造"与最终 contentHash 并存的措辞小矛盾不影响可信度。
- r-0147 代 13 源全 FAILED 的事实可复核，但失败原因只记录了被截断的 worker-start 命令行（止于 `--repo /private/tmp/gov-p31-202611210`），根因细节不可考。

### 2) 事实与 unknown=true 的适配度假设是否分清

**分清。** 8 条 unknown=true 全部是 005.json 中空引用的 gov 适配主张（三资源映射、PARKED 迟到来源、证据粒度开销、UNCERTAIN 兼容、第二认领 fencing、operation-resume 收敛、评级假设、自动重试影响），与 55 条有源事实主张在数据结构层面分离。报告三处口径一致：§0 头部声明、§2 各节"对 gov 的研究含义（未知）"段、§4 表头"都是待验证假设……不是实测数据，也不能作为工期或采购依据"。未发现把成本/复杂度误写成实测结论的情况。

### 3) continue-experiment 决定 / 未解决问题 / 适配度比较 vs 简报 accept rule

**满足。** 决定 continue-experiment 与报告 §6 一致，有 decisionEvents 落证（evidenceId gwe_JrSjgIqde8qptCtL，decidedBy p31-coordinator）；未解决问题 12 条（§5）覆盖三资源映射、PARKED 写后语义、UNCERTAIN 判定与解除、第二认领 fencing、资源不清理、唯一恢复面、证据粒度开销、重试预算守恒、历史轮换与审计、副作用安全、迁移成本实测、评估有效性；适配度比较 = §3 四轴对照表 + §4 九系统评级表 + 横向判断三条。瑕疵：决定理由引用的"54 条有据主张"数字错误（实为 55），见 Important-1。

### 4) 过程纪律

- **无自动合并**：summary merges:0；driver 终态断言 merges!==0 即抛（research-pilot.ts:1383-1385）。
- **无自动部署**：driver 无 deploy 路径（grep merge/deploy 仅命中合并断言与摘要字段）。
- **令牌掩码**：写入层掩码（MaskingLedger.record → maskDeep，TOKEN_RE /govt_[A-Za-z0-9_-]+/g，research-pilot.ts:87-91）；三件 receipts 全量扫描仅见 govt_MASKED；`~/.cenv/*.json` 内容零出现（仅绝对路径出现在 anomaly 记录，属文档化注入机制，非凭据）。
- **配额排窗一等约束**：run-0142 连续 2 个来源故障即 stopSource→PARKED + 写中断点（QUOTA_WALL_CONSECUTIVE=2，research-pilot.ts:68），撞墙不硬顶；receipts 内无 429 强顶记录；burr-durable 一次超时（exitCode=124）经"回报核验未过→修正重令"重试成功，程序正确。
- **judge 接线归 P3.2**：本试点未涉及，与简报一致。
- **串行纪律**：13 源严格串行（receipts 时间线逐源首尾相接）；与三门验证时间窗不相交（p2-3-gate 日志为 11-17 19:16-19:20，试点为 11-21 01:42-03:10）。
- **src/ 零触碰**：git status 中 P3.1 足迹仅 `?? docs/pilots/`；deploy/nix×2 与 test/unit/nix-env.test.ts 的未提交改动时间戳为 11-21 11:16-11:17 且注释自指"P0.6 评审 M-1 回归"，属并行 P0.6 收尾，不在 P3.1 范围。
- **缺口（非违规）**：收尾段回执未拷入 receipts/（Important-2）；/tmp 有少量残留（Minor-3）。

### 5) 预算核验

maxSources 13/16；maxSourceBytes 296,901/2,000,000；maxWallSeconds：run-0153 从 01:53:05Z 到 03:10:22Z ≈ 4,637s/14,400。三项均合规。task-spec.json 与 driver buildSpec() 形状一致（schemaVersion 2、同一 problem 文本、同一预算），runRoot 指向 0153 代。

## 发现清单

### Critical

无。

### Important

1. **报告主张计数与服务层权威计数不符（可复核的事实错误）**。report.md §0 与 §6 两处称"54 条有据主张、8 条未知主张"；实际 analysis/*.json 五件合计 63 条（001:12 + 002:14 + 003:12 + 004:14 + 005:11），其中 unknown=true 8 条 → 有据 **55** 条。run-202611210153-summary.json 的 claimsTotal=63 / unknownClaims=8 与文件实数一致。误差源头是分析器自述（receipts line 65 stdoutTail"已生成54条有据主张、8条unknown"），报告照抄未与服务层计数核对。§6 决定理由以该数字为证据权重；虽不翻转 continue-experiment 结论，但终稿该数字必须改正或在报告内注明以服务层计数为准。
2. **已交付回执缺收尾段，"场景结束即拷 receipts"未闭环**。runAnalysisAndFinish 的次序为先 writeJson(summary) + copyReceipts，后 removePilotTrustSeeds / teardownRailSafe 并 record "rail 收尾"与"试点收尾（rail 拆除+残留核对）"（research-pilot.ts:1428-1435 区段）。三份 shipped receipts 全部截止于收口前一步（0153 止于"决定+终审收口"），拆除与残留核对回执只存在于未随仓库交付的 /tmp ledger（/private/tmp/gov-p31-ledger-202611210153-ZCTQNz/receipts.jsonl 末两行：teardownErrors:[]、railTmpStillExists:false）。实测 rail 本体已清（两个 rail tmpRoot 均已删除），但 shipped 证据无法自证清理成功——这正是 transfer-registry P0.4 I1（"s2 PASS 提交内不可复核"）要防的同类缺口。修法：driver 把 copyReceipts 移到 teardown 记录之后；本轮可把现存 ledger 尾部补拷进 receipts/ 随 finalize 提交。

### Minor

3. **/tmp 残留 5 项**：3 个 ledger 目录（gov-p31-ledger-202611210142-JsW4iM、-r202611210147-tDoDq0、-202611210153-ZCTQNz）+ 2 个采集器 hash 脚本（gov-p31-hash.py、gov-p31-hash-helper.py，引用已删 raw.md 路径）。rail 本体已清，残留为临时垃圾但真实存在，建议 finalize 时顺手清理。
4. **决定事件理由失实**：summary decisionEvents 记"草稿未携带结构化建议；按证据面保守取 continue-experiment"，但分析器 stdoutTail 明确"建议continue-experiment"。driver 的 outcome/rationale 正则（research-pilot.ts:1362）未匹配分析器 JSON 的 summary 字段形态而走了 fallback。终局 outcome 相同，理由记载与事实不符，影响 decision 证据的可信度叙述。
5. **两代运行谱系未在 README 交代**：0142（连续 2 故障→quota-wall 中断点，注意该原因标签把 E_ORCA_CALL_FAILED 记成"疑似撞配额窗"，实为 Orca 派发失败，行为保守合规、标签欠准）→ r-0147（resume 后 13 源全 FAILED，决定 shelve）→ 0153（fresh run，本地子进程承载通道 worker，continue-experiment 收官）。receipts/ 内 r-0147-summary 的 shelve 与 0153-summary 的 continue-experiment 并存，README 产物索引未指明权威终局是哪份，独立读者可能误用 shelve 版。
6. **analysis-input.json 与 13 份 facts.md 未交付**：报告以 analysis-input.json 为综合范围依据，但产物集不含该文件与原始事实件（rail 拆除即删），回指链止于 contentHash+URI+摘要。属设计取舍，但应在 README 明示"原始件不随产物保留，可凭 contentHash 对重新抓取件复算"。
7. **完成态收尾未齐（评审时点状态）**：docs/pilots/ 未跟踪；简报约束 6 要求的单次提交（docs(pilot): research pilot evidence）与 execution/phase-3.1-report.md 终稿未落——该文件仍是旧 T3.1 内容（今日 09:26 已复制 .t31-legacy.md 副本备位）。若流程为评审通过后 finalize，则不构成违规；但 finalize 必须补齐提交与报告，否则完成定义不满足。

## 结论

证据链整体扎实：13 源全落证且三处一致、主张双向互查无悬挂、事实/假设分层干净、适配度比较与未解决问题清单满足 accept rule、过程纪律无违规（无自动合并/部署、令牌掩码到位、配额停车合规、串行）。两处 Important 均属 finalize 阶段可低成本修复（改一个数字、补拷收尾回执并修 driver 拷贝次序），不推翻 continue-experiment 决定及其证据基础。判定 **APPROVE_WITH_CONCERNS**：建议 finalize 时顺手修复 Important-1/2 与 Minor-3/4，其余登记入册即可。

---

# 增量核验（2026-11-21 finalize 后）

- **对象**：finisher 提交 `da2b01e`（docs(pilot): research pilot evidence，19 文件）+ 追加提交 `7f71f1b`（docs(pilot): note offline-revalidation limit for raw artifacts，仅 README 与 phase 报告各一处措辞强化）
- **结论**：**FIXES_VERIFIED** —— 原评审 2 Important 全部修复并复核一致；Minor-3/4/5/6 处置到位（Minor-4 为 FIXED_WITH_NOTE）；提交纯净未混入 P0.6；4 条非阻塞开放项登记如下
- **方式**：只读增量核验；未改代码、未重跑模型、未触碰 src/ 与 receipts 原件

## 逐项核验

### Important-1 计数 55 — FIXES_VERIFIED

report.md 两处已改：§0 现文"本批笔记共有 **55 条有据主张、8 条未知主张**（服务层计数：analysis/*.json 五件合计 63 条主张，减去 8 条 unknown=true）"；§6 决定理由同口径改写。与 `run-202611210153-summary.json`（claimsTotal=63 / unknownClaims=8，stats 未动）及五件 analysis 实数（12+14+12+14+11=63，末 8 条空引用 unknown=true）三方一致。analysis/*.json 本体未改（wc 行数与 git --stat 加总行数逐件对得上）。

### Important-2 收尾回执 + driver 次序 — FIXES_VERIFIED

- 新增 `receipts/run-202611210153-finalize-receipts.jsonl`（2 行），内容与评审时我在 /tmp ledger（gov-p31-ledger-202611210153-ZCTQNz）亲见的尾行逐字节一致（rail 收尾 errors:[] @03:10:22.242Z；试点收尾 teardownErrors:[] railTmpStillExists:false @03:10:22.243Z）；主回执 67 行未动，README 修整记录第 2 条如实标注"逐字节核真，非重跑产物"。
- driver 的 copyReceipts 已移到 teardown 记录之后（research-pilot.ts:1434-1438：removePilotTrustSeeds → teardownRailSafe → record 试点收尾 → copyReceipts），未来 DONE 路径收尾段随拷贝入库。
- 实测 /private/tmp/gov-p31-* 全清（3 ledger + 2 hash 脚本均无）。

### Minor-3 /tmp 清理 — FIXES_VERIFIED

评审记录的 5 项残留全部清除；finisher 收尾只读核查与评审独立观察一致（仅余 0 字节 claude-501 会话标记目录，无文件内容）。

### Minor-4 决定理由 — FIXED_WITH_NOTE

- driver 决定提取已改两层：严格 outcome/rationale 正则 → "建议<outcome>"摘要行形态匹配 → 事实相符的保守回退（"草稿未携带可识别的结构化建议或建议行"），回退措辞不再失实。
-  shipped summary 的 decisionEvents 理由已按分析器实际回报改记（"分析器草稿明示建议 continue-experiment……按该建议决定"），该改记内容与未触碰的回执 line 65 stdoutTail 可互证；原失实措辞逐字保留在本评审的 da2b01e 提交版本中，README 修整记录第 3 条双向披露。
- **NOTE**：这是对已交付终局证据面的原地改记（非 addendum）。结论上它让记录更接近可核验事实且全程披露，可接受；但形成"回执可事后修正"的先例，与 I2"场景结束即拷、不再变动"的纪律存在张力。今后回执类修正应沿用 finalize-receipts.jsonl 的增补文件模式，不改已入库文件。

### Minor-5 README 三代谱系 — FIXES_VERIFIED

README 新增"运行谱系（三代运行，注意权威终局）"表：0142（quota-wall 中断点，标注原因标签欠准）/ r-0147（shelve，明标"中间态，非权威终局""请勿引用"）/ 0153（continue-experiment，明标"权威终局"），并声明权威证据面以 0153-summary 为准。独立读者误用 shelve 版的风险已关闭。

### Minor-6 原始件留存边界 — FIXES_VERIFIED

README"原始件留存边界"节 + phase-3.1-report.md"评审遗留限制"节明示：analysis-input.json 与 13 份 facts.md/raw.md 原件灭失、产物不可离线重验、唯一复验路径为重新抓取 URI 在线复算 contentHash（两源 driver 实测代填以留痕为准）、不得离线伪造。`7f71f1b` 把初稿偏乐观的"可复算重验"收紧为"不可离线重验"，与评审口径一致。该 Concern 按设计接受：hash+URI 锚是研究试点的既定取舍，现已精确成文。

### phase-3.1-report.md 覆盖与 t31-legacy 保留 — FIXES_VERIFIED（含 1 条开放项）

execution/phase-3.1-report.md 已覆盖为新 P3.1 实施报告（Status DONE、引用本评审、merges:0/无部署/资源清理/验证面齐备），7f71f1b 再补遗留限制段；旧 T3.1 全文保留于 execution/phase-3.1-report.t31-legacy.md（磁盘在、未删除，新报告明示其路径）。

### 提交纯度 — FIXES_VERIFIED

da2b01e 19 文件全部位于 docs/pilots/（17）+ execution/（phase-3.1-report.md、phase-3.1-review.md）；7f71f1b 仅动 docs/pilots/research/README.md 与 execution/phase-3.1-report.md。两提交均无 src/deploy/test/package 路径；P0.6 三项（deploy/nix/README.md、deploy/nix/gov-nix、test/unit/nix-env.test.ts）仍为工作区未提交改动，未混入。本评审文件在 da2b01e 内的版本与评审原件逐字节一致（REVIEW_UNCHANGED）。

## 非阻塞开放项（登记入册，不要求本轮回补）

1. **t31-legacy 仅存本地**：execution/.gitignore 为 `*`（全目录忽略），phase-3.1-report.md 在本轮之前从未被跟踪（da2b01e~1 无此路径），故旧 T3.1 文本的唯一副本是未跟踪且被忽略的 phase-3.1-report.t31-legacy.md；git 历史无法恢复。建议 `git add -f` 入库或复制到 docs/ 受管区，否则工作区清理即失传。
2. **PARK 分支仍有尾行时序残留**：driver 停车分支在 copyReceipts 之后才 record"停车中断点已写"（research-pilot.ts:1166），未来 PARK 运行的已拷回执仍会缺这 1 行（checkpoint JSON 本身在拷贝前已写盘，实体证据不受影响）。改法与 I2 相同，随下次 driver 触碰顺手修。
3. **reportBytes 回执与终稿字节数脱节**："分析+报告落证"回执记 reportBytes=25252，finalize 改正后 report.md 实为 25,427 字节（+175 即两处计数改写）。回执是历史测量值、不改是对的，但 README 修整记录可补一句注明该差值，免得后人拿 25252 对文件验哈希生疑。
4. **两次提交 vs 简报"一次提交"**：7f71f1b 是评审遗留限制的措辞强化，动机正当、diff 极小（+4/-2）；与简报约束 6 的"一次提交"字面有出入，按"披露完整性优先"接受，不再合并。

## 增量结论

原评审 2 Important、4 Minor 处置全部复核一致，P0.6 隔离干净，离线重验边界成文。**增量判定：FIXES_VERIFIED**，P3.1 可勾销收官；开放项 4 条均为登记级，随 transfer-registry 或下次 driver 触碰处理即可。本增量段系工作区追加（使 execution/phase-3.1-review.md 相对 da2b01e 呈 modified），提交与否交控制器定。
