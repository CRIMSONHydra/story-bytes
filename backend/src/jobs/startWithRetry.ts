/**
 * The queue is not optional: without it uploads are accepted and never run. Starting it is retried
 * with backoff (the database may still be coming up) and the last error is thrown after two minutes.
 * An attempt that hangs ends at the same deadline. It is not retried, since it may still be running.
 */

import { logger } from '../services/logger';

export interface RetryOptions {
  timeoutMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
}

/** `start()`, rejected if it has not settled within `ms`. */
const within = (ms: number, start: () => Promise<void>): Promise<void> => {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HungStartError()), ms);
  });
  return Promise.race([start(), expired]).finally(() => clearTimeout(timer));
};

class HungStartError extends Error {
  constructor() {
    super('Job queue start timed out');
  }
}

export const startWithRetry = async (
  start: () => Promise<void>,
  { timeoutMs = 120_000, initialDelayMs = 1000, maxDelayMs = 15_000 }: RetryOptions = {},
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  let delay = initialDelayMs;
  for (;;) {
    try {
      await within(deadline - Date.now(), start);
      return;
    } catch (err) {
      if (err instanceof HungStartError || Date.now() + delay >= deadline) throw err;
      logger.warn({ err, retryInMs: delay }, 'Job queue failed to start; retrying');
      await new Promise((done) => setTimeout(done, delay));
      delay = Math.min(delay * 2, maxDelayMs);
    }
  }
};
