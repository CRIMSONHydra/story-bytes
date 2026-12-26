/** Record a backfill job: at most one per story is queued or running at a time. */

import { createIngestJob } from '../jobs/progress';
import { QUEUE_BACKFILL } from '../jobs/types';
import { ApiError, notFound } from '../middleware/errors';
import { withStoryLock } from './storyLock';

export const createBackfillJob = (jobId: string, storyId: string, title: string): Promise<void> =>
  // Under the story lock, so two requests cannot both find none.
  withStoryLock(storyId, async (client, exists) => {
    if (!exists) throw notFound('Story not found');
    const { rows } = await client.query(
      `SELECT 1 FROM ingest_jobs WHERE story_id = $1 AND queue = $2 AND status IN ('queued', 'active') LIMIT 1`,
      [storyId, QUEUE_BACKFILL],
    );
    if (rows.length > 0) {
      throw new ApiError(409, 'BACKFILL_ALREADY_QUEUED', 'A backfill of this story is already queued or running');
    }
    await createIngestJob(jobId, { filename: `backfill: ${title}`, queue: QUEUE_BACKFILL, storyId }, client);
  });
