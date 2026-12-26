/**
 * Knowledge-graph service tests — focus on the spoiler-safety invariants (plan §2.14):
 *  - foreshadowing selection uses the live window (setup <= N < payoff)
 *  - the reader-facing query NEVER projects the payoff_summary column
 *  - cast / threads / events are all bounded by the chapter boundary
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool', () => ({
  pool: { query: vi.fn() },
  checkDatabase: vi.fn(),
  closePool: vi.fn(),
}));

import { pool } from '../db/pool';
import {
  getForeshadowLinks,
  getLivePayoffSummaries,
} from '../services/graph';
import { getEntityDetail, getMainCast, getSeriesGraph, linkGraph, searchEntities, storyHasGraph } from '../services/seriesGraph';
import { getLastEvent, getOpenThreads, getThreadsWithStatus } from '../services/seriesNarrative';

const mockQuery = vi.mocked(pool.query);

describe('graph service — foreshadowing spoiler safety', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('getForeshadowLinks selects only setup + hint for the live window, never the payoff', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ setup_chapter_order: 6, setup_summary: 'A locked cellar door.', emphasis_hint: 'An odd detail, easy to overlook.' }],
    } as never);

    const links = await getForeshadowLinks('story-1', 12);

    const sql = mockQuery.mock.calls[0][0] as string;
    // The emphasizability window: setup already read, payoff still ahead by a minimum gap.
    expect(sql).toContain('setup_chapter_order <= $2');
    expect(sql).toContain('payoff_chapter_order > $2');
    expect(sql).toContain('payoff_chapter_order - setup_chapter_order >= $4');
    // CRITICAL: the reader-facing projection must never include the payoff column.
    expect(sql).not.toContain('payoff_summary');
    // Significance is used for ordering but not returned (magnitude is gatekept).
    expect(sql).toContain('significance');
    expect(mockQuery.mock.calls[0][1]).toEqual(['story-1', 12, 5, 2]);

    expect(links).toEqual([
      { setupChapter: 6, setupSummary: 'A locked cellar door.', hint: 'An odd detail, easy to overlook.' },
    ]);
    // The returned shape carries no payoff / significance fields.
    expect(Object.keys(links[0]).sort()).toEqual(['hint', 'setupChapter', 'setupSummary']);
  });

  it('getLivePayoffSummaries (server-side only) DOES read payoff_summary for the guard', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ payoff_summary: 'The door hides the lair.' }] } as never);
    const payoffs = await getLivePayoffSummaries('story-1', 12);
    const sql = mockQuery.mock.calls[0][0] as string;
    expect(sql).toContain('payoff_summary');
    expect(sql).toContain('setup_chapter_order <= $2');
    expect(sql).toContain('payoff_chapter_order > $2');
    expect(payoffs).toEqual(['The door hides the lair.']);
  });

  it('getLivePayoffSummaries is not capped: a payoff left out is one the guard cannot catch', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] } as never);
    await getLivePayoffSummaries('story-1', 12);
    expect(mockQuery.mock.calls[0][0]).not.toContain('LIMIT');
    expect(mockQuery.mock.calls[0][1]).toEqual(['story-1', 12, 2]);
  });
});

// --- Series view --------------------------------------------------------------------------------

/** Reading volume 2 at chapter 3, after volume 1. */
const SCOPE = { storyId: 'v2', priorVolumeIds: ['v1'], maxChapterOrder: 3 };

const entityRow = (id: string, story: string, name: string, extra: Record<string, unknown> = {}) => ({
  entity_id: id, story_id: story, volume_number: story === 'v1' ? 1 : 2, entity_type: 'character',
  canonical_name: name, description: null, first_chapter_order: 1, series_root_id: null,
  aliases: [], latest_state: null, ...extra,
});

const edgeRow = (id: string, story: string, source: string, target: string, extra: Record<string, unknown> = {}) => ({
  rel_id: id, story_id: story, volume_number: story === 'v1' ? 1 : 2, source_entity_id: source,
  target_entity_id: target, rel_type: 'ally_of', description: null, since_chapter: 1, until_chapter: null,
  ...extra,
});

/** Answers each query by the table it reads. */
const serve = (tables: Record<string, unknown[]>) => {
  mockQuery.mockImplementation((sql: unknown) => {
    const table = Object.keys(tables).find((t) => String(sql).includes(`FROM ${t} `));
    return Promise.resolve({ rows: table ? tables[table] : [] } as never);
  });
};

const PAUL = [
  entityRow('p1', 'v1', 'Paul Greyrat', { aliases: ['Dad'], latest_state: { chapter: 9, description: 'A knight' } }),
  entityRow('p2', 'v2', 'Paul', { series_root_id: 'p1', description: 'Older now' }),
  entityRow('z', 'v1', 'Zenith'),
];

describe('series view — visibility and collapse', () => {
  beforeEach(() => vi.clearAllMocks());

  it('selects only the current volume up to the boundary and the prior volumes', async () => {
    serve({});
    await getSeriesGraph(SCOPE);
    for (const [sql, params] of mockQuery.mock.calls as unknown as [string, unknown[]][]) {
      expect(sql).toContain('= ANY($2::uuid[]) AND (');
      expect(sql).toContain('<= $3');
      expect(params).toEqual(['v2', ['v1', 'v2'], 3]);
    }
  });

  it('collapses one character into a node named by its latest row, with every seen name', async () => {
    serve({ kg_entities: PAUL, kg_relationships: [edgeRow('r1', 'v1', 'p1', 'z')] });
    const { entities, edges, generatedUpTo } = await getSeriesGraph(SCOPE);
    expect(generatedUpTo).toBe(3);
    expect(entities[0]).toEqual({
      entityId: 'p2', entityType: 'character', name: 'Paul', aliases: ['Dad', 'Paul Greyrat'],
      latestState: 'A knight', firstChapter: 1, volume: 1, degree: 1,
    });
    expect(edges).toEqual([expect.objectContaining({ sourceId: 'p2', targetId: 'z', sinceVolume: 1 })]);
  });

  it('does not merge rows whose root the reader has not seen', async () => {
    serve({
      kg_entities: [
        entityRow('a', 'v1', 'Masked Man', { series_root_id: 'hidden' }),
        entityRow('b', 'v2', 'Paul', { series_root_id: 'hidden' }),
      ],
    });
    expect((await getSeriesGraph(SCOPE)).entities).toHaveLength(2);
  });

  it('keeps one edge for a relationship restated in a later volume, dated from the first', async () => {
    serve({
      kg_entities: PAUL,
      kg_relationships: [
        edgeRow('r2', 'v2', 'p2', 'z', { since_chapter: 2 }),
        edgeRow('r1', 'v1', 'p1', 'z', { since_chapter: 4 }),
      ],
    });
    const { edges } = await getSeriesGraph(SCOPE);
    expect(edges).toEqual([expect.objectContaining({ relId: 'r2', sinceChapter: 4, sinceVolume: 1 })]);
  });

  it('keeps both periods of a relationship that ended and began again, and drops self edges', async () => {
    serve({
      kg_entities: PAUL,
      kg_relationships: [
        edgeRow('r1', 'v1', 'p1', 'z', { until_chapter: 6 }),
        edgeRow('r2', 'v2', 'p2', 'z'),
        edgeRow('self', 'v2', 'p2', 'p1'),
        edgeRow('unmet', 'v2', 'p2', 'nobody'),
      ],
    });
    const { edges } = await getSeriesGraph(SCOPE);
    expect(edges.map((e) => e.relId)).toEqual(['r1', 'r2']);
    expect(edges[0]).toMatchObject({ untilChapter: 6, untilVolume: 1 });
  });

  it('filters by type and searches every seen name', async () => {
    serve({ kg_entities: [...PAUL, entityRow('town', 'v2', 'Roa', { entity_type: 'location' })] });
    expect((await getSeriesGraph(SCOPE, ['location'])).entities.map((e) => e.name)).toEqual(['Roa']);
    expect((await getSeriesGraph(SCOPE, ['nonsense'])).entities).toEqual([]);
    expect((await searchEntities(SCOPE, ' greyrat ')).map((e) => e.entityId)).toEqual(['p2']);
    expect((await searchEntities(SCOPE, undefined, 'location')).map((e) => e.name)).toEqual(['Roa']);
    expect(await searchEntities(SCOPE, 'norn')).toEqual([]);
  });

  it('getEntityDetail returns null for an entity outside the view and asks nothing more', async () => {
    serve({ kg_entities: PAUL });
    expect(await getEntityDetail('later-volume-entity', SCOPE)).toBeNull();
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it('getEntityDetail gathers every row of the character, marking prior-volume facts', async () => {
    const at = { story_id: 'v1', volume_number: 1, chapter_order: 2 };
    serve({
      kg_entities: PAUL,
      kg_entity_states: [{ ...at, description: 'A knight', status: null }],
      kg_event_participants: [
        { ...at, event_id: 'ev', title: 'Duel', event_type: null, role: 'participant' },
        { ...at, event_id: 'ev', title: 'Duel', event_type: null, role: 'participant' },
      ],
      kg_evidence: [{ ...at, quote: 'He laughed.', block_id: null }],
    });
    const detail = await getEntityDetail('p1', SCOPE);
    expect(detail?.entity).toMatchObject({ entityId: 'p2', name: 'Paul', description: 'Older now', volume: 1 });
    expect(detail?.states).toEqual([{ chapter: 2, description: 'A knight', status: null, volume: 1 }]);
    expect(detail?.events).toHaveLength(1);
    expect(detail?.evidence[0]).toMatchObject({ volume: 1, storyId: 'v1' });
    for (const call of mockQuery.mock.calls.slice(2) as unknown as [string, unknown[]][]) {
      expect(call[1][3]).toEqual(['p1', 'p2']);
    }
  });

  it('getMainCast lists characters only', async () => {
    serve({ kg_entities: [...PAUL, entityRow('town', 'v2', 'Roa', { entity_type: 'location' })] });
    expect((await getMainCast(SCOPE)).map((c) => c.name).sort()).toEqual(['Paul', 'Zenith']);
  });

  it('linkGraph matches whole words of seen names and resolves neighbour names', async () => {
    serve({ kg_entities: PAUL, kg_relationships: [edgeRow('r1', 'v1', 'p1', 'z')] });
    const linked = await linkGraph('What did Dad do?', SCOPE);
    expect(linked.entities.map((e) => e.name)).toEqual(['Paul']);
    expect(linked.edges).toEqual([expect.objectContaining({ sourceName: 'Paul', targetName: 'Zenith' })]);
    expect((await linkGraph('Daddy issues', SCOPE)).entities).toEqual([]);
  });

  it('linkGraph keeps the newest relationships when over the limit, and names both ends by id', async () => {
    serve({
      kg_entities: PAUL,
      kg_relationships: [
        edgeRow('old', 'v1', 'p1', 'z', { rel_type: 'met', since_chapter: 1 }),
        edgeRow('new', 'v2', 'p2', 'z', { rel_type: 'married', since_chapter: 2 }),
      ],
    });
    const linked = await linkGraph('What did Dad do?', SCOPE, 6, 1);
    expect(linked.edges.map((e) => e.relType)).toEqual(['married']);
    expect(linked.edges[0].sourceId).toBe(linked.entities[0].entityId);
    expect(linked.edges[0].targetId).toBe('z');
  });

  it('storyHasGraph looks across the visible volumes', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 } as never);
    expect(await storyHasGraph(SCOPE)).toBe(true);
    expect(mockQuery.mock.calls[0][1]).toEqual([['v1', 'v2']]);
  });

  it('propagates the error when the database query rejects', async () => {
    mockQuery.mockRejectedValue(new Error('connection reset'));
    await expect(getSeriesGraph(SCOPE)).rejects.toThrow('connection reset');
  });
});

describe('series view — threads and events', () => {
  beforeEach(() => vi.clearAllMocks());

  const beat = (story: string, name: string, kind: string, chapter: number) => ({
    thread_id: `${story}-${name}`, name, story_id: story, volume_number: story === 'v1' ? 1 : 2,
    beat_kind: kind, chapter_order: chapter, description: `${name} ${kind}`,
  });

  it('joins threads of one name across volumes and orders open ones by recency', async () => {
    serve({
      kg_plot_threads: [
        beat('v2', 'the letter', 'payoff', 1), beat('v1', 'The Letter', 'setup', 5),
        beat('v1', 'The Debt', 'setup', 2), beat('v2', 'The Ring', 'setup', 0),
      ],
    });
    const threads = await getThreadsWithStatus(SCOPE);
    expect(threads.map((t) => [t.name, t.status])).toEqual(
      [['The Debt', 'open'], ['the letter', 'resolved'], ['The Ring', 'open']]);
    expect(threads[1].beats.map((b) => b.volume)).toEqual([1, undefined]);
    expect(await getOpenThreads(SCOPE)).toEqual([
      { name: 'The Ring', latestBeat: 'The Ring setup' }, { name: 'The Debt', latestBeat: 'The Debt setup' },
    ]);
  });

  it('getLastEvent is null without events and marks a prior-volume one', async () => {
    serve({});
    expect(await getLastEvent(SCOPE)).toBeNull();
    serve({ kg_events: [{ story_id: 'v1', volume_number: 1, chapter_order: 7, title: 'Duel', description: null }] });
    expect(await getLastEvent(SCOPE)).toEqual({ chapterOrder: 7, volume: 1, title: 'Duel', description: '' });
  });
});
