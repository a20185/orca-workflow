/** c08-transition 存根：实现见 spec.md。 */
export class UnknownStateError extends Error {
  constructor(from: string) {
    super(`未知状态: ${from}`);
    this.name = 'UnknownStateError';
  }
}

export class InvalidTransitionError extends Error {
  constructor(from: string, event: string) {
    super(`非法迁移: ${from} --${event}-->`);
    this.name = 'InvalidTransitionError';
  }
}

export function resolveTransition(
  table: Record<string, Readonly<Record<string, string>>>,
  from: string,
  event: string,
): string {
  if (typeof table !== 'object' || table === null || Array.isArray(table)) {
    throw new RangeError('table 必须是对象');
  }

  if (!Object.prototype.hasOwnProperty.call(table, from)) {
    throw new UnknownStateError(from);
  }

  const transitions = table[from];
  if (!Object.prototype.hasOwnProperty.call(transitions, event)) {
    throw new InvalidTransitionError(from, event);
  }

  return transitions[event];
}
