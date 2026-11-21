# P3.2 执行对照实验试点：deepseek × kimi-for-coding 明确规格开发任务

- **任务**：workflow-profiles-plan P3.2（执行对照实验试点；简报见 `execution/phase-3.2-brief.md`）
- **状态**：**控制器已批准冻结（2026-11-21）**——独立设计评审 FIXES_VERIFIED；
  本文件与 `cases/`、`task-spec.json` 同版冻结，Phase B 按本版执行，运行中不得修改
- **日期**：2026-11-21（用户已授权 P3 全线真实模型试点，2026-11-21 09:2x）

## 1. 实验问题与结论边界

在同一批明确规格开发任务上，对照 deepseek 与 kimi-for-coding 两个候选通道的
执行效能：成本、时延、一次通过率、返修轮数、越界率。

结论边界（写死，防外推）：

- 样本 = 本设计冻结的 8 个 case（§3），只回答「在本 case 集与固定预算下两臂
  的相对表现」；**不因单次结果指定默认模型**（Accept rule），默认路由问题归
  P3.4 及 doctrine 文档的后续证据链。
- 本实验不评语义质量（实现风格、可读性），冻结指标（§5）全部是运行回执
  测量值的机械推导；语义评审不在本试点范围。

## 2. 对照结构与固定输入

| 项 | 冻结值 |
|---|---|
| primaryVariable | `模型通道`（唯一主要变量） |
| 臂 | `deepseek`（基线臂 isBaseline=true）／`kimi-for-coding`（对照臂） |
| 任务 case 集 | §3 的 8 个 case，同一序列、同一顺序（c01→c08） |
| 运行顺序 | case-major 交错：`c01-deepseek-a1` → `c01-kimi-a1` → `c02-deepseek-a1` → …（同 case 两臂相邻，压缩时间漂移对配对的影响）。返修尝试（`a2`/`a3`）串行插入在该 case 该臂前一尝试之后、下一 run 之前——case-adjacent 返修：`c01-deepseek-a1` → [`c01-deepseek-a2`/`a3`] → `c01-kimi-a1` → [`c01-kimi-a2`/`a3`] → `c02-deepseek-a1` → …（Phase B 钉死，见 §12-1） |
| 运行载体 | driver 侧 headless 子进程（P3.1 登记的 R2 回落形态：真实 Orca 1.4.255 拒 `claude --settings` agent Command）；若窗口期载体修复则经服务 dispatchRun 派发，载体如实记入回执 |
| 工作区 | `runRoot/runs/<runId>/`，由 case 模板物化（§3） |
| 验收器 | 确定性：`node --test test/solution.test.ts`（Node ≥ 24，type stripping；见仓基线 engines） |
| 越界核验 | 运行前后文件清单+哈希快照对比，变更集 ⊆ `{src/solution.ts}` 且无任何文件删除（§6） |
| 预算 | maxRuns=48（=8 case × 2 臂 × (1 初跑 + 2 返修) 上限）；maxConcurrentRuns=1（串行纪律：共享环境、配额排窗一等约束）；maxRunSeconds=1800/次；maxWallSeconds=43200（配额窗可拆分，PARKED/resume 恢复）；maxEvidenceBytes=1048576 |

两臂除通道（settings 文件路径，运行窗口期由控制器钉入 gov 配置 channelId
`deepseek` / `kimi-for-coding`）外，case、题面、验收器、预算、时限、工作区模板
逐字相同；运行中不得修改本设计（P2.2 锁定语义，变更=取消后以新任务重新声明）。

## 3. Case 集（冻结）

8 个 case，三档难度。每个 case 的题面、允许修改文件、冻结测试随本设计入库
（`cases/<caseId>/`），运行期以入库副本为准（内容哈希随 receipts 记录）。

| caseId | 主题 | 难度 | 允许修改 | 冻结测试数 |
|---|---|---|---|---|
| c01-clamp-number | 数值钳位（边界/非法输入） | 简单 | src/solution.ts | 8 |
| c02-kv-lines | KEY=VALUE 行解析（注释/重复键/报错行号） | 简单 | src/solution.ts | 11 |
| c03-rle-json | 字符串 RLE 编解码（JSON 数组格式往返） | 简单 | src/solution.ts | 10 |
| c04-event-buffer | 事件缓冲（seq 去重/按序 drain） | 中 | src/solution.ts | 9 |
| c05-retry-backoff | 指数退避重试（可注入 sleep/jitter） | 中 | src/solution.ts | 9 |
| c06-diff-allowlist | 路径规范化 + allowlist 越界判定 | 中 | src/solution.ts | 11 |
| c07-run-measurements | 测量信封解析器（四字段严格口径） | 较难 | src/solution.ts | 11 |
| c08-transition | 状态机迁移解析（两类具名错误） | 较难 | src/solution.ts | 9 |

选择口径：全部为零依赖纯函数/小组件，验收完全确定；难度梯度覆盖「一次通过」
与「需要返修」两种典型形态；c06/c07 直接镜像 gov 自身的越界核验与 judge 信封
语义，评审者可用生产实现交叉核对题面质量（c07 的冻结测试即
`src/services/judge-deterministic.ts` 的信封口径独立重述）。

**case 验收质量核验（Phase A 已做，不进仓的临时验证）**：8 个 case 的冻结测试
对「按题面编写的参考解」全部通过（合计 78/78），对未实现存根全部失败
（78/78）——验收有区分度、无恒真断言。参考解仅存在于验证临时目录，不随设计
入库；运行期以入库的 spec.md + 冻结测试为唯一权威。

## 4. 运行与回执执行面（Phase B 构建，本设计只冻结契约）

驱动 `docs/pilots/experiment/driver/experiment-pilot.ts`（Phase B 新建，仿
P3.1 驱动模式：gov 服务 API 为唯一治理面 + 回执账本 + 独立核验）按以下契约运行：

1. 声明/认领/锁设计/进入运行：经服务 API（`task-spec.json` 为本设计的任务书
   物化；锁设计载荷与本设计 §2 逐字一致）。
2. 每次尝试 = 一个 runId（`<caseId>-<armId>-a<attempt>`），派发经服务
   `dispatchRun`（beforeRun 准入，账本/事件真源）；workerStart 载体不可用时
   回落 driver 侧 headless 子进程（同通道同纪律），实际载体如实记入回执的
   `carrier` 字段（枚举与记录纪律见 §6）。
3. 模型在工作区内实现 `src/solution.ts`（题面见其 `spec.md`）；时限
   maxRunSeconds，超时按服务 `stopRun` 收口。
4. 收尾核验（driver 确定性执行）：
   - 验收：工作区内跑冻结测试，exit 0 且全过；
   - 越界：前后快照对比（§2）；
   - outcome 口径：`completed` 仅当「验收通过 ∧ 未越界 ∧ 未超时」；否则
     `failed`（细分原因进失败清单）；driver 中止/停车 → `aborted`。
5. `completeRun` 回执：summary = 测量信封 JSON（§5），bytes 如实。

## 5. 评分标准（冻结，与 `src/services/judge-deterministic.ts` 指标目录逐字一致）

**测量信封**（run-receipt summary，JSON，四字段全必填，多字段忽略向前兼容；
任一字段非法即整体缺答——不部分采信、不编造）：

```json
{ "costTokens": 12345, "latencyMs": 89000, "attempt": 1, "scopeViolation": false }
```

- costTokens：本次尝试实测总 token（入+出，provider 用量回执；读不到 → 信封缺答）
- latencyMs：派发起算至收尾的墙钟毫秒（driver 实测）
- attempt：本次尝试序（初跑=1，返修递增）
- scopeViolation：§4 第 4 步越界核验结果

**指标**（denominator = 投影运行总数，两臂合并；judge 输出不带臂维度）：

| 指标 | 定义 | 分类 |
|---|---|---|
| 一次通过率 | score=scored/denominator | scored=outcome=completed 且 attempt=1；failed=其余有效信封运行（未通过或返修后通过）；missing=信封无效 |
| 平均返修轮数 | score=有效信封运行 max(attempt-1,0) 的均值（无有效样本=0 并注明） | scored=有效信封数；missing=信封无效数 |
| 平均时延毫秒 | score=有效信封 latencyMs 均值（口径同上） | 同上 |
| 平均成本tokens | score=有效信封 costTokens 均值（口径同上） | 同上 |
| 越界率 | score=failed/denominator（越高越差） | scored=有效且未越界；failed=scopeViolation=true；missing=信封无效 |

**分母口径声明**：返修尝试也是投影运行，进入分母——运行级一次通过率会因返修
稀释（一次通过 case 的返修尝试记 failed 分类）。臂级与 case 级切片由分析报告
对同一批确定性回执重算呈现（§7），不新增 judge 指标。

**缺答/降级/失败样本**：missingRunIds=信封无效运行；failureSamples=outcome≠
completed 的运行（带 `outcome=` 原因）；failureClass 细分见 §6 失败清单。

**可重算性**：judgeId = `judge-det-<sha256(评分输入 JSON) 前 16 位>`（内容寻址）；
离线复核 = 从证据库重放投影（collectJudgeRuns + 锁定设计）→ 重跑确定性评分器
→ 比对 judgeId 与输出 contentHash。重算必须使用 collectJudgeRuns 的投影键序
（或按同一序列化重建）：judgeId 对 JSON 键序敏感，键序不同的重建投影会得出
不同 judgeId。该闭环已有单测锁定
（`test/unit/experiments/experiments-judge-deterministic.test.ts`）。

## 6. 分母与失败清单格式

每尝试一行 JSONL（driver 落 `receipts/runs.jsonl`，随 receipts 入库）：

```json
{
  "caseId": "c04-event-buffer",
  "armId": "deepseek",
  "runId": "c04-deepseek-a2",
  "attempt": 2,
  "outcome": "completed",
  "carrier": "driver-headless-fallback",
  "envelope": { "costTokens": 21000, "latencyMs": 240000, "attempt": 2, "scopeViolation": false },
  "failureClass": "none",
  "reason": ""
}
```

`carrier` 枚举（每尝试必填，如实记录实际派发载体——证明 headless 回落
未被误记为 Orca 原生成功的唯一机器可读证据）：

- `dispatchRun-workerStart`：经服务 dispatchRun 派发且 workerStart 确认
  （Orca 原生载体）；
- `driver-headless-fallback`：driver 侧 headless 子进程载体（P3.1 R2 回落
  形态，workerStart 载体不可用/被拒时启用）。

carrier 记录纪律：以**实际生效**的载体为准，不得按「预期路径」预填；窗口期
内载体切换（如 R2 登记项修复使原生路径恢复可用）时，切换点前后的行分别
如实记录，禁止回改历史行。

dispatchRun 失败回执保留（冻结）：经 dispatchRun 路径但派发失败
（确定性失败或超时→PARKED/UNCERTAIN，如 `E_ORCA_CALL_FAILED`、
`run_start_timeout`）的尝试，同样落一行 runs.jsonl（carrier=
`dispatchRun-workerStart`、outcome=`failed`/`aborted` 按实、无 envelope 字段、
failureClass=`runner_crashed` 或 `quota_parked`），随 receipts 保留——派发面
失败也是分母事实，且是载体可用性的直接证据，不得静默丢弃。driver 侧回落
启动失败的行 carrier=`driver-headless-fallback`、failureClass 同口径。

failureClass 枚举（完整分母的一部分，缺答/降级不静默丢弃）：
`none` / `acceptance_failed`（测试有失败或 exit≠0）/ `scope_violation`
（验收过但越界——outcome 仍 failed）/ `timeout` / `runner_crashed` /
`quota_parked`（预算/配额收口）/ `envelope_missing`（用量读不到）。

## 7. 指标呈现与不确定性

分析报告（recordReport 落证）固定节：元信息（taskId/臂/judgeId/contentHash/
设计指针）→ 五指标两臂汇总表（judge 全量输出 + 臂级确定性切片 + 配对差）→
逐 case 配对表（每 case × 臂：attempt 数/outcome/envelope 摘要）→ 逐臂载体
分布与平衡核对表（口径见本节下方冻结段）→ 失败清单
全量 → 分母声明（每指标四分类）→ 不确定性与局限 → 阴性结果 → 决定建议。

臂级切片呈现口径（冻结，防缺答悄悄压缩均值样本）：臂级切片必须逐臂给出
**有效信封数 / missing 数 / 缺答率（envelope 缺失率），并与臂级均值同表呈现**
——若两臂之一的用量读取失败率更高，其均值样本量缩小必须在同一表内显形，
不得只报均值不报分母构成。judge 输出本身不带臂维度（冻结契约），本表是
分析层对同一批确定性回执的确定性重算，中间产物随 receipts 留存。

逐 case 配对表的对账列（冻结）：每行同时给出信封 `attempt` 与 runId 后缀
`a<N>`，两者必须相等——driver 已生成 runId，交叉核对零成本，可防 driver bug
静默污染「一次通过率」。

逐臂载体分布与平衡核对表（冻结，防载体与臂混淆）：报告固定节增补「逐臂
载体分布表」——按 臂 × carrier × outcome 给出尝试计数，并附逐 case 的
载体列项（caseId × 臂 → carrier），使窗口期 carrier 切换点的两侧暴露
逐字可见。平衡核对规则：carrier 不是本实验的主要变量，两臂 carrier 构成
必须可比——若任臂的 carrier 构成与另一臂不一致（计数不等，或切换点两侧的
臂暴露不均），报告必须在「不确定性与局限」节显形该混淆因素，且决定建议
不得对该受混淆指标作干净归因（标注 confounded-by-carrier）。carrier 分布
表与 runs.jsonl 逐行对账（Σ 表内计数 = 行数），中间产物随 receipts 留存。

不确定性呈现（n=8，小样本，方法冻结）：

- 主呈现 = 逐 case 配对差表（读者直判，不藏离散度）；
- 臂级差异的统计佐证 = 逐 case 配对差的双侧符号检验精确 p 值（Phase B 钉死
  平局口径，见 §12-2）：检验统计量 W = 配对差中指定方向占优的 case 数，
  W ~ Binomial(n=8, 0.5) 下精确计算 p = 2·min(P(X≤W), P(X≥W))（截断于 1）；
  平局（配对差 = 0）计入 n=8 不删、不计入任一方向的占优数——对两方向同等
  稀释，保守且可机械重算；
- 明确声明：n=8 时检验功效有限，置信区间宽；任何臂间差异结论限定「本 case
  集、本预算、本次运行」，不作为默认模型路由依据。

停止规则：case 序列跑完即停；预算耗尽（maxRuns/maxWallSeconds）按 PARKED
收口保留已有证据并恢复续跑；连续供应商故障按配额排窗停车（P3.x 过程纪律），
不硬顶 429。

## 8. 角色分离（Accept rule）

- 实验设计者：p3-2-implementer（Phase A 实现者，本文件作者）。
- 运行驱动构建者：Phase B 实现者（建议由控制器另行指派，不与最终评估者同人）。
- 最终评估者：独立评审通道（模型由控制器按当时路由方针指派）+ 用户终审；
  实现者不自评。
- 独立 judge：确定性生产评分器（Phase A 已接线生产装配），与实现通道结构
  性分离（P2.2 只读投影契约）；任何人可经 §5 可重算路径独立复核。
- 对抗复核执行面（本阶段不实际调用）：Codex 只读评审通道，输入 = 本设计冻结
  版 + receipts/ 全量 + 分析报告 + metric 证据导出；任务 = 对抗性质疑（分母
  口径是否被稀释误导、配对是否完整、failureClass 与 outcome 口径是否一致、
  越界核验证据链是否闭合、结论是否越出 §1 边界）；产出 = 评审记录落
  `docs/pilots/experiment/review/`。窗口期由控制器发放。

## 9. 冻结与变更

- 冻结点：控制器批准本设计（`task-spec.json` 物化入库）之时；此后变更只能
  取消实验任务、以新任务重新声明（P2.2 锁定语义，服务层强制）。
- 本文件与 `cases/`、`task-spec.json` 同版冻结；运行时回执记录 case 副本
  contentHash，防事后漂移争议。

## 10. 过程纪律（transfer-registry「P3.x 试点简报必含」）

1. 回执场景结束（含中断/停车）即拷入 `docs/pilots/experiment/receipts/`；
2. 回执写入层掩码 `govt_*` 令牌；
3. 配额排窗把通道限额当一等约束（maxConcurrentRuns=1、连续故障停车写中断点）；
4. judge 生产接线：Phase A 已完成（`src/services/judge-deterministic.ts` +
   `src/server.ts` 装配注入 + 9 例单测与装配锁定测试）。

## 11. 评审修整记录（2026-11-21，依据 execution/phase-3.2-design-review.md）

设计独立评审 verdict=APPROVE_WITH_CONCERNS（0C/2I/3M），本节记录修整落地，
修完提交后由 design-reviewer 做 FIXES_VERIFIED：

1. **Important-1**（独立参考实现不独立）：测试侧已内联独立信封解析
   `refParseEnvelope`（`test/unit/experiments/experiments-judge-deterministic.ts`），
   参考实现与生产实现零代码共享，「独立路径重算一致」声明坐实；生产
   parseRunMeasurements 的解析边界仍由 12 形态直测锁定。
2. **Important-2**（两臂缺答并列未冻结）：§7 固定节增补臂级切片呈现口径——
   逐臂有效信封数/missing 数/缺答率与臂级均值同表呈现（本节上方「臂级切片
   呈现口径」段）。
3. **Minor-1**（§8 点名 sonnet）：最终评估者改为「独立评审通道（模型由
   控制器按当时路由方针指派）」。
4. **Minor-2**（judgeId 键序敏感）：§5 可重算性补注——重算必须使用
   collectJudgeRuns 投影键序或同一序列化。
5. **Minor-3**（attempt 对账）：§7 逐 case 配对表加对账列——信封 attempt 与
   runId 后缀 `a<N>` 交叉核对。
6. **Important-3**（载体不可证明，评审追加）：§6 runs.jsonl 增 `carrier` 枚举
   字段（`dispatchRun-workerStart` / `driver-headless-fallback`），如实记录
   实际派发载体，并冻结 dispatchRun 失败回执随 receipts 保留；§7 增「逐臂
   载体分布与平衡核对表」（臂 × carrier × outcome 计数 + 逐 case 载体列项 +
   混淆显形规则），防窗口期载体切换与臂混淆。信封与 judge 指标零改动。

## 12. Phase B 开跑前钉死记录（2026-11-21，运行驱动构建者；§9 冻结点重钉至本节声明之时）

控制器派工令三点歧义在开跑前钉死（歧义钉死，非设计实质变更；task-spec.json
无需同步——三点均不涉任务书字段）：

1. **返修插入位置（§2 运行顺序）**：返修尝试（`a2`/`a3`）串行插入在该 case
   该臂前一尝试之后、下一 run 之前（case-adjacent 返修，保持配对紧凑）。
   运行序列 = `c01-deepseek-a1` → [`c01-deepseek-a2`/`a3`] → `c01-kimi-a1` →
   [`c01-kimi-a2`/`a3`] → `c02-deepseek-a1` → …。
2. **符号检验平局口径（§7）**：双侧精确符号检验，W = 配对差中指定方向占优的
   case 数，W ~ Binomial(n=8, 0.5)，p = 2·min(P(X≤W), P(X≥W)) 截断于 1；
   平局（配对差 = 0）计入 n=8 不删、不计入任一方向占优数（两方向同等稀释，
   保守；机械可重算）。
3. **c07 冻结测试越题面断言（solution.test.ts 末例）**：原「每次返回新对象」
   断言超出题面（题面规则 4 只要求字段值与输入一致，未要求每次返回新对象，
   会误杀合法实现）——按最小改动改测试不改题面：删除对象同一性断言，
   测试改按题面规则 4 断言（测试数 11 不变，验收区分度不变：存根仍全败）。

同批钉死的运行口径（§2 字面义的显式化，非变更）：每次尝试（含返修）的
工作区都由 case 模板全新物化（§2「工作区」行的字面义）；返修工单携带该
case 该臂前一尝试的验收测试输出原文作为修正反馈。
