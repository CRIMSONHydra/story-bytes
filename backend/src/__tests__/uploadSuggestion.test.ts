/** Ranking of the stories a break-less upload could be a chapter of. */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool', () => ({ pool: { query: vi.fn() } }));

import { pool } from '../db/pool';
import { suggestUploadTarget } from '../services/uploadSuggestion';

interface Row {
  story_id: string; title: string; series_title: string | null; volume_number: number | null;
  last_chapter_order: number | null;
}
const story = (id: string, title: string, extra: Partial<Row> = {}): Row => ({
  story_id: id, title, series_title: null, volume_number: null, last_chapter_order: 3, ...extra,
});

const given = (stories: Row[], recent?: string) => {
  vi.mocked(pool.query).mockImplementation((async (sql: string) =>
    ({ rows: sql.includes('reading_progress') ? (recent ? [{ story_id: recent }] : []) : stories })) as never);
};
const ids = async (filename: string, seriesTitle?: string) =>
  (await suggestUploadTarget(filename, seriesTitle)).map((c) => c.storyId);

describe('suggestUploadTarget', () => {
  beforeEach(() => { vi.mocked(pool.query).mockReset(); });

  it('ranks by shared title tokens and ignores numbers and volume words', async () => {
    given([
      story('other', 'Vol 12 of Something'), story('one', 'Iron Garden'), story('two', 'Iron Crown'),
    ]);
    expect(await ids('iron_garden-ch012.cbz')).toEqual(['one', 'two']);
  });

  it('matches the series title and the given series', async () => {
    given([story('a', 'Book Two', { series_title: 'Saltmarsh' })]);
    expect(await ids('scan.cbz', 'Saltmarsh')).toEqual(['a']);
    expect(await ids('saltmarsh 7.cbz')).toEqual(['a']);
  });

  it('prefers the later volume between equal matches', async () => {
    given([
      story('v1', 'Saga Vol 1', { series_title: 'Saga', volume_number: 1 }),
      story('v2', 'Saga Vol 2', { series_title: 'Saga', volume_number: 2 }),
    ]);
    expect(await ids('saga.cbz')).toEqual(['v2', 'v1']);
  });

  it('returns at most five matches plus the most recently read story', async () => {
    const matches = Array.from({ length: 7 }, (_, i) => story(`m${i}`, 'Saga'));
    given([...matches, story('read', 'Unrelated')], 'read');
    const result = await ids('saga.cbz');
    expect(result).toHaveLength(6);
    expect(result.at(-1)).toBe('read');
  });

  it('does not list the recently read story twice, and puts it first among equals', async () => {
    given([story('a', 'Saga'), story('b', 'Saga')], 'b');
    expect(await ids('saga.cbz')).toEqual(['b', 'a']);
  });

  it('offers only the recent story when nothing matches, and nothing for an empty library', async () => {
    given([story('a', 'Alpha')], 'a');
    expect(await ids('zzz.cbz')).toEqual(['a']);
    given([]);
    expect(await ids('zzz.cbz')).toEqual([]);
  });

  it('matches non-Latin titles', async () => {
    given([story('a', '鉄の庭'), story('b', 'Other')]);
    expect(await ids('鉄の庭 12.cbz')).toEqual(['a']);
  });
});
