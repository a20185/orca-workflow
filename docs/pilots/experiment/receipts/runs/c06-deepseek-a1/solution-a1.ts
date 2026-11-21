/** c06-diff-allowlist：纯词法路径越界判定。 */
export interface DiffAllowlistResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
}

interface NormalizedPath {
  readonly absolute: boolean;
  readonly segments: readonly string[];
}

/** 词法规范化：`\`→`/`，折叠 `.`/空段，`..` 在有可回退前段时弹出，否则保留为残段。 */
function normalize(input: string): NormalizedPath {
  const replaced = input.replace(/\\/g, '/');
  const absolute = replaced.startsWith('/');
  const segments: string[] = [];

  for (const part of replaced.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      const last = segments[segments.length - 1];
      if (segments.length > 0 && last !== '..') {
        segments.pop();
      } else {
        segments.push('..');
      }
      continue;
    }
    segments.push(part);
  }

  return { absolute, segments };
}

function canonical(path: NormalizedPath): string {
  const joined = path.segments.join('/');
  return path.absolute ? `/${joined}` : joined;
}

export function diffAllowlist(
  changedPaths: readonly string[],
  allowlist: readonly string[],
): DiffAllowlistResult {
  const allowed = new Set(allowlist.map((entry) => canonical(normalize(entry))));
  const violations = new Set<string>();

  for (const changed of changedPaths) {
    const normalized = normalize(changed);
    const key = canonical(normalized);
    const escapes = normalized.absolute || normalized.segments.includes('..');
    if (escapes || !allowed.has(key)) {
      violations.add(key);
    }
  }

  const sorted = [...violations].sort();
  return { ok: sorted.length === 0, violations: sorted };
}
