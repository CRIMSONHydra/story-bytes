import { afterEach, describe, expect, it, vi } from 'vitest';
import { abortRun, runTracked } from '../jobs/cancellation';

const untilAborted = (signal: AbortSignal) =>
  new Promise<string>((done) => signal.addEventListener('abort', () => done('aborted'), { once: true }));

describe('runTracked', () => {
  afterEach(() => vi.useRealTimers());

  it('keeps a later run of the same id abortable when the earlier one finishes', async () => {
    let finish: () => void = () => undefined;
    const earlier = runTracked('same', undefined, () => new Promise<void>((done) => { finish = done; }));
    const later = runTracked('same', undefined, untilAborted);
    finish();
    await earlier;
    expect(abortRun('same')).toBe(true);
    expect(await later).toBe('aborted');
  });

  it('lets abortRun stop the running job, then forgets it', async () => {
    const run = runTracked('a', undefined, untilAborted);
    expect(abortRun('a')).toBe(true);
    expect(await run).toBe('aborted');
    expect(abortRun('a')).toBe(false);
  });

  it('also follows the outer (pg-boss) signal', async () => {
    const outer = new AbortController();
    const run = runTracked('b', outer.signal, untilAborted);
    outer.abort();
    expect(await run).toBe('aborted');
  });

  it('beats while the job runs and stops when it ends, even by failing', async () => {
    vi.useFakeTimers();
    const beat = vi.fn();
    const run = runTracked('c', undefined, () => new Promise((_done, fail) => {
      setTimeout(() => fail(new Error('boom')), 2500);
    }), beat, 1000);
    const failed = expect(run).rejects.toThrow('boom');
    await vi.advanceTimersByTimeAsync(10_000);
    await failed;
    expect(beat).toHaveBeenCalledTimes(2);
    expect(abortRun('c')).toBe(false);
  });
});
