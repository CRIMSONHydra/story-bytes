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
  // Counts writes: an answer that was asked for before a later write is out of date.
  const writes = useRef(0);

  useEffect(() => {
    if (!storyId) return;
    const controller = new AbortController();
    const asOf = writes.current;
    const settle = (position: ReadingPosition | null, error: unknown) => {
      if (!controller.signal.aborted && writes.current === asOf) setLoaded({ storyId, position, error });
    };
    apiGet<ReadingPosition>(`/api/stories/${storyId}/progress`, controller.signal)
      .then((position) => settle(position, null), (error: unknown) => settle(null, error));
    return () => controller.abort();
  }, [storyId]);

  const write = useCallback(async (body: { chapterOrder: number } | { furthestChapterOrder: number }) => {
    if (!storyId) return;
    writes.current += 1;
    const asOf = writes.current;
    try {
      const position = await apiPut<ReadingPosition>(`/api/stories/${storyId}/progress`, body);
      if (writes.current === asOf) setLoaded({ storyId, position, error: null });
    } catch {
      // Saving is best effort, but the read this write superseded was discarded: read again.
      try {
        const position = await apiGet<ReadingPosition>(`/api/stories/${storyId}/progress`);
        if (writes.current === asOf) setLoaded({ storyId, position, error: null });
      } catch (error) {
        if (writes.current === asOf) setLoaded({ storyId, position: null, error });
      }
    }
  }, [storyId]);

  const setCurrent = useCallback((order: number) => write({ chapterOrder: order }), [write]);
  const setFurthest = useCallback((order: number) => write({ furthestChapterOrder: order }), [write]);

  const known = loaded && loaded.storyId === storyId ? loaded : null;
  return {
    current: known?.position?.currentChapterOrder ?? null,
    furthest: known?.position?.furthestChapterOrder ?? null,
    error: known?.error ?? null,
    loading: !known,
    setCurrent,
    setFurthest,
  };
}
