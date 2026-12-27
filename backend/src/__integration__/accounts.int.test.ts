/**
 * Accounts against a real Postgres: sessions, and private libraries. Account B must not reach
 * anything of account A's through any endpoint family, although both hold a series of the same name.
 * Generation echoes its prompt (llmMock), so the sweep also covers what reaches the model.
 */

import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { A_CANARY, seedLibrary, type Library } from './accountsFixtures';
import { insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';

// Read by config/models at import, which the static fixture imports reach.
vi.hoisted(() => {
  process.env.IMAGE_GEN_DAILY_CAP = '1';
  process.env.IMAGE_GEN_ENABLED = 'true';
});
vi.mock('../services/llm', () => import('./llmMock.js'));
vi.mock('../services/generator', () => ({
  generateImage: vi.fn(async () => ({ data: Buffer.from('89504e470d0a1a0a', 'hex'), mimeType: 'image/png' })),
}));
vi.mock('../jobs/queue', () => ({
  enqueueIngest: vi.fn(), enqueueIngestContinue: vi.fn(), enqueueTheory: vi.fn(), enqueueBackfill: vi.fn(),
  enqueueEmbedChapter: vi.fn(), cancelQueuedJob: vi.fn(),
}));

const hasDb = Boolean(process.env.TEST_DATABASE_URL);
const LOCAL = '00000000-0000-0000-0000-0000000000a1';
const SERIES = 'The Same Saga';
const PASSWORD = 'correct horse battery';

interface Session {
  accountId: string;
  cookie: string;
}

describe.skipIf(!hasDb)('accounts and private libraries (real Postgres)', () => {
  let pool: Pool;
  let app: Express;
  let dataDir: string;
  let a: Session;
  let b: Session;
  let libraryA: Library;
  let libraryB: Library;

  const signup = async (email: string): Promise<Session> => {
    const res = await request(app).post('/api/auth/signup').send({ email, password: PASSWORD });
    expect(res.status).toBe(201);
    return { accountId: res.body.accountId, cookie: res.headers['set-cookie'][0].split(';')[0] };
  };

  const as = (session: Session) => ({
    get: (path: string) => request(app).get(`/api${path}`).set('Cookie', session.cookie),
    post: (path: string, body?: object) => request(app).post(`/api${path}`).set('Cookie', session.cookie).send(body),
    put: (path: string, body?: object) => request(app).put(`/api${path}`).set('Cookie', session.cookie).send(body),
    patch: (path: string, body?: object) => request(app).patch(`/api${path}`).set('Cookie', session.cookie).send(body),
    delete: (path: string) => request(app).delete(`/api${path}`).set('Cookie', session.cookie),
  });

  /** Every row that account A owns, to prove nothing B sent changed it. */
  const snapshotOfA = async (): Promise<string> => {
    const ids = [libraryA.story.seriesIds];
    const queries = [
      'SELECT * FROM stories WHERE story_id = ANY($1::uuid[]) ORDER BY story_id',
      'SELECT chapter_id, chapter_order, title, is_front_matter FROM chapters WHERE story_id = ANY($1::uuid[]) ORDER BY chapter_id',
      'SELECT * FROM reading_progress WHERE story_id = ANY($1::uuid[]) ORDER BY story_id',
      'SELECT job_id, status, account_id FROM ingest_jobs WHERE story_id = ANY($1::uuid[]) ORDER BY job_id',
      'SELECT count(*) FROM theory_submissions WHERE story_id = ANY($1::uuid[])',
    ];
    const results = await Promise.all(queries.map((q) => pool.query(q, ids)));
    const profiles = await pool.query('SELECT * FROM users WHERE account_id = $1 ORDER BY user_id', [a.accountId]);
    return JSON.stringify([...results.map((r) => r.rows), profiles.rows]);
  };

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'sb-accounts-'));
    process.env.AUTH_MODE = 'accounts';
    process.env.SIGNUP_ENABLED = 'true';
    process.env.DATA_DIR = dataDir;
    delete process.env.ADMIN_TOKEN;
    ({ pool } = await setupIntegrationDb());
    const { createApp } = await import('../app.js');
    app = createApp();
    a = await signup('a@example.test');
    b = await signup('b@example.test');
    libraryA = await seedLibrary(pool, dataDir, a.accountId, SERIES, A_CANARY);
    libraryB = await seedLibrary(pool, dataDir, b.accountId, SERIES, '');
  });

  afterAll(async () => {
    await teardownIntegrationDb();
    await rm(dataDir, { recursive: true, force: true });
  });

  describe('sessions', () => {
    it('refuses every data route without a session', async () => {
      for (const path of ['/stories', '/users', '/series', `/stories/${libraryA.story.storyId}`, '/admin/stories']) {
        const res = await request(app).get(`/api${path}`);
        expect(res.status, path).toBe(401);
      }
    });

    it('makes the first account to sign up the admin, and no other', async () => {
      expect((await as(a).get('/auth/me')).body).toEqual({
        accountId: a.accountId, email: 'a@example.test', isAdmin: true, authMode: 'accounts',
      });
      expect((await as(b).get('/auth/me')).body.isAdmin).toBe(false);
      expect((await as(b).get('/admin/traces/00000000-0000-4000-8000-000000000000')).status).toBe(403);
      expect((await as(b).get('/admin/usage?groupBy=account')).status).toBe(403);
      expect((await as(b).get('/admin/jobs?scope=all')).status).toBe(403);
    });

    it('logs in with the right password only, storing just a hash of the token', async () => {
      const bad = await request(app).post('/api/auth/login').send({ email: 'a@example.test', password: 'wrong wrong wrong' });
      const unknown = await request(app).post('/api/auth/login').send({ email: 'no@example.test', password: PASSWORD });
      expect([bad.status, unknown.status]).toEqual([401, 401]);
      expect(bad.body.error.message).toBe(unknown.body.error.message);

      const res = await request(app).post('/api/auth/login').send({ email: 'A@Example.Test', password: PASSWORD });
      expect(res.status).toBe(200);
      const cookie: string = res.headers['set-cookie'][0];
      expect(cookie).toMatch(/^sb_session=[A-Za-z0-9_-]{43};/);
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('SameSite=Lax');
      const token = cookie.split(';')[0].split('=')[1];
      const { rows } = await pool.query(
        `SELECT 1 FROM sessions WHERE token_hash = sha256(convert_to($1, 'UTF8'))`, [token],
      );
      expect(rows).toHaveLength(1);

      const session = { accountId: a.accountId, cookie: cookie.split(';')[0] };
      expect((await as(session).post('/auth/logout')).status).toBe(204);
      expect((await as(session).get('/auth/me')).status).toBe(401);
    });

    it('refuses an expired session, and extends one that is used', async () => {
      const expired = await signup('expired@example.test');
      await pool.query(`UPDATE sessions SET expires_at = NOW() - INTERVAL '1 second' WHERE account_id = $1`, [expired.accountId]);
      expect((await as(expired).get('/stories')).status).toBe(401);

      await pool.query(`UPDATE sessions SET expires_at = NOW() + INTERVAL '2 days' WHERE account_id = $1`, [expired.accountId]);
      const res = await as(expired).get('/stories');
      expect(res.status).toBe(200);
      expect(res.headers['set-cookie'][0]).toContain('Max-Age=2592000');
      const { rows } = await pool.query<{ days: string }>(
        'SELECT EXTRACT(EPOCH FROM expires_at - NOW()) / 86400 AS days FROM sessions WHERE account_id = $1',
        [expired.accountId],
      );
      expect(Number(rows[0].days)).toBeGreaterThan(29);
    });

    it('ends the old session when the same client logs in again', async () => {
      const first = await signup('again@example.test');
      const res = await as(first).post('/auth/login', { email: 'again@example.test', password: PASSWORD });
      expect(res.status).toBe(200);
      expect((await as(first).get('/auth/me')).status).toBe(401);
      const { rows } = await pool.query('SELECT 1 FROM sessions WHERE account_id = $1', [first.accountId]);
      expect(rows).toHaveLength(1);
    });

    it('refuses a taken email and a short password', async () => {
      const taken = await request(app).post('/api/auth/signup').send({ email: 'A@example.test', password: PASSWORD });
      expect(taken.status).toBe(409);
      const short = await request(app).post('/api/auth/signup').send({ email: 'c@example.test', password: 'elevenchars' });
      expect(short.status).toBe(400);
    });
  });

  describe("account B against account A's ids", () => {
    const attempts = (l: Library): [string, () => request.Test][] => {
      const s = l.story.storyId;
      const e = l.story.visibleEntityId;
      const u = () => as(b);
      const at = 'upToChapter=3';
      return [
        ['story', () => u().get(`/stories/${s}`)],
        ['chapter list', () => u().get(`/stories/${s}/chapters`)],
        ['chapter', () => u().get(`/chapters/${l.chapterId}`)],
        ['chapter admin list', () => u().get(`/stories/${s}/chapters/manage`)],
        ['estimate', () => u().post(`/stories/${s}/chapters/estimate`, { text: 'hello there' })],
        ['append', () => u().post(`/stories/${s}/chapters`, { title: 't', text: 'some text to append' })],
        ['reorder', () => u().post(`/stories/${s}/chapters/reorder`, { order: [l.chapterId] })],
        ['rename chapter', () => u().patch(`/chapters/${l.chapterId}`, { title: 'mine now' })],
        ['delete chapter', () => u().delete(`/chapters/${l.chapterId}`)],
        ['chat', () => u().post('/chat', { query: 'Aria lantern', storyId: s, currentChapter: 3 })],
        ['submit theory', () => u().post(`/stories/${s}/theories`, { text: 'a theory that is long enough to pass' })],
        ['list theories', () => u().get(`/stories/${s}/theories`)],
        ['theory', () => u().get(`/theories/${l.submissionId}`)],
        ['summarize', () => u().post(`/stories/${s}/summarize`, { upToChapter: 3 })],
        ['recap', () => u().get(`/stories/${s}/recap?${at}&foreshadow=1`)],
        ['cast', () => u().get(`/stories/${s}/cast?${at}`)],
        ['generate image', () => u().post(`/stories/${s}/entities/${e}/image?${at}`)],
        ['generated image', () => u().get(`/generated-images/${l.imageId}`)],
        ['graph', () => u().get(`/stories/${s}/graph?${at}`)],
        ['entities', () => u().get(`/stories/${s}/entities?${at}`)],
        ['entity', () => u().get(`/entities/${e}?${at}`)],
        ['entity with own story', () => u().get(`/entities/${e}?${at}&storyId=${libraryB.story.storyId}`)],
        ['own entity with their story', () => u().get(`/entities/${libraryB.story.visibleEntityId}?${at}&storyId=${s}`)],
        ['threads', () => u().get(`/stories/${s}/threads?${at}`)],
        ['asset', () => u().get(`/assets/${l.assetId}/image`)],
        ['story image', () => u().get(`/stories/${s}/image?path=past.png`)],
        ['series chapters', () => u().get(`/stories/${s}/series-chapters`)],
        ['progress', () => u().get(`/stories/${s}/progress`)],
        ['set progress', () => u().put(`/stories/${s}/progress`, { furthestChapterOrder: 6 })],
        ['profile', () => u().get(`/users/${l.profileId}`)],
        ['rename profile', () => u().put(`/users/${l.profileId}`, { displayName: 'mine now' })],
        ['delete profile', () => u().delete(`/users/${l.profileId}`)],
        ['act as profile', () => u().get('/stories').set('x-user-id', l.profileId)],
        ['job', () => u().get(`/jobs/${l.jobId}`)],
        ['cancel job', () => u().post(`/admin/jobs/${l.jobId}/cancel`)],
        ['confirm job', () => u().post(`/admin/jobs/${l.jobId}/confirm`, { as: 'volume' })],
        ['confirm into story', () => u().post(`/admin/jobs/${libraryB.jobId}/confirm`, { as: 'chapter', storyId: s })],
        ['update story', () => u().patch(`/admin/stories/${s}`, { seriesTitle: 'mine now' })],
        ['delete story', () => u().delete(`/admin/stories/${s}`)],
        ['backfill', () => u().post(`/admin/stories/${s}/backfill`)],
        ['their entity in own story', () => u().post(`/stories/${libraryB.story.storyId}/entities/${e}/image?${at}`)],
        ['ingest into story', () => u().post('/admin/ingest')
          .field('targetStoryId', s).attach('file', Buffer.from('a new chapter'), 'next.txt')],
      ];
    };

    it('answers 404 everywhere and changes nothing', async () => {
      const before = await snapshotOfA();
      for (const [name, attempt] of attempts(libraryA)) {
        const res = await attempt();
        expect(res.status, `${name}: ${res.text.slice(0, 300)}`).toBe(404);
        expect(res.text, name).not.toContain(A_CANARY);
      }
      expect(await snapshotOfA()).toBe(before);
    });

    it('keeps traces to administrators, who see only their own', async () => {
      expect((await as(b).get(`/admin/traces/${libraryA.traceId}`)).status).toBe(403);
      expect((await as(a).get(`/admin/traces/${libraryB.traceId}`)).status).toBe(404);
      const own = await as(a).get(`/admin/traces/${libraryA.traceId}`);
      expect(own.status).toBe(200);
      expect(own.text).toContain(A_CANARY);
    });

    /** The by-id reads of one library, each of which shows some of that library's text. */
    const byId = (l: Library): string[] => {
      const e = l.story.visibleEntityId;
      return [
        `/stories/${l.story.storyId}`, `/chapters/${l.chapterId}`, `/entities/${e}?upToChapter=3`,
        `/theories/${l.submissionId}`, `/jobs/${l.jobId}`, `/assets/${l.assetId}/image`,
        `/generated-images/${l.imageId}`, `/users/${l.profileId}`,
      ];
    };
    const bodyOf = (res: request.Response): string =>
      Buffer.isBuffer(res.body) ? res.body.toString() : res.text;

    it('would see the canary: A reads it through the same routes (positive control)', async () => {
      const s = libraryA.story.storyId;
      for (const path of [...byId(libraryA), `/stories/${s}/graph?upToChapter=3`, `/stories/${s}/theories`, '/admin/jobs']) {
        const res = await as(a).get(path);
        expect(res.status, path).toBe(200);
        expect(bodyOf(res), path).toContain(A_CANARY);
      }
      const chat = await as(a).post('/chat', { query: 'Aria lantern', storyId: s, currentChapter: 3 });
      expect(chat.text).toContain(A_CANARY);
    });

    it('reaches its own equivalents by id, with nothing of A in them', async () => {
      for (const path of byId(libraryB)) {
        const res = await as(b).get(path);
        expect(res.status, path).toBe(200);
        expect(bodyOf(res), path).not.toContain(A_CANARY);
      }
    });

    it("never shows A's content in B's lists, series, graph, summaries or chat", async () => {
      const s = libraryB.story.storyId;
      const at = 'upToChapter=3';
      const responses = await Promise.all([
        as(b).get('/stories'), as(b).get('/series'), as(b).get('/users'),
        as(b).get('/admin/stories'), as(b).get('/admin/jobs'),
        as(b).get(`/stories/${s}/series-chapters`), as(b).get(`/stories/${s}/graph?${at}`),
        as(b).get(`/stories/${s}/entities?${at}`), as(b).get(`/stories/${s}/cast?${at}`),
        as(b).get(`/stories/${s}/threads?${at}`), as(b).get(`/stories/${s}/recap?${at}&foreshadow=1`),
        as(b).get(`/stories/${s}/theories`), as(b).post(`/stories/${s}/summarize`, { upToChapter: 3 }),
        ...['recall', 'theory', 'foreshadowing'].map((mode) =>
          as(b).post('/chat', { query: 'Aria lantern', storyId: s, currentChapter: 3, mode })),
        as(b).post('/chat', { query: 'recap Aria lantern', storyId: s, currentChapter: 3 }),
      ]);
      for (const [index, res] of responses.entries()) {
        const which = `response ${index}: ${res.text.slice(0, 300)}`;
        expect(res.status, which).toBe(200);
        expect(res.text, which).not.toContain(A_CANARY);
        for (const id of libraryA.story.seriesIds) expect(res.text, which).not.toContain(id);
      }
    });

    it('builds each series from one library', async () => {
      const chapters = await as(b).get(`/stories/${libraryB.story.storyId}/series-chapters`);
      expect(chapters.body.map((v: { story_id: string }) => v.story_id)).toEqual(libraryB.story.seriesIds);
      const series = await as(b).get('/series');
      expect(series.body).toEqual([expect.objectContaining({ series_title: SERIES, story_count: 4 })]);
    });

    it('serves images as private to the browser', async () => {
      const res = await as(b).get(`/assets/${libraryB.assetId}/image`);
      expect(res.headers['cache-control']).toBe('private, no-cache');
    });

    it('keeps new profiles in the account that made them', async () => {
      const made = await as(b).post('/users', { displayName: 'Second reader' });
      expect(made.status).toBe(201);
      expect((await as(a).get('/users')).text).not.toContain(made.body.userId);
      expect((await as(a).get(`/users/${made.body.userId}`)).status).toBe(404);
      expect((await as(b).delete(`/users/${made.body.userId}`)).status).toBe(204);
    });

    it('cannot delete its own default profile', async () => {
      expect((await as(b).delete(`/users/${libraryB.profileId}`)).status).toBeLessThan(300);
      const { rows } = await pool.query<{ user_id: string }>(
        'SELECT user_id FROM users WHERE account_id = $1', [b.accountId],
      );
      expect(rows).toHaveLength(1);
      expect((await as(b).delete(`/users/${rows[0].user_id}`)).status).toBe(409);
      // The database ignores the case of an id, so the guard has to as well.
      expect((await as(b).delete(`/users/${rows[0].user_id.toUpperCase()}`)).status).toBe(409);
    });
  });

  describe('uploads and jobs', () => {
    const upload = (session: Session) => as(session).post('/admin/ingest')
      .attach('file', Buffer.from('Chapter 1\nthe very same bytes'), 'same.txt');

    it('never deduplicates one account onto the other', async () => {
      const first = await upload(a);
      const second = await upload(b);
      expect([first.status, second.status]).toEqual([202, 202]);
      expect(second.body.jobId).not.toBe(first.body.jobId);
      expect(second.body.deduplicated).toBeUndefined();
      const again = await upload(b);
      expect(again.body).toMatchObject({ jobId: second.body.jobId, deduplicated: true });

      const { rows } = await pool.query(
        'SELECT job_id, account_id FROM ingest_jobs WHERE job_id = ANY($1::text[])',
        [[first.body.jobId, second.body.jobId]],
      );
      expect(Object.fromEntries(rows.map((r) => [r.job_id, r.account_id]))).toEqual({
        [first.body.jobId]: a.accountId, [second.body.jobId]: b.accountId,
      });
      const { enqueueIngest } = await import('../jobs/queue.js');
      expect(vi.mocked(enqueueIngest)).toHaveBeenCalledTimes(2);
    });

    it("does not tie B's upload to A's story of the same file", async () => {
      const { createIngestJob } = await import('../jobs/progress.js');
      const { runAsAccount } = await import('../services/requestContext.js');
      await pool.query(`UPDATE stories SET external_id = 'sha256:shared' WHERE story_id = $1`, [libraryA.story.storyId]);
      await runAsAccount(b.accountId, () => createIngestJob('shared-b', { sourceSha256: 'shared', filename: 'f' }));
      const { rows } = await pool.query(`SELECT story_id, account_id FROM ingest_jobs WHERE job_id = 'shared-b'`);
      expect(rows).toEqual([{ story_id: null, account_id: b.accountId }]);
    });

    it("suggests only the uploader's own stories for a break-less upload", async () => {
      const { suggestUploadTarget } = await import('../services/uploadSuggestion.js');
      const { runAsAccount } = await import('../services/requestContext.js');
      const candidates = await runAsAccount(b.accountId, () => suggestUploadTarget('The Same Saga ch 9.txt'));
      expect(candidates.length).toBeGreaterThan(0);
      for (const c of candidates) expect(libraryB.story.seriesIds).toContain(c.storyId);
    });
  });

  describe('an ordinary account manages its own library', () => {
    let c: Session;
    let storyId: string;

    beforeAll(async () => {
      c = await signup('c@example.test');
      storyId = await insertRow(pool, 'stories', 'story_id', {
        title: 'C Book', series_title: SERIES, volume_number: 1, account_id: c.accountId,
      });
    });

    it('uploads, sees its own suggestion, confirms and cancels', async () => {
      const sent = await as(c).post('/admin/ingest').attach('file', Buffer.from('loose pages of C'), 'loose.txt');
      expect(sent.status).toBe(202);
      const { jobId } = sent.body;
      await pool.query(
        `UPDATE ingest_jobs SET status = 'awaiting_confirmation', extracted_json = 'x.json', awaiting_since = NOW(),
                suggestion = $2, error = 'Python process exited 1: /srv/secret' WHERE job_id = $1`,
        [jobId, JSON.stringify({ as: 'chapter', targetStoryId: storyId, title: 'Two', candidates: [] })],
      );
      const job = await as(c).get(`/jobs/${jobId}`);
      expect(job.body.job.suggestion).toMatchObject({ targetStoryId: storyId });
      expect(job.text).not.toContain('/srv/secret');
      const list = await as(c).get('/admin/jobs');
      expect(list.body.jobs.map((j: { jobId: string }) => j.jobId)).toEqual([jobId]);
      expect(list.text).not.toContain('/srv/secret');
      expect((await as(c).post(`/admin/jobs/${jobId}/confirm`, { as: 'volume' })).status).toBe(202);
      expect((await as(c).post(`/admin/jobs/${jobId}/cancel`)).status).toBe(200);
    });

    it('edits chapters and series, backfills and deletes', async () => {
      const appended = await as(c).post(`/stories/${storyId}/chapters`, { title: 'One', text: 'Some prose of my own.' });
      expect(appended.status).toBe(202);
      await pool.query(`UPDATE ingest_jobs SET status = 'completed' WHERE story_id = $1`, [storyId]);
      const { chapterId } = appended.body;
      expect((await as(c).patch(`/chapters/${chapterId}`, { title: 'Renamed' })).status).toBe(200);
      expect((await as(c).post(`/stories/${storyId}/chapters/reorder`, { order: [chapterId] })).status).toBe(200);
      expect((await as(c).delete(`/chapters/${chapterId}`)).status).toBe(200);
      expect((await as(c).patch(`/admin/stories/${storyId}`, { volumeNumber: 3 })).status).toBe(200);
      expect((await as(c).get('/admin/stories')).body).toHaveLength(1);
      expect((await as(c).post(`/admin/stories/${storyId}/backfill`)).status).toBe(202);
      const again = await as(c).post(`/admin/stories/${storyId}/backfill`);
      expect([again.status, again.body.error.code]).toEqual([409, 'BACKFILL_ALREADY_QUEUED']);
      await pool.query(`UPDATE ingest_jobs SET status = 'active' WHERE story_id = $1 AND queue = 'backfill'`, [storyId]);
      expect((await as(c).post(`/admin/stories/${storyId}/backfill`)).status).toBe(409);
      await pool.query(`UPDATE ingest_jobs SET status = 'failed' WHERE story_id = $1`, [storyId]);
      const both = await Promise.all([1, 2].map(() => as(c).post(`/admin/stories/${storyId}/backfill`)));
      expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
      await pool.query(`UPDATE ingest_jobs SET status = 'completed' WHERE story_id = $1`, [storyId]);
      expect((await as(c).delete(`/admin/stories/${storyId}`)).status).toBe(204);
    });

    it('sees its own usage only', async () => {
      await pool.query('DELETE FROM llm_usage');
      await pool.query(
        `INSERT INTO llm_usage (context, model, input_tokens, account_id)
         VALUES ('mine', 'm', 1, $1), ('theirs', 'm', 2, $2), ('system', 'm', 4, NULL)`,
        [c.accountId, a.accountId],
      );
      const own = await as(c).get('/admin/usage');
      expect(own.status).toBe(200);
      expect(own.body.rows.map((r: { context: string }) => r.context)).toEqual(['mine']);
      expect((await as(a).get('/admin/usage')).body.totalCalls).toBe(3);
    });
  });

  describe('administrators across accounts', () => {
    it('list and cancel every job without seeing what is in it', async () => {
      const jobId = 'stuck-job-of-b';
      await pool.query(
        `INSERT INTO ingest_jobs (job_id, filename, series_title, status, account_id, error)
         VALUES ($1, 'B SECRET TITLE.epub', 'B SECRET SERIES', 'awaiting_confirmation', $2, 'B SECRET ERROR')`,
        [jobId, b.accountId],
      );
      const all = await as(a).get('/admin/jobs?scope=all');
      expect(all.status).toBe(200);
      expect(all.body.jobs).toContainEqual({
        jobId, accountId: b.accountId, status: 'awaiting_confirmation', queue: 'ingest',
        createdAt: expect.any(String), updatedAt: expect.any(String),
      });
      expect(all.text).not.toContain('SECRET');
      expect((await as(a).get('/admin/jobs')).text).not.toContain(jobId);
      expect((await as(a).get(`/jobs/${jobId}`)).status).toBe(404);

      const cancelled = await as(a).post(`/admin/jobs/${jobId}/cancel`);
      expect(cancelled.body).toEqual({ jobId, status: 'cancelled' });
    });

    it('cannot read or change another account\'s story', async () => {
      const s = libraryB.story.storyId;
      expect((await as(a).get(`/stories/${s}`)).status).toBe(404);
      expect((await as(a).delete(`/admin/stories/${s}`)).status).toBe(404);
    });
  });

  describe('daily image cap', () => {
    const portrait = (session: Session, library: Library) => as(session).post(
      `/stories/${library.story.storyId}/entities/${library.story.visibleEntityId}/image?upToChapter=3&force=1`,
    );

    it('is counted per account', async () => {
      expect((await portrait(a, libraryA)).body.status).toBe('ready');
      expect((await portrait(a, libraryA)).body).toEqual({ status: 'blocked', reason: 'Daily image cap reached' });
      expect((await portrait(b, libraryB)).body.status).toBe('ready');
    });
  });

  describe('usage', () => {
    it('records the account from the request, else from the story, and reports by account', async () => {
      const { recordUsage } = await import('../services/usage.js');
      const { runAsAccount } = await import('../services/requestContext.js');
      await pool.query('DELETE FROM llm_usage');
      await runAsAccount(b.accountId, async () => recordUsage({ context: 'req', model: 'm', inputTokens: 1, outputTokens: 0 }));
      recordUsage({ context: 'job', model: 'm', inputTokens: 2, outputTokens: 0, storyId: libraryA.story.storyId });
      recordUsage({ context: 'system', model: 'm', inputTokens: 4, outputTokens: 0 });
      await vi.waitFor(async () => {
        const { rows } = await pool.query('SELECT context, account_id FROM llm_usage ORDER BY context');
        expect(rows).toEqual([
          { context: 'job', account_id: a.accountId },
          { context: 'req', account_id: b.accountId },
          { context: 'system', account_id: null },
        ]);
      });

      const res = await as(a).get('/admin/usage?groupBy=account');
      expect(res.status).toBe(200);
      expect(res.body.rows.map((r: { email: string | null; context: string }) => [r.email, r.context])).toEqual([
        ['a@example.test', 'job'], ['b@example.test', 'req'], [null, 'system'],
      ]);
      expect((await as(a).get('/admin/usage?groupBy=nonsense')).status).toBe(400);
    });
  });

  describe('back in local mode', () => {
    it("shows only the local library, never another account's", async () => {
      const { env } = await import('../config/env.js');
      const { detectForeignAccounts } = await import('../services/libraryScope.js');
      env.authMode = 'local';
      try {
        await detectForeignAccounts();
        const mine = await request(app).get('/api/stories');
        expect(mine.status).toBe(200);
        expect(mine.body).toEqual([]);
        for (const path of [
          `/stories/${libraryA.story.storyId}`, `/chapters/${libraryA.chapterId}`,
          `/assets/${libraryA.assetId}/image`, `/jobs/${libraryA.jobId}`,
        ]) {
          expect((await request(app).get(`/api${path}`)).status, path).toBe(404);
        }
        expect((await request(app).get('/api/series')).body).toEqual([]);
        expect((await request(app).get('/api/users')).body.users).toEqual([
          expect.objectContaining({ userId: '00000000-0000-0000-0000-000000000001' }),
        ]);
        expect((await request(app).get('/api/auth/me')).body).toMatchObject({ accountId: LOCAL, isAdmin: true, authMode: 'local' });
      } finally {
        env.authMode = 'accounts';
      }
    });
  });
});
