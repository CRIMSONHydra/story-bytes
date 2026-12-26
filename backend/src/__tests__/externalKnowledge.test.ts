/**
 * External-knowledge retrieval (M18): the query must DEFAULT-DENY — only chunks with a concrete
 * max_chapter_order ≤ boundary are eligible; NULL (unclassified) chunks are never returned.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const clientQuery = vi.hoisted(() => vi.fn());
vi.mock('../db/pool', () => ({
  pool: { connect: vi.fn(async () => ({ query: clientQuery, release: vi.fn() })) },
  checkDatabase: vi.fn(),
  closePool: vi.fn(),
}));

import { findSimilarExternalKnowledge } from '../services/retrieval';

describe('findSimilarExternalKnowledge', () => {
  beforeEach(() => clientQuery.mockReset().mockResolvedValue({ rows: [] }));

  it('filters by NOT NULL max_chapter_order <= boundary (default-deny) and passes the boundary', async () => {
    await findSimilarExternalKnowledge([0.1, 0.2], 'story-1', 7);
    const [sql, params] = clientQuery.mock.calls.find(([text]) => String(text).includes('<=>'))!;
    expect(String(sql)).toContain('ek.max_chapter_order IS NOT NULL');
    expect(String(sql)).toContain('ek.max_chapter_order <= $3');
    // The model tag is parameterized ($5), never string-interpolated into the SQL.
    expect(String(sql)).toContain('ke.model = $5');
    expect(params).toEqual(['[0.1,0.2]', 'story-1', 7, 3, expect.any(String)]);
  });

  it('throws when the DB errors', async () => {
    clientQuery.mockRejectedValueOnce(new Error('db down'));
    await expect(findSimilarExternalKnowledge([0.1], 'story-1', 5)).rejects.toThrow('db down');
  });
});
