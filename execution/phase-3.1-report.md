# Phase 3.1（P3.1）实施报告 —— 探索型研究试点（同类 agent 编排系统的预算准入与中断恢复语义）

- **Status**: DONE
- **任务**: workflow-profiles-plan P3.1（简报见 `execution/phase-3.1-brief.md`；独立评审见 `execution/phase-3.1-review.md`，结论 APPROVE_WITH_CONCERNS 0C/2I/6M）
- **产物根**: `docs/pilots/research/`（本文件覆盖旧 T3.1 文本；旧内容由 `execution/phase-3.1-report.t31-legacy.md` 保留，未删除）

## 范围

按简报 Files/Outputs 交付：创建 `docs/pilots/research/`，含来源清单（`sources.json`）、任务书（`task-spec.json`）、研究报告（`research/report.md`）、分主题分析笔记（`research/analysis/*.json` 五件）、运行回执与终局证据面（`receipts/`）、试点驱动（`driver/research-pilot.ts`）与 README（含运行谱系、原始件留存边界、评审修整记录）。调研问题为控制器择定的候选 A：可比 LLM-agent 编排/工作流系统如何设计预算准入、停车与证据保留、确定失败与结局不确定的区分、恢复入口。

试点在报告后结束，未产生代码或实验改动（无自动合并：`merges:0` 且 driver 终态断言非零即抛；无自动部署：driver 无 deploy 路径）。

## 真实通道与回退

- **采集**：GLM（`~/.cenv/glm.json` 绝对路径注入，内容不读取），agent Command 形态 `claude --settings <abs>`。
- **分析**：KIMI（`~/.cenv/kimi.json`），同形态。
- **回退说明**：三代运行谱系见 README。0142 代连续 2 个来源故障触发配额停车（quota-wall 中断点）；r-0147 代 resume 后 13 源派发全部失败（Orca `worker-start` E_ORCA_CALL_FAILED），按验收规则零来源形态决定 shelve（中间态，非权威终局）；0153 代 fresh run，改由本地子进程承载通道 worker，13 源全 RECORDED，决定 continue-experiment（权威终局）。评审确认该回退行为保守合规。

## 13 源与计数

- **来源**：13/16（计划 13 源全部 RECORDED，三处一致：sources.json、summary outcomes、报告 §1 来源表逐条吻合）；总字节 296,901/2,000,000；墙钟约 4,637s/14,400（run-0153 01:53:05Z→03:10:22Z）。13 源严格串行，与三门验证时间窗不相交。
- **主张**：服务层计数（`buildResearchClaimIndex` 双向互查）五件分析笔记合计 **63 条主张，unknown 8 条，有据 55 条**（001:12、002:14、003:12、004:14、005:11）。全部引用 ID 落在 13 个已落证 evidenceId 内，无悬挂；反向每源至少被 1 条主张引用。8 条 unknown 全部是 005.json 中无源引用的 gov 适配假设，与有据事实分层。
- **计数更正**：分析器自述"54 条有据主张"为草稿自报数，与服务层计数不符；研究报告 §0/§6 已按服务层口径修正为 55（评审 Important-1）。

## 决定

**`continue-experiment`**（decidedBy `p31-coordinator`，evidenceId `gwe_JrSjgIqde8qptCtL`，理由与决定事件见 `receipts/run-202611210153-summary.json`）。理由：55 条有据主张确认分层预算、检查点/事件历史/动作后状态保留、自动重试、稳定身份恢复、副作用去重等可实验机制；8 条 unknown 主张集中在 gov 三资源映射、PARKED 迟到来源、UNCERTAIN 第二认领阻断与资源保留、operation-resume 唯一入口、迁移成本与复杂度。证据足以继续小规模实验，不足以 adopt/to-engineering，也不应 shelve。决定理由已按分析器真实建议（"建议continue-experiment"，见 0153 回执 stdoutTail）修正，原 fallback 误记"草稿未携带结构化建议"不属实（评审 Minor-4）。

## 评审修整（finalize 阶段，依 execution/phase-3.1-review.md）

1. **Important-1**：报告 54→55，全文无旧口径残留；与 summary `claimsTotal=63`/`unknownClaims=8` 一致。
2. **Important-2**：0153 收尾段回执（rail 收尾、试点收尾，railTmpStillExists:false）原件核真后从 /tmp ledger 逐字节补拷为 `receipts/run-202611210153-finalize-receipts.jsonl`；driver `copyReceipts` 已移到 teardown 记录之后，未来运行收尾段随拷贝入库、可自证清理。
3. **Minor-3**：/tmp 残留 5 项（3 个 ledger 目录 + 2 个采集 hash 脚本）在证据入库后清理，未做全局 /tmp 清理。
4. **Minor-4**：summary 决定理由改为与真实分析器建议一致；driver 决定提取补"建议<outcome>"摘要行形态匹配，最后才走保守回退，不重跑模型。
5. **Minor-5**：README 补三代运行谱系与各自摘要文件，标明 0153 continue-experiment 为权威终局、r-0147 shelve 版不可误用。
6. **Minor-6 登记入册**：README 明示 analysis-input.json 与 13 份 facts.md/raw.md 不随产物保留。finalize 收尾时已只读核查既有 /tmp 工作区：两个 rail tmpRoot 随拆除删除（`railTmpStillExists:false` 回执为证），ledger 目录仅含 receipts.jsonl，/private/tmp 下仅存 0 字节的 claude-501 会话标记目录（无任何文件内容）——**原件确认灭失，产物不可离线重验**；唯一复验路径是重新抓取 URI 在线对原文复算 sha256 与字节数比对 contentHash，不得离线伪造。

## 资源清理

rail 本体两个 tmpRoot 已删除（`railTmpStillExists:false`，补拷回执为证）；3 个 /tmp ledger 目录与 2 个采集 hash 脚本已清理；`~/.cenv/*.json` 内容零进入产物（仅绝对路径出现在 anomaly 记录，属文档化注入机制）。src/ 零触碰，P0.6 并行改动未纳入本任务。

## 未解决问题

研究报告 §5 共 12 条，覆盖：三资源映射计量阶段、PARKED 写后迟到来源语义、UNCERTAIN 判定与解除、第二认领 fencing、资源不清理范围、operation-resume 唯一恢复面封装、证据粒度与开销、重试预算守恒、历史轮换与审计连续性、副作用去重、迁移成本实测、评估有效性。全部为待验证假设，不能作为工期或采购依据。

**评审遗留限制（明确登记）**：原始件（analysis-input.json、13 份 facts.md/raw.md）已确认灭失，本批产物**不可离线重验**；主张-来源回指链止于各行 contentHash + URI + 事实摘要，独立重验必须重新抓取 URI 在线复算（0153 代两源 contentHash 为驱动实测代填，复算时以实测留痕为准）。r-0147 全败根因细节不可考（仅截断的 worker-start 命令行）。二者均不翻转 continue-experiment 决定。

## 验证

- 交付物完整：13 源回执/摘要/报告/分析笔记/收尾回执齐备，令牌掩码全量扫描仅见 `govt_MASKED`。
- 仓库 `pnpm run typecheck` 通过；driver 单文件 tsc 检查（含 node types）零错。
- 评审发现全部处置：I-1/I-2/M-3/M-4 已修，M-5/M-6 已登记入册，其余无遗留。
