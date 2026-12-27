/**
 * M10 retrieval-ladder unit tests: RRF fusion + similarity floor, budgeted context assembly, and
 * query rewrite (intent classification, explicit-mode override, fail-open); plus the retrieval SQL
 * wrappers (tsquery building, vector-search transaction, surfaced errors).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool', () => ({
  pool: { query: vi.fn(), connect: vi.fn() }, checkDatabase: vi.fn(), closePool: vi.fn(),
}));

import { pool } from '../db/pool';
import {
  buildOrTsQuery, findBlocksByKeyword, findRelevantImages, findSimilarBlocks, getImagesFromChapters,
} from '../services/retrieval';

import { reciprocalRankFusion, applyFloor } from '../services/fusion';
import { buildStoryContext, type ContextBlock } from '../services/contextBuilder';
import * as llm from '../services/llm';
import { rewriteQuery } from '../services/rewrite';

describe('reciprocalRankFusion', () => {
  const id = (x: { id: string }) => x.id;

  it('ranks an item appearing high in both lists above single-list items', () => {
    const semantic = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const keyword = [{ id: 'b' }, { id: 'd' }];
    const fused = reciprocalRankFusion([semantic, keyword], id);
    expect(fused[0].item.id).toBe('b'); // rank 2 + rank 1 across the two lists wins
    expect(fused.map((f) => f.item.id).sort()).toEqual(['a', 'b', 'c', 'd']); // deduped union
  });

  it('is deterministic and keeps the first-seen item object', () => {
    const l1 = [{ id: 'x', from: 1 }];
    const l2 = [{ id: 'x', from: 2 }];
    const fused = reciprocalRankFusion([l1, l2], (x) => x.id);
    expect(fused).toHaveLength(1);
    expect(fused[0].item.from).toBe(1);
  });
});

describe('applyFloor', () => {
  it('drops items below the floor', () => {
    const items = [{ s: 0.9 }, { s: 0.2 }, { s: 0.05 }];
    expect(applyFloor(items, (i) => i.s, 0.25)).toEqual([{ s: 0.9 }]);
  });
});

describe('buildStoryContext', () => {
  const block = (id: string, text: string, order = 1): ContextBlock => ({
    block_id: id, chapter_order: order, title: `Ch ${order}`, text_content: text, similarity: 0.5,
  });

  it('labels blocks [S1]..[Sn] in order', () => {
    const { context, used } = buildStoryContext([block('a', 'alpha'), block('b', 'beta')]);
    expect(context).toContain('[S1]');
    expect(context).toContain('[S2]');
    expect(context).toContain('alpha');
    expect(used).toHaveLength(2);
  });

  it('stops adding blocks once the char budget is exceeded', () => {
    const blocks = [block('a', 'x'.repeat(100)), block('b', 'y'.repeat(100)), block('c', 'z'.repeat(100))];
    const { used } = buildStoryContext(blocks, { maxChars: 250 });
    expect(used).toHaveLength(2); // a(100)+b(100)=200 ≤ 250; c would push to 300 → dropped
    expect(used.map((b) => b.block_id)).toEqual(['a', 'b']);
  });

  it('always includes at least the top block even if it alone exceeds the budget', () => {
    const { used } = buildStoryContext([block('a', 'x'.repeat(9000))], { maxChars: 100 });
    expect(used).toHaveLength(1);
  });
});

describe('rewriteQuery', () => {
  afterEach(() => vi.restoreAllMocks());

  it('parses a valid plan from the model', async () => {
    vi.spyOn(llm, 'generateJson').mockResolvedValueOnce({
      standaloneQuery: 'Who is Roxy?', subQueries: ['Roxy background'], entityMentions: ['Roxy'], intent: 'recall',
    });
    const plan = await rewriteQuery('who is she?', [{ role: 'user', content: 'Tell me about Roxy' }]);
    expect(plan.standaloneQuery).toBe('Who is Roxy?');
    expect(plan.entityMentions).toEqual(['Roxy']);
    expect(plan.intent).toBe('recall');
  });

  it('fails open to the raw query + recall intent when the model returns null', async () => {
    vi.spyOn(llm, 'generateJson').mockResolvedValueOnce(null);
    const plan = await rewriteQuery('what happens?');
    expect(plan).toEqual({ standaloneQuery: 'what happens?', subQueries: [], entityMentions: [], intent: 'recall' });
  });

  it('an explicit non-recall mode overrides the model intent', async () => {
    vi.spyOn(llm, 'generateJson').mockResolvedValueOnce({
      standaloneQuery: 'q', subQueries: [], entityMentions: [], intent: 'recall',
    });
    const plan = await rewriteQuery('q', [], 'theory');
    expect(plan.intent).toBe('theory');
  });

  it('fails open when generateJson throws', async () => {
    vi.spyOn(llm, 'generateJson').mockRejectedValueOnce(new Error('model down'));
    const plan = await rewriteQuery('q');
    expect(plan.intent).toBe('recall');
    expect(plan.standaloneQuery).toBe('q');
  });
});

describe('buildOrTsQuery', () => {
  it('ORs the words of every term, lowercased and deduplicated', () => {
    expect(buildOrTsQuery(['Paul Greyrat', "Ruijerd's", 'PAUL'])).toBe("'paul' | 'greyrat' | 'ruijerd'");
  });

  it('strips tsquery syntax and quotes', () => {
    expect(buildOrTsQuery(["a'); DROP & | ! ( ) :* <-> \\x"])).toBe("'drop'");
  });

  it('keeps digits and non-Latin words', () => {
    expect(buildOrTsQuery(['Vol 2', 'Éris ルディ'])).toBe("'vol' | '2' | 'éris' | 'ルディ'");
  });

  it('is empty when there is nothing to search for', () => {
    expect(buildOrTsQuery([])).toBe('');
    expect(buildOrTsQuery(['', '?!', 's'])).toBe('');
  });
});

describe('retrieval queries', () => {
  const clientQuery = vi.fn();
  const release = vi.fn();
  const scope = { storyId: 's', priorVolumeIds: [], maxChapterOrder: 1, boundaryKey: 'k' };
  const statements = () => clientQuery.mock.calls.map(([sql]) => String(sql).trim());

  beforeEach(() => {
    clientQuery.mockReset().mockResolvedValue({ rows: [] });
    release.mockReset();
    vi.mocked(pool.connect).mockReset().mockResolvedValue({ query: clientQuery, release } as never);
    vi.mocked(pool.query).mockReset().mockResolvedValue({ rows: [] } as never);
  });

  it.each([
    ['findSimilarBlocks', () => findSimilarBlocks([0.1], 's', 1)],
    ['findRelevantImages', () => findRelevantImages([0.1], scope)],
  ])('%s runs inside a transaction with the HNSW settings', async (_name, run) => {
    await run();
    const sql = statements();
    expect(sql.slice(0, 3)).toEqual([
      'BEGIN', "SET LOCAL hnsw.iterative_scan = 'relaxed_order'", 'SET LOCAL hnsw.ef_search = 100',
    ]);
    expect(sql).toHaveLength(5);
    expect(sql[4]).toBe('COMMIT');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('rolls back, releases and rethrows when a vector query fails', async () => {
    clientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('<=>')) throw new Error('db down');
      return { rows: [] };
    });
    await expect(findSimilarBlocks([0.1], 's', 1)).rejects.toThrow('db down');
    expect(statements().at(-1)).toBe('ROLLBACK');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('discards the client and keeps the original error when ROLLBACK fails too', async () => {
    clientQuery.mockImplementation(async (sql: string) => {
      if (sql === 'ROLLBACK') throw new Error('rollback failed');
      if (sql.includes('<=>')) throw new Error('db down');
      return { rows: [] };
    });
    await expect(findSimilarBlocks([0.1], 's', 1)).rejects.toThrow('db down');
    expect(release).toHaveBeenCalledWith(true);
  });

  it('keyword and chapter-image queries throw instead of returning []', async () => {
    vi.mocked(pool.query).mockRejectedValue(new Error('db down') as never);
    await expect(findBlocksByKeyword('Aria', 's', 1)).rejects.toThrow('db down');
    await expect(getImagesFromChapters([{ storyId: 's', chapterOrder: 1 }], { storyId: 's', priorVolumeIds: [], maxChapterOrder: 1 })).rejects.toThrow('db down');
  });

  it('keyword search does not query for an empty tsquery', async () => {
    await expect(findBlocksByKeyword('?!', 's', 1)).resolves.toEqual([]);
    expect(pool.query).not.toHaveBeenCalled();
  });
});
