/**
 * Replaying migrations must not cost data. Docker databases built from schema.sql have an empty
 * ledger, so their first migrated boot runs every migration over the current shape.
 */

import { readFileSync } from 'fs';
import { resolve } from 'path';

import { runner } from 'node-pg-migrate';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';
import { FAKE_VECTOR } from './vectors';

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!hasDb)('migration replay (real Postgres)', () => {
  let pool: Pool;

  const migrate = (direction: 'up' | 'down', count?: number) =>
    runner({
      databaseUrl: process.env.DATABASE_URL as string,
      dir: resolve(__dirname, '../../../db/migrations'),
      direction,
      count,
      migrationsTable: 'schema_migrations',
      log: () => undefined,
    });

  const value = async (sql: string): Promise<unknown> => Object.values((await pool.query(sql)).rows[0])[0];

  const story = (title: string) => insertRow(pool, 'stories', 'story_id', { title });

  beforeAll(async () => {
    ({ pool } = await setupIntegrationDb());
  });

  afterAll(teardownIntegrationDb);

  it('keeps embeddings, fan theories and reader edits when every migration runs again', async () => {
    const storyId = await story('Saga Vol. 2'); // volume_number left unset on purpose
    const knowledge = await insertRow(pool, 'external_knowledge', 'knowledge_id', {
      story_id: storyId, content: 'a theory', max_chapter_order: 3,
    });
    await pool.query(
      `INSERT INTO knowledge_embeddings (knowledge_id, model, dimensions, vector) VALUES ($1, 'm', 1536, $2)`,
      [knowledge, `[${FAKE_VECTOR(1).join(',')}]`],
    );
    await insertRow(pool, 'assets', 'asset_id', { story_id: storyId, href: 'images/cover.jpg' });

    await pool.query('TRUNCATE schema_migrations');
    expect((await migrate('up')).length).toBeGreaterThan(18);

    expect(await value('SELECT COUNT(*)::int FROM external_knowledge')).toBe(1);
    expect(await value('SELECT COUNT(*)::int FROM knowledge_embeddings')).toBe(1);
    expect(await value(`SELECT volume_number FROM stories`)).toBeNull();
    expect(await value('SELECT first_chapter_order FROM assets')).toBeNull();
    expect(await value('SELECT is_cover FROM assets')).toBe(false);
  });

  it('still converts and backfills a database that has the old shape', async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await migrate('up', 1); // baseline: 768-dim vectors, unclassified knowledge, no volume_number
    const storyId = await story('Saga Vol. 3');
    const knowledge = await insertRow(pool, 'external_knowledge', 'knowledge_id', {
      story_id: storyId, content: 'unclassified',
    });
    await pool.query(
      `INSERT INTO knowledge_embeddings (knowledge_id, model, dimensions, vector)
       VALUES ($1, 'm', 768, array_fill(1, ARRAY[768])::vector)`,
      [knowledge],
    );

    await migrate('up');

    expect(await value('SELECT COUNT(*)::int FROM knowledge_embeddings')).toBe(0);
    expect(await value('SELECT COUNT(*)::int FROM external_knowledge')).toBe(0);
    expect(await value('SELECT volume_number FROM stories')).toBe(3);
    expect(await value(
      `SELECT format_type(atttypid, atttypmod) FROM pg_attribute
       WHERE attrelid = 'block_embeddings'::regclass AND attname = 'vector'`,
    )).toBe('vector(1536)');
  });

  it('020 keeps image names that were already filtered when it is replayed', async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await migrate('up');
    const storyId = await story('Saga Vol. 6');
    for (const [href, metadata] of [['old', { characters: ['x'] }], ['new', { characters: [], names_checked: true }]]) {
      await insertRow(pool, 'assets', 'asset_id', {
        story_id: storyId, href, enriched_metadata: JSON.stringify(metadata),
      });
    }

    const file = resolve(__dirname, '../../../db/migrations/1700000000020_reenrich_assets.sql');
    await pool.query(readFileSync(file, 'utf8').split('-- Down Migration')[0]);

    expect(await value(`SELECT string_agg(href, ',') FROM assets WHERE enriched_metadata IS NOT NULL`)).toBe('new');
  });
});
