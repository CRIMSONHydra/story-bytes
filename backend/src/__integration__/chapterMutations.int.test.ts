/**
 * Chapter reorder / delete / edit / paste-append against a real Postgres: every chapter-numbered
 * column follows its chapter, derived caches are dropped, and a retried append adds nothing.
 */

import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { linkSameAs } from './graphFixtures';
import { insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';

vi.mock('../services/llm', async () => {
  const mock = await import('./llmMock.js');
  return { ...mock, generateEmbedding: vi.fn(mock.generateEmbedding) };
});
vi.mock('../services/generator', () => ({ generateImage: vi.fn() }));
vi.mock('../jobs/queue', () => ({
  enqueueEmbedChapter: vi.fn().mockResolvedValue(undefined),
  enqueueIngest: vi.fn(),
  enqueueTheory: vi.fn(),
  enqueueBackfill: vi.fn(),
  cancelQueuedJob: vi.fn(),
  startJobs: vi.fn(),
  stopJobs: vi.fn(),
}));

const hasDb = Boolean(process.env.TEST_DATABASE_URL);
const USER = '00000000-0000-0000-0000-000000000001';

describe.skipIf(!hasDb)('chapter mutations (real Postgres)', () => {
  let pool: Pool;
  let app: Express;
  let queue: typeof import('../jobs/queue');
  let embed: typeof import('../jobs/handlers/embedChapter');
  let llm: typeof import('../services/llm');
  let storyId: string;
  /** chapters[n] is the chapter that starts at order n (1..6). */
  let chapters: string[];
  let entity: string;
  let otherEntity: string;
  let thread: string;

  beforeAll(async () => {
    ({ pool } = await setupIntegrationDb());
    queue = await import('../jobs/queue.js');
    embed = await import('../jobs/handlers/embedChapter.js');
    llm = await import('../services/llm.js');
    const { createApp } = await import('../app.js');
    app = createApp();
  });

  afterAll(async () => {
    await teardownIntegrationDb();
  });

  const addEntity = (name: string, first: number) => insertRow(pool, 'kg_entities', 'entity_id', {
    story_id: storyId, entity_type: 'character', canonical_name: name, first_chapter_order: first,
  });
  const addState = (entityId: string, order: number, description: string) =>
    insertRow(pool, 'kg_entity_states', 'state_id', { entity_id: entityId, chapter_order: order, description });
  const addLink = (setup: number, payoff: number, label: string) =>
    insertRow(pool, 'kg_foreshadow_links', 'link_id', {
      story_id: storyId, setup_chapter_order: setup, payoff_chapter_order: payoff, setup_summary: label,
      emphasis_hint: 'h', payoff_summary: 'p', extraction_model: 'fixture',
    });
  const addKnowledge = (label: string, max: number | null) =>
    insertRow(pool, 'external_knowledge', 'knowledge_id', {
      story_id: storyId, content: label, max_chapter_order: max,
    });
  const setProgress = (order: number) => pool.query(
    `INSERT INTO reading_progress (user_id, story_id, last_chapter_order) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, story_id) DO UPDATE SET last_chapter_order = $3`,
    [USER, storyId, order],
  );

  const readAt = (current: number, furthest: number) => pool.query(
    `INSERT INTO reading_progress (user_id, story_id, current_chapter_order, last_chapter_order)
     VALUES ($1, $2, $3, $4)`,
    [USER, storyId, current, furthest],
  );
  const positions = async () => (await pool.query<{ c: number | null; f: number }>(
    'SELECT current_chapter_order AS c, last_chapter_order AS f FROM reading_progress',
  )).rows[0];

  /** `$1` in `sql` is the story. */
  const rowsOf = async <T extends object>(
    sql: string,
    params: unknown[] = sql.includes('$1') ? [storyId] : [],
  ): Promise<T[]> => (await pool.query<T>(sql, params)).rows;
  const numbers = async (sql: string, params?: unknown[]): Promise<(number | null)[]> =>
    (await rowsOf<{ n: number | null }>(sql, params)).map((r) => r.n);
  const orderOfTitle = async (title: string) =>
    (await numbers('SELECT chapter_order AS n FROM chapters WHERE story_id = $1 AND title = $2', [storyId, title]))[0];
  const count = async (table: string) =>
    Number((await rowsOf<{ n: string }>(`SELECT COUNT(*) AS n FROM ${table} WHERE story_id = $1`))[0].n);

  beforeEach(async () => {
    vi.mocked(queue.enqueueEmbedChapter).mockClear().mockResolvedValue(undefined);
    await pool.query('DELETE FROM stories');
    await pool.query('DELETE FROM ingest_jobs');
    storyId = await insertRow(pool, 'stories', 'story_id', { title: 'T' });
    chapters = [''];
    for (let order = 1; order <= 6; order++) {
      const id = await insertRow(pool, 'chapters', 'chapter_id', {
        story_id: storyId, chapter_order: order, title: `C${order}`,
      });
      await insertRow(pool, 'chapter_blocks', 'block_id', {
        chapter_id: id, block_index: 0, block_type: 'image', image_src: `img-${order}`,
      });
      chapters.push(id);
    }
    entity = await addEntity('Aria', 5);
    otherEntity = await addEntity('Bren', 2);
    thread = await insertRow(pool, 'kg_plot_threads', 'thread_id', {
      story_id: storyId, name: 'Lantern', first_chapter_order: 5,
    });
  });

  const reorder = (orders: number[]) => request(app)
    .post(`/api/stories/${storyId}/chapters/reorder`)
    .send({ order: orders.map((o) => chapters[o]) });
  /** Old chapter 5 becomes chapter 2; old 2..4 shift to 3..5. */
  const MOVE_5_TO_2 = [1, 5, 2, 3, 4, 6];

  const seedDerived = async () => {
    await insertRow(pool, 'kg_entity_aliases', 'alias_id', {
      entity_id: entity, alias: 'A', first_chapter_order: 5,
    });
    await addState(entity, 5, 'at-old-5');
    await addState(entity, 2, 'at-old-2');
    await insertRow(pool, 'kg_relationships', 'rel_id', {
      story_id: storyId, source_entity_id: entity, target_entity_id: otherEntity, rel_type: 'ally',
      valid_from_chapter: 2, valid_to_chapter: 6,
    });
    await insertRow(pool, 'kg_relationships', 'rel_id', {
      story_id: storyId, source_entity_id: otherEntity, target_entity_id: entity, rel_type: 'foe',
      valid_from_chapter: 2, valid_to_chapter: 5,
    });
    await insertRow(pool, 'kg_events', 'event_id', { story_id: storyId, chapter_order: 5, title: 'e' });
    await insertRow(pool, 'kg_thread_beats', 'beat_id', {
      thread_id: thread, chapter_order: 5, beat_kind: 'setup', description: 'b',
    });
    await insertRow(pool, 'kg_evidence', 'evidence_id', {
      story_id: storyId, subject_type: 'entity', subject_id: entity, chapter_order: 5,
    });
    for (const order of [2, 5]) {
      await insertRow(pool, 'kg_extraction_runs', 'run_id', {
        story_id: storyId, chapter_order: order, model: 'm', content_hash: `hash-${order}`,
      });
      await insertRow(pool, 'entity_appearance_facts', 'fact_id', {
        entity_id: entity, chapter_order: order, fact_type: 'hair', value: `at-old-${order}`,
      });
    }
    await insertRow(pool, 'generated_images', 'image_id', {
      entity_id: entity, canon_hash: 'h', prompt: 'p', model: 'm',
    });
    await insertRow(pool, 'chapter_summaries', 'summary_id', {
      story_id: storyId, up_to_chapter: 3, summary_text: 's', model: 'm',
    });
    await insertRow(pool, 'assets', 'asset_id', { story_id: storyId, href: 'img-5', first_chapter_order: 5 });
  };

  describe('series identity links', () => {
    let earlier: string;
    let root: string;
    let unrelated: [string, string];

    /** `entity` (this story, volume 2) and a row of volume 1 are one character; another series is too. */
    beforeEach(async () => {
      await pool.query(`UPDATE stories SET series_title = 'S', volume_number = 2 WHERE story_id = $1`, [storyId]);
      const volume = (series: string, number: number) => insertRow(pool, 'stories', 'story_id', {
        title: `${series}${number}`, series_title: series, volume_number: number,
      });
      const member = (story: string, name: string) => insertRow(pool, 'kg_entities', 'entity_id', {
        story_id: story, entity_type: 'character', canonical_name: name, first_chapter_order: 1,
      });
      earlier = await volume('S', 1);
      root = await member(earlier, 'Aria');
      await linkSameAs(pool, root, entity);
      unrelated = [await member(await volume('Other', 1), 'Cid'), await member(await volume('Other', 2), 'Cid')];
      await linkSameAs(pool, ...unrelated);
    });

    const roots = async (): Promise<(string | null)[]> => (await pool.query<{ series_root_id: string | null }>(
      'SELECT series_root_id FROM kg_entities WHERE entity_id = ANY($1::uuid[]) ORDER BY entity_id = $2',
      [[entity, unrelated[1]], unrelated[1]],
    )).rows.map((r) => r.series_root_id);
    const linkCount = async () => (await pool.query('SELECT 1 FROM kg_entity_links')).rowCount;
    const patch = (body: object, story = storyId) => request(app).patch(`/api/admin/stories/${story}`).send(body);

    it.each([
      ['its volume is renumbered', { volumeNumber: 3 }],
      ['it leaves the series', { seriesTitle: null }],
      ['it moves to another series', { seriesTitle: 'Elsewhere' }],
    ])('clears the series links when %s', async (_case, body) => {
      const res = await patch(body).expect(200);
      expect(res.body.needsRelink).toBe(true);
      expect(await roots()).toEqual([null, unrelated[0]]);
      expect(await linkCount()).toBe(1);
    });

    it('clears them when another volume of the series is renumbered', async () => {
      await patch({ volumeNumber: 9 }, earlier).expect(200);
      expect(await roots()).toEqual([null, unrelated[0]]);
    });

    it('keeps them when the patch changes nothing', async () => {
      const res = await patch({ seriesTitle: 'S', volumeNumber: 2 }).expect(200);
      expect(res.body.needsRelink).toBe(false);
      expect(await roots()).toEqual([root, unrelated[0]]);
    });

    it('clears them when chapters are reordered or deleted, and not for a no-op reorder', async () => {
      await reorder([1, 2, 3, 4, 5, 6]).expect(200);
      expect(await roots()).toEqual([root, unrelated[0]]);
      await reorder(MOVE_5_TO_2).expect(200);
      expect(await roots()).toEqual([null, unrelated[0]]);
      expect(await linkCount()).toBe(1);

      await linkSameAs(pool, root, entity);
      await request(app).delete(`/api/chapters/${chapters[6]}`).expect(200);
      expect(await roots()).toEqual([null, unrelated[0]]);
    });
  });

  describe('reorder', () => {
    it('introduces an entity at an earlier moved chapter only if that chapter writes its name', async () => {
      const add = async (name: string) => {
        const id = await insertRow(pool, 'kg_entities', 'entity_id', {
          story_id: storyId, entity_type: 'character', canonical_name: name, first_chapter_order: 2,
        });
        for (const order of [2, 5]) {
          await insertRow(pool, 'kg_evidence', 'evidence_id', {
            story_id: storyId, subject_type: 'entity', subject_id: id, chapter_order: order,
          });
        }
        return id;
      };
      const named = await add('Cato');
      const unnamed = await add('Dara');
      await pool.query(
        `UPDATE chapters SET aggregated_text = 'Cato and the masked girl' WHERE story_id = $1 AND chapter_order = 5`,
        [storyId],
      );

      await reorder(MOVE_5_TO_2).expect(200);

      const first = 'SELECT first_chapter_order AS n FROM kg_entities WHERE entity_id = $1';
      expect(await numbers(first, [named])).toEqual([2]);
      expect(await numbers(first, [unnamed])).toEqual([3]);
    });

    it.each([
      [3, 5], // chapter 3 is gone: the bookmark means chapter 2, which moves to 5
      [1, -1], // the first chapter is gone and nothing precedes it
    ])('a bookmark on deleted chapter %i follows the chapter before it', async (gone, expected) => {
      await request(app).delete(`/api/chapters/${chapters[gone]}`).expect(200);
      await pool.query(
        `INSERT INTO reading_progress (user_id, story_id, current_chapter_order, last_chapter_order)
         VALUES ($1, $2, $3, 6)`, [USER, storyId, gone]);
      const rest = [1, 2, 3, 4, 5, 6].filter((o) => o !== gone);

      await reorder([...rest.slice(2), ...rest.slice(0, 2)]).expect(200);

      expect((await positions()).c).toBe(expected);
    });

    it('moves every chapter-numbered column with its chapter and drops cached derivations', async () => {
      await seedDerived();

      await reorder(MOVE_5_TO_2).expect(200);

      expect(await orderOfTitle('C5')).toBe(2);
      expect(await numbers('SELECT first_chapter_order AS n FROM kg_entities WHERE entity_id = $1', [entity]))
        .toEqual([2]);
      expect(await numbers('SELECT first_chapter_order AS n FROM kg_entity_aliases')).toEqual([2]);
      expect(await numbers('SELECT first_chapter_order AS n FROM kg_plot_threads')).toEqual([2]);
      expect(await numbers('SELECT chapter_order AS n FROM kg_events')).toEqual([2]);
      expect(await numbers('SELECT chapter_order AS n FROM kg_thread_beats')).toEqual([2]);
      expect(await numbers('SELECT chapter_order AS n FROM kg_evidence')).toEqual([2]);
      // Swapped positions of two states / facts / runs that share a unique key.
      expect(await rowsOf('SELECT chapter_order AS n, description FROM kg_entity_states ORDER BY 1'))
        .toEqual([{ n: 2, description: 'at-old-5' }, { n: 3, description: 'at-old-2' }]);
      expect(await rowsOf('SELECT chapter_order AS n, value FROM entity_appearance_facts ORDER BY 1'))
        .toEqual([{ n: 2, value: 'at-old-5' }, { n: 3, value: 'at-old-2' }]);
      expect(await rowsOf(
        'SELECT chapter_order AS n, content_hash FROM kg_extraction_runs WHERE story_id = $1 ORDER BY 1',
      ))
        .toEqual([{ n: 2, content_hash: 'hash-5' }, { n: 3, content_hash: 'hash-2' }]);
      // An end that would now precede its start is cleared.
      expect(await rowsOf(
        'SELECT rel_type, valid_from_chapter AS f, valid_to_chapter AS t FROM kg_relationships ORDER BY 1',
      )).toEqual([{ rel_type: 'ally', f: 3, t: 6 }, { rel_type: 'foe', f: 3, t: null }]);
      expect(await numbers('SELECT first_chapter_order AS n FROM assets')).toEqual([2]);
      expect(await count('chapter_summaries')).toBe(0);
      expect(await numbers('SELECT COUNT(*)::int AS n FROM generated_images')).toEqual([0]);
    });

    it('swaps two chapters that both hold a state for the same entity', async () => {
      await addState(entity, 1, 'one');
      await addState(entity, 2, 'two');

      await reorder([2, 1, 3, 4, 5, 6]).expect(200);

      expect(await rowsOf('SELECT chapter_order AS n, description FROM kg_entity_states ORDER BY 1'))
        .toEqual([{ n: 1, description: 'two' }, { n: 2, description: 'one' }]);
    });

    it('remaps foreshadow links and deletes those whose payoff no longer follows the setup', async () => {
      await addLink(1, 5, 'inverted-not');
      await addLink(4, 5, 'inverted');
      await addLink(2, 6, 'kept');

      await reorder(MOVE_5_TO_2).expect(200);

      expect(await rowsOf(
        `SELECT setup_summary AS s, setup_chapter_order AS a, payoff_chapter_order AS b
         FROM kg_foreshadow_links WHERE story_id = $1 ORDER BY 1`,
      )).toEqual([{ s: 'inverted-not', a: 1, b: 2 }, { s: 'kept', a: 3, b: 6 }]);
    });

    it('never widens what a reader or a classified theory has unlocked', async () => {
      await addKnowledge('needs-4', 4);
      await addKnowledge('needs-6', 6);
      await addKnowledge('unclassified', null);
      await setProgress(4);

      await reorder(MOVE_5_TO_2).expect(200);

      expect(await rowsOf('SELECT content, max_chapter_order AS n FROM external_knowledge ORDER BY content'))
        .toEqual([{ content: 'needs-4', n: 5 }, { content: 'needs-6', n: 6 }, { content: 'unclassified', n: null }]);
      // Old 5 (unread) is now chapter 2, so only chapter 1 is certainly read.
      expect(await numbers('SELECT last_chapter_order AS n FROM reading_progress')).toEqual([1]);
    });

    it('keeps progress when the reader had read everything that moved', async () => {
      await setProgress(5);
      await reorder(MOVE_5_TO_2).expect(200);
      expect(await numbers('SELECT last_chapter_order AS n FROM reading_progress')).toEqual([5]);
    });

    it.each([
      // MOVE_5_TO_2 sends old 2,3,4 to 3,4,5 and old 5 to 2.
      [1, 6, 1, 6], // untouched
      [3, 6, 4, 6], // follows its chapter
      [5, 6, 2, 6], // follows its chapter backwards
      [3, 4, 1, 1], // its chapter moved past what stays unlocked: held at furthest
    ])('current %i of %i becomes %i of %i on reorder', async (current, furthest, c, f) => {
      await readAt(current, furthest);
      await reorder(MOVE_5_TO_2).expect(200);
      expect(await positions()).toEqual({ c, f });
    });

    it('keeps the existing base instead of forcing 1..n', async () => {
      await pool.query('UPDATE chapters SET chapter_order = chapter_order - 1 WHERE story_id = $1', [storyId]);
      await reorder([2, 1, 3, 4, 5, 6]).expect(200);
      expect(await numbers('SELECT chapter_order AS n FROM chapters WHERE story_id = $1 ORDER BY 1'))
        .toEqual([0, 1, 2, 3, 4, 5]);
      expect(await orderOfTitle('C2')).toBe(0);
    });

    it('rejects duplicate, foreign and missing ids with 400', async () => {
      const send = (order: string[]) => request(app).post(`/api/stories/${storyId}/chapters/reorder`).send({ order });
      const ids = chapters.slice(1);
      await send([...ids, ids[0]]).expect(400);
      await send([...ids.slice(1), '11111111-1111-4111-8111-111111111111']).expect(400);
      await send(ids.slice(1)).expect(400);
      expect(await orderOfTitle('C2')).toBe(2);
    });
  });

  describe('reorder progress floor (numbering from 0)', () => {
    /** Chapters 0..3, ids[n] being the chapter that starts at number n. */
    let ids: string[];
    beforeEach(async () => {
      await pool.query('UPDATE chapters SET chapter_order = chapter_order - 1 WHERE story_id = $1', [storyId]);
      await pool.query('DELETE FROM chapters WHERE story_id = $1 AND chapter_order > 3', [storyId]);
      ids = chapters.slice(1, 5);
    });
    const lastToFront = () => request(app).post(`/api/stories/${storyId}/chapters/reorder`)
      .send({ order: [ids[3], ids[0], ids[1], ids[2]] }).expect(200);
    const progress = () => numbers('SELECT last_chapter_order AS n FROM reading_progress WHERE story_id = $1');

    it.each([
      [0, -1], // only the old opening was read, and an unread chapter now precedes it
      [-1, -1],
      [3, 3],
    ])('progress %i becomes %i when the last chapter moves to the front', async (before, after) => {
      await setProgress(before);
      await lastToFront();
      expect(await progress()).toEqual([after]);
    });

    it('serves the floored value from the progress endpoint', async () => {
      await setProgress(0);
      await lastToFront();
      const res = await request(app).get(`/api/stories/${storyId}/progress`).expect(200);
      expect(res.body.lastChapterOrder).toBe(-1);
    });

    it('never raises a stored -1, even where the first chapter is numbered 1', async () => {
      // Highest first, so renumbering 0..3 to 1..4 never collides.
      for (const order of [3, 2, 1, 0]) {
        await pool.query(
          'UPDATE chapters SET chapter_order = $2 + 1 WHERE story_id = $1 AND chapter_order = $2', [storyId, order],
        );
      }
      await setProgress(-1);
      await lastToFront();
      expect(await progress()).toEqual([-1]);
    });
  });

  describe('flagging front matter', () => {
    const flag = (isFrontMatter: boolean) =>
      request(app).patch(`/api/chapters/${chapters[5]}`).send({ isFrontMatter }).expect(200);

    it('drops everything extracted from the chapter', async () => {
      await seedDerived();
      await addLink(1, 5, 'touches');
      await addLink(1, 3, 'untouched');
      // A later chapter also establishes the entity, so it moves there instead of going.
      await insertRow(pool, 'kg_evidence', 'evidence_id', {
        story_id: storyId, subject_type: 'entity', subject_id: entity, chapter_order: 6,
      });

      await flag(true);

      for (const table of ['kg_events', 'kg_thread_beats']) {
        expect(await numbers(`SELECT COUNT(*)::int AS n FROM ${table}`)).toEqual([0]);
      }
      expect(await numbers('SELECT chapter_order AS n FROM kg_entity_states')).toEqual([2]);
      expect(await numbers('SELECT chapter_order AS n FROM entity_appearance_facts')).toEqual([2]);
      expect(await numbers('SELECT chapter_order AS n FROM kg_extraction_runs WHERE story_id = $1')).toEqual([2]);
      expect(await numbers('SELECT chapter_order AS n FROM kg_evidence WHERE story_id = $1')).toEqual([6]);
      expect(await numbers('SELECT first_chapter_order AS n FROM kg_entities WHERE entity_id = $1', [entity]))
        .toEqual([6]);
      expect(await rowsOf('SELECT setup_summary AS s FROM kg_foreshadow_links WHERE story_id = $1'))
        .toEqual([{ s: 'untouched' }]);
      expect(await numbers('SELECT COUNT(*)::int AS n FROM generated_images')).toEqual([0]);
      expect(await count('chapter_summaries')).toBe(0);
    });

    it('leaves the graph alone when unflagging', async () => {
      await pool.query('UPDATE chapters SET is_front_matter = true WHERE chapter_id = $1', [chapters[5]]);
      await seedDerived();
      await flag(false);
      expect(await numbers('SELECT chapter_order AS n FROM kg_events')).toEqual([5]);
    });
  });

  describe('delete', () => {
    it('removes what the chapter contributed and keeps what later chapters re-established', async () => {
      await seedDerived();
      await addLink(1, 5, 'touches');
      await addLink(1, 3, 'untouched');
      await insertRow(pool, 'kg_evidence', 'evidence_id', {
        story_id: storyId, subject_type: 'entity', subject_id: entity, chapter_order: 6,
      });

      await request(app).delete(`/api/chapters/${chapters[5]}`).expect(200);

      for (const table of ['kg_events', 'kg_thread_beats']) {
        expect(await numbers(`SELECT COUNT(*)::int AS n FROM ${table}`)).toEqual([0]);
      }
      expect(await numbers('SELECT chapter_order AS n FROM kg_entity_states')).toEqual([2]);
      expect(await numbers('SELECT chapter_order AS n FROM entity_appearance_facts')).toEqual([2]);
      expect(await numbers('SELECT chapter_order AS n FROM kg_extraction_runs WHERE story_id = $1')).toEqual([2]);
      expect(await numbers('SELECT chapter_order AS n FROM kg_evidence WHERE story_id = $1')).toEqual([6]);
      expect(await numbers('SELECT first_chapter_order AS n FROM kg_entities WHERE entity_id = $1', [entity]))
        .toEqual([6]);
      expect(await rowsOf('SELECT setup_summary AS s FROM kg_foreshadow_links WHERE story_id = $1'))
        .toEqual([{ s: 'untouched' }]);
      expect(await numbers('SELECT first_chapter_order AS n FROM assets')).toEqual([null]);
      expect(await count('chapter_summaries')).toBe(0);
      expect(await numbers('SELECT COUNT(*)::int AS n FROM generated_images')).toEqual([0]);
    });

    it('drops cached image names that came from the deleted chapter, and keeps the others', async () => {
      await insertRow(pool, 'kg_entities', 'entity_id', {
        story_id: storyId, entity_type: 'character', canonical_name: 'Cato', first_chapter_order: 5,
      });
      for (const [href, order, name] of [['a', 6, 'Cato'], ['b', 6, 'Somebody else'], ['c', 2, 'Cato']] as const) {
        await insertRow(pool, 'assets', 'asset_id', {
          story_id: storyId, href, first_chapter_order: order,
          enriched_metadata: JSON.stringify({ characters: [name] }),
        });
      }

      await request(app).delete(`/api/chapters/${chapters[5]}`).expect(200);

      expect(await rowsOf(
        `SELECT href FROM assets WHERE href IN ('a', 'b', 'c') AND enriched_metadata IS NOT NULL ORDER BY href`,
      )).toEqual([{ href: 'b' }, { href: 'c' }]);
    });

    it('reopens the extraction of later chapters whose facts go with the deleted one', async () => {
      const gone = await insertRow(pool, 'kg_entities', 'entity_id', {
        story_id: storyId, entity_type: 'character', canonical_name: 'Cato', first_chapter_order: 5,
      });
      await insertRow(pool, 'kg_entity_states', 'state_id', {
        entity_id: gone, chapter_order: 6, description: 'later',
      });
      for (const order of [2, 6]) {
        await insertRow(pool, 'kg_extraction_runs', 'run_id', {
          story_id: storyId, chapter_order: order, model: 'm', status: 'succeeded',
        });
      }

      await request(app).delete(`/api/chapters/${chapters[5]}`).expect(200);

      expect(await rowsOf(
        'SELECT chapter_order AS n, status FROM kg_extraction_runs WHERE story_id = $1 ORDER BY 1',
      )).toEqual([{ n: 2, status: 'succeeded' }, { n: 6, status: 'pending' }]);
    });

    it('reopens the next chapter that writes an alias first seen in the deleted one', async () => {
      const kept = await insertRow(pool, 'kg_entities', 'entity_id', {
        story_id: storyId, entity_type: 'character', canonical_name: 'Nell', first_chapter_order: 5,
      });
      await insertRow(pool, 'kg_entity_aliases', 'alias_id', {
        entity_id: kept, alias: 'Silver Fox', first_chapter_order: 5,
      });
      await insertRow(pool, 'kg_evidence', 'evidence_id', {
        story_id: storyId, subject_type: 'entity', subject_id: kept, chapter_order: 6,
      });
      await pool.query(
        `UPDATE chapters SET aggregated_text = 'The silver fox ran.' WHERE story_id = $1 AND chapter_order = 6`,
        [storyId],
      );
      await insertRow(pool, 'kg_extraction_runs', 'run_id', {
        story_id: storyId, chapter_order: 6, model: 'm', status: 'succeeded',
      });

      await request(app).delete(`/api/chapters/${chapters[5]}`).expect(200);

      expect(await rowsOf('SELECT status FROM kg_extraction_runs WHERE story_id = $1'))
        .toEqual([{ status: 'pending' }]);
    });

    it('does not leave the last chapter number unlocked for whatever is appended next', async () => {
      await setProgress(6);
      await addKnowledge('needs-6', 6);
      await request(app).delete(`/api/chapters/${chapters[6]}`).expect(200);
      expect(await numbers('SELECT last_chapter_order AS n FROM reading_progress')).toEqual([5]);
      expect(await numbers('SELECT max_chapter_order AS n FROM external_knowledge')).toEqual([null]);
    });

    it('pulls both positions back when the last chapter is deleted', async () => {
      await readAt(6, 6);
      await request(app).delete(`/api/chapters/${chapters[6]}`).expect(200);
      expect(await positions()).toEqual({ c: 5, f: 5 });
    });

    it('leaves an earlier current position alone when the last chapter is deleted', async () => {
      await readAt(2, 6);
      await request(app).delete(`/api/chapters/${chapters[6]}`).expect(200);
      expect(await positions()).toEqual({ c: 2, f: 5 });
    });
  });

  describe('edit', () => {
    const patch = (body: object) => request(app).patch(`/api/chapters/${chapters[5]}`).send(body);
    const seed = async () => {
      await insertRow(pool, 'assets', 'asset_id', { story_id: storyId, href: 'img-5', first_chapter_order: 5 });
      await insertRow(pool, 'chapter_summaries', 'summary_id', {
        story_id: storyId, up_to_chapter: 3, summary_text: 's', model: 'm',
      });
    };

    it('re-anchors assets and drops summaries when front-matter is toggled', async () => {
      await seed();
      await patch({ isFrontMatter: true }).expect(200);
      expect(await numbers('SELECT first_chapter_order AS n FROM assets')).toEqual([null]);
      expect(await count('chapter_summaries')).toBe(0);
      await patch({ isFrontMatter: false }).expect(200);
      expect(await numbers('SELECT first_chapter_order AS n FROM assets')).toEqual([5]);
    });

    it('leaves derived data alone on a rename', async () => {
      await seed();
      await patch({ title: 'Renamed' }).expect(200);
      expect(await count('chapter_summaries')).toBe(1);
    });
  });

  describe('append', () => {
    const TEXT = 'A pasted chapter that is long enough to be embedded.';
    const append = (body: object = { title: 'New', text: TEXT }, id = storyId) =>
      request(app).post(`/api/stories/${id}/chapters`).send(body);
    const vectors = async () => numbers(
      `SELECT COUNT(*)::int AS n FROM block_embeddings e JOIN chapter_blocks b USING (block_id)
       JOIN chapters c USING (chapter_id) WHERE c.story_id = $1`,
    );

    it('commits the chapter, queues embedding and returns the same chapter on retry', async () => {
      const first = await append().expect(202);
      expect(first.body).toMatchObject({ order: 7, blocks: 1 });
      expect(await vectors()).toEqual([0]);
      const second = await append().expect(202);

      expect(second.body).toEqual(first.body);
      expect(await count('chapters')).toBe(7);
      expect(vi.mocked(queue.enqueueEmbedChapter).mock.calls.map((c) => c[0]))
        .toEqual([first.body.jobId, first.body.jobId]);
    });

    it('two concurrent identical requests add one chapter', async () => {
      const [a, b] = await Promise.all([append(), append()]);
      expect(a.body.chapterId).toBe(b.body.chapterId);
      expect(await count('chapters')).toBe(7);
    });

    it('the job embeds the blocks once; a later retry queues nothing', async () => {
      const { body } = await append().expect(202);
      const data = vi.mocked(queue.enqueueEmbedChapter).mock.calls[0][1];

      await embed.runEmbedChapter(body.jobId, data);
      await embed.runEmbedChapter(body.jobId, data);
      expect(await vectors()).toEqual([1]);
      expect((await request(app).get(`/api/jobs/${body.jobId}`)).body.job.status).toBe('completed');

      vi.mocked(queue.enqueueEmbedChapter).mockClear();
      expect((await append().expect(202)).body.jobId).toBe(body.jobId);
      expect(queue.enqueueEmbedChapter).not.toHaveBeenCalled();
    });

    it('a failed embedding job is replaced on retry and the new one embeds', async () => {
      const first = await append().expect(202);
      const data = vi.mocked(queue.enqueueEmbedChapter).mock.calls[0][1];
      vi.mocked(llm.generateEmbedding).mockRejectedValueOnce(new Error('embedding API down'));

      await expect(embed.runEmbedChapter(first.body.jobId, data)).rejects.toThrow('embedding API down');
      expect((await request(app).get(`/api/jobs/${first.body.jobId}`)).body.job.status).toBe('failed');

      const second = await append().expect(202);
      expect(second.body.chapterId).toBe(first.body.chapterId);
      expect(second.body.jobId).not.toBe(first.body.jobId);
      await embed.runEmbedChapter(second.body.jobId, data);
      expect(await vectors()).toEqual([1]);
      expect((await request(app).get(`/api/jobs/${second.body.jobId}`)).body.job.status).toBe('completed');
    });

    it('a failed attempt with retries left stays pending, and the retry clears its error', async () => {
      const { body } = await append().expect(202);
      const data = vi.mocked(queue.enqueueEmbedChapter).mock.calls[0][1];
      vi.mocked(llm.generateEmbedding).mockRejectedValueOnce(new Error('embedding API down'));
      const job = async () => (await request(app).get(`/api/jobs/${body.jobId}`)).body.job;

      await expect(embed.runEmbedChapter(body.jobId, data, undefined, true)).rejects.toThrow('embedding API down');
      expect((await job()).status).toBe('queued');

      await embed.runEmbedChapter(body.jobId, data);
      expect(await job()).toMatchObject({ status: 'completed' });
      expect((await job()).error ?? null).toBeNull();
    });

    it('a retry after a failed enqueue gets a fresh job for the same chapter', async () => {
      vi.mocked(queue.enqueueEmbedChapter).mockRejectedValueOnce(new Error('queue down'));
      await append().expect(500);
      const retried = await append().expect(202);

      expect(await count('chapters')).toBe(7);
      expect((await request(app).get(`/api/jobs/${retried.body.jobId}`)).body.job.status).toBe('queued');
    });

    it('the same text in another story is a separate chapter', async () => {
      const other = await insertRow(pool, 'stories', 'story_id', { title: 'O' });
      const a = await append().expect(202);
      const b = await append(undefined, other).expect(202);
      expect(b.body.chapterId).not.toBe(a.body.chapterId);
      expect(b.body.order).toBe(1);
    });

    it('answers 404 for an unknown story on append and estimate', async () => {
      const unknown = '22222222-2222-4222-8222-222222222222';
      await append(undefined, unknown).expect(404);
      await request(app).post(`/api/stories/${unknown}/chapters/estimate`).send({ text: TEXT }).expect(404);
      await request(app).post(`/api/stories/${storyId}/chapters/estimate`).send({ text: TEXT }).expect(200);
    });
  });
});
