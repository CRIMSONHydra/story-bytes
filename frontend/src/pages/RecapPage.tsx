import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';

import { errorMessage } from '../api/errors';
import { chapterLabel } from '../components/chapterLabel';
import { lastRead } from '../components/lastRead';
import ReadingPosition from '../components/ReadingPosition';
import { SafeMarkdown } from '../components/SafeMarkdown';
import { useApi } from '../hooks/useApi';
import { useChapters } from '../hooks/useChapters';
import { useProgress } from '../hooks/useProgress';
import './Recap.css';

interface RecentChapter {
  chapterOrder: number;
  title: string;
  summary: string;
}

interface LastEvent {
  chapterOrder: number;
  volume?: number;
  title: string;
  description: string;
}

interface CastMember {
  entityId: string;
  name: string;
  entityType: string;
  latestState: string | null;
}

interface OpenThread {
  name: string;
  latestBeat: string;
}

interface ForeshadowItem {
  setupChapter: number;
  setupSummary: string;
  hint: string;
}

interface RecapResponse {
  storyId: string;
  upToChapter: number;
  storySoFar: string;
  recentChapters: RecentChapter[];
  lastEvent: LastEvent | null;
  mainCast: CastMember[];
  openThreads: OpenThread[];
  foreshadowing: ForeshadowItem[] | null;
  meta: { hasGraph: boolean; foreshadowEnabled: boolean };
}

interface StoryMeta {
  story_id: string;
  title: string;
}

export default function RecapPage() {
  const { storyId } = useParams();
  const [searchParams] = useSearchParams();
  const upTo = searchParams.get('upTo');

  const { data: story } = useApi<StoryMeta>(storyId ? `/api/stories/${storyId}` : null);
  const { chapters } = useChapters(storyId);
  const {
    current, furthest, updatedAt, loading: progressLoading, error: progressError, setFurthest,
  } = useProgress(storyId);
  // Bumped when how far the reader has read changes, to ask for the recap again. That includes a save
  // reported as failed which turns out to have been made.
  const [version, setVersion] = useState(0);
  const [seen, setSeen] = useState<{ storyId?: string; furthest: number | null } | null>(null);
  if (!progressLoading && (seen?.storyId !== storyId || seen?.furthest !== furthest)) {
    if (seen && seen.storyId === storyId) setVersion((v) => v + 1);
    setSeen({ storyId, furthest });
  }
  const [foreshadow, setForeshadow] = useState(false);

  // A boundary chosen in the URL; anything else leaves the server to use the reader's progress.
  const chosen = upTo !== null && /^\d+$/.test(upTo) ? Number(upTo) : null;
  const params = new URLSearchParams();
  if (chosen !== null) params.set('upToChapter', String(chosen));
  if (foreshadow) params.set('foreshadow', '1');
  const qs = params.toString();
  const answer = useApi<RecapResponse>(
    storyId ? `/api/stories/${storyId}/recap${qs ? `?${qs}` : ''}` : null,
    version,
  );
  // A recap of the previous boundary could show what is now unread.
  const loading = answer.loading || answer.stale;
  const recap = answer.stale ? null : answer.data;
  const failure = answer.stale ? null : answer.error;
  const error = failure === null ? null : errorMessage(failure, 'Could not load your recap. Please try again.');

  // -1: nothing has been read, so there is no boundary.
  const unread = recap !== null && recap.upToChapter < 0;
  const asOfChapter = unread ? undefined : recap?.upToChapter ?? chosen ?? undefined;
  // Back to where the reader is, not to a boundary they peeked at.
  const readerPath = `/story/${storyId}/chapter/${current !== null && current >= 0 ? current : 0}`;

  const storySoFar = recap?.storySoFar?.trim();
  const hasRecent = !!recap?.recentChapters?.length;
  const hasCast = !!recap?.mainCast?.length;
  const hasThreads = !!recap?.openThreads?.length;
  const foreshadowItems = foreshadow ? recap?.foreshadowing ?? [] : [];
  const hasForeshadow = foreshadow && foreshadowItems.length > 0;
  const graphMissing = recap ? !recap.meta.hasGraph : false;

  const hasAnyContent =
    !!storySoFar || hasRecent || !!recap?.lastEvent || hasCast || hasThreads;

  return (
    <div className="recap-page">
      <header className="recap-header">
        <div className="recap-heading">
          <h2>{story?.title ?? 'Recap'}</h2>
          {asOfChapter !== undefined && (
            <span className="recap-as-of">as of chapter {asOfChapter}</span>
          )}
        </div>
        <div className="recap-actions">
          <label className="recap-toggle">
            <input
              type="checkbox"
              checked={foreshadow}
              onChange={e => setForeshadow(e.target.checked)}
            />
            <span>Highlight foreshadowing</span>
          </label>
          <Link to={readerPath} className="recap-continue">Back to reading &rarr;</Link>
        </div>
      </header>

      {!progressLoading && progressError === null && (
        <div className="recap-position">
          <ReadingPosition key={storyId} current={current} furthest={furthest} chapters={chapters}
            onSetFurthest={setFurthest} />
          {updatedAt && <span className="recap-last-read">{lastRead(updatedAt)}</span>}
        </div>
      )}

      {loading && <p className="recap-status">Preparing your recap...</p>}

      {!loading && error && (
        <p className="recap-status recap-error">{error}</p>
      )}

      {/* An unread volume of a series still has the earlier volumes to recap. */}
      {unread && !hasAnyContent && <p className="recap-status">Start reading to see characters</p>}

      {!loading && !error && recap && (!unread || hasAnyContent) && (
        <div className="recap-body">
          {!hasAnyContent && !graphMissing && (
            <p className="recap-status">Nothing to recap yet — start reading to build your catch-up.</p>
          )}

          {storySoFar && (
            <section className="recap-section">
              <h3>Story so far</h3>
              <div className="recap-prose">
                <SafeMarkdown>{storySoFar}</SafeMarkdown>
              </div>
            </section>
          )}

          {hasRecent && (
            <section className="recap-section">
              <h3>Since you were last here</h3>
              <ul className="recap-recent">
                {recap.recentChapters.map(ch => (
                  <li key={ch.chapterOrder} className="recap-recent-item">
                    <div className="recap-recent-head">
                      <span className="recap-chapter-tag">Ch. {ch.chapterOrder}</span>
                      <span className="recap-recent-title">{ch.title}</span>
                    </div>
                    <p className="recap-recent-summary">{ch.summary}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {recap.lastEvent && (
            <section className="recap-section">
              <h3>Where you left off</h3>
              <div className="recap-last-event">
                <div className="recap-recent-head">
                  <span className="recap-chapter-tag">{chapterLabel(recap.lastEvent.chapterOrder, recap.lastEvent.volume)}</span>
                  <span className="recap-recent-title">{recap.lastEvent.title}</span>
                </div>
                <p className="recap-prose">{recap.lastEvent.description}</p>
              </div>
            </section>
          )}

          {hasCast && (
            <section className="recap-section">
              <h3>Main cast right now</h3>
              <div className="recap-cast-grid">
                {recap.mainCast.map(member => (
                  <div key={member.entityId} className="recap-cast-card">
                    <div className="recap-cast-head">
                      <Link
                        className="recap-cast-name"
                        to={`/story/${storyId}/graph?entity=${member.entityId}${chosen === null ? '' : `&upTo=${chosen}`}`}
                      >
                        {member.name}
                      </Link>
                      <span className="recap-cast-type">{member.entityType}</span>
                    </div>
                    {member.latestState && (
                      <p className="recap-cast-state">{member.latestState}</p>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {hasThreads && (
            <section className="recap-section">
              <h3>Open questions</h3>
              <ul className="recap-threads">
                {recap.openThreads.map(thread => (
                  <li key={thread.name} className="recap-thread-item">
                    <span className="recap-thread-name">{thread.name}</span>
                    <span className="recap-thread-beat">{thread.latestBeat}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {hasForeshadow && (
            <section className="recap-section recap-foreshadow-section">
              <h3>Threads worth keeping an eye on</h3>
              <div className="recap-foreshadow-list">
                {foreshadowItems.map((item, i) => (
                  <div key={`${item.setupChapter}-${i}`} className="recap-foreshadow-item">
                    <span className="recap-foreshadow-tag">Set up in Ch. {item.setupChapter}</span>
                    <p className="recap-foreshadow-setup">{item.setupSummary}</p>
                    <p className="recap-foreshadow-hint">{item.hint}</p>
                  </div>
                ))}
              </div>
            </section>
          )}

          {graphMissing && (
            <p className="recap-note">
              Character &amp; thread data not yet generated for this story.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
