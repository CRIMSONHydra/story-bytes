import ReactMarkdown from 'react-markdown';

/** Markdown written by a model: no images, which would load whatever URL it wrote. */
export function SafeMarkdown({ children }: { children: string }) {
  return <ReactMarkdown disallowedElements={['img']}>{children}</ReactMarkdown>;
}
