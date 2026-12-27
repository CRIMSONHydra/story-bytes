import { useState, type Dispatch, type SetStateAction } from 'react';
import { apiPost } from '../../api/client';
import { errorMessage } from '../../api/errors';
import type { SeriesVolume } from '../../api/types';
import type { Boundary, ChatMode, ChatReply, Message } from './types';

const HISTORY_TURNS = 10;
// The server's caps (controllers/chat.ts): a longer answer is cut when sent back as history.
export const MAX_QUERY_CHARS = 4000;
const MAX_HISTORY_CHARS = 8000;

export const GREETING: Message = {
  role: 'ai',
  local: true,
  content: 'Hi! I can help you recall details, analyze foreshadowing, or discuss theories about this story. Ask me anything!',
};

/** A conversation held by the caller, so that it lasts when this chat is replaced. */
export interface Conversation {
  messages: Message[];
  setMessages: Dispatch<SetStateAction<Message[]>>;
}

/**
 * Whether what was said under the limit `at` is within `limit`: the same volume no further on, or an
 * earlier numbered volume.
 */
const within = (at: Boundary, limit: Boundary, volumes: SeriesVolume[]): boolean => {
  if (at.storyId === limit.storyId) return at.chapter <= limit.chapter;
  const number = (storyId: string) => volumes.find((v) => v.story_id === storyId)?.volume_number ?? null;
  const [said, now] = [number(at.storyId), number(limit.storyId)];
  return said !== null && now !== null && said < now;
};

const toHistory = (messages: Message[], limit: Boundary, volumes: SeriesVolume[]) => messages
  // A turn from beyond the limit now chosen is not sent on: it may tell of what is now unread.
  .filter((m) => !m.local && (!m.at || within(m.at, limit, volumes)))
  .slice(-HISTORY_TURNS)
  .map((m) => ({ role: m.role === 'ai' ? 'assistant' : 'user', content: m.content.slice(0, MAX_HISTORY_CHARS) }));

export function useChat(shared?: Conversation, volumes: SeriesVolume[] = []) {
  const [ownMessages, setOwnMessages] = useState<Message[]>([GREETING]);
  const messages = shared?.messages ?? ownMessages;
  const setMessages = shared?.setMessages ?? setOwnMessages;
  const [sending, setSending] = useState(false);

  const send = async (query: string, boundary: Boundary, mode: ChatMode) => {
    const history = toHistory(messages, boundary, volumes);
    setMessages((prev) => [...prev, { role: 'user', content: query, at: boundary }]);
    setSending(true);
    try {
      const { answer, ...reply } = await apiPost<ChatReply>('/api/chat', {
        query, storyId: boundary.storyId, currentChapter: boundary.chapter, mode, history,
      });
      setMessages((prev) => [...prev, { ...reply, role: 'ai', content: answer, at: boundary }]);
    } catch (error) {
      const content = errorMessage(error, 'Sorry, something went wrong. Please try again.');
      setMessages((prev) => [...prev, { role: 'ai', content, local: true }]);
    } finally {
      setSending(false);
    }
  };

  return { messages, sending, send };
}
