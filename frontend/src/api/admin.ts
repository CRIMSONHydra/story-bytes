/** Library administration: the stories list and what can be done to a story. */

import { apiDelete, apiPost, apiRequest } from './client';

export interface AdminStory {
  story_id: string;
  title: string;
  authors: string[];
  content_type: string;
  series_title: string | null;
  volume_number: number | null;
  created_at: string;
  chapter_count: number;
  block_count: number;
  embedding_count: number;
  asset_count: number;
}

export interface SeriesPatch {
  seriesTitle?: string | null;
  volumeNumber?: number | null;
}

export const updateStorySeries = (storyId: string, patch: SeriesPatch): Promise<{ needsRelink?: boolean }> =>
  apiRequest(`/api/admin/stories/${storyId}`, { method: 'PATCH', body: patch });

export const backfillStory = (storyId: string): Promise<{ jobId: string }> =>
  apiPost(`/api/admin/stories/${storyId}/backfill`);

export const deleteStory = (storyId: string): Promise<void> => apiDelete(`/api/admin/stories/${storyId}`);
