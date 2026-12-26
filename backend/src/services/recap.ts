/**
 * Recap composition (plan §2.12, §2.14) — the "catch me up to chapter N" surface.
 *
 * Composes existing spoiler-gated outputs into one view: the cumulative "story so far" summary,
 * the last few chapters, and (when a graph exists) the last event, main cast, open threads, and —
 * only when explicitly requested — the opt-in foreshadowing emphasis. Every piece is already bounded
 * by the resolved SpoilerScope; foreshadowing additionally shows only setup+hint for links whose
 * payoff is strictly ahead of the reader.
 */

import { pool } from '../db/pool';
import { summarizeSeriesSoFar } from './summaryService';
import { logger } from './logger';
import { getForeshadowLinks, type ForeshadowItem } from './graph';
import { getMainCast, storyHasGraph } from './seriesGraph';
import { getLastEvent, getOpenThreads, type LastEvent, type OpenThread } from './seriesNarrative';
import type { SpoilerScope } from './spoilerScope';

type MainCastMember = Awaited<ReturnType<typeof getMainCast>>[number];

export interface RecentChapter {
  chapterOrder: number;
  title: string;
  summary: string;
}

export interface Recap {
  storyId: string;
  upToChapter: number;
  storySoFar: string;
  recentChapters: RecentChapter[];
  lastEvent: LastEvent | null;
  mainCast: MainCastMember[];
  openThreads: OpenThread[];
  foreshadowing: ForeshadowItem[] | null;
  meta: { hasGraph: boolean; foreshadowEnabled: boolean };
}

/** A short excerpt of the last few read chapters (stopgap until M10 micro-summaries exist). */
const getRecentChapters = async (storyId: string, maxChapterOrder: number): Promise<RecentChapter[]> => {
  const result = await pool.query(
    `SELECT chapter_order, title, aggregated_text
     FROM chapters
     WHERE story_id = $1 AND chapter_order <= $2 AND is_front_matter = false
     ORDER BY chapter_order DESC
     LIMIT 3`,
    [storyId, maxChapterOrder],
  );
  return result.rows.reverse().map((row) => {
    const text = (row.aggregated_text || '').trim().replace(/\s+/g, ' ');
    return {
      chapterOrder: row.chapter_order,
      title: row.title || `Chapter ${row.chapter_order}`,
      summary: text.length > 280 ? `${text.slice(0, 280)}…` : text,
    };
  });
};

export const buildRecap = async (
  scope: SpoilerScope,
  includeForeshadow: boolean,
): Promise<Recap> => {
  const { storyId, maxChapterOrder } = scope;

  const [storySoFar, recentChapters, hasGraph] = await Promise.all([
    // Deliberate degrade: the rest of the recap is still useful without the generated summary.
    summarizeSeriesSoFar(storyId, maxChapterOrder).catch((err: unknown) => {
      logger.error({ err }, 'Recap summary failed (non-fatal)');
      return '';
    }),
    getRecentChapters(storyId, maxChapterOrder),
    storyHasGraph(scope),
  ]);

  let lastEvent: LastEvent | null = null;
  let mainCast: MainCastMember[] = [];
  let openThreads: OpenThread[] = [];
  let foreshadowing: ForeshadowItem[] | null = null;

  if (hasGraph) {
    [lastEvent, mainCast, openThreads] = await Promise.all([
      getLastEvent(scope),
      getMainCast(scope),
      getOpenThreads(scope),
    ]);
    if (includeForeshadow) {
      foreshadowing = await getForeshadowLinks(storyId, maxChapterOrder);
    }
  }

  return {
    storyId,
    upToChapter: maxChapterOrder,
    storySoFar: storySoFar || '',
    recentChapters,
    lastEvent,
    mainCast,
    openThreads,
    foreshadowing,
    meta: { hasGraph, foreshadowEnabled: includeForeshadow },
  };
};
