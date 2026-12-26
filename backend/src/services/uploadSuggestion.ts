/** Which story a break-less upload is probably the next chapter of. */

import { pool } from '../db/pool';
import type { ConfirmTarget } from '../jobs/types';
import { isScoping, ownedBy } from './libraryScope';
import { currentAccountId } from './requestContext';
import { DEFAULT_USER_ID } from './spoilerScope';

export interface UploadCandidate {
  storyId: string;
  title: string;
  seriesTitle: string | null;
  volumeNumber: number | null;
  lastChapterOrder: number | null;
}

/** What the uploader is asked to confirm (`ingest_jobs.suggestion`). */
export interface UploadSuggestion {
  as: 'chapter';
  targetStoryId: string | null;
  nextChapterOrder: number | null;
  title: string;
  candidates: UploadCandidate[];
  /** As given with the upload, for confirming it as a volume. */
  volumeNumber?: number;
  /** What the last confirmation asked for. */
  target?: ConfirmTarget;
  /** A load got as far as committing content: only `target` may be confirmed, to finish it. */
  resumeOnly?: boolean;
}

const MAX_MATCHES = 5;
const IGNORED = new Set(['a', 'an', 'and', 'of', 'the', 'vol', 'volume', 'book', 'chapter', 'ch', 'part']);
const EXTENSION = /\.(epub|cbz|cbr|txt|md|pdf)$/i;

/** Lower-case words, without numbers ("ch012", "7") and the words every title shares. */
const tokens = (text: string): Set<string> =>
  new Set(
    (text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [])
      .filter((t) => !IGNORED.has(t) && !/^(ch|c|v|vol)?\d+$/.test(t)),
  );

interface StoryRow {
  story_id: string;
  title: string;
  series_title: string | null;
  volume_number: number | null;
  last_chapter_order: number | null;
}

const toCandidate = (row: StoryRow): UploadCandidate => ({
  storyId: row.story_id,
  title: row.title,
  seriesTitle: row.series_title,
  volumeNumber: row.volume_number,
  lastChapterOrder: row.last_chapter_order,
});

/**
 * Best first: up to five stories sharing words with the file name or series (ties: the one being
 * read, then the later volume), then the most recently read story if it is not among them.
 */
export const suggestUploadTarget = async (
  filename: string,
  seriesTitle?: string,
): Promise<UploadCandidate[]> => {
  const own = ownedBy('s.account_id', 1);
  // The reader whose recent book is preferred: any profile of the account, else the default one.
  const [readers, reader] = isScoping()
    ? ['user_id IN (SELECT user_id FROM users WHERE account_id = $1)', currentAccountId()]
    : ['user_id = $1', DEFAULT_USER_ID];
  const [stories, progress] = await Promise.all([
    pool.query<StoryRow>(
      `SELECT s.story_id, s.title, s.series_title, s.volume_number,
              (SELECT MAX(chapter_order) FROM chapters c WHERE c.story_id = s.story_id) AS last_chapter_order
       FROM stories s WHERE TRUE${own.sql} ORDER BY s.title`,
      own.params,
    ),
    pool.query<{ story_id: string }>(
      `SELECT story_id FROM reading_progress WHERE ${readers} ORDER BY updated_at DESC LIMIT 1`,
      [reader],
    ),
  ]);
  const recentId = progress.rows[0]?.story_id;
  const wanted = tokens(`${filename.replace(EXTENSION, '')} ${seriesTitle ?? ''}`);
  const score = (row: StoryRow): number =>
    [...tokens(`${row.title} ${row.series_title ?? ''}`)].filter((t) => wanted.has(t)).length;

  const matches = stories.rows
    .map((row) => ({ row, score: score(row) }))
    .filter((m) => m.score > 0)
    .sort((a, b) =>
      b.score - a.score
      || Number(b.row.story_id === recentId) - Number(a.row.story_id === recentId)
      || (b.row.volume_number ?? 0) - (a.row.volume_number ?? 0))
    .slice(0, MAX_MATCHES)
    .map((m) => m.row);
  const recent = stories.rows.find((row) => row.story_id === recentId);
  if (recent && !matches.includes(recent)) matches.push(recent);
  return matches.map(toCandidate);
};
