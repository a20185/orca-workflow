# 历史通知处置：legacy T3.3 集成测试「自然完成」通知簇（2026-11-21）

同一 legacy 运行反复上报完成通知，统一按历史件仅记录，不重开旧阶段、
不向任何 worker 追加工作、不进 M2 实现/评审分母。

## 归属判据（对每一笔均独立成立）

1. 当前 P3.3（M2 submit 重放 manifest 门）至今**未在 gov 系统声明任何
   任务**——规格/实现均由编排层 headless 子进程承载（KIMI 方案段、
   deepseek 实现段），不存在任何 gov taskId 与 struct dispatchId。
2. 通知措辞「T3.3 集成测试」只与 legacy T3.3（快进合并/归档/清理，
   commit febf1d5）的八场景真实 Orca worker 集成测试对应；M2 的
   plan T3 只有单测，全计划无「集成测试」阶段，M2 的测试链由编排层
   本地 `pnpm test:*` 承载，不经 Orca 派工。
3. 2026-11-21 当日已有 ghost 通知先例（docs/pilots/experiment/
   receipts/ghost-incident-20261121/）。

## 通知台账（3 笔）

| # | run | msg | worker | taskId | dispatchId | outcome | 判定 |
|---|---|---|---|---|---|---|---|
| 1 | run_903c19c9323f | msg_4e6f3d20f5cd | structworker_bd9266a2 | task_5829735f0d1c | ctx_f89f8339e68b | succeeded | 历史 legacy，仅记录 |
| 2 | run_d7bbf58398ff | msg_7f5fa4ffd42d | structworker_ed83a9fd | task_c90ac27852bc | ctx_ff550a41da12 | succeeded | 历史 legacy，仅记录 |
| 3 | run_d7bbf58398ff | msg_0567a3a80cbf | structworker_80c952a5 | task_8b23e9eec619 | ctx_81d7ac3a7f59 | succeeded | 历史 legacy，仅记录 |

说明：#2/#3 来自同一 run、task/dispatch 各不相同——符合 legacy T3.3
集成套件多 worker 多场景的派发形态；**连续历史通知不得误读为当前 M2
实现的多次验收**，M2 的验收面只有 6a5c8a0 的 pnpm 四门实测计数。

## 处置

- 不做 daemon 侧查询终验：编排调用翻转全局绑定的事故裁定仍然适用，
  且当前处于 M2 实现后/评审前的窗口，daemon 只读也避开。
- 若后续仍有同 run 通知到达，按本台账格式续记，处置口径不变。

## 续记 2026-11-21 16:2x（第四、五笔）

| # | run | msg | worker | taskId | dispatchId | outcome | 判定 |
|---|---|---|---|---|---|---|---|
| 4 | run_2a336694f973 | msg_f4cbb9ec9d99 | structworker_d87e6a06 | task_b9c20cc9fdf7 | ctx_e0cd1db37ed4 | succeeded | 历史 legacy，仅记录 |
| 5 | run_2a336694f973 | msg_f6ba85a7d2c5 | structworker_b449dbb2 | task_53544942e1fa | ctx_52df02d5c1ae | succeeded | 历史 legacy，仅记录 |

到达窗口：P3.4 实现者在飞期间。处置：同簇续滴，逐笔判历史、不进任何
P3.x 分母、不重开旧阶段；处置时点在 P3.4 提交（c488de4）之后落账，
避免混入其提交范围。处置口径与首节一致。
