# P3.2 执行对照实验 receipts 目录

任务 `gt-p32-experiment-pilot`（8 case × deepseek/kimi-for-coding 两臂，2026-11-21 04:52 批）
的运行回执、分析产物与决定更正记录。

## 权威决定摘要（P3.4 及后续唯一读取入口）

- **`run-202611210452-final-summary.json`** —— 本实验的**唯一权威决定摘要**：
  outcome=shelve，理由为「本 8 case 集中无任何指标存在 p<0.05 的方向性差异；
  deepseek 时延 7/8 case 更快为一致性趋势（双侧精确符号检验 W+=1、p=0.0703125，
  不显著）；成本无差异（W+=5、p=0.7265625）；n=8 功效有限，不指定默认模型，
  移交 P3.4 证据链」。
- **`run-202611210452-finalize-receipts.jsonl`** —— 决定更正的增补回执（更正内容、
  独立评审出处、原始文件未改动声明）。按 `execution/transfer-registry.md`
  「回执事实修正统一走 finalize-receipts 增补文件模式」登记。

## 原始错误派生记录（保留但不得引用其决定理由）

- `run-202611210452-summary.json` —— judge 原始决定摘要，**保留不动**。
  其 `decision.rationale` 的「五指标配对符号检验存在 p<0.05 的方向性差异」
  **表述错误**：三个 p<0.05 指标（一次通过率/返修轮数/越界率）8 case 配对差全零、
  无方向，0.0078125 是 DESIGN §12-2 钉死口径（平局计 n 不删）在全平局下的机械输出，
  非方向性证据。更正依据：`execution/phase-3.2-final-review.md`（独立最终评估，
  APPROVE_WITH_CONCERNS，finding 1 与 §5）。

## 原始运行与分析产物（未随本目录 README 更动）

- `runs.jsonl` —— canonical 16 行（8 case × 2 臂，无幽灵/取消行）。
- `analysis-paired.json` / `analysis-arm-slices.json` —— 分析层确定性重算产物
  （配对差、符号检验、臂级切片、attempt 对账）。
- `runs/` —— 逐 run `meta-aN.json`、`test-output-aN.txt` 等原始证据。
- `ghost-incident-20261121/` —— 0446 授权幽灵 5 行 + 0448 取消 1 行的封存证据
  （与 canonical 16 行隔离，未进分母）。
- 其余 `preflight-channel-probe-*`、`import-snapshot-*`、`r1-claim-*` 等过程回执。

## 已知缺口（后续试点须补）

- **judge 输入投影未随 rail 留存**：rail 已拆除、receipts 未存 judge 输入投影
  JSON，judgeId 离线内容寻址重放暂不可从现存工件离线执行（五指标已由独立评审
  自原始行重算逐位吻合）。**后续试点须随 receipts 留存 judge 输入投影 JSON**，
  使 DESIGN §5 可重算性闭环可真正离线执行。
