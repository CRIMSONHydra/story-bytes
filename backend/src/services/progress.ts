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
  /** Title of the current chapter; null when there is none to name. */
  currentChapterTitle: string | null;
  /** @deprecated Same as furthestChapterOrder. */
  lastChapterOrder: number | null;
  /** Title of the furthest chapter; null when that number names no chapter. */
  lastChapterTitle: string | null;
  /** ISO time of the last write by the reader; null when there is no progress. */
  updatedAt: string | null;
}

/** Exactly one of: the reader opened a chapter, or set how far they have read. */
export type PositionUpdate = { chapterOrder: number } | { furthestChapterOrder: number };

const NO_POSITION: ReadingPosition = {
  currentChapterOrder: null,
  furthestChapterOrder: null,
  currentChapterTitle: null,
  lastChapterOrder: null,
  lastChapterTitle: null,
  updatedAt: null,
};

interface PositionRow {
  current_chapter_order: number | null;
  /** null only when there is no progress row. */
  last_chapter_order: number | null;
  title: string | null;
  /** The readable chapter at, or else nearest before, the stored current position. */
  current_order: number | null;
  current_title: string | null;
  updated_at: Date | null;
}

/**
 * null if the story does not exist. A current position whose chapter is gone (deletion leaves a
 * numbering gap) is answered with the chapter before it; the stored number is left as it is.
 */
export const getReadingPosition = async (userId: string, storyId: string): Promise<ReadingPosition | null> => {
  const { rows } = await pool.query<PositionRow>(
    `SELECT rp.current_chapter_order, rp.last_chapter_order, rp.updated_at, c.title,
            cur.chapter_order AS current_order, cur.title AS current_title
     FROM stories s
     LEFT JOIN reading_progress rp ON rp.story_id = s.story_id AND rp.user_id = $1
     LEFT JOIN chapters c ON c.story_id = s.story_id AND c.chapter_order = rp.last_chapter_order
     LEFT JOIN LATERAL (
       SELECT chapter_order, title FROM chapters
       WHERE story_id = s.story_id AND is_front_matter = false AND chapter_order <= rp.current_chapter_order
       ORDER BY chapter_order DESC LIMIT 1
     ) cur ON true
     WHERE s.story_id = $2`,
    [userId, storyId],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.last_chapter_order === null) return NO_POSITION;
  return {
    currentChapterOrder: row.current_order ?? row.current_chapter_order,
    furthestChapterOrder: row.last_chapter_order,
    currentChapterTitle: row.current_title,
    lastChapterOrder: row.last_chapter_order,
    lastChapterTitle: row.title,
    updatedAt: row.updated_at?.toISOString() ?? null,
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
