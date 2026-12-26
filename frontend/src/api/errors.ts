/** What to tell the reader when a request fails. */

import { ApiError } from './client';

export const RATE_LIMIT_MESSAGE = "You've hit the hourly limit for AI features — try again later";
export const STORY_BUSY_MESSAGE = 'A job is still running for this story; try again when it has finished';

export const errorMessage = (error: unknown, fallback: string): string => {
  if (!(error instanceof ApiError)) return fallback;
  if (error.status === 429) return RATE_LIMIT_MESSAGE;
  if (error.code === 'STORY_BUSY') return STORY_BUSY_MESSAGE;
  return fallback;
};
