import { rm } from 'fs/promises';
import { join } from 'path';

import { pool } from '../db/pool';
import { ownedBy } from './libraryScope';
import { logger } from './logger';
import { getDataDir } from './paths';
import { discardPending } from './pendingUploads';
import { clearSeriesLinks, lockSeries } from './seriesLinks';
import { assertStoriesIdle } from './storyBusy';
import { SERIES_ORDER_SQL } from './spoilerScope';
import { withStoryLock } from './storyLock';

export interface AdminStory {
  story_id: string;
  title: string;
  authors: string[];
  content_type: string;
  series_title: string | null;
  volume_number: number | null;
  created_at: string;
  chapter_count: number;
  block_count: number;
  embedding_count: number;
  asset_count: number;
}

export const getAdminStories = async (): Promise<AdminStory[]> => {
  const own = ownedBy('s.account_id', 1);
  const result = await pool.query(`
    SELECT
      s.story_id, s.title, s.authors, s.content_type, s.series_title, s.volume_number, s.created_at,
      (SELECT COUNT(*) FROM chapters WHERE story_id = s.story_id)::int AS chapter_count,
      (SELECT COUNT(*) FROM chapter_blocks cb
       JOIN chapters c ON cb.chapter_id = c.chapter_id
       WHERE c.story_id = s.story_id)::int AS block_count,
      (SELECT COUNT(*) FROM block_embeddings be
       JOIN chapter_blocks cb ON be.block_id = cb.block_id
       JOIN chapters c ON cb.chapter_id = c.chapter_id
       WHERE c.story_id = s.story_id)::int AS embedding_count,
      (SELECT COUNT(*) FROM assets WHERE story_id = s.story_id)::int AS asset_count
    FROM stories s
    WHERE TRUE${own.sql}
    ORDER BY s.created_at DESC
  `, own.params);
  return result.rows;
};

/** The row is gone either way, so a folder that will not delete is only logged. */
const discard = (what: string, removal: Promise<void>) =>
  removal.catch((err: unknown) => logger.warn({ err }, `Could not remove ${what} of a deleted story`));

/**
 * Delete a story with its files. Refused (STORY_BUSY) while a job is running for it. A confirmed
 * upload that can only load into this story is cancelled with it.
 */
export const deleteStory = async (storyId: string): Promise<boolean> => {
  const deleted = await withStoryLock(storyId, async (client, exists) => {
    if (!exists) return null;
    await assertStoriesIdle(client, [storyId]);
    await client.query(
      `UPDATE ingest_jobs SET status = 'cancelled', error = 'story deleted', updated_at = NOW()
       WHERE status = 'awaiting_confirmation'
         AND (story_id = $1::uuid
              OR ((suggestion->>'resumeOnly')::boolean AND (suggestion->'target'->>'storyId')::uuid = $1::uuid))`,
      [storyId],
    );
    // Before the delete: the foreign key then clears story_id.
    const jobs = await client.query<{ job_id: string }>(
      `SELECT job_id FROM ingest_jobs
       WHERE story_id = $1::uuid
          OR (status = 'cancelled' AND (suggestion->'target'->>'storyId')::uuid = $1::uuid)`,
      [storyId],
    );
    const { rows } = await client.query<{ story_id: string }>(
      'DELETE FROM stories WHERE story_id = $1 RETURNING story_id', [storyId],
    );
    // The id as stored, which is how the folder is named.
    return { id: rows[0].story_id, jobIds: jobs.rows.map((r) => r.job_id) };
  });
  if (!deleted) return false;

  await Promise.all([
    discard('images', rm(join(getDataDir(), 'stories', deleted.id), { recursive: true, force: true })),
    ...deleted.jobIds.map((jobId) => discard('pending uploads', discardPending(jobId))),
  ]);
  return true;
};

export const getSeriesTitleForStory = async (storyId: string): Promise<string | null> => {
  const result = await pool.query('SELECT series_title FROM stories WHERE story_id = $1', [storyId]);
  return result.rows[0]?.series_title ?? null;
};

export interface SeriesInfo {
  series_title: string;
  story_count: number;
  first_story_id: string;
}

export const getDistinctSeries = async (): Promise<SeriesInfo[]> => {
  const own = ownedBy('account_id', 1);
  const result = await pool.query(`
    SELECT
      series_title,
      COUNT(*)::int AS story_count,
      (ARRAY_AGG(story_id ORDER BY ${SERIES_ORDER_SQL}))[1] AS first_story_id
    FROM stories
    WHERE series_title IS NOT NULL${own.sql}
    GROUP BY series_title
    ORDER BY series_title ASC
  `, own.params);
  return result.rows;
};

export const getStoryIdsBySeriesTitle = async (seriesTitle: string): Promise<string[]> => {
  const own = ownedBy('account_id', 2);
  const result = await pool.query(
    `SELECT story_id FROM stories WHERE series_title = $1${own.sql} ORDER BY ${SERIES_ORDER_SQL}`,
    [seriesTitle, ...own.params]
  );
  return result.rows.map((r: { story_id: string }) => r.story_id);
};

export interface StorySeriesPatch {
  seriesTitle?: string | null;
  volumeNumber?: number | null;
}

export interface StorySeries {
  story_id: string;
  title: string;
  series_title: string | null;
  volume_number: number | null;
}

export interface StorySeriesUpdate extends StorySeries {
  /** Identity links across volumes were dropped or may now be found: relink the series. */
  needsRelink: boolean;
}

/**
 * Set a story's series and/or volume number; omitted fields are kept. Null when there is no story.
 * A real change drops the identity links of the series it leaves and of the one it joins, in the
 * same transaction (seriesLinks.ts).
 */
export const updateStorySeries = async (
  storyId: string,
  patch: StorySeriesPatch,
): Promise<StorySeriesUpdate | null> =>
  withStoryLock(storyId, async (client, exists) => {
    if (!exists) return null;
    const before = (await client.query<StorySeries>(
      'SELECT story_id, title, series_title, volume_number FROM stories WHERE story_id = $1', [storyId],
    )).rows[0];
    const after: StorySeries = {
      ...before,
      ...(patch.seriesTitle === undefined ? {} : { series_title: patch.seriesTitle }),
      ...(patch.volumeNumber === undefined ? {} : { volume_number: patch.volumeNumber }),
    };
    if (after.series_title === before.series_title && after.volume_number === before.volume_number) {
      return { ...after, needsRelink: false };
    }
    // Every story whose "what came before" this changes must be idle, and no relink may be running.
    const titles = [before.series_title, after.series_title].filter((t): t is string => t !== null);
    await lockSeries(client, storyId, titles);
    const own = ownedBy('account_id', 2);
    const members = await client.query<{ story_id: string }>(
      `SELECT story_id FROM stories WHERE series_title = ANY($1::text[])${own.sql}`, [titles, ...own.params],
    );
    await assertStoriesIdle(client, [storyId, ...members.rows.map((r) => r.story_id)]);
    const left = await clearSeriesLinks(client, storyId);
    await client.query(
      'UPDATE stories SET series_title = $2, volume_number = $3 WHERE story_id = $1',
      [storyId, after.series_title, after.volume_number],
    );
    const joined = await clearSeriesLinks(client, storyId);
    return { ...after, needsRelink: left || joined };
  });
