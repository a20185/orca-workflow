const pad = (n) => String(n).padStart(2, '0');

/** 本地日期，形如 2026-11-26。 */
export function dayStamp(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 本地时间到分钟，形如 2026-11-26 15:02。 */
export function minuteStamp(date = new Date()) {
  return `${dayStamp(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 把一句话转成适合放进任务号的英文短名；没有拉丁字母和数字时回退为 task。 */
export function slugify(text) {
  const slug = text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return slug || 'task';
}

/** 在终端里占 2 列的码位区间：中日韩文字、全角标点和假名、谚文等。 */
const WIDE_RANGES = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe4f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x20000, 0x3fffd],
];

// 不用 \p{East_Asian_Width}：本机的 Node 构建不支持带取值的 Unicode 属性，只支持通用类别和文字系统。
function isWide(code) {
  return WIDE_RANGES.some(([low, high]) => code >= low && code <= high);
}

/** 终端显示宽度：全角字符按 2 列计。 */
export function displayWidth(text) {
  let width = 0;
  for (const ch of text) {
    width += isWide(ch.codePointAt(0)) ? 2 : 1;
  }
  return width;
}

/** 按显示宽度在右侧补空格。 */
export function padEnd(text, width) {
  const gap = width - displayWidth(text);
  return gap > 0 ? `${text}${' '.repeat(gap)}` : text;
}

/** 把多行文字压成一行，去掉首尾空白。 */
export function singleLine(text) {
  return String(text)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' ');
}

/**
 * Orca 拒绝一个绑在别的 Run 上的终端时，原话是「This caller is bound to Run A, not Run B」。
 * 两半都在才取出 B，也就是这个终端应当改绑过去的 Run 号；只有「not Run B」的原话不取。
 * Run 号只认 run_ 加 12 位小写十六进制，仓库里见过的 Run 号都是这样，后面不能再接字母、数字、
 * 下划线或连字符。取出来会是半个号时返回 null，调用方不要猜：传进来的文字被截短、断在 Run 号
 * 中间，或者 Run 号中间夹了换行或空格，都是这样。
 */
export function runToBind(text) {
  const fenced = /\bbound\s+to\s+run\b[\s\S]*?\bnot\s+run\s+/i.exec(text);
  // 大小写只放宽给那几个英文词，Run 号本身按原样严格匹配。
  const id = fenced === null ? null : /^run_[0-9a-f]{12}(?![0-9A-Za-z_-])/.exec(text.slice(fenced.index + fenced[0].length));
  return id === null ? null : id[0];
}
