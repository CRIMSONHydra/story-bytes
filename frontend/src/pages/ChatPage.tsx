import { useState } from 'react';

import type { Story } from '../api/types';
import { byVolume } from '../api/volumes';
import ChatInterface from '../components/ChatInterface';
import { useApi } from '../hooks/useApi';
import { useProgress } from '../hooks/useProgress';

/** Keyed by story, so each story has its own conversation. */
function StoryChat({ storyId }: { storyId: string }) {
  const { furthest, loading, error } = useProgress(storyId);
  return (
    <ChatInterface storyId={storyId} furthest={furthest} progressLoading={loading} progressError={error !== null} />
  );
}

export default function ChatPage() {
  const { data, error } = useApi<Story[]>('/api/stories');
  const [storyId, setStoryId] = useState('');
  const stories = [...(data ?? [])].sort((a, b) =>
    (a.series_title ?? a.title).localeCompare(b.series_title ?? b.title) || byVolume<Story>((s) => s.title)(a, b));

  return (
    <div className="chat-page">
      <div className="chat-page-selectors">
        <select aria-label="Story" value={storyId} onChange={(e) => setStoryId(e.target.value)}>
          <option value="" disabled>Choose a story</option>
          {stories.map((s) => (
            <option key={s.story_id} value={s.story_id}>{s.title}</option>
          ))}
        </select>
      </div>
      <div className="chat-page-body">
        {error !== null && <p role="alert">Could not load your stories.</p>}
        {storyId
          ? <StoryChat key={storyId} storyId={storyId} />
          : <p className="chat-hint">Choose a story to chat about.</p>}
      </div>
    </div>
  );
}
