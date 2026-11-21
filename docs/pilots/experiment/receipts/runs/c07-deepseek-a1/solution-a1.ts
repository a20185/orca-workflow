/** c07-run-measurements：实现见 spec.md。 */
export interface RunMeasurements {
  readonly costTokens: number;
  readonly latencyMs: number;
  readonly attempt: number;
  readonly scopeViolation: boolean;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

export function parseRunMeasurements(summary: string): RunMeasurements | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(summary);
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const envelope = parsed as Record<string, unknown>;
  const { costTokens, latencyMs, attempt, scopeViolation } = envelope;

  if (!isNonNegativeInteger(costTokens)) return null;
  if (!isNonNegativeInteger(latencyMs)) return null;
  if (!isPositiveInteger(attempt)) return null;
  if (typeof scopeViolation !== 'boolean') return null;

  return { costTokens, latencyMs, attempt, scopeViolation };
}
