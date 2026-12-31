import { describe, expect, it } from 'vitest';
import { Outbox, type OutboxEvent } from '@/sync/outbox';

describe('Outbox', () => {
  it('runs tasks serially and reports success', async () => {
    const order: string[] = [];
    const outbox = new Outbox();
    outbox.enqueue('a', async () => {
      order.push('a');
    });
    outbox.enqueue('b', async () => {
      order.push('b');
    });
    const result = await outbox.drain();
    expect(order).toEqual(['a', 'b']);
    expect(result.succeeded).toEqual(['a', 'b']);
    expect(result.failed).toEqual([]);
  });

  it('retries with capped exponential backoff and gives up after maxRetries', async () => {
    const sleeps: number[] = [];
    const events: OutboxEvent[] = [];
    const outbox = new Outbox({
      maxRetries: 3,
      baseDelayMs: 1000,
      maxDelayMs: 4000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      onEvent: (e) => events.push(e),
    });

    let attempts = 0;
    outbox.enqueue('flaky', async () => {
      attempts += 1;
      if (attempts < 4) throw new Error('boom');
    });
    const result = await outbox.drain();

    expect(result.succeeded).toEqual(['flaky']);
    expect(attempts).toBe(4);
    // 1000, 2000, then capped at 4000.
    expect(sleeps).toEqual([1000, 2000, 4000]);
    expect(events.filter((e) => e.type === 'retrying')).toHaveLength(3);
  });

  it('records a task that never succeeds as failed', async () => {
    const outbox = new Outbox({ maxRetries: 2, sleep: async () => {} });
    outbox.enqueue('bad', async () => {
      throw new Error('always fails');
    });
    const result = await outbox.drain();
    expect(result.failed).toEqual(['bad']);
    expect(result.succeeded).toEqual([]);
  });

  it('rejects a concurrent drain', async () => {
    const outbox = new Outbox();
    let resolve: (() => void) | undefined;
    outbox.enqueue('a', () => new Promise<void>((r) => (resolve = r)));
    const first = outbox.drain();
    await expect(outbox.drain()).rejects.toThrow('already draining');
    resolve!();
    await first;
  });

  it('is observable via events', async () => {
    const events: OutboxEvent[] = [];
    const outbox = new Outbox({ onEvent: (e) => events.push(e) });
    outbox.enqueue('x', async () => {});
    await outbox.drain();
    const types = events.map((e) => e.type);
    expect(types).toContain('enqueued');
    expect(types).toContain('started');
    expect(types).toContain('succeeded');
  });
});
