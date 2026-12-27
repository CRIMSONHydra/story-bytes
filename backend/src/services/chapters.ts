/**
 * Chapter management (M13): list / rename / front-matter toggle / delete / reorder. Anything that
 * renumbers or removes a chapter takes its chapter-numbered derived data with it (chapterRemap).
 * Paste-append lives in chapterAppend.
 */

import { pool } from '../db/pool';
import {
  anchorAssets, deleteChapterDerived, invalidateSummaries, purgeChapterDerived, remapChapterOrders,
} from './chapterRemap';
import { isColorInsert } from './colorInserts';
import { assertStoriesIdle } from './storyBusy';
import { withStoryLock } from './storyLock';

export interface AdminChapter {
  chapterId: string;
  order: number;
  title: string | null;
  isFrontMatter: boolean;
  blockCount: number;
}

/** All chapters (incl. front-matter) with block counts, for the management UI. */
export const listChaptersForAdmin = async (storyId: string): Promise<AdminChapter[]> => {
  const { rows } = await pool.query<{
    chapter_id: string; chapter_order: number; title: string | null;
    is_front_matter: boolean; block_count: string;
  }>(
    `SELECT c.chapter_id, c.chapter_order, c.title, c.is_front_matter,
            COUNT(b.block_id) AS block_count
     FROM chapters c LEFT JOIN chapter_blocks b ON b.chapter_id = c.chapter_id
     WHERE c.story_id = $1
     GROUP BY c.chapter_id ORDER BY c.chapter_order`,
    [storyId],
  );
  return rows.map((r) => ({
    chapterId: r.chapter_id, order: r.chapter_order, title: r.title,
    isFrontMatter: r.is_front_matter, blockCount: Number(r.block_count),
  }));
};

const storyIdOf = async (chapterId: string): Promise<string | null> => {
  const { rows } = await pool.query<{ story_id: string }>(
    'SELECT story_id FROM chapters WHERE chapter_id = $1',
    [chapterId],
  );
  return rows[0]?.story_id ?? null;
};

export const updateChapter = async (
  chapterId: string,
  fields: { title?: string; isFrontMatter?: boolean },
): Promise<AdminChapter | null> => {
  const storyId = await storyIdOf(chapterId);
  if (!storyId) return null;
  await withStoryLock(storyId, async (client) => {
    const { rows } = await client.query<{ is_front_matter: boolean; chapter_order: number; title: string | null }>(
      'SELECT is_front_matter, chapter_order, title FROM chapters WHERE chapter_id = $1 FOR UPDATE',
      [chapterId],
    );
    if (!rows[0]) return;
    const toggled = fields.isFrontMatter !== undefined && fields.isFrontMatter !== rows[0].is_front_matter;
    // The title of a front-matter chapter decides whether its images are a colour insert's.
    const reclassified = rows[0].is_front_matter && fields.title !== undefined
      && isColorInsert(fields.title) !== isColorInsert(rows[0].title);
    if (toggled || reclassified) await assertStoriesIdle(client, [storyId]);
    await client.query(
      `UPDATE chapters
       SET title = COALESCE($2, title),
           is_front_matter = COALESCE($3, is_front_matter),
           updated_at = NOW()
       WHERE chapter_id = $1`,
      [chapterId, fields.title ?? null, fields.isFrontMatter ?? null],
    );
    if (toggled) {
      // A front-matter chapter is not story content, so nothing extracted from it may stay visible.
      // Unflagging needs nothing: the next backfill extracts it again.
      if (fields.isFrontMatter) await purgeChapterDerived(client, storyId, rows[0].chapter_order);
      await invalidateSummaries(client, storyId);
    }
    if (toggled || reclassified) await anchorAssets(client, storyId);
  });
  const list = await listChaptersForAdmin(storyId);
  return list.find((c) => c.chapterId === chapterId) ?? null;
};

/** Delete a chapter; returns how many annotations were attached (for a confirm prompt) or null. */
export const deleteChapterWithCount = async (
  chapterId: string,
): Promise<{ annotationCount: number } | null> => {
  const storyId = await storyIdOf(chapterId);
  if (!storyId) return null;
  return withStoryLock(storyId, async (client) => {
    await assertStoriesIdle(client, [storyId]);
    const counted = await client.query<{ annotation_count: string }>(
      'SELECT COUNT(*) AS annotation_count FROM annotations WHERE chapter_id = $1',
      [chapterId],
    );
    const { rows } = await client.query<{ chapter_order: number }>(
      'DELETE FROM chapters WHERE chapter_id = $1 RETURNING chapter_order',
      [chapterId],
    );
    if (!rows[0]) return null;
    await deleteChapterDerived(client, storyId, rows[0].chapter_order);
    return { annotationCount: Number(counted.rows[0].annotation_count) };
  });
};

/**
 * Renumber the chapters to follow `orderedIds`, counting up from the story's current lowest number.
 * Returns false (nothing changed) unless the ids are exactly this story's chapters, each once.
 */
export const reorderChapters = async (storyId: string, orderedIds: string[]): Promise<boolean> =>
  withStoryLock(storyId, async (client) => {
    await assertStoriesIdle(client, [storyId]);
    const { rows } = await client.query<{ chapter_id: string; chapter_order: number }>(
      'SELECT chapter_id, chapter_order FROM chapters WHERE story_id = $1 ORDER BY chapter_order',
      [storyId],
    );
    const oldOrders = new Map(rows.map((r) => [r.chapter_id, r.chapter_order]));
    const mapping = new Map<number, number>();
    orderedIds.forEach((id, index) => {
      const old = oldOrders.get(id);
      if (old !== undefined) mapping.set(old, rows[0].chapter_order + index);
    });
    if (orderedIds.length !== rows.length || mapping.size !== rows.length) return false;
    if ([...mapping].every(([from, to]) => from === to)) return true;

    // Park at out-of-range numbers first so no two rows collide on (story_id, chapter_order).
    await client.query(
      `UPDATE chapters SET chapter_order = -1000000 - chapter_order WHERE story_id = $1`,
      [storyId],
    );
    for (const [index, id] of orderedIds.entries()) {
      await client.query(
        'UPDATE chapters SET chapter_order = $1, updated_at = NOW() WHERE chapter_id = $2',
        [rows[0].chapter_order + index, id],
      );
    }
    await remapChapterOrders(client, storyId, mapping);
    return true;
  });
