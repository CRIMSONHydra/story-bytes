import { Request, Response } from 'express';
import { z } from 'zod';
import { getReadingPosition, updateReadingPosition } from '../services/progress';
import { asyncHandler, fromZod, notFound } from '../middleware/errors';
import { DEFAULT_USER_ID } from '../services/spoilerScope';

// Not z.int(): a too-large number is capped to the story's last chapter rather than rejected.
const chapterNumber = z.number().min(0).refine(Number.isInteger, 'Expected a whole number');

/** Strict objects: a body naming both fields matches neither. */
const progressSchema = z.union([
  z.strictObject({ chapterOrder: chapterNumber }),
  z.strictObject({ furthestChapterOrder: chapterNumber }),
]);

export const handleGetProgress = asyncHandler(async (req: Request, res: Response) => {
  const storyId = req.params.storyId as string;
  const userId = req.userId ?? DEFAULT_USER_ID;

  const position = await getReadingPosition(userId, storyId);
  if (!position) throw notFound('Story not found');
  res.json({ storyId, ...position });
});

export const handleUpdateProgress = asyncHandler(async (req: Request, res: Response) => {
  const storyId = req.params.storyId as string;
  const userId = req.userId ?? DEFAULT_USER_ID;
  const validation = progressSchema.safeParse(req.body);
  if (!validation.success) throw fromZod(validation.error);

  const position = await updateReadingPosition(userId, storyId, validation.data);
  if (!position) throw notFound('Story not found');
  res.json({ storyId, ...position });
});
