/**
 * pg-boss queue lifecycle (M5). Owns the single PgBoss instance: starts it, creates the queues,
 * registers one worker per queue (localConcurrency 1: each queue is serial, but queues run alongside
 * each other, so ingest and ingest-continue loads can overlap; the loader locks the story row and
 * pending jobs make their story busy), reconciles tracking rows left behind by a dead process, and drains gracefully on
 * shutdown. Controllers enqueue/cancel through the thin exports here so they can be mocked in tests
 * without a real queue.
 */

import { randomUUID } from 'crypto';
import { rm } from 'fs/promises';
import { PgBoss } from 'pg-boss';
import type { Job, JobWithMetadata } from 'pg-boss';

import { env } from '../config/env';
import { logger } from '../services/logger';
import { contextAccountId, LOCAL_ACCOUNT_ID, runAsAccount } from '../services/requestContext';
import {
  QUEUE_INGEST, QUEUE_INGEST_CONTINUE, QUEUE_ENRICH, QUEUE_THEORY, QUEUE_BACKFILL, QUEUE_EMBED_CHAPTER,
  type AccountJobData, type IngestJobData, type IngestContinueJobData, type EnrichJobData, type TheoryJobData, type BackfillJobData, type EmbedChapterJobData,
} from './types';
import { runTracked } from './cancellation';
import {
  INTERRUPTED, createIngestJob, expireUnconfirmed, listQueuedJobs, logJobError, reconcileStaleJobs,
  releaseClaimedJob, setIngestStatus, touchJob,
} from './progress';
import { sweepPendingUploads } from '../services/pendingUploads';
import { expireInSeconds } from './timeouts';
import { runIngestPipeline } from './handlers/ingest';
import { runIngestContinue } from './handlers/ingestContinue';
import { runEnrichPipeline } from './handlers/enrichStory';
import { runTheoryPipeline } from './handlers/theorySubmit';
import { runBackfillPipeline } from './handlers/backfill';
import { runEmbedChapter } from './handlers/embedChapter';

let boss: PgBoss | null = null;

const requireBoss = (): PgBoss => {
  if (!boss) throw new Error('Job queue not started (call startJobs at boot)');
  return boss;
};

const SERIAL = { batchSize: 1, localConcurrency: 1 } as const;

const QUEUES = [QUEUE_INGEST, QUEUE_INGEST_CONTINUE, QUEUE_ENRICH, QUEUE_THEORY, QUEUE_BACKFILL, QUEUE_EMBED_CHAPTER];
const RECONCILE_EVERY_MS = 5 * 60 * 1000;
let reconcileTimer: NodeJS.Timeout | undefined;

/** Stamp a payload with the account it is queued for; the local account is the default. */
const forAccount = <T extends object>(data: T): T & AccountJobData => {
  const accountId = contextAccountId();
  return accountId && accountId !== LOCAL_ACCOUNT_ID ? { ...data, accountId } : data;
};

const asJobAccount = <T>(data: AccountJobData, run: () => T): T =>
  runAsAccount(data.accountId ?? LOCAL_ACCOUNT_ID, run);

/** Run one job, in its account, so that a cancel can stop it, keeping its tracking row's heartbeat fresh. */
const tracked = <T extends object, R>(
  job: Job<T>,
  run: (signal: AbortSignal) => Promise<R>,
): Promise<R> => asJobAccount(job.data as AccountJobData, () =>
  runTracked(job.id, job.signal, run, () => void touchJob(job.id).catch(logJobError)));

/** Enrichment is best-effort polish: a failure to queue it must not fail the finished ingest. */
const enqueueEnrich = async (storyId: string, parentJobId: string): Promise<void> => {
  const jobId = randomUUID();
  try {
    await createIngestJob(jobId, { filename: 'image enrichment', queue: QUEUE_ENRICH, storyId });
    await requireBoss().send(QUEUE_ENRICH, forAccount({ storyId, parentJobId }), { id: jobId, retryLimit: 1 });
  } catch (err) {
    logger.error({ err, storyId, jobId: parentJobId }, 'Failed to enqueue enrich job (non-fatal)');
    await setIngestStatus(jobId, 'failed', { error: 'Could not queue enrichment' }).catch(logJobError);
  }
};

/** Fail tracking rows that no process will ever finish, and drop uploads nobody will load. */
export const reconcileJobs = async (): Promise<void> => {
  let failed = await reconcileStaleJobs();
  // A `queued` row whose queue job is gone or settled (a crash between the two writes).
  for (const { jobId, queue } of await listQueuedJobs()) {
    const job = await requireBoss().getJobById(queue, jobId);
    if (job && (job.state === 'created' || job.state === 'retry' || job.state === 'active')) continue;
    const settled = queue === QUEUE_INGEST_CONTINUE
      ? await releaseClaimedJob(jobId, INTERRUPTED)
      : await setIngestStatus(jobId, 'failed', { error: INTERRUPTED });
    if (settled) failed += 1;
  }
  if (failed > 0) logger.warn({ failed }, 'Settled interrupted jobs');
  const expired = await expireUnconfirmed();
  if (expired > 0) logger.info({ expired }, 'Cancelled uploads that were never confirmed');
  await sweepPendingUploads();
};

/** Start pg-boss, create queues, and register the serial workers. Idempotent. */
export const startJobs = async (): Promise<void> => {
  if (boss) return;
  if (!env.databaseUrl) throw new Error('DATABASE_URL required to start the job queue');

  boss = new PgBoss(env.databaseUrl);
  try {
    await startWorkers(boss);
  } catch (err) {
    // Leave nothing behind, so that the next attempt starts from scratch.
    clearInterval(reconcileTimer);
    await boss.stop({ graceful: false }).catch(logJobError);
    boss = null;
    throw err;
  }
};

const startWorkers = async (boss: PgBoss): Promise<void> => {
  boss.on('error', (err) => logger.error({ err }, 'pg-boss error'));
  await boss.start();
  for (const queue of QUEUES) {
    const options = { expireInSeconds: expireInSeconds(queue) };
    await boss.createQueue(queue, options);
    await boss.updateQueue(queue, options); // createQueue leaves an existing queue as it was
  }
  await reconcileJobs().catch(logJobError);
  reconcileTimer = setInterval(() => void reconcileJobs().catch(logJobError), RECONCILE_EVERY_MS);
  reconcileTimer.unref();

  await boss.work<IngestJobData>(QUEUE_INGEST, SERIAL, async ([job]: Job<IngestJobData>[]) => {
    const storyId = await tracked(job, (signal) => runIngestPipeline(job.id, job.data, signal));
    if (storyId) await asJobAccount(job.data as AccountJobData, () => enqueueEnrich(storyId, job.id));
  });

  await boss.work<IngestContinueJobData>(QUEUE_INGEST_CONTINUE, SERIAL, async ([job]) => {
    const storyId = await tracked(job, (signal) => runIngestContinue(job.id, job.data, signal));
    if (storyId) await asJobAccount(job.data as AccountJobData, () => enqueueEnrich(storyId, job.id));
  });

  await boss.work<EnrichJobData & { parentJobId?: string }>(QUEUE_ENRICH, SERIAL, async ([job]) =>
    tracked(job, (signal) => runEnrichPipeline(job.id, job.data, signal)));
  await boss.work<TheoryJobData>(QUEUE_THEORY, SERIAL, async ([job]) =>
    // Tracked by submission id, which is what its status row is keyed on.
    asJobAccount(job.data as AccountJobData, () =>
      runTracked(job.data.submissionId, job.signal, (signal) => runTheoryPipeline(job.data, signal))));
  await boss.work<BackfillJobData>(QUEUE_BACKFILL, SERIAL, async ([job]) =>
    tracked(job, (signal) => runBackfillPipeline(job.id, job.data, signal)));
  await boss.work(QUEUE_EMBED_CHAPTER, { ...SERIAL, includeMetadata: true }, async ([job]: JobWithMetadata<EmbedChapterJobData>[]) =>
    tracked(job, (signal) => runEmbedChapter(job.id, job.data, signal, job.retryCount < job.retryLimit)));

  logger.info('Job queue started (ingest + ingest-continue + enrich + theory + backfill + embed-chapter workers registered)');
};

/** Graceful drain — let the in-flight job finish before the process exits. */
export const stopJobs = async (): Promise<void> => {
  if (!boss) return;
  clearInterval(reconcileTimer);
  await boss.stop({ graceful: true });
  boss = null;
};

export const enqueueTheory = async (data: TheoryJobData): Promise<string> => {
  const jobId = await requireBoss().send(QUEUE_THEORY, forAccount(data), { retryLimit: 0 });
  if (!jobId) throw new Error('Failed to enqueue theory job');
  return jobId;
};

export const enqueueBackfill = async (jobId: string, data: BackfillJobData): Promise<void> => {
  const sent = await requireBoss().send(QUEUE_BACKFILL, forAccount(data), { id: jobId, retryLimit: 0 });
  if (!sent) throw new Error('Failed to enqueue backfill job');
};

/**
 * Queue a pasted chapter for embedding under a known job id; sending the same id twice is a no-op.
 * Retries are safe because only blocks without a vector are embedded.
 */
export const enqueueEmbedChapter = async (jobId: string, data: EmbedChapterJobData): Promise<void> => {
  await requireBoss().send(QUEUE_EMBED_CHAPTER, forAccount(data), { id: jobId, retryLimit: 2, retryDelay: 30 });
};

export const enqueueIngest = async (jobId: string, data: IngestJobData): Promise<void> => {
  // retryLimit 0: the pipeline is NOT idempotent and its worker unconditionally deletes the staged
  // upload in a `finally`, so a retry would only fail with "file not found" AND overwrite the real
  // failure reason in the DB. One attempt; failures surface via the job's status/events.
  const sent = await requireBoss().send(QUEUE_INGEST, forAccount(data), { id: jobId, retryLimit: 0 });
  if (!sent) throw new Error('Failed to enqueue ingest job');
};

/**
 * Take a job off its queue so it is not (re)run; stopping a running one is `abortRun`. An ingest
 * that never started has no worker to remove its staged upload, so that happens here.
 */
export const cancelQueuedJob = async (queue: string, jobId: string): Promise<void> => {
  const job = queue === QUEUE_INGEST ? await requireBoss().getJobById<IngestJobData>(queue, jobId) : null;
  await requireBoss().cancel(queue, jobId);
  if (job?.state === 'created') await rm(job.data.workDir, { recursive: true, force: true });
};

/**
 * Load a confirmed upload. retryLimit 0: a failure goes back to the uploader instead. pg-boss keeps
 * settled jobs and ignores a second send of their id, so an earlier attempt is deleted first.
 */
export const enqueueIngestContinue = async (jobId: string, data: IngestContinueJobData): Promise<void> => {
  await requireBoss().deleteJob(QUEUE_INGEST_CONTINUE, jobId);
  const sent = await requireBoss().send(QUEUE_INGEST_CONTINUE, forAccount(data), { id: jobId, retryLimit: 0 });
  if (!sent) throw new Error('Failed to enqueue the confirmed upload');
};
