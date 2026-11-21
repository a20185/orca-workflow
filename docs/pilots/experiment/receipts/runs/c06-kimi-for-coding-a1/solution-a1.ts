/** c06-diff-allowlist 存根：实现见 spec.md。 */
export interface DiffAllowlistResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
}

export function diffAllowlist(
  changedPaths: readonly string[],
  allowlist: readonly string[],
): DiffAllowlistResult {
  const allowed = new Set(allowlist.map(normalizePath));
  const violations = new Set<string>();

  for (const changedPath of changedPaths) {
    const normalized = normalizePath(changedPath);
    const hasEscape = normalized.split('/').includes('..');
    if (normalized.startsWith('/') || hasEscape || !allowed.has(normalized)) {
      violations.add(normalized);
    }
  }

  const sortedViolations = [...violations].sort();
  return { ok: sortedViolations.length === 0, violations: sortedViolations };
}

function normalizePath(path: string): string {
  const slashed = path.replaceAll('\\', '/');
  const absolute = slashed.startsWith('/');
  const segments: string[] = [];

  for (const segment of slashed.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') {
        segments.pop();
      } else {
        segments.push(segment);
      }
    } else {
      segments.push(segment);
    }
  }

  return `${absolute ? '/' : ''}${segments.join('/')}`;
}
