/** Embed the blocks of a pasted chapter and record the outcome on its job row. */

import { embedChapterBlocks } from '../../services/chapterAppend';
import { logger } from '../../services/logger';
import { QUEUE_EMBED_CHAPTER, type EmbedChapterJobData } from '../types';
import { recordJobEvent, setIngestStatus } from '../progress';

export const runEmbedChapter = async (jobId: string, data: EmbedChapterJobData): Promise<void> => {
  const ev = (event: string, message?: string) =>
    recordJobEvent(jobId, { queue: QUEUE_EMBED_CHAPTER, event, stage: 'embed', message });

  await setIngestStatus(jobId, 'active');
  try {
    const embedded = await embedChapterBlocks(data.chapterId);
    await setIngestStatus(jobId, 'completed');
    await ev('completed', `Embedded ${embedded} block(s)`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ err: error, jobId, chapterId: data.chapterId }, 'Chapter embedding failed');
    await setIngestStatus(jobId, 'failed', { error: message });
    await ev('failed', message);
    throw error;
  }
};
