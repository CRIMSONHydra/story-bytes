/**
 * Text chunking (M13) — a TypeScript mirror of ingestion `split_into_chunks` (load_to_db.py) so
 * backend-side paste/append produces the same block granularity as file ingestion. Splits an
 * over-long text on paragraph boundaries into ~targetChars sub-chunks, each paragraph in exactly one
 * (the reader renders every block); text at or under maxChars is returned unchanged; a single
 * over-long paragraph is kept whole. `embeddingInput` mirrors ingestion/windowing.py.
 */

export const splitIntoChunks = (text: string, maxChars = 1600, targetChars = 1200): string[] => {
  if (!text || text.length <= maxChars) return [text];

  const paras = text.split(/\n\s*\n/).filter((p) => p.trim());
  if (paras.length <= 1) return [text];

  const chunks: string[] = [];
  let cur: string[] = [];
  let curLen = 0;
  for (const p of paras) {
    if (cur.length > 0 && curLen + p.length > targetChars) {
      chunks.push(cur.join('\n\n'));
      cur = [];
      curLen = 0;
    }
    cur.push(p);
    curLen += p.length;
  }
  if (cur.length > 0) chunks.push(cur.join('\n\n'));
  return chunks;
};

/** Blocks this short (scene breaks and the like) carry nothing searchable. */
export const MIN_SUBSTANTIAL_CHARS = 10;
/** One unbroken paragraph can be any length; only its tail is carried. */
export const CONTEXT_MAX_CHARS = 1200;

/** What a block is embedded as: the previous block's last paragraph, then the block itself. */
export const embeddingInput = (previousBlock: string | null | undefined, block: string): string => {
  const previous = (previousBlock ?? '').trim();
  // Counted and cut in code points, as Python does: a UTF-16 slice can halve an emoji.
  if (Array.from(previous).length <= MIN_SUBSTANTIAL_CHARS) return block;
  const lastParagraph = previous.split(/\n\s*\n/).at(-1)!;
  return `${Array.from(lastParagraph).slice(-CONTEXT_MAX_CHARS).join('')}\n\n${block}`;
};
