/**
 * Plot threads and events across the series, as far as the reader has read.
 */

import { pool } from '../db/pool';
import { byPosition, scopeParams, seen, volumeOf, type Position } from './seriesNodes';
import type { GraphScope } from './spoilerScope';

export interface OpenThread {
  name: string;
  latestBeat: string;
}

export interface LastEvent {
  chapterOrder: number;
  volume?: number;
  title: string;
  description: string;
}

export interface ThreadStatus {
  threadId: string;
  name: string;
  status: 'open' | 'resolved';
  beats: { kind: string; chapter: number; description: string; volume?: number }[];
}

interface BeatRow {
  thread_id: string;
  name: string;
  story_id: string;
  volume_number: number | null;
  beat_kind: string;
  chapter_order: number;
  description: string;
}

const BEAT_ROWS = `
  SELECT t.thread_id, t.name, t.story_id, v.volume_number, b.beat_kind, b.chapter_order, b.description
  FROM kg_plot_threads t
  JOIN stories v ON v.story_id = t.story_id
  JOIN kg_thread_beats b ON b.thread_id = t.thread_id
  WHERE ${seen('t.story_id', 't.first_chapter_order')} AND ${seen('t.story_id', 'b.chapter_order')}`;

const at = (r: { story_id: string; volume_number: number | null; chapter_order: number }): Position =>
  ({ storyId: r.story_id, volumeNumber: r.volume_number, chapter: r.chapter_order });

const isClosed = (kind: string): boolean => kind === 'payoff' || kind === 'resolution';

interface Thread extends ThreadStatus {
  latest: Position;
}

/** Threads of one name are one thread across volumes; its latest seen beat decides open/resolved. */
const loadThreads = async (scope: GraphScope): Promise<Thread[]> => {
  const result = await pool.query<BeatRow>(BEAT_ROWS, scopeParams(scope));
  const order = byPosition(scope);
  const threads = new Map<string, Thread>();
  for (const r of [...result.rows].sort((a, b) => order(at(a), at(b)))) {
    const key = r.name.trim().toLowerCase();
    let thread = threads.get(key);
    if (!thread) {
      thread = { threadId: r.thread_id, name: r.name, status: 'open', beats: [], latest: at(r) };
      threads.set(key, thread);
    }
    Object.assign(thread, {
      threadId: r.thread_id, name: r.name, latest: at(r),
      status: isClosed(r.beat_kind) ? 'resolved' : 'open',
    });
    thread.beats.push({
      kind: r.beat_kind, chapter: r.chapter_order, description: r.description, ...volumeOf(scope, at(r)),
    });
  }
  return [...threads.values()];
};

/** All threads with a visible beat, each marked open/resolved as of the boundary. */
export const getThreadsWithStatus = async (scope: GraphScope): Promise<ThreadStatus[]> =>
  (await loadThreads(scope))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ latest: _latest, ...thread }) => thread);

/** Open threads, most recently touched first. */
export const getOpenThreads = async (scope: GraphScope, limit = 6): Promise<OpenThread[]> => {
  const order = byPosition(scope);
  return (await loadThreads(scope))
    .filter((t) => t.status === 'open')
    .sort((a, b) => order(b.latest, a.latest))
    .slice(0, limit)
    .map((t) => ({ name: t.name, latestBeat: t.beats[t.beats.length - 1].description }));
};

/** Most recent event the reader has seen: this volume's, else the latest of the prior ones. */
export const getLastEvent = async (scope: GraphScope): Promise<LastEvent | null> => {
  const result = await pool.query<{
    story_id: string; volume_number: number | null; chapter_order: number;
    title: string; description: string | null;
  }>(
    `SELECT ev.story_id, v.volume_number, ev.chapter_order, ev.title, ev.description
     FROM kg_events ev
     JOIN stories v ON v.story_id = ev.story_id
     WHERE ${seen('ev.story_id', 'ev.chapter_order')}
     ORDER BY (ev.story_id = $1) DESC, v.volume_number DESC, ev.chapter_order DESC, ev.created_at DESC
     LIMIT 1`,
    scopeParams(scope),
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    chapterOrder: row.chapter_order, ...volumeOf(scope, at(row)),
    title: row.title, description: row.description ?? '',
  };
};
