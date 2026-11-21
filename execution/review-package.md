# P3.5 全量 diff 复核包（独立终审输入）

> 性质：事实与证据指针登记。本文不写自评性结论——终审判断属随后独立 Opus reviewer。
> 复核范围：`fde6ed9..HEAD`（实施分支 `gov/workflow-profiles-impl` 全部变更，含 P3.5 本提交）。
> 生成：2026-11-21，P3.5 执行者按 `execution/phase-3.5-brief.md` 汇编。

## 1. 全阶段提交清单（fde6ed9..HEAD，45 个提交，时间正序）

| 阶段 | 提交 | 说明 |
|---|---|---|
| P0.1 | `30dee4f` → `f3a02a7` → `57c9b53` → `9bf0234` → `77d6172` → `01dddd6` → `749f770` | 基线修复：S3 根因（Orca 1.4.255 回执形状）、范围扩展（3 份计划文档提交）、串行基线、lifecycle 指令自包含化、收尾 |
| P0.3 | `342bb18` | 预算、状态摘要、生产装配（T6.2） |
| P0.2 | `1587f3c` | 全量一致性套件（T6.1，纯测试新增） |
| P1.1 | `f166160`（顺序偏差记录）→ `3613645` | TaskSpec v2 与迁移 |
| P0.4 | `4ce8c48` | 真实 Agent 试点证据（s1/s2/s3 PASS；runbook/SKILL 更新含其中） |
| P0.5 | `96fd3fd` → `f907706` | Nix 环境接入；flake.lock 首个 nix 宿主生成 |
| P1.2 | `b53f104` | 状态机与证据记录 |
| P1.3 | `b480102` | 角色材料 v2 与模型通道 |
| P2.1 | `d4dccea` → `574d9c4` | 研究流程；评审修复 I1/I2/I3 |
| P2.2 | `99e7103` | 对照实验流程与独立评测 |
| P0.6 | `fdbc6d5` → `374fb57` → `a952bf6` → `fc21d28` | Nix 双任务隔离；scan-link 重建保护；PATH 假 ln 反证；终审留档 |
| P3.1 | `da2b01e` → `7f71f1b` → `b3a4657` | 研究试点证据；离线复验限制披露；增量评审留档 |
| P2.3 | `497c18a` | 风险分级评审（review-gates） |
| P3.2 | `eb929f0` → `80db3a0` → `67d48c4` → `7ff01c0` → `6017c85` → `037d157` → `9d86a79` → `94bcf80` → `f25a9bf` → `507e282` | judge 接线与设计稿；接手核验；设计评审修整；冻结；钉死修正；收官；O1 原始证据入库；最终评审两段 |
| P3.3 | `22bd16e` → `e0e9a4e` → `6a5c8a0` → `eaa5f58` → `2a04ca9` | 规格阶段（ADR/计划/KIMI 回执）；规格批准；M2 实现（submit 重放 manifest 门）；legacy 台账；T6 清理回执补记 |
| P3.4 | `c488de4` → `1f69f83` | 统一指标与路由决定；返修（summaryId 重生成） |
| P3.5 | 本提交（hash 见 `git log --oneline -1`） | 文档定稿＋会话证据分析＋本复核包＋转移登记终态 |

全量 diff 统计（截至 `1f69f83`，P3.5 本提交另加 8 个文件）：390 files changed, 45241 insertions(+), 327 deletions(-)。

## 2. 各阶段独立评审结论汇总（结论文件均在 execution/）

| 阶段 | 评审文件 | 结论 |
|---|---|---|
| P0.1 | phase-0.1-review.md | APPROVE（0C/1I/2M；I 转移 P1.3 已闭环） |
| P0.2 | phase-0.2-review.md | APPROVE（0C/0I/5M） |
| P0.3 | phase-0.3-review.md | APPROVE（0C/0I/5M） |
| P0.4 | phase-0.4-review.md | APPROVE_WITH_CONCERNS（0C/2I/4M；I1/I2 转过程改进，P3.x 已执行） |
| P0.5 | phase-0.5-review.md | APPROVE_WITH_CONCERNS（0C/2I/3M；并入 P0.6 全部落地） |
| P0.6 | phase-0.6-final-review.md | APPROVE（返修 a952bf6 后 FIXES_VERIFIED） |
| P1.1 | phase-1.1-review.md | APPROVE（0C/1I/6M；I-1 移交 P1.2 补录） |
| P1.2 | phase-1.2-review.md | APPROVE（0C/0I/4M） |
| P1.3 | phase-1.3-review.md | APPROVE_WITH_CONCERNS（0C/1I/4M；I 登记转移） |
| P2.1 | （progress 账本记录） | APPROVE_WITH_CONCERNS（0C/3I/4M→修复轮 FIXES_VERIFIED） |
| P2.2 | （progress 账本记录） | APPROVE_WITH_CONCERNS（0C/0I/3M） |
| P2.3 | （progress 账本记录） | APPROVE_WITH_CONCERNS（0C/1I/3M→报告修正轮 REPORT_FIXED） |
| P3.1 | phase-3.1-review.md（＋增量核验） | APPROVE_WITH_CONCERNS（0C/2I/6M→FIXES_VERIFIED） |
| P3.2 | phase-3.2-design-review.md / phase-3.2-final-review.md | 设计 APPROVE（0C/0I/3M）；最终评估 APPROVE_WITH_CONCERNS→O1 ACCEPTED |
| P3.3 | phase-3.3-spec-review.md / phase-3.3-final-review.md | 规格 APPROVE；实现评审 APPROVE；独立总审 MERGE_READY（0C/0I/2M） |
| P3.4 | phase-3.4-review.md | APPROVE_WITH_CONCERNS（I-1 控制器之责→返修 1f69f83 FIXES_VERIFIED） |

## 3. 开放转移登记终态（execution/transfer-registry.md）

P3.5 盘点：**19 条登记——10 条闭合、9 条未闭合**。每条经 src 实据复核（行号/实现现状 grep 确认），未闭合项均标注原因与修法，未静默删除。

未闭合 9 条（按所有者分组）：

1. recovery.ts 批（2 条）：P1.3-I 重派裸 executor（:1320/:2149）；P2.3-I1 accept 等价路径绕规格门（:1474/:2230 setWritable 前无 assertSpecGateForAccept，正常路径 claims.ts:816 已钉）。
2. ports/orca（1 条）：发现 N——变更类动词前 run-use 钉绑定（试点以驱动侧钉扎承载）。
3. research 流程（2 条）：R1 工单摘要缺正文（tasks.ts:110 现行实现未变）；R2 通道原生载体被 Orca 1.4.255 拒（agent_unconfigured，平台缺口，试点以 headless 回落完成）。
4. review-gates（2 条 Minor）：M1 门事件损坏行 fail-open；M3 deployment_pending 非事务尾写。
5. P3.1 登记（2 条低影响）：research-pilot.ts:1166 PARK 尾记次序；reportBytes 历史测量差 README 补注未执行。

闭合 10 条：M2（6a5c8a0 落地）、judge 生产接线、发现 N 上游建议归档、P3.x 简报三条过程改进（回执拷贝/掩码/配额排窗）、P3.2 双驱动实证（裁定 B 过程纪律闭合）、finalize-receipts 增补模式先例、t31-legacy 强制纳入、两提交偏差接受、P0.5 flake.lock、P0.6 落地。

## 4. 四门终跑计数（P3.5 收官轮，日志 execution/phase-3.5-gate-*.log）

| 门 | 计数 | EXIT | 日志 |
|---|---|---|---|
| `pnpm check` | 503 tests / 502 pass / 0 fail / 1 skip（环境设计跳过） | 0 | phase-3.5-gate-check.log |
| `pnpm test:integration` | 105/105 | 0 | phase-3.5-gate-integration.log |
| `pnpm test:isolation` | 38/38 | 0 | phase-3.5-gate-isolation.log |
| `pnpm test:conformance` | 11/11 | 0 | phase-3.5-gate-conformance.log |

与 P3.4 定稿基线（1f69f83：503/105/38/11）逐门一致——P3.5 为纯文档阶段，代码与测试面零改动，基线不漂移本身是回归证据。

## 5. 资源清理证据

- conformance round-21 资源门（本轮收官轮）：delta 全空（dockerAdded/Removed、tmpAdded/Removed、orcaWorktreesRemaining、orcaWorkersStillActive 均 `[]`）——`test/conformance/results/round-21/delta.json`。
- 独立核查（P3.5 执行者）：gov- 前缀 Docker 容器 0、运行中 node --test 进程 0、仓库内 jj workspace 0；仅保留 1 个测试镜像 `gov-local-docker-sshd:t52`（固定测试基础设施）。
- /tmp 现存 gov- 项均为前阶段账本已登记的历史项（P3.2 ghost 取证 rail/ledger 按裁定 B 保留；P0.4/P3.1 零散遗留文件；guard 夹具固定输出 /tmp/gov-t51-run.json 与 DEFAULT_VM_KEY_ROOT /tmp/gov-vm-keys）。本轮新增 /tmp 项 0。历史项清理不属 P3.5 范围且会破坏 conformance 基准一致性（tmpRemoved 会转红），交控制器终检裁量。

## 6. 验收门证据指针（G0–G12 与 WP-G0–WP-G10）

| 门 | 证据位置 |
|---|---|
| G0（探针） | probes/（orca-jj-folder、orca-jj-colocated、orca-guard-provenance、workspace-metadata-acl） |
| G1–G7（T1.1–T4.2） | 各阶段报告＋单测/集成套件（execution/phase-1.x/2.x/3.x-*.md，测试在 test/） |
| G8（启动器隔离） | test/isolation/guard/ 23 例＋phase 报告 |
| G9（容器隔离） | test/isolation/environment/＋deploy/docker/ |
| G10（一致性与预算） | test/conformance/（11 场景）＋src/services/budgets.ts |
| G11（真实试点） | docs/pilot/（P0.4）＋execution/phase-0.4-report.md |
| G12（Nix 双任务） | test/isolation/nix/＋deploy/nix/＋phase-0.6-final-review.md |
| WP-G0 | phase-0.1-review.md（APPROVE） |
| WP-G1 | phase-0.2/0.3/0.4/0.6 各评审 |
| WP-G2 | phase-1.1-review.md（v1 兼容双层证据） |
| WP-G3 | phase-1.2-review.md（15/19 边逐字核验） |
| WP-G4 | phase-1.3-review.md（材料/通道/hash/敏感扫描） |
| WP-G5 | docs/pilots/research/＋phase-3.1-review.md |
| WP-G6 | docs/pilots/experiment/＋phase-3.2-final-review.md（分母/阴性结果完整） |
| WP-G7 | test/unit/review-gates 交叉矩阵＋docs/pilots/engineering/m2-submit-replay/（simple+high 三段链实测）＋phase-3.3-final-review.md |
| WP-G8 | 三试点目录＋docs/evaluation/metrics-summary.md §5（D1–D6 无默认结论） |
| WP-G9 | src/services/metrics.ts＋test/unit/metrics/（重算=落盘逐位断言）＋summaryId 内容寻址 |
| WP-G10 | 本复核包＋P3.5 四门日志＋终审（随后执行） |

## 7. 终审建议核对清单（事实锚点，非结论）

1. v1 行为未改写：v1 任务书读取分支（src/domain/workflow-spec.ts `workTypeOf`）、engineering 预算 schema、reviews low/v1 路径——P1.1/P2.3 评审已双层验证；终审可抽查 `grep -n "schema_version" src/domain/task-spec.ts` 与 v1 测试文件未删。
2. 文档与接口一致：governance-design.md §16 为定稿来源；字段名/状态名/错误语义与 src/domain/workflow-spec.ts、src/state/workflow-profiles.ts、src/services/review-gates.ts、src/services/model-channels.ts 逐项可对。
3. 路由口径：docs/evaluation/metrics-summary.md §5 为唯一权威（D1–D3 暂缓/D4–D5 拒绝/D6 条件重复/维持显式指派）；governance-design.md §16.5、governance-review.md §10、workflow-profiles-plan.md §0 引用同口径，无「已采用默认通道」表述。
4. 中高严重度：各阶段评审的 Critical 均为 0；Important 项全部修复（FIXES_VERIFIED）或登记转移（§3 未闭合 9 条均为 Minor/登记级/平台缺口，无 Important 级未处置）。
5. docs/pilots/ 纪律：P3.5 未触碰 docs/pilots/**（本提交 diff 可核），无需重跑 writeEvaluationSummary；summaryId `metrics-p34-0e14b9432a827b26` 与 HEAD 输入集一致（check 门 502 过含 metrics 30/30 deepEqual）。
