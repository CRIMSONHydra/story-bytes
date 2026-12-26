/**
 * Admin authentication (M1, Platform F3).
 *
 * In accounts mode an admin route needs an admin account (403 otherwise) and `ADMIN_TOKEN` plays no
 * part. In local mode: if `ADMIN_TOKEN` is set, every `/api/admin/*` route requires `Authorization: Bearer <token>`,
 * compared in constant time. If it is NOT set (local dev), the guard is a no-op — a boot-time
 * warning (see `env.validateAtBoot`) makes the open state explicit rather than silent.
 */

import { timingSafeEqual } from 'crypto';
import type { Request, RequestHandler } from 'express';

import { env } from '../config/env';
import { forbidden, unauthorized } from './errors';

const safeEqual = (a: string, b: string): boolean => {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  // timingSafeEqual throws on length mismatch; a differing length is already a non-match.
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
};

/** Whether the request passes the admin guard (in local mode, always when no token is configured). */
export const isAdmin = (req: Request): boolean => {
  if (env.authMode === 'accounts') return req.account?.isAdmin === true;
  const expected = env.adminToken;
  if (!expected) return true; // No token configured → open (dev). Boot warning covers the security note.

  const header = req.headers.authorization || '';
  const provided = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  return provided !== '' && safeEqual(provided, expected);
};

export const adminAuth: RequestHandler = (req, _res, next) => {
  if (!isAdmin(req)) {
    next(env.authMode === 'accounts'
      ? forbidden('Administrator account required')
      : unauthorized('Admin token required'));
    return;
  }
  next();
};
