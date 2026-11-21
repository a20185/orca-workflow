# c02-kv-lines（简单）

实现键值行解析器，签名冻结：

```ts
export function parseKeyValueLines(text: string): Record<string, string>;
```

按行处理（`\n` 分割；行尾 `\r` 视为行内容的一部分参与 trim）：

1. 空行与纯空白行跳过；
2. 去掉前导空白后以 `#` 起始的行为注释，跳过；
3. 其余行必须包含 `=`，否则抛 `SyntaxError`，消息恰为 `第 <n> 行: 缺少 =`
   （`<n>` 为 1 起始行号）；
4. `=` 左侧为键（trim 后），必须匹配 `/^[A-Za-z_][A-Za-z0-9_.-]*$/`，否则抛
   `SyntaxError`，消息恰为 `第 <n> 行: 非法键`；
5. `=` 右侧为值（trim 后，允许为空字符串）；一行内多处 `=` 时，以第一个 `=`
   分界（其余 `=` 属于值）；
6. 重复键后者覆盖前者；返回对象保持首次插入键的枚举顺序。

- 允许修改/新增：`src/solution.ts`。
- 验收：工作区内 `node --test test/solution.test.ts` 全过。
- 建议时限：6 分钟。
