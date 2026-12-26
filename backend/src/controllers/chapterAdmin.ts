/**
 * Chapter management endpoints (M13). Mutations (rename/toggle/delete/reorder/append) are gated by
 * adminAuth at the route layer since append incurs embedding cost. `estimate` is a free read.
 */

import { Request, Response } from 'express';
import { z } from 'zod';

import { asyncHandler, badRequest, fromZod, invalidId, notFound } from '../middleware/errors';
import {
  listChaptersForAdmin,
  updateChapter,
  deleteChapterWithCount,
  reorderChapters,
} from '../services/chapters';
import { appendChapter, estimateAppendCost } from '../services/chapterAppend';
import { enqueueEmbedChapter } from '../jobs/queue';
import { setIngestStatus } from '../jobs/progress';

const uuidSchema = z.string().uuid();
const parseId = (v: unknown): string => {
  const p = uuidSchema.safeParse(v);
  if (!p.success) throw invalidId('Invalid id');
  return p.data;
};

const updateSchema = z
  .object({ title: z.string().trim().min(1).max(500).optional(), isFrontMatter: z.boolean().optional() })
  .refine((v) => v.title !== undefined || v.isFrontMatter !== undefined, { message: 'Nothing to update' });
const reorderSchema = z.object({ order: z.array(z.string().uuid()).min(1) });
// Cap `text` (~100 pages) so an accidental huge paste can't fan out into thousands of embedding calls.
const MAX_PASTE_CHARS = 500_000;
const appendSchema = z.object({
  title: z.string().trim().min(1).max(500),
  text: z.string().trim().min(1).max(MAX_PASTE_CHARS),
  isFrontMatter: z.boolean().optional(),
});
const estimateSchema = z.object({ text: z.string().min(1).max(MAX_PASTE_CHARS) });

export const handleListChaptersAdmin = asyncHandler(async (req: Request, res: Response) => {
  res.json({ chapters: await listChaptersForAdmin(parseId(req.params.storyId)) });
});

export const handleUpdateChapter = asyncHandler(async (req: Request, res: Response) => {
  const chapterId = parseId(req.params.chapterId);
  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success) throw fromZod(parsed.error);
  const chapter = await updateChapter(chapterId, parsed.data);
  if (!chapter) throw notFound('Chapter not found');
  res.json(chapter);
});

export const handleDeleteChapter = asyncHandler(async (req: Request, res: Response) => {
  const chapterId = parseId(req.params.chapterId);
  const result = await deleteChapterWithCount(chapterId);
  if (!result) throw notFound('Chapter not found');
  res.json({ deleted: true, ...result });
});

export const handleReorderChapters = asyncHandler(async (req: Request, res: Response) => {
  const storyId = parseId(req.params.storyId);
  const parsed = reorderSchema.safeParse(req.body);
  if (!parsed.success) throw fromZod(parsed.error);

  if (!(await reorderChapters(storyId, parsed.data.order))) {
    throw badRequest('order must contain exactly the chapters for this story, each once');
  }
  res.json({ reordered: parsed.data.order.length });
});

export const handleAppendChapter = asyncHandler(async (req: Request, res: Response) => {
  const storyId = parseId(req.params.storyId);
  const parsed = appendSchema.safeParse(req.body);
  if (!parsed.success) throw fromZod(parsed.error);
  const { title, text, isFrontMatter } = parsed.data;
  const appended = await appendChapter(storyId, title, text, isFrontMatter ?? false);
  if (!appended) throw notFound('Story not found');

  const { needsEmbedding, ...result } = appended;
  if (needsEmbedding) {
    try {
      await enqueueEmbedChapter(result.jobId, { storyId, chapterId: result.chapterId });
    } catch (error) {
      // Marking the job dead lets a retry of this request queue a new one.
      await setIngestStatus(result.jobId, 'failed', { error: 'Could not queue embedding' });
      throw error;
    }
  } else {
    await setIngestStatus(result.jobId, 'completed');
  }
  res.status(202).json(result);
});

export const handleEstimateAppend = asyncHandler(async (req: Request, res: Response) => {
  const storyId = parseId(req.params.storyId);
  const parsed = estimateSchema.safeParse(req.body);
  if (!parsed.success) throw fromZod(parsed.error);
  const estimate = await estimateAppendCost(storyId, parsed.data.text);
  if (!estimate) throw notFound('Story not found');
  res.json(estimate);
});
