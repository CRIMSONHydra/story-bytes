import { describe, expect, it } from 'vitest';

import { ApiError } from './client';
import { errorMessage, ownerErrorMessage } from './errors';

describe('errorMessage', () => {
  it.each([
    ['CHAT_RATE_LIMITED', "You're sending messages quickly — wait a minute and try again."],
    ['LLM_RATE_LIMITED', "You've hit the hourly limit for AI features — try again later."],
    ['INGEST_RATE_LIMITED', 'Upload limit reached — try again later.'],
    ['RATE_LIMITED', 'Too many requests — slow down and try again.'],
    ['HTTP_ERROR', 'Too many requests — slow down and try again.'],
  ])('words a 429 %s by its limiter', (code, message) => {
    expect(errorMessage(new ApiError(429, code, code), 'fallback')).toBe(message);
  });

  it.each([
    ['STORY_BUSY', 'This story is busy with a background job — try again when it finishes.'],
    ['CONFIRM_TARGET_PINNED', 'This upload already started loading into another story — resume it there or cancel it.'],
  ])('words %s', (code, message) => {
    expect(errorMessage(new ApiError(409, code, code), 'fallback')).toBe(message);
  });

  it('falls back for anything it does not know', () => {
    expect(errorMessage(new ApiError(500, 'INTERNAL', 'x'), 'fallback')).toBe('fallback');
    expect(errorMessage(new TypeError('offline'), 'fallback')).toBe('fallback');
  });
});

describe('sign-in limits and owner actions', () => {
  it.each([
    ['LOGIN_RATE_LIMITED', 'Too many sign-in attempts — try again in 15 minutes.'],
    ['SIGNUP_RATE_LIMITED', 'Too many sign-ups from this network — try again later.'],
  ])('words %s', (code, message) => {
    expect(errorMessage(new ApiError(429, code, code), 'fallback')).toBe(message);
  });

  it.each([
    ['local', 'Save the admin token on the Admin page.'],
    ['accounts', 'Sign in again.'],
  ] as const)('gives the remedy for a 401 in %s mode', (mode, message) => {
    expect(ownerErrorMessage(new ApiError(401, 'UNAUTHORIZED', 'x'), 'fallback', mode)).toBe(message);
  });

  it('words other failures as usual', () => {
    expect(ownerErrorMessage(new ApiError(500, 'INTERNAL', 'x'), 'fallback', 'local')).toBe('fallback');
  });
});
