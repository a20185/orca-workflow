# Phase P0.6 独立终验（控制器委派，只读）

- 评审者：独立终验评审者（非实现者、非首轮评审者）
- 评审对象：commit `374fb57`（P0.6 评审 M-1/M-2 收尾＋Phase B 三门）及其全套证据
- 材料：`phase-0.6-brief.md`、`phase-0.6-review.md`、`phase-0.6-report.md`、
  四份 gate 日志、`374fb57` 完整 diff、仓库现状只读核验
- 方式：只读；未改 src/test/docs；未提交；未启动 daemon/测试进程；未调用真实模型。
  唯一的本机实验是在 /tmp 独立沙箱验证 BSD rm 语义（与仓库无关）
- 日期：2026-11-21（UTC+8）
- 工作树：干净（开工时 `git status --short` 零输出），未见其他阶段未提交改动

## 结论：APPROVE_WITH_CONCERNS

C 0 / I 1 / M 2。M-1 修复本身经代码核验正确、四门证据一致、conformance 首轮
归因成立、跨阶段打包处置得当，Phase 0 可以收官。唯一应改级问题是 M-1 的
「回归测试」失效：其故障注入选错了失败面，修复前的代码在该测试下同样全绿，
首轮评审点名的 ln-失败×replaced=1 组合实际仍无有效覆盖。修复正确性不依赖
该测试（可经代码审查确证），且触发概率低、可恢复，故不阻断收官，但应记为
应改项随下次触碰该文件时修正。

## 核验逐项结论

### M-1 scan-link 重建失败时旧登记保护是否真正保留

**修复正确（代码级核验通过）。** gov-nix:371-390 已从先删后建改为先建后换：
`mktemp` 临时名建链 → `ln -s` 指向本次 out-link → `mv -f` 原子替换
（rename 覆盖符号链接，顺带规避 BSD ln 无 `-n` 的移植性问题）。新链落地前
旧 scan-link 原样不动；建链/替换任一失败只回收本次新建物（`tmp_link` 存在才
`rm -f`），`replaced=0` 时按 I1 口径连 out-link 一并回收，`replaced=1` 时旧
out-link/旧 scan-link/ registry 旧行全部保留。失败分支不再无条件 `rm -f
"$scan_link"`（diff 可见该行已删）。全仓 grep 确认 scan-link 建立点仅此一处，
`gc-root-remove` 走 registry 记录路径逐项删，无第二处先删后建。补偿注释
（gov-nix:361-364、372-375）与行为一致。

### M-1 回归测试是否真正守卫该缺陷 —— 失效

**新测试（nix-env.test.ts「scan-link 重建失败（stub）」）在修复前的代码上
同样全绿，不能作为 M-1 的回归守卫。** 该测试用 `chmod(e.scan, 0o555)` 注入
失败，但 M-1 缺陷的成立前提是「rm 成功、ln 失败」；只读目录让两者同时失败，
而旧代码的 `rm -f "$scan_link"` 在只读目录下同样 unlink 失败（BSD rm 需要
目录写权限，已在本机 /tmp 沙箱实证：exit=1、错误输出 Permission denied、
符号链接原样存活；gov-nix 无 `set -e`，脚本继续执行）。因此在旧代码上：
rm 静默失败 → 旧链幸存 → ln 失败 → 失败分支的 rm 再次静默失败 → 旧链仍
幸存 → 测试的全部断言（旧 scan-link 存活、旧 out-link 存活、registry 字节
不变、无临时残留）在旧代码上全部通过。它断言的不变量是对的，但作为「
ln 失败×replaced=1 时旧登记不丢」的回归测试没有牙齿——首轮评审（
phase-0.6-review.md M-1）明确点名的这个无覆盖组合，交付后依然无有效覆盖。

有效的注入应使 rm 成功而 ln 失败，例如 PATH 前置假 `ln`（对 scan_link 目标
返回 1、其余调用透传真身）：旧代码下 rm 成功删掉旧链、断言红；新代码下
mktemp/ln 建临时链失败、只回收 tmp、旧链不动、断言绿。另注：该测试作为
「gcroot-scan-dir 失败面旧登记原样保留」的特征测试仍有价值，不用删，只需
补一个能区分新旧实现的用例。

### M-2 README 命令补全

**已修。** README:105 现为 `sudo chown <user>
/nix/var/nix/gcroots/per-user/<user>`，与报告内文完整形态一致，照抄可执行。

### 四门证据一致性

| 门 | 报告/提交信息 | 日志 | 一致 |
|---|---|---|---|
| pnpm check | 报告 459 例＝458 过/0 败/1 跳；提交信息「check 458/0/1」 | 无日志文件 | 数字自洽（两处口径相同；与首轮评审在 fdbc6d5 上独立实跑的 458 例 457 过相差恰为新增 1 例，旁证成立） |
| integration | 105/0/0 | 105/0/0，耗时 7:21 与日志吻合 | ✓ |
| isolation | 38/0/0（含 nix 双任务套件） | 38/0/0，T7.2 五例（共存/缓存共享/同时运行/单任务删除/无全局 GC）全绿 | ✓ |
| conformance 首轮 | 11 过、after-hook 红 | 日志 11 过 1 败（回基准断言），tmpRemoved 5 项 | ✓ |
| conformance 复跑 | 11/0/0 | 24 行日志 11/11 全绿 | ✓ |

### conformance 首轮 tmpRemoved 归因

**成立，确属 P3.1 外部清理而非 P0.6 回归。** 五点证据链：
1. tmpRemoved 5 项全部 `gov-p31-*` 前缀（3 个 ledger 目录时间戳 20261121
   01:42–01:53 属 P3.1 试点窗口，2 个 hash 辅助脚本），非 P0.6 的任何前缀
   （gt-iso/gov-t52-iso/gov-p05/gov-nix-test）。
2. 本提交内捎带的 `execution/phase-3.1-review.md` 自身即把这几项记为「/tmp
   有少量残留（Minor-3）」；P3.1 收尾提交 `7f71f1b`（11:33:27）自述原件
   「已在 /tmp 灭失（rail 拆除＋收尾清理）」。
3. P0.6 diff 只动 gov-nix/README/nix 单测，无任何 /tmp 代码路径；gov-nix 的
   /tmp 仅用于 `gov-nix-py-`/`gov-nix-eval-` 前缀的 mktemp 暂存。
4. 清理作用域核验：conformance fixture 清理按 taskId 作用域（fixture.ts:
   476-477 亲验），environment 隔离套件只清 `gov-t52-iso-` 前缀
   （environment-isolation.test.ts:223-225 亲验）。
5. 同代码复跑 delta 全空——若删除由 P0.6 代码触发，复跑应复现。

### 双任务 nix 验收（Accept rule）

**满足。** isolation 日志 T7.2 套件五例全绿：共存（registry 两行一一对应）、
缓存共享（同 lock 第二次命中）、同时运行（并发双过）、单任务删除（清 A 后 B
的登记/链接/闭包/测试全不受影响）、无全局 GC（交付面静态扫描＋套件命令清单
双断言）。首轮独立评审另在真 nix 面复跑 6/6 通过，双证据独立。

### 跨阶段打包偏差（374fb57 含 execution/phase-3.1-review.md）

**内容属 P3.1 增量评审（已读全文头确认），应保留；不改写历史。** 该文件
+57 行是 P3.1 研究试点的独立评审记录，本就要进本分支；且 `374fb57` 已有
后继提交 `b3a4657`（P3.1 close），全程未 push，amend/rebase 会扰动在途
会话，报告「保留＋本地重组留给控制器」的处置正确。范围卫生结论：记录为
打包卫生偏差（提交信息未提及该文件，4 文件实际内容与之不符），由报告
事故披露节补位，不再追加动作。

## Findings

### Critical（0）

无。

### Important（1）

1. **M-1「回归测试」失效：chmod 0o555 注入让 rm 与 ln 同时失败，旧代码在
   该测试下同样全绿**（test/unit/nix-env.test.ts:347-365，依据
   deploy/nix/gov-nix 修复前形态）。如上节「M-1 回归测试」详述：BSD rm 在
   只读目录 unlink 失败（已实证），旧实现的两处 `rm -f "$scan_link"` 均
   静默落空，旧链照样幸存，测试无法区分新旧。首轮评审点名的 ln-失败×
   replaced=1 组合交付后仍无有效回归覆盖，与报告「新增回归用例」的表述
   不符。修法：PATH 注入假 ln（仅对 scan_link 目标返回 1）使 rm 成功、
   ln 失败；现有用例保留作失败面特征测试。不阻断收官：修复本身经代码
   核验正确，缺陷触发概率低且可恢复（重登记/remove）。

### Minor（2）

1. **pnpm check 门无日志文件**：证据仅存在于报告收尾节与提交信息两处文字
   （数字一致、与首轮独立实跑差值吻合，可信但不可复核）。建议后续阶段
   收尾把 check 输出也落 `execution/phase-*-gate-check.log`。
2. **提交信息范围与实际内容不符**：`374fb57` 信息只字未提捎带的
   `execution/phase-3.1-review.md`，4 文件与信息描述（3 个 P0.6 文件）
   不符。已由报告「提交事故记录」节如实披露、处置得当（保留内容、不
   改写历史），此处仅作范围卫生记录，不追加动作。

## 已核验并排除的疑点（备查）

- 修复后 mktemp 临时名可预测性/残留：`mv -f` 成功即重命名无残留；失败分支
  `tmp_link` 非空才 `rm -f`；测试断言扫描目录恰剩旧链。成立。
- `mv -f` 覆盖既有符号链接（含悬空链）/常规文件：rename(2) 原子替换，
  BSD/macOS 成立。
- `discover_scan_dir` 对 0o555 目录：`mkdir -p` 对已存在目录返回 0，
  失败面确实落在建链步骤而非提前。
- 新测试 skip 条件 `process.getuid?.() === 0`：root 下 chmod 注入失效，
  跳过正确。
- conformance 首轮失败后未带疑继续复跑、未静默放行：红→归因→同代码复跑
  全绿三段留档完整，处置合规。

## 增量终验：a952bf6 测试反证修正（2026-11-21，控制器转办）

- 对象：commit `a952bf6`（P0.6 终验 Important-1 测试收尾；恰 3 文件：
  test/unit/nix-env.test.ts、execution/phase-0.6-report.md、
  execution/phase-0.6-gate-check.log；gov-nix 未出现在 diff 中，生产语义未改）
- 方式：只读增量核验（diff＋日志＋报告＋本机 /tmp 沙箱语义抽查）；未启动
  项目测试进程、未调用真实模型

**结论：FIXES_VERIFIED。Important-1 已由 a952bf6 闭合，verdict 相应上调为
APPROVE（无应改级遗留；唯一 Minor 为 374fb57 的历史打包卫生注记，无需动作）。**

### 对终验前提的修正（如实记录）

本终验 Important-1 的表述「chmod 用例在旧代码下同样全绿」经实测**不成立**：
gov-nix 自始即 `set -euo pipefail`（gov-nix:33），而本终验首次核验时只检索了
文件前 30 行，漏检该指令，并据此在 /tmp 沙箱只验证了 BSD rm 语义、未实跑旧
代码组合。真相：chmod 0o555 下旧代码的 `rm -f "$scan_link"` EACCES 即触发
set -e 中断脚本、无 JSON 回执，chmod 用例在旧代码上**变红**（parseReceipt 空
stdout 断言失败）——即原 chmod 用例并非全绿、只是变红机制（脚本中断）与
M-1 缺陷机制（旧链被删、ln 失败走回执）不同，点名的「ln 失败×replaced=1」
精确路径确实仍无覆盖。结论方向与修法建议（PATH 假 ln）不受影响，前提错误
已据 a952bf6 的 mutation 反证实测更正。

### 逐项核验

1. **假 ln 只拦目标重建链**：假 ln 以 `case` 匹配末位参数，仅对
   `GOV_FAKE_LN_SCAN_LINK`（旧实现的 scan_link 目标）与
   `GOV_FAKE_LN_SCAN_DIR/.gov-nix-swap-*`（新实现临时建链名）返回 1，
   运行时自摘自身目录后 `exec ln` 真身。本终验在 /tmp 沙箱用 bash 3.2.57
   复刻同构脚本实证：`${@: -1}` 语法可用（输出 c，exit 0）；目标调用被拦
   （exit 1）、非目标调用透传。stub nix build 建 out-link 的 `ln` 属非目标
   调用，依赖透传才能成功——gate-check 日志新用例绿（行 304）反证透传
   成立。拦截面与提交信息、注释、报告三方表述一致。
2. **反证与主树零回滚**：报告的 mutation 反证（临时目录组装 374fb57^ 的
   gov-nix＋新测试同跑 → 19 例 16 过 2 败 1 跳）机制与本终验对旧代码的
   推演一致：新用例按预测 `ENOENT lstat` 变红（旧 rm 在可写目录成功删旧
   链、假 ln 拦截、走 fail 回执、断言 ENOENT）；chmod 用例按 set -e 更正
   变红（空 stdout）。主工作树 gov-nix 保持修复后版本（本轮已复读
   371-390 为 mktemp＋mv 先建后换），`git status` 仅余 P3.2 在途文件
   （M src/server.ts、M test/unit/server/assembly.test.ts、?? docs/pilots/
   experiment/、?? src/services/judge-deterministic.ts、?? test/unit/
   experiments/experiments-judge-deterministic.test.ts），未回滚、未触碰。
3. **数字与日志一致性**：当前实现定向 19 例＝18 过 1 设计跳过（无 nix 宿主
   分支；gate-check 日志行 290 见 SKIP、行 303/304 两个 scan-link 用例绿）。
   主树 check 469＝466 过 2 败 1 跳（exit 1），2 败均为 P3.2 未跟踪
   experiments-judge-deterministic.test.ts；隔离复跑 460＝459 过 0 败 1 跳
   （exit 0）与上一版 459 恰差新增 1 例，算术自洽。execution/ 整体被
   execution/.gitignore（`*`）忽略、证据文件走显式 add，终验文件与
   rerun2 日志不显于 git status 属该惯例。另见 conformance 复跑第二份
   （phase-0.6-gate-conformance-rerun2.log，11/11）。终验 Minor-1（check
   无日志）已由本提交的 gate-check.log 补证闭合。

### 遗留

- Minor-2（374fb57 提交信息未提及捎带的 phase-3.1-review.md）维持历史
  注记：内容保留、不重组历史，无需动作。
- 观察（不记 finding）：隔离复跑 exit 0 的证据以报告文字＋控制器转办口径
  为准，未单独落日志文件；主树日志的 nix 面全绿与算术自洽已提供旁证。

## 移交后续

1. Important-1 已闭合，无需再补假 ln 用例。
2. 宿主一次性 sudo 开通（README:105 现可照抄执行）→ I2 接线在本宿主生产
   路径完全生效（沿用首轮评审移交项）。
3. P3.1 会话完全结束后，如需纯净史，本地 reset 重组 `374fb57` 的 4 文件
   （未 push，时机由控制器定）。
