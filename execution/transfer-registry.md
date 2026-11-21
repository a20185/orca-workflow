# 开放转移登记（唯一真源；各 brief 的控制器追加节指向此处，落地即勾选归档）

## recovery.ts 下一触碰阶段（必修批）
- [ ] P1.3 评审 I：recovery.ts:1320/:2149 重派用裸 agentPolicy.executor——v2 resume 丢 executor 阶段通道（修法：loadDeclaredSpecAny＋resolveStageAgentLaunch，见 phase-2.3-report 转移节）。
- [ ] P2.3 评审 I1：recovery.ts:1467/:2228 accept 等价路径绕规格门且不落豁免记录——恢复面两处 setWritable 前钉 assertSpecGateForAccept＋recordSpecGateExemption 可达（mid-prepare 崩溃恰落 claim↔accept 无门窗口）。

## ports/orca.ts 下一触碰阶段
- [ ] 发现 N src：变更类动词前 run-use 钉绑定（argv 级 --run 在 task-create 面被机器级绑定压过）；含 declare 裸适配器路径（server.ts:84）与 send 围栏。

## research 流程下一所有者（源自 P3.1 试点，2026-11-21）
- [ ] **R1（src 侧）declare 工单摘要缺研究正文**：`src/services/tasks.ts:110` `buildSpecSummary` 对 research/experiment 只落 `JSON.stringify({taskId, specHash, workType})`（P1.1 注释自认「摘要只带 workType」）——problem/inScope/sourceScope 不进 Orca task 文本，认领载体 worker（claimResearch 必派发）拿到的 TASK 块只有元数据，必然提问（P3.1 两代试点均实证）。修法方向：research/experiment 分支摘要加 problem/sourceScope/budget 概要（完整任务书真源仍在 declared 事件，摘要只是可分派提示）。
- [ ] **R2（src 侧）P1.3 通道注入载体不被真实 Orca 接受**：`claude --settings <abs>` agent Command 被 Orca 1.4.255 `--agent` 拒绝（`agent_unconfigured`：只收已知 TUI agent 别名）——P1.3 挂账 4 的验证结论即「当前形态不可用」。research/experiment 的 stageChannels 通道 worker 需要替代载体（Orca 自定义 agent 别名支持 / 环境注入 / 编排层本地子进程——P3.1 以后者回落完成试点，回执留证）。

## review-gates 及 P2.3 批改动面下一所有者（Minor）
- [ ] M1 门事件读取对损坏行 fail-open（回溯旧结论）。
- [ ] M2 submit 重放不校验 manifest 一致（静默漂移）。
- [ ] M3 deployment_pending 非事务尾写（崩断缺行）。

## P3.x 试点简报必含（过程改进，源自 P0.4 评审）
- [ ] 回执场景结束即拷入 docs/pilot/receipts/（I1：s2 PASS 提交内不可复核）。
- [ ] 回执写入层掩码 govt_* 令牌（I2）。
- [ ] 配额排窗把通道限额当一等约束（rev5 双 FAIL 教训）。
- [x] judge 生产实现接线（P2.2 Concern①：契约已冻结、缺省失败关闭）——P3.2 Phase A 落地（2026-11-21）：确定性回执评分器 `src/services/judge-deterministic.ts`（五指标目录冻结 + 内容寻址 judgeId + 信封缺答口径），`src/server.ts` 生产装配注入（未注入装配失败关闭语义不变，专测保持）；装配级锁定测试 + 独立路径重算一致单测 9 例，见 execution/phase-3.2-report.md。
- [ ] P3.2 双驱动实证：receipts/runs.jsonl 必须单所有者或文件锁；不同 runRoot/DB 不得共享同一回执文件，写入前校验所有者。0446/0448 并行造成磁盘证据交错，即使服务侧 DB 分母未合并，也会让共享回执不可用。

## P3.1 增量评审开放项（登记级，2026-11-21）
- [ ] research-pilot.ts:1166 的 PARK 分支仍有 1 行尾记写在 copyReceipts 后；下次 driver 触碰时调整，影响未来 PARK 运行的边际回执完整性。
- [ ] 历史回执 reportBytes=25252 与 finalize 后 report.md 实际 25,427 字节脱节：历史测量值不改，README 补注即可。
- [ ] 回执事实修正今后统一走 finalize-receipts 增补文件模式，避免原地修写派生证据形成惯例（Minor-4 评审注记）。
- [x] phase-3.1-report.t31-legacy.md 原被 execution/.gitignore 忽略且未跟踪，收官时强制纳入版本控制，防止工作区清理后失传。
- [x] 简报字面「一次提交」与实际两提交的偏差接受：7f71f1b 仅做不可离线重验披露强化，不返工。

## 其他挂账
- [x] P0.5 flake.lock 生成（11-21 本机 Determinate nix 2.35.6 实测：nix flake check 四输出全过，commit f907706）；真实验证序列移交 P0.6 执行中。
- [x] P0.6 实现落地（fdbc6d5，11-21）：I1（含 scan-dir 分支扩展）/I2/M1-M3 全落地；P0.5 验证序列真机实测留档 phase-0.6-p05-verify.log（双跑版本一致/gt-a 删后 gt-b 存活/零全局 GC）；真 nix 面另修 4 个 stub 无法覆盖的缺陷（probe 属性名错配为阻断级）。Phase B 三门等 P3.1 让窗；评审 APPROVE_WITH_CONCERNS（0C/0I/2M：ln×replaced 补偿注释不符、README sudo 命令缺操作数——两个 Minor 交实现者顺手修）。I2 本宿主受 gcroots 目录属主限制（一次性 sudo chown 交用户）。
- [ ] 发现 N 家族 Orca 上游建议：task-create 尊重显式 --run、send 围栏明确错误码（随报告归档，非本仓 src）。
