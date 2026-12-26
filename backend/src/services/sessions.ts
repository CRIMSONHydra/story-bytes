/** Server-side sessions. The client holds a random token; only its sha256 is stored. */

import { createHash, randomBytes } from 'crypto';

import { pool } from '../db/pool';
import { mapAccount, type Account } from './accounts';

export const SESSION_DAYS = 30;
/** 32 random bytes, base64url. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const digest = (token: string): Buffer => createHash('sha256').update(token).digest();

export const createSession = async (accountId: string, userAgent?: string): Promise<string> => {
  const token = randomBytes(32).toString('base64url');
  await pool.query('DELETE FROM sessions WHERE expires_at < NOW()');
  await pool.query(
    `INSERT INTO sessions (token_hash, account_id, expires_at, user_agent)
     VALUES ($1, $2, NOW() + make_interval(days => $3), $4)`,
    [digest(token), accountId, SESSION_DAYS, userAgent?.slice(0, 400) ?? null],
  );
  return token;
};

/**
 * The account of a live session, or null. Expiry slides: `renewed` says it was pushed out again (at
 * most once a day), so the cookie should be sent anew.
 */
export const resolveSession = async (token: string): Promise<{ account: Account; renewed: boolean } | null> => {
  if (!TOKEN.test(token)) return null;
  const { rows } = await pool.query<{
    account_id: string; email: string; is_admin: boolean; stale: boolean;
  }>(
    `SELECT a.account_id, a.email, a.is_admin,
            s.expires_at < NOW() + make_interval(days => $2 - 1) AS stale
     FROM sessions s JOIN accounts a ON a.account_id = s.account_id
     WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
    [digest(token), SESSION_DAYS],
  );
  if (!rows[0]) return null;
  if (rows[0].stale) {
    await pool.query('UPDATE sessions SET expires_at = NOW() + make_interval(days => $2) WHERE token_hash = $1',
      [digest(token), SESSION_DAYS]);
  }
  return { account: mapAccount(rows[0]), renewed: rows[0].stale };
};

export const deleteSession = async (token: string): Promise<void> => {
  await pool.query('DELETE FROM sessions WHERE token_hash = $1', [digest(token)]);
};
