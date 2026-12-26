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
  status: 'queued' | 'active' | 'awaiting_confirmation' | 'completed' | 'failed' | 'cancelled';
  storyId: string | null;
  error: string | null;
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

/** Submit an ingest (multipart). */
export const submitIngest = (file: File, seriesTitle?: string): Promise<IngestAccepted> => {
  const form = new FormData();
  form.append('file', file);
  if (seriesTitle) form.append('seriesTitle', seriesTitle);
  return apiPost<IngestAccepted>('/api/admin/ingest', form);
};

export const getJob = (jobId: string, signal?: AbortSignal): Promise<JobDetail> =>
  apiGet<JobDetail>(`/api/jobs/${jobId}`, signal);

/** Terminal states — stop polling once reached. */
export const isTerminal = (status: IngestJob['status']): boolean =>
  status === 'completed' || status === 'failed' || status === 'cancelled';
