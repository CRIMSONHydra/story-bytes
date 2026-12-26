/**
 * LLM usage/cost report (M6). Admin-only. Aggregates token usage and prices it at read time.
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler, fromZod } from '../middleware/errors';
import { getUsageSummary } from '../services/usage';

const querySchema = z.object({ groupBy: z.enum(['account']).optional() });

export const handleGetUsage = asyncHandler(async (req: Request, res: Response) => {
  const query = querySchema.safeParse(req.query);
  if (!query.success) throw fromZod(query.error, 'Invalid query');
  res.json(await getUsageSummary(query.data.groupBy));
});
