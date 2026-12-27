/**
 * Job status/polling API (M5). The admin UI submits an ingest (202 + jobId), then polls
 * GET /api/jobs/:jobId for the status + event stream until it settles.
 */

import { Request, Response } from 'express';
import { z } from 'zod';

import { env } from '../config/env';
import { isAdmin } from '../middleware/adminAuth';
import { asyncHandler, conflict, forbidden, fromZod, notFound } from '../middleware/errors';
import { assertStoryAccess } from '../middleware/storyAccess';
import { abortRun } from '../jobs/cancellation';
import { getIngestJob, listIngestJobs, listAllJobSummaries, getJobEvents, setIngestStatus } from '../jobs/progress';
import { cancelQueuedJob } from '../jobs/queue';
import { confirmUpload } from '../services/ingestConfirm';
import { logger } from '../services/logger';
import { discardPending } from '../services/pendingUploads';
import { publicMessage } from '../services/pythonRunner';
import type { IngestJob } from '../jobs/types';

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

/** Script stderr and error messages can name server paths and configuration. */
const withoutServerDetails = (job: IngestJob): IngestJob => ({ ...job, error: job.error && publicMessage(job.error) });

/** Event payloads are what the scripts reported, so their strings are cleaned too. */
const publicEvent = <T extends { message?: string | null; payload?: unknown }>(event: T): T => ({
  ...event,
  message: event.message && publicMessage(event.message),
  payload: event.payload && JSON.parse(JSON.stringify(event.payload),
    (_key, value: unknown) => (typeof value === 'string' ? publicMessage(value) : value)) as unknown,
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
  // Server details are for admins. The suggestion says what is being read: in local mode that is for
  // admins too; with accounts only the job's owner gets this far, and needs it to confirm.
  const suggestion = env.authMode === 'accounts' ? job.suggestion : null;
  res.json({
    job: { ...withoutServerDetails(job), suggestion },
    events: events.map(publicEvent),
  });
});

const listSchema = z.object({
  scope: z.enum(['all']).optional(),
  status: z.enum(['awaiting_confirmation']).optional(),
});

/** The caller's jobs; with `?scope=all` (accounts mode, admin) every account's, without content. */
export const handleListJobs = asyncHandler(async (req: Request, res: Response) => {
  const query = listSchema.safeParse(req.query);
  if (!query.success) throw fromZod(query.error, 'Invalid query');
  if (env.authMode === 'accounts' && query.data.scope === 'all') {
    if (!isAdmin(req)) throw forbidden('Administrator account required');
    res.json({ jobs: await listAllJobSummaries() });
    return;
  }
  const jobs = await listIngestJobs(query.data.status);
  res.json({ jobs: isAdmin(req) ? jobs : jobs.map(withoutServerDetails) });
});

export const handleCancelJob = asyncHandler(async (req: Request, res: Response) => {
  const jobId = req.params.cancelJobId as string;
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
