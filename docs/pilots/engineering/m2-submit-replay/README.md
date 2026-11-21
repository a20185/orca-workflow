# P3.3 工程交付试点：M2 submit 重放 manifest 漂移

档位声明：**riskLevel=high × complexity=simple**——simple+high 不降档，
走「规格评审 → 实现评审 → 独立总审」三段链（本试点即 P2.3 review-gates
首个真实消费者）。

## 目录索引

- `evidence/baseline.md` — 基线取证（两重放分支 file:line 级缺陷定位、
  既有语义钉、漂移可观测性缺口）
- `adr-0001-replay-manifest-gate.md` — 决定记录（含 KIMI 方案段 R1/R2/R3
  修订处置）
- `plan.md` — 实施计划（T1 规格 → T2/T3 实现+测试 → T4 实现评审 →
  T5 独立总审 → T6 合并清理）
- `receipts/` — 真实模型回执（KIMI 方案段：指令原文、原始信封、结果
  文本、载体/模型/token 摘要）

## 当前状态

规格阶段完成，待独立规格评审（身份与后续实现评审、总审互不相同）。
