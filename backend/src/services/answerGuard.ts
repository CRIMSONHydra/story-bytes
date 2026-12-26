/**
 * Answer guards. Both fail CLOSED: any error is treated as a leak.
 *
 * `checkFutureEntityMentions` is lexical (no model call) and runs on every chat answer and summary.
 *
 * `checkPayoffLeak` (plan §2.14.4, M10b): given generated prose and a set of spoiler payoff summaries the reader must not learn yet, decide
 * whether the prose reveals or lets the reader infer any of them. Used by the foreshadowing chat
 * mode as a runtime backstop against the model reconstructing a payoff from the setup + its own
 * training data on a popular series.
 */

import { pool } from '../db/pool';
import { generateJson } from './llm';
import { logger } from './logger';
import { listSeriesVolumes, priorVolumesOf } from './spoilerScope';

export const GUARD_SYSTEM =
  'You are a spoiler-safety guard. Decide whether a passage reveals or lets a reader infer any of ' +
  'the hidden future facts provided. Naming an entity that already appears is fine; revealing an ' +
  'OUTCOME (a death, identity, betrayal, or twist) from the hidden facts is a leak.';

export const buildGuardPrompt = (text: string, payoffs: string[]): string =>
  `PASSAGE (shown to the reader):\n${text}\n\n` +
  `HIDDEN FUTURE FACTS (the reader must NOT learn these yet):\n` +
  payoffs.map((p, i) => `${i + 1}. ${p}`).join('\n') +
  `\n\nReturn STRICT JSON: {"leaks": true|false, "reason": "short"}.`;

export interface GuardResult {
  leaks: boolean;
  reason?: string;
}

/**
 * Returns true if `text` leaks any of `payoffSummaries`. With no payoffs there is nothing to leak
 * (returns false). On any error, returns true (fail closed).
 */
export const checkPayoffLeak = async (
  text: string,
  payoffSummaries: string[],
): Promise<boolean> => {
  if (!text || payoffSummaries.length === 0) return false;
  try {
    const data = await generateJson(buildGuardPrompt(text, payoffSummaries), {
      tier: 'lite',
      systemInstruction: GUARD_SYSTEM,
    });
    if (!data || typeof data.leaks !== 'boolean') return true;
    return data.leaks;
  } catch {
    return true;
  }
};

/** Shorter names ("Zed", "Roa") collide with ordinary words too often to block on. */
const MIN_PROPER_NAME_LENGTH = 4;
/** All-lowercase names have no proper-noun form to tell them from prose, so they must be longer. */
const MIN_PLAIN_NAME_LENGTH = 5;

interface EntityNameRow {
  entity_id: string;
  story_id: string;
  canonical_name: string;
  first_chapter_order: number;
  alias: string | null;
  alias_order: number | null;
}

interface EntityNames {
  /** Every name and alias. */
  all: string[];
  /** The ones the reader has already met. */
  visible: string[];
  /** Names first used past the boundary: an identity reveal, even for a known entity. */
  future: string[];
}

/**
 * Group name rows per entity. Everything in a prior volume has been read; in the current volume, what
 * lies within the boundary; nothing of any other volume (later or unnumbered).
 */
const groupEntityNames = (
  rows: EntityNameRow[],
  storyId: string,
  priorVolumeIds: ReadonlySet<string>,
  boundary: number,
): Map<string, EntityNames> => {
  const entities = new Map<string, EntityNames>();
  for (const r of rows) {
    const read = priorVolumeIds.has(r.story_id);
    const current = r.story_id === storyId;
    const reached = (order: number | null): boolean =>
      read || (current && order !== null && order <= boundary);
    let names = entities.get(r.entity_id);
    if (!names) {
      const canonical = r.canonical_name;
      names = reached(r.first_chapter_order)
        ? { all: [canonical], visible: [canonical], future: [] }
        : { all: [canonical], visible: [], future: [canonical] };
      entities.set(r.entity_id, names);
    }
    if (r.alias === null) continue;
    names.all.push(r.alias);
    (reached(r.alias_order) ? names.visible : names.future).push(r.alias);
  }
  return entities;
};

const normalize = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase();

/** Whole-word match. A capitalised name matches only as written ("Hope" is not "I hope so"). */
const mentions = (text: string, name: string): boolean => {
  const proper = /\p{Lu}/u.test(name);
  if (name.length < (proper ? MIN_PROPER_NAME_LENGTH : MIN_PLAIN_NAME_LENGTH)) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, proper ? 'u' : 'iu').test(text);
};

/**
 * True if `answer` names something the reader has not met: any name of an entity with neither its
 * canonical name nor an alias visible at `boundary` (including every entity of a later or unnumbered
 * volume), or a later name of a visible entity (the masked man's real name). A name that some visible
 * entity also uses is not a leak (entities are stored per volume, so a returning character has a row
 * in each). Errors count as a leak.
 */
export const checkFutureEntityMentions = async (
  answer: string,
  storyId: string,
  boundary: number,
): Promise<boolean> => {
  try {
    const volumes = await listSeriesVolumes(storyId);
    const priorVolumeIds = new Set(priorVolumesOf(volumes, storyId).map((v) => v.storyId));
    const otherVolumeIds = volumes.map((v) => v.storyId).filter((id) => id !== storyId);
    const { rows } = await pool.query<EntityNameRow>(
      `SELECT e.entity_id, e.story_id, e.canonical_name, e.first_chapter_order,
              a.alias, a.first_chapter_order AS alias_order
       FROM kg_entities e
       LEFT JOIN kg_entity_aliases a ON a.entity_id = e.entity_id
       WHERE e.story_id = ANY($1::uuid[])`,
      [[storyId, ...otherVolumeIds]],
    );
    const entities = [...groupEntityNames(rows, storyId, priorVolumeIds, boundary)];
    const known = new Set(entities.flatMap(([, names]) => names.visible.map(normalize)));
    for (const [entityId, names] of entities) {
      const unmet = names.visible.length > 0 ? names.future : names.all;
      const leaked = unmet.some((n) => !known.has(normalize(n)) && mentions(answer, n));
      if (leaked) {
        logger.warn({ entityId, storyId, boundary }, 'Answer names an entity the reader has not met');
        return true;
      }
    }
    return false;
  } catch (err) {
    logger.error({ err, storyId }, 'Future-entity guard failed; treating the answer as a leak');
    return true;
  }
};
