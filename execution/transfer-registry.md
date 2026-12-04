# 开放转移登记（唯一真源；各 brief 的控制器追加节指向此处，落地即勾选归档）

> 终态盘点（P3.5，2026-11-21）：19 条登记——10 条闭合、9 条未闭合（均经 src 实据复核，如实标注原因，未静默删除）。未闭合项全部为已登记的可控缺口，无一阻塞收官验收；下一所有者触碰对应文件时按各条修法落地。

## recovery.ts 下一触碰阶段（必修批）
- [x] **闭合** P1.3 评审 I：recovery.ts:1320/:2149 重派用裸 agentPolicy.executor——v2 resume 丢 executor 阶段通道（修法：loadDeclaredSpecAny＋resolveStageAgentLaunch，见 phase-2.3-report 转移节）。闭合：codex-loop iter1（2026-11-21）两处均接 `resolveStageAgentLaunch`（联合读取一次 specAny），attempt 事件补 agent/通道回执；换发与 mid-prepare 续跑两路径单测钉通道 agent Command（test/unit/recovery/spec-gate-and-channels.test.ts）。
- [x] **闭合** P2.3 评审 I1：recovery.ts accept 等价路径绕规格门且不落豁免记录——恢复面两处 setWritable 前钉 assertSpecGateForAccept＋recordSpecGateExemption 可达（mid-prepare 崩溃恰落 claim↔accept 无门窗口）。闭合：codex-loop iter1（2026-11-21）finalizeResumedClaim 与 dispatchReplacementClaim 两处 setWritable 前钉 `assertSpecGateForAccept`（豁免由操作员经既有 API 落 operator_exemptions，恢复面只消费）；无 READY 拒绝与豁免放行两路单测钉（同上测试文件）。

## reviews.ts 下一触碰阶段（P1.3 评审裁定「登记转移」，iter1 补登）
- [x] **闭合（漏登补记）** P1.3 评审疑虑 2＋复核裁定 2（phase-1.3-report.md:133-137 / phase-1.3-review.md:157）：评审者派工用裸 agentPolicy.reviewer，stageChannels['reviewer'] 可通过 parse 却在派发侧被静默忽略——裁定「登记转移」但本登记漏登该条。闭合：codex-loop iter1（2026-11-21）createReviewSession 与 claims 同构接线（resolveStageAgentLaunch 在任何资源动作之前，fail-closed），review_created 事件补 agent/channelId/settingsPath；fail-closed 与通道生效两路单测钉（test/unit/reviews/reviewer-channels.test.ts）。

## ports/orca.ts 下一触碰阶段
- [ ] **未闭合** 发现 N src：变更类动词前 run-use 钉绑定（argv 级 --run 在 task-create 面被机器级绑定压过）；含 declare 裸适配器路径（server.ts:84）与 send 围栏。原因：适配层保持 P1.3 的 argv 钉扎形态，未实施动词前 run-use；试点以驱动侧 run-use 钉扎承载（P3.x 各驱动落地），src 面未再触碰。

## research 流程下一所有者（源自 P3.1 试点，2026-11-21）
- [ ] **未闭合 R1（src 侧）declare 工单摘要缺研究正文**：`src/services/tasks.ts:110` `buildSpecSummary` 对 research/experiment 只落 `JSON.stringify({taskId, specHash, workType})`（P1.1 注释自认「摘要只带 workType」）——problem/inScope/sourceScope 不进 Orca task 文本，认领载体 worker（claimResearch 必派发）拿到的 TASK 块只有元数据，必然提问（P3.1 两代试点均实证）。修法方向：research/experiment 分支摘要加 problem/sourceScope/budget 概要（完整任务书真源仍在 declared 事件，摘要只是可分派提示）。原因：tasks.ts 属 P1.1 冻结面，本计划后续阶段无授权触碰。
- [ ] **未闭合 R2（src 侧）P1.3 通道注入载体不被真实 Orca 接受**：`claude --settings <abs>` agent Command 被 Orca 1.4.255 `--agent` 拒绝（`agent_unconfigured`：只收已知 TUI agent 别名）——P1.3 挂账 4 的验证结论即「当前形态不可用」。research/experiment 的 stageChannels 通道 worker 需要替代载体（Orca 自定义 agent 别名支持 / 环境注入 / 编排层本地子进程——P3.1 以后者回落完成试点，回执留证）。原因：平台侧缺口（需 Orca 支持自定义 agent 别名或等价机制），三试点均以回落载体完成，原生载体修复超出本仓范围。

## review-gates 及 P2.3 批改动面下一所有者（Minor）
- [ ] **未闭合 M1** 门事件读取对损坏行 fail-open（回溯旧结论）。原因：`latestSpecReview` 仍按「损坏事件行跳过」实现（review-gates.ts 现行口径），无后续触碰。
- [x] **闭合 M2** submit 重放不校验 manifest 一致（静默漂移）——P3.3 实现段落地（6a5c8a0）：submissions.ts 两分支补 canonical manifest hash 对行校验，NULL 历史行失败关闭，同 manifest 幂等回执逐字不破；三例不变量测试＋四枚语义钉（终审 MERGE_READY，execution/phase-3.3-final-review.md）。
- [ ] **未闭合 M3** deployment_pending 非事务尾写（崩断缺行）。原因：`recordTaskEvent` 尾写形态未变（review-gates.ts:493 一带），无后续触碰；现行缓解=该事件为部署人工决定点提示，缺行不改变治理事实。

## P3.x 试点简报必含（过程改进，源自 P0.4 评审）
- [x] **闭合** 回执场景结束即拷入 docs/pilot/receipts/（I1：s2 PASS 提交内不可复核）——P3.1 finisher 补拷 finalize 回执（da2b01e）；P3.2 receipts/ 随 O1 入库（94bcf80）；P3.3 receipts/ 落试点目录。三个试点均执行。
- [x] **闭合** 回执写入层掩码 govt_* 令牌（I2）——P3.1 驱动实现掩码并经评审（「掩码…过」）；P3.2/P3.3 沿用。
- [x] **闭合** 配额排窗把通道限额当一等约束（rev5 双 FAIL 教训）——P3.1 run1 配额停车合规、P3.2 冻结设计含串行窗口与预算上限（6017c85）、P3.3 无共享 daemon 冲突。
- [x] 闭合（原有勾选保留）judge 生产实现接线（P2.2 Concern①：契约已冻结、缺省失败关闭）——P3.2 Phase A 落地（2026-11-21）：确定性回执评分器 `src/services/judge-deterministic.ts`（五指标目录冻结 + 内容寻址 judgeId + 信封缺答口径），`src/server.ts` 生产装配注入（未注入装配失败关闭语义不变，专测保持）；装配级锁定测试 + 独立路径重算一致单测 9 例，见 execution/phase-3.2-report.md。
- [x] **闭合（过程纪律形态）** P3.2 双驱动实证：receipts/runs.jsonl 必须单所有者或文件锁——以裁定 B 执行（单一 canonical 驱动 86865，ghost 驱动归档 SIGKILL，0448 污染批 cancelExperiment 弃用，ghost-incident-20261121/ 封存）；纪律随 O1 入库写入 receipts/README 与报告。P3.3 无共享回执场景。注：闭合形态是过程纪律与事故处置，未代码化（无后续触发场景）。

## P3.1 增量评审开放项（登记级，2026-11-21）
- [ ] **未闭合（低影响）** research-pilot.ts:1166 的 PARK 分支仍有 1 行尾记写在 copyReceipts 后；下次 driver 触碰时调整，影响未来 PARK 运行的边际回执完整性。原因：driver 自 P3.1 后未再触碰。
- [ ] **未闭合（无实际影响）** 历史回执 reportBytes=25252 与 finalize 后 report.md 实际 25,427 字节脱节：历史测量值不改，README 补注即可。原因：README 补注未执行（P3.5 复核 grep 无果）；差异为历史测量与最终产物字节差，不影响任何指标。
- [x] **闭合** 回执事实修正今后统一走 finalize-receipts 增补文件模式，避免原地修写派生证据形成惯例（Minor-4 评审注记）——先例已确立并被遵循：P3.1 finalizer 与 P3.2 finalizer（finalize-receipts.jsonl 增补纠正，不改原始 runs/summary）均按该模式执行。
- [x] 闭合（原有勾选保留）phase-3.1-report.t31-legacy.md 原被 execution/.gitignore 忽略且未跟踪，收官时强制纳入版本控制，防止工作区清理后失传。
- [x] 闭合（原有勾选保留）简报字面「一次提交」与实际两提交的偏差接受：7f71f1b 仅做不可离线重验披露强化，不返工。

## 其他挂账
- [x] 闭合（原有勾选保留）P0.5 flake.lock 生成（11-21 本机 Determinate nix 2.35.6 实测：nix flake check 四输出全过，commit f907706）；真实验证序列移交 P0.6 执行中。
- [x] 闭合（原有勾选保留）P0.6 实现落地（fdbc6d5，11-21）：I1（含 scan-dir 分支扩展）/I2/M1-M3 全落地；P0.5 验证序列真机实测留档 phase-0.6-p05-verify.log（双跑版本一致/gt-a 删后 gt-b 存活/零全局 GC）；真 nix 面另修 4 个 stub 无法覆盖的缺陷（probe 属性名错配为阻断级）。Phase B 三门等 P3.1 让窗；评审 APPROVE_WITH_CONCERNS（0C/0I/2M：ln×replaced 补偿注释不符、README sudo 命令缺操作数——两个 Minor 交实现者顺手修）。I2 本宿主受 gcroots 目录属主限制（一次性 sudo chown 交用户）。
- [x] **闭合（归档即完成）** 发现 N 家族 Orca 上游建议：task-create 尊重显式 --run、send 围栏明确错误码——已随 `execution/phase-0.4-report.md` 与 runbook §A4（发现 A–N+P 清单）归档；该条动作即「归档」，非本仓 src 改动。
- [ ] **integration 三个用例在 Orca 重启后持续失败（2026-11-22 登记，2026-11-26 查记录后更正原因）**：`test/integration/orca/orca-adapter.test.ts` 的 checkRun --wait / worker-show / worker-stop 三例，自 2026-11-21 19:52 Orca 桌面程序重启后持续失败：最终版本 4ca8bd6 上 4 次（104/102/102/102：11-22 三次、11-26 一次），修改之前的 31dec6d 在 11-26 当前环境复跑同样失败（对照结果见 execution/codex-loop-ab-31dec6d.log）。实测原因两条：①第一个故意启动失败的派工（无 base ref，worktree_create 阶段 never started）现在会发 escalation「Worker lost without reporting」，`checkRun --wait` 被它提前唤醒，此时真执行者的 worker_done 未到；②WORKER_SPEC 第一步写「执行注入 preamble 中给出的 check 命令」，当前 Orca 发给执行者的命令说明里没有列出 check，执行者会话记录显示它因此停下来反复判断、没有按时回报。与 9 笔评审修复无关：`git diff --stat 31dec6d..HEAD -- src/` 不含 adapters/orca，三例只经过适配层。推断（未实测）：应用包 11-20 21:02 更新为 1.4.267，重启后新版本才生效。**原登记「占位 worker 回报行为非确定」是未查记录的推断，作废。** 修法：测试任务说明不引用 Orca preamble 里的命令，直接写明要执行的命令；等 worker_done 时只认目标派工的消息。所有者：控制器。下次触碰 test/integration/orca 时先改此测试，再把它当作合并前的依据。
