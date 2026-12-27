/**
 * Reader queries over the series graph (plan §2.14, M15): graph, entities, cast and chat context.
 * What a reader may see is decided in seriesNodes.ts; everything here works from that view.
 */

import { pool } from '../db/pool';
import {
  byPosition, loadSeriesView, scopeParams, seen, volumeOf,
  type GraphEdge, type GraphEntity, type Position, type SeriesNode,
} from './seriesNodes';
import type { GraphScope } from './spoilerScope';

export type { GraphEdge, GraphEntity } from './seriesNodes';

export interface GraphData {
  entities: GraphEntity[];
  edges: GraphEdge[];
  generatedUpTo: number;
}

const toEntity = (node: SeriesNode): GraphEntity => ({
  entityId: node.entityId,
  entityType: node.entityType,
  name: node.name,
  aliases: node.aliases,
  latestState: node.latestState,
  firstChapter: node.firstChapter,
  ...(node.volume === undefined ? {} : { volume: node.volume }),
  degree: node.degree,
});

/** Best connected first, then earliest met (prior volumes come before the current one). */
const byProminence = (a: SeriesNode, b: SeriesNode): number =>
  b.degree - a.degree
  || (a.volume ?? Number.MAX_SAFE_INTEGER) - (b.volume ?? Number.MAX_SAFE_INTEGER)
  || a.firstChapter - b.firstChapter;

/** Does this story or a prior volume have any graph data at all? Drives empty-state UX. */
export const storyHasGraph = async (scope: GraphScope): Promise<boolean> => {
  const result = await pool.query(
    'SELECT 1 FROM kg_entities WHERE story_id = ANY($1::uuid[]) LIMIT 1', [scopeParams(scope)[1]],
  );
  return (result.rowCount ?? 0) > 0;
};

/** The volume an entity's row belongs to, or null if there is no such entity. */
export const getEntityStoryId = async (entityId: string): Promise<string | null> => {
  const result = await pool.query<{ story_id: string }>(
    'SELECT story_id FROM kg_entities WHERE entity_id = $1', [entityId],
  );
  return result.rows[0]?.story_id ?? null;
};

/** Full spoiler-safe graph slice for the browsable graph page. */
export const getSeriesGraph = async (scope: GraphScope, types?: string[]): Promise<GraphData> => {
  const { nodes, edges } = await loadSeriesView(scope);
  const wanted = types && types.length > 0 ? new Set(types) : null;
  return {
    entities: nodes.filter((n) => !wanted || wanted.has(n.entityType)).sort(byProminence).map(toEntity),
    edges,
    generatedUpTo: scope.maxChapterOrder,
  };
};

/** Entity list / search for pickers. `q` matches only reader-visible names and aliases. */
export const searchEntities = async (
  scope: GraphScope,
  q?: string,
  type?: string,
  limit = 30,
): Promise<GraphEntity[]> => {
  const needle = q?.trim().toLowerCase();
  const { nodes } = await loadSeriesView(scope);
  return nodes
    .filter((n) => !type || n.entityType === type)
    .filter((n) => !needle || [n.name, ...n.aliases].some((name) => name.toLowerCase().includes(needle)))
    .sort(byProminence)
    .slice(0, limit)
    .map(toEntity);
};

export interface EntityDetail {
  entity: {
    entityId: string; entityType: string; name: string;
    aliases: string[]; description: string | null; firstChapter: number; volume?: number;
  };
  states: { chapter: number; description: string; status: string | null; volume?: number }[];
  edges: GraphEdge[];
  events: {
    eventId: string; chapter: number; title: string; eventType: string | null; role: string; volume?: number;
  }[];
  evidence: {
    chapter: number; quote: string | null; blockId: string | null; volume?: number;
    /** The volume holding the quote, when it is not the one being read. */
    storyId?: string;
  }[];
}

interface PositionRow {
  story_id: string;
  volume_number: number | null;
  chapter_order: number;
}

/** Rows of the node's members that the reader has seen, in reading order. $4 = member ids. */
const memberRows = async <T extends PositionRow>(
  sql: string,
  scope: GraphScope,
  memberIds: string[],
): Promise<{ row: T; position: Position }[]> => {
  const result = await pool.query<T>(sql, [...scopeParams(scope), memberIds]);
  const order = byPosition(scope);
  return result.rows
    .map((row) => ({
      row,
      position: { storyId: row.story_id, volumeNumber: row.volume_number, chapter: row.chapter_order },
    }))
    .sort((a, b) => order(a.position, b.position));
};

const STATE_ROWS = `
  SELECT e.story_id, v.volume_number, st.chapter_order, st.description, st.status
  FROM kg_entity_states st
  JOIN kg_entities e ON e.entity_id = st.entity_id
  JOIN stories v ON v.story_id = e.story_id
  WHERE st.entity_id = ANY($4::uuid[]) AND ${seen('e.story_id', 'st.chapter_order')}`;

const EVENT_ROWS = `
  SELECT ev.story_id, v.volume_number, ev.chapter_order, ev.event_id, ev.title, ev.event_type, p.role
  FROM kg_event_participants p
  JOIN kg_events ev ON ev.event_id = p.event_id
  JOIN stories v ON v.story_id = ev.story_id
  WHERE p.entity_id = ANY($4::uuid[]) AND ${seen('ev.story_id', 'ev.chapter_order')}`;

const EVIDENCE_ROWS = `
  SELECT ev.story_id, v.volume_number, ev.chapter_order, ev.quote, ev.block_id
  FROM kg_evidence ev
  JOIN stories v ON v.story_id = ev.story_id
  WHERE ev.subject_type = 'entity' AND ev.subject_id = ANY($4::uuid[])
    AND ${seen('ev.story_id', 'ev.chapter_order')}`;

/**
 * Full detail for the character `entityId` belongs to, or null if it does not exist or is not yet
 * revealed to this reader.
 */
export const getEntityDetail = async (
  entityId: string,
  scope: GraphScope,
): Promise<EntityDetail | null> => {
  const { nodes, edges } = await loadSeriesView(scope);
  const node = nodes.find((n) => n.memberIds.includes(entityId));
  if (!node) return null; // existence itself is a spoiler

  const [states, events, evidence] = await Promise.all([
    memberRows<PositionRow & { description: string; status: string | null }>(STATE_ROWS, scope, node.memberIds),
    memberRows<PositionRow & { event_id: string; title: string; event_type: string | null; role: string }>(
      EVENT_ROWS, scope, node.memberIds),
    memberRows<PositionRow & { quote: string | null; block_id: string | null }>(
      EVIDENCE_ROWS, scope, node.memberIds),
  ]);
  // Two rows of one character can both take part in an event.
  const uniqueEvents = new Map(events.map((e) => [e.row.event_id, e]));

  return {
    entity: {
      entityId: node.entityId, entityType: node.entityType, name: node.name, aliases: node.aliases,
      description: node.description, firstChapter: node.firstChapter,
      ...(node.volume === undefined ? {} : { volume: node.volume }),
    },
    states: states.map(({ row, position }) => ({
      chapter: row.chapter_order, description: row.description, status: row.status,
      ...volumeOf(scope, position),
    })),
    edges: edges.filter((e) => e.sourceId === node.entityId || e.targetId === node.entityId),
    events: [...uniqueEvents.values()].map(({ row, position }) => ({
      eventId: row.event_id, chapter: row.chapter_order, title: row.title, eventType: row.event_type,
      role: row.role, ...volumeOf(scope, position),
    })),
    evidence: evidence.map(({ row, position }) => ({
      chapter: row.chapter_order, quote: row.quote, blockId: row.block_id,
      ...volumeOf(scope, position),
      ...(row.story_id === scope.storyId ? {} : { storyId: row.story_id }),
    })),
  };
};

/** Revealed characters, best connected first. */
export const getMainCast = async (scope: GraphScope, limit = 6) => {
  const { nodes } = await loadSeriesView(scope);
  return nodes
    .filter((n) => n.entityType === 'character')
    .sort(byProminence)
    .slice(0, limit)
    .map((n) => ({
      entityId: n.entityId, name: n.name, entityType: n.entityType, latestState: n.latestState,
    }));
};

export interface NamedEdge {
  sourceId: string;
  targetId: string;
  sourceName: string;
  targetName: string;
  relType: string;
  description: string | null;
  sinceChapter: number;
  untilChapter: number | null;
  sinceVolume?: number;
  untilVolume?: number;
}

/**
 * GraphRAG context: the characters the query names (whole words, visible names and aliases only) and
 * their directly visible relationships, newest first, with neighbour names resolved.
 */
export const linkGraph = async (
  query: string,
  scope: GraphScope,
  entityLimit = 6,
  edgeLimit = 25,
): Promise<{ entities: GraphEntity[]; edges: NamedEdge[] }> => {
  const { nodes, edges } = await loadSeriesView(scope);
  const q = ` ${query.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ')} `;
  const linked = nodes
    .filter((n) => [n.name, ...n.aliases].some((name) => {
      const key = name.trim().toLowerCase();
      return key.length >= 3 && q.includes(` ${key} `); // shorter ones are noise like "he", "it"
    }))
    .slice(0, entityLimit);
  const ids = new Set(linked.map((n) => n.entityId));
  const names = new Map(nodes.map((n) => [n.entityId, n.name]));
  return {
    entities: linked.map(toEntity),
    edges: edges
      .filter((e) => ids.has(e.sourceId) || ids.has(e.targetId))
      // The view lists them in reading order; the limit should cut the oldest.
      .reverse()
      .slice(0, edgeLimit)
      .map(({ relId: _relId, ...edge }) => ({
        ...edge, sourceName: names.get(edge.sourceId) ?? '', targetName: names.get(edge.targetId) ?? '',
      })),
  };
};
