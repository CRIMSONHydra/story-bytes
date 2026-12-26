/**
 * Hand the library that predates accounts (everything the local account owns) to a real account, in
 * one transaction. Reading progress, theories and images follow their stories and profiles. Safe to
 * repeat: a second run finds nothing to move.
 */

import type { PoolClient } from 'pg';

import { pool } from '../db/pool';
import { LOCAL_ACCOUNT_ID } from './requestContext';
import { clearSeriesLinks } from './seriesLinks';

export interface Claimed {
  stories: number;
  users: number;
  jobs: number;
  usage: number;
}

const targetAccount = async (client: PoolClient, email: string): Promise<string> => {
  const { rows } = await client.query<{ account_id: string }>(
    'SELECT account_id FROM accounts WHERE email = $1 FOR UPDATE', [email],
  );
  if (!rows[0]) throw new Error(`No account with email ${email}; sign up first`);
  if (rows[0].account_id === LOCAL_ACCOUNT_ID) throw new Error('That is the built-in local account');
  return rows[0].account_id;
};

const assertMovable = async (client: PoolClient, accountId: string): Promise<void> => {
  // A running job would go on writing as the local account.
  const running = await client.query(
    `SELECT 1 FROM ingest_jobs WHERE account_id = $1 AND status IN ('queued', 'active') LIMIT 1`,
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

/** Where both libraries hold a series of one name, joining them changes what came before what. */
const unlinkJoinedSeries = async (client: PoolClient, accountId: string): Promise<void> => {
  const { rows } = await client.query<{ story_id: string }>(
    `SELECT l.story_id FROM stories l WHERE l.account_id = $1
       AND l.series_title IN (SELECT series_title FROM stories WHERE account_id = $2)`,
    [LOCAL_ACCOUNT_ID, accountId],
  );
  for (const { story_id: storyId } of rows) await clearSeriesLinks(client, storyId);
};

const move = async (client: PoolClient, table: string, accountId: string): Promise<number> => {
  // `table` is one of the constants below.
  const { rowCount } = await client.query(
    `UPDATE ${table} SET account_id = $2 WHERE account_id = $1`, [LOCAL_ACCOUNT_ID, accountId],
  );
  return rowCount ?? 0;
};

export const claimLocalLibrary = async (email: string): Promise<Claimed> => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const accountId = await targetAccount(client, email);
    await assertMovable(client, accountId);
    await unlinkJoinedSeries(client, accountId);
    const claimed = {
      stories: await move(client, 'stories', accountId),
      users: await move(client, 'users', accountId),
      jobs: await move(client, 'ingest_jobs', accountId),
      usage: await move(client, 'llm_usage', accountId),
    };
    await client.query('COMMIT');
    return claimed;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};
