/**
 * API client tests (M4): x-user-id header injection, JSON encode/decode, error-envelope → ApiError,
 * 204 handling, and AbortSignal passthrough.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiRequest, apiGet, ApiError, apiPut } from './client';
import { getCurrentUserId, setCurrentUserId } from './user';

const mockFetch = (status: number, body: unknown, ok = status < 400) => {
  const fn = vi.fn().mockResolvedValue({
    ok,
    status,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  });
  vi.stubGlobal('fetch', fn);
  return fn;
};

describe('apiRequest', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('does not send x-user-id when no profile is stored', async () => {
    const fn = mockFetch(200, { ok: true });
    await apiGet('/api/stories');
    const headers = fn.mock.calls[0][1].headers as Record<string, string>;
    expect(headers['x-user-id']).toBeUndefined();
  });

  it('sends the session cookie, also to an API on another origin', async () => {
    const fn = mockFetch(200, { ok: true });
    await apiGet('/api/stories');
    expect(fn.mock.calls[0][1].credentials).toBe('include');
  });

  it('injects the stored profile id as x-user-id', async () => {
    setCurrentUserId('123e4567-e89b-12d3-a456-426614174000');
    const fn = mockFetch(200, { ok: true });
    await apiGet('/api/stories');
    const headers = fn.mock.calls[0][1].headers as Record<string, string>;
    expect(headers['x-user-id']).toBe('123e4567-e89b-12d3-a456-426614174000');
  });

  it('JSON-encodes the body and sets Content-Type on writes', async () => {
    const fn = mockFetch(201, { userId: 'x' });
    await apiRequest('/api/users', { method: 'POST', body: { displayName: 'Bob' } });
    const init = fn.mock.calls[0][1];
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.body).toBe(JSON.stringify({ displayName: 'Bob' }));
  });

  it('parses the error envelope into a typed ApiError', async () => {
    mockFetch(404, { error: { code: 'NOT_FOUND', message: 'User not found' } }, false);
    await expect(apiGet('/api/users/x')).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      code: 'NOT_FOUND',
      message: 'User not found',
    });
  });

  it('falls back to HTTP_ERROR when the body is not an envelope', async () => {
    mockFetch(500, 'plain text boom', false);
    const err = await apiGet('/api/x').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('HTTP_ERROR');
  });

  it('wraps a non-JSON error body (e.g. proxy HTML) as ApiError, not a SyntaxError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false, status: 502, text: async () => '<html>502 Bad Gateway</html>',
    }));
    const err = await apiGet('/api/x').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('HTTP_ERROR');
    expect(err.status).toBe(502);
  });

  it('wraps a non-JSON 200 body as a PARSE_ERROR ApiError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => 'not json' }));
    const err = await apiGet('/api/x').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('PARSE_ERROR');
  });

  it('returns undefined for 204 No Content', async () => {
    mockFetch(204, undefined);
    await expect(apiRequest('/api/users/x', { method: 'DELETE' })).resolves.toBeUndefined();
  });

  it('passes the AbortSignal through to fetch', async () => {
    const fn = mockFetch(200, {});
    const controller = new AbortController();
    await apiGet('/api/stories', controller.signal);
    expect(fn.mock.calls[0][1].signal).toBe(controller.signal);
  });
});

describe('apiRequest admin token, uploads and stale profiles', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  const STALE = '123e4567-e89b-12d3-a456-426614174000';

  it('sends the admin token only when one is stored', async () => {
    const fn = mockFetch(200, {});
    await apiGet('/api/admin/stories');
    expect(fn.mock.calls[0][1].headers.Authorization).toBeUndefined();
    localStorage.setItem('sb.adminToken', 'secret');
    await apiGet('/api/admin/stories');
    expect(fn.mock.calls[1][1].headers.Authorization).toBe('Bearer secret');
  });

  it('passes FormData through untouched, without a JSON content type', async () => {
    const fn = mockFetch(202, { jobId: 'j' });
    const form = new FormData();
    await apiRequest('/api/admin/ingest', { method: 'POST', body: form });
    expect(fn.mock.calls[0][1].body).toBe(form);
    expect(fn.mock.calls[0][1].headers['Content-Type']).toBeUndefined();
  });

  it('forgets a profile the server does not know and retries once without it', async () => {
    setCurrentUserId(STALE);
    const unknown = JSON.stringify({ error: { code: 'UNKNOWN_PROFILE', message: 'Unknown user profile' } });
    const fn = vi.fn()
      .mockResolvedValueOnce(new Response(unknown, { status: 404 }))
      .mockResolvedValueOnce(new Response('{"ok":true}'));
    vi.stubGlobal('fetch', fn);
    await expect(apiGet('/api/stories')).resolves.toEqual({ ok: true });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn.mock.calls[1][1].headers['x-user-id']).toBeUndefined();
    expect(getCurrentUserId()).toBeNull();
  });

  it('retries only once', async () => {
    setCurrentUserId(STALE);
    const fn = mockFetch(404, { error: { code: 'UNKNOWN_PROFILE', message: 'Unknown user profile' } });
    await expect(apiGet('/api/stories')).rejects.toMatchObject({ status: 404 });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('keeps the profile on any other 404', async () => {
    setCurrentUserId(STALE);
    const fn = mockFetch(404, { error: { code: 'NOT_FOUND', message: 'Story not found' } });
    await expect(apiGet('/api/stories/x')).rejects.toMatchObject({ status: 404 });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(getCurrentUserId()).toBe(STALE);
  });

  it('does not repeat a write as the default profile', async () => {
    setCurrentUserId(STALE);
    const fn = mockFetch(404, { error: { code: 'UNKNOWN_PROFILE', message: 'Unknown user profile' } });
    await expect(apiPut('/api/stories/s/progress', { chapterOrder: 1 })).rejects.toMatchObject({ status: 404 });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(getCurrentUserId()).toBeNull();
  });

  it('does not repeat a request once another profile has been chosen', async () => {
    setCurrentUserId(STALE);
    const fn = vi.fn(async () => {
      setCurrentUserId('other');
      return new Response(JSON.stringify({ error: { code: 'UNKNOWN_PROFILE', message: 'Unknown user profile' } }),
        { status: 404 });
    });
    vi.stubGlobal('fetch', fn);
    await expect(apiGet('/api/stories')).rejects.toMatchObject({ status: 404 });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(getCurrentUserId()).toBe('other');
  });
});
