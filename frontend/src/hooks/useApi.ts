/**
 * GET through the shared client. A response is tagged with the path it answers, so a stale one is
 * never shown; a null path fetches nothing. Changing `refresh` asks again, keeping the last answer
 * on screen (marked `stale`) until the new one arrives.
 */

import { useEffect, useState } from 'react';
import { apiGet } from '../api/client';

interface Answer<T> {
  path: string;
  refresh: number;
  data: T | null;
  error: unknown;
}

export function useApi<T>(path: string | null, refresh = 0): { data: T | null; error: unknown; loading: boolean; stale: boolean } {
  const [answer, setAnswer] = useState<Answer<T> | null>(null);

  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    apiGet<T>(path, controller.signal).then(
      (data) => { if (!controller.signal.aborted) setAnswer({ path, refresh, data, error: null }); },
      (error: unknown) => { if (!controller.signal.aborted) setAnswer({ path, refresh, data: null, error }); },
    );
    return () => controller.abort();
  }, [path, refresh]);

  const current = answer && answer.path === path ? answer : null;
  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    loading: path !== null && !current,
    stale: current !== null && current.refresh !== refresh,
  };
}
