/**
 * Keeps chapter-numbered derived data consistent when chapters move, disappear or change. Every
 * function runs on the caller's transaction, so a mutation and its fallout commit together.
 *
 * A new chapter-numbered column must be added here (remap and delete).
 */

import type { PoolClient } from 'pg';

import { isColorInsert } from './colorInserts';
import { clearSeriesLinks, lockStorySeries } from './seriesLinks';

/** Temporary offset that keeps uniquely-keyed rows from colliding while they trade places. */
const PARKED = 1_000_000;

const STORY_ENTITIES = 'SELECT entity_id FROM kg_entities WHERE story_id = $1';
const STORY_THREADS = 'SELECT thread_id FROM kg_plot_threads WHERE story_id = $1';
const BY_STORY = 'story_id = $1';
const BY_ENTITY = `entity_id IN (${STORY_ENTITIES})`;

/** Columns under a unique constraint that includes the chapter number: [table, column, scope]. */
const UNIQUE_COLUMNS = [
  ['kg_entity_states', 'chapter_order', BY_ENTITY],
  ['entity_appearance_facts', 'chapter_order', BY_ENTITY],
  ['kg_extraction_runs', 'chapter_order', BY_STORY],
] as const;

const PLAIN_COLUMNS = [
  ['kg_entities', 'first_chapter_order', BY_STORY],
  ['kg_entity_aliases', 'first_chapter_order', BY_ENTITY],
  ['kg_events', 'chapter_order', BY_STORY],
  ['kg_plot_threads', 'first_chapter_order', BY_STORY],
  ['kg_thread_beats', 'chapter_order', `thread_id IN (${STORY_THREADS})`],
  ['kg_evidence', 'chapter_order', BY_STORY],
] as const;

/** New number of `column` (unchanged if it names no chapter). Reads the `chapter_remap` temp table. */
const mapped = (column: string): string =>
  `COALESCE((SELECT m.new_order FROM chapter_remap m WHERE m.old_order = ${column}), ${column})`;

/**
 * Recompute which chapter first shows each image (mirrors `anchor_assets` in ingestion/loader): the
 * earliest story chapter; for an image only colour inserts show, the last story chapter; else hidden.
 * An anchor that moves earlier (hidden counts as latest) drops the image's enrichment: it may name
 * characters the reader has not met by then.
 */
export const anchorAssets = async (client: PoolClient, storyId: string): Promise<void> => {
  const { rows } = await client.query<{ chapter_id: string; title: string | null }>(
    'SELECT chapter_id, title FROM chapters WHERE story_id = $1 AND is_front_matter',
    [storyId],
  );
  const inserts = rows.filter((r) => isColorInsert(r.title)).map((r) => r.chapter_id);
  await client.query(
    `UPDATE assets a SET first_chapter_order = seen.first_order, updated_at = NOW(),
       enriched_metadata = CASE
         WHEN seen.first_order < COALESCE(a.first_chapter_order, 2147483647) THEN NULL
         ELSE a.enriched_metadata END
     FROM (
       SELECT a2.asset_id,
              COALESCE(
                MIN(c.chapter_order) FILTER (WHERE NOT c.is_front_matter),
                CASE WHEN bool_and(c.chapter_id = ANY($2::uuid[]))
                      -- A load that has not reached the volume's last chapter yet keeps inserts hidden.
                      AND NOT EXISTS (SELECT 1 FROM chapters WHERE story_id = $1 AND metadata ? 'load_pending')
                  THEN
                  (SELECT MAX(chapter_order) FROM chapters WHERE story_id = $1 AND NOT is_front_matter)
                END) AS first_order
       FROM assets a2
       LEFT JOIN (chapter_blocks cb
                  JOIN chapters c ON c.chapter_id = cb.chapter_id AND c.story_id = $1)
         ON cb.image_src = a2.href
       WHERE a2.story_id = $1
       GROUP BY a2.asset_id
     ) seen
     WHERE a.asset_id = seen.asset_id AND a.first_chapter_order IS DISTINCT FROM seen.first_order`,
    [storyId, inserts],
  );
};

export const invalidateSummaries = async (client: PoolClient, storyId: string): Promise<void> => {
  await client.query('DELETE FROM chapter_summaries WHERE story_id = $1', [storyId]);
};

/** Summaries and rendered portraits were written from a particular chapter numbering. */
const invalidateCaches = async (client: PoolClient, storyId: string): Promise<void> => {
  await invalidateSummaries(client, storyId);
  await client.query(`DELETE FROM generated_images WHERE ${BY_ENTITY}`, [storyId]);
};

const remapGraphColumns = async (client: PoolClient, storyId: string): Promise<void> => {
  for (const [table, column, scope] of UNIQUE_COLUMNS) {
    // Rows left over from a chapter that no longer exists would occupy a number about to be used.
    await client.query(
      `DELETE FROM ${table} WHERE ${scope}
         AND ${column} IN (SELECT new_order FROM chapter_remap)
         AND ${column} NOT IN (SELECT old_order FROM chapter_remap)`,
      [storyId],
    );
    await client.query(
      `UPDATE ${table} t SET ${column} = m.new_order + ${PARKED}
       FROM chapter_remap m WHERE t.${column} = m.old_order AND t.${scope}`,
      [storyId],
    );
    await client.query(
      `UPDATE ${table} SET ${column} = ${column} - ${PARKED} WHERE ${scope} AND ${column} >= ${PARKED}`,
      [storyId],
    );
  }
  for (const [table, column, scope] of PLAIN_COLUMNS) {
    await client.query(`UPDATE ${table} SET ${column} = ${mapped(column)} WHERE ${scope}`, [storyId]);
  }
};

/**
 * A chapter moved ahead of an introduction may now be the introduction: an entity starts at the first
 * chapter that both has evidence of it and writes its name (the name must not surface in a chapter
 * that only knows it otherwise), a thread at its first beat.
 */
const reintroduce = async (client: PoolClient, storyId: string): Promise<void> => {
  await client.query(
    `UPDATE kg_entities e SET first_chapter_order = seen.first_order
     FROM (SELECT v.subject_id, MIN(v.chapter_order) AS first_order
           FROM kg_evidence v
           JOIN kg_entities n ON n.entity_id = v.subject_id
           JOIN chapters c ON c.story_id = v.story_id AND c.chapter_order = v.chapter_order
           WHERE v.story_id = $1 AND v.subject_type = 'entity'
             AND position(lower(n.canonical_name) IN lower(c.aggregated_text)) > 0
           GROUP BY v.subject_id) seen
     WHERE e.entity_id = seen.subject_id AND e.story_id = $1 AND e.first_chapter_order > seen.first_order`,
    [storyId],
  );
  await client.query(
    `UPDATE kg_plot_threads t SET first_chapter_order = beats.first_order
     FROM (SELECT thread_id, MIN(chapter_order) AS first_order FROM kg_thread_beats GROUP BY thread_id) beats
     WHERE t.thread_id = beats.thread_id AND t.story_id = $1 AND t.first_chapter_order > beats.first_order`,
    [storyId],
  );
};

/** Both ends move in one statement, so the range CHECK constraints only ever see the final values. */
const remapRanges = async (client: PoolClient, storyId: string): Promise<void> => {
  const from = mapped('valid_from_chapter');
  const to = mapped('valid_to_chapter');
  // An end that would now come before its start no longer says anything, so the relation stays open.
  await client.query(
    `UPDATE kg_relationships
     SET valid_from_chapter = ${from},
         valid_to_chapter = CASE WHEN ${to} >= ${from} THEN ${to} END
     WHERE story_id = $1`,
    [storyId],
  );
  // "Setup before payoff" is the whole meaning of a link; one that no longer holds is dropped.
  await client.query(
    `DELETE FROM kg_foreshadow_links
     WHERE story_id = $1 AND ${mapped('payoff_chapter_order')} <= ${mapped('setup_chapter_order')}`,
    [storyId],
  );
  await client.query(
    `UPDATE kg_foreshadow_links
     SET setup_chapter_order = ${mapped('setup_chapter_order')},
         payoff_chapter_order = ${mapped('payoff_chapter_order')}
     WHERE story_id = $1`,
    [storyId],
  );
};

/**
 * Furthest-read after a remap: the longest run from the start made only of chapters already read,
 * floored at -1 ("nothing", as in spoilerScope: 0 is a real chapter) and never above the stored value.
 */
const REMAPPED_FURTHEST = `LEAST(p.last_chapter_order, GREATEST(-1, COALESCE(
  (SELECT MIN(m.new_order) - 1 FROM chapter_remap m WHERE m.old_order > p.last_chapter_order),
  (SELECT MAX(m.new_order) FROM chapter_remap m))))`;

const REMAPPED_CURRENT = `COALESCE(
  (SELECT m.new_order FROM chapter_remap m WHERE m.old_order <= p.current_chapter_order
   ORDER BY m.old_order DESC LIMIT 1),
  CASE WHEN p.current_chapter_order IS NOT NULL THEN -1 END)`;

/**
 * Reader-unlock numbers mean "everything up to N", so moving them literally could expose chapters
 * that were never covered. Both are translated so they never unlock more than before.
 */
const remapUnlocks = async (client: PoolClient, storyId: string): Promise<void> => {
  // A theory stays hidden until every chapter it needed has been passed.
  await client.query(
    `UPDATE external_knowledge k
     SET max_chapter_order = COALESCE(
       (SELECT MAX(m.new_order) FROM chapter_remap m WHERE m.old_order <= k.max_chapter_order),
       k.max_chapter_order)
     WHERE k.story_id = $1 AND k.max_chapter_order IS NOT NULL`,
    [storyId],
  );
  // The current position is a bookmark, not an unlock: it follows its chapter, but stays within
  // furthest-read. A number whose chapter was deleted means the chapter before it (as progress.ts reads
  // it), or nothing (-1) if there is none. Both expressions see the row as it was before this statement.
  await client.query(
    `UPDATE reading_progress p
     SET last_chapter_order = ${REMAPPED_FURTHEST},
         current_chapter_order = LEAST(${REMAPPED_CURRENT}, ${REMAPPED_FURTHEST})
     WHERE p.story_id = $1`,
    [storyId],
  );
};

/**
 * Rewrite every chapter-numbered column of a story according to `mapping` (old number → new), which
 * must list every chapter and be one-to-one. Call after the chapters themselves have been renumbered.
 */
export const remapChapterOrders = async (
  client: PoolClient,
  storyId: string,
  mapping: Map<number, number>,
): Promise<void> => {
  // A relink in flight read the old order: wait for it, then drop what it wrote. Taken before any
  // graph row is touched, so the two cannot deadlock.
  await lockStorySeries(client, storyId);
  await client.query(
    'CREATE TEMP TABLE chapter_remap (old_order INT PRIMARY KEY, new_order INT NOT NULL UNIQUE) ON COMMIT DROP',
  );
  await client.query(
    'INSERT INTO chapter_remap SELECT * FROM unnest($1::int[], $2::int[])',
    [[...mapping.keys()], [...mapping.values()]],
  );
  await remapGraphColumns(client, storyId);
  await reintroduce(client, storyId);
  await remapRanges(client, storyId);
  await remapUnlocks(client, storyId);
  await anchorAssets(client, storyId);
  await invalidateCaches(client, storyId);
  await clearSeriesLinks(client, storyId);
};

/** Entities the deletes below remove outright (nothing later establishes them). */
const REMOVED_ENTITIES = `SELECT e.entity_id FROM kg_entities e
   WHERE e.story_id = $1 AND e.first_chapter_order = $2 AND NOT EXISTS (
     SELECT 1 FROM kg_evidence v WHERE v.story_id = $1 AND v.subject_type = 'entity'
       AND v.subject_id = e.entity_id AND v.chapter_order > $2)`;

/**
 * Later chapters whose facts these deletes take with them (a relationship's ending, or anything that
 * cascades from a removed entity): their runs are reopened so the next extraction replays them.
 */
const REOPEN_DEPENDENTS = `
  UPDATE kg_extraction_runs SET status = 'pending'
  WHERE story_id = $1 AND phase = 'graph' AND status = 'succeeded' AND chapter_order > $2
    AND chapter_order IN (
      SELECT valid_to_chapter FROM kg_relationships WHERE story_id = $1 AND valid_from_chapter = $2
      UNION SELECT unnest(ARRAY[valid_from_chapter, valid_to_chapter]) FROM kg_relationships
      WHERE source_entity_id IN (${REMOVED_ENTITIES}) OR target_entity_id IN (${REMOVED_ENTITIES})
      UNION SELECT ev.chapter_order FROM kg_events ev JOIN kg_event_participants p USING (event_id)
      WHERE p.entity_id IN (${REMOVED_ENTITIES})
      UNION SELECT chapter_order FROM kg_entity_states WHERE entity_id IN (${REMOVED_ENTITIES})
      UNION SELECT first_chapter_order FROM kg_entity_aliases WHERE entity_id IN (${REMOVED_ENTITIES})
      -- An alias is stored only where first seen: replay the next chapter that writes it.
      UNION SELECT MIN(v.chapter_order) FROM kg_entity_aliases a
      JOIN kg_entities e ON e.entity_id = a.entity_id AND e.story_id = $1
      JOIN kg_evidence v ON v.subject_type = 'entity' AND v.subject_id = a.entity_id AND v.chapter_order > $2
      JOIN chapters c ON c.story_id = $1 AND c.chapter_order = v.chapter_order
      WHERE a.first_chapter_order = $2 AND position(lower(a.alias) IN lower(c.aggregated_text)) > 0
        AND NOT EXISTS (
          SELECT 1 FROM chapters own WHERE own.story_id = $1 AND own.chapter_order = $2
            AND NOT own.is_front_matter AND position(lower(a.alias) IN lower(own.aggregated_text)) > 0)
      GROUP BY a.alias_id)`;

/** Graph rows contributed by one chapter; `$2` is its number (mirrors ingestion/graph/writer.py). */
const DELETE_CHAPTER_ROWS = [
  REOPEN_DEPENDENTS,
  // Cached image names that came from this chapter would still reach the chat: enrich those again.
  `UPDATE assets SET enriched_metadata = NULL
   WHERE story_id = $1 AND first_chapter_order >= $2 AND enriched_metadata->'characters' ?| ARRAY(
     SELECT canonical_name FROM kg_entities WHERE entity_id IN (${REMOVED_ENTITIES})
     UNION SELECT a.alias FROM kg_entity_aliases a JOIN kg_entities e ON e.entity_id = a.entity_id
     WHERE e.story_id = $1 AND (a.first_chapter_order = $2 OR a.entity_id IN (${REMOVED_ENTITIES})))`,
  `DELETE FROM kg_foreshadow_links
   WHERE story_id = $1 AND (setup_chapter_order = $2 OR payoff_chapter_order = $2)`,
  'DELETE FROM kg_extraction_runs WHERE story_id = $1 AND chapter_order = $2',
  'DELETE FROM kg_evidence WHERE story_id = $1 AND chapter_order = $2',
  `DELETE FROM kg_entity_states WHERE chapter_order = $2 AND ${BY_ENTITY}`,
  `DELETE FROM entity_appearance_facts WHERE chapter_order = $2 AND ${BY_ENTITY}`,
  `DELETE FROM kg_entity_aliases WHERE first_chapter_order = $2 AND ${BY_ENTITY}`,
  'DELETE FROM kg_relationships WHERE story_id = $1 AND valid_from_chapter = $2',
  'UPDATE kg_relationships SET valid_to_chapter = NULL WHERE story_id = $1 AND valid_to_chapter = $2',
  'DELETE FROM kg_events WHERE story_id = $1 AND chapter_order = $2',
  `DELETE FROM kg_thread_beats WHERE chapter_order = $2 AND thread_id IN (${STORY_THREADS})`,
  // An entity or thread that later chapters also established moves there; otherwise it goes.
  `UPDATE kg_entities e SET first_chapter_order = later.first_order, description = NULL
   FROM (SELECT subject_id, MIN(chapter_order) AS first_order FROM kg_evidence
         WHERE story_id = $1 AND subject_type = 'entity' AND chapter_order > $2
         GROUP BY subject_id) later
   WHERE e.entity_id = later.subject_id AND e.story_id = $1 AND e.first_chapter_order = $2`,
  'DELETE FROM kg_entities WHERE story_id = $1 AND first_chapter_order = $2',
  `UPDATE kg_plot_threads t SET first_chapter_order = later.first_order
   FROM (SELECT thread_id, MIN(chapter_order) AS first_order FROM kg_thread_beats GROUP BY thread_id) later
   WHERE t.thread_id = later.thread_id AND t.story_id = $1 AND t.first_chapter_order = $2`,
  'DELETE FROM kg_plot_threads WHERE story_id = $1 AND first_chapter_order = $2',
];

/** Deleting the last chapter frees its number for the next append, which nobody has read yet. */
const relockTail = async (client: PoolClient, storyId: string, order: number): Promise<void> => {
  const { rows } = await client.query<{ last: number }>(
    'SELECT COALESCE(MAX(chapter_order), -1) AS last FROM chapters WHERE story_id = $1',
    [storyId],
  );
  const last = rows[0].last;
  if (last >= order) return;
  await client.query(
    `UPDATE reading_progress
     SET last_chapter_order = $2, current_chapter_order = LEAST(current_chapter_order, $2)
     WHERE story_id = $1 AND last_chapter_order > $2`,
    [storyId, last],
  );
  await client.query(
    'UPDATE external_knowledge SET max_chapter_order = NULL WHERE story_id = $1 AND max_chapter_order >= $2',
    [storyId, order],
  );
};

/**
 * Drop everything derived from the chapter numbered `order`: its graph rows, rendered portraits,
 * summaries and the series links. For a chapter that stops being story content (deleted, or flagged
 * as front matter).
 */
export const purgeChapterDerived = async (
  client: PoolClient,
  storyId: string,
  order: number,
): Promise<void> => {
  await lockStorySeries(client, storyId); // as in remapChapterOrders
  for (const statement of DELETE_CHAPTER_ROWS) {
    // Every statement is story- and chapter-scoped, so both parameters are always bound.
    await client.query(statement, [storyId, order]);
  }
  await invalidateCaches(client, storyId);
  await clearSeriesLinks(client, storyId);
};

/** Clean up after the chapter numbered `order`. Call after its `chapters` row has been deleted. */
export const deleteChapterDerived = async (
  client: PoolClient,
  storyId: string,
  order: number,
): Promise<void> => {
  await purgeChapterDerived(client, storyId, order);
  await relockTail(client, storyId, order);
  await anchorAssets(client, storyId);
};
