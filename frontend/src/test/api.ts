/**
 * A fake backend for component tests: `fetch` is stubbed and answers by path, so the real API client
 * (headers, error envelope, abort) is exercised.
 */

import { vi } from 'vitest';

export interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

type Handler = (call: Call) => unknown;

/** A reply with a status other than 200. */
export const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

export const fail = (status: number, code: string, message = code) =>
  reply(status, { error: { code, message } });

export const position = (current: number | null, furthest: number | null = current) => ({
  storyId: 's1',
  currentChapterOrder: current,
  furthestChapterOrder: furthest,
  lastChapterOrder: furthest,
  currentChapterTitle: current === null ? null : `Chapter ${current}`,
  lastChapterTitle: furthest === null ? null : `Chapter ${furthest}`,
  updatedAt: null,
});

/** Routes are `[pattern, handler]`, the first match on "METHOD /path?query" wins. */
export const mockApi = (routes: [RegExp, Handler][]) => {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const call: Call = {
      method: init.method ?? 'GET',
      path: url,
      headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof init.body === 'string' ? JSON.parse(init.body) as unknown : init.body,
    };
    calls.push(call);
    const route = routes.find(([pattern]) => pattern.test(`${call.method} ${call.path}`));
    const result: unknown = route ? await route[1](call) : fail(404, 'NOT_FOUND', `No route for ${url}`);
    return result instanceof Response ? result.clone() : new Response(JSON.stringify(result));
  }));
  return calls;
};
