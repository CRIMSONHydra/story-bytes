import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { API_BASE } from '../../config';
import Lightbox from '../Lightbox';
import { SafeMarkdown } from '../SafeMarkdown';
import type { ChatImage, ChatSource, Confidence, Message, SourceType } from './types';

const CONFIDENCE_LABELS: Record<Confidence, string> = {
  high: 'High confidence',
  medium: 'Medium confidence',
  low: 'Low confidence',
};

const SOURCE_TYPE_LABELS: Record<SourceType, string> = {
  block: 'Story text',
  graph: 'Knowledge graph',
  external: 'External source',
};

interface ChatMessagesProps {
  messages: Message[];
  sending: boolean;
  /** The volume to assume for a source or image that does not name one. */
  storyId: string;
}

function Sources({ sources, storyId }: { sources: ChatSource[]; storyId: string }) {
  const navigate = useNavigate();
  const open = (source: ChatSource) => {
    const hash = source.blockId ? `#block-${source.blockId}` : '';
    navigate(`/story/${source.storyId ?? storyId}/chapter/${source.chapterOrder}${hash}`);
  };

  return (
    <div className="chat-sources">
      <span className="sources-label">Sources:</span>
      {sources.slice(0, 5).map((src, i) => {
        const type: SourceType = src.sourceType ?? 'block';
        const tooltip = src.snippet
          ? `${SOURCE_TYPE_LABELS[type]} — ${src.snippet}`
          : `${SOURCE_TYPE_LABELS[type]}: ${src.title}`;
        return (
          <button key={i} type="button" className={`source-link source-type-${type}`} onClick={() => open(src)} title={tooltip}>
            {type === 'graph' ? 'Graph' : type === 'external' ? 'Web' : `Ch. ${src.chapterOrder}`}
          </button>
        );
      })}
    </div>
  );
}

function Images({ images, storyId }: { images: ChatImage[]; storyId: string }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const close = () => setExpanded(null);

  return (
    <div className="chat-images">
      {images.map((img, i) => {
        const key = img.assetId || `ch-img-${i}`;
        const src = img.assetId
          ? `${API_BASE}/api/assets/${img.assetId}/image`
          : `${API_BASE}/api/stories/${img.storyId ?? storyId}/image?path=${encodeURIComponent(img.href)}`;
        return (
          <div key={key} className="chat-image-thumb">
            <button type="button" className="image-button" aria-label={`Enlarge image: ${img.description}`}
              onClick={() => setExpanded(key)}>
              <img src={src} alt={img.description} />
            </button>
            {expanded === key && (
              <Lightbox src={src} label={img.description} caption={img.description} onClose={close} />
            )}
          </div>
        );
      })}
    </div>
  );
}

function Signals({ message }: { message: Message }) {
  return (
    <div className="chat-signals">
      {message.confidence && (
        <span
          className={`confidence-badge confidence-${message.confidence}`}
          title={message.traceId ? `Trace: ${message.traceId}` : undefined}
        >
          {CONFIDENCE_LABELS[message.confidence]}
        </span>
      )}
      {message.insufficientContext && (
        <span className="limited-info-note" title="The answer may be incomplete for your current chapter.">
          limited info
        </span>
      )}
    </div>
  );
}

export function ChatMessages({ messages, sending, storyId }: ChatMessagesProps) {
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Not for the greeting alone: it would pull the page away from where the reader is.
    if (messages.length > 1) endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [messages]);

  return (
    <div className="chat-messages" role="log" aria-live="polite" aria-label="Conversation">
      {messages.map((msg, idx) => (
        <div key={idx} className={`message ${msg.role}`}>
          <div className="bubble">
            <SafeMarkdown>{msg.content}</SafeMarkdown>
            {msg.role === 'ai' && (msg.confidence || msg.insufficientContext) && <Signals message={msg} />}
            {msg.sources && msg.sources.length > 0 && <Sources sources={msg.sources} storyId={storyId} />}
            {/* External sources (theory mode) — reader-submitted, spoiler-scoped [E#] pills */}
            {msg.externalSources && msg.externalSources.length > 0 && (
              <div className="external-pills">
                {msg.externalSources.map((ext, i) =>
                  ext.sourceUrl ? (
                    <a key={i} className="external-pill" href={ext.sourceUrl} target="_blank" rel="noreferrer"
                       title={ext.content}>[E{i + 1}] source</a>
                  ) : (
                    <span key={i} className="external-pill" title={ext.content}>[E{i + 1}] fan theory</span>
                  ),
                )}
              </div>
            )}
            {msg.images && msg.images.length > 0 && <Images images={msg.images} storyId={storyId} />}
          </div>
        </div>
      ))}
      {sending && <div className="message ai"><div className="bubble typing">Thinking...</div></div>}
      <div ref={endRef} />
    </div>
  );
}
