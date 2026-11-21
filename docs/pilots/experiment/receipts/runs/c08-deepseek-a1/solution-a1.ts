/** c08-transition：状态机迁移解析。题面见 spec.md。 */

export class UnknownStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownStateError';
  }
}

export class InvalidTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTransitionError';
  }
}

export function resolveTransition(
  table: Record<string, Readonly<Record<string, string>>>,
  from: string,
  event: string,
): string {
  if (table === null || typeof table !== 'object' || Array.isArray(table)) {
    throw new RangeError('table 必须是对象');
  }

  if (!Object.hasOwn(table, from)) {
    throw new UnknownStateError(`未知状态: ${from}`);
  }

  const events = table[from];

  if (events === null || typeof events !== 'object' || !Object.hasOwn(events, event)) {
    throw new InvalidTransitionError(`非法迁移: ${from} --${event}-->`);
  }

  return events[event];
}
