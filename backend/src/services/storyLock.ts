/** A transaction that holds the story row, serialising everything that renumbers or adds chapters. */

import type { PoolClient } from 'pg';

import { pool } from '../db/pool';

/** Run `work` in a transaction with the story locked; `exists` is false for an unknown story. */
export const withStoryLock = async <T>(
  storyId: string,
  work: (client: PoolClient, exists: boolean) => Promise<T>,
): Promise<T> => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // NO KEY UPDATE still excludes the loader's FOR UPDATE, but lets rows referencing the story in.
    const { rowCount } = await client.query(
      'SELECT 1 FROM stories WHERE story_id = $1 FOR NO KEY UPDATE',
      [storyId],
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
