/**
 * Job status/polling API (M5). The admin UI submits an ingest (202 + jobId), then polls
 * GET /api/jobs/:jobId for the status + event stream until it settles.
 */

import { Request, Response } from 'express';
import { z } from 'zod';

import { isAdmin } from '../middleware/adminAuth';
import { asyncHandler, conflict, fromZod, notFound } from '../middleware/errors';
import { assertStoryAccess } from '../middleware/storyAccess';
import { abortRun } from '../jobs/cancellation';
import { getIngestJob, listIngestJobs, getJobEvents, setIngestStatus } from '../jobs/progress';
import { cancelQueuedJob } from '../jobs/queue';
import { confirmUpload } from '../services/ingestConfirm';
import { logger } from '../services/logger';
import { discardPending } from '../services/pendingUploads';
import { redactStderr } from '../services/pythonRunner';

/** Largest value of the Postgres int column. */
const MAX_VOLUME_NUMBER = 2_147_483_647;
const name = z.string().trim().min(1).max(500);

const confirmSchema = z.discriminatedUnion('as', [
  z.strictObject({ as: z.literal('chapter'), storyId: z.string().uuid(), title: name.optional() }),
  z.strictObject({
    as: z.literal('volume'),
    seriesTitle: name.optional(),
    volumeNumber: z.number().int().min(1).max(MAX_VOLUME_NUMBER).optional(),
  }),
]);

/** Say what a break-less upload is; the load is queued under the same job id. */
export const handleConfirmJob = asyncHandler(async (req: Request, res: Response) => {
  const body = confirmSchema.safeParse(req.body);
  if (!body.success) throw fromZod(body.error);
  const jobId = req.params.jobId as string;
  if (body.data.as === 'chapter') await assertStoryAccess(body.data.storyId);
  await confirmUpload(jobId, body.data);
  res.status(202).json({ jobId, status: 'queued' });
});

export const handleGetJob = asyncHandler(async (req: Request, res: Response) => {
  const jobId = req.params.jobId as string;
  const job = await getIngestJob(jobId);
  if (!job) throw notFound('Job not found');
  const events = await getJobEvents(jobId);
  if (isAdmin(req)) {
    res.json({ job, events });
    return;
  }
  // Script stderr can name server paths and configuration, and the suggestion says what is being
  // read: admins only.
  res.json({
    job: { ...job, error: job.error && redactStderr(job.error), suggestion: null },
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
  // A running job deletes its own files; one that is waiting or queued never will.
  if (job.status !== 'active') {
    await discardPending(jobId).catch((err) => logger.warn({ err, jobId }, 'Could not delete the upload'));
  }
  res.json({ jobId, status: 'cancelled' });
});
