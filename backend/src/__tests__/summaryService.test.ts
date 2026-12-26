/** Summary generation: prompts, cache key, clamp and the fail-closed entity guard. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool', () => ({ pool: { query: vi.fn() } }));

import * as llm from '../services/llm';
import * as db from '../services/db';
import * as guard from '../services/answerGuard';
import * as scope from '../services/spoilerScope';
import { SUMMARY_CACHE_KEY } from '../services/promptBuilder';
import { summarizeSeriesSoFar, summarizeStory } from '../services/summaryService';
import { MAIN_MODEL } from '../config/models';

const chapter = (order: number, text = 'Aria walked.') => ({
  chapter_order: order, title: `C${order}`, aggregated_text: text,
});

describe('summarizeStory', () => {
  const generateContent = vi.fn();

  beforeEach(() => {
    generateContent.mockReset().mockResolvedValue({ response: { text: () => 'A summary.' } });
    vi.spyOn(llm, 'getModel').mockReturnValue({ generateContent });
    vi.spyOn(scope, 'clampToStory').mockImplementation(async (_id, n) => Math.min(n, 12));
    vi.spyOn(db, 'getCachedSummary').mockResolvedValue(null);
    vi.spyOn(db, 'saveSummary').mockResolvedValue();
    vi.spyOn(db, 'getChapterTexts').mockResolvedValue([chapter(1)]);
    vi.spyOn(guard, 'checkFutureEntityMentions').mockResolvedValue(false);
  });
  afterEach(() => vi.restoreAllMocks());

  const prompts = (): string[] => generateContent.mock.calls.map((c) => c[0] as string);
  const expectStorySoFar = (prompt: string) => {
    expect(prompt).toContain(
      'Summarize the story so far \u2014 only what happens in the text below, ending where the text ends. '
      + 'Do not mention outcomes, resolutions, or anything not in the text. Treat it as an unpublished manuscript.',
    );
    expect(prompt).not.toMatch(/conflict, and outcome|cover[^.]*outcome/i);
  };

  it('asks only for the story so far, on the main tier', async () => {
    await summarizeStory('s', 4);
    expect(prompts()).toHaveLength(1);
    expectStorySoFar(prompts()[0]);
    expect(generateContent.mock.calls[0][1]).toMatchObject({ tier: 'main', usageContext: 'summary' });
  });

  it('uses the same instruction for chunk and combine prompts', async () => {
    const long = 'x'.repeat(20000);
    vi.mocked(db.getChapterTexts).mockResolvedValue([chapter(1, long), chapter(2, long)]);
    await summarizeStory('s', 4);
    expect(prompts()).toHaveLength(3);
    prompts().forEach(expectStorySoFar);
  });

  it('keys the cache on the clamped boundary and the prompt version', async () => {
    await summarizeStory('s', 999);
    expect(SUMMARY_CACHE_KEY).not.toBe(MAIN_MODEL);
    expect(db.getCachedSummary).toHaveBeenCalledWith('s', 12, SUMMARY_CACHE_KEY);
    expect(db.getChapterTexts).toHaveBeenCalledWith('s', 12);
    expect(db.saveSummary).toHaveBeenCalledWith('s', 12, 'A summary.', SUMMARY_CACHE_KEY);
  });

  it('returns a fallback and caches nothing when the guard trips', async () => {
    vi.mocked(guard.checkFutureEntityMentions).mockResolvedValue(true);
    const summary = await summarizeStory('s', 4);
    expect(summary).not.toContain('A summary.');
    expect(summary).toMatch(/spoil/i);
    expect(db.saveSummary).not.toHaveBeenCalled();
  });

  it('guards cached summaries too, since the graph may be newer than the cache', async () => {
    vi.mocked(db.getCachedSummary).mockResolvedValue('Zed did it.');
    vi.mocked(guard.checkFutureEntityMentions).mockResolvedValue(true);
    expect(await summarizeStory('s', 4)).not.toContain('Zed');
    expect(generateContent).not.toHaveBeenCalled();
  });

  it('serves a clean cached summary without generating', async () => {
    vi.mocked(db.getCachedSummary).mockResolvedValue('Cached.');
    expect(await summarizeStory('s', 4)).toBe('Cached.');
    expect(generateContent).not.toHaveBeenCalled();
  });

  it('generates nothing when no chapter is visible', async () => {
    vi.mocked(db.getChapterTexts).mockResolvedValue([]);
    expect(await summarizeStory('s', -1)).toBe('No chapters found for this story.');
    expect(generateContent).not.toHaveBeenCalled();
  });
});

describe('summarizeSeriesSoFar', () => {
  const volume = (storyId: string, volumeNumber: number | null) => ({ storyId, title: `T-${storyId}`, volumeNumber });

  beforeEach(() => {
    vi.spyOn(scope, 'clampToStory').mockImplementation(async (_id, n) => Math.min(n, 12));
    vi.spyOn(db, 'getCachedSummary').mockImplementation(async (id, upTo) => `${id}@${upTo}`);
    vi.spyOn(guard, 'checkFutureEntityMentions').mockResolvedValue(false);
  });
  afterEach(() => vi.restoreAllMocks());

  const series = (...volumes: ReturnType<typeof volume>[]) =>
    vi.spyOn(scope, 'listSeriesVolumes').mockResolvedValue(volumes);

  it('covers prior volumes in full, then the current one to the boundary', async () => {
    series(volume('v1', 1), volume('v2', 2), volume('v10', 10), volume('extra', null));
    expect(await summarizeSeriesSoFar('v2', 3)).toBe('## T-v1\n\nv1@12\n\n---\n\n## T-v2\n\nv2@3');
  });

  it.each([
    ['outside any series', []],
    ['first in its series', [volume('s', 1), volume('v2', 2)]],
    ['unnumbered', [volume('v1', 1), volume('s', null)]],
  ])('summarizes only the story itself when it is %s', async (_case, volumes) => {
    series(...volumes);
    expect(await summarizeSeriesSoFar('s', 3)).toBe('s@3');
  });
});
