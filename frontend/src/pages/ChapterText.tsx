export interface Block {
  block_id: string;
  block_type: 'text' | 'image';
  text_content?: string;
  image_src?: string;
}

/** Paragraphs of a text block, with `***` runs shown as scene breaks. */
const paragraphs = (text: string) => text.split(/\n\n+/).flatMap((para, i) => {
  const parts = para.split(/\s*\*{3,}\s*/);
  if (parts.length === 1) return [<p key={i}>{para}</p>];
  return parts.flatMap((part, j) => {
    const els: React.ReactElement[] = [];
    if (j > 0) els.push(<hr key={`${i}-br-${j}`} className="scene-break" />);
    if (part.trim()) els.push(<p key={`${i}-${j}`}>{part.trim()}</p>);
    return els;
  });
});

export function ChapterText({ blocks, imageUrl }: { blocks: Block[]; imageUrl: (src: string) => string }) {
  return (
    <div className="chapter-text">
      {blocks.map((block) => (
        <div key={block.block_id} id={`block-${block.block_id}`} className={`block ${block.block_type}`}>
          {block.block_type === 'text'
            ? paragraphs(block.text_content ?? '')
            : block.image_src && (
              <img src={imageUrl(block.image_src)} alt="Chapter illustration" className="chapter-image" />
            )}
        </div>
      ))}
    </div>
  );
}
