/** c02-kv-lines：按行解析 KEY=VALUE，规则见 spec.md。 */

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

export function parseKeyValueLines(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = text.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;

    // 1. 空行与纯空白行跳过（行尾 \r 参与 trim，一并去除）
    if (line.trim() === '') continue;

    // 2. 去掉前导空白后以 # 起始的行为注释，跳过
    if (line.trimStart().startsWith('#')) continue;

    // 3. 必须包含 =，否则缺少 =
    const eq = line.indexOf('=');
    if (eq < 0) {
      throw new SyntaxError(`第 ${lineNo} 行: 缺少 =`);
    }

    // 4. 键 trim 后必须匹配键字符集
    const key = line.slice(0, eq).trim();
    if (!KEY_PATTERN.test(key)) {
      throw new SyntaxError(`第 ${lineNo} 行: 非法键`);
    }

    // 5. 值为第一个 = 右侧 trim 后的内容，允许为空
    const value = line.slice(eq + 1).trim();

    // 6. 重复键后者覆盖前者；defineProperty 保证顺序与特殊键（如 __proto__）正确
    Object.defineProperty(result, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  return result;
}
