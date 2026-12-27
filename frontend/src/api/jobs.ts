/**
 * Ingest job API (M5): submit an upload (async, 202 + jobId) and poll its status/events.
 */

import { apiGet, apiPost } from './client';

export interface JobEvent {
  event: string;
  stage?: string;
  message?: string;
  createdAt: string;
}

export interface IngestJob {
  jobId: string;
  filename: string | null;
  createdAt: string;
  status: 'queued' | 'active' | 'awaiting_confirmation' | 'completed' | 'failed' | 'cancelled';
  storyId: string | null;
  error: string | null;
  /** What to confirm for a waiting upload; null unless the server may tell this caller. */
  suggestion: UploadSuggestion | null;
}

export interface UploadCandidate {
  storyId: string;
  title: string;
  seriesTitle: string | null;
  volumeNumber: number | null;
  lastChapterOrder: number | null;
}

export type ConfirmTarget =
  | { as: 'chapter'; storyId: string; title?: string }
  | { as: 'volume'; seriesTitle?: string; volumeNumber?: number };

export interface UploadSuggestion {
  as: 'chapter';
  targetStoryId: string | null;
  nextChapterOrder: number | null;
  title: string;
  candidates: UploadCandidate[];
  target?: ConfirmTarget;
  /** Part of the load is saved: only `target` can be confirmed, to finish it. */
  resumeOnly?: boolean;
}

export interface JobDetail {
  job: IngestJob;
  events: JobEvent[];
}

export interface IngestAccepted {
  jobId: string;
  status: string;
  deduplicated?: boolean;
}

export interface IngestFields {
  seriesTitle?: string;
  volumeNumber?: string;
  /** Append the file to this story as a chapter. */
  targetStoryId?: string;
  title?: string;
}

/** Submit an ingest (multipart). Empty fields are left out. */
export const submitIngest = (file: File, fields: IngestFields = {}): Promise<IngestAccepted> => {
  const form = new FormData();
  form.append('file', file);
  for (const [name, value] of Object.entries(fields)) {
    if (value?.trim()) form.append(name, value.trim());
  }
  return apiPost<IngestAccepted>('/api/admin/ingest', form);
};

export const confirmJob = (jobId: string, target: ConfirmTarget): Promise<IngestAccepted> =>
  apiPost<IngestAccepted>(`/api/admin/jobs/${jobId}/confirm`, target);

/** The caller's recent jobs, newest first. */
export const JOBS_PATH = '/api/admin/jobs';
export const WAITING_JOBS_PATH = `${JOBS_PATH}?status=awaiting_confirmation`;

export const cancelJob = (jobId: string): Promise<unknown> => apiPost(`/api/admin/jobs/${jobId}/cancel`);

export const getJob = (jobId: string, signal?: AbortSignal): Promise<JobDetail> =>
  apiGet<JobDetail>(`/api/jobs/${jobId}`, signal);

/** Terminal states — stop polling once reached. */
export const isTerminal = (status: IngestJob['status']): boolean =>
  status === 'completed' || status === 'failed' || status === 'cancelled';
