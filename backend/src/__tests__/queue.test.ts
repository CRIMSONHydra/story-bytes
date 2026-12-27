/** Queue lifecycle with pg-boss mocked: per-queue expiry, boot reconciliation, cancel, enrich tracking. */

import { mkdtemp, stat } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const boss = vi.hoisted(() => ({
  on: vi.fn(), start: vi.fn(), stop: vi.fn(), createQueue: vi.fn(), updateQueue: vi.fn(),
  work: vi.fn(), send: vi.fn(), cancel: vi.fn(), getJobById: vi.fn(), deleteJob: vi.fn(),
}));
vi.mock('pg-boss', () => ({ PgBoss: class { constructor() { return boss; } } }));
vi.mock('../jobs/progress', () => ({
  INTERRUPTED: 'interrupted by restart',
  createIngestJob: vi.fn(), listQueuedJobs: vi.fn(), logJobError: vi.fn(), reconcileStaleJobs: vi.fn(),
  setIngestStatus: vi.fn(), failOrphanedJob: vi.fn(), touchJob: vi.fn(), recordJobEvent: vi.fn(), setJobStory: vi.fn(),
  expireUnconfirmed: vi.fn(), releaseClaimedJob: vi.fn(),
}));
vi.mock('../jobs/handlers/ingest', () => ({ runIngestPipeline: vi.fn() }));
vi.mock('../services/pendingUploads', () => ({ sweepPendingUploads: vi.fn(), discardPending: vi.fn() }));
vi.mock('../jobs/handlers/ingestContinue', () => ({ runIngestContinue: vi.fn() }));
vi.mock('../jobs/handlers/theorySubmit', () => ({ runTheoryPipeline: vi.fn() }));

import { env } from '../config/env';
import { runningJobIds } from '../jobs/cancellation';
import { runIngestPipeline } from '../jobs/handlers/ingest';
import { runTheoryPipeline } from '../jobs/handlers/theorySubmit';
import { createIngestJob, expireUnconfirmed, failOrphanedJob, releaseClaimedJob, listQueuedJobs, reconcileStaleJobs, setIngestStatus } from '../jobs/progress';
import { runIngestContinue } from '../jobs/handlers/ingestContinue';
import { sweepPendingUploads } from '../services/pendingUploads';
import { currentAccountId, LOCAL_ACCOUNT_ID, runAsAccount } from '../services/requestContext';
import { cancelQueuedJob, enqueueIngestContinue, reconcileJobs, startJobs, stopJobs } from '../jobs/queue';
import { JOB_TIMEOUT_MS, SCRIPT_TIMEOUT_MS } from '../jobs/timeouts';

const HOUR = 3600;
const databaseUrl = env.databaseUrl;
/** Captured at boot: mock history is cleared between tests. */
let expiry: Record<string, number> = {};
let workers: Record<string, (jobs: unknown[]) => Promise<unknown>> = {};
let reconciledAtBoot = 0;

beforeAll(async () => {
  env.databaseUrl = 'postgresql://unused';
  vi.mocked(reconcileStaleJobs).mockResolvedValue(0);
  vi.mocked(expireUnconfirmed).mockResolvedValue(0);
  vi.mocked(listQueuedJobs).mockResolvedValue([]);
  await startJobs();
  expiry = Object.fromEntries(boss.updateQueue.mock.calls.map(([name, o]) => [name, o.expireInSeconds]));
  workers = Object.fromEntries(boss.work.mock.calls.map(([name, , handler]) => [name, handler]));
  reconciledAtBoot = vi.mocked(reconcileStaleJobs).mock.calls.length;
});
afterAll(async () => {
  await stopJobs();
  env.databaseUrl = databaseUrl;
});

describe('startJobs', () => {
  it('leaves nothing behind after a failed start, so a retry starts again', async () => {
    await stopJobs();
    boss.start.mockRejectedValueOnce(new Error('database is starting up'));
    boss.stop.mockResolvedValue(undefined);
    await expect(startJobs()).rejects.toThrow('database is starting up');
    await expect(enqueueIngestContinue('j', {} as never)).rejects.toThrow('not started');
    boss.work.mockClear();
    await startJobs();
    expect(boss.work).toHaveBeenCalled();
    workers = Object.fromEntries(boss.work.mock.calls.map(([name, , handler]) => [name, handler]));
  });

  it('gives every queue an expiry just past its job budget, and reconciles', () => {
    expect(expiry).toEqual({
      ingest: 2.5 * HOUR + 300, 'enrich-story': 6 * HOUR + 300, backfill: 6 * HOUR + 300,
      'theory-submission': 0.5 * HOUR + 300, 'embed-chapter': 0.5 * HOUR + 300,
      'ingest-continue': 2 * HOUR + 300,
    });
    for (const [queue, ms] of Object.entries(JOB_TIMEOUT_MS)) expect(expiry[queue] * 1000).toBeGreaterThan(ms);
    expect(Math.max(...Object.values(SCRIPT_TIMEOUT_MS))).toBe(6 * HOUR * 1000);
    expect(reconciledAtBoot).toBe(1);
  });

  it('tracks enrichment on a row of its own, created before it is queued', async () => {
    vi.mocked(runIngestPipeline).mockResolvedValue('story-1');
    await workers.ingest([{ id: 'job-1', data: {}, signal: new AbortController().signal }]);
    const [jobId, fields] = vi.mocked(createIngestJob).mock.calls[0];
    expect(fields).toMatchObject({ queue: 'enrich-story', storyId: 'story-1' });
    expect(boss.send).toHaveBeenCalledWith(
      'enrich-story', { storyId: 'story-1', parentJobId: 'job-1' }, expect.objectContaining({ id: jobId }),
    );
  });
});

describe('theory jobs', () => {
  it('are tracked by submission id, which reconciliation and shutdown key on', async () => {
    let seen: string[] = [];
    vi.mocked(runTheoryPipeline).mockImplementation(async () => { seen = runningJobIds(); });
    await workers['theory-submission']([
      { id: 'boss-id', data: { submissionId: 'sub-1' }, signal: new AbortController().signal },
    ]);
    expect(seen).toEqual(['sub-1']);
  });
});

describe('reconcileJobs', () => {
  beforeEach(() => vi.mocked(failOrphanedJob).mockReset().mockResolvedValue(true));

  it('fails queued rows the queue no longer holds, and leaves waiting ones', async () => {
    vi.mocked(listQueuedJobs).mockResolvedValueOnce([
      { jobId: 'lost', queue: 'ingest', status: 'queued' }, { jobId: 'settled', queue: 'embed-chapter', status: 'active' },
      { jobId: 'waiting', queue: 'ingest', status: 'queued' },
    ]);
    boss.getJobById.mockImplementation(async (_queue: string, id: string) =>
      ({ lost: null, settled: { state: 'failed' }, waiting: { state: 'created' } })[id]);
    await reconcileJobs();
    expect(vi.mocked(failOrphanedJob).mock.calls).toEqual([['lost', 'queued'], ['settled', 'active']]);
  });
});

describe('cancelQueuedJob', () => {
  it('removes the staged upload of an ingest that never started', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'cancel-'));
    boss.getJobById.mockResolvedValueOnce({ state: 'created', data: { workDir } });
    await cancelQueuedJob('ingest', 'j1');
    expect(boss.cancel).toHaveBeenCalledWith('ingest', 'j1');
    await expect(stat(workDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('leaves the files of a running one to its worker', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'cancel-'));
    boss.getJobById.mockResolvedValueOnce({ state: 'active', data: { workDir } });
    await cancelQueuedJob('ingest', 'j2');
    await expect(stat(workDir)).resolves.toBeDefined();
  });
});

describe('confirmed uploads', () => {
  it('run on their own queue under the same job id, then are enriched', async () => {
    boss.send.mockResolvedValue('j9');
    const data = { filePath: '/f', jsonPath: '/j', target: { as: 'volume' as const } };
    await enqueueIngestContinue('j9', data);
    expect(boss.send).toHaveBeenCalledWith('ingest-continue', data, { id: 'j9', retryLimit: 0 });
    // A job confirmed again keeps its id, which the previous attempt still holds on the queue.
    expect(boss.deleteJob).toHaveBeenCalledWith('ingest-continue', 'j9');
    expect(boss.deleteJob.mock.invocationCallOrder[0]).toBeLessThan(boss.send.mock.invocationCallOrder.at(-1) as number);

    vi.mocked(runIngestContinue).mockResolvedValue('story-9');
    await workers['ingest-continue']([{ id: 'j9', data, signal: new AbortController().signal }]);
    expect(runIngestContinue).toHaveBeenCalledWith('j9', data, expect.any(AbortSignal));
    expect(createIngestJob).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ storyId: 'story-9' }));
  });

  it('expire when left unconfirmed, and their files are swept', async () => {
    vi.mocked(expireUnconfirmed).mockClear().mockResolvedValue(1);
    vi.mocked(sweepPendingUploads).mockClear();
    await reconcileJobs();
    expect(expireUnconfirmed).toHaveBeenCalled();
    expect(sweepPendingUploads).toHaveBeenCalled();
  });

  it('go back to waiting when their queue job is lost', async () => {
    vi.mocked(listQueuedJobs).mockResolvedValueOnce([{ jobId: 'lost', queue: 'ingest-continue', status: 'queued' }]);
    vi.mocked(releaseClaimedJob).mockResolvedValue(true);
    vi.mocked(setIngestStatus).mockClear();
    boss.getJobById.mockResolvedValueOnce(null);
    await reconcileJobs();
    expect(releaseClaimedJob).toHaveBeenCalledWith('lost', 'interrupted by restart');
    expect(setIngestStatus).not.toHaveBeenCalled();
  });
});

describe('job accounts', () => {
  const signal = () => new AbortController().signal;

  it('stamps a payload with the account it is queued for', async () => {
    boss.send.mockResolvedValue('id');
    const data = { filePath: 'f', jsonPath: 'j', target: { as: 'volume' as const } };
    await runAsAccount('acc-1', () => enqueueIngestContinue('job-a', data));
    expect(boss.send.mock.calls.at(-1)?.[1]).toEqual({ ...data, accountId: 'acc-1' });
    await runAsAccount(LOCAL_ACCOUNT_ID, () => enqueueIngestContinue('job-b', data));
    expect(boss.send.mock.calls.at(-1)?.[1]).toEqual(data);
  });

  it('runs a worker, and the enrichment it queues, in the payload account', async () => {
    boss.send.mockResolvedValue('id');
    const seen: string[] = [];
    vi.mocked(runIngestPipeline).mockImplementation(async () => {
      seen.push(currentAccountId());
      return 'story-1';
    });
    await workers.ingest([{ id: 'job-c', data: { accountId: 'acc-2' }, signal: signal() }]);
    await workers.ingest([{ id: 'job-d', data: {}, signal: signal() }]);
    expect(seen).toEqual(['acc-2', LOCAL_ACCOUNT_ID]);
    const enriched = boss.send.mock.calls.filter(([queue]) => queue === 'enrich-story').slice(-2);
    expect(enriched.map(([, data]) => data.accountId)).toEqual(['acc-2', undefined]);
  });
});
