/** GET /recap's `upToChapter`: empty means "not chosen", and only plain digits are a chapter. */

import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool', () => ({ pool: { query: vi.fn() }, checkDatabase: vi.fn(), closePool: vi.fn() }));
vi.mock('../services/recap', () => ({ buildRecap: vi.fn().mockResolvedValue({}) }));
vi.mock('../services/spoilerScope', async (actual) => ({
  ...(await actual<typeof import('../services/spoilerScope')>()),
  resolveSpoilerScope: vi.fn().mockResolvedValue({}),
}));
vi.mock('../middleware/storyAccess', () => ({ registerStoryAccess: vi.fn(), assertStoryAccess: vi.fn() }));

import { createApp } from '../app';
import { resolveSpoilerScope } from '../services/spoilerScope';

const STORY = '123e4567-e89b-12d3-a456-426614174000';
const recap = (query: string) => request(createApp()).get(`/api/stories/${STORY}/recap${query}`);
const boundaryUsed = () => vi.mocked(resolveSpoilerScope).mock.calls[0]?.[1];

describe('recap boundary', () => {
  beforeEach(() => vi.mocked(resolveSpoilerScope).mockClear());

  it.each(['', '?upToChapter=', '?upToChapter=%20'])('%j leaves the boundary to reading progress', async (query) => {
    await recap(query).expect(200);
    expect(boundaryUsed()).toBeUndefined();
  });

  it.each([['0', 0], ['7', 7]])('reads %s as chapter %d', async (value, expected) => {
    await recap(`?upToChapter=${value}`).expect(200);
    expect(boundaryUsed()).toBe(expected);
  });

  it.each(['0x10', '1e2', '-1', '1.5', 'ten'])('rejects %j', async (value) => {
    await recap(`?upToChapter=${value}`).expect(400);
    expect(resolveSpoilerScope).not.toHaveBeenCalled();
  });
});
