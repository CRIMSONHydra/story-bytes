/**
 * Who is asking. `AUTH_MODE=local`: every request is the local account. `AUTH_MODE=accounts`: the
 * account of the `sb_session` cookie, and routes behind `requireAccount` refuse requests without one.
 */

import type { Request, RequestHandler, Response } from 'express';

import { env } from '../config/env';
import { LOCAL_ACCOUNT } from '../services/accounts';
import { runAsAccount } from '../services/requestContext';
import { resolveSession, SESSION_DAYS } from '../services/sessions';
import { asyncHandler, unauthorized } from './errors';

export const SESSION_COOKIE = 'sb_session';

const cookieOptions = () => ({
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: env.nodeEnv === 'production',
  path: '/',
});

export const setSessionCookie = (res: Response, token: string): void => {
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions(), maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000 });
};

export const clearSessionCookie = (res: Response): void => {
  res.clearCookie(SESSION_COOKIE, cookieOptions());
};

export const sessionToken = (req: Request): string | null => {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, ...value] = part.split('=');
    if (name.trim() === SESSION_COOKIE) return value.join('=').trim();
  }
  return null;
};

/**
 * Continue the chain as the request's account. Also needed after middleware that drops the async
 * context (multer calls back from the request stream).
 */
export const bindAccount: RequestHandler = (req, _res, next) => {
  if (req.account) runAsAccount(req.account.accountId, () => next());
  else next();
};

export const authenticate: RequestHandler = asyncHandler(async (req, res, next) => {
  if (env.authMode === 'local') {
    req.account = LOCAL_ACCOUNT;
  } else {
    const token = sessionToken(req);
    const session = token ? await resolveSession(token) : null;
    if (token && session) {
      req.account = session.account;
      if (session.renewed) setSessionCookie(res, token);
    }
  }
  bindAccount(req, res, next);
});

export const requireAccount: RequestHandler = (req, _res, next) => {
  next(req.account ? undefined : unauthorized('Sign in to continue'));
};
