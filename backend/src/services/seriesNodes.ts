/**
 * The series graph as one reader sees it: every prior volume in full, plus the current volume up to
 * the boundary, with the per-volume rows of one character collapsed into a single node. Rows of a
 * later or unnumbered volume are never selected, so nothing here can come from one.
 *
 * Chapter numbers restart in each volume: anything from a prior volume carries `volume`.
 */

import { pool } from '../db/pool';
import type { GraphScope } from './spoilerScope';

/**
 * SQL predicate for "the reader has seen this row". Binds $1 current story, $2 current + prior
 * stories, $3 boundary (see scopeParams).
 */
export const seen = (story: string, chapter: string): string =>
  `(${story} = ANY($2::uuid[]) AND (${story} <> $1 OR ${chapter} <= $3))`;

export const scopeParams = (scope: GraphScope): [string, string[], number] => [
  scope.storyId, [...scope.priorVolumeIds, scope.storyId], scope.maxChapterOrder,
];

/** Where a fact sits in reading order. `volumeNumber` is only needed to order prior volumes. */
export interface Position {
  storyId: string;
  volumeNumber: number | null;
  chapter: number;
}

export const byPosition = (scope: GraphScope) => (a: Position, b: Position): number => {
  const rank = (p: Position): number =>
    (p.storyId === scope.storyId ? Number.MAX_SAFE_INTEGER : p.volumeNumber ?? 0);
  return rank(a) - rank(b) || a.chapter - b.chapter;
};

/** `{ volume }` for a fact of a prior volume, nothing for the one being read. */
export const volumeOf = (scope: GraphScope, p: Position): { volume?: number } =>
  (p.storyId === scope.storyId || p.volumeNumber === null ? {} : { volume: p.volumeNumber });

export interface GraphEntity {
  /** The latest seen row of the character; any of its rows looks it up. */
  entityId: string;
  entityType: string;
  name: string;
  aliases: string[];
  latestState: string | null;
  firstChapter: number;
  /** Volume of firstChapter, when that is a prior one. */
  volume?: number;
  degree: number;
}

export interface SeriesNode extends GraphEntity {
  memberIds: string[];
  description: string | null;
}

export interface GraphEdge {
  relId: string;
  sourceId: string;
  targetId: string;
  relType: string;
  description: string | null;
  sinceChapter: number;
  untilChapter: number | null;
  sinceVolume?: number;
  untilVolume?: number;
}

interface EntityRow {
  entity_id: string;
  story_id: string;
  volume_number: number | null;
  entity_type: string;
  canonical_name: string;
  description: string | null;
  first_chapter_order: number;
  series_root_id: string | null;
  aliases: string[];
  latest_state: { chapter: number; description: string } | null;
}

const ENTITY_ROWS = `
  SELECT e.entity_id, e.story_id, s.volume_number, e.entity_type, e.canonical_name, e.description,
         e.first_chapter_order, e.series_root_id,
         (SELECT COALESCE(array_agg(a.alias), '{}') FROM kg_entity_aliases a
           WHERE a.entity_id = e.entity_id AND ${seen('e.story_id', 'a.first_chapter_order')}) AS aliases,
         (SELECT json_build_object('chapter', st.chapter_order, 'description', st.description)
            FROM kg_entity_states st
           WHERE st.entity_id = e.entity_id AND ${seen('e.story_id', 'st.chapter_order')}
           ORDER BY st.chapter_order DESC LIMIT 1) AS latest_state
  FROM kg_entities e
  JOIN stories s ON s.story_id = e.story_id
  WHERE ${seen('e.story_id', 'e.first_chapter_order')}`;

const position = (r: EntityRow): Position =>
  ({ storyId: r.story_id, volumeNumber: r.volume_number, chapter: r.first_chapter_order });

/** Rows of one character, earliest first. A root the reader has not seen joins nothing. */
const groupRows = (rows: EntityRow[], scope: GraphScope): EntityRow[][] => {
  const order = byPosition(scope);
  const sorted = [...rows].sort((a, b) => order(position(a), position(b)));
  const ids = new Set(rows.map((r) => r.entity_id));
  const groups = new Map<string, EntityRow[]>();
  for (const row of sorted) {
    const key = row.series_root_id && ids.has(row.series_root_id) ? row.series_root_id : row.entity_id;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()];
};

const toNode = (members: EntityRow[], scope: GraphScope): SeriesNode => {
  const first = members[0];
  const latest = members[members.length - 1];
  const name = latest.canonical_name;
  const aliases = new Set(members.flatMap((m) => [m.canonical_name, ...m.aliases]));
  aliases.delete(name);
  const newestFirst = [...members].reverse();
  return {
    entityId: latest.entity_id,
    entityType: latest.entity_type,
    name,
    aliases: [...aliases].sort(),
    latestState: newestFirst.find((m) => m.latest_state)?.latest_state?.description ?? null,
    firstChapter: first.first_chapter_order,
    ...volumeOf(scope, position(first)),
    degree: 0,
    memberIds: members.map((m) => m.entity_id),
    description: newestFirst.find((m) => m.description)?.description ?? null,
  };
};

interface EdgeRow {
  rel_id: string;
  story_id: string;
  volume_number: number | null;
  source_entity_id: string;
  target_entity_id: string;
  rel_type: string;
  description: string | null;
  since_chapter: number;
  until_chapter: number | null;
}

// A relationship's end is itself a spoiler: in the current volume it shows only once reached.
const EDGE_ROWS = `
  SELECT r.rel_id, r.story_id, s.volume_number, r.source_entity_id, r.target_entity_id, r.rel_type,
         r.description, r.valid_from_chapter AS since_chapter,
         CASE WHEN r.story_id <> $1 OR r.valid_to_chapter <= $3 THEN r.valid_to_chapter ELSE NULL END
           AS until_chapter
  FROM kg_relationships r
  JOIN stories s ON s.story_id = r.story_id
  WHERE ${seen('r.story_id', 'r.valid_from_chapter')}`;

/**
 * Edges between visible nodes. A relationship still open in one volume and recorded again in a later
 * one is one edge, dated from where it began.
 */
const collapseEdges = (rows: EdgeRow[], nodes: SeriesNode[], scope: GraphScope): GraphEdge[] => {
  const nodeOf = new Map(nodes.flatMap((n) => n.memberIds.map((id) => [id, n.entityId] as const)));
  const at = (r: EdgeRow): Position =>
    ({ storyId: r.story_id, volumeNumber: r.volume_number, chapter: r.since_chapter });
  const order = byPosition(scope);
  const edges = new Map<string, GraphEdge>();
  const open = new Map<string, { storyId: string; edge: GraphEdge }>();
  for (const r of [...rows].sort((a, b) => order(at(a), at(b)))) {
    const sourceId = nodeOf.get(r.source_entity_id);
    const targetId = nodeOf.get(r.target_entity_id);
    // Both ends must be revealed: a relationship to someone unmet is a spoiler.
    if (!sourceId || !targetId || sourceId === targetId) continue;
    const { volume } = volumeOf(scope, at(r));
    const edge: GraphEdge = {
      relId: r.rel_id, sourceId, targetId, relType: r.rel_type, description: r.description,
      sinceChapter: r.since_chapter, untilChapter: r.until_chapter,
      ...(volume === undefined ? {} : { sinceVolume: volume }),
      ...(volume === undefined || r.until_chapter === null ? {} : { untilVolume: volume }),
    };
    const key = `${sourceId}|${targetId}|${r.rel_type}`;
    const earlier = open.get(key);
    if (earlier && earlier.storyId !== r.story_id) {
      edges.delete(earlier.edge.relId);
      edge.sinceChapter = earlier.edge.sinceChapter;
      delete edge.sinceVolume;
      if (earlier.edge.sinceVolume !== undefined) edge.sinceVolume = earlier.edge.sinceVolume;
    }
    edges.set(edge.relId, edge);
    if (edge.untilChapter === null) open.set(key, { storyId: r.story_id, edge });
    else open.delete(key);
  }
  return [...edges.values()];
};

export interface SeriesView {
  nodes: SeriesNode[];
  edges: GraphEdge[];
}

export const loadSeriesView = async (scope: GraphScope): Promise<SeriesView> => {
  const params = scopeParams(scope);
  const [entityResult, edgeResult] = await Promise.all([
    pool.query<EntityRow>(ENTITY_ROWS, params),
    pool.query<EdgeRow>(EDGE_ROWS, params),
  ]);
  const nodes = groupRows(entityResult.rows, scope).map((members) => toNode(members, scope));
  const edges = collapseEdges(edgeResult.rows, nodes, scope);
  const degrees = new Map<string, number>();
  for (const { sourceId, targetId } of edges) {
    degrees.set(sourceId, (degrees.get(sourceId) ?? 0) + 1);
    degrees.set(targetId, (degrees.get(targetId) ?? 0) + 1);
  }
  for (const node of nodes) node.degree = degrees.get(node.entityId) ?? 0;
  return { nodes, edges };
};
