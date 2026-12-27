/** How long each script and each queued job may run. */

import {
  QUEUE_INGEST, QUEUE_INGEST_CONTINUE, QUEUE_ENRICH, QUEUE_THEORY, QUEUE_BACKFILL, QUEUE_EMBED_CHAPTER,
} from './types';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

export const SCRIPT_TIMEOUT_MS = {
  extract: 30 * MINUTE_MS,
  load: 2 * HOUR_MS,
  graph: 6 * HOUR_MS,
  enrich: 2 * HOUR_MS,
  theory: 30 * MINUTE_MS,
} as const;

/** Budget of a whole job: all its scripts together. */
export const JOB_TIMEOUT_MS: Record<string, number> = {
  [QUEUE_INGEST]: SCRIPT_TIMEOUT_MS.extract + SCRIPT_TIMEOUT_MS.load,
  [QUEUE_INGEST_CONTINUE]: SCRIPT_TIMEOUT_MS.load,
  [QUEUE_ENRICH]: SCRIPT_TIMEOUT_MS.graph,
  [QUEUE_BACKFILL]: SCRIPT_TIMEOUT_MS.graph,
  [QUEUE_THEORY]: SCRIPT_TIMEOUT_MS.theory,
  [QUEUE_EMBED_CHAPTER]: 30 * MINUTE_MS,
};

/** pg-boss expiry: past the job's own budget, so our timeout fires (and records why) first. */
export const expireInSeconds = (queue: string): number => (JOB_TIMEOUT_MS[queue] + 5 * MINUTE_MS) / 1000;
