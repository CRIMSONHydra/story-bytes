/**
 * Foreshadowing reads (plan §2.14, M15). Links are within one volume: a prior volume's payoffs have
 * all been read. The rest of the graph is series-wide (seriesGraph.ts, seriesNarrative.ts).
 *
 * The reader query returns ONLY the already-read setup and the pre-vetted hint for links in the live
 * window (setup_chapter_order <= N < payoff_chapter_order). The payoff_summary column is NEVER
 * selected there, so a payoff can never reach a reader-facing response by construction.
 *
 * Magnitude (significance) is used only for ranking and is deliberately NOT returned to the client
 * (revealing "a MAJOR thing is set up here" is itself a mild spoiler — plan §2.14.5).
 */

import { pool } from '../db/pool';

export interface ForeshadowItem {
  setupChapter: number;
  setupSummary: string;
  hint: string;
}

/**
 * Minimum narrative gap (chapters) between a setup and its payoff for the link to be surfaced.
 * Adjacent-chapter "links" are usually just plot progression, not genuine foreshadowing, and
 * flagging them risks telegraphing the payoff (an obvious next-chapter consequence). Genuine
 * foreshadowing spans distance. See docs/IMPROVEMENT_PLAN.md §2.14.5 (meta-spoiler control).
 */
export const MIN_FORESHADOW_GAP = 2;

/**
 * Live foreshadowing links for a reader at the boundary: setup already read, payoff still ahead
 * by at least MIN_FORESHADOW_GAP chapters. Only links the ingest guard passed are shown; rows below
 * prompt_version 2 default to 'clean' but never had their setup_summary checked.
 *
 * SELECTS ONLY setup + hint. payoff_summary is intentionally never in the projection. Ranked by
 * significance (major > notable > minor) then recency, capped — but significance is not returned.
 */
export const getForeshadowLinks = async (
  storyId: string,
  maxChapterOrder: number,
  limit = 5,
): Promise<ForeshadowItem[]> => {
  const result = await pool.query(
    `
    SELECT setup_chapter_order, setup_summary, emphasis_hint
    FROM kg_foreshadow_links
    WHERE story_id = $1
      AND setup_chapter_order <= $2
      AND payoff_chapter_order > $2
      AND payoff_chapter_order - setup_chapter_order >= $4
      AND guard_status = 'clean'
      AND prompt_version >= 2
    ORDER BY
      CASE significance WHEN 'major' THEN 0 WHEN 'notable' THEN 1 ELSE 2 END,
      setup_chapter_order DESC
    LIMIT $3
    `,
    [storyId, maxChapterOrder, limit, MIN_FORESHADOW_GAP],
  );
  return result.rows.map((r: {
    setup_chapter_order: number; setup_summary: string; emphasis_hint: string;
  }) => ({
    setupChapter: r.setup_chapter_order,
    setupSummary: r.setup_summary,
    hint: r.emphasis_hint,
  }));
};

/**
 * Server-side only: the payoff summaries of every currently-live link, for the answer-guard to check
 * generated prose against (foreshadowing chat mode). NEVER returned to a client. Deliberately
 * unlimited: a payoff left out is a payoff the guard cannot catch.
 */
export const getLivePayoffSummaries = async (
  storyId: string,
  maxChapterOrder: number,
): Promise<string[]> => {
  const result = await pool.query(
    `SELECT payoff_summary FROM kg_foreshadow_links
     WHERE story_id = $1 AND setup_chapter_order <= $2 AND payoff_chapter_order > $2
       AND payoff_chapter_order - setup_chapter_order >= $3`,
    [storyId, maxChapterOrder, MIN_FORESHADOW_GAP],
  );
  return result.rows.map((r: { payoff_summary: string }) => r.payoff_summary);
};
