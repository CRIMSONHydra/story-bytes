import { randomUUID } from 'crypto';
import { unlink } from 'fs/promises';
import { Request, Response } from 'express';
import { z } from 'zod';
import { getAdminStories, deleteStory, getDistinctSeries, updateStorySeries } from '../services/admin';
import { getRagTrace } from '../services/db';
import { asyncHandler, badRequest, fromZod, invalidId, notFound } from '../middleware/errors';
import { assertStoryAccess } from '../middleware/storyAccess';
import { enqueueBackfill } from '../jobs/queue';
import { submitIngest } from '../services/ingestSubmit';
import { createIngestJob, logJobError, setIngestStatus } from '../jobs/progress';
import { QUEUE_BACKFILL } from '../jobs/types';
import { getStoryById } from '../services/db';
import { ALLOWED_EXTENSIONS } from '../middleware/upload';

const uuidSchema = z.string().uuid();

/** Largest value of the Postgres int column. */
const MAX_VOLUME_NUMBER = 2_147_483_647;

const storySeriesSchema = z
  .strictObject({
    seriesTitle: z.string().trim().min(1).nullable().optional(),
    volumeNumber: z.number().int().min(1).max(MAX_VOLUME_NUMBER).nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, 'Provide seriesTitle and/or volumeNumber');

/** Multipart fields arrive as strings, and an untouched form field as ''. */
const formField = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (typeof value === 'string' && !value.trim() ? undefined : value), schema.optional());

const uploadFieldsSchema = z.object({
  seriesTitle: formField(z.string().trim()),
  volumeNumber: formField(z.coerce.number().int().min(1).max(MAX_VOLUME_NUMBER)),
  targetStoryId: formField(uuidSchema),
  title: formField(z.string().trim().max(500)),
});

/** M9: inspect a RAG trace by id (debugging / eval). */
export const handleGetTrace = asyncHandler(async (req: Request, res: Response) => {
  const parsed = uuidSchema.safeParse(req.params.traceId);
  if (!parsed.success) throw invalidId('Invalid trace ID');
  const trace = await getRagTrace(parsed.data);
  if (!trace) throw notFound('Trace not found');
  res.json(trace);
});

export const handleGetSeries = asyncHandler(async (_req: Request, res: Response) => {
  res.json(await getDistinctSeries());
});

export const handleAdminGetStories = asyncHandler(async (_req: Request, res: Response) => {
  res.json(await getAdminStories());
});

/** M-Backfill: bring an existing story up to the current feature set (graph → foreshadow → appearance). */
export const handleBackfillStory = asyncHandler(async (req: Request, res: Response) => {
  const parsed = uuidSchema.safeParse(req.params.storyId);
  if (!parsed.success) throw invalidId('Invalid story ID');
  const story = await getStoryById(parsed.data);
  if (!story) throw notFound('Story not found');

  const jobId = randomUUID();
  await createIngestJob(jobId, { filename: `backfill: ${story.title}`, queue: QUEUE_BACKFILL, storyId: parsed.data });
  try {
    await enqueueBackfill(jobId, { storyId: parsed.data });
  } catch (error) {
    await setIngestStatus(jobId, 'failed', { error: 'Could not queue the backfill' }).catch(logJobError);
    throw error;
  }
  res.status(202).json({ jobId, status: 'queued' });
});

export const handleAdminDeleteStory = asyncHandler(async (req: Request, res: Response) => {
  const parsed = uuidSchema.safeParse(req.params.storyId);
  if (!parsed.success) throw invalidId('Invalid story ID');

  const deleted = await deleteStory(parsed.data);
  if (!deleted) throw notFound('Story not found');
  res.status(204).send();
});

/** Set a story's series and volume number, which decide what counts as already read. */
export const handleAdminUpdateStory = asyncHandler(async (req: Request, res: Response) => {
  const storyId = uuidSchema.safeParse(req.params.storyId);
  if (!storyId.success) throw invalidId('Invalid story ID');
  const body = storySeriesSchema.safeParse(req.body);
  if (!body.success) throw fromZod(body.error);

  const story = await updateStorySeries(storyId.data, body.data);
  if (!story) throw notFound('Story not found');
  res.json(story);
});

const ALLOWED_EXT = ALLOWED_EXTENSIONS; // single source of truth (middleware/upload.ts)

/**
 * M5: accept an upload and ENQUEUE the ingest — 202 + jobId immediately; the client polls
 * GET /api/jobs/:jobId.
 */
export const handleAdminIngest = asyncHandler(async (req: Request, res: Response) => {
  const file = req.file;
  if (!file) throw badRequest('No file uploaded. Accepted: .epub, .cbz, .cbr, .txt, .md, .pdf');

  const ext = file.originalname.toLowerCase().slice(file.originalname.lastIndexOf('.'));
  if (!ALLOWED_EXT.includes(ext)) throw badRequest(`Unsupported file type: ${ext}. Accepted: .epub, .cbz, .cbr, .txt, .md, .pdf`);

  const discardUpload = () => unlink(file.path).catch(() => { /* best effort */ });
  const fields = uploadFieldsSchema.safeParse(req.body ?? {});
  if (!fields.success) {
    await discardUpload();
    throw fromZod(fields.error);
  }
  if (fields.data.targetStoryId) {
    await assertStoryAccess(fields.data.targetStoryId).catch(async (error: unknown) => {
      await discardUpload();
      throw error;
    });
  }
  res.status(202).json(
    await submitIngest({ tempPath: file.path, originalName: file.originalname, ext, ...fields.data }),
  );
});
