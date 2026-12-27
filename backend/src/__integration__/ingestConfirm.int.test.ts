/**
 * Break-less uploads against a real Postgres, with the real extractor and loader (no API key, so no
 * Gemini calls): the job waits, is confirmed, and the chapter lands after the story's last one.
 */

import { randomUUID } from 'crypto';
import { execFileSync } from 'child_process';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IngestContinueJobData } from '../jobs/types';
import { insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';

const queued = vi.hoisted(() => ({ continued: [] as [string, unknown][] }));
/** Stands for a loader killed once its work is committed. */
const loader = vi.hoisted(() => ({ dieAfterLoad: false }));

vi.mock('../services/pythonRunner', async (load) => {
  const real = await load<typeof import('../services/pythonRunner')>();
  return {
    ...real,
    runPythonJson: async (...params: Parameters<typeof real.runPythonJson>) => {
      const result = await real.runPythonJson(...params);
      if (loader.dieAfterLoad && params[1][0] === 'ingestion/load_to_db.py') {
        throw new Error('Python process was aborted: ');
      }
      return result;
    },
  };
});

vi.mock('../services/llm', async () => import('./llmMock.js'));
vi.mock('../jobs/queue', () => ({
  enqueueIngestContinue: vi.fn(async (jobId: string, data: unknown) => { queued.continued.push([jobId, data]); }),
  enqueueEmbedChapter: vi.fn(), enqueueIngest: vi.fn(), enqueueTheory: vi.fn(), enqueueBackfill: vi.fn(),
  cancelQueuedJob: vi.fn(), startJobs: vi.fn(), stopJobs: vi.fn(),
}));

const hasDb = Boolean(process.env.TEST_DATABASE_URL);
const ROOT = resolve(__dirname, '../../..');

describe.skipIf(!hasDb)('break-less uploads (real Postgres)', () => {
  let pool: Pool;
  let app: Express;
  let progress: typeof import('../jobs/progress');
  let ingest: typeof import('../jobs/handlers/ingest');
  let cont: typeof import('../jobs/handlers/ingestContinue');
  let pending: typeof import('../services/pendingUploads');
  let assets: typeof import('../services/assetStore');
  let dir: string;
  const saved = { ...process.env };

  beforeAll(async () => {
    let dbName: string;
    ({ pool, dbName } = await setupIntegrationDb());
    dir = await mkdtemp(join(tmpdir(), 'confirm-'));
    // The Python loader reads DB_*; an empty key stays empty despite .env, so it never calls Gemini.
    const url = new URL(process.env.TEST_DATABASE_URL as string);
    Object.assign(process.env, {
      DB_HOST: url.hostname, DB_PORT: url.port, DB_USER: url.username,
      DB_PASSWORD: decodeURIComponent(url.password), DB_NAME: dbName, GEMINI_API_KEY: '',
    });
    const { env } = await import('../config/env.js');
    env.dataDir = join(dir, 'data');
    progress = await import('../jobs/progress.js');
    ingest = await import('../jobs/handlers/ingest.js');
    cont = await import('../jobs/handlers/ingestContinue.js');
    pending = await import('../services/pendingUploads.js');
    assets = await import('../services/assetStore.js');
    app = (await import('../app.js')).createApp();
  });

  afterAll(async () => {
    process.env = saved;
    await teardownIntegrationDb();
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    queued.continued = [];
    loader.dieAfterLoad = false;
    await pool.query('DELETE FROM job_events');
    await pool.query('DELETE FROM ingest_jobs');
    await pool.query('DELETE FROM stories');
  });

  /** A story whose last chapter has order `last`. */
  const addStory = async (title: string, last: number) => {
    const storyId = await insertRow(pool, 'stories', 'story_id', { title });
    for (let order = 0; order <= last; order += 1) {
      await insertRow(pool, 'chapters', 'chapter_id', { story_id: storyId, chapter_order: order });
    }
    return storyId;
  };

  /** Stage a CBZ (two flat pages by default) and run the ingest job on it, as the worker does. */
  const upload = async (targetStoryId?: string, title?: string, pages = ['p1.png', 'p2.png']) => {
    const jobId = randomUUID();
    const workDir = join(dir, `work-${jobId}`);
    await mkdir(workDir);
    const filename = 'iron_garden 04.cbz';
    const filePath = join(workDir, filename);
    execFileSync('python3', ['-I', '-c', [
      'import sys, zipfile, base64',
      'png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpMZwAAAABJRU5ErkJggg==")',
      'z = zipfile.ZipFile(sys.argv[1], "w")',
      'for name in sys.argv[3:]: z.writestr(name, png + name.encode() + sys.argv[2].encode())',
    ].join('\n'), filePath, jobId, ...pages]);
    await progress.createIngestJob(jobId, { filename, storyId: targetStoryId });
    const storyId = await ingest.runIngestPipeline(
      jobId, { filePath, workDir, filename, ext: '.cbz', targetStoryId, title });
    return { jobId, storyId, workDir };
  };

  const job = async (jobId: string) =>
    (await pool.query('SELECT * FROM ingest_jobs WHERE job_id = $1', [jobId])).rows[0];
  const chaptersOf = async (storyId: string) => (await pool.query(
    'SELECT chapter_order, title FROM chapters WHERE story_id = $1 ORDER BY chapter_order', [storyId])).rows;
  const confirm = (jobId: string, body: object) => request(app).post(`/api/admin/jobs/${jobId}/confirm`).send(body);
  const runContinue = () => {
    const [jobId, data] = queued.continued[0];
    return cont.runIngestContinue(jobId, data as IngestContinueJobData);
  };
  const pendingDirs = () => readdir(join(dir, 'data', 'pending')).catch(() => []);

  it('waits, then lands as chapter N+1 with its images in the story', async () => {
    const storyId = await addStory('Iron Garden', 4);
    await insertRow(pool, 'chapter_summaries', 'summary_id',
      { story_id: storyId, up_to_chapter: 4, summary_text: 'So far', model: 'm' });
    const { jobId } = await upload();

    const waiting = await job(jobId);
    expect(waiting.status).toBe('awaiting_confirmation');
    expect(waiting.suggestion).toMatchObject({ as: 'chapter', targetStoryId: storyId, nextChapterOrder: 5 });
    expect(await pendingDirs()).toEqual([jobId]);
    expect(await chaptersOf(storyId)).toHaveLength(5);
    // Nothing is running for the story, and a restart leaves the job alone.
    await progress.reconcileStaleJobs();
    expect((await job(jobId)).status).toBe('awaiting_confirmation');
    expect((await request(app).get(`/api/jobs/${jobId}`)).body.job.suggestion.targetStoryId).toBe(storyId);

    const res = await confirm(jobId, { as: 'chapter', storyId, title: 'The Gate' });
    expect(res.status).toBe(202);
    expect(await job(jobId)).toMatchObject({ status: 'queued', queue: 'ingest-continue', story_id: storyId });
    expect((await confirm(jobId, { as: 'volume' })).status).toBe(409);

    expect(await runContinue()).toBe(storyId);
    expect((await job(jobId)).status).toBe('completed');
    expect((await chaptersOf(storyId)).at(-1)).toEqual({ chapter_order: 5, title: 'The Gate' });
    const summaries = await pool.query('SELECT 1 FROM chapter_summaries WHERE story_id = $1', [storyId]);
    expect(summaries.rows).toEqual([]);
    const stored = await pool.query(
      'SELECT href, first_chapter_order FROM assets WHERE story_id = $1', [storyId]);
    expect(stored.rows).toHaveLength(2);
    for (const asset of stored.rows) {
      expect(asset.first_chapter_order).toBe(5);
      expect(await assets.resolveStoryAsset(storyId, asset.href)).not.toBeNull();
    }
    expect(await pendingDirs()).toEqual([]);
    expect((await confirm(jobId, { as: 'volume' })).status).toBe(409);
  }, 120_000);

  const WITH_CHARACTERS = ['Chapter 1/p1.png', 'Characters/p1.png'];

  it('holds a chapter with a character page, then appends both in order', async () => {
    const storyId = await addStory('Iron Garden', 4);
    const { jobId } = await upload(undefined, undefined, WITH_CHARACTERS);
    const waiting = await job(jobId);
    expect(waiting.status).toBe('awaiting_confirmation');
    // The marker survives in the kept extraction, which the confirmed load reads.
    const [kept] = await pendingDirs();
    const json = JSON.parse(await readFile(join(dir, 'data', 'pending', kept, 'iron_garden 04.json'), 'utf8'));
    expect(json.chapters.map((c: { is_character_page: boolean }) => c.is_character_page)).toEqual([false, true]);

    expect((await confirm(jobId, { as: 'chapter', storyId, title: 'The Gate' })).status).toBe(202);
    expect(await runContinue()).toBe(storyId);
    expect((await chaptersOf(storyId)).slice(5)).toEqual([
      { chapter_order: 5, title: 'The Gate' }, { chapter_order: 6, title: 'Characters' },
    ]);
    const flags = await pool.query('SELECT 1 FROM chapters WHERE story_id = $1 AND is_front_matter', [storyId]);
    expect(flags.rows).toEqual([]);
    const anchors = await pool.query<{ o: number }>(
      'SELECT first_chapter_order AS o FROM assets WHERE story_id = $1 ORDER BY 1', [storyId]);
    expect(anchors.rows.map((r) => r.o)).toEqual([5, 6]);
  }, 120_000);

  it('takes the default title from the story chapter when a character page comes first', async () => {
    const storyId = await addStory('Iron Garden', 4);
    const { jobId } = await upload(undefined, undefined, ['Characters/p1.png', 'The Gate/p1.png']);

    expect((await confirm(jobId, { as: 'chapter', storyId })).status).toBe(202);
    expect(await runContinue()).toBe(storyId);
    expect((await chaptersOf(storyId)).slice(5)).toEqual([
      { chapter_order: 5, title: 'Characters' }, { chapter_order: 6, title: 'The Gate' },
    ]);
  }, 120_000);

  it('appends every character page of a file with no story chapter', async () => {
    const storyId = await addStory('Iron Garden', 4);
    const { jobId } = await upload(undefined, undefined, ['Character Gallery/p1.png', 'Characters/p1.png']);
    expect((await job(jobId)).status).toBe('awaiting_confirmation');
    expect((await confirm(jobId, { as: 'chapter', storyId })).status).toBe(202);
    expect(await runContinue()).toBe(storyId);
    expect((await chaptersOf(storyId)).slice(5)).toEqual([
      { chapter_order: 5, title: 'Character Gallery' }, { chapter_order: 6, title: 'Characters' },
    ]);
  }, 120_000);

  it('treats two story chapters and a character page as a volume, and refuses to append them', async () => {
    const pages = ['Chapter 1/p1.png', 'Chapter 2/p1.png', 'Characters/p1.png'];
    const { storyId } = await upload(undefined, undefined, pages);
    expect(await chaptersOf(storyId as string)).toHaveLength(3);
    const target = await addStory('Other', 1);
    await expect(upload(target, undefined, pages)).rejects.toThrow(/2 chapters/);
    expect(await chaptersOf(target)).toHaveLength(2);
  }, 120_000);

  it('titles an appended comic after its file, not the extractor default', async () => {
    const storyId = await addStory('Iron Garden', 4);
    const { jobId } = await upload();
    expect((await job(jobId)).suggestion.title).toBe('iron garden 04');
    await confirm(jobId, { as: 'chapter', storyId });
    await runContinue();
    expect((await chaptersOf(storyId)).at(-1)).toEqual({ chapter_order: 5, title: 'iron garden 04' });
  }, 120_000);

  it('takes the title given with a targeted upload', async () => {
    const storyId = await addStory('Other', 1);
    await upload(storyId, 'The Gate');
    expect((await chaptersOf(storyId)).at(-1)).toEqual({ chapter_order: 2, title: 'The Gate' });
  }, 120_000);

  it('returns a failed load to waiting with its files, and it can be confirmed again', async () => {
    const storyId = await addStory('Iron Garden', 2);
    const { jobId } = await upload();
    const since = (await job(jobId)).awaiting_since;
    expect(since).not.toBeNull();
    await confirm(jobId, { as: 'chapter', storyId });

    const port = process.env.DB_PORT;
    process.env.DB_PORT = '1'; // the loader cannot connect
    try {
      await expect(runContinue()).rejects.toThrow(/exited/);
    } finally {
      process.env.DB_PORT = port;
    }
    const after = await job(jobId);
    expect(after).toMatchObject({ status: 'awaiting_confirmation', story_id: null, queue: 'ingest' });
    expect(after.error).toContain('exited');
    expect(after.awaiting_since).toEqual(since);
    expect(await pendingDirs()).toEqual([jobId]);
    await pending.sweepPendingUploads();
    expect(await pendingDirs()).toEqual([jobId]);

    queued.continued = [];
    // Nothing was committed, so any answer is still open.
    expect(after.suggestion.resumeOnly).toBeUndefined();
    const other = await addStory('Other', 0);
    expect((await confirm(jobId, { as: 'chapter', storyId: other })).status).toBe(202);
    expect((await job(jobId)).suggestion.target).toMatchObject({ storyId: other });
    await progress.releaseClaimedJob(jobId);
    queued.continued = [];
    expect((await confirm(jobId, { as: 'chapter', storyId })).status).toBe(202);
    expect((await job(jobId)).error).toBeNull();
    expect(await runContinue()).toBe(storyId);
    expect((await chaptersOf(storyId)).at(-1)?.chapter_order).toBe(3);
    expect(await pendingDirs()).toEqual([]);
  }, 120_000);

  it('after a failure past the commit, only resumes what was started', async () => {
    const storyId = await addStory('Iron Garden', 2);
    const other = await addStory('Other', 0);
    const { jobId } = await upload();
    await confirm(jobId, { as: 'chapter', storyId });
    loader.dieAfterLoad = true;
    await expect(runContinue()).rejects.toThrow(/aborted/);
    loader.dieAfterLoad = false;
    expect(await chaptersOf(storyId)).toHaveLength(4);
    // Written by the loader itself, with the content: it survives a process killed before its events.
    const marks = await pool.query(`SELECT 1 FROM job_events WHERE job_id = $1 AND event = 'committed'`, [jobId]);
    expect(marks.rowCount).toBe(1);

    const pinned = { as: 'chapter', storyId, title: 'iron garden 04' };
    const res = await request(app).get(`/api/jobs/${jobId}`);
    expect(res.body.job).toMatchObject(
      { status: 'awaiting_confirmation', suggestion: { resumeOnly: true, target: pinned } });

    queued.continued = [];
    for (const body of [
      { as: 'chapter', storyId: other }, { as: 'chapter', storyId, title: 'Renamed' }, { as: 'volume' },
    ]) {
      const refused = await confirm(jobId, body);
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('CONFIRM_TARGET_PINNED');
    }
    expect(queued.continued).toEqual([]);

    expect((await confirm(jobId, { as: 'chapter', storyId })).status).toBe(202);
    expect((queued.continued[0][1] as IngestContinueJobData).target).toEqual(pinned);
    expect(await runContinue()).toBe(storyId);
    expect(await chaptersOf(storyId)).toHaveLength(4);
    expect((await job(jobId)).status).toBe('completed');
  }, 120_000);

  it('pins a volume with the series and number it was started with', async () => {
    const { jobId } = await upload();
    await confirm(jobId, { as: 'volume', seriesTitle: 'Saga', volumeNumber: 4 });
    loader.dieAfterLoad = true;
    await expect(runContinue()).rejects.toThrow(/aborted/);
    loader.dieAfterLoad = false;
    expect((await confirm(jobId, { as: 'volume', volumeNumber: 5 })).body.error.code).toBe('CONFIRM_TARGET_PINNED');
    queued.continued = [];
    expect((await confirm(jobId, { as: 'volume' })).status).toBe(202);
    await runContinue();
    expect((await pool.query('SELECT volume_number FROM stories')).rows).toEqual([{ volume_number: 4 }]);
  }, 120_000);

  it.each(['shutdown', 'restart'])('a confirmed load interrupted by %s waits again', async (how) => {
    const { jobId } = await upload();
    await confirm(jobId, { as: 'volume' });
    await pool.query(`UPDATE ingest_jobs SET status = 'active', started_at = NOW() - INTERVAL '1 day',
      updated_at = NOW() - INTERVAL '1 day'`);
    // The chapter was committed before the interruption.
    await progress.recordJobEvent(jobId,
      { queue: 'ingest-continue', event: 'progress', stage: 'load', payload: { stage: 'chapter' } });
    if (how === 'shutdown') await progress.failInterruptedJob(jobId);
    else expect(await progress.reconcileStaleJobs()).toBe(1);
    expect(await job(jobId)).toMatchObject(
      { status: 'awaiting_confirmation', error: `interrupted by ${how}`, suggestion: { resumeOnly: true } });
    expect(await pendingDirs()).toContain(jobId);
    await rm(join(dir, 'data', 'pending'), { recursive: true, force: true });
  }, 120_000);

  it('loads as a new volume when confirmed as one', async () => {
    const { jobId } = await upload();
    expect((await confirm(jobId, { as: 'volume', seriesTitle: 'Saga', volumeNumber: 4 })).status).toBe(202);
    const storyId = await runContinue() as string;
    const { rows } = await pool.query(
      'SELECT series_title, volume_number FROM stories WHERE story_id = $1', [storyId]);
    expect(rows[0]).toEqual({ series_title: 'Saga', volume_number: 4 });
    expect(await chaptersOf(storyId)).toHaveLength(1);
  }, 120_000);

  it('appends without asking when the upload named the story', async () => {
    const storyId = await addStory('Other', 1);
    const { jobId, storyId: loaded } = await upload(storyId);
    expect(loaded).toBe(storyId);
    expect((await job(jobId)).status).toBe('completed');
    expect((await chaptersOf(storyId)).map((c) => c.chapter_order)).toEqual([0, 1, 2]);
    expect(await pendingDirs()).toEqual([]);
  }, 120_000);

  it('answers 404 and 409 without giving up the waiting job', async () => {
    const storyId = await addStory('Iron Garden', 0);
    const { jobId } = await upload();
    expect((await confirm(randomUUID(), { as: 'volume' })).status).toBe(404);
    expect((await confirm(jobId, { as: 'chapter', storyId: randomUUID() })).status).toBe(404);
    const other = await insertRow(pool, 'ingest_jobs', 'job_id',
      { job_id: randomUUID(), status: 'active', story_id: storyId });
    const busy = await confirm(jobId, { as: 'chapter', storyId });
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe('STORY_BUSY');
    expect((await job(jobId)).status).toBe('awaiting_confirmation');
    expect(queued.continued).toEqual([]);

    // Waiting does not itself make a story busy.
    await pool.query('DELETE FROM ingest_jobs WHERE job_id = $1', [other]);
    expect((await confirm(jobId, { as: 'chapter', storyId })).status).toBe(202);
  }, 120_000);

  it('expires after seven days, and its files are deleted', async () => {
    const { jobId } = await upload();
    await pool.query(`UPDATE ingest_jobs SET awaiting_since = NOW() - INTERVAL '6 days',
      updated_at = NOW() - INTERVAL '30 days'`);
    expect(await progress.expireUnconfirmed()).toBe(0);
    // A later attempt does not restart the clock.
    await pool.query(`UPDATE ingest_jobs SET awaiting_since = NOW() - INTERVAL '8 days', updated_at = NOW()`);
    expect(await progress.expireUnconfirmed()).toBe(1);
    expect(await job(jobId)).toMatchObject({ status: 'cancelled', error: 'confirmation expired' });
    await pending.sweepPendingUploads();
    expect(await pendingDirs()).toEqual([]);
    expect((await confirm(jobId, { as: 'volume' })).status).toBe(409);
  }, 120_000);

  it('cancelling a waiting job deletes its files', async () => {
    const { jobId } = await upload();
    expect((await request(app).post(`/api/admin/jobs/${jobId}/cancel`)).status).toBe(200);
    expect(await pendingDirs()).toEqual([]);
    expect((await confirm(jobId, { as: 'volume' })).status).toBe(409);
  }, 120_000);

  it('puts the job back to waiting when it cannot be queued', async () => {
    const { enqueueIngestContinue } = await import('../jobs/queue.js');
    vi.mocked(enqueueIngestContinue).mockRejectedValueOnce(new Error('queue down'));
    const { jobId } = await upload();
    expect((await confirm(jobId, { as: 'volume' })).status).toBe(500);
    expect((await job(jobId)).status).toBe('awaiting_confirmation');
    expect((await confirm(jobId, { as: 'volume' })).status).toBe(202);
  }, 120_000);

  it('has a migration that can run twice', async () => {
    const sql = await readFile(join(ROOT, 'db/migrations/1700000000016_ingest_confirmation.sql'), 'utf8');
    const up = sql.split('-- Down Migration')[0];
    await pool.query(up);
    await pool.query(up);
  });
});
