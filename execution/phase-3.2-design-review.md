# Phase P3.2 设计独立评审（Phase A 收官门）

- 评审对象：`eb929f0`（原实现者 Phase A 提交）+ `80db3a0`（接手者勘正提交）；
  状态勘定与两点控制器补充的逐条核对见 §五
- 评审者：控制器派出的独立设计评审（只读；未改代码/设计、未提交、未启动 daemon、未调用真实模型）
- 评审日期：2026-11-21（§五为同日晚些时候的补充评审）
- **verdict：APPROVE_WITH_CONCERNS**（无 Critical；3 项 Important 均为小改动）。
  **冻结与真实双臂放行的硬门槛：I-1/I-2/I-3 全部落地、新实现者提交稳定、控制器批准**——
  在 I-3（载体回落落点）修复前，即使其余项就绪也不建议批准冻结。

## 一、结论

Phase A 两项交付（judge 生产接线 + 可冻结实验设计）实质成立：接线真实、失败关闭未破、
五指标确定性可重算、单测不是 happy-path 表演、8 case 双向验收证据经本次评审**独立复现**
（非转述报告）。3 项 Important 都是「声明与冻结面的缝隙」，修的是文档与测试措辞/两节
冻结格式，不动架构；I-3（载体回落落点）补齐后才满足冻结并进入 Phase B 的条件（见 §五）。

## 二、逐项核验结果

### 1. judge 生产装配与失败关闭

- 生产装配注入属实：`src/server.ts` `experimentDeps.judge: createDeterministicJudge()`
  （commit diff 已核）；`assembleProductionCoreDeps` 导出仅为装配测试锁定，注释说明清楚。
- 缺省失败关闭未破：`src/services/experiments.ts:921-924` 未注入 judge 时 evaluateRuns 仍抛
  `E_ACTION_UNIMPLEMENTED`；既有专测 `test/unit/experiments/experiments-judge.test.ts:237`
  本次复跑 **9/9 绿**——注入没有污染缺省语义。
- 五指标确定性：纯函数 + 指标目录冻结（`judge-deterministic.ts:93-99`），目录外指标抛
  `E_REQUEST_INVALID`（失败关闭，不静默丢弃），有专测锁定。judgeId =
  `judge-det-<sha256(JSON) 前 16 位>`，重放投影重算闭环有单测。
- 单测覆盖非 happy path：12 种非法信封形态逐条断言、指标子集/乱序、无有效样本
  （score=0 + notes 注明）、缺答分类（missing 与 failureSamples 分离）、越出目录失败关闭、
  aborted 运行入 failureSamples、端到端落账 + 修正链只增不改。本次复跑 9/9 + 装配 5/5 绿。

### 2. 8 case 两臂一致性与双向证据

- 两臂一致性：case 题面/存根/冻结测试完全通道无关（通读 8 份 spec + 存根，无任何通道
  相关字样）；两臂跑同一入库副本、同一序列（case-major 交错），预算实验级同一份
  （task-spec.json 与 DESIGN.md §2 数值逐字一致：48/1/1800/43200/1MiB）。唯一主要变量=
  通道，结构性成立，不靠流程自觉。
- 双向证据：**独立复现成功**。评审在 /tmp 临时目录（不进仓）机械复跑——
  未实现存根跑冻结测试 **78/78 全败**（8+11+10+9+9+11+11+9=78，与 DESIGN §3 表一致）；
  评审自写的 8 份参考解 **78/78 全过**。其中 c03/c08 有真实区分度陷阱（`class X extends
  Error` 原生不给 `name`，须按题面显式置 `name`），证明冻结测试不是恒真断言、题面可解。
  c07 的「冻结测试即 judge 信封口径独立重述」经评审独立改写实现 11/11 过，交叉印证成立。

### 3. 分母口径 / 缺答口径 / 两臂缺答并列

- 一次通过率分母含返修尝试：DESIGN §5「分母口径声明」+ judge notes 双重写明，报告疑虑 1
  又主动标注稀释效应——口径先行声明，合格。
- costTokens 读不到 → 信封整体无效 → missing 分类（不部分采信、不编造、不按 0 计），
  均值无有效样本时 score=0 且 notes 注明——单测锁定。
- 两臂缺答并列呈现：**未冻结进 DESIGN.md**。见 Important-2。

### 4. 简报满足度

- 分母/失败清单：✅（§5 + §6，failureClass 七值枚举含 envelope_missing/quota_parked，
  缺答/降级不静默丢弃）。
- 五指标对比：✅（成本/时延/一次通过率/返修轮数/越界率；task-spec.json metrics 与
  judge 目录五名逐字一致）。
- n=8 不确定性：✅（§7 冻结主呈现=逐 case 配对差表 + 双侧符号检验精确 p + 功效有限声明）。
- 不指定默认模型：✅（§1 结论边界写死 + task-spec nonGoals）。
- 设计者与评估者分离：✅（§8；本评审即该独立评审环节，实现者报告自标疑虑不自评）。
- 对抗复核执行面：✅（§8 Codex 只读通道，本阶段不调用，窗口留控制器——与简报授权门一致）。

### 5. Phase B 就绪条件

就绪。两项 Important 修复均为小改，修完由控制器批准冻结即可放行真实模型窗口。

## 三、发现

### Critical

无。

### Important

**I-1 「独立参考实现」不独立，声明与事实不符。**
`test/unit/experiments/experiments-judge-deterministic.test.ts:103-167` 的
`referenceMetrics` 在 :104 调用了生产实现的 `parseRunMeasurements`（:21-22 从生产模块
导入），而文件头注释（:3-5）与 `execution/phase-3.2-report.md`:31 均声称「参考实现
独立编写，不与实现共享代码」。实际独立的是指标计算，信封解析边界两侧共用——若解析
函数对 12 形之外形态误判（如未来放宽），参考实现会继承同一误判，deepEqual 锁不住。
缓解事实：解析边界本身有 12 形态逐条断言（:210-224）+ 缺答分类专测，行为组合已被锁死，
**不构成设计缺陷，是声明失实**。
修法（二选一）：(a) 在 referenceMetrics 内联一段测试侧独立解析（约 15 行），兑现声明；
(b) 改注释与报告措辞为「信封解析复用生产实现、解析边界由 12 形态直测锁定，独立路径
覆盖指标计算」。建议 (a)，成本低且把「独立 judge 可重算」坐实到底。

**I-2 两臂缺答并列呈现未冻结进设计的报告固定节。**
`execution/phase-3.2-report.md`:96-97（疑虑 2）要求「报告须并列呈现 missing 分布」，
但 DESIGN.md §7 的分析报告固定节（:143-146）只有「五指标两臂汇总表（judge 全量输出 +
臂级确定性切片 + 配对差）→ 逐 case 配对表 → 失败清单全量 → 分母声明（每指标四分类）」。
judge 输出本身不带臂维度（冻结契约），臂级切片是 Phase B 分析层职责而**其呈现格式未钉死**；
「四分类」是 judge 全实验分母的四分类，不是逐臂的缺答分布。若 Phase B 分析层只给臂级
均值不给出臂信封有效率/missing 数，costTokens 系统性缺答差异（两臂之一用量读不到率更高）
会把均值样本悄悄压缩而不显形——正是简报要防的「缺答不静默丢弃」在臂比较上的破口。
修法：DESIGN §7 固定节增补一句，例如「臂级切片必须逐臂给出：有效信封数/missing 数/
envelope 缺失率，与臂级均值同表呈现」。一句话即可，改 §7 与 task-spec 无需联动。

**I-3 载体回落事实无冻结落点，「不得误记为 Orca 原生通道成功」缺机器可核对锚点。**
DESIGN §2（运行载体行）与 §4 第 2 条都要求「载体如实记入回执」「回落事实记入回执」，
但全设计唯一的回执落点 §6 `runs.jsonl` 格式（caseId/armId/runId/attempt/outcome/
envelope/failureClass/reason）**没有载体字段**，测量信封四字段也不含载体——「记入
回执」目前没有冻结字段可落，只能挤进 `reason` 自由文本或丢失。后果有二：
(a) 控制器点名防的「把 headless 回落误记为 Orca 原生通道成功」无结构防线——回落与否
事后无法从 receipts 机读区分；(b) §2 允许「窗口期载体修复则经 dispatchRun 派发」，
即窗口内可发生载体切换；case-major 交错使切换多半两臂同沾，但序列后段个案仍可能
载体与臂相关，而无载体字段时这种混淆**事后不可检测**。
修法（一句话级）：§6 JSONL 增加冻结字段 `carrier`（值枚举如
`dispatchRun-workerStart` / `driver-headless-fallback`，回落时 §4 的 dispatchRun
失败回执随 receipts 保留）；§7 分析报告固定节加「逐臂载体分布表 + 两臂载体平衡核对」。
信封与 judge 指标不用动（指标本就载体无关）。

### Minor

- **M-1** DESIGN.md §8 :163 把最终评估者写死为「独立评审（sonnet）」。冻结面里点名具体
  模型，控制器实际派发的评审模型若不同即构成对冻结文本的偏离。建议改为「独立评审通道
  （模型由控制器按当时路由方针指派）」。
- **M-2** judgeId 的「内容寻址」实为序列化序寻址：`sha256(JSON.stringify({design, runs}))`
  对对象键序敏感。仓内重放路径（collectJudgeRuns 重建 + 单测锁定）键序稳定，闭环成立；
  但任何仓外独立复核工具若用不同键序重建投影，judgeId 会对不上。建议在 DESIGN §5
  可重算路径处补一句「重算必须使用 collectJudgeRuns 的投影键序（或按同一序列化）」。
- **M-3** 信封 `attempt` 字段由 driver 写入、judge 采信（§4 driver 确定性边界内合理）。
  建议 Phase B 分析报告的对账环节把信封 attempt 与 runId 后缀 `a<N>` 交叉核对（driver
  已生成 runId，零成本），防 driver bug 静默污染「一次通过率」。可在 §7 逐 case 配对表
  处带一句。

## 四、评审复跑记录（本次评审亲自执行）

| 项 | 命令/方式 | 结果 |
|---|---|---|
| 存根 78/78 败 | /tmp 临时目录 `node --test test/solution.test.ts` ×8 | ✅ 78/78 fail，0 pass |
| 参考解 78/78 过 | 同上，评审自写 8 份参考解（c03/c08 含 error 子类 name 陷阱） | ✅ 78/78 pass，0 fail |
| judge 新套件 | `node --test test/unit/experiments/experiments-judge-deterministic.test.ts` | ✅ 9/9 |
| 装配锁定套件 | `node --test test/unit/server/assembly.test.ts` | ✅ 5/5（含 judge 注入锁定例） |
| 失败关闭既有专测 | `node --test test/unit/experiments/experiments-judge.test.ts` | ✅ 9/9（:237 未注入即 E_ACTION_UNIMPLEMENTED 保持绿） |
| Node 基线 | package.json engines | `>=24`，与 DESIGN §2「Node ≥ 24 type stripping」一致 |

注：复跑均在 /tmp 与本仓只读路径下完成；未跑 integration/isolation/conformance 三门
（派工明令之外），未启动 daemon，未调用真实模型。

## 五、补充评审（控制器两点补充后更新）

### 1. 状态勘定：已提交内容 vs 未提交修正

评审首稿交付后，接手者（p3-2-implementer-2）已将此前工作树未提交修正**全部提交**为
`80db3a0`（docs(gov): P3.2 Phase A 接手核验）。截至本补充评审：

- **已提交内容**：`eb929f0`（Phase A 主体）+ `80db3a0`（接手勘正）。工作树已干净，
  `git status --porcelain` 无输出，**不存在悬置的未提交修正**。
- `80db3a0` 为纯文档/注释提交（4 文件，+39/-8）：① phase-3.2-report.md 基线勘正
  （eb929f0 的 parent 实为 `fc21d28` 而非报告原写的 `b3a4657`，P0.6 收官提交落在
  两者之间——经 `git log` 核实属实，属报告准确性修正，不影响设计实质，且按 P3.1
  `7f71f1b` 先例登记了两提交偏差）；② server.ts / assembly.test.ts 把「适配器构造
  函数零 IO」勘正为「仅做可执行文件/路径的只读探测，不派生进程、不写盘」——诚实勘正，
  装配行为结论（纯构造、可安全导出测试）不受影响；③ DESIGN.md 只改状态行为
  「冻结候选」措辞，**§5–§8 评分与角色实质未动**。
- 接手提交未处理 I-1 / I-2（本评审首稿两项 Important 维持原判）。
- `80db3a0` 树复跑 `pnpm run typecheck` 0 错误。

### 2. 控制器补充点逐条核对

**（a）载体回落与「不得误记为 Orca 原生通道成功」** → 新增 **I-3（Important，见 §三）**。
已提交设计只承诺「回落事实记入回执」，但 §6 runs.jsonl 无载体字段、信封四字段无载体、
task-spec.json 无载体声明——承诺没有冻结落点；叠加 §2 允许窗口期载体切换，臂比较存在
事后不可检测的载体混淆风险。I-3 修法（§6 加 `carrier` 枚举字段 + §7 逐臂载体分布与
平衡核对）直接堵住「误记原生成功」的口子，且不动信封与 judge 指标。

**（b）一次通过率含返修** → 已核对成立，维持原判合格。口径三重冻结：DESIGN §5
「分母口径声明」明示返修尝试进入分母；judge notes「failed=未通过或返修后通过」；
报告疑虑 1 主动标注运行级一次通过率被返修稀释、臂级/case 级切片由分析层确定性重算。
评审未发现口径前后矛盾。

**（c）costTokens 缺答按缺答呈现、两臂缺答并列** → 前半成立、后半缺口维持 **I-2**。
信封整体无效 → missing 分类（不部分采信、不编造、不按 0 计）、无有效样本时 score=0
且 notes 注明——单测锁定，成立。但「两臂缺答并列」目前只活在报告疑虑 2 的文字承诺里，
DESIGN §7 固定报告节仍未冻结逐臂缺答分布；`80db3a0` 未补。

**（d）n=8 功效边界** → 已核对成立，维持原判合格。§7 冻结主呈现=逐 case 配对差表、
统计佐证=双侧符号检验精确 p、明示功效有限与结论边界（限定本 case 集/本预算/本次运行），
且扩 case 集被明确归为「新实验任务、非运行中变更」——与简报「不因单次结果指定默认模型」
及验收门「结论标明样本量和不确定性」对齐。

### 3. 更新后的冻结门槛

冻结批准 + 真实双臂窗口放行的硬条件（缺一不可）：

1. I-1：测试侧兑现「独立参考实现」声明（内联独立解析）或降格声明措辞；
2. I-2：DESIGN §7 固定节冻结逐臂缺答分布呈现；
3. I-3：DESIGN §6 增加 `carrier` 冻结字段 + §7 逐臂载体分布与平衡核对；
4. 三项修复由 p3-2-implementer-2 提交、全套单测复绿、控制器批准（§9 冻结点语义）。

在 I-3 落地前不建议批准冻结——这是把控制器点名防的载体误记风险从「靠 driver 自觉」
变成「结构可核对」的唯一一道防线，成本只有一行 JSONL 字段与一节报告节。

## 六、终验：FIXES_VERIFIED（2026-11-21 补充评审后）

**结论：FIXES_VERIFIED。0 Critical / 0 Important / 0 Minor 开放项。**
冻结三条件（I-1/I-2/I-3）与三项 Minor 已全部落地并经本评审逐条复核；复跑证据有效；
文件纯度合格。是否批准冻结与发放真实双臂窗口由控制器按 §9 冻结点语义决定
（本评审确认条件已齐，不替控制器放行）。

### 1. 核验对象勘正（相对控制器消息）

控制器消息所指有效提交为 `67d48c4`；本终验开始时分支已前进到 `7ff01c0`
（12:18:35，晚于 67d48c4 一分钟）：补 §7 固定节枚举链点名「逐臂载体分布与平衡
核对表」——67d48c4 冻结了载体表口径段但枚举链未列其名，属设计内部一致性修补，
无语义变化（DESIGN.md 单文件 +2/-1）。**终验以 HEAD `7ff01c0` 为准**，其包含
67d48c4 全部内容。

### 2. 逐条修整核验（diff 级 + 复跑级）

- **I-1（独立参考实现）**：`experiments-judge-deterministic.test.ts` 新增测试侧
  `refParseEnvelope`——判定结构独立（`wholeAtLeast(n, floor)` 泛化谓词 vs 生产
  `isNonNegativeInt` + `attempt < 1` 分离判定）、命名/变量独立，`referenceMetrics`
  全路径改用它，与生产 `parseRunMeasurements` 零代码共享；生产解析导入仅服务于
  12 形态直测（保留正确）。声明与事实现已一致。
- **I-2（逐臂缺答并列）**：DESIGN §7 冻结段「臂级切片呈现口径」——逐臂有效信封数 /
  missing 数 / 缺答率**与臂级均值同表呈现**，且要求中间产物随 receipts 留存。
  与本评审 I-2 修法逐字对应。
- **I-3（载体回落落点）**：DESIGN §6 runs.jsonl 增 `carrier` 必填枚举
  （`dispatchRun-workerStart` / `driver-headless-fallback`）；记录纪律含
  「以实际生效载体为准、不得按预期路径预填、切换禁回改历史行」三点；
  「dispatchRun 失败回执保留（冻结）」段要求派发失败的尝试同样落 runs.jsonl
  （carrier 记 dispatchRun-workerStart、无 envelope、failureClass 按实）随 receipts
  保留。§7 冻结「逐臂载体分布与平衡核对表」（臂 × carrier × outcome 计数 + 逐
  case 载体列项 + 平衡核对规则 + confounded-by-carrier 显形规则：受混淆指标不得
  干净归因）。`7ff01c0` 补齐固定节枚举链。信封四字段与 judge 指标零改动
  （judge-deterministic.ts 本修整轮未被触碰，符合 I-3 修法承诺）。
- **Minor-1**：§8 评估者改「独立评审通道（模型由控制器按当时路由方针指派）」。✓
- **Minor-2**：§5 补 judgeId 键序敏感注记（重算必须沿用 collectJudgeRuns 投影
  键序或同一序列化）。✓
- **Minor-3**：§7 逐 case 配对表增信封 attempt × runId 后缀 `a<N>` 对账列。✓
- **§11 修整记录**：DESIGN.md 新增评审修整记录节，六项与本评审发现一一对应。

### 3. 复跑证据（HEAD 7ff01c0，本评审亲自执行）

| 项 | 结果 |
|---|---|
| `pnpm run typecheck` | ✅ 0 错误 |
| `pnpm run test`（全量单测） | ✅ 470 tests / 469 pass / 1 skip（P0.5 nix 环境用例，先在）/ 0 fail |
| judge 确定性套件 | ✅ 9/9（含独立解析双路径 deepEqual 例） |

### 4. 文件纯度

`67d48c4` 仅 3 文件：DESIGN.md（+74/-? 修整主体）、phase-3.2-report.md（修整记录
与 I-1 表述更新）、judge 单测（I-1）。`7ff01c0` 仅 DESIGN.md 2 行。src 生产代码
本轮零改动；无其他阶段文件混入。

### 5. 过程注记（amend 偏差，记录不返工）

实现者对未 push 的 `ffd1f42` 做了 amend（现为 `67d48c4`），与简报「不改写历史」
字面有偏差。经核：`ffd1f42` 仅余本地悬空对象（`git cat-file -t` 为 commit），分支
`gov/workflow-profiles-impl` 无 upstream、全链未 push，amend 未影响任何已发布历史；
控制器指示「现不再次改写，记录即可」。本注记即记录。后续该分支 push 时按
rebase/force-with-lease 一次性处理，属控制器决定。

### 6. 移交

设计侧已无评审开放项。剩余动作归控制器：批准冻结（§9 冻结点）→ 发放
deepseek + kimi-for-coding 真实双臂窗口与凭据登记 → Phase B 驱动构建按 §4 契约
执行（含 §6 carrier 纪律与 §7 固定报告节）。对抗复核（Codex 只读）与最终评估在
报告产出后按 §8 执行面走。
