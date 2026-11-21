/** c08-transition 存根：实现见 spec.md。 */
export class UnknownStateError extends Error {}
export class InvalidTransitionError extends Error {}

export function resolveTransition(
  table: Record<string, Readonly<Record<string, string>>>,
  from: string,
  event: string,
): string {
  throw new Error('未实现');
}
