# P3.1 探索型研究试点：同类 agent 编排系统的预算准入与中断恢复语义

- **任务**：workflow-profiles-plan P3.1（探索型研究试点；简报见 `execution/phase-3.1-brief.md`）
- **日期**：2026-11-21（用户已授权 P3 全线真实模型试点）
- **调研问题（控制器择定，候选 A）**：可比的 LLM-agent 编排/工作流系统（LangGraph、Temporal、CrewAI、AutoGen、Airflow、Prefect、Argo Workflows、Burr 等）如何设计多阶段任务的预算准入（调用数/token/字节/墙钟）、单步卡住或超时时的停车与证据保留、以及「确定失败 vs 结局不确定」的区分与恢复入口？
- **相关性**：直接对照 gov 研究流程最独特的设计面——`beforeSource` 预算准入、PARKED 保留证据并接收迟到来源、UNCERTAIN 阻断第二认领、`operation-resume` 唯一恢复面；并为 transfer-registry 的 recovery.ts 必修批（重派丢 executor 阶段通道、accept 旁路规格门）提供业界修复口径参照。

## 运行形态

- **流程载体**：P2.1 研究流程（`src/services/research.ts` 五态机 COLLECTING→ANALYZING→DECISION_REVIEW→DONE/PARKED）。
- **通道**：GLM（`~/.cenv/glm.json`，绝对路径注入，内容不读取）＝采集（collector）；KIMI（`~/.cenv/kimi.json`）＝分析（analyzer）。agent Command 形态 `claude --settings <abs>`（P1.3 挂账 4 的真实 Orca 链路首验）。
- **预算**：maxSources=16 / maxSourceBytes=2,000,000 / maxWallSeconds=14,400（任务书冻结，`task-spec.json`）。
- **驱动**：`driver/research-pilot.ts`（P0.4 驱动模式的研究变体：放置桥 + 回执账本 + 独立核验）。采集串行（独占 Orca daemon，串行纪律）。
- **证据纪律**：采集只记来源事实（raw.md sha256/字节/URI/事实摘要）；分析主张必须引用现行 source 证据 ID，无源断言标 unknown（服务层强制）；来源与主张双向互查（`buildResearchClaimIndex`）。

## 运行谱系（三代运行，注意权威终局）

| 代 | 回执/摘要 | 结局 | 说明 |
|---|---|---|---|
| 0142 | `receipts/run-202611210142-receipts.jsonl`、`run-202611210142-checkpoint.json` | quota-wall 中断点 | 连续 2 个来源故障触发 stopSource→PARKED，写中断点待 resume。注意 checkpoint 原因标签记为"疑似撞配额窗"，实为 Orca 派发失败（E_ORCA_CALL_FAILED），行为保守合规、标签欠准。 |
| r-0147 | `receipts/run-202611210142-r202611210147-receipts.jsonl`、`run-202611210142-r202611210147-summary.json` | shelve（**中间态，非权威终局**） | resume 后 13 源派发全部失败（同一截断的 worker-start 命令行），零来源完成，按验收规则形成 shelve 决定。**独立读者请勿引用该 shelve 版作为试点结论。** |
| 0153 | `receipts/run-202611210153-receipts.jsonl`、`run-202611210153-summary.json`、`run-202611210153-finalize-receipts.jsonl` | continue-experiment（**权威终局**） | fresh run；本地子进程承载通道 worker，13 源全 RECORDED，决定 continue-experiment。 |

权威证据面以 `run-202611210153-summary.json` 为准；上面两代的摘要文件仅作谱系留档。

## 产物索引

| 路径 | 内容 |
|---|---|
| `sources.json` | 来源计划（13 个目标来源 + 四轴提取口径） |
| `task-spec.json` | 实际声明的研究任务书（v2 research） |
| `research/report.md` | 研究报告（recordReport 落证，含内容哈希回执） |
| `research/analysis/*.json` | 分主题分析笔记（recordAnalysis 落证；五件合计 63 条主张，unknown 8 条） |
| `receipts/run-*-receipts.jsonl` | 全程回执（govt_* 令牌已掩码） |
| `receipts/run-*-summary.json` | 终局证据面（来源清单/主张统计/决定事件） |
| `receipts/run-*-checkpoint.json` | 配额中断点（如发生；`--resume` 续跑） |
| `receipts/run-202611210153-finalize-receipts.jsonl` | 0153 收尾段补拷：rail 收尾与试点收尾（rail 拆除+残留核对，railTmpStillExists:false），原件在 /tmp ledger，评审 Important-2 补拷入库 |

## 原始件留存边界

报告综合范围以 `analysis-input.json` 与 13 份 `facts.md`/`raw.md` 为准，但这些原始件位于临时 runRoot，rail 拆除时即随 /tmp 删除，**不随产物保留**。finalize 收尾核查已确认原件灭失（ledger 目录仅含 receipts.jsonl；/private/tmp 仅存 0 字节会话标记目录，无文件内容），因此产物**不可离线重验**；回指链止于各行 `contentHash` + URI + 事实摘要，唯一复验路径是重新抓取 URI 在线对原文复算 sha256 与字节数比对。0153 代两源（temporal-continue-as-new、langgraph-human-in-loop）的 contentHash 由驱动实测代填（采集环境拦截全部哈希命令），留痕见回执。

## 评审修整记录（2026-11-21 finalize，依据 execution/phase-3.1-review.md）

1. **Important-1**：研究报告有据主张计数已由分析器自述口径改为服务层计数——55 条有据（63 合计 − 8 unknown），与 summary `claimsTotal=63`/`unknownClaims=8` 一致。
2. **Important-2**：driver 的 `copyReceipts` 已移到 teardown 记录之后（收尾段随拷贝入库，未来运行自证清理）；本轮把 0153 现存 ledger 收尾尾行补拷为 `run-202611210153-finalize-receipts.jsonl`（逐字节核真，非重跑产物）。
3. **Minor-4**：`run-202611210153-summary.json` 决定理由原为 driver fallback 误记"草稿未携带结构化建议"；分析器实际回报"建议continue-experiment"（见 0153 回执 stdoutTail），摘要理由已按实修正；driver 决定提取已补"建议<outcome>"摘要行形态匹配，避免再走失实兜底。
4. **Minor-3**：/tmp 残留（3 个 ledger 目录 + 2 个采集 hash 脚本）已在证据入库后清理。

## 过程纪律（transfer-registry「P3.x 试点简报必含」落实）

1. 回执场景结束（含中断）即拷入 `receipts/`；
2. 回执写入层掩码 `govt_*` 令牌；
3. 配额排窗一等约束：连续供应商故障即停车（stopSource→PARKED，证据保留）+ 写中断点，撞 429 不硬顶；
4. judge 生产接线归 P3.2（本试点不涉及）。
