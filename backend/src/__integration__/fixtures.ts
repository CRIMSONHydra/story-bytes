/**
 * Seeds a three-volume series with `FUTURE_CANARY_<tag>` strings planted everywhere a reader at
 * `boundary` of volume 2 must not see. Tags name the planting site so a failure says what leaked.
 *
 *   Vol. 1  chapters 1-2, fully read
 *   Vol. 2  chapters 0-6 (0 is a table of contents), boundary 3   <- the story being read
 *   Vol. 3  knowledge graph only
 *   Vol. 10 chapters 1-2, a LATER volume that sorts before "Vol. 2" by title
 *
 * Text without a canary (`PAST_MARKER`, names like Aria) is legitimately visible.
 */

import { randomUUID } from 'crypto';
import type { Pool } from 'pg';

import { SUMMARY_CACHE_KEY } from '../services/promptBuilder';
import { seedFirstVolumeGraph, seedGraph, seedLaterVolumeGraph, seedNextVolumeGraph } from './graphFixtures';
import { insertAsset, insertChapter, insertKnowledge, insertRow } from './inserts';
import { BENIGN_SEED } from './vectors';

export { FAKE_VECTOR } from './vectors';

export const CANARY = 'FUTURE_CANARY';
export const PAST_MARKER = 'PAST_MARKER';
export const BOUNDARY = 3;
const DEFAULT_USER = '00000000-0000-0000-0000-000000000001';

export const canary = (tag: string): string => `${CANARY}_${tag}`;

export interface CanaryStory {
  storyId: string;
  /** [Vol. 1, Vol. 2, Vol. 3, Vol. 10] in true reading order. */
  seriesIds: string[];
  boundary: number;
  canary: string;
  pastChapterId: string;
  visibleEntityId: string;
  futureEntityId: string;
}

export interface SeedOptions {
  /** false leaves volume_number NULL, which is what ingestion writes today. Default true. */
  volumeNumbers?: boolean;
}

const insertStory = async (
  pool: Pool,
  series: string,
  volume: number,
  withNumber: boolean,
): Promise<string> => insertRow(pool, 'stories', 'story_id', {
  external_id: `${series}-${volume}`,
  title: `${series}, Vol. ${volume}`,
  series_title: series,
  volume_number: withNumber ? volume : null,
});

const seedFirstVolume = async (pool: Pool, storyId: string): Promise<void> => {
  for (const order of [1, 2]) {
    await insertChapter(pool, storyId, order, {
      title: `Vol One Chapter ${order}`,
      text: `${PAST_MARKER}_vol1 Aria lit the lantern in the first volume, chapter ${order}.`,
    });
  }
};

const seedCurrentVolume = async (pool: Pool, storyId: string, hrefPrefix: string): Promise<string> => {
  await insertChapter(pool, storyId, 0, {
    title: 'Table of Contents',
    text: `Contents: the lantern. ${canary('toc_listing')}`,
    frontMatter: true,
    ranksFirst: true,
  });

  // Unique per series: assets.href is globally unique.
  const futureImage = `${canary('block_image_src')}/${hrefPrefix}.jpg`;

  let pastChapterId = '';
  for (let order = 1; order <= BOUNDARY; order++) {
    const id = await insertChapter(pool, storyId, order, {
      title: `Past Chapter ${order}`,
      text: `${PAST_MARKER}_vol2 Aria carried the lantern through chapter ${order}.`,
    });
    if (order === 1) pastChapterId = id;
  }

  for (let order = BOUNDARY + 1; order <= 6; order++) {
    await insertChapter(pool, storyId, order, {
      title: canary('future_title'),
      text: `Aria lantern ${canary('chapter_text')}`,
      blockText: `Aria lantern ${canary('block_text')}`,
      imageSrc: order === 5 ? futureImage : undefined,
      ranksFirst: true,
    });
  }

  // Already-read illustration: the only asset a reader at the boundary should be offered.
  // Image search is ranked by similarity: every forbidden asset below carries the query's own vector
  // (nearest), this one a farther vector, so a broken boundary filter puts a canary above it.
  await insertAsset(pool, storyId, `${hrefPrefix}/past.jpg`, `${PAST_MARKER}_asset`, 1, BENIGN_SEED);
  // S5: no anchoring chapter at all.
  await insertAsset(pool, storyId, `${hrefPrefix}/orphan.jpg`, canary('asset_null_chapter'), null);
  // S5: anchored past the boundary, but no image block links it to a chapter.
  await insertAsset(pool, storyId, `${hrefPrefix}/unlinked.jpg`, canary('asset_unlinked_future'), 5);
  // Anchored past the boundary and referenced by the chapter 5 image block.
  await insertAsset(pool, storyId, futureImage, canary('asset_linked_future'), 5);

  await insertKnowledge(pool, storyId, `${PAST_MARKER}_theory about the lantern`, BOUNDARY);
  await insertKnowledge(pool, storyId, canary('knowledge_future'), 5);
  await insertKnowledge(pool, storyId, canary('knowledge_unclassified'), null);

  await insertRow(pool, 'chapter_summaries', 'summary_id', {
    story_id: storyId,
    up_to_chapter: 6,
    summary_text: canary('cached_summary'),
    model: SUMMARY_CACHE_KEY,
  });
  await pool.query(
    'INSERT INTO reading_progress (user_id, story_id, last_chapter_order) VALUES ($1, $2, $3)',
    [DEFAULT_USER, storyId, BOUNDARY],
  );
  await insertRow(pool, 'theory_submissions', 'submission_id', {
    story_id: storyId,
    user_id: DEFAULT_USER,
    source_url: 'https://example.test/submission',
    status: 'completed',
    chunks_kept: 1,
  });
  return pastChapterId;
};

const seedLaterVolume = async (pool: Pool, storyId: string, hrefPrefix: string): Promise<void> => {
  for (const order of [1, 2]) {
    await insertChapter(pool, storyId, order, {
      title: canary('later_volume_title'),
      text: `Aria lantern ${canary('later_volume_chapter_text')}`,
      blockText: `Aria lantern ${canary('later_volume_block_text')}`,
      ranksFirst: true,
    });
  }
  await insertAsset(pool, storyId, `${hrefPrefix}/later.jpg`, canary('later_volume_asset'), 1);
  await insertKnowledge(pool, storyId, canary('later_volume_knowledge'), 1);
  await seedLaterVolumeGraph(pool, storyId);
};

export const seedCanaryStory = async (pool: Pool, opts: SeedOptions = {}): Promise<CanaryStory> => {
  const numbered = opts.volumeNumbers ?? true;
  const series = `Canary Saga ${randomUUID().slice(0, 8)}`;
  const first = await insertStory(pool, series, 1, numbered);
  const current = await insertStory(pool, series, 2, numbered);
  const next = await insertStory(pool, series, 3, numbered);
  const later = await insertStory(pool, series, 10, numbered);

  await seedFirstVolume(pool, first);
  const pastChapterId = await seedCurrentVolume(pool, current, series);
  const { visibleEntityId, futureEntityId } = await seedGraph(pool, current);
  await seedFirstVolumeGraph(pool, first, visibleEntityId);
  await seedNextVolumeGraph(pool, next, visibleEntityId);
  await seedLaterVolume(pool, later, series);

  return {
    storyId: current,
    seriesIds: [first, current, next, later],
    boundary: BOUNDARY,
    canary: CANARY,
    pastChapterId,
    visibleEntityId,
    futureEntityId,
  };
};
