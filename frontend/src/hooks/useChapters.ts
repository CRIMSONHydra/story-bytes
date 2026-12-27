import type { ChapterRef } from '../api/types';
import { useApi } from './useApi';

const NONE: ChapterRef[] = [];

/** The story's readable chapters (front matter excluded). */
export function useChapters(storyId: string | undefined) {
  const { data, error, loading } = useApi<ChapterRef[]>(storyId ? `/api/stories/${storyId}/chapters` : null);
  return { chapters: data ?? NONE, loading, error };
}
