/** The library grouped by series, with per-story management. */

import { useState } from 'react';

import { backfillStory, deleteStory, type AdminStory } from '../../api/admin';
import { ApiError } from '../../api/client';
import { errorMessage } from '../../api/errors';
import { byVolume } from '../../api/volumes';
import StoryRow from './StoryRow';

const groupBySeries = (stories: AdminStory[]) => {
  const groups = new Map<string, AdminStory[]>();
  for (const story of stories) {
    const key = story.series_title || story.title;
    groups.set(key, [...(groups.get(key) ?? []), story]);
  }
  return [...groups].map(([seriesTitle, volumes]) => ({
    seriesTitle,
    stories: volumes.sort(byVolume<AdminStory>((s) => s.title)),
  }));
};

const total = (stories: AdminStory[], count: (s: AdminStory) => number) =>
  stories.reduce((sum, s) => sum + count(s), 0);

interface StoriesTableProps {
  stories: AdminStory[];
  loading: boolean;
  error: unknown;
  onChanged: () => void;
}

export default function StoriesTable({ stories, loading, error, onChanged }: StoriesTableProps) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  /**
   * Stories to backfill after a series change cleared cross-volume links: the one edited, and one left in
   * the series it moved out of (a backfill relinks one series).
   */
  const [relink, setRelink] = useState<AdminStory[]>([]);

  const run = async (action: () => Promise<void>, fallback: string) => {
    setNotice('');
    setFailure('');
    try {
      await action();
    } catch (e) {
      setFailure(errorMessage(e, fallback));
    }
  };

  const backfill = (story: AdminStory) => run(async () => {
    const { jobId } = await backfillStory(story.story_id);
    setRelink((all) => all.filter((s) => s.story_id !== story.story_id));
    setNotice(`Backfill queued for "${story.title}" (job ${jobId}).`);
  }, 'Failed to queue backfill');

  const askBackfill = (story: AdminStory) => {
    if (confirm(`Backfill "${story.title}"? Runs graph → foreshadow → appearance extraction (populates Graph, Recap threads, and Cast portraits).`)) {
      void backfill(story);
    }
  };

  const remove = (story: AdminStory) => {
    if (!confirm(`Delete "${story.title}"? This removes all chapters, embeddings, and assets.`)) return;
    void run(async () => {
      await deleteStory(story.story_id);
      onChanged();
    }, 'Failed to delete story');
  };

  const saved = (story: AdminStory, needsRelink: boolean, movedSeries: boolean) => {
    setFailure('');
    const left = movedSeries && story.series_title
      ? stories.find((s) => s.story_id !== story.story_id && s.series_title === story.series_title)
      : undefined;
    setRelink(needsRelink ? [story, ...(left ? [left] : [])] : []);
    onChanged();
  };

  const loadError = () => {
    const unauthorized = error instanceof ApiError && error.status === 401;
    return unauthorized
      ? 'Could not load stories — enter the admin token above.'
      : errorMessage(error, 'Could not load stories.');
  };

  const groups = groupBySeries(stories);

  return (
    <div className="admin-stories">
      <h3>Stories ({stories.length})</h3>
      {failure && <p className="admin-error" role="alert">{failure}</p>}
      {notice && <p className="upload-status">{notice}</p>}
      {relink.map((story) => (
        <p key={story.story_id} className="upload-status">
          Cross-volume links of &quot;{story.title}&quot; were cleared; they are rebuilt by the next backfill.{' '}
          <button type="button" className="manage-link" onClick={() => void backfill(story)}>Run backfill</button>
        </p>
      ))}
      {loading ? (
        <p>Loading...</p>
      ) : error !== null ? (
        <p className="admin-error" role="alert">{loadError()}</p>
      ) : groups.length === 0 ? (
        <p>No stories ingested yet.</p>
      ) : (
        <div className="admin-series-list">
          {groups.map((group) => {
            const open = expanded === group.seriesTitle;
            return (
              <div key={group.seriesTitle} className="admin-series-group">
                <button type="button" className="admin-series-header" aria-expanded={open}
                  onClick={() => setExpanded(open ? null : group.seriesTitle)}>
                  <span className="admin-series-title">
                    <span className="expand-icon" aria-hidden="true">{open ? '▼' : '▶'}</span>
                    <strong>{group.seriesTitle}</strong>
                    {group.stories.length > 1 && <span className="volume-count">{group.stories.length} volumes</span>}
                    <span className={`type-tag type-${group.stories[0].content_type}`}>
                      {group.stories[0].content_type}
                    </span>
                  </span>
                  <span className="admin-series-counts">
                    <span>{total(group.stories, (s) => s.chapter_count)} ch</span>
                    <span>{total(group.stories, (s) => s.block_count)} blocks</span>
                    <span>{total(group.stories, (s) => s.embedding_count)} emb</span>
                    <span>{total(group.stories, (s) => s.asset_count)} assets</span>
                  </span>
                </button>
                {open && (
                  <div className="admin-series-volumes">
                    {group.stories.map((story) => (
                      <StoryRow key={story.story_id} story={story}
                        onBackfill={() => askBackfill(story)}
                        onDelete={() => remove(story)}
                        onSaved={(needsRelink, movedSeries) => saved(story, needsRelink, movedSeries)} />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
