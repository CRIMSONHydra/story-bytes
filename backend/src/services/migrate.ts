/**
 * Applies db/migrations at boot (the Docker image runs this before the server starts). Only the wait
 * for the database is retried: a migration that fails is a real error and fails at once.
 */

import { resolve } from 'path';

import { runner } from 'node-pg-migrate';
import { Client } from 'pg';

import { logger } from './logger';

/** The same relative path from `src/services` and from `dist/services`. */
const MIGRATIONS_DIR = resolve(__dirname, '../../../db/migrations');

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const probe = async (databaseUrl: string): Promise<void> => {
  const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    await client.query('SELECT 1');
  } finally {
    await client.end();
  }
};

export interface MigrateOptions {
  /** How long to wait for the database to accept connections. */
  timeoutMs?: number;
  intervalMs?: number;
}

export const waitForDatabase = async (
  databaseUrl: string,
  { timeoutMs = 60_000, intervalMs = 1000 }: MigrateOptions = {},
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await probe(databaseUrl);
      return;
    } catch (err) {
      if (Date.now() + intervalMs >= deadline) throw err;
      logger.info('Waiting for the database...');
      await sleep(intervalMs);
    }
  }
};

/** Wait for the database, then apply every pending migration. Returns the names applied. */
export const migrateDatabase = async (databaseUrl: string, options?: MigrateOptions): Promise<string[]> => {
  await waitForDatabase(databaseUrl, options);
  const applied = await runner({
    databaseUrl,
    dir: MIGRATIONS_DIR,
    direction: 'up',
    migrationsTable: 'schema_migrations',
    log: (message: string) => logger.debug(message),
  });
  return applied.map((migration) => migration.name);
};
