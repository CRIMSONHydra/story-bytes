/**
 * Users/profiles service (M4). Thin data layer over the `users` table. A profile is a reader within
 * one account (accounts.ts holds the login); other accounts' profiles do not exist here.
 */

import { pool } from '../db/pool';
import { conflict } from '../middleware/errors';
import { env } from '../config/env';
import { isScoping, ownedBy } from './libraryScope';
import { currentAccountId } from './requestContext';
import { DEFAULT_USER_ID } from './spoilerScope';

export interface User {
  userId: string;
  displayName: string;
  avatarColor: string | null;
  createdAt: string;
  updatedAt: string;
}

interface UserRow {
  user_id: string;
  display_name: string;
  avatar_color: string | null;
  created_at: Date;
  updated_at: Date;
}

const mapUser = (r: UserRow): User => ({
  userId: r.user_id,
  displayName: r.display_name,
  avatarColor: r.avatar_color,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

const SELECT = 'SELECT user_id, display_name, avatar_color, created_at, updated_at FROM users';

export const listUsers = async (): Promise<User[]> => {
  const own = ownedBy('account_id', 1);
  const { rows } = await pool.query<UserRow>(`${SELECT} WHERE TRUE${own.sql} ORDER BY created_at`, own.params);
  return rows.map(mapUser);
};

export const getUser = async (userId: string): Promise<User | null> => {
  const own = ownedBy('account_id', 2);
  const { rows } = await pool.query<UserRow>(`${SELECT} WHERE user_id = $1${own.sql}`, [userId, ...own.params]);
  return rows[0] ? mapUser(rows[0]) : null;
};

/** Fast existence check for the identity middleware (avoids materializing the row). */
export const userExists = async (userId: string): Promise<boolean> => {
  const own = ownedBy('account_id', 2);
  const { rowCount } = await pool.query(`SELECT 1 FROM users WHERE user_id = $1${own.sql}`, [userId, ...own.params]);
  return (rowCount ?? 0) > 0;
};

/** The profile a request without `x-user-id` acts as in accounts mode: the account's first. */
export const defaultProfileId = async (): Promise<string | null> => {
  const { rows } = await pool.query<{ user_id: string }>(
    'SELECT user_id FROM users WHERE account_id = $1 ORDER BY created_at, user_id LIMIT 1', [currentAccountId()],
  );
  return rows[0]?.user_id ?? null;
};

export const createUser = async (displayName: string, avatarColor?: string): Promise<User> => {
  // Without scoping the column default (the local account) applies.
  const [column, placeholder, params] = isScoping()
    ? [', account_id', ', $3', [currentAccountId()]]
    : ['', '', []];
  const { rows } = await pool.query<UserRow>(
    `INSERT INTO users (display_name, avatar_color${column}) VALUES ($1, $2${placeholder})
     RETURNING user_id, display_name, avatar_color, created_at, updated_at`,
    [displayName, avatarColor ?? null, ...params],
  );
  return mapUser(rows[0]);
};

export const updateUser = async (
  userId: string,
  fields: { displayName?: string; avatarColor?: string },
): Promise<User | null> => {
  const own = ownedBy('account_id', 4);
  const { rows } = await pool.query<UserRow>(
    `UPDATE users
     SET display_name = COALESCE($2, display_name),
         avatar_color = COALESCE($3, avatar_color),
         updated_at = NOW()
     WHERE user_id = $1${own.sql}
     RETURNING user_id, display_name, avatar_color, created_at, updated_at`,
    [userId, fields.displayName ?? null, fields.avatarColor ?? null, ...own.params],
  );
  return rows[0] ? mapUser(rows[0]) : null;
};

/** Requests without an `x-user-id` header act as the default profile, so it cannot be removed. */
export const deleteUser = async (userId: string): Promise<boolean> => {
  const fallback = env.authMode === 'accounts' ? await defaultProfileId() : DEFAULT_USER_ID;
  // The database compares ids without regard to case, so this must too.
  if (userId.toLowerCase() === fallback) throw conflict('The default profile cannot be deleted');
  const own = ownedBy('account_id', 2);
  const { rowCount } = await pool.query(`DELETE FROM users WHERE user_id = $1${own.sql}`, [userId, ...own.params]);
  return (rowCount ?? 0) > 0;
};
