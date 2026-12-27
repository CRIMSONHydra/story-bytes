import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ connect: vi.fn(), query: vi.fn(), end: vi.fn(), options: vi.fn() }));
vi.mock('pg', () => ({ Client: class { constructor(options: unknown) { db.options(options); return db; } } }));
const runner = vi.hoisted(() => vi.fn());
vi.mock('node-pg-migrate', () => ({ runner }));

import { migrateDatabase, waitForDatabase } from '../services/migrate';

const URL = 'postgresql://unused';
const FAST = { timeoutMs: 200, intervalMs: 5 };

describe('migrateDatabase', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.connect.mockResolvedValue(undefined);
    db.query.mockResolvedValue(undefined);
    db.end.mockResolvedValue(undefined);
    runner.mockResolvedValue([{ name: '1700000000000_baseline' }]);
  });

  it('applies the repository migrations and returns their names', async () => {
    await expect(migrateDatabase(URL, FAST)).resolves.toEqual(['1700000000000_baseline']);
    expect(runner).toHaveBeenCalledWith(expect.objectContaining({
      databaseUrl: URL, direction: 'up', migrationsTable: 'schema_migrations',
      dir: expect.stringMatching(/[\\/]db[\\/]migrations$/),
    }));
  });

  it('waits for a database that is still starting', async () => {
    db.connect.mockRejectedValueOnce(new Error('ECONNREFUSED')).mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await migrateDatabase(URL, FAST);
    expect(db.connect).toHaveBeenCalledTimes(3);
    expect(db.end).toHaveBeenCalledTimes(3);
  });

  it('gives up on a database that never answers, without migrating', async () => {
    db.connect.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(migrateDatabase(URL, FAST)).rejects.toThrow('ECONNREFUSED');
    expect(runner).not.toHaveBeenCalled();
  });

  it('does not retry a migration that fails', async () => {
    runner.mockRejectedValue(new Error('syntax error'));
    await expect(migrateDatabase(URL, FAST)).rejects.toThrow('syntax error');
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('bounds the connection and the query by what is left of the wait', async () => {
    await waitForDatabase(URL, FAST);
    const [{ connectionTimeoutMillis, query_timeout }] = db.options.mock.calls[0] as [Record<string, number>];
    for (const limit of [connectionTimeoutMillis, query_timeout]) {
      expect(limit).toBeGreaterThan(0);
      expect(limit).toBeLessThanOrEqual(FAST.timeoutMs);
    }
  });

  it('does not wait for a connection that will not close', async () => {
    db.end.mockReturnValue(new Promise(() => undefined));
    await expect(waitForDatabase(URL, FAST)).resolves.toBeUndefined();
  });

  it('defaults to waiting without sleeping when the database is up', async () => {
    await waitForDatabase(URL);
    expect(db.connect).toHaveBeenCalledTimes(1);
  });
});
