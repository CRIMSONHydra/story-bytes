/**
 * Process shutdown. Job scripts run in their own process groups, so nothing stops them unless we do:
 * they are aborted and their rows failed before anything else is drained.
 */

import { logger } from '../services/logger';
import { killAllScripts } from '../services/pythonRunner';
import { abortAll } from './cancellation';
import { failInterruptedJob, logJobError } from './progress';

/** One Ctrl+C arrives several times over (terminal, run.sh's trap, tsx relaying it). */
const DUPLICATE_SIGNAL_MS = 1000;

export interface ShutdownSteps {
  closeServer: () => Promise<void>;
  stopJobs: () => Promise<void>;
  closePool: () => Promise<void>;
  exit: (code: number) => void;
}

/** Stops the children at once (SIGTERM, SIGKILL 5 s later); resolves when their rows are failed. */
const interruptRunningJobs = async (): Promise<void> => {
  await Promise.all(abortAll().map((id) => failInterruptedJob(id).catch(logJobError)));
};

/** Returns the signal handler. Calling it again later gives up waiting and kills everything. */
export const createShutdown = (steps: ShutdownSteps) => {
  let startedAt: number | undefined;

  const shutdown = async (): Promise<void> => {
    if (startedAt !== undefined) {
      if (Date.now() - startedAt < DUPLICATE_SIGNAL_MS) return;
      killAllScripts();
      steps.exit(1);
      return;
    }
    startedAt = Date.now();
    try {
      // Order matters: abort first, then stop the queue fetching.
      const interrupted = interruptRunningJobs();
      await Promise.all([interrupted, steps.stopJobs(), steps.closeServer()]);
      await steps.closePool();
    } catch (error) {
      logger.error({ err: error }, 'Error during shutdown');
    } finally {
      steps.exit(0);
    }
  };
  /** True from the first signal on: nothing new may be started. */
  return Object.assign(shutdown, { begun: (): boolean => startedAt !== undefined });
};
