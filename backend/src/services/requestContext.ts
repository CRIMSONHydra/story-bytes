/**
 * Which account the current work belongs to, carried through async calls (AsyncLocalStorage). Set per
 * request by middleware/auth and per job by the queue. Privacy depends on it failing closed: in
 * accounts mode, work with no account sees no library.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { env } from '../config/env';

/** Owns everything that predates accounts; `AUTH_MODE=local` runs as this account. */
export const LOCAL_ACCOUNT_ID = '00000000-0000-0000-0000-0000000000a1';
/** Owns nothing and names no `accounts` row, so reads find nothing and writes fail. */
const NO_ACCOUNT_ID = '00000000-0000-0000-0000-000000000000';

const storage = new AsyncLocalStorage<{ accountId: string }>();

export const runAsAccount = <T>(accountId: string, work: () => T): T => storage.run({ accountId }, work);

/** The account named by the request or job, if there is one. */
export const contextAccountId = (): string | null => storage.getStore()?.accountId ?? null;

export const currentAccountId = (): string =>
  contextAccountId() ?? (env.authMode === 'accounts' ? NO_ACCOUNT_ID : LOCAL_ACCOUNT_ID);
