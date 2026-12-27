/** Embed the blocks of a pasted chapter and record the outcome on its job row. */

import { embedChapterBlocks } from '../../services/chapterAppend';
import { logger } from '../../services/logger';
import { JOB_TIMEOUT_MS } from '../timeouts';
import { QUEUE_EMBED_CHAPTER, type EmbedChapterJobData } from '../types';
import { recordJobEvent, setIngestStatus } from '../progress';

export const runEmbedChapter = async (
  jobId: string,
  data: EmbedChapterJobData,
  signal?: AbortSignal,
  /** pg-boss will run the job again if this attempt fails. */
  retriesLeft = false,
): Promise<void> => {
  const ev = (event: string, message?: string) =>
    recordJobEvent(jobId, { queue: QUEUE_EMBED_CHAPTER, event, stage: 'embed', message });

  if (!(await setIngestStatus(jobId, 'active'))) return;
  const timeout = AbortSignal.timeout(JOB_TIMEOUT_MS[QUEUE_EMBED_CHAPTER]);
  try {
    const embedded = await embedChapterBlocks(data.chapterId, signal ? AbortSignal.any([signal, timeout]) : timeout);
    if (!(await setIngestStatus(jobId, 'completed'))) return; // cancelled meanwhile
    await ev('completed', `Embedded ${embedded} block(s)`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ err: error, jobId, chapterId: data.chapterId }, 'Chapter embedding failed');
    // Not terminal while a retry is due: pollers stop at 'failed'. An aborted attempt has no retry to wait for.
    const retrying = retriesLeft && !signal?.aborted;
    const recorded = await setIngestStatus(jobId, retrying ? 'queued' : 'failed', { error: message });
    await ev(recorded ? (retrying ? 'retry' : 'failed') : 'cancelled', message);
    throw error;
  }
};
