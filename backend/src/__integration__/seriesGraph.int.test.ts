/** One character across three volumes, read from each of them, against a real Postgres. */

import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { linkSameAs } from './graphFixtures';
import { insertChapter, insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';

vi.mock('../services/llm', () => import('./llmMock.js'));
vi.mock('../services/generator', () => ({ generateImage: vi.fn() }));

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

interface Named { entityId: string; name: string; aliases: string[] }

describe.skipIf(!hasDb)('series-wide graph (real Postgres)', () => {
  let pool: Pool;
  let app: Express;
  const volumes: string[] = [];
  const ids: Record<string, string> = {};

  const entity = (volume: number, name: string, first: number): Promise<string> =>
    insertRow(pool, 'kg_entities', 'entity_id', {
      story_id: volumes[volume - 1], entity_type: 'character', canonical_name: name, first_chapter_order: first,
    });
  const state = (entityId: string, chapter: number, description: string) =>
    insertRow(pool, 'kg_entity_states', 'state_id', { entity_id: entityId, chapter_order: chapter, description });
  const relationship = (volume: number, source: string, target: string, type: string, from: number) =>
    insertRow(pool, 'kg_relationships', 'rel_id', {
      story_id: volumes[volume - 1], source_entity_id: source, target_entity_id: target,
      rel_type: type, valid_from_chapter: from,
    });
  const hair = (entityId: string, chapter: number, value: string) =>
    insertRow(pool, 'entity_appearance_facts', 'fact_id', {
      entity_id: entityId, chapter_order: chapter, fact_type: 'hair', value,
    });
  const beat = async (volume: number, chapter: number, kind: string) => {
    const threadId = await insertRow(pool, 'kg_plot_threads', 'thread_id', {
      story_id: volumes[volume - 1], name: 'The Letter', first_chapter_order: chapter,
    });
    await insertRow(pool, 'kg_thread_beats', 'beat_id', {
      thread_id: threadId, chapter_order: chapter, beat_kind: kind, description: `letter ${kind}`,
    });
  };

  beforeAll(async () => {
    ({ pool } = await setupIntegrationDb());
    for (const volume of [1, 2, 3]) {
      const storyId = await insertRow(pool, 'stories', 'story_id', {
        external_id: `series-graph-${volume}`, title: `Saga ${volume}`, series_title: 'Series Graph Saga',
        volume_number: volume,
      });
      volumes.push(storyId);
      for (const order of [0, 1, 2, 3]) {
        await insertChapter(pool, storyId, order, { title: `Chapter ${order}`, text: `Volume ${volume} text ${order}.` });
      }
    }
    ids.paul1 = await entity(1, 'Paul Greyrat', 1);
    ids.zenith = await entity(1, 'Zenith', 1);
    ids.paul2 = await entity(2, 'Paul', 0);
    ids.paul3 = await entity(3, 'Paul', 1);
    ids.norn = await entity(3, 'Norn', 0);
    await linkSameAs(pool, ids.paul1, ids.paul2);
    await linkSameAs(pool, ids.paul1, ids.paul3);
    await insertRow(pool, 'kg_entity_aliases', 'alias_id', {
      entity_id: ids.paul1, alias: 'Dad', first_chapter_order: 2,
    });
    await state(ids.paul1, 3, 'A village knight');
    await state(ids.paul2, 3, 'Heading north');
    await relationship(1, ids.paul1, ids.zenith, 'married_to', 1);
    await hair(ids.paul1, 1, 'brown');
    await hair(ids.paul2, 3, 'grey');
    await beat(1, 1, 'setup');
    await beat(2, 2, 'payoff');
    const eventId = await insertRow(pool, 'kg_events', 'event_id', {
      story_id: volumes[0], chapter_order: 3, title: 'The departure',
    });
    await pool.query('INSERT INTO kg_event_participants (event_id, entity_id) VALUES ($1, $2)', [eventId, ids.paul1]);
    await insertRow(pool, 'kg_evidence', 'evidence_id', {
      subject_type: 'entity', subject_id: ids.paul1, story_id: volumes[0], chapter_order: 1, quote: 'Paul laughed.',
    });
    const { createApp } = await import('../app.js');
    app = createApp();
  });

  afterAll(async () => {
    await teardownIntegrationDb();
  });

  const get = async (path: string) => {
    const res = await request(app).get(`/api${path}`);
    expect(res.status).toBe(200);
    return res.body;
  };
  const read = (volume: number, path: string, upTo: number) =>
    get(`/stories/${volumes[volume - 1]}/${path}?upToChapter=${upTo}`);
  const names = (list: Named[]) => list.map((e) => e.name).sort();

  it('shows Paul of volumes 1 and 2 as one node at volume 2 chapter 0', async () => {
    const body = await read(2, 'graph', 0);
    expect(names(body.entities)).toEqual(['Paul', 'Zenith']);
    const paul = body.entities.find((e: Named) => e.name === 'Paul');
    expect(paul).toMatchObject({
      aliases: ['Dad', 'Paul Greyrat'], latestState: 'A village knight', firstChapter: 1, volume: 1, degree: 1,
    });
    expect(body.edges).toEqual([expect.objectContaining({
      sourceId: paul.entityId, relType: 'married_to', sinceChapter: 1, sinceVolume: 1,
    })]);
    expect(JSON.stringify(body)).not.toContain('Heading north');
  });

  it('keeps volume 1 bounded by its own chapters', async () => {
    const body = await read(1, 'graph', 1);
    const paul = body.entities.find((e: Named) => e.name === 'Paul Greyrat');
    expect(paul).toMatchObject({ aliases: [], latestState: null });
    expect(paul.volume).toBeUndefined();
  });

  it('never returns an entity first seen in a later volume', async () => {
    for (const path of ['graph', 'entities', 'cast']) {
      expect(JSON.stringify(await read(2, path, 3))).not.toContain('Norn');
    }
    const res = await request(app).get(`/api/entities/${ids.norn}?upToChapter=3&storyId=${volumes[1]}`);
    expect(res.status).toBe(404);
    expect(names((await read(3, 'graph', 0)).entities)).toContain('Norn');
  });

  it('finds the merged node by a prior volume name', async () => {
    const body = await get(`/stories/${volumes[1]}/entities?upToChapter=0&q=greyrat`);
    expect(names(body.entities)).toEqual(['Paul']);
  });

  it('gives the detail of the whole identity from any of its rows', async () => {
    const body = await get(`/entities/${ids.paul1}?upToChapter=3&storyId=${volumes[1]}`);
    expect(body.entity).toMatchObject({ entityId: ids.paul2, name: 'Paul', volume: 1 });
    expect(body.states).toEqual([
      { chapter: 3, description: 'A village knight', status: null, volume: 1 },
      { chapter: 3, description: 'Heading north', status: null },
    ]);
    expect(body.events).toEqual([expect.objectContaining({ title: 'The departure', volume: 1 })]);
    expect(body.evidence).toEqual([expect.objectContaining({ quote: 'Paul laughed.', volume: 1, storyId: volumes[0] })]);
    expect(body.edges).toHaveLength(1);
  });

  it('lists one cast member, whose canon follows the reading position', async () => {
    const canon = await import('../services/canon.js');
    const at = async (upTo: number) => (await canon.getEntityCanon(
      [ids.paul1, ids.paul2, ids.paul3], { storyId: volumes[1], priorVolumeIds: [volumes[0]], maxChapterOrder: upTo },
    )).facts;
    expect(await at(0)).toEqual([{ factType: 'hair', value: 'brown' }]);
    expect(await at(3)).toEqual([{ factType: 'hair', value: 'grey' }]);
    expect(names((await read(2, 'cast', 0)).cast)).toEqual(['Paul', 'Zenith']);
  });

  it('resolves a thread of volume 1 once volume 2 pays it off', async () => {
    expect((await read(2, 'threads', 1)).threads).toEqual([expect.objectContaining({ status: 'open' })]);
    const { threads } = await read(2, 'threads', 2);
    expect(threads).toHaveLength(1);
    expect(threads[0].status).toBe('resolved');
    expect(threads[0].beats.map((b: { volume?: number }) => b.volume)).toEqual([1, undefined]);
  });

  it('carries the prior volume into the recap', async () => {
    const body = await get(`/stories/${volumes[1]}/recap?upToChapter=0`);
    expect(body.meta.hasGraph).toBe(true);
    expect(body.lastEvent).toMatchObject({ title: 'The departure', chapterOrder: 3, volume: 1 });
    expect(names(body.mainCast)).toEqual(['Paul', 'Zenith']);
    expect(body.openThreads).toEqual([{ name: 'The Letter', latestBeat: 'letter setup' }]);
  });

  it('puts prior-volume facts in the chat graph context', async () => {
    const res = await request(app).post('/api/chat')
      .send({ query: 'Who is Paul Greyrat?', storyId: volumes[1], currentChapter: 0 });
    expect(res.body.answer).toContain('married_to -> Zenith (since Vol. 1 Ch. 1)');
  });

  it('guards summaries against the reader, not against each prior volume', async () => {
    // Volume 1's text names Zed, an entity whose first row is in volume 2: known to a volume 2 reader only.
    await entity(2, 'Zedekiah', 0);
    await pool.query(
      `UPDATE chapters SET aggregated_text = 'Zedekiah waited.' WHERE story_id = $1 AND chapter_order = 3`,
      [volumes[0]],
    );
    await pool.query('DELETE FROM chapter_summaries'); // the recap above cached the old text
    const { summarizeSeriesSoFar, SUMMARY_FALLBACK } = await import('../services/summaryService.js');
    const summary = await summarizeSeriesSoFar(volumes[1], 0);
    expect(summary).toContain('Zedekiah waited.');
    expect(summary).not.toContain(SUMMARY_FALLBACK);
  });

  it('counts a shorter name of a linked character as known', async () => {
    const guard = await import('../services/answerGuard.js');
    const kirk = await entity(1, 'Roland Kirkland', 1);
    const later = await entity(3, 'Kirkland', 0);
    await insertRow(pool, 'kg_entity_aliases', 'alias_id', {
      entity_id: later, alias: 'Nightblade', first_chapter_order: 0,
    });
    expect(await guard.checkFutureEntityMentions('Kirkland nodded.', volumes[1], 0)).toBe(true);
    await linkSameAs(pool, kirk, later);
    expect(await guard.checkFutureEntityMentions('Kirkland nodded.', volumes[1], 0)).toBe(false);
    expect(await guard.checkFutureEntityMentions('The Nightblade nodded.', volumes[1], 0)).toBe(true);
  });
});
