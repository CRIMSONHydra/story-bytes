/**
 * Throwaway-database lifecycle for integration tests. Creates `story_bytes_it_<random>` on the
 * TEST_DATABASE_URL server, migrates it, and points `db/pool` at it. The database named in
 * TEST_DATABASE_URL is only used as a connection point for CREATE/DROP DATABASE.
 *
 * Call `setupIntegrationDb()` BEFORE importing anything that imports `config/env` or `db/pool`
 * (use dynamic imports): the pool reads DATABASE_URL at import time.
 */

import { randomBytes } from 'crypto';
import { resolve } from 'path';

import { runner } from 'node-pg-migrate';
import { Client, type Pool } from 'pg';

const DB_NAME_PATTERN = /^story_bytes_it_[0-9a-f]{12}$/;

interface IntegrationDb {
  pool: Pool;
  dbName: string;
}

let dbName: string | null = null;
let closeAppPool: (() => Promise<void>) | null = null;

const runOnServer = async <T extends object>(sql: string, params: string[] = []): Promise<T[]> => {
  const client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
};

/**
 * Pool.end() resolves before the server has closed its sessions, and forcing the drop then kills one
 * whose error nothing handles, failing the run. Wait (at most 5 s) for them to go.
 */
const waitForSessionsToEnd = async (name: string): Promise<void> => {
  for (let attempt = 0; attempt < 50; attempt++) {
    const sessions = await runOnServer('SELECT 1 FROM pg_stat_activity WHERE datname = $1', [name]);
    if (sessions.length === 0) return;
    await new Promise((done) => setTimeout(done, 100));
  }
};

/** Close the app pool and drop the throwaway database. Safe to call twice or after a failed setup. */
export const teardownIntegrationDb = async (): Promise<void> => {
  const name = dbName;
  if (!name) return;
  if (!DB_NAME_PATTERN.test(name)) throw new Error(`Refusing to drop unexpected database ${name}`);
  try {
    await closeAppPool?.();
  } finally {
    closeAppPool = null;
    await waitForSessionsToEnd(name);
    await runOnServer(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    dbName = null;
  }
};

export const setupIntegrationDb = async (): Promise<IntegrationDb> => {
  const serverUrl = process.env.TEST_DATABASE_URL;
  if (!serverUrl) throw new Error('TEST_DATABASE_URL is not set');

  const name = `story_bytes_it_${randomBytes(6).toString('hex')}`;
  await runOnServer(`CREATE DATABASE ${name}`);
  dbName = name;

  try {
    const url = new URL(serverUrl);
    url.pathname = `/${name}`;

    await runner({
      databaseUrl: url.toString(),
      dir: resolve(__dirname, '../../../db/migrations'),
      direction: 'up',
      migrationsTable: 'schema_migrations',
      log: () => undefined,
    });

    // Set before the dynamic import; dotenv never overrides variables that already exist, so a
    // developer's .env can neither redirect the pool nor supply a real API key.
    process.env.DATABASE_URL = url.toString();
    process.env.GEMINI_API_KEY = 'integration-dummy';

    const { pool, closePool } = await import('../db/pool.js');
    closeAppPool = closePool;

    const current = await pool.query<{ name: string }>('SELECT current_database() AS name');
    if (current.rows[0].name !== name) {
      throw new Error(`db/pool is connected to ${current.rows[0].name}, expected ${name}`);
    }
    return { pool, dbName: name };
  } catch (err) {
    await teardownIntegrationDb();
    throw err;
  }
};
