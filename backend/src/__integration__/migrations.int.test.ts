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

  it('021 shows character pages again and unlocks colour-insert images at the last chapter', async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await migrate('up', 21); // everything before 021
    const storyId = await story('Saga Vol. 4');
    const untouched = await story('Saga Vol. 5');
    const chapter = async (of: string, order: number, title: string, frontMatter: boolean, images: string[]) => {
      const chapterId = await insertRow(pool, 'chapters', 'chapter_id', {
        story_id: of, chapter_order: order, title, aggregated_text: title, is_front_matter: frontMatter,
      });
      for (const [index, src] of images.entries()) {
        await insertRow(pool, 'chapter_blocks', 'block_id', {
          chapter_id: chapterId, block_index: index, block_type: 'image', image_src: src,
        });
      }
    };
    await chapter(storyId, 0, 'Cover', true, ['cover.png', 'logo.png']);
    await chapter(storyId, 1, 'Color Inserts', true, ['insert.png', 'seen.png', 'logo.png']);
    await chapter(storyId, 2, 'Chapter 1', false, []);
    await chapter(storyId, 3, 'Chapter 2', false, ['seen.png']);
    await chapter(storyId, 4, '  Character   Design Concept Gallery ', true, ['gallery.png']);
    await chapter(storyId, 5, 'Characters Page', true, ['cast.png']);
    await chapter(storyId, 6, 'Contents and Characters', true, ['mixed.png']);
    await chapter(storyId, 7, 'Newsletter', true, ['news.png']);
    await chapter(untouched, 1, 'Cover', true, []);
    const hrefs = ['cover', 'logo', 'insert', 'seen', 'gallery', 'cast', 'mixed', 'news'];
    for (const name of hrefs) {
      await insertRow(pool, 'assets', 'asset_id', {
        story_id: storyId, href: `${name}.png`, first_chapter_order: name === 'seen' ? 3 : null,
      });
    }
    for (const of of [storyId, untouched]) {
      await insertRow(pool, 'chapter_summaries', 'summary_id', {
        story_id: of, up_to_chapter: 3, summary_text: 'cached', model: 'm',
      });
    }

    await migrate('up');

    const state = async () => ({
      flags: (await pool.query<{ t: string }>(
        `SELECT chapter_order || ':' || is_front_matter AS t FROM chapters WHERE story_id = $1
         ORDER BY chapter_order`, [storyId],
      )).rows.map((r) => r.t),
      anchors: Object.fromEntries((await pool.query<{ href: string; first_chapter_order: number | null }>(
        'SELECT href, first_chapter_order FROM assets',
      )).rows.map((r) => [r.href.replace('.png', ''), r.first_chapter_order])),
      summaries: (await pool.query<{ story_id: string }>('SELECT story_id FROM chapter_summaries'))
        .rows.map((r) => r.story_id),
    });
    const expected = {
      flags: ['0:true', '1:true', '2:false', '3:false', '4:false', '5:false', '6:true', '7:true'],
      anchors: {
        cover: null, logo: null, insert: 5, seen: 3, gallery: 4, cast: 5, mixed: null, news: null,
      },
      summaries: [untouched],
    };
    expect(await state()).toEqual(expected);

    const file = resolve(__dirname, '../../../db/migrations/1700000000021_illustrations_visible.sql');
    await pool.query(readFileSync(file, 'utf8').split('-- Down Migration')[0]);
    expect(await state()).toEqual(expected);
  });

  it('022 creates the per-account portrait count for a database that ran the earlier 018', async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await migrate('up', 22); // everything before 022
    await pool.query('DROP TABLE image_generation_account_days'); // as the earlier 018 left it

    expect((await migrate('up')).map((m) => m.name)).toContain('1700000000022_account_image_days');

    const insert = `INSERT INTO image_generation_account_days (account_id, day, used)
      VALUES ('00000000-0000-0000-0000-0000000000a1', CURRENT_DATE, 1)`;
    await expect(pool.query(insert)).resolves.toBeDefined();
    const file = resolve(__dirname, '../../../db/migrations/1700000000022_account_image_days.sql');
    await pool.query(readFileSync(file, 'utf8').split('-- Down Migration')[0]);
    expect(await value('SELECT used FROM image_generation_account_days')).toBe(1);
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

  it('023 drops unrecorded enrichment of images anchored at a character page, and nothing else', async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await migrate('up');
    const storyId = await story('Saga Vol. 7');
    const page = async (order: number, title: string, images: string[]) => {
      const chapterId = await insertRow(pool, 'chapters', 'chapter_id', {
        story_id: storyId, chapter_order: order, title,
      });
      for (const [index, src] of images.entries()) {
        await insertRow(pool, 'chapter_blocks', 'block_id', {
          chapter_id: chapterId, block_index: index, block_type: 'image', image_src: src,
        });
      }
    };
    await page(1, 'Cast of Characters and Character Gallery Page', ['moved', 'recorded']);
    await page(5, 'Chapter 5', ['moved', 'plain']);
    for (const [href, order, extra] of [['moved', 1, {}], ['recorded', 1, { checked_at: 1 }], ['plain', 5, {}]] as const) {
      await insertRow(pool, 'assets', 'asset_id', {
        story_id: storyId, href, first_chapter_order: order,
        enriched_metadata: JSON.stringify({ characters: ['x'], names_checked: true, ...extra }),
      });
    }

    const file = resolve(__dirname, '../../../db/migrations/1700000000023_gallery_enrichment.sql');
    for (let replay = 0; replay < 2; replay++) {
      await pool.query(readFileSync(file, 'utf8').split('-- Down Migration')[0]);
      expect(await value(`SELECT string_agg(href, ',' ORDER BY href) FROM assets WHERE enriched_metadata IS NOT NULL`))
        .toBe('plain,recorded');
    }
  });

  it('a load that has not finished keeps insert images hidden through later chapter changes', async () => {
    const storyId = await story('Saga Vol. 8');
    const chapter = (order: number, title: string, front: boolean, metadata: object) =>
      insertRow(pool, 'chapters', 'chapter_id', {
        story_id: storyId, chapter_order: order, title, is_front_matter: front, metadata: JSON.stringify(metadata),
      });
    const inserts = await chapter(0, 'Color Inserts', true, { load_pending: true });
    await chapter(1, 'Chapter 1', false, {});
    await insertRow(pool, 'chapter_blocks', 'block_id', {
      chapter_id: inserts, block_index: 0, block_type: 'image', image_src: 'insert',
    });
    await insertRow(pool, 'assets', 'asset_id', { story_id: storyId, href: 'insert' });
    const { anchorAssets } = await import('../services/chapterRemap.js');
    const anchor = async () => {
      const client = await pool.connect();
      try {
        await anchorAssets(client, storyId);
      } finally {
        client.release();
      }
      return value(`SELECT first_chapter_order FROM assets WHERE story_id = '${storyId}'`);
    };

    expect(await anchor()).toBeNull();
    await pool.query(`UPDATE chapters SET metadata = metadata - 'load_pending'`);
    expect(await anchor()).toBe(1);
  });
});
