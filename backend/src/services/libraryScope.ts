/**
 * When queries and routes must be restricted to one library. A local-mode database that has only the
 * local account is one library, so nothing is filtered. It stays filtered if other accounts exist:
 * switching back to local mode (which has no login) must not expose their books.
 */

import { pool } from '../db/pool';
import { env } from '../config/env';
import { logger } from './logger';
import { currentAccountId, LOCAL_ACCOUNT_ID } from './requestContext';

let foreignAccounts = false;

export const isScoping = (): boolean => env.authMode === 'accounts' || foreignAccounts;

/** Run once before serving. If it cannot tell, it assumes there are other accounts. */
export const detectForeignAccounts = async (): Promise<void> => {
  try {
    const { rows } = await pool.query('SELECT 1 FROM accounts WHERE account_id <> $1 LIMIT 1', [LOCAL_ACCOUNT_ID]);
    foreignAccounts = rows.length > 0;
  } catch (err) {
    logger.warn({ err }, 'Could not check for other accounts; restricting to the local library');
    foreignAccounts = true;
  }
};

/**
 * `AND <column> = $<index>` with its parameter, or nothing when there is only one library. `column`
 * is a code constant, never input.
 */
export const ownedBy = (column: string, index: number): { sql: string; params: string[] } =>
  isScoping()
    ? { sql: ` AND ${column} = $${index}`, params: [currentAccountId()] }
    : { sql: '', params: [] };
