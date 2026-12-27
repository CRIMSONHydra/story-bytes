/** `accounts:claim-local`: the library that predates accounts moves to one account, all or nothing. */

import { execFile } from 'child_process';
import { resolve } from 'path';
import { promisify } from 'util';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';

const hasDb = Boolean(process.env.TEST_DATABASE_URL);
const LOCAL = '00000000-0000-0000-0000-0000000000a1';
const DEFAULT_USER = '00000000-0000-0000-0000-000000000001';
const run = promisify(execFile);

describe.skipIf(!hasDb)('claimLocalLibrary (real Postgres)', () => {
  let pool: Pool;
  let claim: typeof import('../services/claimLocal').claimLocalLibrary;
  let account: string;
  let story: string;

  beforeAll(async () => {
    ({ pool } = await setupIntegrationDb());
    ({ claimLocalLibrary: claim } = await import('../services/claimLocal.js'));
  });

  afterAll(async () => {
    await teardownIntegrationDb();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM ingest_jobs');
    await pool.query('DELETE FROM llm_usage');
    await pool.query('DELETE FROM stories');
    await pool.query('DELETE FROM accounts WHERE account_id <> $1', [LOCAL]);
    await pool.query('DELETE FROM users WHERE user_id <> $1', [DEFAULT_USER]);
    account = await insertRow(pool, 'accounts', 'account_id', { email: 'me@example.test', password_hash: '!' });
    story = await insertRow(pool, 'stories', 'story_id', { title: 'Mine', external_id: 'sha256:x' });
    await insertRow(pool, 'ingest_jobs', 'job_id', { job_id: 'done', status: 'completed', story_id: story });
    await pool.query(
      `INSERT INTO llm_usage (context, model, account_id) VALUES ('mine', 'm', $1), ('system', 'm', NULL)`, [LOCAL],
    );
    await pool.query(
      'INSERT INTO reading_progress (user_id, story_id, last_chapter_order) VALUES ($1, $2, 4)', [DEFAULT_USER, story],
    );
  });

  const owners = async () => (await pool.query(
    `SELECT (SELECT array_agg(DISTINCT account_id::text) FROM stories) AS stories,
            (SELECT array_agg(DISTINCT account_id::text) FROM ingest_jobs) AS jobs,
            (SELECT array_agg(context ORDER BY context) FROM llm_usage WHERE account_id IS NOT NULL) AS usage`,
  )).rows[0];

  const profiles = async () => (await pool.query<{ user_id: string; account_id: string; display_name: string }>(
    'SELECT user_id, account_id, display_name FROM users ORDER BY created_at, user_id',
  )).rows;

  it("copies the default profile and leaves it with the local account", async () => {
    await insertRow(pool, 'theory_submissions', 'submission_id', {
      story_id: story, user_id: DEFAULT_USER, status: 'completed',
    });
    await insertRow(pool, 'annotations', 'annotation_id', { story_id: story, user_id: DEFAULT_USER, note: 'n' });
    // The profile signup made, which is younger than the default one.
    await insertRow(pool, 'users', 'user_id', { display_name: 'me', account_id: account });

    expect(await claim('ME@example.test')).toEqual({ stories: 1, users: 1, jobs: 1, usage: 1 });

    expect(await owners()).toEqual({ stories: [account], jobs: [account], usage: ['mine'] });
    const all = await profiles();
    expect(all.find((p) => p.user_id === DEFAULT_USER)?.account_id).toBe(LOCAL);
    // The copy is the account's oldest profile, so its default.
    const first = all.filter((p) => p.account_id === account)[0];
    expect(first).toMatchObject({ display_name: 'Default Reader' });
    expect(first.user_id).not.toBe(DEFAULT_USER);
    for (const [table, column] of [['reading_progress', 'user_id'], ['theory_submissions', 'user_id'], ['annotations', 'user_id']]) {
      const { rows } = await pool.query(`SELECT DISTINCT ${column} AS owner FROM ${table}`);
      expect(rows, table).toEqual([{ owner: first.user_id }]);
    }

    expect(await claim('me@example.test')).toEqual({ stories: 0, users: 0, jobs: 0, usage: 0 });
    expect(await profiles()).toHaveLength(3);
  });

  it("drops the identity links of the account's volumes of a series the library joins", async () => {
    const volume = (title: string, number: number, owner: string) => insertRow(pool, 'stories', 'story_id', {
      title, series_title: 'Saga', volume_number: number, account_id: owner,
    });
    const entity = (storyId: string, name: string) => insertRow(pool, 'kg_entities', 'entity_id', {
      story_id: storyId, entity_type: 'character', canonical_name: name, first_chapter_order: 1,
    });
    await volume('Local one', 1, LOCAL);
    const two = await entity(await volume('Theirs two', 2, account), 'Alice');
    const three = await entity(await volume('Theirs three', 3, account), 'Alice Smith');
    await pool.query('UPDATE kg_entities SET series_root_id = $2 WHERE entity_id = $1', [three, two]);
    await pool.query(
      `INSERT INTO kg_entity_links (entity_a, entity_b, link_type, confidence)
       VALUES (LEAST($1::uuid, $2::uuid), GREATEST($1::uuid, $2::uuid), 'same_as', 1)`, [two, three],
    );

    await claim('me@example.test');

    expect((await pool.query('SELECT 1 FROM kg_entity_links')).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM kg_entities WHERE series_root_id IS NOT NULL')).rowCount).toBe(0);
  });

  it('refuses a submission admitted before the claim that runs after it', async () => {
    const { createSubmission } = await import('../services/theories.js');
    const { withStoryLock } = await import('../services/storyLock.js');
    await claim('me@example.test');

    // Still running as the local account, as the request that was let in before the claim would be.
    expect(await createSubmission(story, DEFAULT_USER)).toBeNull();
    expect(await withStoryLock(story, async (_client, exists) => exists)).toBe(false);
    expect((await pool.query('SELECT 1 FROM theory_submissions')).rowCount).toBe(0);
  });

  it('makes a submission that arrives during the claim wait, then refuses it', async () => {
    const { createSubmission } = await import('../services/theories.js');
    const claiming = await pool.connect();
    try {
      await claiming.query('BEGIN');
      await claiming.query('SELECT 1 FROM stories WHERE account_id = $1 FOR NO KEY UPDATE', [LOCAL]);
      await claiming.query('UPDATE stories SET account_id = $1', [account]);
      const submitted = createSubmission(story, DEFAULT_USER);
      await vi.waitFor(async () => {
        expect((await pool.query('SELECT 1 FROM pg_locks WHERE NOT granted')).rowCount).toBeGreaterThan(0);
      });
      await claiming.query('COMMIT');
      expect(await submitted).toBeNull();
    } finally {
      claiming.release();
    }
  });

  it('moves other local profiles as they are', async () => {
    const other = await insertRow(pool, 'users', 'user_id', { display_name: 'Kid' });
    await pool.query('DELETE FROM reading_progress');
    expect(await claim('me@example.test')).toMatchObject({ users: 1 });
    expect((await profiles()).find((p) => p.user_id === other)?.account_id).toBe(account);
    await pool.query('DELETE FROM users WHERE user_id = $1', [other]);
  });

  it.each(['queued', 'active'])('refuses while a theory submission is %s', async (status) => {
    await insertRow(pool, 'theory_submissions', 'submission_id', { story_id: story, status });
    await expect(claim('me@example.test')).rejects.toThrow(/still running/);
    expect((await owners()).stories).toEqual([LOCAL]);
  });

  it.each([
    ['upload', `INSERT INTO ingest_jobs (job_id, status, queue) VALUES ('late', 'queued', 'ingest')`],
    ['backfill', `INSERT INTO ingest_jobs (job_id, status, queue, story_id)
                  SELECT 'late', 'queued', 'backfill', story_id FROM stories`],
    ['theory', `INSERT INTO theory_submissions (story_id, status) SELECT story_id, 'queued' FROM stories`],
  ])('waits for a %s being submitted, then refuses', async (_kind, sql) => {
    const submitter = await pool.connect();
    try {
      await submitter.query('BEGIN');
      await submitter.query(sql);
      const claiming = claim('me@example.test');
      const outcome = expect(claiming).rejects.toThrow(/still running/);
      await vi.waitFor(async () => {
        const { rows } = await pool.query('SELECT 1 FROM pg_locks WHERE NOT granted');
        expect(rows.length).toBeGreaterThan(0);
      });
      await submitter.query('COMMIT');
      await outcome;
    } finally {
      submitter.release();
    }
    expect((await owners()).stories).toEqual([LOCAL]);
  });

  it.each(['nobody@example.test', 'local@localhost'])('refuses %s and moves nothing', async (email) => {
    await expect(claim(email)).rejects.toThrow(/No account|built-in local account/);
    expect((await owners()).stories).toEqual([LOCAL]);
  });

  it('refuses while a local job is still running', async () => {
    await pool.query(`UPDATE ingest_jobs SET status = 'active'`);
    await expect(claim('me@example.test')).rejects.toThrow(/still running/);
    expect((await owners()).stories).toEqual([LOCAL]);
  });

  it('refuses, naming them, when the account already has the same file', async () => {
    await insertRow(pool, 'stories', 'story_id', { title: 'Copy', external_id: 'sha256:x', account_id: account });
    await expect(claim('me@example.test')).rejects.toThrow(/Mine/);
    expect((await profiles()).map((p) => p.account_id)).toEqual([LOCAL]);
  });

  it('runs from the command line', async () => {
    const backend = resolve(__dirname, '../..');
    const cli = (...args: string[]) => run(
      resolve(backend, 'node_modules/.bin/tsx'), ['src/scripts/claimLocal.ts', ...args],
      { cwd: backend, env: process.env },
    );
    const { stdout } = await cli('--', '--email', 'me@example.test');
    expect(stdout).toContain('1 stories');
    expect((await owners()).stories).toEqual([account]);
    await expect(cli()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('--email') });
  });
});
