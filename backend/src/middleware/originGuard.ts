/**
 * Request-origin guards. In local mode the API has no sign-in (and admin routes are open without
 * ADMIN_TOKEN), and in accounts mode the browser sends the session cookie by itself; either way a web
 * page the owner merely visits must not be able to drive it.
 *   - `hostGuard` refuses unknown Host headers, which defeats DNS rebinding.
 *   - `originGuard` refuses cross-site writes. CORS alone does not: a form post needs no preflight.
 *   - `costlyGetGuard` does the same for GETs that spend model tokens (an `<img src>` can fire one).
 * Clients that send neither Origin nor Sec-Fetch-Site (curl, scripts) are unaffected.
 */

import type { Request, RequestHandler } from 'express';

import { env } from '../config/env';
import { ApiError } from './errors';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** `name` or `[v6]`, with an optional port. Anything else is not a Host header a browser sends. */
const HOST_HEADER = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(:\d+)?$/i;

export const hostGuard: RequestHandler = (req, _res, next) => {
  const name = HOST_HEADER.exec(req.headers.host ?? '')?.[1].toLowerCase();
  if (name && env.allowedHosts.includes(name)) return next();
  next(new ApiError(421, 'HOST_NOT_ALLOWED', 'This server does not answer to that host name (see ALLOWED_HOSTS)'));
};

const isSameOrigin = (req: Request, origin: string): boolean => {
  try {
    return new URL(`${req.protocol}://${req.headers.host}`).origin === origin;
  } catch {
    return false;
  }
};

const isCrossSite = (req: Request): boolean => {
  const origin = req.get('origin');
  const site = req.get('sec-fetch-site');
  // Allow-listed first: the dev server on 127.0.0.1 calling localhost is "cross-site" to a browser.
  if (origin && env.corsOrigins.includes(origin)) return false;
  // Set by the browser, never by the page. Covers a TLS proxy that hides the original scheme.
  if (site === 'same-origin') return false;
  if (origin) return !isSameOrigin(req, origin);
  return site === 'cross-site';
};

const refuse = () => new ApiError(403, 'CROSS_SITE_FORBIDDEN', 'Cross-site requests are not allowed');

export const originGuard: RequestHandler = (req, _res, next) => {
  next(!SAFE_METHODS.has(req.method) && isCrossSite(req) ? refuse() : undefined);
};

/** Mount on a GET route whose handler calls the model. */
export const costlyGetGuard: RequestHandler = (req, _res, next) => {
  // An image or navigation from another port of this host is "same-site" and carries no Origin.
  const otherPort = !req.get('origin') && req.get('sec-fetch-site') === 'same-site';
  next(isCrossSite(req) || otherPort ? refuse() : undefined);
};
