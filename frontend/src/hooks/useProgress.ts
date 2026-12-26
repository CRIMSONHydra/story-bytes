/**
 * The active profile's reading position in a story. `current` follows the reader; `furthest` is the
 * default spoiler boundary. Both are null until the story has been read.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet, apiPut } from '../api/client';
import type { ReadingPosition } from '../api/types';

interface Loaded {
  storyId: string;
  position: ReadingPosition | null;
  error: unknown;
}

export function useProgress(storyId: string | undefined) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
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
    try {
      const position = await apiPut<ReadingPosition>(`/api/stories/${storyId}/progress`, body);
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
