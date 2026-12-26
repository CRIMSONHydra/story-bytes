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

  const world = (rows: Row[], prior: string[] = []) => {
    query.mockImplementation(async (sql) => ({
      rows: sql.includes('kg_entities') ? rows : prior.map((story_id) => ({ story_id })),
    }));
  };
  const check = (answer: string, boundary = 3) => checkFutureEntityMentions(answer, 'story-2', boundary);

  it('flags a future-only entity by name or alias, ignoring case', async () => {
    world([row('e1', 'Ruijerd', 9, 'Dead End', 9)]);
    expect(await check('Then RUIJERD appears.')).toBe(true);
    expect(await check('The legend of dead end.')).toBe(true);
    expect(await check('Nothing of note.')).toBe(false);
  });

  it('matches whole words only', async () => {
    world([row('e1', 'Eris', 9)]);
    expect(await check('Erisian lore and Cheris.')).toBe(false);
    expect(await check('Eris\u00e9 arrived.')).toBe(false);
    expect(await check("Eris's sword.")).toBe(true);
  });

  it('skips names shorter than 4 characters', async () => {
    world([row('e1', 'Zed', 9)]);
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
    expect(query.mock.calls.at(-1)?.[1]).toEqual([['story-2', 'story-1']]);
  });

  it('escapes regex metacharacters in names', async () => {
    world([row('e1', 'Mr. X (the 2nd)', 9), row('e2', 'C++ [Guild]*', 9)]);
    expect(await check('He met Mr. X (the 2nd) today.')).toBe(true);
    expect(await check('Joined C++ [Guild]* now')).toBe(true);
    expect(await check('He met MrZ X the 2nd today.')).toBe(false);
  });

  it('fails CLOSED when the lookup throws', async () => {
    query.mockRejectedValue(new Error('db down'));
    expect(await check('anything')).toBe(true);
  });
});
