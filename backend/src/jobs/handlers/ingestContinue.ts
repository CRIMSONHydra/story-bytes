/** Load a confirmed upload from the pending store, as a chapter or as a volume. */

import { logger } from '../../services/logger';
import { discardPending } from '../../services/pendingUploads';
import {
  getIngestJob, logJobError, recordJobEvent, releaseClaimedJob, setIngestStatus,
} from '../progress';
import { QUEUE_INGEST_CONTINUE, type IngestContinueJobData } from '../types';
import { appendArgs, runLoad, volumeArgs } from './load';

/** The files are needed again only if the job is back to waiting. */
const discardUnlessWaiting = async (jobId: string): Promise<void> => {
  if ((await getIngestJob(jobId))?.status !== 'awaiting_confirmation') await discardPending(jobId);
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

  try {
    if (!(await setIngestStatus(jobId, 'active'))) return null;
    await ev('started', `Loading as a ${target.as}`);
    const args = target.as === 'chapter'
      ? await appendArgs(jsonPath, filePath, target)
      : volumeArgs(jsonPath, filePath, target);
    return await runLoad(jobId, QUEUE_INGEST_CONTINUE, args, signal);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ err: error, jobId }, 'Loading a confirmed upload failed');
    // Not released if it was cancelled, or if shutdown has released it already.
    await releaseClaimedJob(jobId, message);
    const cancelled = (await getIngestJob(jobId))?.status === 'cancelled';
    await ev(cancelled ? 'cancelled' : 'load_failed', message);
    throw error;
  } finally {
    await discardUnlessWaiting(jobId).catch(logJobError);
  }
};
