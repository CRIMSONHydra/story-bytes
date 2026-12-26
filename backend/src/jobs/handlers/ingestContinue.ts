/** Load a confirmed upload from the pending store, as a chapter or as a volume. */

import { logger } from '../../services/logger';
import { discardPending } from '../../services/pendingUploads';
import { logJobError, recordJobEvent, setIngestStatus } from '../progress';
import { QUEUE_INGEST_CONTINUE, type IngestContinueJobData } from '../types';
import { appendArgs, runLoad, volumeArgs } from './load';

/** Returns the story_id, or null if nothing should follow. The stored upload is deleted either way. */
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
    const failed = await setIngestStatus(jobId, 'failed', { error: message });
    await ev(failed ? 'failed' : 'cancelled', message);
    throw error;
  } finally {
    await discardPending(jobId).catch(logJobError);
  }
};
