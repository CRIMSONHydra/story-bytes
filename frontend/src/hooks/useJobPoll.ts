/**
 * Follow a background job until it settles: finished, or waiting for the uploader. Polling is
 * bounded, so a wedged job cannot keep it going for ever.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import { getJob, isTerminal, type JobDetail } from '../api/jobs';

const INTERVAL_MS = 2000;
const MAX_ATTEMPTS = 150; // about 5 minutes

export interface JobPoll {
  detail: JobDetail | null;
  /** There is no such job (or it is not this caller's). */
  missing: boolean;
  /** Gave up while it was still running. */
  timedOut: boolean;
}

const IDLE: JobPoll = { detail: null, missing: false, timedOut: false };

/** `onUpdate` hears every answer, including the one that ends polling. */
export function useJobPoll(jobId: string | null, onUpdate?: (poll: JobPoll) => void) {
  const [run, setRun] = useState(0);
  const [state, setState] = useState<{ key: string; poll: JobPoll } | null>(null);
  const listener = useRef(onUpdate);
  useEffect(() => {
    listener.current = onUpdate;
  });
  const key = `${jobId}:${run}`;

  useEffect(() => {
    if (!jobId) return;
    let attempts = 0;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last: JobDetail | null = null;
    const publish = (poll: JobPoll) => {
      setState({ key: `${jobId}:${run}`, poll });
      listener.current?.(poll);
    };
    const tick = async () => {
      attempts += 1;
      let missing = false;
      try {
        last = await getJob(jobId);
      } catch (error) {
        // Anything but "no such job" is taken as passing trouble.
        missing = error instanceof ApiError && error.status === 404;
      }
      if (stopped) return;
      const status = last?.job.status;
      const settled = missing || (status !== undefined && (isTerminal(status) || status === 'awaiting_confirmation'));
      const timedOut = !settled && attempts >= MAX_ATTEMPTS;
      publish({ detail: last, missing, timedOut });
      if (!settled && !timedOut) timer = setTimeout(() => void tick(), INTERVAL_MS);
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [jobId, run]);

  const restart = useCallback(() => setRun((n) => n + 1), []);
  return { ...(state && state.key === key ? state.poll : IDLE), restart };
}
