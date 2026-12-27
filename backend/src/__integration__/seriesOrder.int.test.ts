/** The single volume-ordering rule (volume_number; NULL is never prior), against a real Postgres. */

import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { insertAsset, insertChapter, insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';
import { BENIGN_SEED, QUERY_SEED } from './vectors';

vi.mock('../services/llm', () => import('./llmMock.js'));
vi.mock('../services/generator', () => ({ generateImage: vi.fn() }));

const hasDb = Boolean(process.env.TEST_DATABASE_URL);
const SERIES = 'Ordering Saga';

describe.skipIf(!hasDb)('series volume ordering (real Postgres)', () => {
  let pool: Pool;
  let app: Express;
  let scope: typeof import('../services/spoilerScope');
  let retrieval: typeof import('../services/retrieval');
  let v1: string;
  let v2: string;
  let v10: string;
  /** Titled like a volume, but with no volume_number. */
  let unnumbered: string;
  let standalone: string;

  const addStory = async (title: string, volume: number | null, series: string | null = SERIES) => {
    const id = await insertRow(pool, 'stories', 'story_id', {
      external_id: title, title, series_title: series, volume_number: volume,
    });
    await insertChapter(pool, id, 1, { title: 'One', text: `TEXT_OF<${title}> Aria walked.` });
    return id;
  };

  beforeAll(async () => {
    ({ pool } = await setupIntegrationDb());
    // Inserted out of order so creation order cannot pass for reading order.
    v10 = await addStory('Saga, Vol. 10', 10);
    unnumbered = await addStory('Saga, Vol. 1.5', null);
    v2 = await addStory('Saga, Vol. 2', 2);
    v1 = await addStory('Saga, Vol. 1', 1);
    standalone = await addStory('Alone', 1, null);
    scope = await import('../services/spoilerScope.js');
    retrieval = await import('../services/retrieval.js');
    const { createApp } = await import('../app.js');
    app = createApp();
  });

  afterAll(async () => {
    await teardownIntegrationDb();
  });

  const summaryChat = async (storyId: string): Promise<string> => {
    const res = await request(app).post('/api/chat')
      .send({ query: 'recap please', storyId, currentChapter: 1 });
    expect(res.status).toBe(200);
    return res.body.answer;
  };
  const included = (text: string): string[] =>
    [...new Set([...text.matchAll(/TEXT_OF<([^>]+)>/g)].map((m) => m[1]))];

  it('orders volumes by number, unnumbered last', async () => {
    const volumes = await scope.listSeriesVolumes(v2);
    expect(volumes.map((v) => [v.storyId, v.volumeNumber])).toEqual(
      [[v1, 1], [v2, 2], [v10, 10], [unnumbered, null]],
    );
    expect(await scope.listSeriesVolumes(standalone)).toEqual([]);
  });

  it('takes only strictly lower numbers as prior; NULL sees nothing and is never prior', async () => {
    expect(await scope.getPriorVolumeIds(v2)).toEqual([v1]);
    expect(await scope.getPriorVolumeIds(v10)).toEqual([v1, v2]);
    expect(await scope.getPriorVolumeIds(v1)).toEqual([]);
    expect(await scope.getPriorVolumeIds(unnumbered)).toEqual([]);
    expect(await scope.getPriorVolumeIds(standalone)).toEqual([]);
  });

  it('lists series chapters and the series entry point in reading order', async () => {
    const chapters = await request(app).get(`/api/stories/${v10}/series-chapters`);
    expect(chapters.body.map((v: { story_id: string }) => v.story_id)).toEqual([v1, v2, v10, unnumbered]);
    const series = await request(app).get('/api/series');
    expect(series.body).toEqual([{ series_title: SERIES, story_count: 4, first_story_id: v1 }]);
  });

  it('summarizes only prior volumes, never an unnumbered sibling', async () => {
    expect(included(await summaryChat(v2))).toEqual(['Saga, Vol. 1', 'Saga, Vol. 2']);
    expect(included(await summaryChat(unnumbered))).toEqual(['Saga, Vol. 1.5']);
  });

  it('includes prior volumes in the recap story-so-far', async () => {
    const res = await request(app).get(`/api/stories/${v2}/recap?upToChapter=1`);
    expect(included(res.body.storySoFar)).toEqual(['Saga, Vol. 1', 'Saga, Vol. 2']);
  });

  it('returns an image shared by several volumes once, from the nearest asset', async () => {
    await insertAsset(pool, v1, 'shared.jpg', 'far_copy', 1, BENIGN_SEED);
    await insertAsset(pool, v2, 'shared.jpg', 'near_copy', 1, QUERY_SEED);
    await insertAsset(pool, v1, 'other.jpg', 'other', 1, BENIGN_SEED);
    const { FAKE_VECTOR } = await import('./vectors.js');
    const images = await retrieval.findRelevantImages(FAKE_VECTOR(QUERY_SEED), await scope.resolveSpoilerScope(v2, 1));
    expect(images.map((i) => [i.href, i.visual_description])).toEqual(
      [['shared.jpg', 'near_copy_description'], ['other.jpg', 'other_description']],
    );
  });

  it('PATCH sets the volume number that ordering then uses', async () => {
    const patch = (body: object) => request(app).patch(`/api/admin/stories/${unnumbered}`).send(body);

    const numbered = await patch({ volumeNumber: 3 });
    expect(numbered.body).toMatchObject({ series_title: SERIES, volume_number: 3 });
    expect(await scope.getPriorVolumeIds(v10)).toEqual([v1, v2, unnumbered]);

    const removed = await patch({ seriesTitle: null });
    expect(removed.body).toMatchObject({ series_title: null, volume_number: 3 });
    expect(await scope.getPriorVolumeIds(v10)).toEqual([v1, v2]);
  });
});
