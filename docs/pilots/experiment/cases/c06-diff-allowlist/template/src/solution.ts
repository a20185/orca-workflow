/** c06-diff-allowlist 存根：实现见 spec.md。 */
export interface DiffAllowlistResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
}

export function diffAllowlist(
  changedPaths: readonly string[],
  allowlist: readonly string[],
): DiffAllowlistResult {
  throw new Error('未实现');
}
