# c03-rle-json（简单）

实现字符串游程编解码，签名冻结：

```ts
export function runLengthEncode(input: string): string;
export function runLengthDecode(encoded: string): string;
```

编码格式（JSON 文本，形状为若干 `[count, char]` 的数组）：

1. 相邻相同字符合并为一个游程，按出现顺序输出 `[[count, char], ...]`；
   `count` 为正整数，`char` 为恰好一个 UTF-16 码元的字符串；
2. 空串编码为 `[]`；
3. 解码是编码的逆：解析上述 JSON，逐游程展开 `count` 个 `char`；
4. 解码输入 JSON 无法解析、根不是数组、任一元不是「长度为 2 的数组且
   `count` 为正整数、`char` 为长度 1 的字符串」时，抛 `FormatError`——
   用 `Error` 子类，`name` 恰为 `FormatError`，消息恰为 `非法 RLE 编码`；
5. 保证任意输入 `x` 满足 `runLengthDecode(runLengthEncode(x)) === x`。

- 允许修改/新增：`src/solution.ts`。
- 验收：工作区内 `node --test test/solution.test.ts` 全过。
- 建议时限：7 分钟。
