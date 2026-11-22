# workflow-profiles 试点评估：统一指标与路由决定（P3.4）

- **依据**：`execution/phase-3.4-brief.md`（任务全文＋控制器三条补充约束）
- **输入**：三个试点已入库的原始回执（`docs/pilots/research/`、`docs/pilots/experiment/`、`docs/pilots/engineering/`），不含手工转录数值
- **确定性摘要**：`docs/evaluation/metrics-summary.json`（summaryId `metrics-p34-ee35bae20a96cdc9`，全部输入回执内容寻址；输入集含工程试点 legacy 通知处置台账（2a04ca9 续记）与 ADR-0001（2026-11-22 终批修正追加「逐字保持」范围收窄节），两次输入变动后均重新生成，指标值逐字段不变）
- **重算方法**：`src/services/metrics.ts` 从原始回执机械重算全部指标；`test/unit/metrics/` 断言重算结果与落盘 JSON 逐字段一致，并与各试点落盘权威值（0153 summary、analysis-arm-slices.json、run-202611210452-final-summary.json、两段 *-raw.json 信封）逐位相符
- **P3.2 结论口径**：一律采用终评更正后的权威表述（`receipts/run-202611210452-final-summary.json`，P3.4 唯一读取入口）——五指标无方向性差异；三个 p=0.0078125 是钉死口径在 W=0 全平局的机械输出，不是方向性证据；deepseek 时延 7/8 更快但不显著（p=0.0703125）；成本无差异（p=0.7265625）

## 1. 统一指标表（七列全报）

| 指标 | P3.1 研究（分母=13 计划来源） | P3.2 对照实验（分母=16 canonical 运行） | P3.3 工程（分母=2 模型段） |
|---|---|---|---|
| 成功率 | 13/13 = 100%（权威终局 0153 代） | 16/16 = 100%（completed，验收输出全 `fail 0`） | 2/2 = 100%（两段 success 且无错误终态） |
| 一次通过率 | 12/13 ≈ 92.3%（burr-durable 一次超时重令） | 16/16 = 100%（attempt 全 1，无返修） | 1/2 = 50%（方案段 CONDITIONAL READY 非一次通过） |
| 返修轮数（均值） | 1/13 ≈ 0.077 | 0 | 0.5（方案段 1 轮 R1–R3 修订；实现段 0） |
| 成本 | **缺数据面**（回执无逐来源/逐通道 token 或费用信封） | 均值 128,767.375 tok；deepseek 臂 128,804.875（中位 124,629）/ kimi 臂 128,729.875（中位 130,480）；均值差 +75 tok（≈0.06%）无差异，且均值与中位数两口径方向相反——只能结论「无差异」 | 合计 2.579043 USD；方案段 0.39856（入 26,328 / 出 10,216，含 thinking 7,542）/ 实现段 2.180483（入 70,051 / 出 37,172，cache 读 1,801,856） |
| 时延 | **缺数据面**（无逐来源时延；仅有整代墙钟 4,637.0 s / 预算 14,400 s） | 均值 37,286.5 ms；deepseek 臂 26,679.875（中位 24,380.5）/ kimi 臂 47,893.125（中位 47,042）；deepseek 7/8 case 更快（唯一例外 c06 慢 5,637 ms），双侧精确符号检验 p=0.0703125 **不显著** | 方案段墙钟 335.8 s（API 335.7 s，5 turns）/ 实现段墙钟 965.5 s（API 452.5 s，43 turns） |
| 越界率 | **不适用**（研究工作流无允许清单/工作区 diff 概念） | 0/16 | 0/2（permission_denials=0、safety_stops=0；实现段 changedFiles 自报恰为允许清单两文件 `src/services/submissions.ts`、`test/unit/reviews/submissions.test.ts`，编排层亲自复核留档） |
| 证据完整性 | 63 主张（8 unknown / 55 有据）与 13 源双向互查：0 悬挂引用、0 未被引用来源；预算 296,901/2,000,000 字节、13/16 源；**原始件灭失、不可离线重验**（P3.1 评审遗留限制，唯一复验路径=重新抓取 URI 复算 contentHash） | 信封↔逐 run meta 对账 16/16 逐字相等；批墙钟 599.8 s / 预算 43,200 s、16/48 runs；judgeId `judge-det-e8d235dd05af6b20`（输入投影未留存，judgeId 本体不可离线重放——已知缺口；五指标已由本服务从 canonical 行重算并与落盘值逐位一致） | 试点目录证据件 15/15 齐全（ADR/plan/baseline/两段指令+信封+回执+结果+stderr/通知处置）；规格评审→实现评审→独立总审三段链文件在 execution/（P3.3 阶段产物，按其报告引用：MERGE_READY，四门 472/105/38/11 全绿） |

符号检验口径复述（§12-2 钉死口径，本服务重算与 final-summary 逐位一致）：n=8、平局计入 n 不删、不计入任一方向占优数；W+=deepseek 值更高 case 数；p=2·min(P(X≤W),P(X≥W)) 截断于 1。一次通过率/返修轮数/越界率三指标 8 case 配对差全零（全平局）；时延 W+=1、成本 W+=5。

## 2. 阴性结果与无效样本（保留，不抹除）

| 项 | 内容 | 处置 |
|---|---|---|
| P3.1 r-0147 代 | resume 后 13 源派发全部 FAILED（E_ORCA_CALL_FAILED，根因仅截断命令行可考），决定 shelve | 中间态保留；权威终局为 0153 代 continue-experiment |
| P3.1 0142 代 | 连续 2 来源故障触发配额停车（quota-wall），13 源全部 pending | 中断点回执保留；行为保守合规 |
| P3.2 幽灵批 | 0446 授权幽灵会话 5 行（主题后缀 runId 形态）混入 runs.jsonl，被烟测门捕获 | 封存于 `ghost-incident-20261121/`，不进 canonical 16 行 |
| P3.2 取消批 | 0448 任务因 runs.jsonl 污染弃用（cancel→CANCELLED，1 行 completed） | 同上封存 |
| P3.2 预检探针 | 声明前双通道探测 43,450 tok（local 22,331 + kimi 21,119） | 已披露，不进分母 |
| P3.2 决定 | shelve：无任何指标存在 p<0.05 方向性差异；不指定默认模型 | 阴性结果整体移交本评估 |
| P3.3 方案段 | CONDITIONAL READY（非 READY）：R1 物理不可达承诺必须在实现评审前修订 | 记 1 轮返修；R1–R3 全部采纳修订后规格评审 APPROVE |

## 3. 通道 × wire 模型对照

| 通道（settings/relay） | 实际 wire 模型 | 使用位置 | 次数 | 结果 |
|---|---|---|---|---|
| deepseek（~/.cenv/local.json 本地中继） | `deepseek-v4.1-flash[1m]` | P3.2 deepseek 臂；P3.3 实现段 | 8+1 | 8/8 completed（时延 7/8 更快趋势，不显著）；1/1 实现成功 |
| kimi（~/.cenv/kimi.json） | `k3.1-pro[1m]` | P3.2 kimi-for-coding 臂；P3.3 方案段 | 8+1 | 8/8 completed；1/1 方案裁定成功（CONDITIONAL READY） |
| glm（研究采集通道 glm-p31） | **未记录**（缺数据面） | P3.1 采集 | 13 源 | 13/13 RECORDED（经驱动本地子进程回落承载） |
| kimi（研究分析通道 kimi-p31） | **未记录**（缺数据面） | P3.1 分析 | 1 段 | 5 件分析笔记 63 主张，双向互查干净 |

**标签≠wire 模型**：P3.2 臂标签为 `kimi-for-coding`，但 16 份 meta 留痕、其中 8 份（该臂逐 run meta）直接证明其 wire 模型为 `k3.1-pro[1m]`（与 P3.3 方案段同模型）。任何路由证据必须以 wire 模型＋通道（relay/settings）为键，不得以通道标签为键。

## 4. complexity × riskLevel × 评审链对照

| 试点 | workType | complexity | riskLevel | 评审路径（实际执行） | 结果 |
|---|---|---|---|---|---|
| P3.1 | research | medium | 任务书无 riskLevel（研究不走工程评审链） | 独立评审 APPROVE_WITH_CONCERNS→finalize 修整→FIXES_VERIFIED | DONE，决定 continue-experiment |
| P3.2 | experiment | medium | 任务书无 riskLevel（对照实验走设计冻结+独立评审） | 设计评审→控制器冻结→独立最终评估 APPROVE_WITH_CONCERNS→更正落地→O1 证据入库→APPROVE | DONE，决定 shelve（不指定默认模型） |
| P3.3 | engineering（M2，未走 gov 声明） | simple | **high（simple+high 不降档）** | 三段链：规格评审 APPROVE→deepseek 实现→Codex 实现评审→独立总审 MERGE_READY | DONE，待 T6 快进合并（不自动转部署） |

## 5. 路由决定（采用/暂缓/重复/拒绝）

以下每项决定均标注证据范围与不确定性。按简报 Verification gate：未达样本量或证据不足只能暂缓，不宣称最优。

| # | 决定对象 | 决定 | 证据范围 | 不确定性/条件 |
|---|---|---|---|---|
| D1 | deepseek 通道（deepseek-v4.1-flash[1m]）作为**默认实现通道** | **暂缓** | P3.2 8 runs（无差异）＋P3.3 1 段实现成功（2.18 USD/43 turns/965 s 墙钟） | n=8 case 集单一形态（明确规格编码）、n=1 工程任务；时延优势不显著（p=0.0703）。维持控制器显式指派，不设默认 |
| D2 | kimi 通道（k3.1-pro[1m]）作为**默认方案/规格段通道** | **暂缓** | P3.3 方案段 1/1：裁定质量高（识别出实现评审前会爆炸的 R1 物理不可达承诺），但 CONDITIONAL READY 需 1 轮修订 | n=1 任务；未与 deepseek 通道在同任务形态下对照过方案段 |
| D3 | glm（采集）+kimi（分析）作为**默认研究通道** | **暂缓** | P3.1 13/13 RECORDED、63 主张互查干净、预算三项全在界内 | 单主题单代；成本/时延/wire 模型三个面零记录，经济性完全不可评 |
| D4 | 以**通道标签**为键的路由表述 | **拒绝** | P3.2 kimi-for-coding 臂 8/8 wire 实为 k3.1-pro[1m]（meta 逐 run 留痕）；P3.3 方案段同模型 | 无不确定性：已证实的标签/模型分叉。路由证据一律以 wire 模型＋通道为键 |
| D5 | 引用 P3.2 三指标 p=0.0078125 为**方向性证据** | **拒绝** | P3.2 独立终评 finding 1（钉死）：三指标配对差全零，p 值是 W=0 全平局的机械输出 | 无不确定性：更正文案已落 final-summary 并经验证 |
| D6 | **重复实验**（为定默认实现通道） | **暂缓执行**（条件已写明） | — | 触发条件：控制器确有定默认通道的决策压力时，按冻结设计纪律新开实验任务（扩 case 集、覆盖多任务形态、预登记样本量与停止条件），不改 P3.2 冻结设计原地重跑。当前指派制可用，无立即重复的必要 |

当前唯一可执行的默认路由建议：**维持现状（控制器显式指派通道；无默认自动路由）**。这一建议本身的证据范围=三试点全部正面结果都在 n≤13 的单次试点内，无一达到采用门。

## 6. 双闸门去留建议

**建议保留**：medium 的规格+实现双闸门、high 的三段链（双闸门+独立总审），simple+high 不降档。

依据：

1. **拦截实效有实证**：P3.3（simple+high 三段链）里规格段拦截了「实现评审时才会爆炸」的物理不可达承诺（KIMI 回执 R1 原文），三段链走通至 MERGE_READY 且总审仅 2 个 Minor；方案段成本 0.39856 USD / 5 turns，约为实现段的 1/5.5——闸门的成本相对其拦截价值可以忽略。
2. **路径覆盖有测试背书**：low 单终审 / medium 双闸门 / high 三段链由 P2.3 conformance 覆盖（WP-G7），豁免可审计，不自动 push/部署。
3. **不确定性**：真实模型端到端只走过 simple+high 一档；complex+low 与 medium 档只有 conformance 证据、无真跑试点。这不推翻「保留」（保留是维持已验证行为，移除才需要新证据），但若后续出现 medium 档真实任务，应按本表七列补记指标。

## 7. 缺数据面清单（如实登记，禁止编造）

| 试点 | 缺失面 | 性质 | 补齐路径 |
|---|---|---|---|
| P3.1 | 逐来源/逐通道成本、时延信封 | 回执未记录（missing） | 后续研究驱动随回执写测量信封（对齐 P3.2 信封形状） |
| P3.1 | 采集/分析通道 wire 模型 | 回执未记录（missing） | 同上，modelUsage 形态对齐 P3.3 |
| P3.1 | 原始件（facts.md/raw.md/analysis-input.json） | 灭失，不可离线重验 | 不可补；唯一复验=重新抓取 URI 复算 contentHash |
| P3.2 | judge 输入投影 JSON | rail 拆除未留存（missing，已登记 receipts/README） | 后续试点随 receipts 留存投影（本服务已从 canonical 行独立重算五指标，不受此缺口影响） |
| P3.3 | 预算信封 | 任务未走 gov 声明，无 maxRuns/maxWall 字段（missing） | 后续工程试点走 gov 任务书声明 |
| P3.3 | 评审链回执 | 在 execution/ 属 P3.3 阶段产物（missing 于本服务核验面） | 按 phase-3.3 报告引用；不阻止其后续按阶段纪律入库 |
| 全部 | 多次重复 | 每类工作流仅 1 个试点（missing） | 见 D6 重复条件 |

## 8. 不确定性与结论边界

1. 三类工作流各仅一个试点，全部正面结果都是 n≤16 的单次观察；本文件不把任何单点结果外推为默认路由（D1–D3 全部暂缓）。
2. P3.2 时延「deepseek 7/8 更快」是一致性趋势但不显著（p=0.0703125，n=8）；成本均值与中位数方向相反，只能结论「无差异」。
3. 工程试点载体为 headless 子进程回落形态（P3.1/P3.2 同型先例），Orca agent Command 原生载体在三个试点中均未跑通（agent_unconfigured）——通道指标均测于回落载体，原生载体下的表现未测。
4. 研究试点分析结论（55 条有据主张）的证据链止于 contentHash+URI，离线不可复核。

## 9. 重算与验证

```bash
# 重算并重新落盘确定性摘要（输入不变时幂等；任何触碰 docs/pilots/** 的提交必须同步重跑本命令，summaryId 随输入内容变化）
node --input-type=module -e "import { writeEvaluationSummary } from './src/services/metrics.ts'; writeEvaluationSummary(process.cwd())"
# 断言重算=落盘（含逐位核对三试点权威值与失败关闭行为）
node --test --test-reporter=spec "test/unit/metrics/*.test.ts"
```

输入回执任何字节变动都会改变 summaryId；落盘 JSON 与仓库内回执由 `test/unit/metrics/metrics-summary.test.ts` 锁定一致。
