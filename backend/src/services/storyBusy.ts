/**
 * A running job holds chapter numbers it read minutes or hours ago, too long to hold a row lock. So
 * anything that renumbers chapters or changes reading order is refused while one is pending.
 */

import type { PoolClient } from 'pg';

import { ApiError } from '../middleware/errors';

export const assertStoriesIdle = async (client: PoolClient, storyIds: string[]): Promise<void> => {
  const { rows } = await client.query(
    `SELECT 1 FROM ingest_jobs WHERE story_id = ANY($1::uuid[]) AND status IN ('queued', 'active') LIMIT 1`,
    [storyIds],
  );
  if (rows.length > 0) {
    throw new ApiError(409, 'STORY_BUSY', 'A job is still running for this story; try again when it has finished');
  }
};
