/** Load a confirmed upload from the pending store, as a chapter or as a volume. */

import { logger } from '../../services/logger';
import { discardPending } from '../../services/pendingUploads';
import {
  getIngestJob, logJobError, recordJobEvent, releaseClaimedJob, setIngestStatus,
} from '../progress';
import { QUEUE_INGEST_CONTINUE, type IngestContinueJobData } from '../types';
import { appendArgs, runLoad, volumeArgs } from './load';

/**
 * Delete only once nothing can need the files again. Any other status may mean a re-confirmed or not
 * yet released job; the reconcile sweep removes what turns out to be unused.
 */
const discardIfSettled = async (jobId: string): Promise<void> => {
  const status = (await getIngestJob(jobId))?.status;
  if (status === 'completed' || status === 'cancelled') await discardPending(jobId);
};

/**
 * Returns the story_id, or null if nothing should follow. A load that fails leaves the job waiting to
 * be confirmed again, with its files; otherwise the stored upload is deleted.
 */
export const runIngestContinue = async (
  jobId: string,
  data: IngestContinueJobData,
  signal?: AbortSignal,
): Promise<string | null> => {
  const { filePath, jsonPath, target } = data;
  const ev = (event: string, message?: string) =>
    recordJobEvent(jobId, { queue: QUEUE_INGEST_CONTINUE, event, stage: 'load', message });
  let committed = false;

  try {
    if (!(await setIngestStatus(jobId, 'active'))) return null;
    await ev('started', `Loading as a ${target.as}`);
    const args = target.as === 'chapter'
      ? await appendArgs(jsonPath, filePath, target)
      : volumeArgs(jsonPath, filePath, target);
    // --job-id: the loader records, with the content, that this job committed some.
    return await runLoad(jobId, QUEUE_INGEST_CONTINUE, [...args, '--job-id', jobId], signal,
      () => { committed = true; });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ err: error, jobId }, 'Loading a confirmed upload failed');
    // Not released if it was cancelled, or if shutdown has released it already. If this fails, the
    // stale row is released by reconciliation.
    await releaseClaimedJob(jobId, message, committed).catch(logJobError);
    const cancelled = (await getIngestJob(jobId).catch(() => null))?.status === 'cancelled';
    await ev(cancelled ? 'cancelled' : 'load_failed', message).catch(logJobError);
    throw error;
  } finally {
    await discardIfSettled(jobId).catch(logJobError);
  }
};
