/** The jobs running in this process, so a cancel request can stop their work. */

const running = new Map<string, AbortController>();

/**
 * Run `work` with a signal that `abortRun(jobId)` or `outer` (pg-boss expiry and shutdown) trips.
 * `heartbeat` is called while the work runs, so a live job can be told from an interrupted one.
 */
export const runTracked = async <T>(
  jobId: string,
  outer: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
  heartbeat?: () => void,
  heartbeatMs = 60_000,
): Promise<T> => {
  const controller = new AbortController();
  running.set(jobId, controller);
  const timer = heartbeat ? setInterval(heartbeat, heartbeatMs) : undefined;
  try {
    return await work(outer ? AbortSignal.any([controller.signal, outer]) : controller.signal);
  } finally {
    clearInterval(timer);
    // A later run of the same job id (a confirmed load) may have registered meanwhile.
    if (running.get(jobId) === controller) running.delete(jobId);
  }
};

/** Ids of the jobs running here (theory jobs go by their submission id). */
export const runningJobIds = (): string[] => [...running.keys()];

/** Abort every job running here and return their ids. */
export const abortAll = (): string[] => {
  running.forEach((controller) => controller.abort(new Error('Shutting down')));
  return runningJobIds();
};

/** False when the job is not running here. */
export const abortRun = (jobId: string): boolean => {
  const controller = running.get(jobId);
  controller?.abort(new Error('Job cancelled'));
  return controller !== undefined;
};
