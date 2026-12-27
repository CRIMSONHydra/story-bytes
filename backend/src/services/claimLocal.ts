/**
 * Hand the library that predates accounts (everything the local account owns) to a real account, in
 * one transaction. The default profile stays with the local account, which requests without
 * `x-user-id` act as in local mode: the claiming account gets a copy of it, and what was recorded
 * under it moves to the copy. Safe to repeat: a second run finds nothing to move.
 */

import type { PoolClient } from 'pg';

import { pool } from '../db/pool';
import { LOCAL_ACCOUNT_ID } from './requestContext';
import { DEFAULT_USER_ID } from './spoilerScope';
import { clearSeriesLinks, lockSeries } from './seriesLinks';

export interface Claimed {
  stories: number;
  users: number;
  jobs: number;
  usage: number;
}

const targetAccount = async (client: PoolClient, email: string): Promise<string> => {
  const { rows } = await client.query<{ account_id: string }>(
    // NO KEY UPDATE: a submission's foreign key check on this row must not wait for us.
    'SELECT account_id FROM accounts WHERE email = $1 FOR NO KEY UPDATE', [email],
  );
  if (!rows[0]) throw new Error(`No account with email ${email}; sign up first`);
  if (rows[0].account_id === LOCAL_ACCOUNT_ID) throw new Error('That is the built-in local account');
  return rows[0].account_id;
};

/**
 * Stop new work until commit, then refuse if any is pending. Story rows first, as job submission
 * takes the story lock before it writes its job; then the two tables a submission writes to.
 */
const assertMovable = async (client: PoolClient, accountId: string): Promise<void> => {
  await client.query('SELECT 1 FROM stories WHERE account_id = $1 FOR NO KEY UPDATE', [LOCAL_ACCOUNT_ID]);
  await client.query('LOCK TABLE ingest_jobs, theory_submissions IN SHARE ROW EXCLUSIVE MODE');
  // A running job would go on writing as the local account.
  const running = await client.query(
    `SELECT 1 FROM ingest_jobs WHERE account_id = $1 AND status IN ('queued', 'active')
     UNION ALL
     SELECT 1 FROM theory_submissions t JOIN stories s ON s.story_id = t.story_id
     WHERE s.account_id = $1 AND t.status IN ('queued', 'active')
     LIMIT 1`,
    [LOCAL_ACCOUNT_ID],
  );
  if (running.rows.length > 0) throw new Error('A job of the local library is still running; try again after it');
  const { rows } = await client.query<{ title: string }>(
    `SELECT l.title FROM stories l JOIN stories t ON t.external_id = l.external_id AND t.account_id = $2
     WHERE l.account_id = $1 ORDER BY l.title`,
    [LOCAL_ACCOUNT_ID, accountId],
  );
  if (rows.length > 0) {
    throw new Error(`The account already has the same file as: ${rows.map((r) => r.title).join(', ')}. `
      + 'Delete one copy of each first.');
  }
};

interface Joined {
  story_id: string;
  series_title: string;
}

/** Stories of the local library whose series the account also has. */
const joinedSeries = async (client: PoolClient, accountId: string): Promise<Joined[]> => {
  const { rows } = await client.query<Joined>(
    `SELECT l.story_id, l.series_title FROM stories l WHERE l.account_id = $1
       AND l.series_title IN (SELECT series_title FROM stories WHERE account_id = $2)`,
    [LOCAL_ACCOUNT_ID, accountId],
  );
  return rows;
};

/**
 * Joining two series of one name changes what came before what, so the links of both are dropped. Call
 * once the stories have moved: clearing is scoped to the account a story is in.
 */
const unlinkJoinedSeries = async (client: PoolClient, joined: Joined[]): Promise<void> => {
  for (const { story_id: storyId, series_title: title } of joined) {
    await lockSeries(client, storyId, [title]);
    await clearSeriesLinks(client, storyId);
  }
};

const move = async (client: PoolClient, table: string, accountId: string): Promise<number> => {
  // `table` is one of the constants below.
  const { rowCount } = await client.query(
    `UPDATE ${table} SET account_id = $2 WHERE account_id = $1`, [LOCAL_ACCOUNT_ID, accountId],
  );
  return rowCount ?? 0;
};

/** What refers to a profile, as [table, column]. */
const PROFILE_DATA = [
  ['reading_progress', 'user_id'], ['annotations', 'user_id'], ['theory_submissions', 'user_id'],
  ['knowledge_documents', 'submitted_by'],
] as const;

/** Move the default profile's data to a new profile of the account; 0 if it has none. */
const copyDefaultProfile = async (client: PoolClient, accountId: string): Promise<number> => {
  const hasData = PROFILE_DATA
    .map(([table, column]) => `EXISTS (SELECT 1 FROM ${table} WHERE ${column} = $1)`)
    .join(' OR ');
  // It keeps the default profile's age, which makes it the account's default (oldest) profile.
  const { rows } = await client.query<{ user_id: string }>(
    `INSERT INTO users (display_name, avatar_color, created_at, account_id)
     SELECT display_name, avatar_color, created_at, $2 FROM users WHERE user_id = $1 AND (${hasData})
     RETURNING user_id`,
    [DEFAULT_USER_ID, accountId],
  );
  if (!rows[0]) return 0;
  for (const [table, column] of PROFILE_DATA) {
    await client.query(`UPDATE ${table} SET ${column} = $2 WHERE ${column} = $1`, [DEFAULT_USER_ID, rows[0].user_id]);
  }
  return 1;
};

/** Every local profile but the default one moves as it is. */
const moveProfiles = async (client: PoolClient, accountId: string): Promise<number> => {
  const { rowCount } = await client.query(
    'UPDATE users SET account_id = $2 WHERE account_id = $1 AND user_id <> $3',
    [LOCAL_ACCOUNT_ID, accountId, DEFAULT_USER_ID],
  );
  return (rowCount ?? 0) + await copyDefaultProfile(client, accountId);
};

export const claimLocalLibrary = async (email: string): Promise<Claimed> => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const accountId = await targetAccount(client, email);
    await assertMovable(client, accountId);
    const joined = await joinedSeries(client, accountId);
    const claimed = {
      stories: await move(client, 'stories', accountId),
      users: await moveProfiles(client, accountId),
      jobs: await move(client, 'ingest_jobs', accountId),
      usage: await move(client, 'llm_usage', accountId),
    };
    await unlinkJoinedSeries(client, joined);
    await client.query('COMMIT');
    return claimed;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};
