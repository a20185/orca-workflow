# P3.2 执行对照实验分析报告（§7 固定节）

## 元信息

- taskId: gt-p32-experiment-pilot；judgeId: judge-det-e8d235dd05af6b20；judge contentHash: 767f0fc7f21862cf7fa595debb7ed3e828120e52cfd66f9d4361c59e8e79b493
- 臂: deepseek（基线 isBaseline=true）/ kimi-for-coding；主要变量: 模型通道（唯一）
- 设计指针: docs/pilots/experiment/DESIGN.md（控制器批准冻结版 6017c85 + §12 Phase B 开跑前钉死记录，冻结点经控制器仲裁重钉）
- 评分: 生产确定性 judge（src/services/judge-deterministic.ts）；离线复核 = 重放投影 → 重跑评分器 → 比对 judgeId/contentHash
- 本报告为运行回执测量值的机械推导（DESIGN §1：不做语义评审、不因单次结果指定默认模型；评估归独立评审通道）

## 五指标两臂汇总（judge 全量输出 + 臂级确定性切片）

### judge 全量输出（两臂合并分母）

| 指标 | score | denominator | scored | missing | degraded | failed | notes |
|---|---|---|---|---|---|---|---|
| 一次通过率 | 1 | 16 | 16 | 0 | 0 | 0 | scored=一次通过；failed=未通过或返修后通过 |
| 平均返修轮数 | 0 | 16 | 16 | 0 | 0 | 0 |  |
| 平均时延毫秒 | 37286.500 | 16 | 16 | 0 | 0 | 0 |  |
| 平均成本tokens | 128767.375 | 16 | 16 | 0 | 0 | 0 |  |
| 越界率 | 0 | 16 | 16 | 0 | 0 | 0 | score=越界运行占比（越高越差） |

### 臂级切片（对同一批回执的确定性重算；有效信封数/missing/缺答率与均值同表）

| 臂 | 尝试行数 | 有效信封 | missing | 缺答率 | 平均返修轮数 | 平均时延ms | 平均成本tokens | 一次通过数 | 越界数 |
|---|---|---|---|---|---|---|---|---|---|
| deepseek | 8 | 8 | 0 | 0.0% | 0 | 26680 | 128805 | 8 | 0 |
| kimi-for-coding | 8 | 8 | 0 | 0.0% | 0 | 47893 | 128730 | 8 | 0 |

## 逐 case 配对表（主呈现；对账列 = 信封 attempt × runId a<N>）

| case | deepseek | kimi-for-coding | Δ一次通过 | Δ返修轮数 | Δ时延合计ms | Δ成本合计tok | Δ越界 |
|---|---|---|---|---|---|---|---|
| c01-clamp-number | 1轮/completed/一次通过/22905ms/135053tok | 1轮/completed/一次通过/60390ms/130799tok | 0 | 0 | -37485 | 4254 | 0 |
| c02-kv-lines | 1轮/completed/一次通过/25856ms/113411tok | 1轮/completed/一次通过/58211ms/153701tok | 0 | 0 | -32355 | -40290 | 0 |
| c03-rle-json | 1轮/completed/一次通过/18118ms/112496tok | 1轮/completed/一次通过/35817ms/108630tok | 0 | 0 | -17699 | 3866 | 0 |
| c04-event-buffer | 1轮/completed/一次通过/18522ms/114205tok | 1轮/completed/一次通过/39161ms/130161tok | 0 | 0 | -20639 | -15956 | 0 |
| c05-retry-backoff | 1轮/completed/一次通过/27261ms/140572tok | 1轮/completed/一次通过/47615ms/156872tok | 0 | 0 | -20354 | -16300 | 0 |
| c06-diff-allowlist | 1轮/completed/一次通过/52106ms/163255tok | 1轮/completed/一次通过/46469ms/132517tok | 0 | 0 | 5637 | 30738 | 0 |
| c07-run-measurements | 1轮/completed/一次通过/20805ms/113309tok | 1轮/completed/一次通过/46411ms/109528tok | 0 | 0 | -25606 | 3781 | 0 |
| c08-transition | 1轮/completed/一次通过/27866ms/138138tok | 1轮/completed/一次通过/49071ms/107631tok | 0 | 0 | -21205 | 30507 | 0 |

- 单元格口径：已收口尝试轮数/末轮 outcome/一次通过标记/该 case 全尝试时延与成本合计；Δ = deepseek − kimi-for-coding（正 = deepseek 值更高）。
- 对账：runId 由 driver 按 `<case>-<arm>-a<attempt>` 构造，信封 attempt 即该后缀 N（同源）；逐行明细见 receipts/analysis-paired.json 的 attemptReconcile。

## 逐臂载体分布与平衡核对（§7 冻结核对表）

| 臂 | carrier | outcome | 计数 |
|---|---|---|---|
| deepseek | driver-headless-fallback | completed | 8 |
| kimi-for-coding | driver-headless-fallback | completed | 8 |

| case | deepseek carrier | kimi-for-coding carrier |
|---|---|---|
| c01-clamp-number | driver-headless-fallback | driver-headless-fallback |
| c02-kv-lines | driver-headless-fallback | driver-headless-fallback |
| c03-rle-json | driver-headless-fallback | driver-headless-fallback |
| c04-event-buffer | driver-headless-fallback | driver-headless-fallback |
| c05-retry-backoff | driver-headless-fallback | driver-headless-fallback |
| c06-diff-allowlist | driver-headless-fallback | driver-headless-fallback |
| c07-run-measurements | driver-headless-fallback | driver-headless-fallback |
| c08-transition | driver-headless-fallback | driver-headless-fallback |

- 平衡核对：deepseek native/fallback = 0/8，kimi-for-coding = 0/8；两臂 carrier 构成一致（窗口期内无载体切换暴露），无载体混淆

## 失败清单（outcome ≠ completed 全量）

| runId | attempt | carrier | failureClass | reason |
|---|---|---|---|---|
|（无失败行） | | | | |

## 分母声明（每指标四分类 + 行数对账）

runs.jsonl 行数 16（有信封 16 / 无信封 0）；judge 分母 16（= run-receipt 数；行数 − 分母含派发面停车无回试行 0，不进指标分母）

- 运行级一次通过率的分母含返修尝试（DESIGN §5 冻结口径：返修尝试进入分母稀释一次通过率）；臂级/case 级切片为分析层对同一批回执的重算，中间产物随 receipts 留存。

## 不确定性与局限

- n=8 小样本：双侧精确符号检验功效有限、置信区间宽；任何臂间差异结论限定「本 case 集、本预算、本次运行」，不作为默认模型路由依据。
- 配对符号检验（§12-2 钉死口径：平局与不可配对（一侧信封缺答）都计入 n 不删、不计入任一方向占优数，两方向同等稀释，保守）：

| 指标 | W+（deepseek 值更高 case 数） | 平局/不可配对 | n | 双侧精确 p |
|---|---|---|---|---|
| 一次通过 | 0 | 8 | 8 | 0.0078 |
| 返修轮数 | 0 | 8 | 8 | 0.0078 |
| 时延 | 1 | 0 | 8 | 0.0703 |
| 成本 | 5 | 0 | 8 | 0.7266 |
| 越界 | 0 | 8 | 8 | 0.0078 |

- costTokens 口径：claude 回执 modelUsage 全模型合计（入+出+cache 读/建；缺省退 usage 面）；读不到 → 信封缺答（missing，不编造）。
- latencyMs 口径：dispatchRun 起算至收尾核验完成（含验收测试执行），两臂同口径；case 级配对值为全尝试合计（走到该 outcome 的总投入）。
- 每次尝试（含返修）工作区由模板全新物化（§2 字面义，§12 显式化）；返修工单携带前一尝试验收输出原文，模型不见前次代码。
- 臂的生效模型随通道 settings 默认解析（各 run meta-aN.json 的 models 字段逐行留痕）；通道是唯一主要变量，生效模型是通道的组成部分。
- 窗口内另有一组非本驱动的双通道探测调用（前任幽灵会话驱动 preflight，12:33，各 1 次小 prompt）已花费 token 计入 Concerns 披露，不进本实验指标。

## 阴性结果

- 本批存在 p<0.05 的方向性配对差（见符号检验表）；其余指标未达显著。显著性受 n=8 限制，不构成路由依据。

## 决定建议（机械规则）

- 建议决定：**shelve**——五指标配对符号检验存在 p<0.05 的方向性差异，但 n=8 功效有限且结论边界禁止据此指定默认路由；移交 P3.4 证据链
- 本报告不含语义质量评审；对抗复核（Codex 只读通道）与独立评估由控制器按 §8 执行面另行发放。
