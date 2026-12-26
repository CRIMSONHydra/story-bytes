/**
 * Job status/polling API (M5). The admin UI submits an ingest (202 + jobId), then polls
 * GET /api/jobs/:jobId for the status + event stream until it settles.
 */

import { Request, Response } from 'express';

import { isAdmin } from '../middleware/adminAuth';
import { asyncHandler, conflict, notFound } from '../middleware/errors';
import { abortRun } from '../jobs/cancellation';
import { getIngestJob, listIngestJobs, getJobEvents, setIngestStatus } from '../jobs/progress';
import { cancelQueuedJob } from '../jobs/queue';
import { logger } from '../services/logger';
import { redactStderr } from '../services/pythonRunner';

export const handleGetJob = asyncHandler(async (req: Request, res: Response) => {
  const jobId = req.params.jobId as string;
  const job = await getIngestJob(jobId);
  if (!job) throw notFound('Job not found');
  const events = await getJobEvents(jobId);
  if (isAdmin(req)) {
    res.json({ job, events });
    return;
  }
  // Script stderr can name server paths and configuration: admins only.
  res.json({
    job: { ...job, error: job.error && redactStderr(job.error) },
    events: events.map((e) => ({ ...e, message: e.message && redactStderr(e.message) })),
  });
});

export const handleListJobs = asyncHandler(async (_req: Request, res: Response) => {
  res.json({ jobs: await listIngestJobs() });
});

export const handleCancelJob = asyncHandler(async (req: Request, res: Response) => {
  const jobId = req.params.jobId as string;
  const job = await getIngestJob(jobId);
  if (!job) throw notFound('Job not found');

  // A settled job must not be re-opened: overwriting a 'completed' status to 'cancelled' would also
  // drop it from sha-dedup (findReusableJobBySha excludes 'cancelled'), forcing a needless re-ingest.
  if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
    throw conflict(`Job is already ${job.status}`);
  }

  // Recorded first: nothing the dying job writes afterwards can overwrite 'cancelled'.
  if (!(await setIngestStatus(jobId, 'cancelled'))) throw conflict('Job has already finished');
  try {
    await cancelQueuedJob(job.queue, jobId);
  } catch (error) {
    logger.warn({ err: error, jobId }, 'pg-boss cancel failed');
  }
  abortRun(jobId);
  res.json({ jobId, status: 'cancelled' });
});
