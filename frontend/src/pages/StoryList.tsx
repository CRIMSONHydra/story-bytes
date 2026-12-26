import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { apiGet } from '../api/client';
import type { ReadingPosition, Story } from '../api/types';
import { byVolume } from '../api/volumes';

interface SeriesGroup {
  seriesTitle: string;
  stories: Story[];
  contentType: string;
  authors: string[];
  language: string;
}

interface Progress {
  [storyId: string]: { chapterOrder: number; chapterTitle: string };
}

/** Where to continue: the current chapter, else the furthest. Chapter 0 is a real chapter. */
const continueAt = (p: ReadingPosition): Progress[string] | null => {
  const atCurrent = p.currentChapterOrder !== null;
  const order = atCurrent ? p.currentChapterOrder : p.furthestChapterOrder;
  if (order === null || order < 0) return null;
  const title = atCurrent ? p.currentChapterTitle : p.lastChapterTitle;
  return { chapterOrder: order, chapterTitle: title || `Ch. ${order}` };
};

/**
 * Extract a series title by stripping volume/number suffixes.
 */
function extractSeriesTitle(title: string): string {
  // Normalize all dash-like separators to colons so different title formats group together
  const normalized = title.replace(/\s*[-–—]\s*/g, ': ');
  return normalized
    .replace(/:\s*(Volume|Vol\.?)\s*\d+.*$/i, '')
    .replace(/\s*(Volume|Vol\.?)\s*\d+.*$/i, '')
    .replace(/\s*:\s*$/, '')
    .trim();
}

function groupBySeries(stories: Story[]): SeriesGroup[] {
  const groups = new Map<string, Story[]>();

  for (const story of stories) {
    const key = story.series_title ?? extractSeriesTitle(story.title);
    const list = groups.get(key) || [];
    list.push(story);
    groups.set(key, list);
  }

  return Array.from(groups.entries()).map(([seriesTitle, stories]) => ({
    seriesTitle,
    stories: stories.sort(byVolume<Story>((s) => s.title)),
    contentType: stories[0].content_type,
    authors: stories[0].authors,
    language: stories[0].language,
  }));
}

export default function StoryList() {
  const [stories, setStories] = useState<Story[]>([]);
  const [progress, setProgress] = useState<Progress>({});
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [expandedSeries, setExpandedSeries] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      const data = await apiGet<Story[]>('/api/stories', controller.signal);
      const entries = await Promise.all(data.map(async (story) => {
        // A card without progress is still a card.
        const position = await apiGet<ReadingPosition>(`/api/stories/${story.story_id}/progress`, controller.signal)
          .catch(() => null);
        const at = position && continueAt(position);
        return at ? [[story.story_id, at] as const] : [];
      }));
      if (controller.signal.aborted) return;
      setStories(data);
      setProgress(Object.fromEntries(entries.flat()));
      setLoading(false);
    };
    load().catch(() => {
      if (controller.signal.aborted) return;
      setFailed(true);
      setLoading(false);
    });
    return () => controller.abort();
  }, []);

  if (loading) return <div className="loading">Loading stories...</div>;

  if (failed) return <div className="error" role="alert">Could not load your stories.</div>;

  const series = groupBySeries(stories);

  return (
    <div className="story-list">
      <h2>Available Stories</h2>
      <div className="grid">
        {series.map(group => {
          const isExpanded = expandedSeries === group.seriesTitle;
          const isSingle = group.stories.length === 1;

          // For single stories, link directly
          if (isSingle) {
            const story = group.stories[0];
            const prog = progress[story.story_id];
            return (
              <div key={story.story_id} className="card story-card">
                <Link
                  to={`/story/${story.story_id}/chapter/${prog?.chapterOrder ?? 0}`}
                  className="story-card-main"
                >
                  <div className="card-header">
                    <h3>{story.title}</h3>
                    <span className={`type-tag type-${story.content_type}`}>
                      {story.content_type}
                    </span>
                  </div>
                  <p>{story.authors.join(', ')}</p>
                </Link>
                <div className="card-footer">
                  <span className="lang-tag">{story.language}</span>
                  {prog && <span className="progress-tag">Continue: {prog.chapterTitle}</span>}
                  <Link to={`/story/${story.story_id}/recap`} className="recap-card-link">
                    Recap &amp; continue
                  </Link>
                  <Link to={`/story/${story.story_id}/graph`} className="recap-card-link recap-card-link-sm">
                    Graph
                  </Link>
                  <Link to={`/story/${story.story_id}/cast`} className="recap-card-link recap-card-link-sm">
                    Cast
                  </Link>
                </div>
              </div>
            );
          }

          // For multi-volume series
          return (
            <div key={group.seriesTitle} className="card series-card">
              {/* The heading holds the button, so it stays a heading and the whole card header is its target. */}
              <div className="series-header">
                <div className="card-header">
                  <h3>
                    <button
                      type="button"
                      className="series-toggle"
                      aria-expanded={isExpanded}
                      onClick={() => setExpandedSeries(isExpanded ? null : group.seriesTitle)}
                    >
                      {group.seriesTitle}
                    </button>
                  </h3>
                  <span className={`type-tag type-${group.contentType}`}>
                    {group.contentType}
                  </span>
                </div>
                <p>{group.authors.join(', ')}</p>
                <div className="card-footer">
                  <span className="lang-tag">{group.language}</span>
                  <span className="volume-count">{group.stories.length} volumes</span>
                </div>
              </div>

              {isExpanded && (
                <div className="volume-list">
                  {group.stories.map((story) => {
                    const prog = progress[story.story_id];
                    return (
                      <div key={story.story_id} className="volume-item">
                        <Link
                          to={`/story/${story.story_id}/chapter/${prog?.chapterOrder ?? 0}`}
                          className="volume-item-main"
                        >
                          {/* An unnumbered volume goes by its title alone. */}
                          {story.volume_number !== null && <span className="volume-number">Vol. {story.volume_number}</span>}
                          <span className="volume-title">{story.title}</span>
                          {prog && <span className="progress-tag">{prog.chapterTitle}</span>}
                        </Link>
                        <Link
                          to={`/story/${story.story_id}/recap`}
                          className="recap-card-link recap-card-link-sm"
                        >
                          Recap
                        </Link>
                        <Link
                          to={`/story/${story.story_id}/graph`}
                          className="recap-card-link recap-card-link-sm"
                        >
                          Graph
                        </Link>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
