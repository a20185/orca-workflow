# P3.5 执行报告：文档定稿与最终复核包

- **任务**：`execution/phase-3.5-brief.md`（计划 P3.5 节逐字＋控制器补充约束）
- **基线**：`1f69f83`（P3.4 返修定稿，FIXES_VERIFIED）
- **执行**：p3-5-implementer，2026-11-21
- **状态**：DONE（待独立 Opus 终审）

## 产出（一次提交）

修改 5 件＋创建 2 件（计划 Files 清单全兑现）：

1. **governance-design.md**（v0.4→v0.5）：新增 §16「工作流类型设计（定稿）」——TaskSpec v2 判别联合与 v1 读取分支兼容、按类型状态机（研究五态/实验六态全迁移边、业务终态不走 MERGED）、证据四类、runRoot/artifactRoot 资源语义、按类型预算、工程风险分级评审（riskLevel 覆盖 complexity）、模型通道与路由定稿口径（D1–D6）、会话证据对照结论；§17 参考资料顺延。§1–§15 治理内核语义零改动。
2. **governance-tasks.md**（v0.4→v0.5）：头部新增「实施状态（2026-11-21 收官）」——23 任务全部完成、G0–G12 保持、workflow-profiles 承接关系、开放转移唯一真源指针。任务定义本体未改。
3. **workflow-profiles-plan.md**（v1→v1.1）：头部新增「§0 执行状态」——P0.1–P3.5 全阶段定稿提交与评审结论表；§11 开工前 6 项与交付前 8 项检查全部勾选并附证据指针。
4. **governance-review.md**（v0.2→v0.3）：§0 保留 2026-11-07 原文＋追加收官状态框注；§9.1/9.2/9.3/9.4 按实施结果重写；§10 边界逐条标注实测确认＋新增工作流类型边界。
5. **governance-review.html**：头部 meta/callout 更新为收官态；图 6 进度条四节点全绿（验证/代码+测试/真实试点/三类工作流）；探针清单改为结果表述；开放缺口如实显示 9 条登记。
6. **docs/research/session-workflow-analysis.md**（新建）：设计期六条会话假设逐条对照试点实测（5 成立/1 候选地位未变）、四条证据边界检验、四条试点新增事实（R2 载体缺口、内容寻址门价值、R1 摘要缺口、阴性结果强制保留）。
7. **execution/review-package.md**（新建，强制 add 入库）：全阶段 45 提交清单、16 项评审结论汇总、转移终态 10 闭合/9 未闭合、四门终跑计数、资源清理证据、G0–G12＋WP-G0–G10 证据指针、终审核对清单。只登记事实，无自评结论。

另：`execution/transfer-registry.md` 终态盘点（每条经 src 实据复核，勾选或如实标注「未闭合＋原因」，无静默删除）；`execution/phase-3.5-gate-*.log` 四份门禁日志。

## 验证门（四门串行全过）

| 门 | 计数 | EXIT |
|---|---|---|
| pnpm check | 503 tests / 502 pass / 0 fail / 1 skip | 0 |
| pnpm test:integration | 105/105 | 0 |
| pnpm test:isolation | 38/38 | 0 |
| pnpm test:conformance | 11/11 | 0 |

与 P3.4 基线逐门一致（纯文档阶段零代码改动，基线不漂移即回归证据；check 含 metrics 30/30 deepEqual，证实 summaryId 与 HEAD 输入集一致）。

## Accept rule 逐条对照

1. **文档与实际接口一致**——§16 全部字段名/状态名/语义取自 src 现行实现（workflow-spec.ts / workflow-profiles.ts / review-gates.ts / model-channels.ts / evidence.ts / api.ts 逐项核对）；review-package §7.2 给终审抽查锚点。
2. **研究/实验/工程边界一致**——设计 §16.2/16.4、评审说明 §10、计划 §0、会话分析 §1 五处同一口径：研究实验不自动合并不走 MERGED、工程按 riskLevel 分档、双闸门建议保留。
3. **旧 v1 行为未被改写**——本阶段零 src/test 改动（diff 可核）；文档层 v1 兼容表述与 P1.1/P2.3 评审结论一致。
4. **没有未处置的中高严重度问题**——全阶段评审 Critical 均为 0；Important 全部修复（FIXES_VERIFIED）或登记转移；未闭合 9 条全部为 Minor/登记级/平台缺口（transfer-registry 逐条附原因与修法）。

## 控制器补充约束遵守

- **A（docs/pilots/ 纪律）**：本阶段未触碰 docs/pilots/**（本提交文件清单可核），按纪律无需重跑 writeEvaluationSummary；check 门 metrics deepEqual 绿即 summaryId 一致性的直接证据。
- **B（路由口径）**：所有入文档的路由表述均为定稿口径——D1–D3 暂缓、D4–D5 拒绝、D6 条件重复、唯一默认建议=维持控制器显式指派；无任何「已采用某默认通道」表述（design §16.5 / review §10 / plan §0 / analysis §1#6 四处一致）。
- **C（review-package 只登记事实）**：全文为清单、计数、指针与文件行号锚点；无通过/合格类自评措辞，终审判断留给独立 Opus reviewer。
- **D（自主决定记录）**：两处自主裁量——①transfer-registry 过程纪律类条目（双驱动实证、finalize-receipts 模式）按「闭合（过程纪律形态）」勾选并注明闭合形态非代码；②历史 /tmp 残留不清理（会破坏 conformance 基准一致性，tmpRemoved 转红），如实登记交控制器终检裁量。

## 资源核查

- 本轮新增 /tmp 项 0、gov- 容器 0、测试进程 0、jj workspace 0；conformance round-21 delta 全空。
- /tmp 历史项（P3.2 取证 rail 按裁定保留、P0.4/P3.1 零散遗留、guard 固定夹具输出）为前阶段账本已登记项，不属本阶段清理范围。

## 遗留与移交

- 独立 Opus 终审：读 `execution/review-package.md`＋全量 diff（fde6ed9..HEAD）；中高严重度未清零不得宣称完成。
- 终审通过后控制器：资源清理终检 → CronDelete 监控 cron → 向用户一句话总结。
