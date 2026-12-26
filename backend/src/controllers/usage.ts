/**
 * LLM usage/cost report (M6). Aggregates token usage and prices it at read time. Administrators see
 * everything; any other account sees its own.
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import { isAdmin } from '../middleware/adminAuth';
import { asyncHandler, forbidden, fromZod } from '../middleware/errors';
import { getUsageSummary } from '../services/usage';

const querySchema = z.object({ groupBy: z.enum(['account']).optional() });

export const handleGetUsage = asyncHandler(async (req: Request, res: Response) => {
  const query = querySchema.safeParse(req.query);
  if (!query.success) throw fromZod(query.error, 'Invalid query');
  const { groupBy } = query.data;
  if (isAdmin(req)) {
    res.json(await getUsageSummary({ groupBy }));
    return;
  }
  if (groupBy || !req.account) throw forbidden('Administrator account required');
  res.json(await getUsageSummary({ accountId: req.account.accountId }));
});
