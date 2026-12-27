/** The confirmed-upload queue on a real pg-boss: the same job id can be run again. */

import { randomUUID } from 'crypto';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { setupIntegrationDb, teardownIntegrationDb } from './setup';

const ran = vi.hoisted(() => [] as string[]);

vi.mock('../services/llm', async () => import('./llmMock.js'));
vi.mock('../jobs/handlers/ingestContinue', () => ({
  runIngestContinue: vi.fn(async (jobId: string) => { ran.push(jobId); return null; }),
}));

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!hasDb)('ingest-continue queue (real pg-boss)', () => {
  let pool: Pool;
  let queue: typeof import('../jobs/queue');
  let dataDir: string;

  beforeAll(async () => {
    // Starting the queue sweeps unused pending uploads: never the developer's own.
    dataDir = await mkdtemp(join(tmpdir(), 'sb-queue-'));
    vi.stubEnv('DATA_DIR', dataDir);
    ({ pool } = await setupIntegrationDb());
    queue = await import('../jobs/queue.js');
    await queue.startJobs();
  });

  afterAll(async () => {
    await queue.stopJobs();
    await teardownIntegrationDb();
    vi.unstubAllEnvs();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('accepts a job id again once an earlier attempt has finished', async () => {
    const jobId = randomUUID();
    const data = { filePath: '/f', jsonPath: '/j', target: { as: 'volume' as const } };
    const completed = async () => (await pool.query(
      `SELECT 1 FROM pgboss.job WHERE id = $1 AND state = 'completed'`, [jobId])).rowCount;
    for (const attempt of [1, 2]) {
      await queue.enqueueIngestContinue(jobId, data);
      await vi.waitFor(async () => {
        expect(ran).toHaveLength(attempt);
        expect(await completed()).toBe(1);
      }, { timeout: 20_000, interval: 200 });
    }
  }, 60_000);
});
