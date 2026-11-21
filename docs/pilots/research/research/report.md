# gov 治理研究试点（P3.1）研究报告草稿

## 0. 范围与证据口径

本稿只综合 `analysis-input.json` 所列 13 份 `facts.md`。外部系统的行为均以文末行内证据编号标注；gov 现状四轴来自本次工作指令，不伪装成外部来源事实。凡涉及 gov 的适配度、迁移成本、复杂度或协议兼容性，均属**待验证的研究假设**，在 `notes.json` 中标为 `unknown=true`。

本批笔记共有 **55 条有据主张、8 条未知主张**（服务层计数：`analysis/*.json` 五件合计 63 条主张，减去 8 条 `unknown=true`）。下文“未覆盖”只表示本批事实文件没有相应记载，不表示外部系统在所有文档或实际产品中一定没有该能力。

## 1. 来源清单

| sourceId | evidenceId | URI | 字节数 |
|---|---|---|---:|
| langgraph-durability | gwe_tQcJegci9FlwUXg1 | https://docs.langchain.com/oss/python/langgraph/durable-execution | 12,096 |
| langgraph-human-in-loop | gwe_sKX8M-VrV6klYCVN | https://docs.langchain.com/oss/python/langgraph/interrupts | 33,806 |
| temporal-timeouts | gwe_OYt_Chy8rsD7gesz | https://docs.temporal.io/develop/go/workflows/timeouts<br>https://docs.temporal.io/develop/go/activities/timeouts | 12,881 |
| temporal-retry-policy | gwe_SRYef_pi9EyepkxT | https://docs.temporal.io/develop/go/failure-detection | 10,404 |
| temporal-continue-as-new | gwe_4_Y6AxrBZdD82wte | https://docs.temporal.io/concepts/what-is-continue-as-new | 1,641 |
| temporal-durable-execution | gwe_C-V5cpGeQmY1M3Yl | https://docs.temporal.io/encyclopedia/architecture/how-temporal-works.md | 11,569 |
| crewai-flows | gwe_WrUkXM1mqP96Fxv3 | https://docs.crewai.com/concepts/flows | 21,534 |
| autogen-core-cancellation | gwe_VDYUnoeSeihKw9A9 | https://microsoft.github.io/autogen/stable/user-guide/core-user-guide/cookbook/termination-with-intervention.html | 3,318 |
| airflow-task-retries | gwe_4Rl9iXxTx0a_40IA | https://airflow.apache.org/docs/apache-airflow/stable/core-concepts/tasks.html | 17,249 |
| prefect-retries | gwe_CAQ4NHfCMOobVMDR | https://www.prefect.io/docs/v3/how-to-guides/workflows/retries.md | 5,260 |
| argowf-retry-strategy | gwe_ACr40yDDsgtj52_P | https://argo-workflows.readthedocs.io/en/stable/retries/ | 3,740 |
| burr-durable | gwe_Ms9wKjsYOWGTxXEq | https://burr.dagworks.io/ | 60,984 |
| paper-mast | gwe_zCeW_r7PajG_DrWZ | https://arxiv.org/html/2503.13657v3 | 102,419 |

字节数采用 `analysis-input.json` 的 `sourceBytes`。MAST 的事实文件说明其 HTML 截断至约 100 KB、止于附录 N.10 中部，因此对论文末尾内容不作推断。[gwe_zCeW_r7PajG_DrWZ]

## 2. 按主题综合

### 2.1 预算准入形态

- **Temporal 同时展示“可选 Workflow 时间预算”和“强制 Activity 时间准入”。** Workflow 的 Execution、Run、Task 超时在启动参数中声明，默认不重试且官方一般不建议设置 Workflow 超时；Activity 则必须设置 Start-To-Close 或 Schedule-To-Close 之一，并另有 Schedule-To-Start 与 Heartbeat 超时。[gwe_OYt_Chy8rsD7gesz] [gwe_SRYef_pi9EyepkxT]
- **重试默认值不能等同于有限预算。** Temporal Activity 默认策略为 1 秒初始间隔、退避系数 2、最大间隔 100 秒、`MaximumAttempts=0` 即不限次数；Workflow 则默认不重试，二者姿态相反。[gwe_OYt_Chy8rsD7gesz] [gwe_SRYef_pi9EyepkxT]
- **Temporal 还有事件历史容量预算，但计量对象不是来源字节。** 单次 Workflow Execution 限 50,000 事件或 50 MB，每 10,000 事件或 10 MB 告警，参数与结果均消耗历史，超限导致执行失败。[gwe_4_Y6AxrBZdD82wte]
- **Airflow 给出最清晰的多层预算组合。** `execution_timeout` 限每次执行，reschedule sensor 的 `timeout` 限总时长且重试不重置，`retries` 又是不可被策略突破的次数硬上限；示例将 60 秒、3600 秒和 2 次重试同时声明。[gwe_4Rl9iXxTx0a_40IA]
- **失败类型可以成为重试准入条件。** Airflow 的异常规则按顺序首条匹配并返回 RETRY、FAIL 或 DEFAULT；Argo 用 retryPolicy 与 expression 的逻辑与筛选失败类型，且每次尝试后重评。[gwe_4Rl9iXxTx0a_40IA] [gwe_ACr40yDDsgtj52_P]
- **Prefect 将重试配置分布在 flow、task 和全局默认值三层。** 延迟可用标量、列表、指数退避和 jitter，动态条件可拒绝重试；新建 child run 使用独立重试预算。[gwe_CAQ4NHfCMOobVMDR]
- **LangGraph、CrewAI、Burr 的本批文档没有通用资源预算。** LangGraph 的 durability 是持久性与性能权衡而非预算，Burr 的逐步持久化间隔和并行度示例也不是超时或重试上限，CrewAI 明示的是 API key、项目类型和 CLI 版本等运行条件。[gwe_tQcJegci9FlwUXg1] [gwe_WrUkXM1mqP96Fxv3] [gwe_Ms9wKjsYOWGTxXEq]
- **AutoGen 示例把预算放在应用业务逻辑中。** agent 在消息数大于 3 时发布带原因的 Termination，并非框架统一的墙钟、字节、费用或重试限制。[gwe_VDYUnoeSeihKw9A9]
- **MAST 的迭代截断是案例干预，费用数字是事后研究成本。** ChatDev 案例设 maximum iteration cutoff 防无限循环；平均每轨迹 1.8 美元是 LLM 注释成本，不能解释为运行时费用准入。[gwe_zCeW_r7PajG_DrWZ]

**对 gov 的研究含义（未知）：** 外部材料可支持“拆分单次、总量、次数和错误类型预算”的候选设计，但不能证明这些维度与 beforeSource 的来源数、来源字节、墙钟一一对应，也没有迁移工作量数据。

### 2.2 停车与证据保留

- **LangGraph 把保留时机做成显式三档。** `exit` 只在退出时保存，无法恢复执行中途崩溃；`async` 与下一步并行落盘但有未写风险；`sync` 在下一步前落盘，持久性最强且有性能开销。[gwe_tQcJegci9FlwUXg1]
- **LangGraph drain 是协作式边界停车，不是强杀。** 当前 superstep 完成后保存可恢复检查点，尚有工作时抛带 reason 的 GraphDrained；子图可向上冒泡，自然完成与 drain 可由 `drain_requested` 区分。[gwe_tQcJegci9FlwUXg1]
- **interrupt 保存的是精确图状态与可序列化中断负载。** 错误态也可恢复，等待可以无限期，并行中断各带 id；但恢复仍受节点重放规则约束。[gwe_sKX8M-VrV6klYCVN]
- **Temporal 以全量 Event History 支撑等待与故障移交。** Workflow 等待 Activity、Timer 或 Signal 时停车，Activity 成败及结果进入事件历史，Worker 或机器失败后可由新 Worker 重放。[gwe_C-V5cpGeQmY1M3Yl]
- **心跳 details 是更细粒度的进度证据。** Temporal 心跳超时后把最后 details 随 TimeoutError 返回，重试可读取完成索引后继续；但心跳可能被 Worker 节流，取消也依赖心跳送达。[gwe_OYt_Chy8rsD7gesz] [gwe_SRYef_pi9EyepkxT]
- **Continue-As-New 是历史轮换而非原执行重开。** 它原子完成旧执行，以同 Workflow Id、新 Run Id、全新历史和最新相关状态启动新执行；完整历史在 Namespace 保留期保存，大历史会拖慢故障移交。[gwe_4_Y6AxrBZdD82wte]
- **Burr 的失败记录明确保留动作前状态。** post-run hook 在每个 action 后写入身份、序号、位置、状态与 completed/failed 标记，缺省加载最近完全完成 action 后的状态；并行子应用默认级联同一套持久化与跟踪。[gwe_Ms9wKjsYOWGTxXEq]
- **CrewAI 与 Prefect 都强调结果复用，但粒度不同。** CrewAI 以 @persist、SQLite、UUID 和事务状态更新支持失败或重启后重载；Prefect 只在 child 成功且结果持久化时复用，否则新 run 重跑，同时保留旧 run 状态和历史。[gwe_WrUkXM1mqP96Fxv3] [gwe_CAQ4NHfCMOobVMDR]
- **Airflow 有丰富等待状态，却不能据此推断证据完整保留。** `up_for_retry`、`up_for_reschedule`、`awaiting_input` 等区分等待形态，zombie 实例可周期清理；该页仅说明 XCom 传递任务数据，没有说明达限时输出与日志保留细节。[gwe_4Rl9iXxTx0a_40IA]
- **AutoGen 与 Argo 的本批证据较窄。** AutoGen 只展示终止消息及 reason 留在 handler 内，Argo 只展示 `lastRetry` 的退出码、状态、时长和消息，未覆盖达限停车及 Pod、产物保留。[gwe_VDYUnoeSeihKw9A9] [gwe_ACr40yDDsgtj52_P]
- **MAST 同时提供“保留轨迹”的价值和“丢上下文”的反例。** 数据集保留 1642 条带理由的注释轨迹；案例中存在等待用户、无进展 Continue、对话重置和上下文截断，后两者会丢失进度或回退历史。[gwe_zCeW_r7PajG_DrWZ]

**对 gov 的研究含义（未知）：** 检查点、事件历史、心跳进度和动作前状态都是候选证据形态，但本批事实没有“PARKED 后仍接收迟到来源”的直接对应机制，也没有保留 gov 现有审计语义所需的存储与回放成本。

### 2.3 确定失败 vs 结局不确定

- **Temporal 与 Airflow 都把心跳失联收敛为 failed，而非保留一个通用未知结局。** Temporal 在 Heartbeat Timeout 内未收到心跳即判 Activity 失败并可能重试；Airflow 周期发现 running 但作业不活动的实例后标 failed 或在有余量时重试。[gwe_OYt_Chy8rsD7gesz] [gwe_SRYef_pi9EyepkxT] [gwe_4Rl9iXxTx0a_40IA]
- **确定不重试可以显式声明。** Temporal 的 Schedule-To-Start 超时按设计不可重试，NonRetryableErrorTypes 列出不可重试错误；AirflowFailException 忽略全部剩余重试且不再咨询策略，sensor 总时长超时也不重试。[gwe_OYt_Chy8rsD7gesz] [gwe_SRYef_pi9EyepkxT] [gwe_4Rl9iXxTx0a_40IA]
- **重试策略本身也是一种结局裁决。** Airflow 的 RETRY、FAIL、DEFAULT 决策写任务日志，Argo 按 Failed、Error、transient 分类，Prefect 的 retry_condition_fn 返回 False 后以异常退出。[gwe_4Rl9iXxTx0a_40IA] [gwe_ACr40yDDsgtj52_P] [gwe_CAQ4NHfCMOobVMDR]
- **Temporal Workflow 的终局是单向关闭。** 完成、failure、cancellation、termination、continue-as-new 都从 open 进入 closed 且不重开，客户端在关闭后读取最终 result 或 failure；总览页未设结果未知类别。[gwe_C-V5cpGeQmY1M3Yl]
- **LangGraph 明确承认“已产生副作用但未完成”的危险区间。** 已开始但未成功完成的 task 恢复时重跑，可能重复副作用，需要幂等键或检查已有结果；这仍不是一套独立的 UNCERTAIN 状态机。[gwe_tQcJegci9FlwUXg1] [gwe_sKX8M-VrV6klYCVN]
- **Burr、CrewAI、AutoGen 的本批材料没有不确定结局机制。** Burr 持久层只有 completed/failed，CrewAI 的 success/failed 只是用户路由值，AutoGen 只展示带 reason 的 Termination。[gwe_Ms9wKjsYOWGTxXEq] [gwe_WrUkXM1mqP96Fxv3] [gwe_VDYUnoeSeihKw9A9]
- **MAST 提供的是评估分类，不是运行时未知结局协议。** 它按是否达到任务目标判定失败，将人工成败评价与人工或 LLM 失败模式标注分离，并发现成功运行也可能含非致命失败模式。[gwe_zCeW_r7PajG_DrWZ]

**对 gov 的研究含义（未知）：** 没有证据表明把心跳超时归为 failed 能兼容 gov 的 UNCERTAIN。尤其“阻断第二认领、资源不清理”涉及认领 fencing、结果核对和资源生命周期，本批材料没有直接验证。

### 2.4 恢复入口与幂等

- **LangGraph 故障恢复以持久身份为中心。** 同 thread_id 加 None 可从最后成功检查点恢复；前置条件是 checkpointer、thread_id，以及把非确定性和副作用操作包入 task。[gwe_tQcJegci9FlwUXg1]
- **LangGraph 恢复是重放，不是从断点代码行继续。** StateGraph 从停止节点开头、Functional API 从 entrypoint 开头重放；完成 task 取回持久结果，未完成 task 重跑，因此副作用必须幂等或去重。[gwe_tQcJegci9FlwUXg1]
- **HITL 使用同 thread_id 的 Command(resume=...)。** 这是唯一设计为 invoke/stream 输入的 Command 模式；多中断按 interrupt ID 映射值，普通中断按索引匹配，整个节点从头重跑，interrupt 前副作用由调用方保证幂等。[gwe_sKX8M-VrV6klYCVN]
- **Temporal 同时存在系统自动重试和 Worker 重放。** Activity 按 RetryPolicy 自动重试，可读心跳 details 续跑并以 NextRetryDelay 改间隔；Workflow 由 Worker 轮询 Task Queue 后重放 Event History，Workflow API 记录 Commands，Activity 代码不按 Workflow 方式重放。[gwe_OYt_Chy8rsD7gesz] [gwe_SRYef_pi9EyepkxT] [gwe_C-V5cpGeQmY1M3Yl]
- **Continue-As-New 是应用显式的新执行入口。** 它保留 Workflow Id、改变 Run Id、传递最新相关状态并清空历史，Cron 内部也采用；该概念页未说明重复调用的幂等行为。[gwe_4_Y6AxrBZdD82wte]
- **Burr 提供续跑与 fork 两类构建期入口。** initialize_from 以 app_id、partition_key、sequence_id 定位，能选择下一 action、默认入口或历史 fork；子应用稳定哈希 ID 依赖顺序恒定，重复加载的基线是最近完全完成步。[gwe_Ms9wKjsYOWGTxXEq]
- **Prefect、Airflow、Argo 的本批恢复证据主要是自动重试。** Prefect 可复用持久化 child 结果，Airflow 自动重调 up_for_retry 且重试不刷新总预算，Argo 每次尝试后重评策略；三者相应页面均未完整给出人工断点恢复与通用幂等条款。[gwe_CAQ4NHfCMOobVMDR] [gwe_4Rl9iXxTx0a_40IA] [gwe_ACr40yDDsgtj52_P]
- **CrewAI 只明确状态自动重载，AutoGen 没有恢复面。** CrewAI 未说明重复 kickoff 是否跳过完成步骤或如何去重副作用；AutoGen 示例只有 start 与 stop_when。[gwe_WrUkXM1mqP96Fxv3] [gwe_VDYUnoeSeihKw9A9]
- **MAST 的恢复是 agent 协作模式而非系统幂等协议。** 不一致可触发重试、Verifier 可提名下一说话者、低置信度可暂停；反复 Continue 也可能完全不推进状态。[gwe_zCeW_r7PajG_DrWZ]

**对 gov 的研究含义（未知）：** 可借鉴的是稳定身份、完成结果复用、未完成副作用去重和明确恢复起点；能否把这些能力收敛进唯一 `operation-resume`，同时保持第二认领阻断与重复触发幂等，仍需实验。

## 3. 与 gov 现状四轴对照

gov 列来自工作指令；“候选借鉴”只提出实验方向，不构成已验证适配结论。

| 轴 | gov 现状 | 外部系统有据做法 | 候选借鉴与差距 |
|---|---|---|---|
| ① 预算准入 | `beforeSource` 三资源预算：来源数、来源字节、墙钟 | Temporal 分层超时、Activity 强制时间准入与历史事件/容量上限；Airflow 单次、总时长、次数硬上限；Prefect/Argo 的条件化重试。[gwe_OYt_Chy8rsD7gesz] [gwe_4_Y6AxrBZdD82wte] [gwe_4Rl9iXxTx0a_40IA] [gwe_CAQ4NHfCMOobVMDR] [gwe_ACr40yDDsgtj52_P] | **假设：中等适配。** 可拆开单次与总量、次数及失败类型；但历史字节不等于来源字节，且未见来源数准入的直接模板。映射与成本未知。 |
| ② 停车与证据 | 超额或卡住进入 PARKED；已完成证据保留；迟到来源仍接收 | LangGraph drain 在 superstep 边界保存检查点；Temporal 以 Event History 与心跳 details 保留进度；Burr 每 action 后落库，failed 保留动作前状态。[gwe_tQcJegci9FlwUXg1] [gwe_C-V5cpGeQmY1M3Yl] [gwe_OYt_Chy8rsD7gesz] [gwe_Ms9wKjsYOWGTxXEq] | **假设：证据保留部分中高适配。** 可比较同步检查点与追加式证据记录；迟到来源接收、PARKED 后写入口径及审计兼容性未覆盖。 |
| ③ 确定失败与未知结局 | 启动挂起/超时进入 UNCERTAIN；阻断第二认领；资源不清理 | Temporal 与 Airflow 将心跳超时归为 failed 后重试或失败；LangGraph 承认副作用已提交但节点未完成时可能重复；Temporal Workflow closed 后不重开。[gwe_OYt_Chy8rsD7gesz] [gwe_4Rl9iXxTx0a_40IA] [gwe_sKX8M-VrV6klYCVN] [gwe_C-V5cpGeQmY1M3Yl] | **假设：直接适配低。** failed 收敛可能丢失 gov 的未知结局语义；第二认领 fencing、资源保留及迟到结果核对均没有直接证据。 |
| ④ 恢复入口 | `operation-resume` 是唯一恢复面 | LangGraph 同 thread_id 的 None/Command 恢复；Temporal 自动重试、Worker 重放及 Continue-As-New；Burr initialize_from 续跑/fork；Prefect 复用持久化 child 结果。[gwe_tQcJegci9FlwUXg1] [gwe_sKX8M-VrV6klYCVN] [gwe_C-V5cpGeQmY1M3Yl] [gwe_4_Y6AxrBZdD82wte] [gwe_Ms9wKjsYOWGTxXEq] [gwe_CAQ4NHfCMOobVMDR] | **假设：机制有参考价值，入口治理适配未知。** 可内部统一稳定身份、恢复起点和幂等约束，但不能引入绕过 operation-resume 的第二外部恢复面。 |

## 4. 适配度、迁移成本与复杂度比较

**评级口径：** 下表所有 gov 适配度、成本、复杂度都是待验证假设，对应 `notes.json` 的 8 条未知主张；不是实测数据，也不能作为工期或采购依据。“成本”指预期改造与验证投入，“复杂度”指新增状态、存储、重放和运维语义。外部做法列才是有据事实。

| 系统 | 可参考资料中的做法 | 对 gov 的适配度假设 | 迁移成本假设 | 新增复杂度假设与主要原因 |
|---|---|---|---|---|
| LangGraph | 三档 durability、superstep drain、thread_id 恢复、节点重放、Command(resume) 与副作用幂等要求。[gwe_tQcJegci9FlwUXg1] [gwe_sKX8M-VrV6klYCVN] | 中：②④较强，①③较弱 | 中高 | 高：需统一检查点时机、节点重放边界、恢复身份和幂等；不能据此推断 UNCERTAIN 或迟到来源语义。 |
| Temporal | 分层超时与重试、全量 Event History、心跳 details、Worker 重放、Continue-As-New。[gwe_OYt_Chy8rsD7gesz] [gwe_SRYef_pi9EyepkxT] [gwe_C-V5cpGeQmY1M3Yl] [gwe_4_Y6AxrBZdD82wte] | 概念上中高：①②④可参考；③直接迁移低 | 高 | 高：需同时验证历史存储、重放确定性、任务重试、历史轮换与审计链；failed 收敛和 gov UNCERTAIN 存在语义差距。 |
| CrewAI Flows | @persist 类/方法级状态持久化、SQLite、UUID、事务更新、失败或重启后自动重载。[gwe_WrUkXM1mqP96Fxv3] | 中低：主要在②，④仅有状态重载 | 中 | 中：状态持久化较集中，但重复 kickoff、完成步骤跳过、预算与未知结局均缺少本批证据。 |
| AutoGen Core | 业务消息计数触发 Termination，stop_when 停车，handler 保存终止原因。[gwe_VDYUnoeSeihKw9A9] | 低：仅局部停车原因记录可参考 | 局部低；四轴整体未知 | 局部低、整体高：样例简单，但没有持久证据、恢复入口和未知结局机制，不能当作完整迁移方案。 |
| Airflow | 单次/总时长/次数预算、异常三值策略、丰富任务态、心跳 zombie 清理和自动重试。[gwe_4Rl9iXxTx0a_40IA] | 中：①及失败检测较强，③语义有冲突 | 中高 | 高：需映射多层预算、策略优先级、任务状态与重试日志；zombie 标 failed 不能直接替代 UNCERTAIN。 |
| Prefect | flow/task 重试、退避与 jitter、动态条件、child 结果复用或新 run、旧历史保留。[gwe_CAQ4NHfCMOobVMDR] | 中：①②④部分可参考 | 中 | 中：需明确 run 身份、结果持久化与缓存边界；超时、未知结局和人工断点恢复未覆盖。 |
| Argo Workflows | 模板 retryStrategy、失败类型策略、expression、逐次重评和 backoff。[gwe_ACr40yDDsgtj52_P] | 中低：主要是①的准入表达式 | 中 | 中高：策略与表达式组合及版本默认差异需要验证；停车保留、未知结局和手动恢复均缺少证据。 |
| Apache Burr | 每 action 后持久化、failed 动作前状态、最近完成步加载、initialize_from/fork、稳定子应用 ID。[gwe_Ms9wKjsYOWGTxXEq] | 中高：②④较强，①③较弱 | 中高 | 高：需维护复合身份、sequence、fork 关系、子应用顺序稳定和恢复入口唯一性；副作用去重未被完整定义。 |
| MAST 及案例 MAS | 完整轨迹与失败模式注释、目标导向成败判定、迭代截断、角色化终止和 agent 重试。[gwe_zCeW_r7PajG_DrWZ] | 作为评估方法中；不是运行时迁移候选 | 运行时迁移不适用；评估投入未知 | 中高：可借鉴故障注入维度和人工/LLM 评价分离；论文注释成本不能直接外推为 gov 运行或迁移成本。 |

### 横向判断

1. **若只选一个方向做下一轮机制实验，优先比较 LangGraph 式检查点与 Burr 式动作后记录，而不是直接迁移完整 Temporal。** 前者针对证据边界与恢复重放，后者针对动作前失败状态和恢复定位；Temporal 可作为超时、心跳与历史轮换的补充参照。此优先级是基于机制覆盖的研究建议，迁移成本仍为未知。[gwe_tQcJegci9FlwUXg1] [gwe_Ms9wKjsYOWGTxXEq] [gwe_OYt_Chy8rsD7gesz]
2. **Airflow 是预算分层与重试裁决的高价值参照，但不是 UNCERTAIN 的模板。** 其总预算不随重试重置、retries 硬上限和策略日志值得做映射实验，zombie 归 failed 则必须与 gov 未知结局隔离验证。[gwe_4Rl9iXxTx0a_40IA]
3. **CrewAI、AutoGen、Argo、Prefect 的本批材料更适合补足局部机制，而不是支撑整体替换。** 它们在预算、停车、未知结局或恢复面中至少一项缺少关键事实。[gwe_WrUkXM1mqP96Fxv3] [gwe_VDYUnoeSeihKw9A9] [gwe_ACr40yDDsgtj52_P] [gwe_CAQ4NHfCMOobVMDR]

## 5. 未解决问题清单

1. **三资源映射：** 来源数、来源字节、墙钟应分别在哪个阶段计量和拒绝？外部重试次数、Activity 时长、Event History 容量不能直接替代 beforeSource 的三轴。
2. **PARKED 写后语义：** 停车后来源仍到达时，证据如何追加、如何排序、是否允许改变既有结论？本批外部事实没有对应协议。
3. **UNCERTAIN 的判定与解除：** 启动挂起、超时、结果未知分别需要哪些人工或自动核对？何时能从 UNCERTAIN 转为确定完成或确定失败？
4. **第二认领阻断：** 需要何种 fencing token、租约、代际号或等价机制，才能在重复 resume 与并发认领下保持单一执行者？候选机制本身尚未由本批资料验证。
5. **资源不清理：** 保留哪些句柄、临时文件、外部任务和来源接收通道，保留多久，由谁最终释放？外部系统心跳失败后重试的做法不能直接回答。
6. **唯一恢复面：** operation-resume 如何封装故障恢复、人工恢复、重试与迟到结果核对，而不暴露旁路？重复调用的幂等键、请求身份和并发结果需定义。
7. **证据粒度与开销：** 同步检查点、异步检查点、追加事件、动作后状态、心跳 details 各自会带来多少字节、墙钟与回放成本？没有 gov 基线数据。
8. **重试预算守恒：** 如果引入自动重试，墙钟和字节预算是否跨尝试累计、是否像 Airflow sensor 一样不重置，如何防止 Temporal 默认无限重试这类行为进入 gov？
9. **历史轮换与审计：** Continue-As-New 式新 Run 是否破坏 gov 的操作身份、证据链和审计连续性；若保留父指针，查询与保留期如何变化？
10. **副作用安全：** 节点重放、task 重跑、child 新 run 或 fork 后，外部副作用如何去重；哪些动作必须要求幂等键或已有结果检查？
11. **迁移成本实测：** 各系统适配评级需要 gov 代码路径、部署形态、数据量和故障演练数据才能转化为工程估算。
12. **评估有效性：** MAST 的人工评价与失败模式标注分离可用于实验设计，但 gov 的成败判据、致命度和标注一致性仍需单独定义。

## 6. 建议研究决定

**决定：`continue-experiment`。**

**理由（依据主张数量）：** 本稿以 **55 条有据主张**（服务层计数，为五件分析笔记 63 条主张减去 8 条 unknown）确认了分层预算、检查点/事件历史/动作后状态保留、自动重试、稳定身份恢复和副作用去重等可实验机制；同时有 **8 条 unknown 主张**集中在 gov 三资源映射、PARKED 迟到来源、UNCERTAIN 第二认领阻断与资源保留、operation-resume 唯一入口、各系统迁移成本和复杂度。现有证据足以继续小规模实验，不足以 `adopt` 或 `to-engineering`；候选机制具体且覆盖多条治理轴，也不应 `shelve`。

### 下一轮实验建议

1. **先冻结四条不变量：** 三资源准入口径不漂移；PARKED 保留已完成证据并接收迟到来源；UNCERTAIN 阻断第二认领且不清理资源；所有恢复只经 operation-resume。
2. **做两个最小证据原型而非整框架迁移：** 一个同步检查点原型，一个追加式动作证据原型；统一记录恢复起点、完成结果复用、副作用去重键、字节开销和墙钟开销。
3. **执行故障注入矩阵：** 预算超额、启动挂起、心跳失联、迟到来源、重复 resume、并发第二认领、恢复进程再次崩溃；逐项验证证据链、认领唯一性、资源保留与重复副作用。
4. **把预算分层单独验证：** 重点试验“单次限制 + 跨重试总预算 + 次数硬上限 + 不可重试类型”，并验证重试是否错误地刷新 beforeSource 预算。
5. **预先设置决策门槛：** 若原型能保持四条不变量且取得可接受的实测开销与改造评估，再进入 `to-engineering`；若必须牺牲 UNCERTAIN、迟到来源或唯一恢复面才能复用外部机制，则放弃该迁移路径并重新决定。
