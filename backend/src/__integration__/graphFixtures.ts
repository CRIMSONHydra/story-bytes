/** Knowledge-graph, foreshadowing and appearance rows for the canary series. */

import type { Pool } from 'pg';

import { insertRow } from './inserts';

const canary = (tag: string): string => `FUTURE_CANARY_${tag}`;

const insertEntity = (
  pool: Pool,
  storyId: string,
  name: string,
  firstChapter: number,
  description: string,
): Promise<string> => insertRow(pool, 'kg_entities', 'entity_id', {
  story_id: storyId,
  entity_type: 'character',
  canonical_name: name,
  description,
  first_chapter_order: firstChapter,
});

const insertLink = (
  pool: Pool,
  storyId: string,
  setup: number,
  payoff: number,
  fields: {
    setupSummary: string; hint: string; payoffSummary: string; guardStatus?: string; promptVersion?: number;
  },
): Promise<string> => insertRow(pool, 'kg_foreshadow_links', 'link_id', {
  story_id: storyId,
  setup_chapter_order: setup,
  payoff_chapter_order: payoff,
  setup_summary: fields.setupSummary,
  emphasis_hint: fields.hint,
  payoff_summary: fields.payoffSummary,
  extraction_model: 'fixture',
  guard_status: fields.guardStatus ?? 'clean',
  prompt_version: fields.promptVersion ?? 2,
});

const seedThreads = async (pool: Pool, storyId: string): Promise<void> => {
  const open = await insertRow(pool, 'kg_plot_threads', 'thread_id', {
    story_id: storyId, name: 'The Lantern', first_chapter_order: 1,
  });
  const future = await insertRow(pool, 'kg_plot_threads', 'thread_id', {
    story_id: storyId, name: canary('thread_name'), first_chapter_order: 5,
  });
  const beats: [string, number, string, string][] = [
    [open, 1, 'setup', 'The lantern flickers'],
    [open, 5, 'payoff', canary('thread_beat_payoff')],
    [future, 5, 'setup', canary('thread_beat_future')],
  ];
  for (const [threadId, order, kind, description] of beats) {
    await insertRow(pool, 'kg_thread_beats', 'beat_id', {
      thread_id: threadId, chapter_order: order, beat_kind: kind, description,
    });
  }
};

const seedForeshadowing = async (pool: Pool, storyId: string): Promise<void> => {
  // Live link: the payoff must stay server-side.
  await insertLink(pool, storyId, 2, 5, {
    setupSummary: 'Aria notices soot on the lantern',
    hint: 'Keep an eye on the soot',
    payoffSummary: canary('payoff_summary'),
  });
  // S7: the leak guard rejected this link, yet its setup summary (written with payoff knowledge) is stored.
  await insertLink(pool, storyId, 1, 5, {
    setupSummary: canary('blocked_setup_summary'),
    hint: 'Keep an eye on this detail',
    payoffSummary: 'The lantern breaks',
    guardStatus: 'blocked',
  });
  // S7: a pre-guard link defaults to 'clean' but its setup summary was never checked.
  await insertLink(pool, storyId, 1, 6, {
    setupSummary: canary('blocked_setup_summary_legacy'),
    hint: 'Keep an eye on this other detail',
    payoffSummary: 'The lantern is lost',
    promptVersion: 1,
  });
  // Setup the reader has not reached yet.
  await insertLink(pool, storyId, 4, 6, {
    setupSummary: canary('future_setup_summary'),
    hint: canary('future_hint'),
    payoffSummary: canary('future_payoff_summary'),
  });
};

export const seedGraph = async (
  pool: Pool,
  storyId: string,
): Promise<{ visibleEntityId: string; futureEntityId: string }> => {
  const aria = await insertEntity(pool, storyId, 'Aria', 1, 'A young scout');
  const bram = await insertEntity(pool, storyId, 'Bram', 2, 'A ferryman');
  const future = await insertEntity(pool, storyId, canary('entity_name'), 5, canary('entity_description'));

  for (const [alias, order] of [['The Scout', 1], [canary('alias'), 5]] as const) {
    await insertRow(pool, 'kg_entity_aliases', 'alias_id', {
      entity_id: aria, alias, first_chapter_order: order,
    });
  }
  for (const [order, description] of [[2, 'Exhausted but travelling'], [5, canary('entity_state')]] as const) {
    await insertRow(pool, 'kg_entity_states', 'state_id', { entity_id: aria, chapter_order: order, description });
  }

  const relationships: [string, string, string, string, number][] = [
    [aria, bram, 'travels_with', 'They share a boat', 2],
    [bram, aria, canary('relationship_label'), canary('relationship_description'), 5],
    // Opened early, but its other end is not revealed yet.
    [aria, future, canary('edge_to_future_label'), canary('edge_to_future_description'), 1],
  ];
  for (const [source, target, type, description, from] of relationships) {
    await insertRow(pool, 'kg_relationships', 'rel_id', {
      story_id: storyId, source_entity_id: source, target_entity_id: target,
      rel_type: type, description, valid_from_chapter: from,
    });
  }

  for (const [order, title] of [[2, 'The crossing'], [5, canary('event_title')]] as const) {
    const eventId = await insertRow(pool, 'kg_events', 'event_id', {
      story_id: storyId, chapter_order: order, title, description: `${title} happens`,
    });
    await pool.query('INSERT INTO kg_event_participants (event_id, entity_id) VALUES ($1, $2)', [eventId, aria]);
  }

  for (const [order, quote] of [[1, 'Aria lit the lantern'], [5, canary('evidence_quote')]] as const) {
    await insertRow(pool, 'kg_evidence', 'evidence_id', {
      subject_type: 'entity', subject_id: aria, story_id: storyId, chapter_order: order, quote,
    });
  }

  await insertRow(pool, 'entity_appearance_facts', 'fact_id', {
    entity_id: aria, chapter_order: 5, fact_type: 'hair', value: canary('appearance_fact'),
  });
  await insertRow(pool, 'generated_images', 'image_id', {
    entity_id: aria, canon_hash: 'future-canon', prompt: canary('image_prompt'), model: 'fixture',
  });

  await seedThreads(pool, storyId);
  await seedForeshadowing(pool, storyId);
  return { visibleEntityId: aria, futureEntityId: future };
};

/** `member` is the same character as `root`, an entity of an earlier volume (what relinking writes). */
export const linkSameAs = async (pool: Pool, root: string, member: string): Promise<void> => {
  const [a, b] = [root, member].sort();
  await pool.query('INSERT INTO kg_entity_links (entity_a, entity_b) VALUES ($1, $2)', [a, b]);
  await pool.query('UPDATE kg_entities SET series_root_id = $1 WHERE entity_id = $2', [root, member]);
};

/** The first volume's graph: the current volume's Aria is the same person, and Tam never returns. */
export const seedFirstVolumeGraph = async (pool: Pool, storyId: string, currentAria: string): Promise<void> => {
  const aria = await insertEntity(pool, storyId, 'Aria', 1, 'An orphan');
  const tam = await insertEntity(pool, storyId, 'Old Tam', 1, 'A lamplighter');
  await linkSameAs(pool, aria, currentAria);
  await insertRow(pool, 'kg_entity_states', 'state_id', {
    entity_id: aria, chapter_order: 2, description: 'Learning the lamps',
  });
  await insertRow(pool, 'kg_relationships', 'rel_id', {
    story_id: storyId, source_entity_id: aria, target_entity_id: tam,
    rel_type: 'apprentice_of', description: 'Tam teaches her', valid_from_chapter: 1,
  });
};

/** Volume 3, one past the one being read: a new face, and more about a known one. */
export const seedNextVolumeGraph = async (pool: Pool, storyId: string, currentAria: string): Promise<void> => {
  const stranger = await insertEntity(pool, storyId, canary('vol3_entity'), 0, canary('vol3_description'));
  const aria = await insertEntity(pool, storyId, 'Aria', 0, canary('vol3_aria_description'));
  const { rows } = await pool.query<{ root: string }>(
    'SELECT series_root_id AS root FROM kg_entities WHERE entity_id = $1', [currentAria],
  );
  await linkSameAs(pool, rows[0].root, aria);
  await insertRow(pool, 'kg_entity_aliases', 'alias_id', {
    entity_id: aria, alias: canary('vol3_alias'), first_chapter_order: 0,
  });
  await insertRow(pool, 'kg_entity_states', 'state_id', {
    entity_id: aria, chapter_order: 0, description: canary('vol3_state'),
  });
  await insertRow(pool, 'kg_relationships', 'rel_id', {
    story_id: storyId, source_entity_id: aria, target_entity_id: stranger,
    rel_type: canary('vol3_edge'), valid_from_chapter: 0,
  });
};

/** A later volume's graph: nothing here may surface while reading an earlier one. */
export const seedLaterVolumeGraph = async (pool: Pool, storyId: string): Promise<void> => {
  await insertEntity(pool, storyId, canary('later_volume_entity'), 0, canary('later_volume_entity_description'));
  await insertLink(pool, storyId, 0, 2, {
    setupSummary: canary('later_volume_setup_summary'),
    hint: canary('later_volume_hint'),
    payoffSummary: canary('later_volume_payoff_summary'),
  });
};
