/**
 * Retrieval queries for RAG: vector (pgvector), keyword (full text) and image search.
 *
 * Every function THROWS on database failure — an empty result must mean "nothing matched", never
 * "retrieval is broken". Front-matter chapters are excluded from all of them.
 */

import type { PoolClient, QueryResultRow } from 'pg';

import { pool } from '../db/pool';
import { EMBEDDING_MODEL_TAG } from './llm';
import { logger } from './logger';
import type { SpoilerScope } from './spoilerScope';

/** A text block with its similarity (vector) or rank (keyword) score. */
export interface SimilarBlock {
  block_id: string;
  text_content: string;
  similarity: number;
  chapter_order: number;
  title: string;
  /** The volume the block is in. */
  story_id: string;
  /** Set only for cross-volume searches. */
  story_title?: string | null;
}

export interface ExternalKnowledge {
  knowledge_id: string;
  content: string;
  source_url: string;
  knowledge_type: 'fact' | 'theory' | 'speculation';
  similarity: number;
}

export interface RelevantImage {
  asset_id: string;
  href: string;
  visual_description: string;
  enriched_metadata: Record<string, unknown>;
  similarity: number;
  chapter_order: number;
}

export interface ChapterImage {
  image_src: string;
  chapter_order: number;
  title: string;
  story_id: string;
}

const toVector = (embedding: number[]): string => `[${embedding.join(',')}]`;

/**
 * Run one vector query in its own transaction so the HNSW settings stay local to it. Iterative scan
 * keeps walking the index when the WHERE clause filters out the nearest neighbours, instead of
 * returning fewer rows than asked for.
 */
const vectorQuery = async <T extends QueryResultRow>(sql: string, params: unknown[]): Promise<T[]> => {
  const client: PoolClient = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL hnsw.iterative_scan = 'relaxed_order'");
    await client.query('SET LOCAL hnsw.ef_search = 100');
    const result = await client.query<T>(sql, params);
    await client.query('COMMIT');
    return result.rows;
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError: unknown) => {
      broken = true;
      logger.warn({ err: rollbackError }, 'Rollback of a vector query failed; discarding the connection');
    });
    throw error;
  } finally {
    client.release(broken);
  }
};

/**
 * Nearest text blocks by cosine distance. With a story, results are that story up to
 * `currentChapter` plus `priorVolumeIds` in full.
 */
export const findSimilarBlocks = async (
  embedding: number[],
  storyId?: string,
  currentChapter?: number,
  limit = 5,
  priorVolumeIds: string[] = [],
): Promise<SimilarBlock[]> =>
  // relaxed_order may return rows slightly out of order, hence the outer re-sort.
  vectorQuery<SimilarBlock>(
    `WITH nearest AS MATERIALIZED (
       SELECT cb.block_id, cb.text_content, c.chapter_order, c.title, c.story_id,
              CASE WHEN cardinality($5::uuid[]) > 0 THEN s.title END AS story_title,
              be.vector <=> $1 AS distance
       FROM block_embeddings be
       JOIN chapter_blocks cb ON be.block_id = cb.block_id
       JOIN chapters c ON cb.chapter_id = c.chapter_id
       JOIN stories s ON c.story_id = s.story_id
       WHERE be.model = $6
         AND c.is_front_matter = false
         AND (
           c.story_id = ANY($5::uuid[])
           OR (($2::uuid IS NULL OR c.story_id = $2) AND ($3::int IS NULL OR c.chapter_order <= $3))
         )
       ORDER BY distance
       LIMIT $4
     )
     SELECT block_id, text_content, chapter_order, title, story_id, story_title, 1 - distance AS similarity
     FROM nearest
     ORDER BY distance + 0`,
    [toVector(embedding), storyId ?? null, currentChapter ?? null, limit, priorVolumeIds, EMBEDDING_MODEL_TAG],
  );

/**
 * Spoiler-safe (M18): DEFAULT-DENY. Only chunks classified with a concrete max_chapter_order at or
 * below the reader's boundary are eligible; NULL (unclassified/unsafe) chunks are NEVER returned.
 */
export const findSimilarExternalKnowledge = async (
  embedding: number[],
  storyId: string,
  boundary: number,
  limit = 3,
): Promise<ExternalKnowledge[]> =>
  vectorQuery<ExternalKnowledge>(
    `WITH nearest AS MATERIALIZED (
       SELECT ek.knowledge_id, ek.content, ek.source_url, ek.knowledge_type,
              ke.vector <=> $1 AS distance
       FROM knowledge_embeddings ke
       JOIN external_knowledge ek ON ke.knowledge_id = ek.knowledge_id
       WHERE ke.model = $5
         AND ek.story_id = $2
         AND ek.max_chapter_order IS NOT NULL
         AND ek.max_chapter_order <= $3
       ORDER BY distance
       LIMIT $4
     )
     SELECT knowledge_id, content, source_url, knowledge_type, 1 - distance AS similarity
     FROM nearest
     ORDER BY distance + 0`,
    [toVector(embedding), storyId, boundary, limit, EMBEDDING_MODEL_TAG],
  );

/**
 * Images nearest to the query. An asset is eligible only when it has an anchoring chapter: within the
 * boundary for the current volume, any for prior volumes. Blocks are joined within the asset's own
 * story, because content-hash hrefs repeat across stories; for the same reason one href is returned
 * once, from its nearest asset (the current volume's on a tie).
 */
export const findRelevantImages = async (
  embedding: number[],
  scope: SpoilerScope,
  limit = 3,
): Promise<RelevantImage[]> =>
  vectorQuery<RelevantImage>(
    `SELECT asset_id, href, visual_description, enriched_metadata, chapter_order,
            1 - distance AS similarity
     FROM (
       SELECT DISTINCT ON (COALESCE(href, asset_id::text)) *
       FROM (
       SELECT DISTINCT ON (a.asset_id)
              a.asset_id, a.story_id, a.href, a.visual_description, a.enriched_metadata,
              COALESCE(c.chapter_order, a.first_chapter_order) AS chapter_order,
              ae.vector <=> $1 AS distance
       FROM asset_embeddings ae
       JOIN assets a ON ae.asset_id = a.asset_id
       LEFT JOIN (
         chapter_blocks cb
         JOIN chapters c ON cb.chapter_id = c.chapter_id AND c.is_front_matter = false
       ) ON cb.image_src = a.href AND c.story_id = a.story_id
       WHERE ae.model = $5
         AND a.first_chapter_order IS NOT NULL
         AND ((a.story_id = $2 AND a.first_chapter_order <= $3) OR a.story_id = ANY($6::uuid[]))
       ORDER BY a.asset_id, c.chapter_order
       ) eligible
       ORDER BY COALESCE(href, asset_id::text), distance, (story_id <> $2)
     ) by_href
     ORDER BY distance
     LIMIT $4`,
    [toVector(embedding), scope.storyId, scope.maxChapterOrder, limit, EMBEDDING_MODEL_TAG, scope.priorVolumeIds],
  );

/** A chapter a search matched, named with its volume: numbers restart in each one. */
export interface MatchedChapter {
  storyId: string;
  chapterOrder: number;
}

/**
 * Illustrations from the chapters whose text matched. Prior volumes are wholly readable; the current
 * one only up to the boundary.
 */
export const getImagesFromChapters = async (
  chapters: MatchedChapter[],
  scope: Pick<SpoilerScope, 'storyId' | 'priorVolumeIds' | 'maxChapterOrder'>,
  limit = 5,
): Promise<ChapterImage[]> => {
  if (chapters.length === 0) return [];

  const result = await pool.query<ChapterImage>(
    `SELECT DISTINCT cb.image_src, c.chapter_order, c.title, c.story_id
     FROM unnest($1::uuid[], $2::int[]) AS matched(story_id, chapter_order)
     JOIN chapters c ON c.story_id = matched.story_id AND c.chapter_order = matched.chapter_order
     JOIN chapter_blocks cb ON cb.chapter_id = c.chapter_id
     WHERE cb.block_type = 'image'
       AND cb.image_src IS NOT NULL
       AND c.is_front_matter = false
       AND ((c.story_id = $3 AND c.chapter_order <= $4) OR c.story_id = ANY($5::uuid[]))
     ORDER BY c.chapter_order, c.story_id
     LIMIT $6`,
    [
      chapters.map((c) => c.storyId), chapters.map((c) => c.chapterOrder),
      scope.storyId, scope.maxChapterOrder, scope.priorVolumeIds, limit,
    ],
  );
  return result.rows;
};

/**
 * OR the words of every term into a `to_tsquery` input ('' when there are none). Only letters and
 * digits survive, so user text cannot inject tsquery syntax. Single letters (the "s" of a
 * possessive) are dropped.
 */
export const buildOrTsQuery = (terms: string[]): string => {
  const words = terms.flatMap((term) => term.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []);
  return [...new Set(words.filter((w) => !/^\p{L}$/u.test(w)))].map((w) => `'${w}'`).join(' | ');
};

/** Full-text search matching ANY word of the query, best-ranked first. Same scoping as vectors. */
export const findBlocksByKeyword = async (
  query: string,
  storyId?: string,
  currentChapter?: number,
  limit = 5,
  priorVolumeIds: string[] = [],
): Promise<SimilarBlock[]> => {
  const tsQuery = buildOrTsQuery([query]);
  if (!tsQuery) return [];

  const result = await pool.query<SimilarBlock>(
    `SELECT cb.block_id, cb.text_content, c.chapter_order, c.title, c.story_id,
            CASE WHEN cardinality($5::uuid[]) > 0 THEN s.title END AS story_title,
            ts_rank(to_tsvector('english', COALESCE(cb.text_content, '')), to_tsquery('english', $1)) AS similarity
     FROM chapter_blocks cb
     JOIN chapters c ON cb.chapter_id = c.chapter_id
     JOIN stories s ON c.story_id = s.story_id
     WHERE to_tsvector('english', COALESCE(cb.text_content, '')) @@ to_tsquery('english', $1)
       AND c.is_front_matter = false
       AND (
         c.story_id = ANY($5::uuid[])
         OR (($2::uuid IS NULL OR c.story_id = $2) AND ($3::int IS NULL OR c.chapter_order <= $3))
       )
     ORDER BY similarity DESC
     LIMIT $4`,
    [tsQuery, storyId ?? null, currentChapter ?? null, limit, priorVolumeIds],
  );
  return result.rows;
};
