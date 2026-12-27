/**
 * Upload dedup against a real Postgres: a completed job is reused only if its story is fully
 * embedded, so re-uploading a partially loaded file runs the loader again.
 */

import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!hasDb)('findReusableJobBySha (real Postgres)', () => {
  let pool: Pool;
  let find: typeof import('../jobs/progress').findReusableJobBySha;
  let tag: string;
  let storyId: string;
  let chapterId: string;

  beforeAll(async () => {
    ({ pool } = await setupIntegrationDb());
    ({ findReusableJobBySha: find } = await import('../jobs/progress.js'));
    ({ EMBEDDING_MODEL_TAG: tag } = await import('../services/llm.js'));
  });

  afterAll(async () => {
    await teardownIntegrationDb();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM ingest_jobs');
    await pool.query('DELETE FROM stories');
    storyId = await insertRow(pool, 'stories', 'story_id', { title: 'T' });
    chapterId = await insertRow(pool, 'chapters', 'chapter_id', { story_id: storyId, chapter_order: 1 });
  });

  const addJob = (jobId: string, status: string, story: string | null = storyId) =>
    insertRow(pool, 'ingest_jobs', 'job_id', { job_id: jobId, source_sha256: 'sha', status, story_id: story });

  const addBlock = async (text: string, model: string | null) => {
    const blockId = await insertRow(pool, 'chapter_blocks', 'block_id', {
      chapter_id: chapterId, block_index: 0, block_type: 'text', text_content: text,
    });
    if (!model) return;
    await pool.query(
      'INSERT INTO block_embeddings (block_id, model, dimensions, vector) VALUES ($1, $2, 1536, $3)',
      [blockId, model, `[${new Array<number>(1536).fill(0.1).join(',')}]`],
    );
  };

  it('reuses a completed job whose text is all embedded (short blocks need no vector)', async () => {
    await addBlock('A block long enough to embed.', tag);
    await addBlock('  ***  \n\n\n\n\n\n\n\n', null);
    await addJob('done', 'completed');
    expect((await find('sha'))?.jobId).toBe('done');
  });

  it('does not reuse a completed job with a block lacking a vector', async () => {
    await addBlock('A block long enough to embed.', tag);
    await addBlock('Another block that was never embedded.', null);
    await addJob('partial', 'completed');
    expect(await find('sha')).toBeNull();
  });

  it('does not reuse a completed job with an image description lacking a vector', async () => {
    await addBlock('A block long enough to embed.', tag);
    await insertRow(pool, 'assets', 'asset_id', {
      story_id: storyId, href: 'assets/a.png', media_type: 'image/png', visual_description: 'A lantern.',
    });
    await addJob('images-pending', 'completed');
    expect(await find('sha')).toBeNull();
  });

  it('treats a vector under another model tag as missing', async () => {
    await addBlock('A block long enough to embed.', 'old-model/768');
    await addJob('old', 'completed');
    expect(await find('sha')).toBeNull();
  });

  it.each(['queued', 'active'])('still reuses a %s job while blocks are pending', async (status) => {
    await addBlock('A block long enough to embed.', null);
    await addJob('running', status);
    expect((await find('sha'))?.jobId).toBe('running');
  });

  it('does not fall back to an older job when the latest one is partial', async () => {
    await addBlock('A block long enough to embed.', null);
    await addJob('older', 'completed', null);
    await addJob('newer', 'completed');
    expect(await find('sha')).toBeNull();
  });

  it('reuses a waiting upload for as long as it waits', async () => {
    await addJob('waiting', 'awaiting_confirmation', null);
    await pool.query(`UPDATE ingest_jobs SET updated_at = NOW() - INTERVAL '6 days'`);
    expect((await find('sha'))?.jobId).toBe('waiting');
  });
});
