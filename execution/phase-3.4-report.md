# Phase 3.4（P3.4）实施报告 —— 汇总指标并决定路由策略

- **Status**: DONE（纯代码＋文档阶段，无真实模型调用、无授权门）
- **任务**: workflow-profiles-plan P3.4（简报见 `execution/phase-3.4-brief.md`，含控制器三条补充约束）
- **基线**: eaa5f58（P3.3 收官之后，开工前 `git log --oneline -3` 亲自确认）
- **产物**: `src/services/metrics.ts`、`test/unit/metrics/`（4 件 30 例）、`docs/evaluation/metrics-summary.md` + `metrics-summary.json`

## 交付物

| 文件 | 内容 |
|---|---|
| `src/services/metrics.ts` | 确定性试点指标服务（沿用 judge-deterministic 结构模式：失败关闭 GovError、纯函数重算、内容寻址 id、零模型依赖）。装载器只读 `docs/pilots/**` 已入库回执（研究 13 源三代谱系＋5 件分析笔记；实验 canonical runs.jsonl 16 行＋逐 run meta/test-output＋分析产物＋final-summary＋ghost 封存＋预检探针；工程两段 *-raw.json 信封）；计算器重算七列指标并就地与落盘权威值互证（臂级切片字段不一致即抛 E_REQUEST_INVALID）。`summaryId`=`metrics-p34-<sha256(全部输入文件内容) 前 16 位>`，当前 `metrics-p34-0e14b9432a827b26`（初版 `3e99cde8f7d2cb80`，2a04ca9 续记输入台账后返修重生成，见文末返修节） |
| `test/unit/metrics/`（30 例） | 研究 7 例（成功率 13/13、主张重算=落盘 63/8/55、双向互查 0 悬挂 0 未引用、一次通过 12/13、阴性样本保留、缺数据面标注、证据件齐全）；实验 9 例（五指标重算=judge 口径 37286.5/128767.375/1/0/0、臂级切片=analysis-arm-slices 落盘值、符号检验重算=final-summary 权威值含精确二项独立锚点 2/256·18/256·186/256、无效样本 5+1+43450 tok、单变量成立与标签≠wire 披露、meta 对账 16/16）；工程 6 例（两段信封逐字段、CONDITIONAL READY 1 轮返修、越界 0/2、成本合计 2.579043 USD、证据件 15/15、四门计数钉为文档记载不进回执重算面）；汇总与失败关闭 8 例（重算===落盘 deepEqual、summaryId 稳定且输入变动即变、writeEvaluationSummary 幂等、缺回执/幽灵行混入/缺行/runId 重复/缺 modelUsage 五种形态全抛 E_REQUEST_INVALID） |
| `docs/evaluation/metrics-summary.json` | 确定性摘要落盘（`writeEvaluationSummary` 生成；测试断言与重算逐字段一致） |
| `docs/evaluation/metrics-summary.md` | 人读评估：七列统一指标表、阴性结果与无效样本保留表、通道×wire 模型对照、complexity×riskLevel×评审链对照、六项路由决定（D1–D6）、双闸门去留建议、缺数据面清单、不确定性与结论边界、重算命令 |

## 指标表要点（详见 docs/evaluation/metrics-summary.md §1）

- **P3.1 研究**：成功率 13/13；一次通过 12/13（burr-durable 一次重令）；主张 63（unknown 8/有据 55）双向互查干净；成本/时延/wire 模型三面缺数据如实标注，越界不适用；原始件灭失不可离线重验（登记）。
- **P3.2 实验**：16/16 全过全一次通过；成本均值 128,767.375 tok 无差异（均值/中位两口径方向相反）；时延 deepseek 臂 26,679.875 ms vs kimi 臂 47,893.125 ms（7/8 更快，p=0.0703125 不显著）；越界 0；采用终评更正后口径——五指标无方向性差异，三个 p=0.0078125 是钉死口径全平局机械输出，报告与 JSON 均不引用 driver 原文已否表述。
- **P3.3 工程**：2/2 段成功；方案段 CONDITIONAL READY（1 轮 R1–R3 修订）、实现段一次通过；合计 2.579043 USD（方案 0.39856/实现 2.180483）；越界 0/2（changedFiles 自报=允许清单两文件）；证据件 15/15。

## 路由决定摘要（证据范围与不确定性见评估文件 §5–§8）

- **暂缓**（未达样本量，不宣称最优）：D1 deepseek 通道为默认实现通道（n=8 无差异＋n=1 成功）；D2 kimi 通道为默认方案段通道（n=1，返修机制正常工作）；D3 glm+kimi 为默认研究通道（单主题、成本/时延面零记录）。
- **拒绝**：D4 以通道标签为键的路由表述（kimi-for-coding 臂 wire 实为 k3.1-pro[1m]，meta 逐 run 留痕证实）；D5 引用 P3.2 三指标 p=0.0078 为方向性证据（终评 finding 1 钉死为全平局机械输出）。
- **重复**：D6 暂缓执行——触发条件（决策压力出现）满足时按冻结设计纪律新开实验任务扩 case 集，不原地重跑 P3.2。
- **当前唯一默认路由建议**：维持控制器显式指派、不设默认自动路由。
- **双闸门**：建议保留 medium 双闸门与 high 三段链、simple+high 不降档（规格段拦截 R1 物理不可达承诺有实证、成本约为实现段 1/5.5；不确定面=complex+low 与 medium 档仅有 conformance 证据无真跑试点）。

## 缺数据面清单（禁止编造，全部如实登记）

P3.1 逐来源成本/时延信封、采集/分析 wire 模型、原始件（灭失不可补）；P3.2 judge 输入投影（已登记 receipts/README 已知缺口，五指标不受影响）；P3.3 预算信封（任务未走 gov 声明）、评审链回执（execution/ 属 P3.3 阶段产物，按其报告引用）；全部试点无重复批次。

## 验证门（串行，日志 execution/phase-3.4-gate-*.log）

| 门 | 结果 | 日志 |
|---|---|---|
| `pnpm run check`（typecheck＋全量单测） | ✅ 503 = 502 过 + 1 skip（既有「无 nix 宿主」）+ 0 失败；较 P3.3 基线 473 净增 30（全部为本阶段 metrics 套件） | phase-3.4-gate-check.log |
| `pnpm run test:integration` | ✅ 105/105 | phase-3.4-gate-integration.log |
| `pnpm run test:isolation` | ✅ 38/38（3 suites） | phase-3.4-gate-isolation.log |
| `pnpm run test:conformance` | ✅ 11/11 | phase-3.4-gate-conformance.log |

四门串行执行（08:24:00Z–08:34:26Z 窗口），每门日志含 command/head/started 信封与 exit_code/finished 收尾。

## 过程纪律

- 未调用真实模型、未启动 daemon、未推送、未触碰凭据；本阶段零生产装配改动（metrics.ts 为独立确定性服务，不接入 server 装配——工程语义服务先例 research-evidence.ts 同型）。
- 简报约束 2 落实：指标重算输入=三试点原始回执文件路径（`docs/pilots/**` 全部 git 跟踪件），无手工转录；输入文件清单随 summaryId 内容寻址，任何字节变动可检。
- P3.2 结论全部采用终评更正后口径（run-202611210452-final-summary.json 唯一入口）；评估文件 §0 显式声明该读取纪律。
- 一次提交（见下）；无拆分。

## 提交

- 主体提交：`src/services/metrics.ts` + `test/unit/metrics/`×4 + `docs/evaluation/`×2 + 本报告 + 四门日志（execution/ 为全忽略目录，按 phase-0.6-gate-check.log 先例 `git add -f`）。

## 返修（评审 I-1 + 两 Minor，2026-11-21）

- **I-1（评审发现，非主体提交缺陷）**：后继台账提交 `2a04ca9` 给 `legacy-t33-notice-disposition-20261121.md` 追加 +11 行续记——该文件在 metrics.ts 内容寻址输入集内，但该提交未同步重生成摘要，致 HEAD 重算 summaryId=`metrics-p34-0e14b9432a827b26` ≠ 落盘旧值，deepEqual 闭环测试红（29/30）。返修：重跑 `writeEvaluationSummary` 重新落盘；新旧摘要逐字段 diff 确认**全部指标值不变**、仅 summaryId 变化；md 与本报告的旧 ID 引用同步更新；§9 重算说明改为「输入不变时幂等；任何触碰 docs/pilots/** 的提交必须同步重跑」。
- **Minor-1**：本报告四门窗口 08:23 起为笔误，按日志信封改为 08:24:00Z–08:34:26Z。
- **Minor-2**：评估文件 §3「16 份 meta 留痕证明该臂 8/8」改为「16 份 meta 留痕、其中 8 份（该臂逐 run meta）直接证明」。
- 返修验证：重跑 `pnpm run check` 全绿（503 = 502 过 + 1 skip + 0 败）；integration/isolation/conformance 三门不重跑——返修只动 docs/evaluation 摘要文件与两份文档文字，三门套件均不触及该路径，且 metrics 套件已随 check 重跑覆盖摘要一致性断言。
- 流程纪律（控制器将在 P3.5 固化）：任何触碰 `docs/pilots/**` 的提交都必须同步重跑 `writeEvaluationSummary`，否则内容寻址摘要即告过期、deepEqual 门变红。
