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
): Promise<void> => {
  const ev = (event: string, message?: string) =>
    recordJobEvent(jobId, { queue: QUEUE_EMBED_CHAPTER, event, stage: 'embed', message });

  if (!(await setIngestStatus(jobId, 'active'))) return;
  const timeout = AbortSignal.timeout(JOB_TIMEOUT_MS[QUEUE_EMBED_CHAPTER]);
  try {
    const embedded = await embedChapterBlocks(data.chapterId, signal ? AbortSignal.any([signal, timeout]) : timeout);
    await setIngestStatus(jobId, 'completed');
    await ev('completed', `Embedded ${embedded} block(s)`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ err: error, jobId, chapterId: data.chapterId }, 'Chapter embedding failed');
    const failed = await setIngestStatus(jobId, 'failed', { error: message });
    await ev(failed ? 'failed' : 'cancelled', message);
    throw error;
  }
};
