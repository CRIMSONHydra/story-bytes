import { Request, Response } from 'express';
import { getAllStories, getSeriesChapters, getStoryById } from '../services/db';
import { asyncHandler, notFound } from '../middleware/errors';

/** A story row without the server-side file paths and the owner. */
const publicStory = (story: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(story).filter(([key]) => key !== 'epub_path' && key !== 'source_path' && key !== 'account_id'));

export const handleGetStories = asyncHandler(async (_req: Request, res: Response) => {
  res.json((await getAllStories()).map(publicStory));
});

export const handleGetStory = asyncHandler(async (req: Request, res: Response) => {
  const story = await getStoryById(req.params.storyId as string);
  if (!story) throw notFound('Story not found');
  res.json(publicStory(story));
});

/** Every volume's chapters, for the cross-volume spoiler selector. */
export const handleGetSeriesChapters = asyncHandler(async (req: Request, res: Response) => {
  res.json(await getSeriesChapters(req.params.storyId as string));
});
