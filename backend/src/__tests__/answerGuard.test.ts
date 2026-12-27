/**
 * Answer-guard payoff-leak tests (plan §2.14.4) — the runtime backstop for the foreshadowing path.
 * Verifies it defers to the model verdict when parseable, and FAILS CLOSED otherwise.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/llm', () => ({
  generateJson: vi.fn(),
}));
vi.mock('../db/pool', () => ({ pool: { query: vi.fn() } }));

import * as llm from '../services/llm';
import { pool } from '../db/pool';
import { logger } from '../services/logger';
import { checkFutureEntityMentions, checkPayoffLeak } from '../services/answerGuard';

const query = vi.mocked(pool.query as (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>);

const mockGen = vi.mocked(llm.generateJson);

describe('answerGuard.checkPayoffLeak', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns false (nothing to leak) when there are no payoff summaries', async () => {
    const leaked = await checkPayoffLeak('some answer', []);
    expect(leaked).toBe(false);
    expect(mockGen).not.toHaveBeenCalled();
  });

  it('returns false for empty text', async () => {
    expect(await checkPayoffLeak('', ['a payoff'])).toBe(false);
  });

  it('reports a leak when the model says so', async () => {
    mockGen.mockResolvedValueOnce({ leaks: true, reason: 'reveals the death' });
    expect(await checkPayoffLeak('X dies at the end', ['X dies'])).toBe(true);
  });

  it('reports safe when the model says no leak', async () => {
    mockGen.mockResolvedValueOnce({ leaks: false });
    expect(await checkPayoffLeak('An odd detail worth noting.', ['X is the villain'])).toBe(false);
  });

  it('fails CLOSED (treats as leak) when the model output is unparseable', async () => {
    mockGen.mockResolvedValueOnce(null);
    expect(await checkPayoffLeak('anything', ['secret'])).toBe(true);
  });

  it('fails CLOSED when the model output lacks a boolean leaks field', async () => {
    mockGen.mockResolvedValueOnce({ verdict: 'maybe' } as never);
    expect(await checkPayoffLeak('anything', ['secret'])).toBe(true);
  });

  it('fails CLOSED when the model call throws', async () => {
    mockGen.mockRejectedValueOnce(new Error('network'));
    expect(await checkPayoffLeak('anything', ['secret'])).toBe(true);
  });
});

describe('answerGuard.checkPayoffLeak tier', () => {
  it('judges on the lite tier', async () => {
    mockGen.mockResolvedValueOnce({ leaks: false });
    await checkPayoffLeak('text', ['payoff']);
    expect(mockGen.mock.calls.at(-1)?.[1]).toMatchObject({ tier: 'lite' });
  });
});

interface Row {
  entity_id: string; story_id: string; canonical_name: string; first_chapter_order: number;
  alias: string | null; alias_order: number | null;
}

const row = (
  id: string, name: string, first: number, alias: string | null = null, aliasOrder: number | null = null,
  storyId = 'story-2',
): Row => ({
  entity_id: id, story_id: storyId, canonical_name: name, first_chapter_order: first, alias, alias_order: aliasOrder,
});

describe('answerGuard.checkFutureEntityMentions', () => {
  afterEach(() => query.mockReset());

  /** `story-2` is the current volume (number 2); `prior` are numbered 1, `later` 3, `unnumbered` NULL. */
  const world = (
    rows: Row[], prior: string[] = [], later: string[] = [], unnumbered: string[] = [], readNames: string[] = [],
  ) => {
    const volume = (volume_number: number | null) => (story_id: string) => ({
      story_id, title: story_id, volume_number,
    });
    const volumes = [
      ...prior.map(volume(1)), volume(2)('story-2'), ...later.map(volume(3)), ...unnumbered.map(volume(null)),
    ];
    query.mockImplementation(async (sql) => {
      if (sql.includes('chapter_blocks')) return { rows: readNames.map((name) => ({ name })) };
      return { rows: sql.includes('kg_entities') ? rows : volumes };
    });
  };
  const callFor = (table: string) => query.mock.calls.find(([sql]) => sql.includes(table));
  const check = (answer: string, boundary = 3) => checkFutureEntityMentions(answer, 'story-2', boundary);

  it('flags a future-only entity by name or alias', async () => {
    world([row('e1', 'Ruijerd', 9, 'Dead End', 9)]);
    expect(await check('Then Ruijerd appears.')).toBe(true);
    expect(await check('The legend of Dead End.')).toBe(true);
    expect(await check('Nothing of note.')).toBe(false);
  });

  it('flags a future alias of a visible entity (identity reveal)', async () => {
    world([row('e1', 'Masked Man', 1, 'Aldric', 9), row('e1', 'Masked Man', 1, 'The Stranger', 2)]);
    expect(await check('The masked one is Aldric.')).toBe(true);
    expect(await check('The Stranger and the Masked Man.')).toBe(false);
    expect(await check('The masked one is Aldric.', 9)).toBe(false);
  });

  it.each([
    ['an alias of a visible entity', [row('e2', 'Old Smith', 1, 'ALDRIC', 1)], []],
    ['the name of a visible entity', [row('e2', 'Aldric', 2)], []],
    ['a name from a prior volume', [row('e2', 'Aldric', 40, null, null, 'story-1')], ['story-1']],
  ])('passes a future alias that is also %s', async (_case, others, prior) => {
    world([row('e1', 'Masked Man', 1, 'Aldric', 9), ...others], prior);
    expect(await check('Aldric waved.')).toBe(false);
  });

  it('matches capitalised names case-sensitively, as proper nouns', async () => {
    world([row('e1', 'Hope', 9)]);
    expect(await check('I hope so.')).toBe(false);
    expect(await check('Then Hope arrived.')).toBe(true);
  });

  it('matches all-lowercase names in any case, from 5 characters', async () => {
    world([row('e1', 'watcher', 9), row('e2', 'seer', 9)]);
    expect(await check('The Watcher stirs.')).toBe(true);
    expect(await check('the watcher stirs.')).toBe(true);
    expect(await check('A seer spoke.')).toBe(false);
  });

  it('flags a future lowercase alias that the read text does not hold', async () => {
    world([row('e1', 'Masked Man', 1, 'midwife', 9)]);
    expect(await check('The Midwife left.')).toBe(true);
  });

  it('passes a lowercase alias the read-text search finds', async () => {
    world([row('e1', 'Masked Man', 1, 'midwife', 9)], ['story-1'], [], [], ['midwife']);
    expect(await check('The midwife left.')).toBe(false);
  });

  it('logs the blocked name', async () => {
    const warn = vi.spyOn(logger, 'warn');
    world([row('e1', 'Ruijerd', 9)]);
    expect(await check('Then Ruijerd appears.')).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      { entityId: 'e1', name: 'Ruijerd', storyId: 'story-2', boundary: 3 },
      expect.any(String),
    );
    warn.mockRestore();
  });

  it('matches whole words only', async () => {
    world([row('e1', 'Eris', 9)]);
    expect(await check('Erisian lore and Cheris.')).toBe(false);
    expect(await check('Eris\u00e9 arrived.')).toBe(false);
    expect(await check("Eris's sword.")).toBe(true);
  });

  it('skips names shorter than 4 characters', async () => {
    world([row('e1', 'Zed', 9), row('e2', 'Masked Man', 1, 'Roa', 9)]);
    expect(await check('Roa is here.')).toBe(false);
    expect(await check('Zed is here.')).toBe(false);
  });

  it('passes an entity with a visible alias', async () => {
    world([row('e1', 'Aldric', 9, 'Masked Knight', 2)]);
    expect(await check('The Masked Knight rode in.')).toBe(false);
  });

  it('passes an entity revealed exactly at the boundary', async () => {
    world([row('e1', 'Aldric', 3)]);
    expect(await check('Aldric rode in.')).toBe(false);
  });

  it('does not flag a name that another visible entity or a prior volume already uses', async () => {
    world([
      row('e1', 'Aria', 9), row('e2', 'Aria', 1, null, null, 'story-1'),
      row('e3', 'Bram', 9), row('e4', 'Ferryman', 1, 'Bram', 2),
    ], ['story-1']);
    expect(await check('Aria met Bram.')).toBe(false);
  });

  it('treats every entity of a prior volume as visible', async () => {
    world([row('e1', 'Sylphie', 40, null, null, 'story-1')], ['story-1']);
    expect(await check('Sylphie waved.')).toBe(false);
    expect(callFor('kg_entities')?.[1]).toEqual([['story-2', 'story-1']]);
  });

  it.each([
    ['a later volume', ['story-3'], []],
    ['an unnumbered sibling', [], ['story-3']],
  ])('flags entities of %s, at any chapter', async (_case, later, unnumbered) => {
    world([row('e1', 'Sylphie', 0, 'Fitz', 0, 'story-3')], [], later, unnumbered);
    expect(await check('Sylphie waved.', 999)).toBe(true);
    expect(await check('Fitz waved.', 999)).toBe(true);
    expect(callFor('kg_entities')?.[1]).toEqual([['story-2', 'story-3']]);
  });

  it('passes a later-volume name the reader has already met', async () => {
    world([row('e1', 'Aldric', 1), row('e2', 'Aldric', 0, null, null, 'story-3')], [], ['story-3']);
    expect(await check('Aldric waved.')).toBe(false);
  });

  it('flags the canonical name of an unrevealed entity even when an alias is visible', async () => {
    world([row('e1', 'Aldric', 9, 'Masked Knight', 2)]);
    expect(await check('The Masked Knight is Aldric.')).toBe(true);
    expect(await check('The Masked Knight is Aldric.', 9)).toBe(false);
  });

  it('escapes regex metacharacters in names', async () => {
    world([row('e1', 'Mr. X (the 2nd)', 9), row('e2', 'C++ [Guild]*', 9)]);
    expect(await check('He met Mr. X (the 2nd) today.')).toBe(true);
    expect(await check('Joined C++ [Guild]* now')).toBe(true);
    expect(await check('He met MrZ X the 2nd today.')).toBe(false);
  });

  it('does not search the read text when nothing is a candidate', async () => {
    world([row('e1', 'Ruijerd', 9)]);
    expect(await check('Nothing of note.')).toBe(false);
    expect(callFor('chapter_blocks')).toBeUndefined();
  });

  it('passes a candidate name that occurs in the read text', async () => {
    world([row('e1', 'Earth', 9)], [], [], [], ['Earth']);
    expect(await check('He left Earth.')).toBe(false);
  });

  it('searches every candidate in one query and flags any not found', async () => {
    const rows = [row('e1', 'Earth', 9), row('e2', 'midwife', 9), row('e3', 'Earth', 9)];
    world(rows, ['story-1'], [], [], ['Earth']);
    expect(await check('A midwife from Earth.')).toBe(true);
    const calls = query.mock.calls.filter(([sql]) => sql.includes('chapter_blocks'));
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual([
      ['Earth', 'midwife'],
      ['(?<![[:alnum:]_])Earth(?![[:alnum:]_])', '(?<![[:alnum:]_])midwife(?![[:alnum:]_])'],
      [true, false],
      ['story-1'],
      'story-2',
      3,
    ]);

    world(rows, ['story-1'], [], [], ['Earth', 'midwife']);
    expect(await check('A midwife from Earth.')).toBe(false);
  });

  it('fails CLOSED when the read-text search throws', async () => {
    query.mockImplementation(async (sql) => {
      if (sql.includes('chapter_blocks')) throw new Error('db down');
      return { rows: sql.includes('kg_entities') ? [row('e1', 'Earth', 9)] : [] };
    });
    expect(await check('He left Earth.')).toBe(true);
  });

  it('fails CLOSED when the lookup throws', async () => {
    query.mockRejectedValue(new Error('db down'));
    expect(await check('anything')).toBe(true);
  });
});

describe('answerGuard series identity', () => {
  const rows = (linked: boolean) => [
    { ...row('p1', 'Paul Greyrat', 1, null, null, 'story-1'), partners: linked ? ['p10'] : [] },
    { ...row('p10', 'Paul', 1, 'Dead End', 1, 'story-10'), series_root_id: linked ? 'p1' : null },
  ];
  const check = async (answer: string, linked: boolean) => {
    query.mockReset();
    query.mockImplementation(async (sql: string) => ({
      rows: sql.includes('FROM stories')
        ? [
          { story_id: 'story-1', title: 'a', volume_number: 1 },
          { story_id: 'story-2', title: 'b', volume_number: 2 },
          { story_id: 'story-10', title: 'c', volume_number: 10 },
        ]
        : rows(linked),
    }));
    return checkFutureEntityMentions(answer, 'story-2', 0);
  };

  it('knows a shorter name of a character already met in an earlier volume', async () => {
    expect(await check('Paul waved.', true)).toBe(false);
    expect(await check('Paul waved.', false)).toBe(true);
  });

  it('keeps names only a later volume uses in the future', async () => {
    expect(await check('Dead End waved.', true)).toBe(true);
  });
});
