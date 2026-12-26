/**
 * Recap controller (plan §2.12, §2.14).
 * GET /api/stories/:storyId/recap?upToChapter=N&foreshadow=1
 *
 * The spoiler boundary is resolved server-side (never trusts a raw client value beyond honoring an
 * explicit chapter). Foreshadowing emphasis is opt-in via ?foreshadow=1 (off by default), so a
 * reader who wants a spoiler-clean recap gets zero hints.
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import { resolveSpoilerScope, DEFAULT_USER_ID } from '../services/spoilerScope';
import { buildRecap } from '../services/recap';
import { asyncHandler, fromZod } from '../middleware/errors';
import { boundarySchema, parseUuidParam } from '../middleware/params';

const querySchema = z.object({
  // Empty is "not chosen": the reader's furthest chapter is used, not chapter 0.
  upToChapter: z.preprocess(
    (value) => (typeof value === 'string' && !value.trim() ? undefined : value),
    boundarySchema.optional(),
  ),
  foreshadow: z.enum(['0', '1', 'true', 'false']).optional(),
});

export const handleGetRecap = asyncHandler(async (req: Request, res: Response) => {
  const storyId = parseUuidParam(req.params.storyId, 'Invalid story ID');

  const queryParse = querySchema.safeParse(req.query);
  if (!queryParse.success) throw fromZod(queryParse.error, 'Invalid query');

  const { upToChapter, foreshadow } = queryParse.data;
  const includeForeshadow = foreshadow === '1' || foreshadow === 'true';
  const userId = req.userId ?? DEFAULT_USER_ID;

  const scope = await resolveSpoilerScope(storyId, upToChapter, userId);
  const recap = await buildRecap(scope, includeForeshadow);
  res.json(recap);
});
