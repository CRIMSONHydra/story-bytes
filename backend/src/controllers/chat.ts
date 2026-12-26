/**
 * Chat controller for handling user questions about stories.
 * Validates requests and delegates to RAG service for answer generation.
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import { answerQuery } from '../services/rag';
import { DEFAULT_USER_ID } from '../services/spoilerScope';
import { ApiError, asyncHandler, fromZod } from '../middleware/errors';
import { assertStoryAccess } from '../middleware/storyAccess';
import { logger } from '../services/logger';

/** Caps on model input; the frontend mirrors them. */
const MAX_QUERY_CHARS = 4000;
const MAX_HISTORY_CHARS = 8000;

/**
 * Request body schema for chat endpoint.
 * Supports optional mode parameter for foreshadowing/theory queries.
 */
const chatRequestSchema = z.object({
  query: z.string().min(1).max(MAX_QUERY_CHARS),
  // Required: there is no story-less chat, which would have no spoiler boundary.
  storyId: z.string().uuid(),
  currentChapter: z.number().int().min(0).optional(),
  mode: z.enum(['recall', 'foreshadowing', 'theory']).optional(),
  // Prior turns (M10) — used to rewrite follow-ups into a standalone query. Bounded to keep the
  // rewrite prompt small; only role + content are accepted.
  history: z
    .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(MAX_HISTORY_CHARS) }))
    .max(20)
    .optional(),
});

/**
 * Handles POST /api/chat requests.
 * Returns { answer, sources, images } for rich frontend display.
 */
export const handleChat = asyncHandler(async (req: Request, res: Response) => {
  const validation = chatRequestSchema.safeParse(req.body);
  if (!validation.success) throw fromZod(validation.error);

  const { query, storyId, currentChapter, mode, history } = validation.data;
  const userId = req.userId ?? DEFAULT_USER_ID;
  await assertStoryAccess(storyId);

  try {
    const result = await answerQuery(query, storyId, currentChapter, mode, userId, history);
    res.json(result);
  } catch (error) {
    // Hard pipeline failure (embedding/model/DB) surfaces as 502 with a correlation id — not a
    // 200 apology that hides the outage from monitoring (Improvement Plan M9 / §3.4). The request
    // id (echoed in the envelope) is the correlation handle.
    const requestId = (req as Request & { id?: string }).id;
    logger.error({ err: error, requestId }, 'Chat pipeline failed');
    throw new ApiError(502, 'CHAT_PIPELINE_FAILED', 'The assistant is temporarily unavailable.');
  }
});
