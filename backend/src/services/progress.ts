/**
 * Reading position, kept twice per reader and story: `current` follows the reader and may go back;
 * `furthest` (column `last_chapter_order`) is the furthest chapter read and the default spoiler
 * boundary (see spoilerScope). Every write keeps current <= furthest.
 */

import { pool } from '../db/pool';

export interface ReadingPosition {
  /** null: no progress recorded. -1: nothing read. */
  currentChapterOrder: number | null;
  furthestChapterOrder: number | null;
  /** @deprecated Same as furthestChapterOrder. */
  lastChapterOrder: number | null;
  /** Title of the furthest chapter; null when that number names no chapter. */
  lastChapterTitle: string | null;
}

/** Exactly one of: the reader opened a chapter, or set how far they have read. */
export type PositionUpdate = { chapterOrder: number } | { furthestChapterOrder: number };

const NO_POSITION: ReadingPosition = {
  currentChapterOrder: null,
  furthestChapterOrder: null,
  lastChapterOrder: null,
  lastChapterTitle: null,
};

export const getReadingPosition = async (userId: string, storyId: string): Promise<ReadingPosition> => {
  const { rows } = await pool.query<{
    current_chapter_order: number | null;
    last_chapter_order: number;
    title: string | null;
  }>(
    `SELECT rp.current_chapter_order, rp.last_chapter_order, c.title
     FROM reading_progress rp
     LEFT JOIN chapters c ON c.story_id = rp.story_id AND c.chapter_order = rp.last_chapter_order
     WHERE rp.user_id = $1 AND rp.story_id = $2`,
    [userId, storyId],
  );
  const row = rows[0];
  if (!row) return NO_POSITION;
  return {
    currentChapterOrder: row.current_chapter_order,
    furthestChapterOrder: row.last_chapter_order,
    lastChapterOrder: row.last_chapter_order,
    lastChapterTitle: row.title,
  };
};

/**
 * Upsert one row for an existing story, the value capped at its last chapter that is not front
 * matter (-1 if it has none). $1 user, $2 story, $3 requested number.
 */
const upsert = (onConflict: string): string => `
  INSERT INTO reading_progress (user_id, story_id, current_chapter_order, last_chapter_order, updated_at)
  SELECT $1, s.story_id, capped.n, capped.n, NOW()
  FROM stories s,
  LATERAL (SELECT LEAST($3::numeric, COALESCE(MAX(chapter_order), -1))::int AS n
           FROM chapters WHERE story_id = s.story_id AND is_front_matter = false) capped
  WHERE s.story_id = $2
  ON CONFLICT (user_id, story_id) DO UPDATE SET ${onConflict}, updated_at = NOW()`;

/** Opening a chapter moves current there and only ever raises furthest. */
const OPEN_CHAPTER = upsert(`
  current_chapter_order = EXCLUDED.current_chapter_order,
  last_chapter_order = GREATEST(reading_progress.last_chapter_order, EXCLUDED.last_chapter_order)`);

/** Setting furthest may lower it, and then takes current down with it. */
const SET_FURTHEST = upsert(`
  last_chapter_order = EXCLUDED.last_chapter_order,
  current_chapter_order = LEAST(reading_progress.current_chapter_order, EXCLUDED.last_chapter_order)`);

/** The stored position after the update, or null if the story does not exist. */
export const updateReadingPosition = async (
  userId: string,
  storyId: string,
  update: PositionUpdate,
): Promise<ReadingPosition | null> => {
  const [sql, value] = 'chapterOrder' in update
    ? [OPEN_CHAPTER, update.chapterOrder]
    : [SET_FURTHEST, update.furthestChapterOrder];
  const { rowCount } = await pool.query(sql, [userId, storyId, value]);
  return rowCount ? getReadingPosition(userId, storyId) : null;
};
