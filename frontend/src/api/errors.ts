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
  LOGIN_RATE_LIMITED: 'Too many sign-in attempts — try again in 15 minutes.',
  SIGNUP_RATE_LIMITED: 'Too many sign-ups from this network — try again later.',
};

export const errorMessage = (error: unknown, fallback: string): string => {
  if (!(error instanceof ApiError)) return fallback;
  if (error.status === 429) return RATE_LIMIT_MESSAGES[error.code] ?? 'Too many requests — slow down and try again.';
  return CODE_MESSAGES[error.code] ?? fallback;
};

/** For owner-only actions, where a 401 has a remedy that depends on how the app is run. */
export const ownerErrorMessage = (error: unknown, fallback: string, authMode: 'local' | 'accounts'): string => {
  if (error instanceof ApiError && error.status === 401) {
    return authMode === 'local' ? 'Save the admin token on the Admin page.' : 'Sign in again.';
  }
  return errorMessage(error, fallback);
};
