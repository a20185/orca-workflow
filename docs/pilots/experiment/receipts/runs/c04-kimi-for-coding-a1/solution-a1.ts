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
  const events = new Map<number, BufferedEvent>();

  return {
    append(event: BufferedEvent): boolean {
      if (!Number.isInteger(event.seq) || event.seq <= 0) {
        throw new RangeError('seq 必须是正整数');
      }
      if (events.has(event.seq)) {
        return false;
      }
      events.set(event.seq, event);
      return true;
    },

    drain(fromSeq = 1): BufferedEvent[] {
      if (!Number.isInteger(fromSeq) || fromSeq <= 0) {
        throw new RangeError('seq 必须是正整数');
      }

      const drained = [...events.values()]
        .filter((event) => event.seq >= fromSeq)
        .sort((a, b) => a.seq - b.seq);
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
