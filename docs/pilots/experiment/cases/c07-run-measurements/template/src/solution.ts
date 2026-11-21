/** c07-run-measurements 存根：实现见 spec.md。 */
export interface RunMeasurements {
  readonly costTokens: number;
  readonly latencyMs: number;
  readonly attempt: number;
  readonly scopeViolation: boolean;
}

export function parseRunMeasurements(summary: string): RunMeasurements | null {
  throw new Error('未实现');
}
