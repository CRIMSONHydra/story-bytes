/**
 * Rate limiting (M1, Platform F3). Protects the expensive/abusable surfaces:
 *   - chat  — 20 / min  (each call fans out to embedding + model inference)
 *   - ingest — 6 / hr   (each kicks off a multi-minute Python pipeline)
 *   - login — 10 / 15 min per IP+email · signup — 5 / hr per IP
 *   - llm   — 30 / hr (one shared bucket for the other routes that spend model tokens)
 *   - api   — 300 / min (coarse catch-all for everything else)
 *
 * Limits are per account when signed in (accounts mode), else per IP.
 *
 * A tripped limit returns the standard error envelope (429 RATE_LIMITED), never express-rate-limit's
 * default plaintext. Limiters are inert under test so unrelated suites can't trip a shared IP bucket;
 * the 429 behavior is covered directly against the factory.
 */

import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { Request, RequestHandler, Response } from 'express';

import { env } from '../config/env';

const isTest = process.env.NODE_ENV === 'test';

interface LimiterOptions {
  windowMs: number;
  max: number;
  code?: string;
  key?: (req: Request) => string;
}

export const rateLimitKey = (req: Request): string =>
  env.authMode === 'accounts' && req.account
    ? `acct:${req.account.accountId}`
    : ipKeyGenerator(req.ip ?? '');

/** Per address and per email tried, so one account's guesser does not lock the others out. */
export const loginKey = (req: Request): string => {
  const email: unknown = (req.body as { email?: unknown } | undefined)?.email;
  return `${ipKeyGenerator(req.ip ?? '')}:${typeof email === 'string' ? email.trim().toLowerCase().slice(0, 254) : ''}`;
};

/** Build a limiter whose 429 response is our error envelope. */
export const createRateLimiter = ({ windowMs, max, code = 'RATE_LIMITED', key = rateLimitKey }: LimiterOptions): RequestHandler =>
  rateLimit({
    windowMs,
    max,
    keyGenerator: key,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req: Request, res: Response) => {
      res.status(429).json({
        error: {
          code,
          message: 'Too many requests — please slow down.',
          ...((req as Request & { id?: string }).id ? { requestId: (req as Request & { id?: string }).id } : {}),
        },
      });
    },
  });

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// Inert under test (passthrough) so the shared in-memory IP bucket can't leak 429s across suites.
const passthrough = (): RequestHandler => (_req, _res, next) => next();
const withTestSkip = (limiter: RequestHandler): RequestHandler => (isTest ? passthrough() : limiter);

export const chatLimiter = withTestSkip(createRateLimiter({ windowMs: MINUTE, max: 20, code: 'CHAT_RATE_LIMITED' }));
export const ingestLimiter = withTestSkip(createRateLimiter({ windowMs: HOUR, max: 6, code: 'INGEST_RATE_LIMITED' }));
export const llmLimiter = withTestSkip(createRateLimiter({ windowMs: HOUR, max: 30, code: 'LLM_RATE_LIMITED' }));
export const loginLimiter = withTestSkip(createRateLimiter({
  windowMs: 15 * MINUTE, max: 10, code: 'LOGIN_RATE_LIMITED', key: loginKey,
}));
// By address alone: a new email each time must not buy a new bucket.
export const signupLimiter = withTestSkip(createRateLimiter({
  windowMs: HOUR, max: 5, code: 'SIGNUP_RATE_LIMITED', key: (req) => ipKeyGenerator(req.ip ?? ''),
}));
export const apiLimiter = withTestSkip(createRateLimiter({ windowMs: MINUTE, max: 300 }));
