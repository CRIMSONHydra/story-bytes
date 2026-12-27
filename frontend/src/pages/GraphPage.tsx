import { useCallback, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';

import { apiGet } from '../api/client';
import { useApi } from '../hooks/useApi';
import { useChapters } from '../hooks/useChapters';
import { useProgress } from '../hooks/useProgress';
import StoryGraph from '../components/StoryGraph';
import { chapterLabel } from '../components/chapterLabel';
import { ENTITY_TYPE_COLORS, entityColor } from '../components/entityGraph';
import type { GraphEdge, GraphEntity } from '../components/entityGraph';
import EntityPanel from '../components/EntityPanel';
import './Graph.css';

interface GraphResponse {
  entities: GraphEntity[];
  edges: GraphEdge[];
  generatedUpTo: number;
}

interface EntityListItem {
  entityId: string;
  entityType: string;
  name: string;
  aliases: string[];
  latestState: string | null;
  firstChapter: number;
}

interface ThreadBeat {
  kind: string;
  chapter: number;
  volume?: number;
  description: string;
}

interface Thread {
  threadId: string;
  name: string;
  status: 'open' | 'resolved';
  beats: ThreadBeat[];
}

interface StoryMeta {
  story_id: string;
  title: string;
}

const SEARCH_DEBOUNCE_MS = 300;
const SLIDER_DEBOUNCE_MS = 300;

export default function GraphPage() {
  const { storyId } = useParams();
  const [searchParams] = useSearchParams();
  const upToParam = searchParams.get('upTo');
  // Digits only, and not so many that they make Infinity.
  const initialUpTo = upToParam !== null && /^\d+$/.test(upToParam) && Number.isFinite(Number(upToParam))
    ? Number(upToParam) : null;

  const { data: story } = useApi<StoryMeta>(storyId ? `/api/stories/${storyId}` : null);
  const { chapters } = useChapters(storyId);
  const { current, furthest, loading: progressLoading, error: progressError } = useProgress(storyId);

  // The boundary: the slider, else ?upTo, else the furthest chapter read. null means none, and then
  // nothing is asked for. sliderValue follows the drag; the graph is fetched off debouncedUpTo.
  const defaultUpTo = initialUpTo ?? (furthest !== null && furthest >= 0 ? furthest : null);
  const [picked, setPicked] = useState<{ storyId?: string; slider: number; debounced: number | null } | null>(null);
  const choice = picked && picked.storyId === storyId ? picked : null;
  const sliderValue = choice?.slider ?? defaultUpTo;
  const debouncedUpTo = choice?.debounced ?? defaultUpTo;
  const sliderTimeoutRef = useRef<number | null>(null);

  // ?entity opens that entity's panel (the recap's cast cards link here).
  const linkedEntity = searchParams.get('entity');
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(linkedEntity);
  const [focusEntityId, setFocusEntityId] = useState<string | null>(linkedEntity);

  const [searchInput, setSearchInput] = useState('');
  const [searchResults, setSearchResults] = useState<EntityListItem[]>([]);
  const searchTimeoutRef = useRef<number | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);

  const [showThreads, setShowThreads] = useState(false);

  const scoped = storyId && debouncedUpTo !== null ? `/api/stories/${storyId}` : null;
  const { data: graph, error: graphError } = useApi<GraphResponse>(
    scoped && `${scoped}/graph?upToChapter=${debouncedUpTo}`,
  );
  // Threads for the current spoiler chapter — only fetched while the panel is open.
  const { data: threadList } = useApi<{ threads: Thread[] }>(
    scoped && showThreads ? `${scoped}/threads?upToChapter=${debouncedUpTo}` : null,
  );

  // The last graph drawn stays on the canvas while the next loads. Under an earlier boundary it could
  // show what is now unread, so then the canvas is emptied until the answer arrives.
  const [drawn, setDrawn] = useState<{ storyId?: string; upTo: number; graph: GraphResponse } | null>(null);
  if (graph && debouncedUpTo !== null && drawn?.graph !== graph) setDrawn({ storyId, upTo: debouncedUpTo, graph });
  let shown = graph;
  if (!shown && !graphError && drawn && drawn.storyId === storyId && debouncedUpTo !== null) {
    shown = drawn.upTo <= debouncedUpTo ? drawn.graph : { entities: [], edges: [], generatedUpTo: debouncedUpTo };
  }

  const clearSearch = () => {
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    searchAbortRef.current?.abort();
    setSearchInput('');
    setSearchResults([]);
  };

  const handleSliderChange = (value: number) => {
    clearSearch();
    setPicked({ storyId, slider: value, debounced: choice?.debounced ?? null });
    setSelectedEntityId(null);
    if (sliderTimeoutRef.current) clearTimeout(sliderTimeoutRef.current);
    sliderTimeoutRef.current = window.setTimeout(
      () => setPicked({ storyId, slider: value, debounced: value }), SLIDER_DEBOUNCE_MS);
  };

  const runSearch = useCallback((q: string) => {
    searchAbortRef.current?.abort();
    if (!q.trim() || !storyId || debouncedUpTo === null) {
      setSearchResults([]);
      return;
    }
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const params = new URLSearchParams({ upToChapter: String(debouncedUpTo), q: q.trim() });
    apiGet<{ entities: EntityListItem[] }>(`/api/stories/${storyId}/entities?${params.toString()}`, controller.signal)
      .then((data) => setSearchResults(data.entities))
      .catch(() => { if (!controller.signal.aborted) setSearchResults([]); });
  }, [storyId, debouncedUpTo]);

  const handleSearchChange = (value: string) => {
    setSearchInput(value);
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    searchTimeoutRef.current = window.setTimeout(() => runSearch(value), SEARCH_DEBOUNCE_MS);
  };

  const handleSelectResult = (entityId: string) => {
    setFocusEntityId(entityId);
    setSelectedEntityId(entityId);
    clearSearch();
  };

  const initializing = debouncedUpTo === null && progressLoading;
  const unread = debouncedUpTo === null && !progressLoading;
  const error = graphError === null ? null : 'Could not load the story graph. Please try again.';
  const loading = debouncedUpTo !== null && !graph && !error;
  const threads = threadList?.threads ?? null;

  const lastChapter = chapters.reduce((acc, c) => Math.max(acc, c.chapter_order), 0);
  // A story whose only chapter is 0 has a slider that ends at 0.
  const sliderMax = chapters.length > 0 ? lastChapter : Math.max(sliderValue ?? 1, 1);
  const displayChapter = sliderValue ?? 0;
  const hasEntities = !!graph && graph.entities.length > 0;
  // An emptied canvas is kept too, so the next graph is drawn on it.
  const hasCanvas = !!shown && (shown !== graph || hasEntities);
  // Back to where the reader is, not to a boundary they peeked at.
  const readingAt = current !== null && current >= 0 ? current : 0;

  const legendTypes = shown
    ? Array.from(new Set(shown.entities.map(e => e.entityType.toLowerCase())))
    : [];

  return (
    <div className="graph-page">
      <header className="graph-header">
        <div className="graph-heading">
          <h2>{story?.title ?? 'Knowledge graph'}</h2>
          <span className="graph-subtitle">Character &amp; relationship map</span>
        </div>
        <Link to={`/story/${storyId}/chapter/${readingAt}`} className="graph-back-link">
          Back to reading &rarr;
        </Link>
      </header>

      <div className="graph-controls">
        <div className="graph-slider-block">
          <label htmlFor="graph-spoiler-slider">
            Spoilers up to <strong>{sliderValue === null ? 'nothing read' : `Chapter ${displayChapter}`}</strong>
          </label>
          <input
            id="graph-spoiler-slider"
            type="range"
            min={0}
            max={sliderMax}
            value={displayChapter}
            onChange={e => handleSliderChange(Number(e.target.value))}
            disabled={debouncedUpTo === null}
          />
        </div>

        <div className="graph-search-block">
          <input
            type="text"
            className="graph-search-input"
            aria-label="Search characters, factions"
            placeholder="Search characters, factions..."
            value={searchInput}
            onChange={e => handleSearchChange(e.target.value)}
            disabled={debouncedUpTo === null}
          />
          {searchResults.length > 0 && (
            <ul className="graph-search-results">
              {searchResults.map(entity => (
                <li key={entity.entityId}>
                  <button type="button" onClick={() => handleSelectResult(entity.entityId)}>
                    <span
                      className="entity-type-dot"
                      style={{ backgroundColor: entityColor(entity.entityType) }}
                    />
                    <span className="graph-search-name">{entity.name}</span>
                    <span className="graph-search-type">{entity.entityType}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <button
          type="button"
          className={`graph-threads-toggle ${showThreads ? 'active' : ''}`}
          aria-pressed={showThreads}
          onClick={() => setShowThreads(v => !v)}
        >
          {showThreads ? 'Hide threads' : 'Show threads'}
        </button>
      </div>

      {legendTypes.length > 0 && (
        <div className="graph-legend">
          {legendTypes.map(type => (
            <span key={type} className="graph-legend-item">
              <span className="entity-type-dot" style={{ backgroundColor: ENTITY_TYPE_COLORS[type] ?? '#9aa0aa' }} />
              {type}
            </span>
          ))}
          <span className="graph-legend-item graph-legend-dashed">
            <span className="graph-legend-line" /> ended relationship
          </span>
        </div>
      )}

      <div className="graph-main">
        <div className="graph-stage">
          {(initializing || loading) && (
            <p className={`graph-status ${hasCanvas ? 'graph-status-overlay' : ''}`}>Loading graph...</p>
          )}
          {unread && progressError === null && <p className="graph-status">Start reading to see characters</p>}
          {unread && progressError !== null && <p className="graph-status graph-error">Could not load your reading progress.</p>}
          {!loading && !initializing && error && <p role="alert" className="graph-status graph-error">{error}</p>}
          {!loading && !initializing && !unread && !error && !hasEntities && (
            <p className="graph-status">No graph data for this story yet.</p>
          )}
          {hasCanvas && shown && (
            <StoryGraph
              entities={shown.entities}
              edges={shown.edges}
              onSelectEntity={setSelectedEntityId}
              focusEntityId={focusEntityId}
            />
          )}
        </div>

        {selectedEntityId && storyId && debouncedUpTo !== null && (
          <EntityPanel
            storyId={storyId}
            entityId={selectedEntityId}
            upToChapter={debouncedUpTo}
            onClose={() => setSelectedEntityId(null)}
          />
        )}
      </div>

      {showThreads && !unread && (
        <section className="graph-threads">
          <h3>Narrative threads</h3>
          {!threads && <p className="graph-status">Loading threads...</p>}
          {threads && threads.length === 0 && (
            <p className="graph-status">No tracked threads yet.</p>
          )}
          {threads && threads.length > 0 && (
            <ul className="graph-thread-list">
              {threads.map(thread => {
                const latest = thread.beats[thread.beats.length - 1];
                return (
                  <li key={thread.threadId} className={`graph-thread ${thread.status}`}>
                    <div className="graph-thread-head">
                      <span className="graph-thread-name">{thread.name}</span>
                      <span className={`graph-thread-status ${thread.status}`}>{thread.status}</span>
                    </div>
                    {latest && (
                      <p className="graph-thread-beat">
                        <span className="entity-chapter-tag">{chapterLabel(latest.chapter, latest.volume)}</span> {latest.description}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
