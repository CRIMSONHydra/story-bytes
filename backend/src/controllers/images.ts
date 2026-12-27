/**
 * Character image endpoints (M17). `upToChapter` is required (spoiler boundary); an unrevealed entity
 * 404s (existence is a spoiler). Generation is gated at the route layer (`ownerAuth`: it incurs cost).
 */

import { Request, Response } from 'express';

import { isAdmin } from '../middleware/adminAuth';
import { asyncHandler, notFound } from '../middleware/errors';
import { parseBoundary, parseUuidParam } from '../middleware/params';
import { getOrGenerateEntityImage, getGeneratedImageFile, listCast } from '../services/imageGen';
import { chosenScope } from '../services/spoilerScope';
import { sendImage } from './sendImage';

export const handleGetCast = asyncHandler(async (req: Request, res: Response) => {
  const storyId = parseUuidParam(req.params.storyId);
  const boundary = parseBoundary(req.query.upToChapter);
  res.json({ cast: await listCast(await chosenScope(storyId, boundary)) });
});

export const handleGenerateEntityImage = asyncHandler(async (req: Request, res: Response) => {
  const storyId = parseUuidParam(req.params.storyId);
  const entityId = parseUuidParam(req.params.entityId);
  const boundary = parseBoundary(req.query.upToChapter);
  const force = req.query.force === '1' || req.query.force === 'true';

  const scope = await chosenScope(storyId, boundary);
  const result = await getOrGenerateEntityImage(entityId, scope, { force });
  if (!result) throw notFound('Entity not found or not yet revealed');
  // A failure's reason can name server paths: administrators only.
  res.json(result.status === 'failed' && !isAdmin(req) ? { ...result, reason: 'generation error' } : result);
});

export const handleServeGeneratedImage = asyncHandler(async (req: Request, res: Response) => {
  const imageId = parseUuidParam(req.params.imageId);
  const image = await getGeneratedImageFile(imageId);
  if (!image) throw notFound('Generated image not found');
  sendImage(res, image.data, image.contentType);
});
