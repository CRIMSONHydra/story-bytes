/**
 * Cross-volume identity links are derived from names and the order of volumes and chapters
 * (ingestion/graph/series.py). When that order changes, what justified a link may now be a later
 * reveal, so the links are dropped: the characters show as separate nodes until the next relink.
 */

import type { PoolClient } from 'pg';

import { logger } from './logger';

const SERIES_ENTITIES = `
  SELECT e.entity_id FROM kg_entities e
  JOIN stories s ON s.story_id = e.story_id
  WHERE s.story_id = $1
     OR (s.series_title = (SELECT series_title FROM stories WHERE story_id = $1)
         AND s.account_id = (SELECT account_id FROM stories WHERE story_id = $1))`;

/**
 * Hold series of the story's account against relinking (ingestion/graph/series.py takes the same
 * advisory locks) until the caller's transaction ends. Ordered, so two callers cannot deadlock.
 */
export const lockSeries = async (client: PoolClient, storyId: string, titles: string[]): Promise<void> => {
  // The account's own series lock first: a relink following a moved story asks for a second title while
  // holding the first, which title locks alone cannot order.
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtext('series:' || account_id::text)::bigint) FROM stories WHERE story_id = $1`,
    [storyId],
  );
  await client.query(
    `SELECT pg_advisory_xact_lock(key)
     FROM (SELECT DISTINCT hashtext(s.account_id::text || ':' || t)::bigint AS key
           FROM stories s, unnest($2::text[]) AS t WHERE s.story_id = $1 ORDER BY key) AS keys`,
    [storyId, titles],
  );
};

/** `lockSeries` for the series the story is in now, if any. */
export const lockStorySeries = async (client: PoolClient, storyId: string): Promise<void> => {
  const { rows } = await client.query<{ series_title: string | null }>(
    'SELECT series_title FROM stories WHERE story_id = $1', [storyId],
  );
  const title = rows[0]?.series_title;
  if (title) await lockSeries(client, storyId, [title]);
};

/**
 * Drop every identity link of the story and of its series, on the caller's transaction. Returns
 * true if there is a graph to relink.
 */
export const clearSeriesLinks = async (client: PoolClient, storyId: string): Promise<boolean> => {
  const { rows } = await client.query<{ entity_id: string }>(SERIES_ENTITIES, [storyId]);
  if (rows.length === 0) return false;
  const ids = rows.map((r) => r.entity_id);
  await client.query(
    'DELETE FROM kg_entity_links WHERE entity_a = ANY($1::uuid[]) OR entity_b = ANY($1::uuid[])', [ids],
  );
  await client.query(
    'UPDATE kg_entities SET series_root_id = NULL WHERE entity_id = ANY($1::uuid[]) AND series_root_id IS NOT NULL',
    [ids],
  );
  logger.warn({ storyId }, 'Series identity links cleared; run extract_graph.py --relink-series or backfill');
  return true;
};
