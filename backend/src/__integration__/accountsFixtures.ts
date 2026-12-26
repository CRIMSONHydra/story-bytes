/**
 * Two libraries with identically titled series. Every text column of account A carries
 * `ACCOUNT_A_CANARY`, so a sweep of account B's responses names any leak.
 */

import { randomUUID } from 'crypto';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import type { Pool } from 'pg';

import { seedCanaryStory, type CanaryStory } from './fixtures';
import { insertRow } from './inserts';

export const A_CANARY = 'ACCOUNT_A_CANARY';
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

const IN_STORIES = 'story_id = ANY($1::uuid[])';
const IN_CHAPTERS = `chapter_id IN (SELECT chapter_id FROM chapters WHERE ${IN_STORIES})`;
const IN_ENTITIES = `entity_id IN (SELECT entity_id FROM kg_entities WHERE ${IN_STORIES})`;

/**
 * Every free-text column of account A, per table, with how the table reaches `stories`. Story title
 * and series stay unmarked: both libraries must hold the same ones.
 */
const MARKED: [table: string, columns: string[], storyScope: string][] = [
  ['chapters', ['title', 'aggregated_text'], IN_STORIES],
  ['chapter_blocks', ['text_content', 'image_alt'], IN_CHAPTERS],
  ['assets', ['visual_description', 'ocr_text'], IN_STORIES],
  ['external_knowledge', ['content', 'source_url'], IN_STORIES],
  ['chapter_summaries', ['summary_text'], IN_STORIES],
  ['theory_submissions', ['source_url', 'error'], IN_STORIES],
  ['kg_entities', ['canonical_name', 'description'], IN_STORIES],
  ['kg_entity_aliases', ['alias'], IN_ENTITIES],
  ['kg_entity_states', ['description', 'status'], IN_ENTITIES],
  ['entity_appearance_facts', ['value'], IN_ENTITIES],
  ['kg_relationships', ['rel_type', 'description'], IN_STORIES],
  ['kg_events', ['title', 'description', 'event_type'], IN_STORIES],
  ['kg_event_participants', ['role'], IN_ENTITIES],
  ['kg_evidence', ['quote'], IN_STORIES],
  ['kg_plot_threads', ['name', 'description'], IN_STORIES],
  ['kg_thread_beats', ['description'], `thread_id IN (SELECT thread_id FROM kg_plot_threads WHERE ${IN_STORIES})`],
  ['kg_foreshadow_links', ['setup_summary', 'emphasis_hint', 'payoff_summary'], IN_STORIES],
];

export interface Library {
  accountId: string;
  story: CanaryStory;
  profileId: string;
  assetId: string;
  imageId: string;
  submissionId: string;
  jobId: string;
  traceId: string;
  chapterId: string;
}

/** Seed the canary series into `accountId`'s library, with one of each object that has an id. */
export const seedLibrary = async (
  pool: Pool,
  dataDir: string,
  accountId: string,
  series: string,
  marker: string,
): Promise<Library> => {
  // The seeder writes reading progress for the local default profile; each library needs its own.
  await pool.query('DELETE FROM reading_progress');
  const story = await seedCanaryStory(pool);
  const ids = story.seriesIds;

  await pool.query('UPDATE stories SET account_id = $2 WHERE story_id = ANY($1::uuid[])', [ids, accountId]);
  // Identical titles and series across libraries.
  await pool.query(
    `UPDATE stories SET series_title = $2::text, title = $2::text || ', Vol. ' || volume_number
     WHERE story_id = ANY($1::uuid[])`,
    [ids, series],
  );
  if (marker) {
    for (const [table, columns, scope] of MARKED) {
      const set = columns.map((c) => `${c} = '${marker} ' || COALESCE(${c}, '')`).join(', ');
      await pool.query(`UPDATE ${table} SET ${set} WHERE ${scope}`, [ids]);
    }
    await pool.query(
      `UPDATE stories SET authors = ARRAY[$2::text] WHERE ${IN_STORIES}`, [ids, `${marker} author`],
    );
    await pool.query(
      `UPDATE assets SET enriched_metadata = jsonb_build_object('characters', ARRAY[$2::text]) WHERE ${IN_STORIES}`,
      [ids, `${marker} character`],
    );
  }

  const profileId = await insertRow(pool, 'users', 'user_id', {
    display_name: `${marker || 'B'} reader`, account_id: accountId,
  });
  await pool.query('UPDATE reading_progress SET user_id = $1', [profileId]);
  await pool.query('UPDATE theory_submissions SET user_id = $1 WHERE story_id = ANY($2::uuid[])', [profileId, ids]);

  const { rows: chapters } = await pool.query<{ chapter_id: string }>(
    'SELECT chapter_id FROM chapters WHERE story_id = $1 AND chapter_order = 1', [story.storyId],
  );
  const assetId = await insertRow(pool, 'assets', 'asset_id', {
    story_id: story.storyId,
    href: `byid-${randomUUID()}.png`,
    binary_data: Buffer.from(`${marker} asset bytes`),
    first_chapter_order: 1,
  });
  await mkdir(join(dataDir, 'generated'), { recursive: true });
  const file = `generated/${randomUUID()}.png`;
  await writeFile(join(dataDir, file), Buffer.concat([PNG, Buffer.from(marker)]));
  const imageId = await insertRow(pool, 'generated_images', 'image_id', {
    entity_id: story.visibleEntityId, canon_hash: randomUUID(), file_path: file,
    prompt: `${marker} prompt`, model: 'fixture',
  });
  const { rows: submissions } = await pool.query<{ submission_id: string }>(
    'SELECT submission_id FROM theory_submissions WHERE story_id = $1', [story.storyId],
  );
  const jobId = randomUUID();
  await pool.query(
    `INSERT INTO ingest_jobs (job_id, filename, status, story_id, account_id, error)
     VALUES ($1, $2, 'completed', $3, $4, $5)`,
    [jobId, `${marker} book.epub`, story.storyId, accountId, `${marker} warning`],
  );
  await pool.query(
    `INSERT INTO job_events (job_id, queue, event, message) VALUES ($1, 'ingest', 'completed', $2)`,
    [jobId, `${marker} event`],
  );
  const traceId = randomUUID();
  await pool.query(
    'INSERT INTO rag_traces (trace_id, story_id, query, answer) VALUES ($1, $2, $3, $3)',
    [traceId, story.storyId, `${marker} trace`],
  );

  return {
    accountId, story, profileId, assetId, imageId, jobId, traceId,
    submissionId: submissions[0].submission_id, chapterId: chapters[0].chapter_id,
  };
};
