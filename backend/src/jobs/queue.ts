/**
 * pg-boss queue lifecycle (M5). Owns the single PgBoss instance: starts it, creates the ingest/enrich
 * queues, registers serial workers (localConcurrency 1 — ingest/enrich mutate the same story and must
 * not race), and drains gracefully on shutdown. Controllers enqueue/inspect/cancel through the thin
 * exports here so they can be mocked in tests without a real queue.
 */

import { PgBoss } from 'pg-boss';
import type { Job } from 'pg-boss';

import { env } from '../config/env';
import { logger } from '../services/logger';
import {
  QUEUE_INGEST, QUEUE_ENRICH, QUEUE_THEORY, QUEUE_BACKFILL, QUEUE_EMBED_CHAPTER,
  type IngestJobData, type EnrichJobData, type TheoryJobData, type BackfillJobData, type EmbedChapterJobData,
} from './types';
import { runIngestPipeline } from './handlers/ingest';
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

/** Start pg-boss, create queues, and register the serial workers. Idempotent. */
export const startJobs = async (): Promise<void> => {
  if (boss) return;
  if (!env.databaseUrl) throw new Error('DATABASE_URL required to start the job queue');

  boss = new PgBoss(env.databaseUrl);
  boss.on('error', (err) => logger.error({ err }, 'pg-boss error'));
  await boss.start();
  await boss.createQueue(QUEUE_INGEST);
  await boss.createQueue(QUEUE_ENRICH);
  await boss.createQueue(QUEUE_THEORY);
  await boss.createQueue(QUEUE_BACKFILL);
  await boss.createQueue(QUEUE_EMBED_CHAPTER);

  await boss.work<IngestJobData>(QUEUE_INGEST, SERIAL, async ([job]: Job<IngestJobData>[]) => {
    const storyId = await runIngestPipeline(job.id, job.data);
    if (storyId) {
      // Enqueue enrichment out-of-band: a send failure must NOT fail (and thus retry) an already
      // successful ingest whose upload files are already cleaned up. Enrichment is best-effort polish.
      try {
        await requireBoss().send(QUEUE_ENRICH, { storyId, parentJobId: job.id }, { retryLimit: 1 });
      } catch (err) {
        logger.error({ err, storyId, jobId: job.id }, 'Failed to enqueue enrich job (non-fatal)');
      }
    }
  });

  await boss.work<EnrichJobData & { parentJobId?: string }>(
    QUEUE_ENRICH, SERIAL, async ([job]) => runEnrichPipeline(job.data),
  );

  await boss.work<TheoryJobData>(QUEUE_THEORY, SERIAL, async ([job]) => runTheoryPipeline(job.data));
  await boss.work<BackfillJobData>(QUEUE_BACKFILL, SERIAL, async ([job]) => runBackfillPipeline(job.id, job.data));
  await boss.work<EmbedChapterJobData>(
    QUEUE_EMBED_CHAPTER, SERIAL, async ([job]) => runEmbedChapter(job.id, job.data),
  );

  logger.info('Job queue started (ingest + enrich + theory + backfill + embed-chapter workers registered)');
};

/** Graceful drain — let the in-flight job finish before the process exits. */
export const stopJobs = async (): Promise<void> => {
  if (!boss) return;
  await boss.stop({ graceful: true });
  boss = null;
};

export const enqueueTheory = async (data: TheoryJobData): Promise<string> => {
  const jobId = await requireBoss().send(QUEUE_THEORY, data, { retryLimit: 0 });
  if (!jobId) throw new Error('Failed to enqueue theory job');
  return jobId;
};

export const enqueueBackfill = async (data: BackfillJobData): Promise<string> => {
  const jobId = await requireBoss().send(QUEUE_BACKFILL, data, { retryLimit: 0 });
  if (!jobId) throw new Error('Failed to enqueue backfill job');
  return jobId;
};

/**
 * Queue a pasted chapter for embedding under a known job id; sending the same id twice is a no-op.
 * Retries are safe because only blocks without a vector are embedded.
 */
export const enqueueEmbedChapter = async (jobId: string, data: EmbedChapterJobData): Promise<void> => {
  await requireBoss().send(QUEUE_EMBED_CHAPTER, data, { id: jobId, retryLimit: 2, retryDelay: 30 });
};

export const enqueueIngest = async (data: IngestJobData): Promise<string> => {
  // retryLimit 0: the pipeline is NOT idempotent and its worker unconditionally deletes the staged
  // upload in a `finally`, so a retry would only fail with "file not found" AND overwrite the real
  // failure reason in the DB. One attempt; failures surface via the job's status/events.
  const jobId = await requireBoss().send(QUEUE_INGEST, data, { retryLimit: 0 });
  if (!jobId) throw new Error('Failed to enqueue ingest job');
  return jobId;
};

/** pg-boss's view of a job (state/output), or null. Used to reflect live queue state. */
export const getBossIngestJob = (jobId: string) => requireBoss().getJobById(QUEUE_INGEST, jobId);

export const cancelIngestJob = (jobId: string) => requireBoss().cancel(QUEUE_INGEST, jobId);
