# P3.2 执行对照实验驱动（Phase B）

`experiment-pilot.ts` —— DESIGN.md（控制器批准冻结版 6017c85 + §12 开跑前钉死
记录）的执行面。构建者：Phase B 运行驱动构建者（p3-2-phase-b，控制器仲裁
2026-11-21 裁定 B）；最终评估另派（§8 角色分离，本驱动不自评）。

> 归档说明：`experiment-pilot.ghost-20261121.ts` 是同日幽灵写者事件中由不可寻址
> 前任会话写入的同名驱动（未采用——停车即拆 rail 销毁 gov.db、resume 重新
> declare/lock 必拒、无决定/终审链；逐行审查见 execution/phase-3.2-report.md
> Phase B 节）。仅存档对照，勿 import/执行。其结构烟测门（smokeGate）设计经
> 控制器裁定吸收进本驱动（c01 两臂 a1 后结构校验）。

## 运行

```bash
# 全程（结构烟测门内联在 c01 两臂各 ≥1 次尝试后，不合格即退出码 2 停车）
node docs/pilots/experiment/driver/experiment-pilot.ts \
  --arm deepseek=/Users/souler/.cenv/local.json \
  --arm kimi-for-coding=/Users/souler/.cenv/kimi.json

# 配额/预算停车后恢复（PARKED → resumeExperiment → DESIGN_REVIEW → beginRuns → RUNNING）
node docs/pilots/experiment/driver/experiment-pilot.ts \
  --arm deepseek=… --arm kimi-for-coding=… \
  --resume docs/pilots/experiment/receipts/run-<stamp>-checkpoint.json
```

通道映射依据 `docs/research/model-routing-doctrine.md`：deepseek → local.json、
kimi-for-coding → kimi.json（channelId 由运行窗口钉入 gov 配置，settings 只传
绝对路径、不读内容）。

## 冻结口径落点（可核对）

| 设计条款 | 驱动落点 |
|---|---|
| §2 预算（48/1/1800/43200/1MiB） | task-spec 冻结值；服务侧 beforeRun 准入为真源 |
| §2 工作区（runRoot/runs/<runId>/ 模板全新物化） | `materializeWorkspace` 每次尝试复制 spec.md+template |
| §2/§12-1 运行顺序（case-major 交错 + case-adjacent 返修） | `runQueue` 主循环（pair 内 a1→a2→a3 收口后才进下一 pair） |
| §4 outcome（验收∧未越界∧未超时） | `runOneAttempt` 收尾核验；`scopeCheck` 变更集⊆{src/solution.ts} 且无删除 |
| §4.3 超时 stopRun 收口 | 双载体超时均 `stopRun(run_timeout)`，随后 completeRun、下一尝试前 `ensureRunning` 恢复 |
| §5 测量信封（四字段全有或全无） | `extractCostTokens`（modelUsage 全模型四路求和）；读不到整封缺答 |
| §6 runs.jsonl 行格式 + carrier 枚举 + dispatchRun 失败回执保留 | `appendRunRow`；PARKED/FAILED 派发面各有独立落行分支 |
| §7 固定节（配对表对账列/臂级缺答同表/载体分布平衡表/分母四分类） | `buildAnalysis` + receipts/analysis-*.json 中间产物 |
| §7 符号检验精确 p（§12-2 平局口径） | `signTestTwoSided`（平局计 n 不删、不计 W） |
| 停车/续跑（PARKED 保留证据） | 停车只写 checkpoint，不拆 rail；`resumeFrom` 经 `resumeExperiment` 恢复 |
| 收尾（评测→报告→决定→终审→清理） | `finishAndClose`：evaluateRuns→recordReport→recordDecision→conclude(accept)→DECIDED→cleanup 销毁 runRoot |
| 幽灵防线（控制器裁定） | 声明前/resume 时 import 面快照，每 case 边界复核漂移 + 外来派发 actor 核查 |
