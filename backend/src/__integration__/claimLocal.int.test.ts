/** `accounts:claim-local`: the library that predates accounts moves to one account, all or nothing. */

import { execFile } from 'child_process';
import { resolve } from 'path';
import { promisify } from 'util';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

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
    await pool.query(
      `INSERT INTO users (user_id, display_name) VALUES ($1, 'Default Reader')
       ON CONFLICT (user_id) DO UPDATE SET account_id = $2`,
      [DEFAULT_USER, LOCAL],
    );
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
            (SELECT array_agg(DISTINCT account_id::text) FROM users) AS users,
            (SELECT array_agg(DISTINCT account_id::text) FROM ingest_jobs) AS jobs,
            (SELECT array_agg(context ORDER BY context) FROM llm_usage WHERE account_id IS NOT NULL) AS usage`,
  )).rows[0];

  it('moves every local row, keeps progress, and does nothing the second time', async () => {
    expect(await claim('ME@example.test')).toEqual({ stories: 1, users: 1, jobs: 1, usage: 1 });
    expect(await owners()).toEqual({ stories: [account], users: [account], jobs: [account], usage: ['mine'] });
    const { rows } = await pool.query('SELECT last_chapter_order FROM reading_progress WHERE user_id = $1', [DEFAULT_USER]);
    expect(rows).toEqual([{ last_chapter_order: 4 }]);
    expect(await claim('me@example.test')).toEqual({ stories: 0, users: 0, jobs: 0, usage: 0 });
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
    expect((await owners()).users).toEqual([LOCAL]);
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
