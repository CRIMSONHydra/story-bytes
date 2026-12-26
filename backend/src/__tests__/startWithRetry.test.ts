import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startWithRetry } from '../jobs/startWithRetry';

describe('startWithRetry', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('returns at once when the first attempt works', async () => {
    const start = vi.fn().mockResolvedValue(undefined);
    await startWithRetry(start);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('retries with a doubling, capped delay until it works', async () => {
    const at: number[] = [];
    const started = Date.now();
    const start = vi.fn(async () => {
      at.push(Date.now() - started);
      if (at.length < 5) throw new Error('not yet');
    });
    const done = startWithRetry(start, { initialDelayMs: 1000, maxDelayMs: 4000 });
    await vi.runAllTimersAsync();
    await done;
    expect(at).toEqual([0, 1000, 3000, 7000, 11_000]);
  });

  it('gives up on an attempt that never settles, without starting another', async () => {
    const start = vi.fn(() => new Promise<void>(() => undefined));
    const done = startWithRetry(start, { timeoutMs: 5000 }).then(() => 'started', (err: Error) => err.message);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await done).toBe('Job queue start timed out');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('counts the time already spent retrying against a later hang', async () => {
    let attempts = 0;
    const start = vi.fn(() => {
      attempts += 1;
      return attempts === 1 ? Promise.reject(new Error('refused')) : new Promise<void>(() => undefined);
    });
    const done = startWithRetry(start, { timeoutMs: 5000 }).then(() => 'started', (err: Error) => err.message);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await done).toBe('Job queue start timed out');
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('throws the last error once two minutes are up', async () => {
    let attempts = 0;
    const start = vi.fn(async () => {
      attempts += 1;
      throw new Error(`attempt ${attempts}`);
    });
    const done = startWithRetry(start).then(() => 'started', (err: Error) => err.message);
    const before = Date.now();
    await vi.runAllTimersAsync();
    expect(await done).toBe(`attempt ${attempts}`);
    expect(attempts).toBeGreaterThan(5);
    expect(Date.now() - before).toBeLessThanOrEqual(120_000);
  });
});
