/**
 * Database service: CRUD for stories, chapters, summaries, progress, traces and assets.
 * Search queries live in ./retrieval.
 */

import { pool } from '../db/pool';
import { ownedBy } from './libraryScope';
import { listSeriesVolumes } from './spoilerScope';

export const getAllStories = async () => {
  const own = ownedBy('account_id', 1);
  const result = await pool.query(`SELECT * FROM stories WHERE TRUE${own.sql} ORDER BY created_at DESC`, own.params);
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
  const volumes = await listSeriesVolumes(storyId);
  const result = [];

  for (const volume of volumes) {
    const chapters = await getChaptersByStoryId(volume.storyId);
    result.push({
      story_id: volume.storyId,
      story_title: volume.title,
      volume_number: volume.volumeNumber,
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
  // Traces carry questions and answers, so they are as private as the story.
  const own = ownedBy('account_id', 2);
  const inLibrary = own.sql && ` AND story_id IN (SELECT story_id FROM stories WHERE TRUE${own.sql})`;
  const result = await pool.query(
    `SELECT * FROM rag_traces WHERE trace_id = $1${inLibrary}`, [traceId, ...own.params],
  );
  return result.rows[0] ?? null;
};

/**
 * Get asset binary data or storage info for serving images.
 */
export const getAssetById = async (assetId: string) => {
  const result = await pool.query(
    'SELECT asset_id, story_id, href, media_type, binary_data, storage_url FROM assets WHERE asset_id = $1',
    [assetId]
  );
  return result.rows[0] ?? null;
};
