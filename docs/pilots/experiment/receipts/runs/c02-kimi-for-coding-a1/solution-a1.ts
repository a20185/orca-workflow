/** c02-kv-lines 存根：实现见 spec.md。 */
export function parseKeyValueLines(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  const keyPattern = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

  for (const [index, line] of text.split('\n').entries()) {
    const trimmedLine = line.trim();
    if (trimmedLine === '' || trimmedLine.startsWith('#')) {
      continue;
    }

    const lineNumber = index + 1;
    const separatorIndex = line.indexOf('=');
    if (separatorIndex === -1) {
      throw new SyntaxError(`第 ${lineNumber} 行: 缺少 =`);
    }

    const key = line.slice(0, separatorIndex).trim();
    if (!keyPattern.test(key)) {
      throw new SyntaxError(`第 ${lineNumber} 行: 非法键`);
    }

    const value = line.slice(separatorIndex + 1).trim();
    Object.defineProperty(result, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  return result;
}
