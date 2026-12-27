/**
 * Server-resolved spoiler scope (plan §2.9).
 *
 * Every boundary-bounded surface (chat, recap, graph, foreshadowing) resolves the reader's
 * spoiler boundary here rather than trusting a raw client parameter. Resolution order:
 *   explicit requestedChapter  ->  furthest chapter read (reading_progress.last_chapter_order)  ->  -1.
 * NULL/absent NEVER means "everything" — the default is -1 (nothing of this volume visible; chapter
 * order 0 is real content), so a forgotten parameter fails safe. The result is clamped to the story's
 * last chapter, which keeps boundary-keyed caches bounded. Series order and which volumes count as prior are defined here
 * too (`listSeriesVolumes`, `priorVolumesOf`).
 */

import { pool } from '../db/pool';

export const DEFAULT_USER_ID = '00000000-0000-0000-0000-000000000001';

export interface SpoilerScope {
  storyId: string;
  /** Prior volumes in the same series (see priorVolumesOf), fully readable. */
  priorVolumeIds: string[];
  /** Current-volume boundary; content with chapter_order <= this is visible. Never undefined. */
  maxChapterOrder: number;
  /** Stable cache/trace key, e.g. "story:<uuid>:ch:12". */
  boundaryKey: string;
}

/** What the series-wide graph reads need of a scope. */
export type GraphScope = Pick<SpoilerScope, 'storyId' | 'priorVolumeIds' | 'maxChapterOrder'>;

/** The scope for a boundary the client chose, as given (the graph endpoints require one). */
export const chosenScope = async (storyId: string, boundary: number): Promise<GraphScope> => ({
  storyId,
  priorVolumeIds: await getPriorVolumeIds(storyId),
  maxChapterOrder: boundary,
});

/** `chapterOrder`, capped at the story's last non-front-matter chapter (-1 if it has none). */
export const clampToStory = async (storyId: string, chapterOrder: number): Promise<number> => {
  const result = await pool.query(
    'SELECT MAX(chapter_order) AS max FROM chapters WHERE story_id = $1 AND is_front_matter = false',
    [storyId],
  );
  return Math.min(chapterOrder, result.rows[0]?.max ?? -1);
};

/**
 * Resolve the spoiler boundary for a reader.
 * @param storyId the current volume
 * @param requestedChapter explicit boundary from the client (optional). When provided and
 *   non-negative it is used directly as the boundary — the deliberate "peek ahead" path. When
 *   absent, resolution falls back to the furthest chapter read, then -1 (default-deny). The reader's
 *   current position (services/progress.ts) never narrows or widens it.
 * @param userId reader identity (falls back to the default single-user id)
 */
export const resolveSpoilerScope = async (
  storyId: string,
  requestedChapter: number | undefined,
  userId: string = DEFAULT_USER_ID,
): Promise<SpoilerScope> => {
  let maxChapterOrder: number;

  if (typeof requestedChapter === 'number' && requestedChapter >= 0) {
    maxChapterOrder = requestedChapter;
  } else {
    const progress = await pool.query(
      'SELECT last_chapter_order FROM reading_progress WHERE user_id = $1 AND story_id = $2',
      [userId, storyId],
    );
    maxChapterOrder = progress.rows[0]?.last_chapter_order ?? -1;
  }

  maxChapterOrder = await clampToStory(storyId, maxChapterOrder);
  const priorVolumeIds = await getPriorVolumeIds(storyId);

  return {
    storyId,
    priorVolumeIds,
    maxChapterOrder,
    boundaryKey: `story:${storyId}:ch:${maxChapterOrder}`,
  };
};

/**
 * The one reading order of a series: volume_number, unnumbered volumes last. Titles only break ties
 * ("Vol. 10" sorts before "Vol. 2" by title, so a title never says which volume comes first).
 */
export const SERIES_ORDER_SQL = 'volume_number ASC NULLS LAST, title';

export interface SeriesVolume {
  storyId: string;
  title: string;
  volumeNumber: number | null;
}

/**
 * Every volume of the story's series in reading order; [] for a story outside any series. A series
 * is the owner's alone: another account's volumes of the same name are not part of it.
 */
export const listSeriesVolumes = async (storyId: string): Promise<SeriesVolume[]> => {
  const result = await pool.query<{ story_id: string; title: string; volume_number: number | null }>(
    `SELECT story_id, title, volume_number
     FROM stories
     WHERE series_title = (SELECT series_title FROM stories WHERE story_id = $1)
       AND account_id = (SELECT account_id FROM stories WHERE story_id = $1)
     ORDER BY ${SERIES_ORDER_SQL}`,
    [storyId],
  );
  return result.rows.map((r) => ({ storyId: r.story_id, title: r.title, volumeNumber: r.volume_number }));
};

/**
 * The volumes that come strictly before this one: both numbers known and the other one lower. An
 * unnumbered volume has nothing before it and is never before another.
 */
export const priorVolumesOf = (volumes: SeriesVolume[], storyId: string): SeriesVolume[] => {
  const current = volumes.find((v) => v.storyId === storyId)?.volumeNumber ?? null;
  if (current === null) return [];
  return volumes.filter((v) => v.volumeNumber !== null && v.volumeNumber < current);
};

/** Story ids of the prior volumes. These are fully readable regardless of chapter boundary. */
export const getPriorVolumeIds = async (storyId: string): Promise<string[]> =>
  priorVolumesOf(await listSeriesVolumes(storyId), storyId).map((v) => v.storyId);
