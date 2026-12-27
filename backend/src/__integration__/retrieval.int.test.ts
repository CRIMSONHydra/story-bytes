/**
 * Retrieval queries against a real Postgres + pgvector: keyword OR, image ranking and gating, front
 * matter, surfaced errors, and the legacy front-matter backfill migration.
 */

import { readFileSync } from 'fs';
import { resolve } from 'path';

import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { insertAsset, insertChapter, insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';
import { BENIGN_SEED, FAKE_VECTOR, QUERY_SEED } from './vectors';

vi.mock('../services/llm', () => import('./llmMock.js'));
vi.mock('../services/generator', () => ({ generateImage: vi.fn() }));

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!hasDb)('retrieval (real Postgres)', () => {
  let pool: Pool;
  let app: Express;
  let retrieval: typeof import('../services/retrieval.js');
  let db: typeof import('../services/db.js');
  let storyId: string;
  let otherId: string;

  const newStory = (title: string) => insertRow(pool, 'stories', 'story_id', { external_id: title, title });
  const scopeFor = (id: string, maxChapterOrder: number, priorVolumeIds: string[] = []) => ({
    storyId: id, priorVolumeIds, maxChapterOrder, boundaryKey: `story:${id}:ch:${maxChapterOrder}`,
  });
  const images = (id: string, max: number, limit = 3) =>
    retrieval.findRelevantImages(FAKE_VECTOR(QUERY_SEED), scopeFor(id, max), limit);

  beforeAll(async () => {
    ({ pool } = await setupIntegrationDb());
    retrieval = await import('../services/retrieval.js');
    db = await import('../services/db.js');
    const { createApp } = await import('../app.js');
    app = createApp();

    storyId = await newStory('Retrieval Story');
    otherId = await newStory('Other Story');
    await insertChapter(pool, storyId, 0, {
      title: 'Table of Contents', text: 'Ruijerd Paul contents', frontMatter: true, ranksFirst: true,
      imageSrc: 'toc.jpg',
    });
    await insertChapter(pool, storyId, 1, { title: 'The Discovery', text: 'Ruijerd stood guard.' });
    await insertChapter(pool, storyId, 2, { title: 'Chapter 2', text: 'Nothing relevant.', imageSrc: 'shared.jpg' });
    // Same content-hash href in another story, at an earlier chapter.
    await insertChapter(pool, otherId, 1, { title: 'Chapter 1', text: 'Elsewhere.', imageSrc: 'shared.jpg' });
  });

  afterAll(async () => {
    await teardownIntegrationDb();
  });

  describe('keyword arm', () => {
    it('returns a block containing only one of the terms', async () => {
      const rows = await retrieval.findBlocksByKeyword('Paul Ruijerd', storyId, 5);
      expect(rows.map((r) => r.text_content)).toEqual(['Ruijerd stood guard.']);
    });

    it('survives tsquery syntax in the input and skips an empty query', async () => {
      await expect(retrieval.findBlocksByKeyword("ruijerd's & | ! ( :* <->", storyId, 5)).resolves.toHaveLength(1);
      await expect(retrieval.findBlocksByKeyword('!!! ???', storyId, 5)).resolves.toEqual([]);
      await expect(retrieval.findBlocksByKeyword('the is of', storyId, 5)).resolves.toEqual([]);
    });
  });

  describe('front matter', () => {
    it('is never retrieved by the vector, keyword, image-block or summary paths', async () => {
      const semantic = await retrieval.findSimilarBlocks(FAKE_VECTOR(QUERY_SEED), storyId, 5);
      const keyword = await retrieval.findBlocksByKeyword('contents', storyId, 5);
      const texts = await db.getChapterTexts(storyId, 5);
      expect(semantic.map((b) => b.chapter_order).sort()).toEqual([1, 2]);
      expect(keyword).toEqual([]);
      expect(texts.map((t) => t.chapter_order)).toEqual([1, 2]);
      await expect(retrieval.getImagesFromChapters([{ storyId, chapterOrder: 0 }], { storyId, priorVolumeIds: [], maxChapterOrder: 5 })).resolves.toEqual([]);
    });

    it('lists a chapter whose title merely contains a front-matter word', async () => {
      const chapters = await db.getChaptersByStoryId(storyId);
      expect(chapters.map((c: { title: string }) => c.title)).toEqual(['The Discovery', 'Chapter 2']);
    });
  });

  it('looks up matched chapters in the volume they came from', async () => {
    const first = await newStory('Vol one');
    const second = await newStory('Vol two');
    await insertChapter(pool, first, 3, { title: 'One three', text: 'a', imageSrc: 'one.jpg' });
    await insertChapter(pool, second, 3, { title: 'Two three', text: 'b', imageSrc: 'two.jpg' });
    const scope = { storyId: second, priorVolumeIds: [first], maxChapterOrder: 3 };

    const found = await retrieval.getImagesFromChapters([{ storyId: first, chapterOrder: 3 }], scope);
    expect(found.map((i) => [i.story_id, i.image_src])).toEqual([[first, 'one.jpg']]);
    // The current volume stays gated by the boundary.
    await expect(retrieval.getImagesFromChapters(
      [{ storyId: second, chapterOrder: 3 }], { ...scope, maxChapterOrder: 2 },
    )).resolves.toEqual([]);
  });

  describe('images', () => {
    beforeAll(async () => {
      // UUIDs are random, so insert enough farther assets that "lowest id" cannot pass by luck.
      for (let i = 0; i < 8; i++) {
        await insertAsset(pool, storyId, `far-${i}.jpg`, `far${i}`, 1, BENIGN_SEED + i);
      }
      await insertAsset(pool, storyId, 'near.jpg', 'near', 1, QUERY_SEED);
      await insertAsset(pool, storyId, 'null.jpg', 'unanchored', null, QUERY_SEED);
      await insertAsset(pool, storyId, 'later.jpg', 'later', 9, QUERY_SEED);
      await insertAsset(pool, storyId, 'shared.jpg', 'shared', 2, BENIGN_SEED);
      await insertAsset(pool, otherId, 'shared.jpg', 'foreign', 1, QUERY_SEED);
    });

    it('returns the nearest asset first, not the lowest UUID', async () => {
      const [first] = await images(storyId, 5, 1);
      expect(first.visual_description).toBe('near_description');
    });

    it('orders by similarity and hides NULL-anchored, later and foreign assets', async () => {
      const rows = await images(storyId, 5, 50);
      const similarities = rows.map((r) => r.similarity);
      expect(similarities).toEqual([...similarities].sort((a, b) => b - a));
      expect(rows).toHaveLength(10);
      const labels = rows.map((r) => r.visual_description);
      for (const hidden of ['unanchored', 'later', 'foreign']) expect(labels).not.toContain(`${hidden}_description`);
    });

    it('takes a shared href\'s chapter from its own story only', async () => {
      const rows = await images(storyId, 5, 50);
      expect(rows.find((r) => r.href === 'shared.jpg')?.chapter_order).toBe(2);
    });

    it('does not let another story\'s earlier block unlock a shared image', async () => {
      const labels = (await images(storyId, 1, 50)).map((r) => r.visual_description);
      expect(labels).not.toContain('shared_description');
    });

    it('includes prior volumes in full', async () => {
      const rows = await retrieval.findRelevantImages(
        FAKE_VECTOR(QUERY_SEED), scopeFor(otherId, 0, [storyId]), 50,
      );
      const labels = rows.map((r) => r.visual_description);
      expect(labels).toContain('later_description');
      expect(labels).not.toContain('foreign_description');
      expect(labels).not.toContain('unanchored_description');
    });
  });

  describe('legacy front-matter migration', () => {
    const sql = readFileSync(
      resolve(__dirname, '../../../db/migrations/1700000000012_legacy_front_matter.sql'), 'utf8',
    ).split('-- Down Migration')[0];
    const FRONT = [
      'Cover', 'Color Inserts', 'Title Page', 'Copyrights and Credits', 'Table of Contents Page',
      '  NEWSLETTER ', 'About the Author', 'Character Gallery', 'Character Design Concept Gallery',
    ];
    const STORY = [
      'The Discovery', 'Title', 'Cover Story', 'Chapter 1: Credits Roll', 'Chapter 5: Swords and Sorcery',
      'Prologue', 'Characters and Consequences',
    ];
    let legacyId: string;

    beforeAll(async () => {
      legacyId = await newStory('Legacy Story');
      let order = 0;
      for (const title of [...FRONT, ...STORY]) {
        await insertChapter(pool, legacyId, order++, {
          title, text: title, imageSrc: title === 'Color Inserts' || title === 'The Discovery' ? 'both.jpg'
            : title === 'Cover' ? 'cover-only.jpg' : undefined,
        });
      }
      await insertAsset(pool, legacyId, 'cover-only.jpg', 'cover_only', 0);
      await insertAsset(pool, legacyId, 'both.jpg', 'both', 1);
      await insertRow(pool, 'chapter_summaries', 'summary_id', {
        story_id: legacyId, up_to_chapter: 20, summary_text: 'built from front matter', model: 'm',
      });
      await pool.query(sql);
    });

    it('flags exactly the anchored titles', async () => {
      const { rows } = await pool.query<{ title: string }>(
        'SELECT title FROM chapters WHERE story_id = $1 AND is_front_matter ORDER BY chapter_order', [legacyId],
      );
      expect(rows.map((r) => r.title)).toEqual(FRONT);
    });

    it('re-anchors images to their first story chapter, or hides them', async () => {
      const { rows } = await pool.query(
        'SELECT href, first_chapter_order FROM assets WHERE story_id = $1 ORDER BY href', [legacyId],
      );
      expect(rows).toEqual([
        { href: 'both.jpg', first_chapter_order: FRONT.length },
        { href: 'cover-only.jpg', first_chapter_order: null },
      ]);
    });

    it('drops summaries cached from the unflagged chapters and is idempotent', async () => {
      const count = () => pool.query('SELECT 1 FROM chapter_summaries WHERE story_id = $1', [legacyId]);
      expect((await count()).rows).toHaveLength(0);
      await insertRow(pool, 'chapter_summaries', 'summary_id', {
        story_id: legacyId, up_to_chapter: 20, summary_text: 'fresh', model: 'm',
      });
      await pool.query(sql);
      expect((await count()).rows).toHaveLength(1);
    });
  });

  describe('database errors', () => {
    it.each(['block_embeddings', 'asset_embeddings'])('a broken %s table surfaces as /chat 502', async (table) => {
      await pool.query(`ALTER TABLE ${table} RENAME TO ${table}_gone`);
      try {
        const res = await request(app).post('/api/chat').send({ query: 'Ruijerd', storyId, currentChapter: 2 });
        expect(res.status).toBe(502);
        expect(res.body.error.code).toBe('CHAT_PIPELINE_FAILED');
      } finally {
        await pool.query(`ALTER TABLE ${table}_gone RENAME TO ${table}`);
      }
    });

    it('releases the client after a failed vector query', async () => {
      for (let i = 0; i < 25; i++) {
        await expect(retrieval.findSimilarBlocks([1], storyId, 2)).rejects.toThrow();
      }
      await expect(retrieval.findSimilarBlocks(FAKE_VECTOR(QUERY_SEED), storyId, 2)).resolves.not.toHaveLength(0);
    });
  });

  describe('illustrations', () => {
    let volume: string;
    const visible = async (max: number) => (await images(volume, max, 10)).map((i) => i.href).sort();
    const anchor = async () => {
      const { anchorAssets } = await import('../services/chapterRemap.js');
      const client = await pool.connect();
      try {
        await anchorAssets(client, volume);
      } finally {
        client.release();
      }
    };
    const anchorOf = async (href: string) => (await pool.query<{ first_chapter_order: number | null }>(
      'SELECT first_chapter_order FROM assets WHERE story_id = $1 AND href = $2', [volume, href],
    )).rows[0].first_chapter_order;

    beforeAll(async () => {
      volume = await newStory('Illustrated Story');
      await insertChapter(pool, volume, 0, {
        title: 'Color Inserts', text: 'insert page', frontMatter: true, imageSrc: 'insert.jpg',
      });
      await insertChapter(pool, volume, 1, { title: 'Chapter 1', text: 'One.' });
      await insertChapter(pool, volume, 2, { title: 'Chapter 2', text: 'Two.' });
      await insertChapter(pool, volume, 3, { title: 'Character Gallery', text: 'Cast.', imageSrc: 'gallery.jpg' });
      await insertAsset(pool, volume, 'insert.jpg', 'insert', null);
      await insertAsset(pool, volume, 'gallery.jpg', 'gallery', null);
      await anchor();
    });

    it('keeps inserts locked until the last chapter, and a back gallery until its own', async () => {
      expect(await visible(2)).toEqual([]);
      expect(await visible(3)).toEqual(['gallery.jpg', 'insert.jpg']);
      const [insert] = (await images(volume, 3, 10)).filter((i) => i.href === 'insert.jpg');
      expect(insert.chapter_order).toBe(3);
    });

    it('shows both from a prior volume', async () => {
      const rows = await retrieval.findRelevantImages(
        FAKE_VECTOR(QUERY_SEED), scopeFor(storyId, 0, [volume]), 10,
      );
      expect(rows.map((r) => r.href)).toEqual(expect.arrayContaining(['gallery.jpg', 'insert.jpg']));
    });

    const enrichment = async () => (await pool.query<{ enriched_metadata: object | null }>(
      "SELECT enriched_metadata FROM assets WHERE story_id = $1 AND href = 'insert.jpg'", [volume],
    )).rows[0].enriched_metadata;

    it('drops enrichment only when an anchor moves earlier', async () => {
      const move = async (from: number | null) => {
        await pool.query(
          `UPDATE assets SET first_chapter_order = $2, enriched_metadata = '{"characters":["x"]}'
           WHERE story_id = $1 AND href = 'insert.jpg'`, [volume, from],
        );
        await anchor(); // back to 3
        return enrichment();
      };
      expect(await move(3)).toEqual({ characters: ['x'] });
      expect(await move(1)).toEqual({ characters: ['x'] }); // moved later
      expect(await move(9)).toBeNull();
      expect(await move(null)).toBeNull(); // was hidden
    });

    it('re-anchors on a rename that changes the classification only when the story is idle', async () => {
      const { updateChapter } = await import('../services/chapters.js');
      const { rows } = await pool.query<{ chapter_id: string }>(
        'SELECT chapter_id FROM chapters WHERE story_id = $1 AND chapter_order = 0', [volume],
      );
      const insert = rows[0].chapter_id;
      const jobId = await insertRow(pool, 'ingest_jobs', 'job_id', {
        job_id: `busy-${volume}`, status: 'active', story_id: volume,
      });

      await expect(updateChapter(insert, { title: 'Credits' })).rejects.toMatchObject(
        { status: 409, code: 'STORY_BUSY' });
      expect(await anchorOf('insert.jpg')).toBe(3);
      // Still a colour insert, or not front matter: nothing to re-anchor, so no need to wait.
      await expect(updateChapter(insert, { title: 'Colour Pages' })).resolves.toMatchObject(
        { title: 'Colour Pages' });
      await pool.query('UPDATE ingest_jobs SET status = $2 WHERE job_id = $1', [jobId, 'completed']);

      await updateChapter(insert, { title: 'Credits' });
      expect(await anchorOf('insert.jpg')).toBeNull();
      await updateChapter(insert, { title: 'Color Inserts' });
      expect(await anchorOf('insert.jpg')).toBe(3);
    });

    it('moves the insert anchor to an appended chapter, and follows a renamed or re-flagged page', async () => {
      const { appendChapter } = await import('../services/chapterAppend.js');
      const { updateChapter } = await import('../services/chapters.js');
      const appended = await appendChapter(volume, 'Chapter 4', 'A newly pasted chapter of the story.');
      expect(await anchorOf('insert.jpg')).toBe(appended?.order);
      await pool.query("UPDATE ingest_jobs SET status = 'completed' WHERE story_id = $1", [volume]);

      const { rows } = await pool.query<{ chapter_id: string }>(
        'SELECT chapter_id FROM chapters WHERE story_id = $1 AND chapter_order = 0', [volume],
      );
      await updateChapter(rows[0].chapter_id, { title: 'Credits' });
      expect(await anchorOf('insert.jpg')).toBeNull();
      await updateChapter(rows[0].chapter_id, { title: 'Color Inserts' });
      expect(await anchorOf('insert.jpg')).toBe(4);
      await updateChapter(rows[0].chapter_id, { isFrontMatter: false });
      expect(await anchorOf('insert.jpg')).toBe(0);
    });
  });
});
