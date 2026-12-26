/** Accounts: signup and credential checks. */

import { pool } from '../db/pool';
import { conflict } from '../middleware/errors';
import { hashPassword, verifyPassword } from './passwords';
import { LOCAL_ACCOUNT_ID } from './requestContext';

export interface Account {
  accountId: string;
  email: string;
  isAdmin: boolean;
}

interface AccountRow {
  account_id: string;
  email: string;
  is_admin: boolean;
}

export const mapAccount = (r: AccountRow): Account => ({
  accountId: r.account_id, email: r.email, isAdmin: r.is_admin,
});

export const LOCAL_ACCOUNT: Account = { accountId: LOCAL_ACCOUNT_ID, email: 'local@localhost', isAdmin: true };

/** Serialises signups, so only one account can be the first. */
const SIGNUP_LOCK = 'story-bytes:signup';

/** A new account with its first profile. The first one ever (besides the local account) is admin. */
export const createAccount = async (email: string, password: string): Promise<Account> => {
  const passwordHash = await hashPassword(password);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [SIGNUP_LOCK]);
    const { rows } = await client.query<AccountRow>(
      `INSERT INTO accounts (email, password_hash, is_admin)
       VALUES ($1, $2, NOT EXISTS (SELECT 1 FROM accounts WHERE account_id <> $3))
       ON CONFLICT (email) DO NOTHING
       RETURNING account_id, email, is_admin`,
      [email, passwordHash, LOCAL_ACCOUNT_ID],
    );
    if (!rows[0]) throw conflict('An account with this email already exists');
    await client.query('INSERT INTO users (display_name, account_id) VALUES ($1, $2)',
      [email.split('@')[0].slice(0, 80), rows[0].account_id]);
    await client.query('COMMIT');
    return mapAccount(rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

/** The account, or null for an unknown email or a wrong password (indistinguishable). */
export const checkCredentials = async (email: string, password: string): Promise<Account | null> => {
  const { rows } = await pool.query<AccountRow & { password_hash: string }>(
    'SELECT account_id, email, is_admin, password_hash FROM accounts WHERE email = $1', [email],
  );
  const matches = await verifyPassword(rows[0]?.password_hash ?? null, password);
  return matches ? mapAccount(rows[0]) : null;
};
