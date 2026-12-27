/**
 * Job tracking against a real Postgres: cancel stops a real child and stays `cancelled`, interrupted
 * rows are reconciled, and chapter or series changes are refused while a job is pending.
 */

import { randomUUID } from 'crypto';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';

const child = vi.hoisted(() => ({ script: '', pid: 0 }));

vi.mock('../services/llm', async () => import('./llmMock.js'));
vi.mock('../services/pythonRunner', async (load) => {
  const real = await load<typeof import('../services/pythonRunner')>();
  return {
    ...real,
    // Node stands in for the Python script.
    runPythonJson: (cwd: string, _args: string[], options: Parameters<typeof real.runPythonJson>[2]) =>
      real.runPythonJson(cwd, ['-e', child.script], {
        ...options,
        command: [process.execPath],
        onProgress: (e) => { child.pid = Number(e.pid); },
      }),
  };
});
vi.mock('../jobs/queue', () => ({
  enqueueEmbedChapter: vi.fn(), enqueueIngest: vi.fn(), enqueueTheory: vi.fn(), enqueueBackfill: vi.fn(),
  cancelQueuedJob: vi.fn(), startJobs: vi.fn(), stopJobs: vi.fn(),
}));

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!hasDb)('jobs (real Postgres)', () => {
  let pool: Pool;
  let app: Express;
  let progress: typeof import('../jobs/progress');
  let tracking: typeof import('../jobs/cancellation');
  let backfill: typeof import('../jobs/handlers/backfill');
  let storyId: string;
  let chapters: string[];

  beforeAll(async () => {
    ({ pool } = await setupIntegrationDb());
    progress = await import('../jobs/progress.js');
    tracking = await import('../jobs/cancellation.js');
    backfill = await import('../jobs/handlers/backfill.js');
    app = (await import('../app.js')).createApp();
  });

  afterAll(async () => {
    await teardownIntegrationDb();
  });

  const addStory = (fields: Record<string, unknown> = {}) =>
    insertRow(pool, 'stories', 'story_id', { title: 'T', ...fields });
  const addJob = (fields: Record<string, unknown> = {}) => insertRow(pool, 'ingest_jobs', 'job_id', {
    job_id: randomUUID(), status: 'active', story_id: storyId, ...fields,
  });
  const jobRow = async (jobId: string) =>
    (await pool.query('SELECT status, error FROM ingest_jobs WHERE job_id = $1', [jobId])).rows[0];
  const ago = async (jobId: string, started: string, beat: string) => pool.query(
    'UPDATE ingest_jobs SET started_at = NOW() - $2::interval, updated_at = NOW() - $3::interval WHERE job_id = $1',
    [jobId, started, beat],
  );

  beforeEach(async () => {
    await pool.query('DELETE FROM ingest_jobs');
    await pool.query('DELETE FROM stories');
    storyId = await addStory({ series_title: 'Saga', volume_number: 1 });
    chapters = [];
    for (const order of [1, 2]) {
      chapters.push(await insertRow(pool, 'chapters', 'chapter_id', { story_id: storyId, chapter_order: order }));
    }
  });

  it('cancel kills the running child and the job stays cancelled', async () => {
    child.script = `console.log(JSON.stringify({event:'progress',pid:process.pid})); setInterval(() => {}, 1000)`;
    child.pid = 0;
    const jobId = await addJob({ status: 'queued', queue: 'backfill' });
    const run = tracking.runTracked(jobId, undefined, (signal) =>
      backfill.runBackfillPipeline(jobId, { storyId }, signal));
    const settled = expect(run).rejects.toThrow(/aborted/);
    await vi.waitFor(() => expect(child.pid).toBeGreaterThan(0));

    const res = await request(app).post(`/api/admin/jobs/${jobId}/cancel`);
    expect(res.status).toBe(200);
    await settled;
    expect(() => process.kill(child.pid, 0)).toThrow();
    expect((await jobRow(jobId)).status).toBe('cancelled');
  });

  it('fails the job of a script that exits 0 without a result', async () => {
    child.script = 'process.exit(0)';
    const jobId = await addJob({ status: 'queued', queue: 'backfill' });
    await expect(backfill.runBackfillPipeline(jobId, { storyId })).rejects.toThrow(/without a result/);
    expect(await jobRow(jobId)).toMatchObject({ status: 'failed', error: expect.stringContaining('without a result') });
  });

  it('never overwrites cancelled, and never cancels a finished job', async () => {
    const cancelled = await addJob({ status: 'cancelled' });
    expect(await progress.setIngestStatus(cancelled, 'completed')).toBe(false);
    expect((await jobRow(cancelled)).status).toBe('cancelled');
    const done = await addJob({ status: 'completed' });
    expect(await progress.setIngestStatus(done, 'cancelled')).toBe(false);
    expect((await jobRow(done)).status).toBe('completed');
  });

  it('ties a re-upload of a loaded file to its story, and re-ingests once the story is deleted', async () => {
    await pool.query(`UPDATE stories SET external_id = 'sha256:abc' WHERE story_id = $1`, [storyId]);
    const jobId = randomUUID();
    await progress.createIngestJob(jobId, { sourceSha256: 'abc', filename: 'b.epub' });
    expect((await progress.getIngestJob(jobId))?.storyId).toBe(storyId);

    await progress.setIngestStatus(jobId, 'completed');
    expect((await progress.findReusableJobBySha('abc'))?.jobId).toBe(jobId);
    await pool.query('DELETE FROM stories WHERE story_id = $1', [storyId]);
    expect(await progress.findReusableJobBySha('abc')).toBeNull();
  });

  it('does not reuse an in-flight job that has been silent for over an hour', async () => {
    const jobId = await addJob({ source_sha256: 'old' });
    await ago(jobId, '2 hours', '61 minutes');
    expect(await progress.findReusableJobBySha('old')).toBeNull();
  });

  it('reconciles active rows past their timeout or without a heartbeat, and theory submissions', async () => {
    const overrun = await addJob({ queue: 'ingest' });
    await ago(overrun, '9 hours', '0 minutes');
    // pg-boss retries embedding jobs, so only the queue's own state settles them.
    const embedding = await addJob({ queue: 'embed-chapter' });
    await ago(embedding, '2 hours', '10 minutes');
    const silent = await addJob({ queue: 'backfill' });
    await ago(silent, '10 minutes', '6 minutes');
    const running = await addJob({ queue: 'backfill' });
    await ago(running, '5 hours', '1 minute');
    const waiting = await addJob({ status: 'queued' });
    await ago(waiting, '9 hours', '9 hours');
    const theory = await insertRow(pool, 'theory_submissions', 'submission_id', { story_id: storyId, status: 'active' });
    await pool.query(`UPDATE theory_submissions SET updated_at = NOW() - INTERVAL '1 hour'`);

    expect(await progress.reconcileStaleJobs()).toBe(3);
    for (const id of [overrun, silent]) {
      expect(await jobRow(id)).toMatchObject({ status: 'failed', error: 'interrupted by restart' });
    }
    expect((await jobRow(running)).status).toBe('active');
    expect((await jobRow(waiting)).status).toBe('queued');
    const { rows } = await pool.query('SELECT status FROM theory_submissions WHERE submission_id = $1', [theory]);
    expect(rows[0].status).toBe('failed');
    expect((await jobRow(embedding)).status).toBe('active');
    expect((await progress.listQueuedJobs()).map((j) => j.jobId).sort()).toEqual([embedding, waiting].sort());

    // A row that moved on since it was sampled keeps its result.
    expect(await progress.failOrphanedJob(embedding, 'queued')).toBe(false);
    expect(await progress.failOrphanedJob(embedding, 'active')).toBe(true);
  });

  it('lists a waiting upload however many jobs came after it', async () => {
    const waiting = await addJob({ status: 'awaiting_confirmation' });
    await pool.query(`UPDATE ingest_jobs SET created_at = NOW() - INTERVAL '1 day' WHERE job_id = $1`, [waiting]);
    for (let i = 0; i < 50; i++) await addJob({ status: 'completed' });

    const ids = async (query: string) => (await request(app).get(`/api/admin/jobs${query}`)).body.jobs
      .map((j: { jobId: string }) => j.jobId);
    expect(await ids('')).not.toContain(waiting);
    expect(await ids('?status=awaiting_confirmation')).toEqual([waiting]);
    expect((await request(app).get('/api/admin/jobs?status=nonsense')).status).toBe(400);
  });

  it('reconciliation leaves alone the jobs this process is running', async () => {
    const live = await addJob({ queue: 'backfill' });
    await ago(live, '9 hours', '1 hour');
    const theory = await insertRow(pool, 'theory_submissions', 'submission_id', { story_id: storyId, status: 'active' });
    await pool.query(`UPDATE theory_submissions SET updated_at = NOW() - INTERVAL '1 hour'`);
    let finish: () => void = () => undefined;
    const work = () => new Promise<void>((done) => { finish = done; });
    const job = tracking.runTracked(live, undefined, work);
    const finishJob = finish;
    const submission = tracking.runTracked(theory, undefined, work);

    expect(await progress.reconcileStaleJobs()).toBe(0);
    expect((await jobRow(live)).status).toBe('active');
    finishJob();
    finish();
    await Promise.all([job, submission]);
    expect(await progress.reconcileStaleJobs()).toBe(2);
  });

  it('shutdown kills a stubborn script and fails its row as interrupted', async () => {
    child.script = `process.on('SIGTERM', () => {}); console.log(JSON.stringify({event:'progress',pid:process.pid}));
      setInterval(() => {}, 1000)`;
    child.pid = 0;
    const jobId = await addJob({ status: 'queued', queue: 'backfill' });
    const run = tracking.runTracked(jobId, undefined, (signal) =>
      backfill.runBackfillPipeline(jobId, { storyId }, signal));
    const settled = expect(run).rejects.toThrow(/aborted/);
    await vi.waitFor(() => expect(child.pid).toBeGreaterThan(0));

    const { createShutdown } = await import('../jobs/shutdown.js');
    const exit = vi.fn();
    const none = () => Promise.resolve();
    // Draining the queue means waiting for the handler; the pool stays open for later tests.
    await createShutdown({ closeServer: none, stopJobs: () => settled, closePool: none, exit })();

    expect(exit).toHaveBeenCalledWith(0);
    expect(() => process.kill(child.pid, 0)).toThrow();
    expect(await jobRow(jobId)).toEqual({ status: 'failed', error: 'interrupted by shutdown' });
  }, 20_000);

  describe('STORY_BUSY', () => {
    const changes = (): Record<string, () => request.Test> => ({
      reorder: () => request(app).post(`/api/stories/${storyId}/chapters/reorder`)
        .send({ order: [chapters[1], chapters[0]] }),
      delete: () => request(app).delete(`/api/chapters/${chapters[0]}`),
      'front-matter': () => request(app).patch(`/api/chapters/${chapters[0]}`).send({ isFrontMatter: true }),
      append: () => request(app).post(`/api/stories/${storyId}/chapters`)
        .send({ title: 'New', text: 'A pasted chapter that is long enough.' }),
      volume: () => request(app).patch(`/api/admin/stories/${storyId}`).send({ volumeNumber: 4 }),
      series: () => request(app).patch(`/api/admin/stories/${storyId}`).send({ seriesTitle: 'Other' }),
    });
    const names = ['reorder', 'delete', 'front-matter', 'append', 'volume', 'series'];
    const snapshot = async () => (await pool.query(
      `SELECT c.chapter_id, c.chapter_order, c.is_front_matter, s.series_title, s.volume_number
       FROM chapters c JOIN stories s USING (story_id) ORDER BY c.chapter_order`,
    )).rows;

    it.each(names)('%s is refused while a job is pending, changing nothing', async (name) => {
      for (const status of ['queued', 'active']) {
        await pool.query('DELETE FROM ingest_jobs');
        await addJob({ status });
        const before = await snapshot();
        const res = await changes()[name]();
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('STORY_BUSY');
        expect(await snapshot()).toEqual(before);
      }
    });

    it.each(names)('%s goes through once the job has finished', async (name) => {
      await addJob({ status: 'completed' });
      await addJob({ status: 'failed' });
      expect((await changes()[name]()).status).toBeLessThan(300);
    });

    it('still renames a chapter and accepts an unchanged volume', async () => {
      await addJob();
      expect((await request(app).patch(`/api/chapters/${chapters[0]}`).send({ title: 'R' })).status).toBe(200);
      expect((await request(app).patch(`/api/admin/stories/${storyId}`).send({ volumeNumber: 1 })).status).toBe(200);
    });

    it.each([['Saga', 'the series it is in'], ['Other', 'the series it joins']])(
      'refuses a series change while a story of %s (%s) is busy', async (series) => {
        const sibling = await addStory({ series_title: series, volume_number: 2 });
        await addJob({ story_id: sibling });
        const res = await changes().series();
        expect(res.status).toBe(409);
        expect((await request(app).delete(`/api/chapters/${chapters[0]}`)).status).toBe(200);
      });

    it('answers a retried append while its own embedding job is pending', async () => {
      const first = await changes().append();
      const retry = await changes().append();
      expect(retry.status).toBe(202);
      expect(retry.body).toEqual(first.body);
    });

    it('holds a series change until a running relink of that series has committed', async () => {
      const relink = await pool.connect();
      try {
        await relink.query('BEGIN');
        await relink.query(`SELECT pg_advisory_xact_lock(hashtext('00000000-0000-0000-0000-0000000000a1:Saga')::bigint)`);
        let done = false;
        const patch = changes().volume().then((res) => { done = true; return res; });
        await vi.waitFor(async () => {
          const { rows } = await pool.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`);
          expect(rows).toHaveLength(1);
        });
        expect(done).toBe(false);
        await relink.query('COMMIT');
        expect((await patch).status).toBe(200);
      } finally {
        relink.release();
      }
    });
  });
});
