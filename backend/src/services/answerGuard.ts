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
import { escapeRegex, isProperName, namesFoundInReadText } from './readText';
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
  series_root_id?: string | null;
  /** Entities joined to this one by a same_as link. */
  partners?: string[];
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

/** Maps an entity to the id standing for its whole series identity (itself when unlinked). */
const seriesIdentities = (rows: EntityNameRow[]): ((id: string) => string) => {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    const up = parent.get(id);
    return up === undefined ? id : find(up);
  };
  const join = (a: string, b: string): void => {
    const [x, y] = [find(a), find(b)];
    if (x !== y) parent.set(x, y);
  };
  for (const r of rows) {
    for (const other of [r.series_root_id, ...(r.partners ?? [])]) if (other) join(r.entity_id, other);
  }
  return find;
};

/** Is `name` a run of whole words within `full` ("Paul" in "Paul Greyrat")? */
const partOf = (name: string, full: string): boolean => ` ${full} `.includes(` ${name} `);

/**
 * Whole-word match. A name with an uppercase letter matches only as written ("Hope" is not "I hope
 * so"); an all-lowercase one matches in any case and must be longer.
 */
const mentions = (text: string, name: string): boolean => {
  const proper = isProperName(name);
  if (name.length < (proper ? MIN_PROPER_NAME_LENGTH : MIN_PLAIN_NAME_LENGTH)) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(name)}(?![\\p{L}\\p{N}_])`, proper ? 'u' : 'iu').test(text);
};

interface Candidate {
  entityId: string;
  name: string;
}

/**
 * Names in `answer` that the graph says the reader has not met: any name of an entity with neither its
 * canonical name nor an alias visible at `boundary` (including every entity of a later or unnumbered
 * volume), or a later name of a visible entity (the masked man's real name). A name that some visible
 * entity also uses is excluded (entities are stored per volume, so a returning character has a row
 * in each), and so is a shorter form of a visible name of the same series identity.
 */
const unmetMentions = (
  answer: string,
  rows: EntityNameRow[],
  storyId: string,
  priorVolumeIds: ReadonlySet<string>,
  boundary: number,
): Candidate[] => {
  const entities = [...groupEntityNames(rows, storyId, priorVolumeIds, boundary)];
  const known = new Set(entities.flatMap(([, names]) => names.visible.map(normalize)));
  const identity = seriesIdentities(rows);
  /** Per series identity: how many rows it has and the names the reader met it under. */
  const series = new Map<string, { rows: number; met: string[] }>();
  for (const [entityId, names] of entities) {
    const key = identity(entityId);
    const group = series.get(key) ?? { rows: 0, met: [] };
    group.rows += 1;
    group.met.push(...names.visible.map(normalize));
    series.set(key, group);
  }
  return entities.flatMap(([entityId, names]) => {
    const unmet = names.visible.length > 0 ? names.future : names.all;
    const group = series.get(identity(entityId));
    const isKnown = (n: string): boolean =>
      known.has(n) || (!!group && group.rows > 1 && group.met.some((full) => partOf(n, full)));
    return unmet
      .filter((n) => !isKnown(normalize(n)) && mentions(answer, n))
      .map((name) => ({ entityId, name }));
  });
};

/**
 * True if `answer` introduces a name the reader has not read: one the graph marks as unmet (see
 * `unmetMentions`) that also occurs nowhere in the text read so far (every chapter of the prior
 * volumes and this one up to `boundary`, front matter excluded). Case rule, for both the answer and
 * the read text: a name with an uppercase letter is case-sensitive (4+ characters), an all-lowercase
 * one case-insensitive (5+ characters). A name already on the page is no leak, whichever entity the
 * graph gives it to. Errors count as a leak.
 */
export const checkFutureEntityMentions = async (
  answer: string,
  storyId: string,
  boundary: number,
): Promise<boolean> => {
  try {
    const volumes = await listSeriesVolumes(storyId);
    const priorVolumeIds = priorVolumesOf(volumes, storyId).map((v) => v.storyId);
    const otherVolumeIds = volumes.map((v) => v.storyId).filter((id) => id !== storyId);
    const { rows } = await pool.query<EntityNameRow>(
      `SELECT e.entity_id, e.story_id, e.canonical_name, e.first_chapter_order, e.series_root_id,
              ARRAY(SELECT CASE WHEN l.entity_a = e.entity_id THEN l.entity_b ELSE l.entity_a END
                      FROM kg_entity_links l
                     WHERE l.entity_a = e.entity_id OR l.entity_b = e.entity_id) AS partners,
              a.alias, a.first_chapter_order AS alias_order
       FROM kg_entities e
       LEFT JOIN kg_entity_aliases a ON a.entity_id = e.entity_id
       WHERE e.story_id = ANY($1::uuid[])`,
      [[storyId, ...otherVolumeIds]],
    );
    const candidates = unmetMentions(answer, rows, storyId, new Set(priorVolumeIds), boundary);
    if (candidates.length === 0) return false;
    const read = await namesFoundInReadText(
      [...new Set(candidates.map((c) => c.name))],
      { storyId, priorVolumeIds, boundary },
    );
    const leak = candidates.find((c) => !read.has(c.name));
    if (!leak) return false;
    logger.warn(
      { entityId: leak.entityId, name: leak.name, storyId, boundary },
      'Answer names an entity the reader has not met',
    );
    return true;
  } catch (err) {
    logger.error({ err, storyId }, 'Future-entity guard failed; treating the answer as a leak');
    return true;
  }
};
