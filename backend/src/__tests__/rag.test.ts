/**
 * RAG service tests.
 * Verifies the retrieval-augmented generation pipeline works correctly,
 * including spoiler filtering, external knowledge integration, and response shape.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Hermetic: mock the DB pool so any db/graph function NOT explicitly spied below (e.g.
// getImagesFromChapters, getForeshadowLinks) returns empty instead of attempting a real
// connection. Without this the suite silently passes on swallowed ECONNREFUSED errors in CI.
vi.mock('../db/pool', () => ({
  pool: {
    // Every story has 100 chapters, so requested boundaries survive the clamp.
    query: vi.fn(async (sql: string) => ({ rows: sql.includes('MAX(chapter_order)') ? [{ max: 100 }] : [] })),
    connect: vi.fn().mockResolvedValue({ query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() }),
  },
  checkDatabase: vi.fn(),
  closePool: vi.fn(),
}));

import * as llm from '../services/llm';
import * as db from '../services/db';
import * as retrieval from '../services/retrieval';
import * as search from '../services/search';
import * as spoilerScope from '../services/spoilerScope';
import * as guard from '../services/answerGuard';
import * as graph from '../services/graph';
import * as summaries from '../services/summaryService';
import { answerQuery } from '../services/rag';

// Shared mock setup for hybrid search + series lookup
const mockDefaults = () => {
  vi.spyOn(retrieval, 'findBlocksByKeyword').mockResolvedValueOnce([]);
  vi.spyOn(retrieval, 'findRelevantImages').mockResolvedValueOnce([]);
  vi.spyOn(db, 'getStoriesInSeries').mockResolvedValueOnce([
    { story_id: 'story-1', title: 'Test Story Vol. 1' },
  ]);
};

describe('RAG answerQuery', () => {
  beforeEach(() => {
    // M10: answerQuery now calls generateJson (via rewriteQuery) for query understanding. Default it
    // to null so rewriteQuery fail-opens to the raw query + 'recall' intent (matching the pre-M10
    // behavior for these tests); individual tests override it where intent matters.
    vi.spyOn(llm, 'generateJson').mockResolvedValue(null);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('generates embedding and searches for similar blocks', async () => {
    const fakeEmbedding = Array(768).fill(0.1);
    vi.spyOn(llm, 'generateEmbedding').mockResolvedValueOnce(fakeEmbedding);
    vi.spyOn(retrieval, 'findSimilarBlocks').mockResolvedValueOnce([
      {
        block_id: 'b1',
        text_content: 'Rudeus began his new life.',
        similarity: 0.85,
        chapter_order: 1,
        title: 'Prologue',
      },
    ]);
    mockDefaults();
    vi.spyOn(llm, 'getModel').mockReturnValueOnce({
      generateContent: async () => ({
        response: { text: () => 'Rudeus is the main character.' },
      }),
    });

    const result = await answerQuery('Who is Rudeus?', 'story-1', 3);

    expect(llm.generateEmbedding).toHaveBeenCalledWith('Who is Rudeus?', 'query');
    expect(retrieval.findSimilarBlocks).toHaveBeenCalled();
    expect(result.answer).toBe('Rudeus is the main character.');
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0].blockId).toBe('b1');
    expect(result.images).toHaveLength(0);
  });

  it('respects spoiler boundary by passing currentChapter to search', async () => {
    const fakeEmbedding = Array(768).fill(0.1);
    vi.spyOn(llm, 'generateEmbedding').mockResolvedValueOnce(fakeEmbedding);
    vi.spyOn(retrieval, 'findSimilarBlocks').mockResolvedValueOnce([]);
    mockDefaults();
    vi.spyOn(llm, 'getModel').mockReturnValueOnce({
      generateContent: async () => ({
        response: { text: () => "I don't have enough information." },
      }),
    });

    await answerQuery('What happens in chapter 10?', 'story-1', 5);

    // Verify findSimilarBlocks was called with storyId and currentChapter
    expect(retrieval.findSimilarBlocks).toHaveBeenCalledWith(
      fakeEmbedding, 'story-1', 5, 5, undefined
    );
  });

  it('theory mode uses classified external knowledge and does NOT live-web-search (spoiler-safe interim)', async () => {
    const fakeEmbedding = Array(768).fill(0.1);
    vi.spyOn(llm, 'generateEmbedding').mockResolvedValueOnce(fakeEmbedding);
    vi.spyOn(retrieval, 'findSimilarBlocks').mockResolvedValueOnce([]);
    mockDefaults();
    const knownFacts = vi.spyOn(retrieval, 'findSimilarExternalKnowledge').mockResolvedValueOnce([
      { knowledge_id: 'k1', content: 'A fan-submitted theory (classified safe).',
        source_url: 'https://reddit.com/r/test', knowledge_type: 'theory', similarity: 0.8 },
    ]);
    const webSearch = vi.spyOn(search, 'searchWeb');
    vi.spyOn(llm, 'getModel').mockReturnValueOnce({
      generateContent: async () => ({
        response: { text: () => 'According to the available theories...' },
      }),
    });

    const result = await answerQuery('What are the theories about the mana disaster?', 'story-1', 5, 'theory');

    // Classified external knowledge IS consulted; raw live web search is NOT invoked (leak vector removed).
    expect(knownFacts).toHaveBeenCalled();
    expect(webSearch).not.toHaveBeenCalled();
    expect(result.answer).toContain('theories');
  });

  it('rethrows on hard pipeline failure so the controller can return 502', async () => {
    vi.spyOn(llm, 'generateEmbedding').mockRejectedValueOnce(new Error('API down'));
    // No longer masks the outage as a 200 apology — the failure propagates (M9 / §3.4).
    await expect(answerQuery('test query', 'story-1')).rejects.toThrow('API down');
  });

  it('returns images when available from Phase 3', async () => {
    const fakeEmbedding = Array(768).fill(0.1);
    vi.spyOn(llm, 'generateEmbedding').mockResolvedValueOnce(fakeEmbedding);
    vi.spyOn(retrieval, 'findSimilarBlocks').mockResolvedValueOnce([]);
    vi.spyOn(retrieval, 'findBlocksByKeyword').mockResolvedValueOnce([]);
    vi.spyOn(db, 'getStoriesInSeries').mockResolvedValueOnce([
      { story_id: 'story-1', title: 'Test Story Vol. 1' },
    ]);
    vi.spyOn(retrieval, 'findRelevantImages').mockResolvedValueOnce([
      {
        asset_id: 'a1',
        href: 'images/scene.jpg',
        visual_description: 'A sword training scene',
        enriched_metadata: { characters: ['Eris'] },
        similarity: 0.9,
        chapter_order: 2,
      },
    ]);
    vi.spyOn(llm, 'getModel').mockReturnValueOnce({
      generateContent: async () => ({
        response: { text: () => 'Here is the training scene.' },
      }),
    });

    const result = await answerQuery('Show me training scenes', 'story-1', 5);

    expect(result.images).toHaveLength(1);
    expect(result.images[0].assetId).toBe('a1');
    expect(result.images[0].description).toBe('A sword training scene');
  });

  it('uses foreshadowing mode when the rewrite classifies the intent', async () => {
    const fakeEmbedding = Array(768).fill(0.1);
    // The query-understanding step classifies this as foreshadowing (replaces the old substring hack).
    vi.mocked(llm.generateJson).mockResolvedValueOnce({
      standaloneQuery: 'What does the letter hint at?', subQueries: [], entityMentions: [], intent: 'foreshadowing',
    });
    vi.spyOn(llm, 'generateEmbedding').mockResolvedValueOnce(fakeEmbedding);
    vi.spyOn(retrieval, 'findSimilarBlocks').mockResolvedValueOnce([
      {
        block_id: 'b2',
        text_content: 'The strange letter hinted at something.',
        similarity: 0.8,
        chapter_order: 3,
        title: 'Chapter 3',
      },
    ]);
    mockDefaults();

    const generateContent = vi.fn().mockResolvedValueOnce({
      response: { text: () => 'This could be setting up a major revelation...' },
    });
    vi.spyOn(llm, 'getModel').mockReturnValueOnce({ generateContent });

    const result = await answerQuery('What does the letter hint at?', 'story-1', 5);

    const promptArg = generateContent.mock.calls[0][0] as string;
    expect(promptArg).toContain('foreshadowing');
    expect(result.answer).toContain('setting up');
  });

  it('passes resolved prior volume IDs (volume_number order) for cross-volume search', async () => {
    const fakeEmbedding = Array(768).fill(0.1);
    vi.spyOn(llm, 'generateEmbedding').mockResolvedValueOnce(fakeEmbedding);
    // The boundary + prior volumes now come from resolveSpoilerScope (volume_number ordered),
    // not the old title-sorted getStoriesInSeries.
    vi.spyOn(spoilerScope, 'resolveSpoilerScope').mockResolvedValueOnce({
      storyId: 'story-2', priorVolumeIds: ['story-1'], maxChapterOrder: 3,
      boundaryKey: 'story:story-2:ch:3',
    });
    vi.spyOn(retrieval, 'findSimilarBlocks').mockResolvedValueOnce([]);
    vi.spyOn(retrieval, 'findBlocksByKeyword').mockResolvedValueOnce([]);
    vi.spyOn(retrieval, 'findRelevantImages').mockResolvedValueOnce([]);
    vi.spyOn(llm, 'getModel').mockReturnValueOnce({
      generateContent: async () => ({
        response: { text: () => 'Answer with cross-volume context.' },
      }),
    });

    await answerQuery('Who is Rudeus?', 'story-2', 3);

    expect(retrieval.findSimilarBlocks).toHaveBeenCalledWith(
      fakeEmbedding, 'story-2', 3, 5, ['story-1']
    );
  });

  it('defaults to a spoiler-safe boundary (-1) when currentChapter is omitted and no progress', async () => {
    const fakeEmbedding = Array(768).fill(0.1);
    vi.spyOn(llm, 'generateEmbedding').mockResolvedValueOnce(fakeEmbedding);
    // No requestedChapter and mocked reading_progress is empty -> resolveSpoilerScope yields -1.
    vi.spyOn(retrieval, 'findSimilarBlocks').mockResolvedValueOnce([]);
    mockDefaults();
    vi.spyOn(llm, 'getModel').mockReturnValueOnce({
      generateContent: async () => ({ response: { text: () => 'Not enough information.' } }),
    });

    await answerQuery('What happens next?', 'story-1');  // currentChapter omitted

    // Boundary resolves to -1 (nothing visible), not undefined/"everything".
    expect(retrieval.findSimilarBlocks).toHaveBeenCalledWith(fakeEmbedding, 'story-1', -1, 5, undefined);
  });
});

describe('RAG retrieval failures', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['findSimilarBlocks', 'findBlocksByKeyword', 'findRelevantImages'] as const)(
    'propagates a %s failure instead of answering without it',
    async (name) => {
      vi.spyOn(llm, 'generateJson').mockResolvedValue(null);
      vi.spyOn(llm, 'generateEmbedding').mockResolvedValueOnce([0.1]);
      vi.spyOn(retrieval, name).mockRejectedValueOnce(new Error('db down'));
      await expect(answerQuery('Who is Aria?', 'story-1', 3)).rejects.toThrow('db down');
    },
  );
});

describe('RAG answer guards', () => {
  const FALLBACK = /risk|spoil/i;
  const reply = (text: string) => vi.spyOn(llm, 'getModel').mockReturnValue({
    generateContent: async () => ({ response: { text: () => text } }),
  });

  beforeEach(() => {
    vi.spyOn(llm, 'generateJson').mockResolvedValue(null);
    vi.spyOn(llm, 'generateEmbedding').mockResolvedValue([0.1]);
    vi.spyOn(retrieval, 'findSimilarBlocks').mockResolvedValue([]);
    vi.spyOn(retrieval, 'findBlocksByKeyword').mockResolvedValue([]);
    vi.spyOn(retrieval, 'findRelevantImages').mockResolvedValue([]);
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(['recall', 'theory', 'foreshadowing'] as const)(
    'replaces a %s answer that names a future entity',
    async (mode) => {
      reply('Zed is the traitor.');
      const check = vi.spyOn(guard, 'checkFutureEntityMentions').mockResolvedValueOnce(true);
      const result = await answerQuery('Who is Zed?', 'story-1', 3, mode);
      expect(check).toHaveBeenCalledWith('Zed is the traitor.', 'story-1', 3);
      expect(result.answer).toMatch(FALLBACK);
      expect(result.answer).not.toContain('Zed');
      expect(result.confidence).toBe('low');
    },
  );

  it('fails closed when the payoff lookup throws, even with no seeds in the prompt', async () => {
    reply('Raw unguarded answer');
    vi.spyOn(graph, 'getForeshadowLinks').mockRejectedValueOnce(new Error('seeds down'));
    vi.spyOn(graph, 'getLivePayoffSummaries').mockRejectedValueOnce(new Error('db down'));
    const result = await answerQuery('Any hints?', 'story-1', 3, 'foreshadowing');
    expect(result.answer).toMatch(FALLBACK);
    expect(result.answer).not.toContain('Raw unguarded');
  });

  it('fails closed when the payoff guard throws', async () => {
    reply('Raw unguarded answer');
    vi.spyOn(graph, 'getLivePayoffSummaries').mockResolvedValueOnce(['secret']);
    vi.spyOn(guard, 'checkPayoffLeak').mockRejectedValueOnce(new Error('boom'));
    const result = await answerQuery('Any hints?', 'story-1', 3, 'foreshadowing');
    expect(result.answer).not.toContain('Raw unguarded');
  });

  it('generates the chat answer on the main tier', async () => {
    const generateContent = vi.fn().mockResolvedValue({ response: { text: () => 'ok' } });
    vi.spyOn(llm, 'getModel').mockReturnValue({ generateContent });
    await answerQuery('Who?', 'story-1', 3);
    expect(generateContent.mock.calls[0][1]).toMatchObject({ tier: 'main' });
  });

  it('summarizes a standalone story that belongs to no series', async () => {
    vi.spyOn(llm, 'generateJson').mockResolvedValue({ standaloneQuery: 'recap', intent: 'summary' });
    vi.spyOn(db, 'getStoriesInSeries').mockResolvedValueOnce([]);
    const summarize = vi.spyOn(summaries, 'summarizeStory').mockResolvedValueOnce('So far, so good.');
    const result = await answerQuery('recap', 'story-1', 3);
    expect(summarize).toHaveBeenCalledWith('story-1', 3);
    expect(result.answer).toBe('So far, so good.');
  });
});
