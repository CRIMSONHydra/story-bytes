/** What to tell the reader when a request fails. */

import { ApiError } from './client';

export const STORY_BUSY_MESSAGE = 'A job is still running for this story; try again when it has finished';

/** By limiter: each has its own window, so each asks for a different wait. */
const RATE_LIMIT_MESSAGES: Record<string, string> = {
  CHAT_RATE_LIMITED: "You're sending messages quickly — wait a minute and try again.",
  LLM_RATE_LIMITED: "You've hit the hourly limit for AI features — try again later.",
  INGEST_RATE_LIMITED: 'Upload limit reached — try again later.',
};

export const errorMessage = (error: unknown, fallback: string): string => {
  if (!(error instanceof ApiError)) return fallback;
  if (error.status === 429) return RATE_LIMIT_MESSAGES[error.code] ?? 'Too many requests — slow down and try again.';
  if (error.code === 'STORY_BUSY') return STORY_BUSY_MESSAGE;
  return fallback;
};
