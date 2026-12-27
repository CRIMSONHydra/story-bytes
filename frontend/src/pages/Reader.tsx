import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';

import { API_BASE } from '../config';
import type { ChapterRef } from '../api/types';
import ChatInterface from '../components/ChatInterface';
import ComicViewer, { type FitMode } from '../components/ComicViewer';
import ReadingPosition from '../components/ReadingPosition';
import { isFormTarget } from '../components/formTarget';
import { useApi } from '../hooks/useApi';
import { useChapters } from '../hooks/useChapters';
import { useProgress } from '../hooks/useProgress';
import { ChapterText, type Block } from './ChapterText';

interface Story {
  story_id: string;
  title: string;
  content_type: 'novel' | 'comic' | 'manga';
}

interface Chapter extends ChapterRef {
  blocks: Block[];
}

/** The requested chapter, else the next one after it, else the first. */
const findChapter = (chapters: ChapterRef[], order: number) =>
  chapters.find((c) => c.chapter_order === order)
  ?? chapters.find((c) => c.chapter_order >= order)
  ?? chapters[0];

export default function Reader() {
  const { storyId, chapterId } = useParams();
  const navigate = useNavigate();
  const { hash, key: visit } = useLocation();
  const { data: story } = useApi<Story>(storyId ? `/api/stories/${storyId}` : null);
  const { chapters, loading: listLoading, error: listError } = useChapters(storyId);
  const {
    current, furthest, loading: progressLoading, error: progressError, setCurrent, setFurthest,
  } = useProgress(storyId);

  const [fitMode, setFitMode] = useState<FitMode>('width');

  const target = findChapter(chapters, Number(chapterId));
  const { data: chapter, error: chapterError } = useApi<Chapter>(
    target ? `/api/chapters/${target.chapter_id}` : null,
  );

  // Where the reader is. Only the chapter still asked for gets here, never a superseded one.
  useEffect(() => {
    if (!chapter) return;
    void setCurrent(chapter.chapter_order);
  }, [chapter, setCurrent]);

  useEffect(() => {
    window.scrollTo(0, 0);
    document.querySelector('.reader-content')?.scrollTo?.(0, 0);
  }, [chapter]);

  // Declared after the scroll to the top, so a cited block wins. `visit` repeats a repeated click.
  useEffect(() => {
    if (chapter && hash) document.getElementById(hash.slice(1))?.scrollIntoView();
  }, [chapter, hash, visit]);

  const index = target ? chapters.indexOf(target) : -1;
  const prevChapter = index > 0 ? chapters[index - 1] : undefined;
  const nextChapter = index >= 0 ? chapters[index + 1] : undefined;

  const open = useCallback((order: number) => {
    navigate(`/story/${storyId}/chapter/${order}`);
  }, [navigate, storyId]);

  // Keyboard navigation for prose mode (comic mode handles its own keys)
  useEffect(() => {
    if (story?.content_type !== 'novel') return;
    const handleKey = (e: KeyboardEvent) => {
      if (isFormTarget(e.target)) return;
      if (e.key === 'ArrowRight' && nextChapter) open(nextChapter.chapter_order);
      else if (e.key === 'ArrowLeft' && prevChapter) open(prevChapter.chapter_order);
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [story?.content_type, prevChapter, nextChapter, open]);

  if (!storyId) return null;

  const isComicMode = story?.content_type === 'comic' || story?.content_type === 'manga';

  // Only this column waits or fails: the chat beside it must survive a move to another volume.
  const content = () => {
    if (listLoading) return <div className="loading">Loading chapter...</div>;
    if (listError !== null) return <div className="error" role="alert">Could not load this story.</div>;
    if (!target) return <div className="error" role="alert">Chapter not found</div>;
    return (
      <>
        <nav className="reader-links">
          <Link to={`/story/${storyId}/recap`}>Recap</Link>
          <Link to={`/story/${storyId}/cast`}>Cast</Link>
          <Link to={`/story/${storyId}/graph`}>Graph</Link>
        </nav>
        {!progressLoading && progressError === null && (
          <ReadingPosition key={storyId} current={current} furthest={furthest} chapters={chapters}
            onSetFurthest={setFurthest} />
        )}
        <header className="chapter-header">
          <button onClick={() => prevChapter && open(prevChapter.chapter_order)} disabled={!prevChapter}>&larr; Prev</button>
          <div className="chapter-title-nav">
            <h2>{target.title}</h2>
            <select
              className="chapter-selector"
              aria-label="Chapter"
              value={target.chapter_order}
              onChange={(e) => open(Number(e.target.value))}
            >
              {chapters.map((ch) => (
                <option key={ch.chapter_id} value={ch.chapter_order}>{ch.title}</option>
              ))}
            </select>
          </div>
          <button onClick={() => nextChapter && open(nextChapter.chapter_order)} disabled={!nextChapter}>Next &rarr;</button>
        </header>

        {chapterError !== null && <div className="error" role="alert">Could not load this chapter.</div>}
        {!chapter && chapterError === null && <div className="loading">Loading chapter...</div>}
        {chapter && (isComicMode
          ? <ComicViewer key={chapter.chapter_id} blocks={chapter.blocks} storyId={storyId}
              fitMode={fitMode} onFitModeChange={setFitMode} />
          : <ChapterText blocks={chapter.blocks} imageUrl={(src) =>
              `${API_BASE}/api/stories/${storyId}/image?path=${encodeURIComponent(src)}`} />)}
      </>
    );
  };

  return (
    <div className="reader-container">
      <div className="reader-content">{content()}</div>

      <div className="reader-sidebar">
        <ChatInterface
          storyId={storyId}
          furthest={furthest}
          progressLoading={progressLoading}
          progressError={progressError !== null}
          currentChapter={target?.chapter_order}
        />
      </div>
    </div>
  );
}
