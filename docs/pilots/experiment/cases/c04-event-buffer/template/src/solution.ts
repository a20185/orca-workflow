/** c04-event-buffer 存根：实现见 spec.md。 */
export interface BufferedEvent {
  readonly seq: number;
  readonly type: string;
  readonly payload?: unknown;
}

export interface EventBuffer {
  append(event: BufferedEvent): boolean;
  drain(fromSeq?: number): BufferedEvent[];
  readonly size: number;
}

export function createEventBuffer(): EventBuffer {
  throw new Error('未实现');
}
