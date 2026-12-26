/**
 * Identity middleware (M4). Resolves the caller's profile from the `x-user-id` header:
 *   - absent    → the default profile: DEFAULT_USER_ID in local mode, else the account's first one
 *   - malformed → 400 (not a UUID)
 *   - unknown   → 404 (no such profile in the caller's library)
 * The resolved id is stored on `req.userId` for user-scoped controllers. In local mode the default
 * short circuits the existence check (it is always seeded), so the common path costs no query.
 */

import { env } from '../config/env';
import { ApiError, asyncHandler, badRequest } from './errors';
import { defaultProfileId, userExists } from '../services/users';
import { DEFAULT_USER_ID } from '../services/spoilerScope';

// Permissive UUID shape (any 8-4-4-4-12 hex), matching Postgres's `uuid` type — NOT Zod's strict
// v4-only `.uuid()`, which rejects the seeded DEFAULT_USER_ID (version/variant nibbles are 0).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Coded so the client can tell a stale profile from any other 404. */
const unknownProfile = () => new ApiError(404, 'UNKNOWN_PROFILE', 'Unknown user profile');

export const identity = asyncHandler(async (req, _res, next) => {
  const raw = req.headers['x-user-id'];
  const header = Array.isArray(raw) ? raw[0] : raw;
  const local = env.authMode === 'local';

  if (!header) {
    const fallback = local ? DEFAULT_USER_ID : await defaultProfileId();
    if (!fallback) throw unknownProfile();
    req.userId = fallback;
    next();
    return;
  }

  if (!UUID_RE.test(header)) throw badRequest('Malformed x-user-id header (must be a UUID)');

  if (!(local && header === DEFAULT_USER_ID) && !(await userExists(header))) {
    throw unknownProfile();
  }

  req.userId = header;
  next();
});
