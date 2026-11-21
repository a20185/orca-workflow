# Phase P0.6（T7.2 Nix 双任务验证）执行报告

- 状态：DONE（Phase A：实现＋单测＋真实验证序列；Phase B 三门已跑；评审 M-1/M-2 已修——见文末收尾节）
- 执行者：p0-6-implementer
- 基线：`f907706`（P0.5 lock 生成提交）；分支 `gov/workflow-profiles-impl`
- 提交：见最终回复（单提交 `test(gov): nix dual-task isolation`）

## 交付物

- `test/isolation/nix/nix-dual-task.test.ts`（新）：真 nix 面双任务隔离套件。
  两任务（`gt-iso-a/b-*` 纯逻辑罗马数字任务，各自可写目录与 gc root）登记
  一一对应（registry 两行、scanName 互异、扫描目录条目对齐）；同 lock 下两
  root storePath 相同（缓存共享，无重复闭包）；两个全新状态目录冷启的工具
  版本输出逐字节一致；两任务测试并发执行均通过；删除任务 A 的可写环境与
  root 后 B 的登记/root/扫描链接/store 闭包（`nix path-info` 实证）与测试
  全部不受影响；幂等重删；无全局 GC（交付面静态扫描＋套件自身命令清单
  双重断言）。真 nix 缺席时整套 skip（不伪造通过）；runner 单并发语义不变
  （套件自动被 `test:isolation` 的 glob 收编，无需改 package.json）。
- `deploy/nix/gov-nix`（修，详见下节）。
- `src/adapters/environment.ts`（I2 接线）：`create` 成功后以
  `envInstanceId` 为 taskId 调 `gov-nix gc-root-register`，`destroy` 成功后
  调 `gc-root-remove`（容器先销毁、root 后清理，与 README 接线点顺序一致）。
  失败不阻断容器生命周期（nix-missing 是已文档化的开发宿主态），回执经
  `CreateReceipt.nixRoot` / `DestroyReceipt.nixRoot` 原样上浮（含 ok:false
  与 stage），绝不静默。子进程 PATH 自动补多用户 nix profile bin。
- `test/unit/adapters/environment-nix-wiring.test.ts`（新）：接线单测 4 例
  （stub 脚本面，不碰 docker）：登记调用与回执挂载、register 失败不阻断
  create 且 stage 上浮、destroy 同 taskId 清理、gov-nix 缺席两端不失败。
- `deploy/nix/flake.nix`（M2）、`deploy/nix/README.md`（状态更新＋env -c
  语义＋扫描目录宿主开通说明）、`test/unit/nix-env.test.ts`（stub attr 对齐
  ＋I1 断言）。
- 证据：`execution/phase-0.6-p05-verify.log`（P0.5 真实验证序列实测记录，
  全程命令级留档）。

## 七项登记处置状态

| # | 项 | 状态 | 落点 |
|---|---|---|---|
| 1 | I1 register 失败分支泄漏未登记 root | **已修** | `registry_upsert` 改为返回非零，调用点 `if !` 补偿清理本次新建 out-link+scanLink 后 fail；**同口径扩展到 scan-dir 发现/建链失败分支**（该分支同样先建 out-link，评审未点名但属同一不变量）。replaced=1 时保留上一轮有效登记不误删。测试：损坏行 register 断言扫描目录与 gcroots.d 均空（原只断言 stage）；新增 replaced 保留用例；scan-dir 失败断言 gcroots.d 空 |
| 2 | I2 create/destroy→gov-nix 接线 | **已接** | `src/adapters/environment.ts`（`orca-vm.ts` 的现有等价物）；语义裁定见上 |
| 3 | M1 scan_name_for 返回码 | **已修** | `run_py` 失败短路 `return 1`（调用点 `\|\| fail` 从不可达变可达）；`run_py` 进入即清 `PY_OUT`（不残留上次值） |
| 4 | M2 flake.nix 注释不实 | **已修** | 改为「宿主侧工具锁定（超集而非镜像）；容器面真源 Dockerfile，两者独立演进」 |
| 5 | M3 eval stderr 分流 | **已修** | `eval_probe` stdout/stderr 分开捕获，成功路径 EVAL_OUT 纯 stdout；失败分类用 stdout+stderr 合并文本 |
| 6 | P0.5 登记转移①flake.lock 生成 | **前序已落地** | 控制器 `f907706`；本任务以 preflight 实测确认四门全过 |
| 7 | P0.5 登记转移②真实验证序列执行留档 | **已执行** | `execution/phase-0.6-p05-verify.log`（README 命令逐条原样运行） |

## 真实验证序列结果（execution/phase-0.6-p05-verify.log）

宿主：本机 macOS aarch64，Determinate Nix（nix 2.35.6）。

1. **preflight 四门通过**：`ok:true, nixVersion:"2.35.6", system:"aarch64-darwin"`。
2. **两次启动工具版本一致**：`env -c` 双跑 `node v24.11.1 / jj 0.29.0 /
   git 2.50.1 / ripgrep 14.1.1`，diff 为空；另以两个全新状态目录（零状态
   冷启）双跑，输出仍逐字节一致。
3. **gc root 生命周期（真）**：register gt-a/gt-b 各自成功，registry 两行
   一一对应；re-register `replaced:1` 且 storePath 不变（幂等+缓存）；remove
   gt-a 后 gt-b 登记、out-link、扫描链接、store 闭包（`nix path-info` 实证）
   原样存活且工具面可运行；remove gt-b 后空登记；重删 gt-a `removed:0`。
4. **缓存共享**：两次 register 解析同一 storePath
   `/nix/store/bpnrywlz…-gov-task-tools`（第二次命中第一次构建）。
5. **零全局 GC**：记录级审计 0 命中（清理均为逐项删除）。

## 真实 nix 面暴露并修复的 P0.5 缺陷（stub 无法覆盖的类别）

1. **probe 属性名错配（阻断级）**：gov-nix 评估 `.#probe.packageNames`，
   flake 输出的属性名是 `toolPackageNames`——真 nix 上 preflight 必失败
   （stage=eval），stub 按子串匹配放行所以 P0.5 全绿。已对齐为
   `probe.toolPackageNames`（stub 同步）。
2. **`nix config show system` 格式漂移**：nix ≥2.2x 单配置项输出裸值
   （`aarch64-darwin`）而非 `system = 值`，旧解析恒空 → stage=nix-config
   假失败。改为剥可选前缀双形态兼容（M3 评审预判的实证兑现）。
3. **nix --version 版本号取位**：Determinate 输出 `nix (Determinate Nix
   3.24.3) 2.35.6`，首段是产品版本——改取末段（真 nix 版本），下限判定
   不再被发行版号顶替。
4. **env -c 复合命令不可用**：`nix develop -c` 是直接 exec，README 验证
   序列原文 `'node --version; jj --version; …'` 会 `exec: not found`。
   gov-nix `-c` 改为经 `sh -c` 解释（exit 码透传实测 7→7）。

## 宿主发现：官方 GC 扫描目录不可写（未修，交控制器）

`/nix/var/nix/gcroots/per-user/<user>` 与 `/nix/var/nix/gcroots` 在本宿主均
root 属主（多用户 macOS 安装未预建 per-user 目录，无免密 sudo）。按设计
register 原样运行时失败关闭于 `gcroot-scan-dir`（证据在记录第 3 节；失败
路径无残留）。验证序列与隔离套件用 `GOV_NIX_GCROOTS_SCAN_DIR` 显式落点完成
（README 文档化机制）。注意：I2 接线在本宿主生产路径的 register 会以
`ok:false/stage=gcroot-scan-dir` 上浮（create 不受阻断）。根治＝一次性宿主
开通：`sudo mkdir -p /nix/var/nix/gcroots/per-user/<user> && sudo chown
<user> /nix/var/nix/gcroots/per-user/<user>`（已写入 README）。备选事实：
daemon 侧间接 root（`nix-store --add-root`→gcroots/auto）在本宿主可用，但
auto 条目用户不可删，改用该机制属 gov-nix 设计变更，未在本任务动。

## 验证汇总

- `pnpm check`（typecheck＋全部单测）：458 例，457 过 / 0 失败 / 1 跳过
  （「无 nix 宿主」分支按设计跳过——本机 nix 在场；对偶的「有 nix 宿主」
  真实用例实跑通过）。nix 相关单测 16+4 例全过。
- `test/isolation/nix/`（真 nix 直跑）：6/6 过（预热的暖缓存下全套 ~5s）。
- **三门外跑**：test:isolation/integration/conformance 未运行（P3.1 试点
  占用共享 Orca daemon，串行纪律；docker/daemon 面等 Phase B 窗口）。新
  套件已就位于 glob 内，Phase B 会被 test:isolation 一并收编。

## 边界遵守

- 未跑三门、未碰 Orca daemon/容器/docker 面（nix 是本机资源）。
- 未执行任何全局 GC 或 profile 删除；验证与测试的临时 state/scan/任务目录
  全部回收（记录收尾节＋套件 after 兜底）。
- 已知无害残留：每次 `nix develop` 由 nix daemon 在 root 属主的
  `/nix/var/nix/gcroots/auto/` 落一条托管间接 root（本任务多次 env -c 累计
  ~15 条）——多用户 nix 固有行为，用户无权也无需清理，目标悬空后 nix GC
  自动忽略；gov-nix 自己登记的 root（state/scan 目录）全部验证清零。
- docs/pilots/（P3.1 在途产物）未纳入本次提交。
- 未 push、未 MR、未改写历史。

## Concerns

1. **扫描目录宿主开通待办**（上节）：一次性 sudo 命令即可让 I2 接线在本宿主
   完全生效；在此之前接线以失败回执上浮（create 不受影响）。
2. **I2 失败语义为裁定值**：简报未规定 register 失败是否阻断 create；本实现
   取「容器面核心契约优先＋回执上浮不静默」（nix-missing 开发宿主态可运行
   是 P0.5 既定事实）。若评审裁定应失败关闭，改动集中在 runGovNix 一处。
3. 隔离套件首跑冷缓存需下载工具闭包（本机实测一次约数分钟，Determinate 走
   cache.nixos.org）；CI 型宿主需网络。无 nix 宿主整套 skip。

## P0.6 收尾（2026-11-21）：评审 M-1/M-2 修整＋Phase B 三门

执行者：p0-6-finisher（接替失联实现者的收尾人）。开工基线 `fdbc6d5`，
本节改动与三门结果合入单次提交（信息见最终回复；docs/pilots/ 未纳入）。

### 评审 Minor 修整

| # | 项 | 处置 |
|---|---|---|
| M-1 | ln 失败 × replaced=1 时旧 scan-link 先被无条件删除，旧登记失去 GC 可见保护（gov-nix 原 372-379） | **已修**：scan-link 重建改为先建后换——mktemp 临时名建链、`mv -f` 原子替换（rename 替换符号链接，顺带规避 BSD ln 无 `-n` 的移植性问题）；新链落地前旧 scan-link 原样保留，建链/替换任一失败只回收本次新建物（replaced=0 时连 out-link 一并回收，I1 补偿口径不变）。落点 gov-nix:371-389 |
| M-1 回归测试 | 既有 replaced 用例只覆盖 registry-upsert 失败面，未覆盖 scan-link 重建失败面（评审已点名该组合无覆盖） | **新增**（nix-env.test.ts「scan-link 重建失败（stub）」）：首次登记成功→扫描目录改只读→重登记失败关闭于 `gcroot-scan-dir`→断言旧 scan-link、旧 out-link 存活、registry 旧行字节不变、扫描目录无 `.gov-nix-swap-*` 临时残留。root 下只读注入失效故跳过。定向单测 18 例：17 过 / 1 设计跳过 |
| M-2 | README 一次性 sudo 命令 `sudo chown <user>` 缺目标操作数，照抄报 usage 错 | **已修**：补全为 `sudo chown <user> /nix/var/nix/gcroots/per-user/<user>`（README:105） |

### Phase B 三门（串行；P3.1 已让窗，未与任何其他测试并行）

| 门 | 命令 | 结果 | 耗时 |
|---|---|---|---|
| 前置 | `pnpm check` | 459 例：458 过 / 0 败 / 1 设计跳过（无 nix 宿主分支；本机 nix 在场） | 13.2s |
| integration | `pnpm test:integration` | 105 过 / 0 败 / 0 跳过 | 7:21 |
| isolation | `pnpm test:isolation` | 38 过 / 0 败 / 0 跳过（3 套件；含 T7.2 nix 双任务套件真实 nix 面） | 44.6s |
| conformance | `pnpm test:conformance` | 首轮 11 场景全过但 after-hook 红（归因见下节）；清因后同代码复跑 **11 过 / 0 败 / 0 跳过**；P3.1 稳定后再复跑仍 **11 过 / 0 败 / 0 跳过** | 1:29 ／ 复跑 1:26 ／ 再跑 1:33 |

### conformance 首轮失败归因（非 P0.6 缺陷，记录备查）

- 现象：round-13 的 11 个场景全部通过，after-hook 回基准断言红：delta
  `tmpRemoved` 列出 5 个 `/tmp/gov-p31-*` 条目（3 个 P3.1 采集驱动遗留
  ledger 目录，时间戳 20261121 01:42–01:53；2 个 hash 辅助脚本）。
- 归因：删除发生在首轮 90s 窗口内。直接证据：并发会话的 P3.1 收尾提交
  `7f71f1b docs(pilot): note offline-revalidation limit for raw artifacts`
  （11:33:27）自述「analysis-input.json 与 13 份 facts.md/raw.md 原件已在
  /tmp 灭失（rail 拆除＋收尾清理）」——即 P3.1 rail 拆除删除了本窗口内的
  `/tmp/gov-p31-*` 遗留。旁证：(a) 本节改动 diff 只动 gov-nix/README/nix 单测，
  无任何 /tmp 代码路径；(b) 交付面清理全部按 taskId 作用域
  （conformance fixture.ts:476-477，integration 同口径），isolation 环境
  套件只扫 `gov-t52-iso-*` 自身前缀（environment-isolation.test.ts:223-225）。
- 处置与结论：该遗留被外部清除后原样复跑（同代码路径）→ round-14
  11/11 过、delta 全空、W1 两轮比对 identical。首轮红定性为并发 P3.1 拆除
  造成的跨阶段遗留漂移，不回改 P0.6 代码；作为 Concern 上报控制器。

### 收尾残留核对（本任务新增资源）

- /tmp `gov-*`：与开工前一致（7 项更早阶段产物），无新增、无误删。
- /tmp `nix-develop-*`（nix develop 固有临时目录）：本窗口产生的空目录
  已逐一 rmdir 回收；更早会话批次（10:29-10:34）未动。
- docker：`gov-` 容器零残留；Orca 工作树／派工面由套件自身 after 断言为零。
- nix 登记面：默认状态目录 `~/.local/state/gov/nix/` 无 registry.jsonl、
  gcroots.d 为空——I2 接线在本宿主按 `gcroot-scan-dir` 失败上浮的既有
  形态（与上文 Concern 1 相同），无孤儿 out-link／扫描链接。

### 提交事故记录（如实上报，未自行改写历史）

收尾执行期间，gov/workflow-profiles-impl 分支有并发 P3.1 会话活动：
其提交 `7f71f1b`（11:33:27）先于本任务提交落在分支上，且该会话已暂存
`execution/phase-3.1-review.md` 未提交。本任务提交时仅显式 add 三个
P0.6 文件，但 `git commit` 一并带走了已暂存区中的 `phase-3.1-review.md`
（+57 行，P3.1 评审文档）。结果：

- 本任务提交 `374fb57` 实际含 4 文件（3 个 P0.6 文件＋该 P3.1 文档）；
  P0.6 三件（gov-nix / README / nix-env.test.ts）内容完整无误。
- 提交后并发会话又在 `374fb57` 之上落 `b3a4657`——该提交已有后继，
  故不 amend／rebase（不改写他人已基于的历史、不打扰在途会话），
  留控制器裁决：该文档内容本就要进本分支，可直接保留；如需纯净史，
  因全程未 push，本地 reset 重组即可（推荐时机：P3.1 会话完全结束后）。
- docs/pilots/ 始终未跟踪、未纳入任何提交。未 push、未切分支。

### 控制器转办两事处置（2026-11-21 收尾后）

1. **conformance 稳定复跑**：P3.1 finisher 清理稳定后按指示单独复跑
   `pnpm test:conformance` → round-15 **11 过 / 0 败 / 0 跳过**（1:33），
   delta 全空、W1 与 round-14 比对 identical。与 round-14 共同构成
   「首轮红=并发清理干扰」的双重复核证据链；未改任何断言、未勾 DONE。
2. **T3.3 完成通知（msg_e928d7a3fe4d）**：structworker_b3eac4f7 报告
   「gov T3.3 集成测试自然完成」（task_992a9bcea097／ctx_4f0fd68ad347／
   succeeded）。核对：该 taskId/dispatchId 在交付面源码、本任务三门日志
   与 round-13/14/15 结果中均无引用；T3.3（资源记账清理与归档）为早前
   阶段（P1.2 已交付扩展），不在 P0.6（T7.2）测试链上。判定为历史通知，
   仅在此记录——不重开 T3.3、不向该 worker 追加工作。

## 测试仪器修正与终验 Minor 2 补证（2026-11-21 第二次收尾）

执行者：p0-6-finisher（控制器转办：终验 Important-1 测试收尾）。本节只动
`test/unit/nix-env.test.ts`、`execution/phase-0.6-report.md`、
`execution/phase-0.6-gate-check.log` 三件；gov-nix 生产语义未改；
P3.2 在途文件未触碰、未纳入提交。

### Important-1 修法：chmod 注入改为 PATH 假 ln 注入

- 新增用例「scan-link 重建 ln 失败（stub）：ln 失败×replaced=1 时旧
  scan-link 保留（M-1 回归）」：首次登记成功后在 stub bin 目录写入假
  `ln`（PATH 前置，运行时自摘自身目录再 exec 真身），仅对本次重建链路
  返回 1——旧实现的 `scan_link` 目标、新实现的 `.gov-nix-swap-*` 临时
  建链名；其余调用（含 stub nix build 的 out-link 建链）照常透传。断言
  失败关闭于 `gcroot-scan-dir`、旧 scan-link／旧 out-link 存活、registry
  旧行字节不变、扫描目录无 `.gov-nix-swap-*` 临时残留。
- 既有 chmod 用例按终验评审建议保留作「gcroot-scan-dir 失败面旧登记
  原样保留」特征测试，注释改写明其注入面（chmod 同时令 rm/ln 失败）与
  下一用例的分工。`makeEnv` 顺带返回 `bin` 供假 ln 落位。

### mutation 反证（命令与结果留档）

1. 当前实现：`node --test --test-reporter=spec test/unit/nix-env.test.ts`
   → 19 例：18 过 / 0 败 / 1 设计跳过（无 nix 宿主分支；本机 nix 在场）。
2. 修复前反证：临时目录组装 `git show 374fb57^:deploy/nix/gov-nix`
   （修复前生产文件，主工作树零回滚）＋ flake.nix/flake.lock＋新测试文件，
   同命令重跑 → 19 例：16 过 / **2 败** / 1 跳。新用例按预测变红：
   `ENOENT lstat …/scan/gov-nix-gt-keep-…`——旧 rm 已成功删掉旧链、
   ln 被注入失败、旧登记 GC 保护丢失。临时目录与 /tmp 残留已清理。
3. **反证意外发现（如实上报）**：chmod 特征用例在修复前代码上同样变红
   （`parseReceipt` 空 stdout 断言失败）——gov-nix 自始即 `set -euo
   pipefail`（gov-nix:33），chmod 0o555 下旧代码的 `rm -f "$scan_link"`
   EACCES 即令脚本中断、走不到 fail 回执，stdout 为空；终验评审「gov-nix
   无 set -e、旧代码下 chmod 用例全绿」的前提经本次实测不成立（评审仅
   在 /tmp 沙箱验证过 BSD rm 语义，未实跑旧代码组合）。两用在旧代码上
   变红机制不同（脚本中断无回执 vs 旧链被删断言 ENOENT）， Important-1
   所点名的「ln 失败×replaced=1」组合现由新用例按精确断言覆盖。

### pnpm check 实测（终验 Minor 2 补证）

- 主工作树真实完整输出已落 `execution/phase-0.6-gate-check.log`：
  typecheck 过；单测 **469 例：466 过 / 2 败 / 1 跳**。2 败均为
  `test/unit/experiments/experiments-judge-deterministic.test.ts`
  （「运行臂不在锁定设计内(设计臂 baseline/variant-a): deepseek」）——
  该文件为 P3.2 在途**未跟踪**新文件（另伴 `src/server.ts` 改动），与
  P0.6 无关，按转办纪律未触碰。nix 相关面（nix-env.test.ts 19 例含两个
  scan-link 用例）全绿。
- 归因隔离复跑：`git archive HEAD` 临时组装（含修复后 gov-nix）＋仅覆盖
  本次修改的 nix-env.test.ts，`pnpm install --frozen-lockfile && pnpm
  check` → exit 0，**460 例：459 过 / 0 败 / 1 跳**——与 P0.6 收尾的
  459 例恰差本次新增 1 例，旁证成立；P3.2 在途红不挂在 P0.6 账上。
- 残留核对：本次两个临时组装目录与失败用例遗留的 2 个
  `gov-nix-test-*`（macOS `$TMPDIR` 下）已回收；另有约 38 个
  `gov-nix-test-*`（11:35 本地时间，早于本任务开工）为更早在途产物，
  非本次产生，未动。
