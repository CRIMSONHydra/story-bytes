/**
 * The queue is not optional: without it uploads are accepted and never run. Starting it is retried
 * with backoff (the database may still be coming up) and the last error is thrown after two minutes.
 */

import { logger } from '../services/logger';

export interface RetryOptions {
  timeoutMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
}

export const startWithRetry = async (
  start: () => Promise<void>,
  { timeoutMs = 120_000, initialDelayMs = 1000, maxDelayMs = 15_000 }: RetryOptions = {},
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  let delay = initialDelayMs;
  for (;;) {
    try {
      await start();
      return;
    } catch (err) {
      if (Date.now() + delay >= deadline) throw err;
      logger.warn({ err, retryInMs: delay }, 'Job queue failed to start; retrying');
      await new Promise((done) => setTimeout(done, delay));
      delay = Math.min(delay * 2, maxDelayMs);
    }
  }
};
