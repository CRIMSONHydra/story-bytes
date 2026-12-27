/**
 * Save a pasted chapter and hand it to the embedding queue. Separate from chapterAppend, which the
 * queue's worker imports, so that module never imports the queue back.
 */

import { enqueueEmbedChapter } from '../jobs/queue';
import { setIngestStatus } from '../jobs/progress';
import { appendChapter, type AppendResult } from './chapterAppend';

/** Null for an unknown story. */
export const appendAndQueue = async (
  storyId: string,
  title: string,
  text: string,
  isFrontMatter: boolean,
): Promise<Omit<AppendResult, 'needsEmbedding'> | null> => {
  const appended = await appendChapter(storyId, title, text, isFrontMatter);
  if (!appended) return null;

  const { needsEmbedding, ...result } = appended;
  if (!needsEmbedding) {
    await setIngestStatus(result.jobId, 'completed');
    return result;
  }
  try {
    await enqueueEmbedChapter(result.jobId, { storyId, chapterId: result.chapterId });
  } catch (error) {
    // Marking the job dead lets a retry of this request queue a new one.
    await setIngestStatus(result.jobId, 'failed', { error: 'Could not queue embedding' });
    throw error;
  }
  return result;
};
