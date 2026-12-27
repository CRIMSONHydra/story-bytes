import { useState } from 'react';

import type { Story } from '../api/types';
import { byVolume } from '../api/volumes';
import ChatInterface from '../components/ChatInterface';
import type { Message } from '../components/chat/types';
import { GREETING, type Conversation } from '../components/chat/useChat';
import { useApi } from '../hooks/useApi';
import { useProgress } from '../hooks/useProgress';

/** Keyed by story, so progress and the chosen spoiler limit start over for each volume. */
function StoryChat({ storyId, conversation }: { storyId: string; conversation: Conversation }) {
  const { furthest, loading, error } = useProgress(storyId);
  return (
    <ChatInterface storyId={storyId} furthest={furthest} progressLoading={loading} progressError={error !== null}
      conversation={conversation} />
  );
}

export default function ChatPage() {
  const { data, error } = useApi<Story[]>('/api/stories');
  const [storyId, setStoryId] = useState('');
  // One conversation per series (or story outside one): changing volume keeps it.
  const [conversations, setConversations] = useState<Record<string, Message[]>>({});
  const stories = [...(data ?? [])].sort((a, b) =>
    (a.series_title ?? a.title).localeCompare(b.series_title ?? b.title) || byVolume<Story>((s) => s.title)(a, b));

  const series = stories.find((s) => s.story_id === storyId)?.series_title;
  const key = series ? `series:${series}` : `story:${storyId}`;
  const conversation: Conversation = {
    messages: conversations[key] ?? [GREETING],
    // Bound to `key`, so an answer that arrives after a change of story still lands where it was asked.
    setMessages: (next) => setConversations((all) => {
      const before = all[key] ?? [GREETING];
      return { ...all, [key]: typeof next === 'function' ? next(before) : next };
    }),
  };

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
          ? <StoryChat key={storyId} storyId={storyId} conversation={conversation} />
          : <p className="chat-hint">Choose a story to chat about.</p>}
      </div>
    </div>
  );
}
