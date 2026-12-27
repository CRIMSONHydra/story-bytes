export type SourceType = 'block' | 'graph' | 'external';
export type Confidence = 'high' | 'medium' | 'low';
export type ChatMode = 'recall' | 'foreshadowing' | 'theory';

export interface ChatSource {
  storyId?: string;
  chapterOrder: number;
  blockId: string;
  title: string;
  snippet?: string;
  sourceType?: SourceType;
}

export interface ChatImage {
  assetId: string;
  href: string;
  description: string;
  storyId?: string;
}

export interface ExternalSource {
  content: string;
  sourceUrl: string | null;
}

export interface ChatReply {
  answer: string;
  sources?: ChatSource[];
  images?: ChatImage[];
  externalSources?: ExternalSource[];
  confidence?: Confidence;
  insufficientContext?: boolean;
  traceId?: string;
}

export interface Message extends Omit<ChatReply, 'answer'> {
  role: 'user' | 'ai';
  content: string;
  /** The greeting and error notices: shown, but not part of the conversation sent as history. */
  local?: boolean;
  /** The spoiler limit this turn was asked or answered under. */
  at?: Boundary;
}

/** How far the reader has allowed answers to go: a chapter of one volume. */
export interface Boundary {
  storyId: string;
  chapter: number;
}
