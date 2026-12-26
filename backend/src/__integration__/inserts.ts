/** Small typed insert helpers for the integration fixtures. Table/column names are code constants. */

import type { Pool } from 'pg';

import { BENIGN_SEED, FAKE_MODEL_TAG, FAKE_VECTOR, QUERY_SEED } from './vectors';

export const insertRow = async (
  pool: Pool,
  table: string,
  idColumn: string,
  values: Record<string, unknown>,
): Promise<string> => {
  const columns = Object.keys(values);
  const params = columns.map((_, i) => `$${i + 1}`).join(', ');
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${params}) RETURNING ${idColumn} AS id`,
    Object.values(values),
  );
  return rows[0].id;
};

const insertEmbedding = async (
  pool: Pool,
  table: 'block_embeddings' | 'asset_embeddings' | 'knowledge_embeddings',
  idColumn: 'block_id' | 'asset_id' | 'knowledge_id',
  id: string,
  seed: number,
): Promise<void> => {
  const vector = FAKE_VECTOR(seed);
  await pool.query(
    `INSERT INTO ${table} (${idColumn}, model, dimensions, vector) VALUES ($1, $2, $3, $4)`,
    [id, FAKE_MODEL_TAG, vector.length, `[${vector.join(',')}]`],
  );
};

interface ChapterSpec {
  title: string;
  text: string;
  /** Defaults to `text`. */
  blockText?: string;
  imageSrc?: string;
  frontMatter?: boolean;
  /** Give the block the query's own vector, so it is retrieved first if it is eligible at all. */
  ranksFirst?: boolean;
}

export const insertChapter = async (
  pool: Pool,
  storyId: string,
  order: number,
  spec: ChapterSpec,
): Promise<string> => {
  const chapterId = await insertRow(pool, 'chapters', 'chapter_id', {
    story_id: storyId,
    chapter_order: order,
    title: spec.title,
    aggregated_text: spec.text,
    is_front_matter: spec.frontMatter ?? false,
  });
  const blockId = await insertRow(pool, 'chapter_blocks', 'block_id', {
    chapter_id: chapterId,
    block_index: 0,
    block_type: 'text',
    text_content: spec.blockText ?? spec.text,
  });
  await insertEmbedding(pool, 'block_embeddings', 'block_id', blockId, spec.ranksFirst ? QUERY_SEED : BENIGN_SEED);
  if (spec.imageSrc) {
    await insertRow(pool, 'chapter_blocks', 'block_id', {
      chapter_id: chapterId,
      block_index: 1,
      block_type: 'image',
      image_src: spec.imageSrc,
    });
  }
  return chapterId;
};

export const insertAsset = async (
  pool: Pool,
  storyId: string,
  href: string,
  label: string,
  firstChapterOrder: number | null,
  seed: number = QUERY_SEED,
): Promise<void> => {
  const assetId = await insertRow(pool, 'assets', 'asset_id', {
    story_id: storyId,
    href,
    visual_description: `${label}_description`,
    enriched_metadata: JSON.stringify({ characters: [`${label}_character`] }),
    first_chapter_order: firstChapterOrder,
  });
  await insertEmbedding(pool, 'asset_embeddings', 'asset_id', assetId, seed);
};

export const insertKnowledge = async (
  pool: Pool,
  storyId: string,
  content: string,
  maxChapterOrder: number | null,
): Promise<void> => {
  const knowledgeId = await insertRow(pool, 'external_knowledge', 'knowledge_id', {
    story_id: storyId,
    content,
    source_url: `https://example.test/${content.split(' ')[0]}`,
    knowledge_type: 'theory',
    max_chapter_order: maxChapterOrder,
  });
  await insertEmbedding(pool, 'knowledge_embeddings', 'knowledge_id', knowledgeId, QUERY_SEED);
};
