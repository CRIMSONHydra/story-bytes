/**
 * `node backend/dist/scripts/migrate.js`: what docker/start.sh runs before the server. In development
 * use `pnpm --filter backend migrate:up`.
 */

import { env } from '../config/env';
import { migrateDatabase } from '../services/migrate';

const run = async (): Promise<void> => {
  if (!env.databaseUrl) throw new Error('No database configuration: set DATABASE_URL or DB_HOST/DB_USER/DB_NAME');
  const applied = await migrateDatabase(env.databaseUrl);
  console.log(applied.length ? `Applied ${applied.length} migrations: ${applied.join(', ')}` : 'Database is up to date');
};

run().catch((err: unknown) => {
  console.error('Database migration failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
