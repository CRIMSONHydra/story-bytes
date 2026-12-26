/**
 * Database service: CRUD for stories, chapters, summaries, progress, traces and assets.
 * Search queries live in ./retrieval.
 */

import { pool } from '../db/pool';

export const getAllStories = async () => {
  const result = await pool.query('SELECT * FROM stories ORDER BY created_at DESC');
  return result.rows;
};

/**
 * Get all stories in the same series, ordered by title (for cross-volume search).
 * Returns story_ids that share the same series_title.
 */
export const getStoriesInSeries = async (storyId: string): Promise<{ story_id: string; title: string }[]> => {
  const result = await pool.query(
    `SELECT s2.story_id, s2.title
     FROM stories s1
     JOIN stories s2 ON s2.series_title = s1.series_title
     WHERE s1.story_id = $1
     ORDER BY s2.title ASC`,
    [storyId]
  );
  return result.rows;
};

export const getStoryById = async (storyId: string) => {
  const result = await pool.query('SELECT * FROM stories WHERE story_id = $1', [storyId]);
  return result.rows[0];
};

export const getChaptersByStoryId = async (storyId: string) => {
  const result = await pool.query(
    `SELECT chapter_id, story_id, chapter_order, title
     FROM chapters
     WHERE story_id = $1 AND is_front_matter = false
     ORDER BY chapter_order ASC`,
    [storyId]
  );
  return result.rows;
};

export const getChapterById = async (chapterId: string) => {
  const chapterResult = await pool.query('SELECT * FROM chapters WHERE chapter_id = $1', [chapterId]);
  if (chapterResult.rows.length === 0) return null;

  const chapter = chapterResult.rows[0];

  const blocksResult = await pool.query(
    'SELECT * FROM chapter_blocks WHERE chapter_id = $1 ORDER BY block_index ASC',
    [chapterId]
  );

  return { ...chapter, blocks: blocksResult.rows };
};

/**
 * Get all volumes in a series with their filtered chapter lists (for spoiler selector).
 */
export const getSeriesChapters = async (storyId: string) => {
  const seriesStories = await getStoriesInSeries(storyId);
  const result = [];

  for (const story of seriesStories) {
    const chapters = await getChaptersByStoryId(story.story_id);
    result.push({
      story_id: story.story_id,
      story_title: story.title,
      chapters: chapters.map((c: { chapter_order: number; title: string }) => ({
        chapter_order: c.chapter_order,
        title: c.title,
      })),
    });
  }

  return result;
};

/**
 * Phase 4: Get or create a cached chapter summary.
 */
export const getCachedSummary = async (
  storyId: string,
  upToChapter: number,
  model: string
): Promise<string | null> => {
  const result = await pool.query(
    'SELECT summary_text FROM chapter_summaries WHERE story_id = $1 AND up_to_chapter = $2 AND model = $3',
    [storyId, upToChapter, model]
  );
  return result.rows[0]?.summary_text ?? null;
};

export const saveSummary = async (
  storyId: string,
  upToChapter: number,
  summaryText: string,
  model: string
): Promise<void> => {
  await pool.query(
    `INSERT INTO chapter_summaries (story_id, up_to_chapter, summary_text, model)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (story_id, up_to_chapter, model) DO UPDATE SET summary_text = EXCLUDED.summary_text, created_at = NOW()`,
    [storyId, upToChapter, summaryText, model]
  );
};

export const getChapterTexts = async (
  storyId: string,
  upToChapter: number
): Promise<{ chapter_order: number; title: string; aggregated_text: string }[]> => {
  const result = await pool.query(
    `SELECT chapter_order, title, aggregated_text
     FROM chapters
     WHERE story_id = $1 AND chapter_order <= $2 AND is_front_matter = false
     ORDER BY chapter_order`,
    [storyId, upToChapter]
  );
  return result.rows;
};

/**
 * Phase 5: Reading progress
 */
export const getReadingProgress = async (userId: string, storyId: string): Promise<{ lastChapterOrder: number; lastChapterTitle: string } | null> => {
  const result = await pool.query(
    `SELECT rp.last_chapter_order, c.title
     FROM reading_progress rp
     LEFT JOIN chapters c ON c.story_id = rp.story_id AND c.chapter_order = rp.last_chapter_order
     WHERE rp.user_id = $1 AND rp.story_id = $2`,
    [userId, storyId]
  );
  if (!result.rows[0]) return null;
  return {
    lastChapterOrder: result.rows[0].last_chapter_order,
    lastChapterTitle: result.rows[0].title ?? '',
  };
};

export const upsertReadingProgress = async (userId: string, storyId: string, chapterOrder: number): Promise<void> => {
  await pool.query(
    `INSERT INTO reading_progress (user_id, story_id, last_chapter_order, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (user_id, story_id) DO UPDATE
       SET last_chapter_order = GREATEST(reading_progress.last_chapter_order, EXCLUDED.last_chapter_order),
           updated_at = NOW()`,
    [userId, storyId, chapterOrder]
  );
};

/**
 * M9: persist a RAG trace (fire-and-forget from the pipeline; never throws to the caller's flow).
 */
export interface RagTrace {
  traceId: string;
  storyId: string | null;
  mode: string;
  boundaryChapter: number | null;
  query: string;
  answer: string;
  confidence: string;
  sourceCount: number;
  insufficientContext: boolean;
}

export const saveRagTrace = async (t: RagTrace): Promise<void> => {
  await pool.query(
    `INSERT INTO rag_traces
       (trace_id, story_id, mode, boundary_chapter, query, answer, confidence, source_count, insufficient_context)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (trace_id) DO NOTHING`,
    [t.traceId, t.storyId, t.mode, t.boundaryChapter, t.query, t.answer, t.confidence, t.sourceCount, t.insufficientContext],
  );
};

export const getRagTrace = async (traceId: string) => {
  const result = await pool.query('SELECT * FROM rag_traces WHERE trace_id = $1', [traceId]);
  return result.rows[0] ?? null;
};

/**
 * Get asset binary data or storage info for serving images.
 */
export const getAssetById = async (assetId: string) => {
  const result = await pool.query(
    'SELECT asset_id, href, media_type, binary_data, storage_url FROM assets WHERE asset_id = $1',
    [assetId]
  );
  return result.rows[0] ?? null;
};
