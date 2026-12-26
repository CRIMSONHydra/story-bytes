/**
 * Progress endpoint contract (HTTP + validation). The SQL behaviour (ratchet, clamp, lower) is
 * covered against real Postgres in __integration__/progress.int.test.ts.
 */

import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool', () => ({
  pool: { query: vi.fn() },
  checkDatabase: vi.fn(),
  closePool: vi.fn(),
}));

import { createApp } from '../app';
import { pool } from '../db/pool';
import { DEFAULT_USER_ID } from '../services/spoilerScope';

const mockQuery = vi.mocked(pool.query);
const STORY = '123e4567-e89b-12d3-a456-426614174000';
const URL = `/api/stories/${STORY}/progress`;
const UPDATED = '2026-01-02T03:04:05.000Z';
const stored = (current: number | null, furthest: number, title: string | null) => ({
  rows: [{
    current_chapter_order: current, last_chapter_order: furthest, title,
    current_order: current !== null && current > 0 ? current : null,
    current_title: current !== null && current > 0 ? `Chapter ${current}` : null,
    updated_at: new Date(UPDATED),
  }],
}) as never;
/** An existing story with no progress row. */
const unread = { rows: [{ current_chapter_order: null, last_chapter_order: null, updated_at: null }] } as never;

beforeEach(() => mockQuery.mockReset());

describe('GET /api/stories/:storyId/progress', () => {
  it('returns current and furthest separately', async () => {
    mockQuery.mockResolvedValueOnce(stored(3, 12, 'The Trial'));

    const res = await request(createApp()).get(URL);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      storyId: STORY, currentChapterOrder: 3, furthestChapterOrder: 12, currentChapterTitle: 'Chapter 3',
      lastChapterOrder: 12, lastChapterTitle: 'The Trial', updatedAt: UPDATED,
    });
  });

  it('claims no chapter when there is no progress row', async () => {
    mockQuery.mockResolvedValueOnce(unread);

    const res = await request(createApp()).get(URL);

    expect(res.body).toEqual({
      storyId: STORY, currentChapterOrder: null, furthestChapterOrder: null, currentChapterTitle: null,
      lastChapterOrder: null, lastChapterTitle: null, updatedAt: null,
    });
  });

  it('answers 404 for an unknown story', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] } as never);

    const res = await request(createApp()).get(URL);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('keeps a stored -1 ("nothing read") with a null title', async () => {
    mockQuery.mockResolvedValueOnce(stored(-1, -1, null));

    const res = await request(createApp()).get(URL);

    expect(res.body).toMatchObject({ currentChapterOrder: -1, furthestChapterOrder: -1, lastChapterTitle: null });
  });
});

describe('PUT /api/stories/:storyId/progress', () => {
  it.each([
    ['chapterOrder', { chapterOrder: 3 }],
    ['furthestChapterOrder', { furthestChapterOrder: 3 }],
  ])('accepts %s and answers with the stored row', async (_name, body) => {
    mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [] } as never);
    mockQuery.mockResolvedValueOnce(stored(3, 12, 'The Trial'));

    const res = await request(createApp()).put(URL).send(body);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ currentChapterOrder: 3, furthestChapterOrder: 12, lastChapterOrder: 12 });
    expect(mockQuery.mock.calls[0][1]).toEqual([DEFAULT_USER_ID, STORY, 3]);
  });

  it('answers 404 for an unknown story', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] } as never);

    const res = await request(createApp()).put(URL).send({ chapterOrder: 1 });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it.each([
    ['neither field', {}],
    ['both fields', { chapterOrder: 1, furthestChapterOrder: 2 }],
    ['a negative chapterOrder', { chapterOrder: -1 }],
    ['a negative furthestChapterOrder', { furthestChapterOrder: -1 }],
    ['a fraction', { chapterOrder: 1.5 }],
    ['a string', { chapterOrder: '3' }],
    ['null', { furthestChapterOrder: null }],
  ])('rejects %s with 400 and writes nothing', async (_name, body) => {
    const res = await request(createApp()).put(URL).send(body);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
