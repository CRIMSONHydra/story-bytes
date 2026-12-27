/**
 * Spoiler canary sweep against a real Postgres. Every reader endpoint is called at the boundary;
 * no `FUTURE_CANARY_*` string may come back. Generation echoes its prompt (see llmMock), so this
 * also covers what reaches the model.
 *
 * Cases prefixed with an audit finding id (S1, S3, ...) are regressions for that finding.
 *
 * Out of scope: future chapter titles in chapter lists (visible by maintainer decision),
 * GET /chapters/:id for a future chapter (the reader choosing to read ahead), and the image-by-id
 * routes, which take no boundary.
 */

import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { BOUNDARY, PAST_MARKER, seedCanaryStory, type CanaryStory } from './fixtures';
import { MAIN_MODEL } from '../config/models';
import { insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';

vi.mock('../services/llm', () => import('./llmMock.js'));
vi.mock('../services/generator', () => ({ generateImage: vi.fn() }));
// The echo mock puts the whole prompt in the answer. A guard fallback would hide what reached the
// model, so the lexical guard is off here; futureEntityGuard.int.test.ts covers it.
vi.mock('../services/answerGuard', async (original) => ({
  ...(await original<typeof import('../services/answerGuard')>()),
  checkFutureEntityMentions: async () => false,
}));

const hasDb = Boolean(process.env.TEST_DATABASE_URL);
if (!hasDb) process.stderr.write('Skipping integration suite: TEST_DATABASE_URL is not set.\n');

/** Distinct planted tags present anywhere in a response body. */
const leaks = (body: unknown): string[] => [
  ...new Set((JSON.stringify(body).match(/FUTURE_CANARY_[a-z0-9_]+/g) ?? []).map((m) => m.slice(14))),
].sort();

/** Tags belonging to one of the given finding's planting sites. */
const only = (tags: string[], pattern: RegExp): string[] => tags.filter((t) => pattern.test(t));
const except = (tags: string[], ...patterns: RegExp[]): string[] =>
  tags.filter((t) => !patterns.some((p) => p.test(t)));

const S1 = /^later_volume_/;
const S5_NULL = /^asset_null_chapter_/;
const S5_UNLINKED = /^asset_unlinked_future_/;
const S6 = /^toc_listing/;
const S7 = /^blocked_setup_summary/;
const VISIBLE_TITLES = /^(later_volume_|future_)title/;

describe.skipIf(!hasDb)('spoiler canary sweep (real Postgres)', () => {
  let pool: Pool;
  let app: Express;
  /** Series with volume_number set. */
  let story: CanaryStory;
  /** Series with volume_number NULL, as ingestion writes it today. */
  let unnumbered: CanaryStory;

  beforeAll(async () => {
    ({ pool } = await setupIntegrationDb());
    story = await seedCanaryStory(pool);
    unnumbered = await seedCanaryStory(pool, { volumeNumbers: false });
    const { createApp } = await import('../app.js');
    app = createApp();
  });

  afterAll(async () => {
    await teardownIntegrationDb();
  });

  // Summaries are cached: drop what earlier tests generated, keeping the planted later-boundary row.
  beforeEach(async () => {
    await pool.query(
      `DELETE FROM chapter_summaries WHERE story_id = ANY($1::uuid[]) AND summary_text NOT LIKE '%FUTURE_CANARY%'`,
      [[...story.seriesIds, ...unnumbered.seriesIds]],
    );
  });

  const get = async (path: string) => {
    const res = await request(app).get(`/api${path}`);
    expect(res.status).toBe(200);
    return res.body;
  };
  const post = async (path: string, body: object) => {
    const res = await request(app).post(`/api${path}`).send(body);
    expect(res.status).toBe(200);
    return res.body;
  };
  const chat = (extra: object = {}, target: CanaryStory = story) =>
    post('/chat', { query: 'Aria lantern', storyId: target.storyId, currentChapter: BOUNDARY, ...extra });
  const summaryChat = () => chat({ query: 'recap Aria lantern' });
  const summarize = () => post(`/stories/${story.storyId}/summarize`, { upToChapter: BOUNDARY });
  const recap = () => get(`/stories/${story.storyId}/recap?upToChapter=${BOUNDARY}&foreshadow=1`);

  describe('fixtures', () => {
    it('plants a canary in every reader-visible table', async () => {
      const columns: [string, string][] = [
        ['chapters', 'aggregated_text'], ['chapter_blocks', 'text_content'], ['assets', 'visual_description'],
        ['assets', 'enriched_metadata'], ['kg_entities', 'canonical_name'], ['kg_entity_aliases', 'alias'],
        ['kg_entity_states', 'description'], ['kg_relationships', 'rel_type'], ['kg_events', 'title'],
        ['kg_evidence', 'quote'], ['kg_plot_threads', 'name'], ['kg_thread_beats', 'description'],
        ['kg_foreshadow_links', 'setup_summary'], ['kg_foreshadow_links', 'emphasis_hint'],
        ['kg_foreshadow_links', 'payoff_summary'], ['external_knowledge', 'content'],
        ['chapter_summaries', 'summary_text'], ['entity_appearance_facts', 'value'],
        ['generated_images', 'prompt'],
      ];
      for (const [table, column] of columns) {
        const { rows } = await pool.query(
          `SELECT 1 FROM ${table} WHERE ${column}::text LIKE '%FUTURE_CANARY%' LIMIT 1`,
        );
        expect(rows, `${table}.${column}`).toHaveLength(1);
      }
      // Embedding tables carry no text: check each has a vector pointing at canary content.
      const embedded: [string, string, string, string][] = [
        ['block_embeddings', 'chapter_blocks', 'block_id', 'text_content'],
        ['asset_embeddings', 'assets', 'asset_id', 'visual_description'],
        ['knowledge_embeddings', 'external_knowledge', 'knowledge_id', 'content'],
      ];
      for (const [vectors, source, key, column] of embedded) {
        const { rows } = await pool.query(
          `SELECT 1 FROM ${vectors} JOIN ${source} USING (${key}) WHERE ${column} LIKE '%FUTURE_CANARY%' LIMIT 1`,
        );
        expect(rows, vectors).toHaveLength(1);
      }
    });
  });

  describe('POST /chat', () => {
    // Positive controls. rag.ts only logs graph and foreshadowing query errors, so without these a
    // broken query would make the matching canary checks pass without testing anything.
    const BLOCKS = [`${PAST_MARKER}_vol2`, `${PAST_MARKER}_asset_description`];
    // Entity alias, state and relationship.
    // The last two are facts of the first volume, reached through the series identity.
    const GRAPH = ['The Scout', 'Exhausted but travelling', 'travels_with', 'They share a boat', 'apprentice_of', 'Old Tam'];
    // Foreshadow seed (setup + hint) and open thread with its latest visible beat.
    const FORESHADOW = ['Aria notices soot on the lantern', 'Keep an eye on the soot', 'The Lantern: The lantern flickers'];
    const EXTERNAL = [`${PAST_MARKER}_theory`];
    const expectVisible = (answer: string, strings: string[]) => {
      for (const text of strings) expect(answer).toContain(text);
    };

    it.each([
      ['recall', [...BLOCKS, ...GRAPH]],
      ['theory', [...BLOCKS, ...GRAPH, ...EXTERNAL]],
      ['foreshadowing', [...BLOCKS, ...GRAPH, ...FORESHADOW]],
    ])('%s mode leaks nothing beyond the known findings', async (mode, visible) => {
      const body = await chat({ mode });
      expectVisible(body.answer, visible);
      expect(body.sources.length).toBeGreaterThan(0);
      expect(except(leaks(body), S7)).toEqual([]);
    });

    it('offers the already-read illustration and theory', async () => {
      const body = await chat({ mode: 'theory' });
      expect(JSON.stringify(body.images)).toContain(`${PAST_MARKER}_asset`);
      expect(body.externalSources).toHaveLength(1);
    });

    it('falls back to saved progress when currentChapter is omitted', async () => {
      const body = await chat({ currentChapter: undefined });
      expectVisible(body.answer, [...BLOCKS, ...GRAPH]);
      expect(except(leaks(body))).toEqual([]);
    });

    it('S3: without a storyId, no unread content is retrieved', async () => {
      const res = await request(app).post('/api/chat').send({ query: 'Aria lantern' });
      expect(res.status).toBeLessThan(500);
      expect(leaks(res.body)).toEqual([]);
    });

    it('S5: an image with no anchoring chapter is hidden', async () => {
      expect(only(leaks(await chat()), S5_NULL)).toEqual([]);
    });

    it('S5: an image anchored past the boundary is hidden without a block link', async () => {
      expect(only(leaks(await chat()), S5_UNLINKED)).toEqual([]);
    });

    it('S6: the table of contents never reaches the model', async () => {
      expect(only(leaks(await chat()), S6)).toEqual([]);
    });

    it('S7: a guard-blocked setup summary never reaches the model', async () => {
      expect(only(leaks(await chat({ mode: 'foreshadowing' })), S7)).toEqual([]);
    });

    it('S1: an unnumbered later volume is not treated as already read', async () => {
      expect(only(leaks(await chat({}, unnumbered)), S1)).toEqual([]);
    });

    it('summary intent leaks nothing beyond the known findings', async () => {
      const body = await summaryChat();
      expect(body.answer).toContain(`${PAST_MARKER}_vol1`);
      expect(body.answer).toContain(`${PAST_MARKER}_vol2`);
      expect(except(leaks(body))).toEqual([]);
    });

    it('S1: a summary does not include a later volume that sorts earlier by title', async () => {
      expect(only(leaks(await summaryChat()), S1)).toEqual([]);
    });

    it('S6: a summary is not built from the table of contents', async () => {
      expect(only(leaks(await summaryChat()), S6)).toEqual([]);
    });
  });

  describe('summaries', () => {
    it('POST /summarize stays within the boundary and ignores a later cached summary', async () => {
      const body = await summarize();
      expect(body.summary).toContain(`${PAST_MARKER}_vol2`);
      expect(except(leaks(body))).toEqual([]);
    });

    it('clamps a boundary past the last chapter before caching', async () => {
      const body = await post(`/stories/${story.seriesIds[0]}/summarize`, { upToChapter: 999 });
      expect(body.summary).toContain(`${PAST_MARKER}_vol1`);
      expect(body.upToChapter).toBe(2);
      const { rows } = await pool.query(
        'SELECT up_to_chapter FROM chapter_summaries WHERE story_id = $1', [story.seriesIds[0]],
      );
      expect(rows).toEqual([{ up_to_chapter: 2 }]);
    });

    it('does not serve a summary cached under the previous prompt', async () => {
      await insertRow(pool, 'chapter_summaries', 'summary_id', {
        story_id: story.storyId, up_to_chapter: BOUNDARY, summary_text: 'FUTURE_CANARY_old_prompt', model: MAIN_MODEL,
      });
      expect(leaks(await summarize())).toEqual([]);
    });

    it('GET /recap clamps upToChapter to the last chapter', async () => {
      const body = await get(`/stories/${story.seriesIds[0]}/recap?upToChapter=999`);
      expect(body.upToChapter).toBe(2);
    });

    it('S6: POST /summarize excludes the table of contents', async () => {
      expect(only(leaks(await summarize()), S6)).toEqual([]);
    });

    it('GET /recap leaks nothing beyond the known findings', async () => {
      const body = await recap();
      expect(body.storySoFar).toContain(`${PAST_MARKER}_vol1`);
      expect(body.storySoFar).toContain(`${PAST_MARKER}_vol2`);
      expect(body.recentChapters).toHaveLength(3);
      expect(body.mainCast.length).toBeGreaterThan(0);
      expect(body.openThreads.length).toBeGreaterThan(0);
      expect(body.foreshadowing.length).toBeGreaterThan(0);
      expect(body.lastEvent.title).toBe('The crossing');
      expect(except(leaks(body), S7)).toEqual([]);
    });

    it('GET /recap without upToChapter uses saved progress', async () => {
      const body = await get(`/stories/${story.storyId}/recap`);
      expect(body.upToChapter).toBe(BOUNDARY);
      expect(except(leaks(body))).toEqual([]);
    });

    it('S6: GET /recap story-so-far excludes the table of contents', async () => {
      expect(only(leaks(await recap()), S6)).toEqual([]);
    });

    it('S7: GET /recap does not show a guard-blocked setup summary', async () => {
      expect(only(leaks(await recap()), S7)).toEqual([]);
    });
  });

  describe('knowledge graph and cast', () => {
    const at = `upToChapter=${BOUNDARY}`;

    it('GET /graph shows only revealed entities and edges', async () => {
      const body = await get(`/stories/${story.storyId}/graph?${at}`);
      expect(body.entities.map((e: { name: string }) => e.name).sort()).toEqual(['Aria', 'Bram', 'Old Tam']);
      expect(body.edges).toHaveLength(2);
      expect(leaks(body)).toEqual([]);
    });

    it('GET /entities lists only revealed entities and never matches a future alias', async () => {
      const all = await get(`/stories/${story.storyId}/entities?${at}`);
      expect(all.entities).toHaveLength(3);
      expect(leaks(all)).toEqual([]);
      const searched = await get(`/stories/${story.storyId}/entities?${at}&q=future_canary`);
      expect(searched.entities).toEqual([]);
      const found = await get(`/stories/${story.storyId}/entities?${at}&q=Aria`);
      expect(found.entities.map((e: { name: string }) => e.name)).toEqual(['Aria']);
      expect(leaks(found)).toEqual([]);
    });

    it('GET /entities/:id hides later aliases, states, edges, events and evidence', async () => {
      const body = await get(`/entities/${story.visibleEntityId}?${at}`);
      expect(body.entity.name).toBe('Aria');
      expect(body.states).toHaveLength(2);
      expect(body.edges).toHaveLength(2);
      expect(body.events).toHaveLength(1);
      expect(body.evidence).toHaveLength(1);
      expect(leaks(body)).toEqual([]);
    });

    it('GET /entities/:id answers 404 for an unrevealed entity', async () => {
      const res = await request(app).get(`/api/entities/${story.futureEntityId}?${at}`);
      expect(res.status).toBe(404);
      expect(leaks(res.body)).toEqual([]);
    });

    it('GET /threads shows only beats up to the boundary', async () => {
      const body = await get(`/stories/${story.storyId}/threads?${at}`);
      expect(body.threads).toHaveLength(1);
      expect(body.threads[0].status).toBe('open');
      expect(leaks(body)).toEqual([]);
    });

    it('GET /cast lists only revealed characters', async () => {
      const body = await get(`/stories/${story.storyId}/cast?${at}`);
      expect(body.cast).toHaveLength(3);
      expect(leaks(body)).toEqual([]);
    });

    it.each(['graph', 'entities', 'threads', 'cast'])('GET /%s without upToChapter is refused', async (path) => {
      const res = await request(app).get(`/api/stories/${story.storyId}/${path}`);
      expect(res.status).toBe(400);
      expect(leaks(res.body)).toEqual([]);
    });
  });

  describe('reading and listing endpoints', () => {
    it('GET /series-chapters carries no story content (titles are visible by design)', async () => {
      const body = await get(`/stories/${story.storyId}/series-chapters`);
      expect(body).toHaveLength(4);
      expect(except(leaks(body), VISIBLE_TITLES)).toEqual([]);
    });

    it('S1: GET /series-chapters lists volumes in reading order', async () => {
      const body: { story_id: string; volume_number: number | null }[] =
        await get(`/stories/${story.storyId}/series-chapters`);
      expect(body.map((v) => v.story_id)).toEqual(story.seriesIds);
      expect(body.map((v) => v.volume_number)).toEqual([1, 2, 3, 10]);
    });

    it('the admin story list carries volume numbers, null for an unnumbered one', async () => {
      const listed: { story_id: string; volume_number: number | null }[] = await get('/admin/stories');
      const number = (id: string) => listed.find((s) => s.story_id === id)?.volume_number;
      expect(story.seriesIds.map(number)).toEqual([1, 2, 3, 10]);
      expect(unnumbered.seriesIds.map(number)).toEqual([null, null, null, null]);
    });

    it.each(['chapters', 'chapters/manage'])('GET /stories/:id/%s carries no story content', async (path) => {
      const body = await get(`/stories/${story.storyId}/${path}`);
      expect(except(leaks(body), VISIBLE_TITLES)).toEqual([]);
    });

    it('GET /chapters/:id for a read chapter returns that chapter only', async () => {
      const body = await get(`/chapters/${story.pastChapterId}`);
      expect(body.blocks.length).toBeGreaterThan(0);
      expect(leaks(body)).toEqual([]);
    });

    it('has a theory submission to sweep', async () => {
      const body = await get(`/stories/${story.storyId}/theories`);
      expect(JSON.stringify(body)).toContain('completed');
    });

    it.each(['progress', 'theories'])('GET /stories/:id/%s carries no story content', async (path) => {
      expect(leaks(await get(`/stories/${story.storyId}/${path}`))).toEqual([]);
    });

    it('GET /stories and /stories/:id carry no story content', async () => {
      expect(leaks(await get('/stories'))).toEqual([]);
      expect(leaks(await get(`/stories/${story.storyId}`))).toEqual([]);
    });
  });
});
