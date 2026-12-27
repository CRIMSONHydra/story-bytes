/**
 * The active profile's reading position in a story. `current` follows the reader; `furthest` is the
 * default spoiler boundary. Both are null until the story has been read.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet, apiPut } from '../api/client';
import { getCurrentUserId } from '../api/user';
import type { ReadingPosition } from '../api/types';

interface Loaded {
  storyId: string;
  position: ReadingPosition | null;
  error: unknown;
}

/** A save that hangs must not hold up the ones behind it for ever. */
const SAVE_TIMEOUT_MS = 15_000;

/** The last save queued for each story: the next one waits for it, so the server sees them in order. */
const saving = new Map<string, Promise<unknown>>();

const inTurn = <T,>(storyId: string, save: () => Promise<T>): Promise<T> => {
  const next = (saving.get(storyId) ?? Promise.resolve()).then(save);
  saving.set(storyId, next.catch(() => undefined));
  return next;
};

export function useProgress(storyId: string | undefined) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  // A position from an earlier visit to a story may be out of date: each visit starts unknown.
  const [visit, setVisit] = useState(storyId);
  if (visit !== storyId) {
    setVisit(storyId);
    setLoaded(null);
  }
  // The story now shown and the writes made to it: an answer asked for before a later write, or for
  // a story since left, is out of date.
  const shown = useRef({ storyId, writes: 0 });

  useEffect(() => {
    const story = { storyId, writes: 0 };
    shown.current = story;
    if (!storyId) return;
    const controller = new AbortController();
    const settle = (position: ReadingPosition | null, error: unknown) => {
      if (!controller.signal.aborted && story.writes === 0) setLoaded({ storyId, position, error });
    };
    apiGet<ReadingPosition>(`/api/stories/${storyId}/progress`, controller.signal)
      .then((position) => settle(position, null), (error: unknown) => settle(null, error));
    return () => controller.abort();
  }, [storyId]);

  /** Resolves to whether the change was saved. */
  const write = useCallback(async (body: { chapterOrder: number } | { furthestChapterOrder: number }) => {
    if (!storyId) return false;
    // A callback kept from a story since left still saves, but shows nothing.
    const story = shown.current;
    const asOf = story.storyId === storyId ? ++story.writes : -1;
    const latest = () => shown.current === story && story.writes === asOf;
    const profile = getCurrentUserId();
    try {
      const position = await inTurn(storyId, () => {
        // Queued under one profile, it must not be saved to another.
        if (getCurrentUserId() !== profile) throw new Error('The profile changed before this was saved');
        return apiPut<ReadingPosition>(`/api/stories/${storyId}/progress`, body, AbortSignal.timeout(SAVE_TIMEOUT_MS));
      });
      if (latest()) setLoaded({ storyId, position, error: null });
      return true;
    } catch {
      // Saving is best effort, but the read this write superseded was discarded: read again.
      try {
        const position = await apiGet<ReadingPosition>(`/api/stories/${storyId}/progress`);
        if (latest()) setLoaded({ storyId, position, error: null });
      } catch (error) {
        if (latest()) setLoaded({ storyId, position: null, error });
      }
      return false;
    }
  }, [storyId]);

  const setCurrent = useCallback((order: number) => write({ chapterOrder: order }), [write]);
  const setFurthest = useCallback((order: number) => write({ furthestChapterOrder: order }), [write]);

  const known = loaded && loaded.storyId === storyId ? loaded : null;
  return {
    current: known?.position?.currentChapterOrder ?? null,
    furthest: known?.position?.furthestChapterOrder ?? null,
    updatedAt: known?.position?.updatedAt ?? null,
    error: known?.error ?? null,
    loading: !known,
    setCurrent,
    setFurthest,
  };
}
