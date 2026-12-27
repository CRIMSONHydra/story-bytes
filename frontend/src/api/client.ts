/**
 * Shared API client (M4). One place that: prepends API_BASE, attaches the `x-user-id` header from the
 * local profile store (and the admin token when one is stored), JSON-encodes bodies (FormData is sent
 * as is), forwards an AbortSignal, and — critically — parses the
 * backend error envelope so callers get a typed `ApiError` (code + message) instead of a bare
 * `Response`. Replaces scattered raw `fetch` + ad-hoc error handling across the app.
 */

import { API_BASE } from '../config';
import { clearCurrentUser, getCurrentUserId } from './user';
import type { ApiErrorBody } from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

const isErrorBody = (v: unknown): v is ApiErrorBody =>
  typeof v === 'object' && v !== null && 'error' in v &&
  typeof (v as ApiErrorBody).error === 'object' && (v as ApiErrorBody).error !== null &&
  typeof (v as ApiErrorBody).error.code === 'string';

const ADMIN_TOKEN_KEY = 'sb.adminToken';

export const getAdminToken = (): string | null => {
  try {
    return localStorage.getItem(ADMIN_TOKEN_KEY);
  } catch {
    return null;
  }
};

/** null clears it. */
export const setAdminToken = (token: string | null): void => {
  try {
    if (token) localStorage.setItem(ADMIN_TOKEN_KEY, token);
    else localStorage.removeItem(ADMIN_TOKEN_KEY);
  } catch {
    /* best effort */
  }
};

let onUnauthorized: (() => void) | null = null;

/** Told of a 401 from anything but the auth routes, so an ended session can be noticed. */
export const setUnauthorizedHandler = (handler: (() => void) | null): void => {
  onUnauthorized = handler;
};

const send = async <T>(path: string, options: RequestOptions, userId: string | null): Promise<T> => {
  const { method = 'GET', body, signal, headers = {} } = options;
  const isForm = body instanceof FormData;

  const finalHeaders: Record<string, string> = { ...headers };
  if (userId) finalHeaders['x-user-id'] = userId;
  const token = getAdminToken();
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined && !isForm) finalHeaders['Content-Type'] = 'application/json';

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    // The session cookie (accounts mode), including cross-origin from the dev server.
    credentials: 'include',
    signal,
  });

  if (res.status === 401 && !path.startsWith('/api/auth/')) onUnauthorized?.();
  if (res.status === 204) return undefined as T;

  const text = await res.text();
  // Guard against non-JSON bodies (proxy 502 HTML, plain-text errors): surface them as ApiError
  // instead of letting a SyntaxError escape the ApiError contract callers rely on.
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ApiError(
        res.status,
        res.ok ? 'PARSE_ERROR' : 'HTTP_ERROR',
        res.ok ? 'Invalid JSON in response body' : `Request failed with status ${res.status}`,
      );
    }
  }

  if (!res.ok) {
    if (isErrorBody(parsed)) {
      throw new ApiError(res.status, parsed.error.code, parsed.error.message, parsed.error.details);
    }
    throw new ApiError(res.status, 'HTTP_ERROR', `Request failed with status ${res.status}`);
  }

  return parsed as T;
};

/** The server's answer for an `x-user-id` that is not one of the caller's profiles. */
const isUnknownProfile = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 404 && error.message === 'Unknown user profile';

export const apiRequest = async <T>(path: string, options: RequestOptions = {}): Promise<T> => {
  const userId = getCurrentUserId();
  try {
    return await send<T>(path, options, userId);
  } catch (error) {
    if (!userId || !isUnknownProfile(error)) throw error;
    // Another tab may have chosen a different profile meanwhile: this request was not meant for it.
    if (getCurrentUserId() !== userId) throw error;
    // Stale after an account switch.
    clearCurrentUser();
    // Only a read is repeated as the default profile: a write would land on a profile nobody chose.
    if ((options.method ?? 'GET') !== 'GET') throw error;
    return send<T>(path, options, null);
  }
};

export const apiGet = <T>(path: string, signal?: AbortSignal) => apiRequest<T>(path, { signal });
export const apiPost = <T>(path: string, body?: unknown, signal?: AbortSignal) =>
  apiRequest<T>(path, { method: 'POST', body, signal });
export const apiPut = <T>(path: string, body?: unknown, signal?: AbortSignal) =>
  apiRequest<T>(path, { method: 'PUT', body, signal });
export const apiDelete = <T>(path: string, signal?: AbortSignal) =>
  apiRequest<T>(path, { method: 'DELETE', signal });
