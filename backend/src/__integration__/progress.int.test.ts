/** Reading position against real Postgres: current follows the reader, furthest is the boundary. */

import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { insertChapter, insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';

const USER = '00000000-0000-0000-0000-000000000001';

describe.skipIf(!process.env.TEST_DATABASE_URL)('reading position (real Postgres)', () => {
  let pool: Pool;
  let app: Express;
  let resolveScope: typeof import('../services/spoilerScope').resolveSpoilerScope;
  let storyId: string;

  beforeAll(async () => {
    ({ pool } = await setupIntegrationDb());
    resolveScope = (await import('../services/spoilerScope.js')).resolveSpoilerScope;
    app = (await import('../app.js')).createApp();
  });

  afterAll(async () => {
    await teardownIntegrationDb();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM stories');
    storyId = await insertRow(pool, 'stories', 'story_id', { title: 'T' });
    for (let order = 1; order <= 12; order++) {
      await insertChapter(pool, storyId, order, { title: `C${order}`, text: 'x' });
    }
    await insertChapter(pool, storyId, 13, { title: 'Credits', text: 'x', frontMatter: true });
  });

  const put = (body: object, id = storyId) => request(app).put(`/api/stories/${id}/progress`).send(body);
  const get = async () => (await request(app).get(`/api/stories/${storyId}/progress`).expect(200)).body;
  const titleOf = (order: number) => (order > 0 ? `C${order}` : null);
  const position = (currentChapterOrder: number, furthestChapterOrder: number, title: string | null) => ({
    storyId, currentChapterOrder, furthestChapterOrder, currentChapterTitle: titleOf(currentChapterOrder),
    lastChapterOrder: furthestChapterOrder, lastChapterTitle: title,
    updatedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
  });

  it('jumping back moves current but not the spoiler boundary', async () => {
    await put({ chapterOrder: 12 }).expect(200);
    const res = await put({ chapterOrder: 3 }).expect(200);

    expect(res.body).toEqual(position(3, 12, 'C12'));
    expect(await get()).toEqual(position(3, 12, 'C12'));
    expect((await resolveScope(storyId, undefined, USER)).maxChapterOrder).toBe(12);
  });

  it('lowering furthest pulls current down with it, and narrows the default boundary', async () => {
    await put({ chapterOrder: 12 }).expect(200);

    const res = await put({ furthestChapterOrder: 4 }).expect(200);

    expect(res.body).toEqual(position(4, 4, 'C4'));
    expect((await resolveScope(storyId, undefined, USER)).maxChapterOrder).toBe(4);
  });

  it('setting furthest leaves an earlier current position alone, and may raise furthest', async () => {
    await put({ chapterOrder: 3 }).expect(200);
    expect((await put({ furthestChapterOrder: 9 }).expect(200)).body).toEqual(position(3, 9, 'C9'));
    expect((await put({ furthestChapterOrder: 5 }).expect(200)).body).toEqual(position(3, 5, 'C5'));
  });

  it('a first write of furthest places current there too', async () => {
    expect((await put({ furthestChapterOrder: 6 }).expect(200)).body).toEqual(position(6, 6, 'C6'));
  });

  it.each([['chapterOrder'], ['furthestChapterOrder']])(
    'clamps %s to the last chapter that is not front matter',
    async (field) => {
      expect((await put({ [field]: 99 }).expect(200)).body).toEqual(position(12, 12, 'C12'));
      expect((await put({ [field]: 1e30 }).expect(200)).body).toEqual(position(12, 12, 'C12'));
    },
  );

  it('stores -1 for a story with no chapters, with no title', async () => {
    const empty = await insertRow(pool, 'stories', 'story_id', { title: 'Empty' });
    const res = await put({ chapterOrder: 2 }, empty).expect(200);
    expect(res.body).toMatchObject({ currentChapterOrder: -1, furthestChapterOrder: -1, lastChapterTitle: null });
  });

  it('touches updated_at on every write, including one that changes no number', async () => {
    const age = () => pool.query("UPDATE reading_progress SET updated_at = NOW() - INTERVAL '1 day'");
    const isFresh = async () => (await pool.query<{ fresh: boolean }>(
      "SELECT updated_at > NOW() - INTERVAL '1 minute' AS fresh FROM reading_progress",
    )).rows[0].fresh;
    await put({ chapterOrder: 5 }).expect(200);

    for (const body of [{ chapterOrder: 5 }, { furthestChapterOrder: 5 }]) {
      await age();
      await put(body).expect(200);
      expect(await isFresh()).toBe(true);
    }
  });

  it('answers 404 for an unknown story and 400 for a malformed id', async () => {
    await put({ chapterOrder: 1 }, '11111111-1111-4111-8111-111111111111').expect(404);
    await put({ furthestChapterOrder: 1 }, '11111111-1111-4111-8111-111111111111').expect(404);
    await put({ chapterOrder: 1 }, 'nope').expect(400);
  });

  it('reports no position, not an error, for a story that was never opened', async () => {
    expect(await get()).toEqual({
      storyId, currentChapterOrder: null, furthestChapterOrder: null, currentChapterTitle: null,
      lastChapterOrder: null, lastChapterTitle: null, updatedAt: null,
    });
  });

  it('answers 404 to GET for an unknown story', async () => {
    const res = await request(app).get('/api/stories/11111111-1111-4111-8111-111111111111/progress').expect(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  const remove = (...orders: number[]) =>
    pool.query('DELETE FROM chapters WHERE story_id = $1 AND chapter_order = ANY($2)', [storyId, orders]);
  const storedCurrent = async () => (await pool.query<{ n: number }>(
    'SELECT current_chapter_order AS n FROM reading_progress',
  )).rows[0].n;

  it('resolves a current position in a numbering gap to the chapter before it, without saving that', async () => {
    await put({ chapterOrder: 12 }).expect(200);
    await put({ chapterOrder: 5 }).expect(200);
    await remove(4, 5);

    expect(await get()).toMatchObject({
      currentChapterOrder: 3, currentChapterTitle: 'C3', furthestChapterOrder: 12,
    });
    expect(await storedCurrent()).toBe(5);
  });

  it('does not offer a chapter that became front matter as the current one', async () => {
    await put({ chapterOrder: 5 }).expect(200);
    await pool.query('UPDATE chapters SET is_front_matter = true WHERE story_id = $1 AND chapter_order = 5', [storyId]);

    expect(await get()).toMatchObject({ currentChapterOrder: 4, currentChapterTitle: 'C4' });
  });

  it('keeps the stored number, untitled, when no chapter precedes it', async () => {
    await put({ chapterOrder: 2 }).expect(200);
    await remove(1, 2);

    expect(await get()).toMatchObject({ currentChapterOrder: 2, currentChapterTitle: null });
  });
});
