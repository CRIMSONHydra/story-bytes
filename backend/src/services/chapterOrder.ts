import { pool } from '../db/pool';

/** The order the loader will give an appended chapter (it decides again under its own lock). */
export const nextChapterOrder = async (storyId: string): Promise<number> => {
  const { rows } = await pool.query<{ next: number }>(
    'SELECT COALESCE(MAX(chapter_order), 0) + 1 AS next FROM chapters WHERE story_id = $1',
    [storyId],
  );
  return rows[0].next;
};
