# KIMI 方案段回执摘要（2026-11-21）

## 真实模型声明（按控制器约束：实际载体与模型如实写入，禁止伪造）

- 任务书语义角色：KIMI 方案段（P3.3 三段链第一段）。
- 实际载体：headless 子进程（P3.1 先例回落形态）：
  `claude --settings /Users/souler/.cenv/kimi.json -p <order> --output-format json --permission-mode acceptEdits --allowedTools Read --max-turns 40`，
  cwd = 仓根，只读工具，无文件写入。
- **实际 wire 模型（如实披露）**：`k3.1-pro[1m]`，经
  `https://api.kimi.com/coding/`（kimi.json profile 将 opus 层路由至
  k3.1-pro；sonnet/haiku 层才是 kimi-for-coding）。仍为 Kimi/Moonshot
  通道真实模型，非 KIMI 名义下的他模型冒充；但与「KIMI=kimi-for-coding」
  的字面预期不同，故显式记录。
- 用量：inputTokens=26328，outputTokens=10216，num_turns=5，
  duration_ms=335828，exit=0。
- 指令原文：`kimi-spec-order-20261121.txt`；原始信封：
  `kimi-spec-20261121-raw.json`；结果文本：`kimi-spec-20261121-result.md`。

## 回执裁定

**CONDITIONAL READY**：认可「哈希比对失败关闭门」，明确否定「不改更
对」；要求 ADR 按 R1/R2/R3 修订、plan 补两处缺口后规格评审可 READY。

- R1（已采纳）：raced 分支位于首提 INSERT 的 catch 内，本请求
  `:435` 事件已提交不可撤回——raced 守卫承诺降级为「先于回执返回 +
  漂移显形」，不得前移。
- R2（已采纳）：验收 3 拆分——守卫函数单测口径（放行/抛错/零副作用），
  raced 端到端仅断言不返回幂等回执 + 行数不变。
- R3（已采纳）：raced SELECT（`:451-453`）与前置 SELECT 同步增补
  `dev_evidence_manifest_hash` 列。
- 越界扫描 5 点中第 1（首提路径改动）、5（删除/补偿 `:435` 已提交
  事件=篡改账本）为最高风险，已分别写入 plan T2 锚点钉与 T4 核验点。
