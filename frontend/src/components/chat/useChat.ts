import { useState } from 'react';
import { apiPost } from '../../api/client';
import { errorMessage } from '../../api/errors';
import type { Boundary, ChatMode, ChatReply, Message } from './types';

const HISTORY_TURNS = 10;
// The server's caps (controllers/chat.ts): a longer answer is cut when sent back as history.
export const MAX_QUERY_CHARS = 4000;
const MAX_HISTORY_CHARS = 8000;

const GREETING: Message = {
  role: 'ai',
  local: true,
  content: 'Hi! I can help you recall details, analyze foreshadowing, or discuss theories about this story. Ask me anything!',
};

const toHistory = (messages: Message[]) => messages
  .filter((m) => !m.local)
  .slice(-HISTORY_TURNS)
  .map((m) => ({ role: m.role === 'ai' ? 'assistant' : 'user', content: m.content.slice(0, MAX_HISTORY_CHARS) }));

export function useChat() {
  const [messages, setMessages] = useState<Message[]>([GREETING]);
  const [sending, setSending] = useState(false);

  const send = async (query: string, boundary: Boundary, mode: ChatMode) => {
    const history = toHistory(messages);
    setMessages((prev) => [...prev, { role: 'user', content: query }]);
    setSending(true);
    try {
      const { answer, ...reply } = await apiPost<ChatReply>('/api/chat', {
        query, storyId: boundary.storyId, currentChapter: boundary.chapter, mode, history,
      });
      setMessages((prev) => [...prev, { ...reply, role: 'ai', content: answer }]);
    } catch (error) {
      const content = errorMessage(error, 'Sorry, something went wrong. Please try again.');
      setMessages((prev) => [...prev, { role: 'ai', content, local: true }]);
    } finally {
      setSending(false);
    }
  };

  return { messages, sending, send };
}
