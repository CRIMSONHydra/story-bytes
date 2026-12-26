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
import { setupIntegrationDb, teardownIntegrationDb } from './setup';

vi.mock('../services/llm', () => import('./llmMock.js'));
vi.mock('../services/generator', () => ({ generateImage: vi.fn() }));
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
      expect((await as(b).get('/admin/stories')).status).toBe(403);
      expect((await as(b).get('/admin/usage')).status).toBe(403);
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
        ['trace', () => u().get(`/admin/traces/${l.traceId}`)],
        ['ingest into story', () => u().post('/admin/ingest')
          .field('targetStoryId', s).attach('file', Buffer.from('a new chapter'), 'next.txt')],
      ];
    };

    beforeAll(async () => {
      // Admin, so that the admin routes are refused by ownership and not by role.
      await pool.query('UPDATE accounts SET is_admin = TRUE WHERE account_id = $1', [b.accountId]);
    });

    it('answers 404 everywhere and changes nothing', async () => {
      const before = await snapshotOfA();
      for (const [name, attempt] of attempts(libraryA)) {
        const res = await attempt();
        expect(res.status, `${name}: ${res.text.slice(0, 300)}`).toBe(404);
        expect(res.text, name).not.toContain(A_CANARY);
      }
      expect(await snapshotOfA()).toBe(before);
    });

    it('reaches its own equivalents, so the 404s are about ownership', async () => {
      for (const path of [
        `/stories/${libraryB.story.storyId}`, `/chapters/${libraryB.chapterId}`,
        `/theories/${libraryB.submissionId}`, `/generated-images/${libraryB.imageId}`,
        `/assets/${libraryB.assetId}/image`, `/users/${libraryB.profileId}`, `/jobs/${libraryB.jobId}`,
        `/admin/traces/${libraryB.traceId}`, `/entities/${libraryB.story.visibleEntityId}?upToChapter=3`,
      ]) {
        expect((await as(b).get(path)).status, path).toBe(200);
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
