import { Request, Response } from 'express';
import { readFile } from 'fs/promises';
import { z } from 'zod';

import { asyncHandler, badRequest, invalidId, notFound } from '../middleware/errors';
import { isSafeRelPath, resolveStoryAsset, StoryAsset } from '../services/assetStore';
import { getAssetById, getStoryById } from '../services/db';
import { imageMimeForPath, isImageMime } from '../services/imageMime';
import { sendImage } from './sendImage';

const sendAsset = async (res: Response, asset: StoryAsset): Promise<void> =>
  sendImage(res, asset.data ?? (await readFile(asset.path)), asset.mime);

/** The type to serve database-held bytes as: the href's extension, else the recorded media type. */
const storedMime = (href: string | null, mediaType: string | null): string | null => {
  if (href && /\.[^./]+$/.test(href)) return imageMimeForPath(href);
  return mediaType && isImageMime(mediaType) ? mediaType : null;
};

/** Serves an asset image by asset ID (database bytes, remote URL or the story's store). */
export const handleGetAssetImage = asyncHandler(async (req: Request, res: Response) => {
  const asset = await getAssetById(req.params.assetId as string);
  if (!asset) throw notFound('Asset not found');

  if (asset.binary_data) {
    const mime = storedMime(asset.href, asset.media_type);
    if (!mime) throw notFound('Asset file not found');
    sendImage(res, asset.binary_data, mime);
    return;
  }

  if (asset.storage_url) {
    res.redirect(asset.storage_url);
    return;
  }

  const found = asset.href ? await resolveStoryAsset(asset.story_id, asset.href) : null;
  if (!found) throw notFound('Asset file not found');
  await sendAsset(res, found);
});

/** Route: GET /api/stories/:storyId/image?path=<image_src of one of the story's blocks>. */
export const handleGetStoryImage = asyncHandler(async (req: Request, res: Response) => {
  const path = req.query.path;
  if (typeof path !== 'string' || !path) throw badRequest('Image path required (use ?path=...)');
  if (!isSafeRelPath(path)) throw badRequest('Invalid image path');
  const storyId = z.string().uuid().safeParse(req.params.storyId);
  if (!storyId.success) throw invalidId('Invalid story ID');

  if (!(await getStoryById(storyId.data))) throw notFound('Story not found');
  const found = await resolveStoryAsset(storyId.data, path);
  if (!found) throw notFound('Image not found');
  await sendAsset(res, found);
});
