/**
 * Job progress + bookkeeping (M5). Writes to the app-level `ingest_jobs` (status/result/dedup) and
 * `job_events` (append-only progress stream) tables that back the polling API.
 */

import type { Pool, PoolClient } from 'pg';

import { pool } from '../db/pool';
import { EMBEDDING_MODEL_TAG } from '../services/llm';
import { ownedBy } from '../services/libraryScope';
import { logger } from '../services/logger';
import { currentAccountId } from '../services/requestContext';
import type { UploadSuggestion } from '../services/uploadSuggestion';
import { runningJobIds } from './cancellation';
import { JOB_TIMEOUT_MS } from './timeouts';
import { QUEUE_INGEST, QUEUE_INGEST_CONTINUE, QUEUE_THEORY, type ConfirmTarget, type IngestJob, type JobEvent, type JobStatus } from './types';

interface IngestJobRow {
  job_id: string;
  filename: string | null;
  series_title: string | null;
  status: JobStatus;
  story_id: string | null;
  error: string | null;
  queue: string;
  suggestion: UploadSuggestion | null;
  created_at: Date;
  updated_at: Date;
}

const mapJob = (r: IngestJobRow): IngestJob => ({
  jobId: r.job_id,
  filename: r.filename,
  seriesTitle: r.series_title,
  status: r.status,
  storyId: r.story_id,
  error: r.error,
  queue: r.queue,
  suggestion: r.suggestion ?? null,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

const JOB_COLS = 'job_id, filename, series_title, status, story_id, error, queue, suggestion, created_at, updated_at';

/** For fire-and-forget bookkeeping: a failed write must not take the job or the process down. */
export const logJobError = (err: unknown): void => {
  logger.error({ err }, 'Failed to record job progress');
};

/**
 * The job belongs to its story's account, else the caller's. Without a `storyId`, an upload of a file
 * that account loaded before is tied to its story.
 */
export const createIngestJob = async (
  jobId: string,
  fields: { sourceSha256?: string; filename: string; seriesTitle?: string; queue?: string; storyId?: string },
  db: Pool | PoolClient = pool,
): Promise<void> => {
  await db.query(
    `INSERT INTO ingest_jobs (job_id, source_sha256, filename, series_title, status, queue, story_id, account_id)
     SELECT $1, $2::text, $3, $4, 'queued', $5,
            COALESCE($6::uuid, (SELECT story_id FROM stories
                                WHERE external_id = 'sha256:' || $2::text AND account_id = owner.id)),
            owner.id
     FROM (SELECT COALESCE((SELECT account_id FROM stories WHERE story_id = $6::uuid), $7::uuid) AS id) AS owner`,
    [jobId, fields.sourceSha256 ?? null, fields.filename, fields.seriesTitle ?? null,
      fields.queue ?? QUEUE_INGEST, fields.storyId ?? null, currentAccountId()],
  );
};

export const INTERRUPTED_BY_SHUTDOWN = 'interrupted by shutdown';

/**
 * SQL for `suggestion` on releasing a confirmed load: once it has committed content (the loader
 * reports chapters and embedding only after that), loading it any other way would duplicate it.
 */
const pinIfCommitted = (job: string, queueParam: string, committed = 'FALSE'): string =>
  `CASE WHEN ${committed} OR EXISTS (
     SELECT 1 FROM job_events e WHERE e.job_id = ${job}.job_id AND e.queue = ${queueParam}
       AND e.payload->>'stage' IN ('chapter', 'embedding'))
   THEN COALESCE(${job}.suggestion, '{}'::jsonb) || '{"resumeOnly": true}'::jsonb
   ELSE ${job}.suggestion END`;

/**
 * A confirmed upload whose load did not finish goes back to waiting: its files are still there, so it
 * can be confirmed again. False if the job was not queued or running as a confirmed load.
 */
export const releaseClaimedJob = async (
  jobId: string,
  error: string | null = null,
  committed = false,
): Promise<boolean> => {
  const { rowCount } = await pool.query(
    `UPDATE ingest_jobs
     SET status = 'awaiting_confirmation', queue = $2, story_id = NULL, error = $3, updated_at = NOW(),
         suggestion = ${pinIfCommitted('ingest_jobs', '$4', '$5::boolean')}
     WHERE job_id = $1 AND queue = $4 AND status IN ('queued', 'active')`,
    [jobId, QUEUE_INGEST, error, QUEUE_INGEST_CONTINUE, committed],
  );
  return (rowCount ?? 0) > 0;
};

/**
 * Fail a job whose script the shutdown is killing. It may already have recorded the kill as its own
 * failure, so a `failed` row takes this reason too. Theory jobs are tracked by submission id.
 */
export const failInterruptedJob = async (jobId: string): Promise<void> => {
  if (await releaseClaimedJob(jobId, INTERRUPTED_BY_SHUTDOWN)) return;
  await pool.query(
    `UPDATE ingest_jobs SET status = 'failed', error = $2, updated_at = NOW()
     WHERE job_id = $1 AND status IN ('queued', 'active', 'failed')`,
    [jobId, INTERRUPTED_BY_SHUTDOWN],
  );
  await pool.query(
    `UPDATE theory_submissions SET status = 'failed', error = $2, updated_at = NOW()
     WHERE submission_id::text = $1 AND status IN ('queued', 'active', 'failed')`,
    [jobId, INTERRUPTED_BY_SHUTDOWN],
  );
};

/**
 * Move a job to `status`. A cancelled job stays cancelled, and a finished one cannot be cancelled:
 * returns false when nothing was changed.
 */
export const setIngestStatus = async (
  jobId: string,
  status: JobStatus,
  fields: { storyId?: string; error?: string } = {},
): Promise<boolean> => {
  const { rowCount } = await pool.query(
    `UPDATE ingest_jobs
     SET status = $2::text,
         story_id = COALESCE($3, story_id),
         error = CASE WHEN $2::text IN ('active', 'completed') THEN NULL
                      WHEN error = $5::text THEN error
                      ELSE COALESCE($4, error) END,
         started_at = CASE WHEN $2::text = 'active' THEN NOW() ELSE started_at END,
         updated_at = NOW()
     WHERE job_id = $1 AND status <> 'cancelled'
       AND ($2::text <> 'cancelled' OR status NOT IN ('completed', 'failed'))`,
    [jobId, status, fields.storyId ?? null, fields.error ?? null, INTERRUPTED_BY_SHUTDOWN],
  );
  return (rowCount ?? 0) > 0;
};

/** Park a running job until the uploader confirms it. False if it was cancelled meanwhile. */
export const setAwaitingConfirmation = async (
  jobId: string,
  extractedJson: string,
  suggestion: UploadSuggestion,
): Promise<boolean> => {
  const { rowCount } = await pool.query(
    `UPDATE ingest_jobs SET status = 'awaiting_confirmation', extracted_json = $2, suggestion = $3,
            awaiting_since = COALESCE(awaiting_since, NOW()), updated_at = NOW()
     WHERE job_id = $1 AND status = 'active'`,
    [jobId, extractedJson, suggestion],
  );
  return (rowCount ?? 0) > 0;
};

/**
 * Hand a waiting job to `queue` to be loaded as `target`; only one caller wins. Returns where its
 * extraction is, or null if it is no longer waiting, or is pinned to another target.
 */
export const claimAwaitingJob = async (
  jobId: string,
  queue: string,
  target: ConfirmTarget,
  db: Pool | PoolClient = pool,
): Promise<string | null> => {
  const { rows } = await db.query<{ extracted_json: string }>(
    `UPDATE ingest_jobs SET status = 'queued', queue = $2, story_id = $3, error = NULL, updated_at = NOW(),
            suggestion = COALESCE(suggestion, '{}'::jsonb) || jsonb_build_object('target', $4::jsonb)
     WHERE job_id = $1 AND status = 'awaiting_confirmation'
       AND (NOT COALESCE((suggestion->>'resumeOnly')::boolean, FALSE) OR suggestion->'target' = $4::jsonb)
     RETURNING extracted_json`,
    [jobId, queue, target.as === 'chapter' ? target.storyId : null, target],
  );
  return rows[0]?.extracted_json ?? null;
};

const CONFIRMATION_DAYS = 7;

/** Cancel the uploads nobody confirmed in time. Returns how many. */
export const expireUnconfirmed = async (): Promise<number> => {
  const { rowCount } = await pool.query(
    `UPDATE ingest_jobs SET status = 'cancelled', error = 'confirmation expired', updated_at = NOW()
     WHERE status = 'awaiting_confirmation' AND awaiting_since < NOW() - make_interval(days => $1)`,
    [CONFIRMATION_DAYS],
  );
  return rowCount ?? 0;
};

/** Note which story a running job is writing to. */
export const setJobStory = async (jobId: string, storyId: string): Promise<void> => {
  await pool.query('UPDATE ingest_jobs SET story_id = $2, updated_at = NOW() WHERE job_id = $1', [jobId, storyId]);
};

export const touchJob = async (jobId: string): Promise<void> => {
  await pool.query(`UPDATE ingest_jobs SET updated_at = NOW() WHERE job_id = $1 AND status = 'active'`, [jobId]);
};

export const getIngestJob = async (jobId: string): Promise<IngestJob | null> => {
  const { rows } = await pool.query<IngestJobRow>(`SELECT ${JOB_COLS} FROM ingest_jobs WHERE job_id = $1`, [jobId]);
  return rows[0] ? mapJob(rows[0]) : null;
};

/** The newest jobs; with `status`, the newest of that status, however many others came after them. */
export const listIngestJobs = async (status?: JobStatus, limit = status ? 500 : 50): Promise<IngestJob[]> => {
  const own = ownedBy('account_id', 3);
  const { rows } = await pool.query<IngestJobRow>(
    `SELECT ${JOB_COLS} FROM ingest_jobs WHERE ($2::text IS NULL OR status = $2)${own.sql}
     ORDER BY created_at DESC LIMIT $1`,
    [limit, status ?? null, ...own.params]);
  return rows.map(mapJob);
};

export type JobSummary = Pick<IngestJob, 'jobId' | 'status' | 'queue' | 'createdAt' | 'updatedAt'> & {
  accountId: string;
};

/** Every account's jobs for an operator: nothing that says what was uploaded. */
export const listAllJobSummaries = async (limit = 100): Promise<JobSummary[]> => {
  const { rows } = await pool.query<{
    job_id: string; account_id: string; status: JobStatus; queue: string; created_at: Date; updated_at: Date;
  }>(
    `SELECT job_id, account_id, status, queue, created_at, updated_at
     FROM ingest_jobs ORDER BY created_at DESC LIMIT $1`, [limit]);
  return rows.map((r) => ({
    jobId: r.job_id, accountId: r.account_id, status: r.status, queue: r.queue,
    createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
  }));
};

/**
 * Dedup on identical file bytes within the caller's library: the latest such job is reused if it is waiting for confirmation,
 * queued (however long; reconciliation fails orphans), running (and showed life within the hour), or completed with a story that exists. A completed job whose story still has
 * unembedded text or image descriptions is not reused, so uploading the file again resumes the load. The
 * filters mirror ingestion/loader/embed.py.
 */
export const findReusableJobBySha = async (sha: string): Promise<IngestJob | null> => {
  const { rows } = await pool.query<IngestJobRow>(
    `WITH latest AS (
       SELECT ${JOB_COLS} FROM ingest_jobs
       WHERE source_sha256 = $1 AND account_id = $3 AND status IN ('queued', 'active', 'awaiting_confirmation', 'completed')
       ORDER BY created_at DESC LIMIT 1
     )
     SELECT ${JOB_COLS} FROM latest
     WHERE latest.status IN ('awaiting_confirmation', 'queued')
        OR (latest.status = 'active' AND latest.updated_at > NOW() - INTERVAL '1 hour')
        OR (latest.status = 'completed' AND latest.story_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM chapters c JOIN chapter_blocks cb ON cb.chapter_id = c.chapter_id
       WHERE c.story_id = latest.story_id AND cb.block_type = 'text'
         AND length(btrim(cb.text_content, E' \\t\\r\\n')) > 10
         AND NOT EXISTS (SELECT 1 FROM block_embeddings e
                         WHERE e.block_id = cb.block_id AND e.model = $2))
       AND NOT EXISTS (
       SELECT 1 FROM assets a WHERE a.story_id = latest.story_id AND a.visual_description <> ''
         AND NOT EXISTS (SELECT 1 FROM asset_embeddings e
                         WHERE e.asset_id = a.asset_id AND e.model = $2)))`,
    [sha, EMBEDDING_MODEL_TAG, currentAccountId()],
  );
  return rows[0] ? mapJob(rows[0]) : null;
};

/** A running job beats every minute; silence this long means its process is gone. */
const HEARTBEAT_LAPSE_MS = 5 * 60 * 1000;
export const INTERRUPTED = 'interrupted by restart';

/**
 * Fail the `active` rows nothing is running any more: past their timeout, or without a heartbeat
 * (confirmed loads wait again instead).
 * Embed-chapter rows are not judged here: pg-boss retries them, so the queue decides (listQueuedJobs).
 * Theory submissions have no heartbeat, so only their timeout applies. Jobs running in this process
 * are left alone, however stale they look (a sleeping machine stops the heartbeat). Returns how many
 * rows it settled.
 */
export const reconcileStaleJobs = async (): Promise<number> => {
  const running = runningJobIds();
  const stale = `j.status = 'active' AND j.queue = t.queue
       AND (COALESCE(j.started_at, j.updated_at) < NOW() - t.timeout_ms * INTERVAL '1 millisecond'
            OR j.updated_at < NOW() - $4::float8 * INTERVAL '1 millisecond')
       AND j.job_id <> ALL($5::text[]) AND j.queue <> 'embed-chapter'`;
  const timeouts = 'unnest($2::text[], $3::float8[]) AS t(queue, timeout_ms)';
  const params = (error: string) =>
    [error, Object.keys(JOB_TIMEOUT_MS), Object.values(JOB_TIMEOUT_MS), HEARTBEAT_LAPSE_MS, running];
  // A confirmed load is not failed: it goes back to waiting, as releaseClaimedJob does.
  const released = await pool.query(
    `UPDATE ingest_jobs j
     SET status = 'awaiting_confirmation', queue = $6, story_id = NULL, error = $1, updated_at = NOW(),
         suggestion = ${pinIfCommitted('j', '$7')}
     FROM ${timeouts} WHERE ${stale} AND j.queue = $7`,
    [...params(INTERRUPTED), QUEUE_INGEST, QUEUE_INGEST_CONTINUE],
  );
  const jobs = await pool.query(
    `UPDATE ingest_jobs j SET status = 'failed', error = $1, updated_at = NOW()
     FROM ${timeouts} WHERE ${stale}`,
    params(INTERRUPTED),
  );
  const theories = await pool.query(
    `UPDATE theory_submissions SET status = 'failed', error = $1, updated_at = NOW()
     WHERE status = 'active' AND updated_at < NOW() - $2::float8 * INTERVAL '1 millisecond'
       AND submission_id::text <> ALL($3::text[])`,
    [INTERRUPTED, JOB_TIMEOUT_MS[QUEUE_THEORY], running],
  );
  return (released.rowCount ?? 0) + (jobs.rowCount ?? 0) + (theories.rowCount ?? 0);
};

/**
 * Rows to check against what the queue actually holds, once quiet for a minute: every `queued` one, and
 * `active` embed-chapter ones.
 */
export const listQueuedJobs = async (): Promise<{ jobId: string; queue: string; status: JobStatus }[]> => {
  const { rows } = await pool.query<{ job_id: string; queue: string; status: JobStatus }>(
    `SELECT job_id, queue, status FROM ingest_jobs
     WHERE (status = 'queued' OR (status = 'active' AND queue = 'embed-chapter'))
       AND updated_at < NOW() - INTERVAL '1 minute'`,
  );
  return rows.map((r) => ({ jobId: r.job_id, queue: r.queue, status: r.status }));
};

/** Fail a row the queue no longer holds, unless it has moved on since it was sampled as `status`. */
export const failOrphanedJob = async (jobId: string, status: JobStatus): Promise<boolean> => {
  const { rowCount } = await pool.query(
    `UPDATE ingest_jobs SET status = 'failed', error = $3, updated_at = NOW()
     WHERE job_id = $1 AND status = $2`,
    [jobId, status, INTERRUPTED],
  );
  return (rowCount ?? 0) > 0;
};

export const recordJobEvent = async (
  jobId: string,
  e: { queue?: string; event: string; stage?: string; message?: string; payload?: Record<string, unknown> },
): Promise<void> => {
  await pool.query(
    `INSERT INTO job_events (job_id, queue, event, stage, message, payload)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [jobId, e.queue ?? null, e.event, e.stage ?? null, e.message ?? null, e.payload ?? {}],
  );
};

export const getJobEvents = async (jobId: string): Promise<JobEvent[]> => {
  const { rows } = await pool.query<{
    event: string; stage: string | null; message: string | null;
    payload: Record<string, unknown>; created_at: Date;
  }>(
    `SELECT event, stage, message, payload, created_at FROM job_events
     WHERE job_id = $1 ORDER BY created_at`,
    [jobId],
  );
  return rows.map((r) => ({
    event: r.event,
    stage: r.stage ?? undefined,
    message: r.message ?? undefined,
    payload: r.payload,
    createdAt: r.created_at.toISOString(),
  }));
};
