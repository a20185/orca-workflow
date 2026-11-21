/** c04-event-buffer：实现见 spec.md。 */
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

const SEQ_ERROR_MESSAGE = 'seq 必须是正整数';

function assertPositiveInteger(value: number): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new RangeError(SEQ_ERROR_MESSAGE);
  }
}

export function createEventBuffer(): EventBuffer {
  const events = new Map<number, BufferedEvent>();

  return {
    append(event: BufferedEvent): boolean {
      assertPositiveInteger(event.seq);
      if (events.has(event.seq)) {
        return false;
      }
      events.set(event.seq, event);
      return true;
    },

    drain(fromSeq = 1): BufferedEvent[] {
      assertPositiveInteger(fromSeq);
      const drained: BufferedEvent[] = [];
      for (const [seq, event] of events) {
        if (seq >= fromSeq) {
          drained.push(event);
        }
      }
      drained.sort((a, b) => a.seq - b.seq);
      for (const event of drained) {
        events.delete(event.seq);
      }
      return drained;
    },

    get size(): number {
      return events.size;
    },
  };
}
