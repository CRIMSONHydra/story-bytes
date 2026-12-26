import { useState } from 'react';

import { ChatMessages } from './chat/ChatMessages';
import { SpoilerSelector } from './chat/SpoilerSelector';
import type { Boundary, ChatMode } from './chat/types';
import { useChat } from './chat/useChat';
import { TheorySubmit } from './TheorySubmit';

interface ChatInterfaceProps {
  storyId: string;
  /** The reader's furthest chapter: the default spoiler limit. null or -1 means nothing read. */
  furthest: number | null;
  progressLoading?: boolean;
  /** The reading position could not be loaded: unknown, which is not the same as unread. */
  progressError?: boolean;
  /** The chapter open in the reader, if any. */
  currentChapter?: number;
}

const MODES: { mode: ChatMode; label: string; title: string; placeholder: string }[] = [
  { mode: 'recall', label: 'Recall', title: "Ask about what you've read", placeholder: 'Ask about the story...' },
  { mode: 'foreshadowing', label: 'Hints', title: 'Analyze hints and foreshadowing', placeholder: 'Ask about hints and foreshadowing...' },
  { mode: 'theory', label: 'Theory', title: 'Discuss theories and speculation', placeholder: 'Ask about theories...' },
];

export default function ChatInterface({ storyId, furthest, progressLoading, progressError, currentChapter }: ChatInterfaceProps) {
  const { messages, sending, send } = useChat();
  const [input, setInput] = useState('');
  const [mode, setMode] = useState<ChatMode>('recall');
  const [choice, setChoice] = useState<Boundary | null>(null);

  // Moving to another chapter/story drops the manual choice. Adjusted during render (not in an
  // effect) so no frame is painted with the previous boundary.
  const [position, setPosition] = useState({ storyId, currentChapter });
  if (position.storyId !== storyId || position.currentChapter !== currentChapter) {
    setPosition({ storyId, currentChapter });
    setChoice(null);
  }

  const boundary = choice
    ?? (furthest !== null && furthest >= 0 ? { storyId, chapter: furthest } : null);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const query = input.trim();
    if (!query || sending || !boundary) return;
    setInput('');
    void send(query, boundary, mode);
  };

  return (
    <div className="chat-interface">
      <div className="chat-controls">
        <div className="chat-mode-selector">
          {MODES.map((m) => (
            <button
              key={m.mode}
              type="button"
              className={`mode-btn ${mode === m.mode ? 'active' : ''}`}
              onClick={() => setMode(m.mode)}
              title={m.title}
            >
              {m.label}
            </button>
          ))}
        </div>
        <SpoilerSelector storyId={storyId} currentChapter={currentChapter} value={boundary} onChange={setChoice} />
      </div>

      <ChatMessages messages={messages} sending={sending} storyId={boundary?.storyId ?? storyId} />

      {/* Theory mode: let the reader contribute a fan theory (classified spoiler-safe, M19). */}
      {mode === 'theory' && <TheorySubmit key={boundary?.storyId ?? storyId} storyId={boundary?.storyId ?? storyId} />}

      {!boundary && !progressLoading && (
        <p className="chat-hint">
          {progressError ? "Couldn't load your reading position" : 'Open the story and read at least one chapter first'}
        </p>
      )}

      <form onSubmit={submit} className="chat-input">
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={MODES.find((m) => m.mode === mode)?.placeholder}
          disabled={sending || !boundary}
        />
        <button type="submit" disabled={sending || !boundary}>Send</button>
      </form>
    </div>
  );
}
