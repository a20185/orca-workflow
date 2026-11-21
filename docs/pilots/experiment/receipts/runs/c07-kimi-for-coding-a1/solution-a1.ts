/** c07-run-measurements 存根：实现见 spec.md。 */
export interface RunMeasurements {
  readonly costTokens: number;
  readonly latencyMs: number;
  readonly attempt: number;
  readonly scopeViolation: boolean;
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

  const { costTokens, latencyMs, attempt, scopeViolation } = parsed as Record<string, unknown>;
  if (
    typeof costTokens !== 'number' ||
    !Number.isInteger(costTokens) ||
    costTokens < 0 ||
    typeof latencyMs !== 'number' ||
    !Number.isInteger(latencyMs) ||
    latencyMs < 0 ||
    typeof attempt !== 'number' ||
    !Number.isInteger(attempt) ||
    attempt < 1 ||
    typeof scopeViolation !== 'boolean'
  ) {
    return null;
  }

  return { costTokens, latencyMs, attempt, scopeViolation };
}
