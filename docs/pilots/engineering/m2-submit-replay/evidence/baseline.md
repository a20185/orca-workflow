# M2 基线取证（submit 重放 manifest 漂移）

取证对象：`src/services/submissions.ts` @ `507e282`（P3.2 收官 HEAD）。
登记来源：`execution/transfer-registry.md` →「review-gates 及 P2.3 批改动面下一所有者（Minor）」M2：
「submit 重放不校验 manifest 一致（静默漂移）」。

## 一、首提路径（基准，不动）

`submissions.ts:434`：首提时以
`manifestHash = sha256Hex(canonicalJson(input.evidenceManifest))`
计算行内锚点，`:446-449` 随 submissions 行落 `dev_evidence_manifest_hash`。
`:425-426` 注释钉死证据链分工：**事件载荷携带完整开发证据清单（供
review-submit 的 artifact 哈希比对），行内只存清单哈希**——行内哈希是
锚点，事件载荷是评审时清单来源，两者一致由首提路径保证。

## 二、缺陷点 1：前置重放分支（pre-check replay）

`submissions.ts:355-379`：幂等门（先于状态门）按 `(claim_id, commit_id)`
查既有行，命中即返回幂等回执。其中：

- `:355-357` SELECT 只取 `submission_id, tree_id, created_at`——**不取
  `dev_evidence_manifest_hash`**，入参 `input.evidenceManifest` 与行内
  锚点无任何比对。
- `:362-371` 任务处于 ACTIVE/CHANGES_REQUESTED 时，以**入参**
  `evidenceManifest` 再写一条 `submit` 事件（`idempotentReplay: true`）。
  若入参与首提清单不同：事件载荷（评审时清单来源）与行内哈希（锚点）
  **静默分叉**——review-submit 按事件清单比对 artifact，而锚点声明的是
  另一份清单，证据链分叉无任何信号。
- `:372-379` 返回幂等回执，调用方无从察觉漂移。

## 三、缺陷点 2： raced UNIQUE 分支

`submissions.ts:445-459`：首提 INSERT 撞 `(claim_id, commit_id)` 唯一
索引（pre-check 与 INSERT 之间的并发窗口）时，查 raced 行并返回幂等
回执——同样**无任何 manifest 比对**，漂移入口与缺陷点 1 对称。

## 四、既有语义钉（四枚，实现不得破坏）

`test/unit/reviews/submissions.test.ts`：

- `:75`「同 claim 同 commit 幂等返回原回执，不重复建行」；
- `:220`「同 requestId 信封级重放：原样回放，不重执行」（入参与首提
  逐字相同，守卫按构造放行，其行为不得被本次改动改变）；
- `:287`「发现 P：CHANGES_REQUESTED 下重交同 commit——重放补跑 submit
  迁移，回执与终态一致」（`:355` 分支补迁移语义的存在理由）；
- `:363`（`:287` 内子断言）IN_REVIEW 下重交如实回执 DB 实况。

即：**同 manifest 的重放行为逐字保持**；本次只新增「异 manifest 拒绝」
这一条失败关闭路径。

## 五、漂移的可观测性缺口

两分支的漂移今天均不落任何事件、不改任何状态、不回任何错误——
「静默」是登记项的原话。失败显形只能等到 review-submit 阶段 artifact
与锚点对不上，届时首提现场已不可考。这正是 riskLevel=high 的判据：
证据链完整性缺陷，运行期才显形，单测全绿不足以背书。
