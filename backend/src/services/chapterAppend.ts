/**
 * Paste-append: the chapter and its blocks are committed at once; embedding happens in a background
 * job. A retried request (same story and text) finds the chapter it already made.
 */

import { createHash, randomUUID } from 'crypto';
import type { PoolClient } from 'pg';

import { pool } from '../db/pool';
import { EMBEDDING_MODEL_ID, EMBEDDING_DIMENSIONS } from '../config/models';
import { generateEmbedding, EMBEDDING_MODEL_TAG } from './llm';
import { costFor } from './pricing';
import { embeddingInput, MIN_SUBSTANTIAL_CHARS, splitIntoChunks } from './chunk';
import { anchorAssets, invalidateSummaries } from './chapterRemap';
import { assertStoriesIdle } from './storyBusy';
import { withStoryLock } from './storyLock';
import { QUEUE_EMBED_CHAPTER } from '../jobs/types';

const isEmbeddable = (chunk: string): boolean => chunk.trim().length > MIN_SUBSTANTIAL_CHARS;

export interface AppendResult {
  chapterId: string;
  order: number;
  blocks: number;
  /** The embedding job; poll GET /api/jobs/:jobId. */
  jobId: string;
  /** False when there is nothing left to embed. */
  needsEmbedding: boolean;
}

/** Blocks of a chapter that still lack a vector under the current model. */
const pendingBlocks = async (
  db: Pick<PoolClient, 'query'>,
  chapterId: string,
): Promise<{ blockId: string; input: string }[]> => {
  const { rows } = await db.query<{ block_id: string; text_content: string; previous: string | null }>(
    `SELECT b.block_id, b.text_content,
            (SELECT p.text_content FROM chapter_blocks p WHERE p.chapter_id = b.chapter_id
               AND p.block_index = b.block_index - 1 AND p.block_type = 'text') AS previous
     FROM chapter_blocks b
     WHERE b.chapter_id = $1 AND b.block_type = 'text'
       AND NOT EXISTS (SELECT 1 FROM block_embeddings e WHERE e.block_id = b.block_id AND e.model = $2)
     ORDER BY b.block_index`,
    [chapterId, EMBEDDING_MODEL_TAG],
  );
  return rows
    .filter((r) => isEmbeddable(r.text_content))
    .map((r) => ({ blockId: r.block_id, input: embeddingInput(r.previous, r.text_content) }));
};

const createEmbedJob = async (
  client: PoolClient,
  storyId: string,
  chapterId: string,
  title: string,
): Promise<string> => {
  const jobId = randomUUID();
  await client.query(
    `INSERT INTO ingest_jobs (job_id, filename, status, story_id, queue, account_id)
     SELECT $1, $2, 'queued', story_id, $4, account_id FROM stories WHERE story_id = $3`,
    [jobId, title, storyId, QUEUE_EMBED_CHAPTER],
  );
  await client.query(
    `UPDATE chapters SET metadata = metadata || jsonb_build_object('appendJobId', $2::text)
     WHERE chapter_id = $1`,
    [chapterId, jobId],
  );
  return jobId;
};

/** The chapter an earlier identical request made, with a job that can still embed it. */
const findAppended = async (
  client: PoolClient,
  storyId: string,
  key: string,
): Promise<AppendResult | null> => {
  const { rows } = await client.query<{
    chapter_id: string; chapter_order: number; title: string; job_id: string;
    status: string | null; blocks: number;
  }>(
    `SELECT c.chapter_id, c.chapter_order, c.title, c.metadata->>'appendJobId' AS job_id, j.status,
            (SELECT COUNT(*)::int FROM chapter_blocks b WHERE b.chapter_id = c.chapter_id) AS blocks
     FROM chapters c LEFT JOIN ingest_jobs j ON j.job_id = c.metadata->>'appendJobId'
     WHERE c.story_id = $1 AND c.metadata->>'appendKey' = $2`,
    [storyId, key],
  );
  const found = rows[0];
  if (!found) return null;

  const needsEmbedding = (await pendingBlocks(client, found.chapter_id)).length > 0;
  const dead = found.status === null || found.status === 'failed' || found.status === 'cancelled';
  const jobId = needsEmbedding && dead
    ? await createEmbedJob(client, storyId, found.chapter_id, found.title)
    : found.job_id;
  return {
    chapterId: found.chapter_id, order: found.chapter_order, blocks: found.blocks, jobId, needsEmbedding,
  };
};

const insertChapter = async (
  client: PoolClient,
  storyId: string,
  chapter: { title: string; text: string; isFrontMatter: boolean; key: string },
): Promise<AppendResult> => {
  const { title, text, isFrontMatter, key } = chapter;
  const contentHash = createHash('sha256').update(`${title}\n${text}`).digest('hex');
  // origin=append tells a later re-ingest of the source file to leave this chapter alone.
  const { rows } = await client.query<{ chapter_id: string; chapter_order: number }>(
    `INSERT INTO chapters (story_id, chapter_order, title, aggregated_text, content_hash, is_front_matter,
                           metadata)
     VALUES ($1, (SELECT COALESCE(MAX(chapter_order), 0) + 1 FROM chapters WHERE story_id = $1), $2, $3, $4, $5,
             jsonb_build_object('origin', 'append', 'appendKey', $6::text))
     RETURNING chapter_id, chapter_order`,
    [storyId, title, text, contentHash, isFrontMatter, key],
  );
  const { chapter_id: chapterId, chapter_order: order } = rows[0];

  const chunks = splitIntoChunks(text);
  for (const [index, chunk] of chunks.entries()) {
    await client.query(
      `INSERT INTO chapter_blocks (chapter_id, block_index, block_type, text_content)
       VALUES ($1, $2, 'text', $3)`,
      [chapterId, index, chunk],
    );
  }
  await invalidateSummaries(client, storyId);
  // Colour-insert images unlock at the last story chapter, which is now this one.
  await anchorAssets(client, storyId);
  const jobId = await createEmbedJob(client, storyId, chapterId, title);
  return { chapterId, order, blocks: chunks.length, jobId, needsEmbedding: chunks.some(isEmbeddable) };
};

/** Save a pasted chapter (or find the one already saved). Null for an unknown story. */
export const appendChapter = async (
  storyId: string,
  title: string,
  text: string,
  isFrontMatter = false,
): Promise<AppendResult | null> => {
  const key = createHash('sha256').update(storyId).update(text).digest('hex');
  return withStoryLock(storyId, async (client, exists) => {
    if (!exists) return null;
    // A retry of an earlier request is answered even while its own embedding job is running.
    const found = await findAppended(client, storyId, key);
    if (found) return found;
    await assertStoriesIdle(client, [storyId]);
    return insertChapter(client, storyId, { title, text, isFrontMatter, key });
  });
};

/** Embed whatever the chapter still lacks. Safe to repeat; returns how many vectors were written. */
export const embedChapterBlocks = async (chapterId: string, signal?: AbortSignal): Promise<number> => {
  const blocks = await pendingBlocks(pool, chapterId);
  for (const block of blocks) {
    signal?.throwIfAborted();
    const vector = await generateEmbedding(block.input, 'document'); // records embedding usage
    signal?.throwIfAborted(); // cancelled while the request was out: store nothing
    await pool.query(
      `INSERT INTO block_embeddings (block_id, model, dimensions, vector)
       VALUES ($1, $2, $3, $4::vector)
       ON CONFLICT (block_id, model) DO UPDATE SET vector = EXCLUDED.vector`,
      [block.blockId, EMBEDDING_MODEL_TAG, EMBEDDING_DIMENSIONS, `[${vector.join(',')}]`],
    );
  }
  return blocks.length;
};

/** Read-time cost estimate for pasting `text` (embedding only). Null for an unknown story. */
export const estimateAppendCost = async (storyId: string, text: string): Promise<{
  chunks: number; estimatedTokens: number; estimatedCostUsd: number;
} | null> => {
  const { rowCount } = await pool.query('SELECT 1 FROM stories WHERE story_id = $1', [storyId]);
  if (!rowCount) return null;
  const all = splitIntoChunks(text);
  const inputs = all.flatMap((c, i) => (isEmbeddable(c) ? [embeddingInput(all[i - 1], c)] : []));
  const estimatedTokens = inputs.reduce((sum, input) => sum + Math.ceil(input.length / 4), 0);
  return {
    chunks: inputs.length,
    estimatedTokens,
    estimatedCostUsd: Number(costFor(EMBEDDING_MODEL_ID, estimatedTokens, 0).toFixed(6)),
  };
};
