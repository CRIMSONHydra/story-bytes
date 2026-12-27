/** Signup, login, logout, "who am I" and what the login page may offer. */

import { Request, Response } from 'express';
import { z } from 'zod';

import { env } from '../config/env';
import { clearSessionCookie, sessionToken, setSessionCookie } from '../middleware/auth';
import { ApiError, asyncHandler, fromZod, unauthorized } from '../middleware/errors';
import { checkCredentials, createAccount, type Account } from '../services/accounts';
import { MAX_PASSWORD_CHARS, MIN_PASSWORD_CHARS } from '../services/passwords';
import { createSession, deleteSession } from '../services/sessions';

const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const signupSchema = z.strictObject({ email, password: z.string().min(MIN_PASSWORD_CHARS).max(MAX_PASSWORD_CHARS) });
// No minimum: a wrong password is a wrong password, whatever its length.
const loginSchema = z.strictObject({ email, password: z.string().min(1).max(MAX_PASSWORD_CHARS) });

const requireAccountsMode = (): void => {
  if (env.authMode !== 'accounts') {
    throw new ApiError(403, 'ACCOUNTS_DISABLED', 'Accounts are not enabled on this server (see AUTH_MODE)');
  }
};

const view = (account: Account) => ({
  accountId: account.accountId, email: account.email, isAdmin: account.isAdmin, authMode: env.authMode,
});

/** A new session replaces the one the client presented, which would otherwise live on unused. */
const signIn = async (req: Request, res: Response, account: Account): Promise<void> => {
  const previous = sessionToken(req);
  if (previous) await deleteSession(previous);
  setSessionCookie(res, await createSession(account.accountId, req.get('user-agent')));
};

export const handleSignup = asyncHandler(async (req: Request, res: Response) => {
  requireAccountsMode();
  if (!env.signupEnabled) throw new ApiError(403, 'SIGNUP_DISABLED', 'Signup is disabled on this server');
  const body = signupSchema.safeParse(req.body);
  if (!body.success) throw fromZod(body.error);
  const account = await createAccount(body.data.email, body.data.password);
  await signIn(req, res, account);
  res.status(201).json(view(account));
});

export const handleLogin = asyncHandler(async (req: Request, res: Response) => {
  requireAccountsMode();
  const body = loginSchema.safeParse(req.body);
  if (!body.success) throw fromZod(body.error);
  const account = await checkCredentials(body.data.email, body.data.password);
  if (!account) throw unauthorized('Wrong email or password');
  await signIn(req, res, account);
  res.json(view(account));
});

export const handleLogout = asyncHandler(async (req: Request, res: Response) => {
  const token = sessionToken(req);
  if (token && env.authMode === 'accounts') await deleteSession(token);
  clearSessionCookie(res);
  res.status(204).send();
});

/** Readable without a session: the login page needs it before there is one. */
export const handleAuthConfig = (_req: Request, res: Response): void => {
  res.json({ authMode: env.authMode, signupEnabled: env.authMode === 'accounts' && env.signupEnabled });
};

export const handleMe = asyncHandler(async (req: Request, res: Response) => {
  if (!req.account) throw unauthorized('Sign in to continue');
  res.json(view(req.account));
});
