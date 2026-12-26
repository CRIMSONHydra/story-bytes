/**
 * Async job types + queue names (M5).
 */

import type { UploadSuggestion } from '../services/uploadSuggestion';

export const QUEUE_INGEST = 'ingest';
/** Loads an upload once it has been confirmed; same job id as the ingest. */
export const QUEUE_INGEST_CONTINUE = 'ingest-continue';
export const QUEUE_ENRICH = 'enrich-story';
export const QUEUE_THEORY = 'theory-submission';
export const QUEUE_BACKFILL = 'backfill';
export const QUEUE_EMBED_CHAPTER = 'embed-chapter';

/** Every payload: whose library the job works in; absent means the local account. */
export interface AccountJobData {
  accountId?: string;
}

/** Payload for embedding a pasted chapter. The pg-boss job id doubles as ingest_jobs.job_id. */
export interface EmbedChapterJobData {
  storyId: string;
  chapterId: string;
}

/** Payload for a backfill job (M-Backfill) — bring a story up to the current feature set. */
export interface BackfillJobData {
  storyId: string;
}

/** Payload for a theory-submission job (M19). The pasted text is staged to `filePath`. */
export interface TheoryJobData {
  submissionId: string;
  storyId: string;
  filePath: string;
  sourceUrl?: string;
  userId?: string;
}

export type JobStatus =
  | 'queued' | 'active' | 'awaiting_confirmation' | 'completed' | 'failed' | 'cancelled';

/** What the uploader said a break-less file is. */
export type ConfirmTarget =
  | { as: 'chapter'; storyId: string; title?: string }
  | { as: 'volume'; seriesTitle?: string; volumeNumber?: number };

export interface IngestContinueJobData {
  /** The original upload and its extraction, both in the pending store. */
  filePath: string;
  jsonPath: string;
  target: ConfirmTarget;
}

/** Payload for an ingest job. The pg-boss job id doubles as our ingest_jobs.job_id. */
export interface IngestJobData {
  /** Absolute path to the staged upload in the durable work dir. */
  filePath: string;
  /** Directory to extract into (removed on completion). */
  workDir: string;
  filename: string;
  ext: string;
  seriesTitle?: string;
  volumeNumber?: number;
  /** Append to this story as a chapter, without asking. */
  targetStoryId?: string;
  /** The appended chapter's title. */
  title?: string;
}

export interface EnrichJobData {
  storyId: string;
}

export interface JobEvent {
  event: string;
  stage?: string;
  message?: string;
  payload?: Record<string, unknown>;
  createdAt: string;
}

export interface IngestJob {
  jobId: string;
  filename: string | null;
  seriesTitle: string | null;
  status: JobStatus;
  storyId: string | null;
  error: string | null;
  queue: string;
  /** Set while (and after) the job waits for confirmation. */
  suggestion: UploadSuggestion | null;
  createdAt: string;
  updatedAt: string;
}
