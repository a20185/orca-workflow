# P0.4 真实 Agent 试点（T6.3）

- 状态：**DONE（2026-11-17 收口）**：s1/s2/s3 **PASS**（全链含 tree 门、退回→返工→复审全回路）；s4 机制 PASS 级证据齐（子任务全链+resumeParent+父评审 approved，签核门正确拦 OPEN 发现、rev4e2 评审抓到 validate 空串真 bug；终轮死于 glm 5h 限额）；s5 双 rail 装配成功（declare 钉绑定生效）但死于 send consumer_fenced（发现 N 家族新动词）。终态：容器/注册/临时目录全清。发现 A–N+P 全清单见报告。
- 执行树：`/tmp/gov-p04-rev3-wt`（git worktree，pinned `b53f104`，node_modules 软链主 checkout；主树 src/ 有并行 P1.3 在制改动，试点驱动不得消费在制 src）；驱动源：主树 `docs/pilot/driver/`（随跑拷入执行树）。
- 滚动记录与时间线：`execution/phase-0.4-report.md`。

## 环境实测

| 组件 | 版本/口径 |
|---|---|
| Orca | 1.4.255（ready；结构化 worker 派工通道） |
| jj | 0.41.0（colocated rail 仓） |
| Docker | 29.6.1（gov-local-docker-sshd:t52 镜像，双层挂载+遮蔽） |
| 开发 worker | OpenCode（结构化派工，显式 `--model zhipuai-coding-plan/glm-5.3-flash`，环境适配，非路由结论——路由归 P3.4） |
| 评审 worker | Claude（Orca new-child 工作树 + 信任种子预置，每轮评审独立 task） |
| gov server | P0.3 生产装配 `startServer`（12 动作经 `/api/call`，Bearer 令牌） |

## 五场景状态（rev3f 后）

| 场景 | 内容 | 状态 |
|---|---|---|
| s1 直接通过 | declare→claim→accept→真实开发→submit(API)→真实评审→review-accept(API)→review-submit(API)→manual-approve(API)→completeTask | **PASS**（rev3f，264s，run_75adbb463eb5；结审 tree 门经发现 M 钉回后首过） |
| s2 评审退回后继续 | 轮 1 真实退回（code）→环境恢复+定向意见→开发继续→轮 2 通过 | **PASS**（rev4e，run_5e6a79ae6503；规范违反型退回面，退回回路全经治理 API） |
| s3 目标移动后重新验收 | 外部前移 bookmark→submit(API)=requiresRebase→rebase(API)→update-stale→新提交→评审→合并 | **PASS**（rev3f，458s，run_bae0b40660f0，mergedCommit==rebased submission） |
| s4 父子任务 | split（server 尝试+编排层续跑）→子任务全链→completeChildTask→resumeParent→父完成 | **机制 PASS 级证据齐**（子任务全链+resumeParent+父评审 approved 实证；签核门正确拦 OPEN、评审抓真 bug；终轮死于 5h 限额） |
| s5 两并行任务 | 双 ACTIVE + 第三任务 claim 并发闸（server API 干净回执）→评审闸→依次完成 | FAIL 于基础设施（双 rail 装配+declare 钉绑定生效；第三 claim 拒绝回执取得；死于 send consumer_fenced——N 家族新动词） |

server API 强制证据类回执已齐：declare、submit（含 requiresRebase 漂移回执，s3 实测）、review-accept、review-submit（含 200 通过与 E_REVIEW_TREE_CHANGED 拦截两种形态）、manual-approve、token-issue、doctor、claim/split 放置面失败回执（发现 A）、cancel（s5 计划内）、退回阻断回执（concern① 野生实证）。

## 发现清单（A–N+P，全部实测，详见报告）

- **A 放置面**：`--worktree path:<gov jj 工作区>` 在 Orca 1.4.255 结构性不可解析（jj workspace 无 .git；repo add 也不入工作树注册面）。试点以放置桥承载：opencode 落注册仓根（--model 需已存在工作树），claude 评审落 new-child；工作对象以绝对路径经消息下达。src 修复建议归控制器分诊。
- **B 跨实例 env 登记**：setWritable/setReadonly 的 hostDir 登记在适配器实例内存；驱动侧认领的环境只能同实例 accept（accept API 载荷不带路径）。生产单进程拓扑无此问题。
- **C guard 车道未接线**：T5.1 启动器已建但 claim/review 不注入 guard 身份；worker 的 gov 动作由编排层持角色令牌经 server API 代行（回报→代提交）。
- **D 模型凭据**：OpenCode 默认 Console key 过期（用户侧待换）；项目级 .opencode.json 的 model 被全局配置压过；显式 `--model`+已存在工作树可用既有 zhipuai 凭据。
- **E 通道限流与停滞恢复**：glm 通道账户级短窗限流 3+ 次打断 turn（不产邮箱消息；send 不重启失败会话；工作树拆除后派工永久不可达）。可行恢复=退避+继续指令一次→停止释放→--retry-of 重派→重发指令。
- **F caller 围栏**：orchestration 变更按机器级 caller 绑定围栏（被并发编排方的 run-use 移动）；check/ack 最敏感（带 --run 仍拦）；inbox 只读面不受影响；send/worker-start 显式 --run 可解。
- **G 每任务单活派工**：开发派工未结算时同 task 再派评审员被 task_not_startable 拒；评审需独立 task 载体，多轮评审每轮新 task。
- **H 邮箱竞态（rev2 修正归因）**：status 回报会被 Run 邮箱的其它 check 消费者标记 read/handled，但消息仍留在 inbox 列表——「轮询未见」的真实主因是发现 J 的预览截断，竞态本身只影响 read 标记。修复=回报进 worker_done body（durable）+ inbox `--full` 轮询 + transcript 兜底提取（兜底需扫 tool-call 块，纯 text 块只有模板与叙述）。
- **I daemon 串行**：试点与验证门共享 Orca daemon 并行互污（P1.1 基线快照踩进试点 run；caller 绑定/task 解析被并发方移动）；必须串行排窗。
- **J inbox 预览截断（rev2 复盘头条）**：`orchestration inbox` 默认视图每条 body 只保留 200 字符并追加 "(truncated; --full)" 尾注——真实回报 body 普遍超 200 字符，截断后 GOV-REPORT 闭合标记丢失、JSON 残缺，解析必然失败。rev2 轮 s1/s2 的评审回报全部到达却全部「解析失败」，30 分钟轮询空转即死于此。修复=轮询固定带 `--full`。
- **K 幻影回报与通道限流的复合面（rev3 复盘，取代 rev2 的「开发编造」初判）**：rev2/rev3b 轮「开发零落盘但回报到达」的真因是复合的——① glm 通道账户级限流窗口（晚间持续 40 分钟+，opencode 日志 `AI_APICallError: 您的账户已达到速率限制` 每 turn 即错，worker 零 assistant turn、不产邮箱消息）；② 驱动的 transcript 兜底扫描了全部消息块，把**工作指令模板自带的 GOV-REPORT 标记对**当成 worker 回报提取（占位 JSON 格式合法），把停滞伪装成完成，48 秒烧完 3 轮修正后杀掉还没来得及启动的 worker。修复三层：兜底只扫 assistant 侧（tool-call/text）；协调者 submit 前独立核验工作区（树差异+产物+哈希+报绿复跑，占位/过期哈希以实测值代填并记 anomaly）；回报等待超时按一次失败尝试计而非场景即死（限流窗口可被 3×30min 骑过，晨轮已验证该恢复形态）。rev2 所谓「评审拦下编造开发」实为评审拦下零差异树——评审端行为正确，驱动端归因当时错了。
- **L 结审 tree 门连续拦截（rev3c/rev3d 实测，归因经发现 M 修正）**：评审内容均 approved 但 `review-submit` 连续 `E_REVIEW_TREE_CHANGED`（rev3c 2 次、rev3d 加评审 git 纪律后仍 3 次）。初判「评审者裸 git 刷 .git/index」不成立，真因是发现 M；评审 git 纪律作为次要风险面保留在工单。附证实：structured worker 自然结束回合只留 transcript 文本不发 worker_done（§8.2.4 设计行为的外部观测）；worker 偶自发改用 `orchestration reply` 回报而回执不落 Run 邮箱（rev3a 实测）——工单已明令只按 send 命令回报。
- **N task-create 的 --run 被机器级 caller 绑定压过（rev3f s5 取证）**：task-create 显式 --run 仍落进 caller 绑定当前 run（s5 双 run-create 后绑定=后建 run，三个 task 全落错 run；worker-start 的 --run 却按字面解析→task_not_found）。单 rail 场景绑定恰与目标一致故未暴露。修法：端口内每次 task 变更前 `run-use --id <目标run>`；src/Orca 侧建议 task-create 尊重显式 --run。
- **M 结审 tree 门结构性不可通过（src 层，rev3e 定位）**：tree 门要求 `jj.snapshot(评审工作区) == submission.commitId`，但评审工作区由 `jj workspace add -r <受审提交>` 创建，jj 语义下新 @ 是受审提交的子提交——等值从创建起就不成立，试点全程 review-submit 7/7 全拦。驱动侧补正：startReview 建区后 `jj edit -r <受审提交>` 钉 @（未改动过门、真写文件照常拦截，scratch 仓双向实证）；src 修复建议（jj edit 钉 @ 或 tree 门改比树/内容）归控制器分诊。

## 回执与任务书

- `receipts/run-*-receipts.jsonl`：完整回执链（API/service/orca/worker/anomaly 逐条，含发现 A 放置失败回执、E 限流恢复链、G 载体创建、tree 门拦截等）。
- `receipts/run-202611161938-rev2-receipts.jsonl` + `run-202611161938-rev2-driver.log`：rev2 轮（第二复活执行者，19:38–20:35）回执（连续重复 anomaly 已去重）与驱动日志——发现 J/K 的原始证据：评审回报完整到达但 200 字符预览截断致解析失败循环；评审端对编造开发回报的真实拦截原文。
- `receipts/placement-probe.json`：发现 A 的前置探针证据（selector_not_found 前后复测）。
- `task-specs/gt-p04-s*.json`：v1 工程格式任务书（s4/s5 场景书随跑随存）。

## 纪律口径

- 全部治理动作经 server API（submit/评审动作/split 至少各一次为强制项）；编排层直调入口仅限 §9.1 外的内部编排动词（onMergeReady/completeTask/taskSplit 续跑/resumeParent），构造服务时携带生产并发闸门（P0.3 裁定），逐条在回执中标注。
- 解析宽松化（标记笔误容忍）≠ 验收宽松化：证据值（exitCode/artifactHash/manualDecisionId）全部由 gov 链内校验（submit 快照、review-submit 逐条核验、结审 tree 门）。
- 不 push、不建 MR、不动 ~/.cenv、不 orchestration reset、无全局 GC；每轮结束资源回基准（容器/注册面/工作树/临时目录），Orca run/task 记录按无 run-delete 特性留档。
