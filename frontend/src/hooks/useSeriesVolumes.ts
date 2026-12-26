import { useMemo } from 'react';
import type { SeriesVolume } from '../api/types';
import { byVolume } from '../api/volumes';
import { useApi } from './useApi';

/** The volumes of the story's series, in order. Empty for a story outside a series. */
export function useSeriesVolumes(storyId: string | undefined): SeriesVolume[] {
  const { data } = useApi<SeriesVolume[]>(storyId ? `/api/stories/${storyId}/series-chapters` : null);
  return useMemo(() => [...(data ?? [])].sort(byVolume((v) => v.story_title)), [data]);
}
