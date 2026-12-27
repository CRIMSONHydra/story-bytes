/** A transaction that holds the story row, serialising everything that renumbers or adds chapters. */

import type { PoolClient } from 'pg';

import { pool } from '../db/pool';
import { currentAccountId } from './requestContext';

/**
 * Run `work` in a transaction with the story locked; `exists` is false for an unknown story, and for one
 * that is not the caller's once the lock is held (claim-local may have moved it while we waited).
 */
export const withStoryLock = async <T>(
  storyId: string,
  work: (client: PoolClient, exists: boolean) => Promise<T>,
): Promise<T> => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // NO KEY UPDATE still excludes the loader's FOR UPDATE, but lets rows referencing the story in.
    const { rowCount } = await client.query(
      'SELECT 1 FROM stories WHERE story_id = $1 AND account_id = $2 FOR NO KEY UPDATE',
      [storyId, currentAccountId()],
    );
    const result = await work(client, Boolean(rowCount));
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};
