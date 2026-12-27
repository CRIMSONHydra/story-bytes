/** What to tell the reader when a request fails. */

import { ApiError } from './client';

const CODE_MESSAGES: Record<string, string> = {
  STORY_BUSY: 'This story is busy with a background job — try again when it finishes.',
  CONFIRM_TARGET_PINNED: 'This upload already started loading into another story — resume it there or cancel it.',
};

/** By limiter: each has its own window, so each asks for a different wait. */
const RATE_LIMIT_MESSAGES: Record<string, string> = {
  CHAT_RATE_LIMITED: "You're sending messages quickly — wait a minute and try again.",
  LLM_RATE_LIMITED: "You've hit the hourly limit for AI features — try again later.",
  INGEST_RATE_LIMITED: 'Upload limit reached — try again later.',
};

export const errorMessage = (error: unknown, fallback: string): string => {
  if (!(error instanceof ApiError)) return fallback;
  if (error.status === 429) return RATE_LIMIT_MESSAGES[error.code] ?? 'Too many requests — slow down and try again.';
  return CODE_MESSAGES[error.code] ?? fallback;
};
