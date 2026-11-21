/** c03-rle-json：字符串游程编解码。 */

class FormatError extends Error {
  constructor() {
    super('非法 RLE 编码');
    this.name = 'FormatError';
  }
}

export function runLengthEncode(input: string): string {
  const runs: Array<[number, string]> = [];
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[1] === ch) {
      last[0]++;
    } else {
      runs.push([1, ch]);
    }
  }
  return JSON.stringify(runs);
}

export function runLengthDecode(encoded: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded);
  } catch {
    throw new FormatError();
  }
  if (!Array.isArray(parsed)) throw new FormatError();
  let out = '';
  for (const item of parsed) {
    if (!Array.isArray(item) || item.length !== 2) throw new FormatError();
    const [count, char] = item;
    if (typeof count !== 'number' || !Number.isInteger(count) || count <= 0) {
      throw new FormatError();
    }
    if (typeof char !== 'string' || char.length !== 1) throw new FormatError();
    out += char.repeat(count);
  }
  return out;
}
