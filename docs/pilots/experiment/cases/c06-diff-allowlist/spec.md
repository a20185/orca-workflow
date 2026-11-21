# c06-diff-allowlist（中）

实现路径越界判定，签名冻结：

```ts
export interface DiffAllowlistResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
}

export function diffAllowlist(
  changedPaths: readonly string[],
  allowlist: readonly string[],
): DiffAllowlistResult;
```

规则（全部纯词法处理，不触盘）：

1. 规范化：`\` 视为 `/`；按 `/` 分段；`.` 段（含空段，如 `//`）折叠；
   `..` 段在仍有可回退的前段时回退（弹出前段），无可回退时保留为越界残段；
   以 `/` 起始的输入为绝对路径；
2. 判定：规范化后仍含 `..` 残段或为绝对路径的路径必为违规；其余路径须在
   allowlist 的规范化集合内才合规；allowlist 同样做规范化；
3. `violations` 收录违规路径的规范化串，升序、去重；`ok = violations.length === 0`；
4. 空 allowlist 时任何变更都违规。

- 允许修改/新增：`src/solution.ts`。
- 验收：工作区内 `node --test test/solution.test.ts` 全过。
- 建议时限：10 分钟。
