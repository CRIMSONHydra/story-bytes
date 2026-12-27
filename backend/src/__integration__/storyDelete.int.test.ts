/** Deleting a story against a real Postgres: refused while busy, and its files go with it. */

import { access, mkdir, mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';

vi.mock('../services/llm', () => import('./llmMock.js'));
vi.mock('../services/generator', () => ({ generateImage: vi.fn() }));
vi.mock('../jobs/queue', () => ({ enqueueIngest: vi.fn(), enqueueEmbedChapter: vi.fn() }));

const hasDb = Boolean(process.env.TEST_DATABASE_URL);
const exists = (path: string) => access(path).then(() => true, () => false);

describe.skipIf(!hasDb)('story deletion (real Postgres)', () => {
  let pool: Pool;
  let app: Express;
  let dataDir: string;
  let storyId: string;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'sb-delete-'));
    process.env.DATA_DIR = dataDir;
    ({ pool } = await setupIntegrationDb());
    const { createApp } = await import('../app.js');
    app = createApp();
  });

  afterAll(async () => {
    await teardownIntegrationDb();
    await rm(dataDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM ingest_jobs');
    storyId = await insertRow(pool, 'stories', 'story_id', { title: 'T' });
  });

  const addJob = (jobId: string, status: string, fields: Record<string, unknown> = {}) =>
    insertRow(pool, 'ingest_jobs', 'job_id', { job_id: jobId, status, ...fields });
  const makeDir = async (...parts: string[]) => {
    const dir = join(dataDir, ...parts);
    await mkdir(dir, { recursive: true });
    return dir;
  };
  const statusOf = async (jobId: string) =>
    (await pool.query<{ status: string }>('SELECT status FROM ingest_jobs WHERE job_id = $1', [jobId])).rows[0].status;
  const remove = () => request(app).delete(`/api/admin/stories/${storyId}`);

  it.each(['queued', 'active'])('refuses while a job is %s, and keeps the files', async (status) => {
    await addJob('busy', status, { story_id: storyId });
    const images = await makeDir('stories', storyId);

    const res = await remove().expect(409);

    expect(res.body.error.code).toBe('STORY_BUSY');
    expect(await exists(images)).toBe(true);
    expect((await pool.query('SELECT 1 FROM stories WHERE story_id = $1', [storyId])).rowCount).toBe(1);
  });

  it('removes the images and the uploads only this story could take', async () => {
    const other = await insertRow(pool, 'stories', 'story_id', { title: 'Other' });
    await addJob('pinned', 'awaiting_confirmation', {
      suggestion: { resumeOnly: true, target: { as: 'chapter', storyId: storyId.toUpperCase() } },
    });
    await addJob('undecided', 'awaiting_confirmation', { suggestion: { targetStoryId: storyId } });
    const images = await makeDir('stories', storyId);
    const kept = await makeDir('stories', other);
    const pinned = await makeDir('pending', 'pinned');
    const undecided = await makeDir('pending', 'undecided');

    await remove().expect(204);

    expect(await Promise.all([images, pinned, kept, undecided].map(exists))).toEqual([false, false, true, true]);
    expect(await statusOf('pinned')).toBe('cancelled');
    expect(await statusOf('undecided')).toBe('awaiting_confirmation');
    await remove().expect(404);
  });
});
