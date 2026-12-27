import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../jobs/progress', () => ({ failInterruptedJob: vi.fn(), logJobError: vi.fn() }));
vi.mock('../services/pythonRunner', () => ({ killAllScripts: vi.fn() }));

import { runTracked } from '../jobs/cancellation';
import { failInterruptedJob, logJobError } from '../jobs/progress';
import { createShutdown } from '../jobs/shutdown';
import { killAllScripts } from '../services/pythonRunner';

const steps = () => ({
  closeServer: vi.fn().mockResolvedValue(undefined),
  stopJobs: vi.fn().mockResolvedValue(undefined),
  closePool: vi.fn().mockResolvedValue(undefined),
  exit: vi.fn(),
});

const untilAborted = (signal: AbortSignal) =>
  new Promise<void>((done) => signal.addEventListener('abort', () => done(), { once: true }));

describe('createShutdown', () => {
  beforeEach(() => {
    vi.mocked(failInterruptedJob).mockReset().mockResolvedValue(undefined);
    vi.mocked(killAllScripts).mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it('aborts and fails running jobs before draining, then closes the pool and exits 0', async () => {
    const run = runTracked('job-1', undefined, untilAborted);
    const s = steps();
    await createShutdown(s)();
    await run;
    expect(failInterruptedJob).toHaveBeenCalledWith('job-1');
    expect(vi.mocked(failInterruptedJob).mock.invocationCallOrder[0])
      .toBeLessThan(s.stopJobs.mock.invocationCallOrder[0]);
    expect(s.closePool).toHaveBeenCalled();
    expect(s.exit).toHaveBeenCalledWith(0);
  });

  it('says it has begun from the first signal on, so that no listener is opened afterwards', async () => {
    const shutdown = createShutdown(steps());
    expect(shutdown.begun()).toBe(false);
    const done = shutdown();
    expect(shutdown.begun()).toBe(true);
    await done;
  });

  it('ignores a duplicate of the same signal, and a later one kills everything at once', async () => {
    vi.useFakeTimers();
    const s = { ...steps(), stopJobs: vi.fn(() => new Promise<void>(() => undefined)) };
    const shutdown = createShutdown(s);
    void shutdown();
    await vi.advanceTimersByTimeAsync(200);
    await shutdown();
    expect(killAllScripts).not.toHaveBeenCalled();
    expect(s.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    await shutdown();
    expect(killAllScripts).toHaveBeenCalled();
    expect(s.exit).toHaveBeenCalledWith(1);
  });

  it('still exits when a step or a row write fails', async () => {
    vi.mocked(failInterruptedJob).mockRejectedValue(new Error('db down'));
    const run = runTracked('job-2', undefined, untilAborted);
    const s = { ...steps(), stopJobs: vi.fn().mockRejectedValue(new Error('boss down')) };
    await createShutdown(s)();
    await run;
    expect(logJobError).toHaveBeenCalled();
    expect(s.exit).toHaveBeenCalledWith(0);
  });
});
