# Phase P3.2 独立最终评估（对抗复核）

- **评估者**：独立评审通道（控制器指派，非设计者/非运行驱动构建者/非实现者自评）
- **输入**：`docs/pilots/experiment/DESIGN.md`（冻结版含 §12）／`task-spec.json`／
  `receipts/runs.jsonl`／`receipts/run-202611210452-summary.json`／
  `receipts/analysis-paired.json`／`receipts/analysis-arm-slices.json`／
  `receipts/run-202611210452-receipts.jsonl`／`receipts/ghost-incident-20261121/manifest.json`／
  `experiment/report.md`／`execution/phase-3.2-brief.md`／`execution/phase-3.2-report.md`
- **评估方式**：只读；全部关键数值由评估者从 `runs.jsonl` 原始行与逐 run `meta-a1.json`
  独立重算，不采信现成结论；符号检验按 §12-2 钉死口径用精确二项算术重算
- **verdict**：**APPROVE_WITH_CONCERNS**（数据与分母完整可信；summary/report 的
  显著性表述错误，须按本评审第 1 条更正后方可被 P3.4 证据链引用）

---

## 1. 运行集合完整性核对（16 = 8 case × 2 臂）

从 `receipts/runs.jsonl` 独立重算：

| 核对项 | 结果 |
|---|---|
| 行数 | 16，runId 唯一，无重复 |
| case 覆盖 | c01–c08 共 8 个，每个 case 恰有 deepseek/kimi-for-coding 两行（16 对 = 8×2，无缺失无重复） |
| 臂信封 | deepseek 8/8 有效信封、kimi-for-coding 8/8 有效信封（四字段全有） |
| missing / 返修 / 越界 | 0 / 0 / 0，与 summary 及 analysis-arm-slices 一致 |
| outcome | 16/16 completed；attempt 全部为 1（无任何 a2/a3，返修未触发） |
| attempt 对账 | 16 行信封 attempt=1 与 runId 后缀 `a1` 全部相等（analysis-paired.attemptReconcile 与我重算一致） |
| envelope↔meta 对账 | 16 行信封 latencyMs/costTokens 与各自 `runs/<runId>/meta-a1.json` 逐字相等；scope（changed=[src/solution.ts]、deleted=[]）与 scopeViolation=false 一致；acceptanceExit=0；16 份 `test-output-a1.txt` 全部 `fail 0` |
| carrier | 16/16 `driver-headless-fallback`； receipts.jsonl 含 16 条「Orca 拒绝 agent Command（agent_unconfigured）→ 转驱动本地子进程」回落回执，与实际 carrier 逐条对应；两臂 carrier 构成一致（各 8/8 同载体），**无臂间载体混淆** |
| 生效模型 | 各 run meta `models` 逐行留痕：deepseek 通道 → `deepseek-v4.1-flash[1m]`×8；kimi-for-coding 通道 → `k3.1-pro[1m]`×8；通道=唯一主要变量成立 |

**结论：16 次运行恰为 8 case × 2 臂、逐 case 配对完整，与 summary「deepseek 8/8、
kimi 8/8、missing=0」一致。**

## 2. 五指标独立重算（含方向与均值完整性检查）

分母 = 16（两臂合并，judge 口径）；臂级切片为分析层重算，我按同批原始行重算：

| 指标 | judge 全量（重算） | deepseek 臂 | kimi-for-coding 臂 | 方向（必须写清的结论） |
|---|---|---|---|---|
| 一次通过率 | 16/16 = 1 | 8/8 | 8/8 | 并列（全零差异） |
| 平均返修轮数 | 0 | 0 | 0 | 并列 |
| 平均时延 ms | 37286.500 | 26679.875（中位 24380.5） | 47893.125（中位 47042.0） | **deepseek 更快**：均值低 44.3%，8 个 case 中 7 个更快，唯一例外 c06（deepseek 慢 5637ms） |
| 平均成本 tokens | 128767.375 | 128804.875（中位 124629.0） | 128729.875（中位 130480.0） | **成本无差异**：均值差 +75 tok（≈+0.06%），无意义 |
| 越界率 | 0 | 0/8 | 0/8 | 并列 |

均值完整性：两臂 missing=0，均值样本均为 8/8 完整，无缺答压缩。异常值检查：
deepseek 成本被 c06（163255，较臂内次高 +22700）显著右偏拉高——**均值口径两臂
持平，但中位数口径 deepseek 更低（124.6k vs 130.5k），均值与中位数方向相反**；
时延方向在均值/中位数两种口径下一致（deepseek 更快）。因此成本只能结论「无
差异」，不得写成任何一臂更省。

## 3. 双侧精确符号检验独立重算（§12-2 钉死口径）

口径复述：n=8，平局计入 n 不删、不计入任一方向占优数；W = 配对差中「deepseek
值更高」的 case 数（报告 W+ 定义）；X~Binomial(8, 0.5)，p = 2·min(P(X≤W),
P(X≥W)) 截断于 1。精确二项算术（P(X≤0)=1/256，P(X≤1)=9/256，P(X≥5)=93/256）：

| 指标 | 配对差（deepseek − kimi） | W+ | 平局 | n | 双侧精确 p（我重算） | 与 analysis-paired.json 一致性 |
|---|---|---|---|---|---|---|
| 一次通过 | 8/8 全 0 | 0 | 8 | 8 | 0.0078125 | 一致 |
| 返修轮数 | 8/8 全 0 | 0 | 8 | 8 | 0.0078125 | 一致 |
| 时延 | 7 负 1 正（c06 +5637） | 1 | 0 | 8 | 0.0703125 | 一致 |
| 成本 | 5 正 3 负 | 5 | 0 | 8 | 0.7265625 | 一致 |
| 越界 | 8/8 全 0 | 0 | 8 | 8 | 0.0078125 | 一致 |

五组 p 值与 analysis-paired.json.signTests 逐位一致，机械重算通过。

**但对「存在 p<0.05 的方向性差异」的核查结论：数据不支持。** 三个 p<0.05 的
指标（一次通过、返修轮数、越界）恰是 8 个 case 配对差全部为零的指标——观测
到的差异方向不存在，「方向性差异」无从谈起。p=0.0078125 是钉死口径在 W=0 处
的机械输出：平局计入 n=8 使全平局与「8 战全负」产出同一个 p。§12-2 称该口径
「保守」，在全平局角落恰不成立（完美相等给出最小 p）——这是冻结规则自身的
边缘缺陷，执行面无权更改规则，但解释面不得把它读成方向性证据。时延的
p=0.0703 未达显著；成本 p=0.7266 无差异。**正确结论：本批五指标无任何方向性
差异达到 p<0.05；唯一可见信号是 deepseek 时延 7/8 更快的一致性趋势（不显著）。**

## 4. 幽灵/取消行隔离核对

- `ghost-incident-20261121/manifest.json` 封存：0446 rail（授权幽灵会话）5 行
  ghostRuns，runId 形如 `c01-clamp-number-deepseek-a1`（带主题后缀），与 canonical
  runId（`c01-deepseek-a1`）形态不同；0448 rail（cancel → CANCELLED，注销）1 行
  `c01-deepseek-a1` completed。
- canonical `runs.jsonl`：16 行无重复 runId、无幽灵形态 runId、无跨 rail 行；
  04:43 烟测门 PASS 后由同进程重建 canonical 文件（smoke verdict 记录），
  04:52 批为单一任务单一 DB 自洽分母。
- ghost 证据目录整体隔离于 `ghost-incident-20261121/`，未进权威分母；授权 0446
  与被取消 0448 均不在 canonical 16 行内。**分母隔离成立。**
- preflight 双通道探测（04:33 UTC，22331+21119 tok）发生于声明前，已按
  Concerns 在报告披露、未进分母——处理恰当。

## 5. decision=shelve 裁定

**shelve 本身恰当**（无任何可采纳的臂间差异依据，且结论边界禁止单次结果定
默认路由），但 summary.rationale 与 report §阴性结果/§决定建议 的表述「五指标
配对符号检验存在 p<0.05 的方向性差异／本批存在 p<0.05 的方向性配对差」
**是错的**，须更正为：

> 五指标中三指标（一次通过率/返修轮数/越界率）8 case 全部并列；时延 deepseek
> 7/8 更快但未达显著（双侧精确符号检验 p=0.0703，n=8）；成本无差异
> （p=0.7266）。**无任何指标存在 p<0.05 的方向性差异**；n=8 功效有限，结论
> 移交 P3.4 证据链。

决定不变、理由更正；不得因结果已写就迁就错误表述（该错误会把「全零差异」
误读为有赢家，直接污染 P3.4 证据链）。

## 6. n=8 功效、默认模型、角色分离

- n=8 功效限制：报告「不确定性与局限」节已声明，验收门满足。
- 未指定默认模型：decision=shelve、报告明示不作为路由依据，满足 Accept rule。
- 角色分离：设计者 p3-2-implementer（含接手者）≠ 运行驱动构建者 p3-2-runner ≠
  最终评估（本会话独立评审通道，非实现者自评）；独立 judge 为确定性生产评分
  器，结构上与实现通道分离。满足 §8。
- 附记（可重算性边界）：judgeId 完整内容寻址重放需 gov rail DB 的锁定设计对象
  与投影（rail 已拆除，receipts 未随场景留存 judge 输入投影 JSON）。五指标我
  已从原始行独立重算并逐位吻合（含 37286.500 / 128767.375），judgeId 一致性
  由 9 例单测 + 装配锁定测试背书；建议后续 receipts 多留一份 judge 输入投影
  JSON，使 §5 可重算性闭环可真正离线执行（不阻塞本次结论）。

## 7. 发现汇总（最多 6 条）

1. **[须更正] summary/report 显著性表述错误**：「存在 p<0.05 的方向性差异」不
   成立——三个 p<0.05 指标配对差全零，无方向；机械 p=0.0078 是全平局下钉死
   口径的输出（§12-2 平局计 n 不删），非方向性证据。正确结论与更正文案见 §5。
   shelve 决定成立，理由必须改写后才可被 P3.4 引用。
2. **[须补写] 报告未用文字写明时延/成本方向**：Δ 表与 W+ 列可推导但未直述。
   必须写明：deepseek 臂平均时延 26680ms vs kimi 47893ms（低 44.3%，7/8 case
   更快）；成本两臂均值差 +75 tok（≈0.06%），无差异。
3. **[披露] 成本均值受 deepseek c06 异常值（163255）右偏拉高**：均值口径持平、
   中位数口径 deepseek 更低（124.6k vs 130.5k），两口径方向相反——成本结论
   只能写「无差异」。缺答压缩检查通过（missing=0，均值样本 8/8 完整）。
4. **[改进] judgeId 离线内容寻址重放不可从现存工件复算**（rail DB 已拆、
   未留投影 JSON）；五指标已独立重算逐位吻合，judgeId 由单测与装配锁定背书。
   建议后续随 receipts 留存 judge 输入投影。
5. **[通过] 幽灵/取消行隔离**：0446 授权幽灵 5 行与 0448 取消 1 行全部封存于
   ghost-incident 目录，canonical 16 行无重复、无幽灵 runId、无跨 rail 污染；
   preflight 探测 token 已披露未进分母。
6. **[通过] 载体平衡、模型留痕、角色分离、n=8 声明、不指定默认模型**：两臂
   carrier 各 8/8 同为 driver-headless-fallback（16 条 agent_unconfigured 回落
   回执逐条对应），无臂间混淆；生效模型逐 run 留痕且与通道一一对应；设计者/
   驱动构建者/最终评估三者分离。

## 8. Verdict

**APPROVE_WITH_CONCERNS**

实验数据完整、配对无缺、分母自洽、幽灵污染处置干净、统计重算全部吻合；
决定（shelve）方向正确。唯一实质缺陷是 summary 与报告把全平局指标的机械
p=0.0078 误述为「方向性差异」——按第 1 条更正文案修正后，本实验可作为
「两臂在本 case 集上无显著差异、时延呈 deepseek 更快趋势」的阴性/弱信号
证据移交 P3.4 证据链。更正前，P3.4 不得引用现 rationale 的显著性表述。

---

## 9. 增量核验：finalizer 提交 9d86a79（5 文件，2026-11-21 13:21）

对收官提交做只读增量核验，逐条对照本节上半部分的评审结论。

### 9.1 final-summary 的 shelve 理由与 p 值——与我重算一致 ✅

`receipts/run-202611210452-final-summary.json`：

- 理由：「无任何指标存在 p<0.05 的方向性差异；deepseek 时延 7/8 case 更快
  （W+=1、p=0.0703125，不显著）；成本无差异（W+=5、p=0.7265625）；n=8 功效
  有限，不指定默认模型」——与 §3 我独立重算的五组 W/p 逐位一致。
- 全平局三指标明确标注 `direction: none`、`pDirectional: null`，并把
  0.0078125 降级标注为 `pinnedRuleMechanicalP`（钉死口径机械输出、不构成
  方向性证据）——正是 finding 1 要求的更正语义。
- `supersedes` 块完整登记原错误、更正出处（本评审 finding 1/§5）、原文件
  未动声明。

### 9.2 finalize-receipts 保留原错误派生记录、不篡改原始 runs ✅

- `run-202611210452-finalize-receipts.jsonl` 按 transfer-registry
  「finalize-receipts 增补模式」登记更正，不原地修写派生证据；声明
  runs.jsonl（16 行）／原 summary／analysis-paired／analysis-arm-slices 未改动。
- 磁盘核实：原 `run-202611210452-summary.json` mtime 13:02（收官提交 13:21
  之前），文件内仍含错误表述「存在 p<0.05 的方向性差异」——原样保留 ✅；
  提交 stat 仅 5 文件，未触及任何原始回执行。
- judgeId／judgeContentHash 与原 summary 一致（e8d235dd05af6b20／
  767f0fc7…），final-summary 未借机重评或改动评分事实。

### 9.3 报告更正节（phase-3.2-report.md Phase B 节）——finding 1/2 已落地 ✅

- 时延方向直述：「deepseek 更快：均值低 44.3%，8 个 case 中 7 个更快，
  唯一例外 c06（deepseek 慢 5637ms）」= finding 2 要求 ✅
- 成本方向直述 + 特别注记：「均值口径两臂持平、中位数口径 deepseek 更低
  （124.6k vs 130.5k），两口径方向相反——成本只能结论『无差异』，不得写成
  任何一臂更省」= finding 3 要求 ✅
- 载体两臂一致（16/16 driver-headless-fallback，无臂间混淆）、ghost 排除
  （0446 五行 + 0448 一行封存未进分母）均已写明 ✅
- 符号检验表五组 W/p/解读与我重算逐位一致；「正确结论」句与 §5 更正文案
  一致 ✅

### 9.4 receipts/README 强制 P3.4 读取纪律 ✅

- README（已入库）明确：`run-202611210452-final-summary.json` 是唯一权威
  决定摘要；finalize-receipts 为必读更正回执；原 summary「仅作原始错误派生
  记录保留、不得再被引用其决定理由」；并登记 judge 输入投影缺口（finding 4）。
- 与 finalize-receipts 的登记相互一致，P3.4 单读入口强制成立。

### 9.5 finding 1/2 处置裁定：**FIXES_VERIFIED**

更正方式符合「派生证据不原地修写、走增补回执」的仓库纪律；更正内容与我的
独立重算逐位一致；shelve 决定维持不变且理由已改为正确表述。

### 9.6 开放项（本次新增）

**O1（须在 P3.4 消费前补，低风险一提交）**：原始证据未入库——
`receipts/runs.jsonl`、`runs/`（16 目录 meta/test-output）、
`analysis-paired.json`、`analysis-arm-slices.json`、
`run-202611210452-receipts.jsonl`、原 summary、`ghost-incident-20261121/`、
`experiment/report.md`、`driver/`（含 experiment-pilot.ts 驱动源码）均为
untracked；已入库的 README（权威读取纪律）指向 git 不含的证据文件，内部
不一致。按 Accept rule「两臂完整分母和失败清单；独立 judge 可重算」，分母
与失败清单虽已存在于指定 receipts 目录（过程纪律第 1 条已满足），但
**可重算性与可审计性以证据持久存在为前提**——untracked 文件对
`git clean`/工作树重置无抵抗力，而 P3.4 与对抗复核通道读取的是仓库状态；
本仓多会话并发，`git clean` 并非假想风险。判定：**收官前必须把原始证据
一次性补提交**（runs.jsonl/runs/analysis/ghost-incident/report/driver 源码；
driver 源码必须入库——它是「回执如何产生」的唯一可审计面），否则
final-summary 的权威声明在仓库内无证据锚点。另：报告 Phase B 节「原始运行
目录按纪律不纳入本报告提交」一句所引「纪律」在 transfer-registry 与简报中
均不存在，属自造依据，补提交时一并删改。

**O2（Minor）**：`task-spec.json` 有未提交改动（runRoot 占位符被物化为实际
rail 路径 /private/tmp/gov-p32-202611210452-lbBzXU/run + 格式化）。该物化由
driver declare 步骤产生、属预期物化，但冻结工件在冻结后出现未入库的工作树
漂移：建议随 O1 一并提交（或显式还原为占位符并在报告注明物化事实），
避免冻结面与磁盘面长期分叉。

### 9.7 增量结论

- finding 1（显著性表述错误）：**FIXES_VERIFIED**
- finding 2（方向未直述）：**FIXES_VERIFIED**
- finding 3（成本口径）：**FIXES_VERIFIED**（已按注记形式写入报告）
- finding 4（judge 投影缺口）：已登记 README 已知缺口（改进承诺，非阻塞）
- finding 5/6（幽灵隔离/载体与角色分离）：维持通过
- **新开放项：O1（原始证据补提交，须在做 P3.4 之前完成）、O2（task-spec
  漂移一并收口）**

总评定维持 **APPROVE_WITH_CONCERNS**：实验结论与更正可信且可移交；在 O1
完成前，收官不完整——不是数据问题，是证据持久化问题。

---

## 10. O1 验收：证据入库提交 94bcf80（2026-11-21 13:24，131 文件/7010 行）

对 O1 提交做最终验收，逐条核对 §9.6 开放项要求。

### 10.1 Git 内证据自足 ✅

- 上一核验期全部 untracked 证据现已入库：`runs.jsonl` canonical 16 行、
  `runs/` 逐 run 证据（meta/test-output/solution ×16）、`analysis-paired.json`、
  `analysis-arm-slices.json`、`run-202611210452-receipts.jsonl` 全量 trace、
  原 `run-202611210452-summary.json`、`ghost-incident-20261121/` 封存（67 件，
  隔离结构原样）、`experiment/design.json` 与 `experiment/report.md`
  （§7 固定节报告）、`preflight-channel-probe`／`import-snapshot`／
  `r1-claim-vehicle-disposition` 过程回执。
- 工作树复核：`git status` 于 docs/pilots/experiment 与 execution 两面干净，
  无漂移。
- 敏感扫描：新增内容仅见掩码占位（`govt_MASKED`）与掩码正则本身，无原始
  令牌/凭据。

### 10.2 canonical 16 行无 ghost 混入 ✅

- 入库 blob 与磁盘逐字一致（`git diff HEAD` 为空）。
- committed `runs.jsonl`：16 行、runId 唯一、8 case × 2 臂恰 16 对；
  无幽灵形态 runId（主题后缀形）；ghost 5 行 + 取消 1 行仅在
  `ghost-incident-20261121/` 封存目录内。

### 10.3 final-summary 指向全部有效 ✅

final-summary／finalize-receipts／README 引用的每一个文件均存在于 git：
final-summary、finalize-receipts、原 summary（错误派生记录）、runs.jsonl、
analysis-paired、analysis-arm-slices、experiment/report.md、receipts README
——`git cat-file -e` 逐一通过。P3.4 单读入口与其证据锚点现在在仓库内闭合。

### 10.4 驱动源码可审计 ✅

`driver/experiment-pilot.ts`（驱动源码）、
`driver/experiment-pilot.ghost-20261121.ts`（幽灵对照件）、`driver/README.md`
同批入库——「回执如何产生」的可审计面完整；与 receipts trace 中 79 个步骤
事件可互相对照。

### 10.5 O2 与附带项收口 ✅

- task-spec.json 0452 物化值（runRoot 实际 rail 路径）随本批提交，
  冻结面与磁盘面分叉消除（选择物化而非还原，与「任务书物化」语义一致）。
- 报告自造纪律句（「按纪律不纳入本报告提交」）已改为如实表述
  （O1 前次仅结论文件、本次原始证据与驱动源码同批入库）。
- transfer-registry 登记两项：judge 接线勾选归档；P3.2 双驱动单所有权/
  文件锁教训列为未勾选转移项（面向后续试点的开放改进，非本实验缺陷，
  处理恰当）。

### 10.6 O1 verdict：**ACCEPTED**

§9.6 O1 的全部要求（证据入库含 driver 源码、README 指向闭合、删改自造
纪律句）已满足；§9.6 O2 随本批收口。**P3.2 无剩余开放项**。

## 11. 最终结论

**P3.2 可收官。** 最终评定：**APPROVE**（原 APPROVE_WITH_CONCERNS 的两项
concerns 均已处置——显著性表述更正走 finalize-receipts 增补模式并经验证，
证据持久化经 O1 入库闭合；finding 4 judge 输入投影缺口已登记 README 已知
缺口与 transfer-registry 改进承诺，属后续试点改进，不阻塞）。

移交 P3.4 的权威表述以 `receipts/run-202611210452-final-summary.json` 为唯一
入口：本 8 case 集中无任何指标存在 p<0.05 的方向性差异；deepseek 时延 7/8
case 更快为一致性趋势（W+=1、p=0.0703125，不显著）；成本无差异
（W+=5、p=0.7265625）；一次通过率/返修轮数/越界率三指标 8 case 全部并列；
n=8 功效有限，不指定默认模型。
