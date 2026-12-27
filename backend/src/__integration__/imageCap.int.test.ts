/** The daily image cap and the `missing` status against a real Postgres. */

import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';

vi.mock('../services/generator', () => ({ generateImage: vi.fn() }));
// config/models reads these at import, which the fixture imports below trigger.
vi.hoisted(() => {
  process.env.IMAGE_GEN_DAILY_CAP = '1';
  process.env.IMAGE_GEN_ENABLED = 'true';
});

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!hasDb)('portrait generation (real Postgres)', () => {
  let pool: Pool;
  let dataDir: string;
  let images: typeof import('../services/imageGen');
  let storyId: string;
  let entities: string[];
  const scope = () => ({ storyId, priorVolumeIds: [], maxChapterOrder: 5 });

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'cap-it-'));
    vi.stubEnv('DATA_DIR', dataDir);
    ({ pool } = await setupIntegrationDb());
    images = await import('../services/imageGen.js');
    const { generateImage } = await import('../services/generator.js');
    vi.mocked(generateImage).mockResolvedValue({ data: Buffer.from('img'), mimeType: 'image/png' });
  });

  afterAll(async () => {
    await teardownIntegrationDb();
    vi.unstubAllEnvs();
    await rm(dataDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM stories');
    await pool.query('DELETE FROM image_generation_days');
    storyId = await insertRow(pool, 'stories', 'story_id', { title: 'T' });
    entities = [];
    for (const name of ['Aria', 'Bram']) {
      entities.push(await insertRow(pool, 'kg_entities', 'entity_id', {
        story_id: storyId, entity_type: 'character', canonical_name: name, first_chapter_order: 1,
      }));
    }
  });

  const generate = (entity: string, force = false) =>
    images.getOrGenerateEntityImage(entity, scope(), { force });

  it('honours the cap across concurrent requests', async () => {
    const results = await Promise.all(entities.map((e) => generate(e)));
    expect(results.map((r) => r?.status).sort()).toEqual(['blocked', 'ready']);
    const { rows } = await pool.query('SELECT used FROM image_generation_days');
    expect(rows).toEqual([{ used: 1 }]);
  });

  it('counts a forced regeneration', async () => {
    expect(await generate(entities[0])).toMatchObject({ status: 'ready' });
    expect(await generate(entities[0], true)).toMatchObject({ status: 'blocked' });
  });

  it('marks a lost file missing, then regenerates it when the cap allows', async () => {
    const first = await generate(entities[0]);
    await rm(join(dataDir, 'generated'), { recursive: true, force: true });
    expect(await images.getGeneratedImageFile(first!.imageId!)).toBeNull();
    const status = async () => (await pool.query('SELECT status FROM generated_images')).rows;
    expect(await status()).toEqual([{ status: 'missing' }]);

    expect(await generate(entities[0])).toMatchObject({ status: 'blocked' });
    await pool.query('DELETE FROM image_generation_days');
    const second = await generate(entities[0]);
    expect(second).toMatchObject({ status: 'ready', cached: false });
    expect(await status()).toEqual([{ status: 'ready' }]);
    expect(await images.getGeneratedImageFile(second!.imageId!)).not.toBeNull();
  });
});
