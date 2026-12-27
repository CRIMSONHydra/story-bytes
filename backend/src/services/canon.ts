/**
 * Character canon (M16) — the spoiler-safe visual "truth" about an entity at a chapter boundary.
 * `buildCanon` slices appearance facts to those revealed at or before the boundary and supersedes
 * older facts of the same type (latest chapter wins), then hashes the result. The `canonHash` is the
 * cache key for `generated_images`: an unchanged canon reuses the cached render; new facts (a later
 * chapter) change the hash and trigger a fresh render. Post-boundary facts NEVER enter the canon, so
 * a generated portrait can't leak a future appearance.
 */

import { createHash } from 'crypto';
import { pool } from '../db/pool';
import { scopeParams, seen } from './seriesNodes';
import type { GraphScope } from './spoilerScope';

export interface AppearanceFact {
  chapterOrder: number;
  factType: string;
  value: string;
}

export interface Canon {
  facts: { factType: string; value: string }[];
  canonHash: string;
}

/** `facts` in reading order: the last of each fact_type wins. The hash ignores their order. */
const canonOf = (facts: { factType: string; value: string }[]): Canon => {
  const latest = new Map(facts.map((f) => [f.factType, f]));
  const sorted = [...latest.values()]
    .sort((a, b) => a.factType.localeCompare(b.factType))
    .map((f) => ({ factType: f.factType, value: f.value }));
  const canonHash = createHash('sha256').update(JSON.stringify(sorted)).digest('hex').slice(0, 16);
  return { facts: sorted, canonHash };
};

/** Slice ≤ boundary, supersede by latest chapter per fact_type, and hash (order-independent). */
export const buildCanon = (facts: AppearanceFact[], boundary: number): Canon =>
  canonOf(facts
    .filter((f) => f.chapterOrder <= boundary) // post-boundary trait — never in the canon
    .sort((a, b) => a.chapterOrder - b.chapterOrder));

/**
 * The canon of one character from the appearance facts of all its rows (`entityIds`, one per volume)
 * that the reader has seen. A later volume's fact supersedes an earlier one's.
 */
export const getEntityCanon = async (entityIds: string[], scope: GraphScope): Promise<Canon> => {
  const { rows } = await pool.query<{ fact_type: string; value: string }>(
    `SELECT f.fact_type, f.value
     FROM entity_appearance_facts f
     JOIN kg_entities e ON e.entity_id = f.entity_id
     JOIN stories v ON v.story_id = e.story_id
     WHERE f.entity_id = ANY($4::uuid[]) AND ${seen('e.story_id', 'f.chapter_order')}
     ORDER BY (e.story_id = $1), v.volume_number, f.chapter_order, e.entity_id, f.fact_id`,
    [...scopeParams(scope), entityIds],
  );
  return canonOf(rows.map((r) => ({ factType: r.fact_type, value: r.value })));
};
