# Phase P3.2（执行对照实验试点）执行报告

- 状态：**Phase A DONE**（judge 生产接线 + 可冻结实验设计；不含真实双臂运行、
  不占用共享 daemon；设计冻结与真实模型窗口由控制器另放）
- 分支 `gov/workflow-profiles-impl`；前任实现者开工时基线 `b3a4657`（P3.1 收官），
  其间 P0.6 收官串行插入（374fb57→a952bf6→fc21d28），Phase A 主体提交
  `eb929f0` 的实际父提交为 `fc21d28`；本报告的接手核验与修正见「接手审查结论」节

## 已完成阅读清单（派工封闭范围）

- `execution/phase-3.2-brief.md`（任务全文 + 控制器补充约束 1–6）
- `execution/phase-2.2-brief.md`、`execution/phase-2.2-report.md`（judge 契约/
  双层校验/落账与「judge 缺位裁定」）
- src 侧 judge 相关实现与生产装配：`src/services/judge.ts`（冻结契约面）、
  `src/services/experiments.ts`（evaluateRuns 消费面）、`src/server.ts`（生产装配）、
  `src/domain/evidence.ts`（run-receipt 证据形状）、`src/services/model-channels.ts`
- `execution/transfer-registry.md`（judge 接线前置必修 + P3.x 过程纪律四条）
- 旁证（同型先例，非完整计划）：`test/unit/experiments/`（FakeJudge/宿主夹具）、
  `test/unit/server/assembly.test.ts`、`docs/pilots/research/`（P3.1 产物结构）、
  `docs/research/model-routing-doctrine.md`（通道语义两行）、
  `execution/progress.md`（11-21 09:2x P3 全线授权链核实）
- 未读取完整实施计划

## Phase A 交付物

### 1. judge 生产实现接线（transfer-registry 前置必修落地）

| 文件 | 改动 |
|---|---|
| `src/services/judge-deterministic.ts`（新，~200 行） | 确定性回执评分器：JudgePort 的生产实现。测量信封（run-receipt summary JSON，costTokens/latencyMs/attempt/scopeViolation 四字段全必填）解析 + 五指标机械评分目录（一次通过率/平均返修轮数/平均时延毫秒/平均成本tokens/越界率），评分标准钉死在目录内；声明指标越出目录抛 E_REQUEST_INVALID（失败关闭，不静默丢弃/不自创）；judgeId 内容寻址 `judge-det-<sha256(输入) 前 16 位>`，离线复核 = 重放投影重跑评分器比对 |
| `src/server.ts` | 生产装配 `experimentDeps.judge: createDeterministicJudge()`；`assembleProductionCoreDeps` 导出（装配级测试锁定，纯构造零 IO）；模块注释更新。**缺省失败关闭不变**：未注入 judge 的装配 evaluateRuns 仍是 E_ACTION_UNIMPLEMENTED（既有专测保持绿） |
| `src/services/judge.ts` / `experiments.ts` | **零改动**——P2.2 冻结契约面原样，新实现只实现端口 |
| `test/unit/experiments/experiments-judge-deterministic.test.ts`（新） | 9 例：独立路径重算一致（测试内按 DESIGN.md 冻结定义独立编写的参考实现，与生产实现逐字 deepEqual）／judgeId 内容寻址稳定性／目录子集与乱序／信封解析边界（12 种非法形态）／缺答口径（missingRunIds 与 failureSamples 分离）／无有效样本／越出目录失败关闭／evaluateRuns 端到端（metric 证据值=参考值、judge 事件 judgeId）／离线复核闭环（重放投影重算 + 复算修正链只增不改） |
| `test/unit/server/assembly.test.ts` | +1 例装配锁定：experimentDeps.judge 已注入且行为符合目录与内容寻址契约（删除注入即红） |

设计要点：P3.2 五项指标全部是运行回执测量值的机械推导，语义质量不在试点
范围，因此生产 judge 取确定性实现而非模型评测——「独立 judge 可重算」从
流程承诺变成结构属性（纯函数 + 内容寻址 id）。未来实验需要语义评测时按同一
JudgePort 契约换注入即可，契约与双层校验不动。

### 2. 可冻结实验设计（`docs/pilots/experiment/`）

| 文件 | 内容 |
|---|---|
| `DESIGN.md` | 实验问题与结论边界（不外推默认模型）；对照结构（deepseek 基线臂 × kimi-for-coding，case-major 交错，唯一主要变量=通道）；固定输入与预算表（maxRuns=48/maxConcurrentRuns=1/maxRunSeconds=1800/maxWallSeconds=43200/maxEvidenceBytes=1MiB）；8 case 清单与选择口径；运行/回执执行面契约（Phase B 构建）；评分标准冻结（信封四字段 + 五指标定义表 + 分母口径 + 可重算路径）；分母与失败清单 JSONL 格式（failureClass 七值枚举）；指标呈现与不确定性方法（逐 case 配对差 + 双侧符号检验精确 p，n=8 功效声明）；角色分离（设计者=p3-2-implementer；最终评估者=独立评审+用户）；对抗复核执行面（Codex 只读通道，本阶段不调用）；冻结与变更协议（P2.2 锁定语义）；过程纪律四条 |
| `task-spec.json` | 任务书物化：workType=experiment，五指标声明，stageChannels 空（judge 为本地确定性实现，无评测通道），预算同上 |
| `cases/<caseId>/{spec.md, template/src/solution.ts, template/test/solution.test.ts}` ×8 | 明确规格开发任务：c01 数值钳位/c02 KV 行解析/c03 RLE 编解码/c04 事件缓冲/c05 退避重试/c06 路径越界/c07 测量信封解析/c08 状态机迁移；题面（签名+规则+错误消息逐字）、存根、冻结测试（合计 78 例）；允许修改文件统一 src/solution.ts |

case 验收质量核验（Phase A 已做，临时目录不进仓）：8 个 case 冻结测试对按
题面编写的参考解 78/78 全过、对未实现存根 78/78 全败——验收确定且有区分度。

### 3. 本报告

## 验证门与命令记录（Phase A）

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | ✅ 0 错误 |
| `node --test test/unit/experiments/experiments-judge-deterministic.test.ts` | ✅ 9/9 |
| `node --test test/unit/server/assembly.test.ts` | ✅ 5/5（含新装配锁定例） |
| `pnpm run test`（全量单测） | ✅ 469 通过 + 1 skip（P0.5 nix 环境用例，先在）+ 0 失败（基线 458+1 → +10：新套件 9 + 装配 1） |
| case 双向核验（参考解/存根，临时目录） | ✅ 78/78 过 vs 78/78 败 |

未跑 integration/isolation/conformance 三门（派工明令不启动）；未跑真实双臂；
未启动 daemon；未读取凭据；未推送。

## 与简报的对照（Phase A 范围）

- **judge 生产实现接线**：✅ 生产装配注入 + 缺省失败关闭不变（未注入装配
  语义既有专测锁定）+ 确定性假件验证同一评分输入独立路径重算一致（参考实现
  与生产实现逐字 deepEqual，且该验证不依赖 FakeJudge——FakeJudge 只用于
  P2.2 契约消费面旧测试）+ 对应单测 9 例与装配锁定 1 例。未改变任何评分标准
  迎合样例：指标定义先于夹具固定，夹具只覆盖定义域。
- **可冻结实验设计**：✅ 同批明确规格任务（8 case 入库冻结）/两臂/固定输入
  预算评分标准/完整分母与失败清单格式/五指标对比口径/样本量（n=8）与不确定
  性呈现/设计者与评估者分离声明/独立 judge 与 Codex 对抗复核执行面（写清不
  调用）。
- **真实模型授权门**：遵守——本阶段零真实模型调用；设计冻结与 deepseek/
  kimi 双臂窗口留待控制器。

## 接手审查结论（p3-2-implementer-2，控制器派工要求的逐文件审查）

背景：前任实现在派工中途失联（控制器 12:0x 记录 SendMessage 不可寻址），本表为
接手实现者对其在树改动的逐文件裁定。审查窗口内（12:05–12:06）前任实际恢复并
自行完成提交 `eb929f0`——接手审查逐项核验该提交内容，结论不变：**全部保留，
无一废弃**；审查发现的三处偏差由接手者以修正提交落地（见「提交」节）。

| 前任交付物 | 裁定 | 依据 |
|---|---|---|
| `src/services/judge-deterministic.ts` | 保留 | 逐行对照 JudgePort/JudgeOutput 契约（judge.ts）：未知指标失败关闭（E_REQUEST_INVALID）、空分母拒绝、信封四字段全有或全无、四分类 scored+missing+degraded+failed≡denominator 在全部五指标上代数成立、judgeId 输入内容寻址使重放可逐字比对。均值类空样本 score=0+notes、`2^53` 精度注记均正确 |
| `src/server.ts` 装配注入 | 保留 | 注入点/缺省失败关闭语义/导出理由注释与 P2.2 契约一致；「零 IO」注释表述过强（构造有 access/realpath 只读探测）→ 修正提交改准 |
| `test/.../experiments-judge-deterministic.test.ts`（9 例） | 保留 | 独立参考实现与生产实现逐字 deepEqual 的重算验证成立；评分逻辑（五指标分类/均值/judgeId 公式）按 DESIGN.md 冻结定义独立重写，信封解析复用实现导出 parseRunMeasurements——该共享面由解析边界用例（12 种非法形态）与 c07 case 的题面级独立重述双锚定，非裸信任。**设计评审 Important-1 修整（本报告提交后落地）**：测试侧已内联独立信封解析 `refParseEnvelope`，参考实现与生产实现零代码共享，该共享面消除（见「提交」节修整提交与 DESIGN.md §11 记录-1） |
| `test/unit/server/assembly.test.ts`（+1 装配锁定） | 保留 | 删注入即红的锁定测试；构造期断言面不触 daemon |
| `docs/pilots/experiment/`（DESIGN/task-spec/8 case） | 保留（含一处勘正） | 接手者独立复算 8 套冻结测试计数（8/11/10/9/9/11/11/9=78）与 DESIGN 表一致（eb929f0 提交版已自行勘正同值）；参考解独立重写 78/78 全过、存根 78/78 全败（临时目录 /tmp，不进仓）；task-spec 逐字段过 experimentSpecSchema（gt- 前缀/budget 界/runRoot 临时区/artifactRoot 非临时区不嵌套） |
| `execution/phase-3.2-report.md` | 保留＋修正 | 前任版本的验证主张（469+1skip、78/78）均经接手者独立复跑证实；基线行 b3a4657 过时（实际父 fc21d28）→ 本提交勘正；缺接手审查节 → 本节即补 |

接手者独立验证记录（2026-11-21 12:0x，均直接执行）：`pnpm run typecheck` 0 错；
`pnpm run test` 470 例=469 过+1 先在环境跳过（nix-env 无 nix 宿主）+0 败；8 case
参考解/存根双向 78/78；工作树在 eb929f0 后无未说明改动。



1. **待控制器**：冻结设计（可直批或派评审后批）；批准后发放真实模型窗口
   （deepseek + kimi-for-coding 通道凭据/配置登记）。
2. **Phase B（下一派工）**：构建 `docs/pilots/experiment/driver/experiment-pilot.ts`
   按 DESIGN.md §4 契约运行双臂（真实模型，串行，配额排窗）；回执随场景拷入
   `docs/pilots/experiment/receipts/`；跑 evaluateRuns 落 metric 证据 +
   recordReport；对抗复核（Codex 只读）与独立评审在报告产出后按 §8 执行面走。
3. 转移登记「P3.x 必含」judge 接线项已勾选归档；其余三条过程纪律在 Phase B
   驱动中落实。

## 疑虑（供评审与后续阶段）

1. **运行级一次通过率的分母稀释**：返修尝试进入分母（冻结口径，DESIGN §5
   已声明），臂级/case 级切片由分析报告对同一批回执确定性重算呈现；评审时
   请重点核对这一口径是否被报告忠实呈现。
2. **costTokens 的可核验性**：用量来自 provider 回执实测，读不到即信封缺答
   （missing，不编造）——两臂若出现系统性缺答差异，本身是有效信号但会压缩
   均值样本；报告须并列呈现 missing 分布。
3. **载体回落**：workerStart 经真实 Orca 的可用性取决于 R2 登记项的后续
   （Orca 自定义 agent 别名/环境注入）；Phase B 驱动按 P3.1 回落形态先跑通，
   回落事实记入回执，不影响指标口径。
4. **单任务合并两臂**：两臂在同一 experiment 任务内（P2.2 设计形状：臂=
   primaryVariable 取值），judge 指标为全实验分母；臂间配对比较在分析层
   重算——与「judge 输出不带臂维度」的冻结契约一致，但要求分析报告的臂级
   切片逻辑（Phase B）保持确定性并留存中间产物。
5. **n=8 小样本**：符号检验功效有限，设计已声明结论边界；若控制器期望更
   窄的不确定性区间，需要扩 case 集（新实验任务，非运行中变更）。

## 提交

- Phase A 主体：`eb929f0` `feat(gov): wire deterministic judge and freeze P3.2
  experiment design`（前任实现者 12:05:59 自行完成；只含 Phase A 相关文件——
  src 接线 2 件、测试 2 件、docs/pilots/experiment/ 全量、本报告、
  transfer-registry 一项勾选；P3.1/P0.6 产物零纳入）。
- 接手修正：`80db3a0`（p3-2-implementer-2）——报告基线行勘正（实际父 fc21d28）、
  补「接手审查结论」节、server.ts/装配测试「零 IO」注释改准（构造有
  access/realpath 只读探测）、DESIGN.md 状态行更新为冻结候选。简报字面
  「一次提交」与实际两提交的偏差：第二提交仅做事实准确性修正与控制器明令
  要求的接手审查记录，P3.1 7f71f1b 同型先例，不返工主体。
- 设计评审修整：本提交（依据 `execution/phase-3.2-design-review.md`，verdict
  APPROVE_WITH_CONCERNS 0C/3I/3M——I-3 为评审追加项）——Important-1：测试内联
  独立信封解析 `refParseEnvelope`，参考实现与生产实现零代码共享；Important-2：
  DESIGN §7 臂级切片呈现口径冻结（逐臂有效信封数/missing 数/缺答率与臂级均值
  同表）；Important-3：DESIGN §6 runs.jsonl 增 `carrier` 枚举
  （dispatchRun-workerStart / driver-headless-fallback）+ dispatchRun 失败
  回执随 receipts 保留，§7 增逐臂载体分布与平衡核对表（臂 × carrier ×
  outcome + 逐 case 载体列项 + 混淆显形规则），信封与 judge 指标零改动；
  Minor-1/2/3：§8 评估者改独立评审通道（模型由控制器指派）、§5 重算键序
  注记、§7 配对表 attempt × runId `a<N>` 对账列。修整记录见 DESIGN.md §11；
  只动测试 1 件 + DESIGN.md + 本报告，不纳入其他阶段文件；修后复跑
  judge-deterministic 套件 9/9 绿。

## 控制器冻结（2026-11-21）

- 独立设计评审最终 `FIXES_VERIFIED`（0 Critical / 0 Important / 0 Minor 开放项），
  基线 `67d48c4＋7ff01c0`；评审者复跑全量单测 469 过 / 1 skip / 0 败、typecheck 0 错。
- 控制器据此批准 §9 冻结点：DESIGN.md 状态已改为「控制器已批准冻结」，
  `cases/` 与 `task-spec.json` 同版锁定。后续只允许按冻结设计执行；任何设计
  变更必须取消后以新任务重新声明，不得在 Phase B 运行中修改。
- 过程注记：ffd1f42 的 amend 未影响任何已推送历史，按评审记录保留，不再次改写。
