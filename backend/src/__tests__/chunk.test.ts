/**
 * Chunker tests (M13) — mirrors the Python split_into_chunks semantics: short text unchanged,
 * paragraph-boundary splitting without overlap, single long paragraph kept whole.
 */

import { describe, expect, it } from 'vitest';
import { CONTEXT_MAX_CHARS, embeddingInput, splitIntoChunks } from '../services/chunk';

describe('splitIntoChunks', () => {
  it('returns short text unchanged', () => {
    expect(splitIntoChunks('a short paragraph')).toEqual(['a short paragraph']);
  });

  it('keeps a single over-long paragraph whole (never splits mid-paragraph)', () => {
    const long = 'x'.repeat(5000);
    expect(splitIntoChunks(long)).toEqual([long]);
  });

  it('splits on paragraph boundaries without overlap', () => {
    const paras = Array.from({ length: 10 }, (_, i) => `Paragraph ${i} ` + 'y'.repeat(500));
    const text = paras.join('\n\n');
    const chunks = splitIntoChunks(text, 1600, 1200);
    expect(chunks.length).toBeGreaterThan(1);
    // every chunk is composed of whole paragraphs
    for (const chunk of chunks) {
      for (const piece of chunk.split('\n\n')) expect(paras).toContain(piece);
    }
    // concatenated chunks are exactly the source: no paragraph repeated, lost or cut
    expect(chunks.join('\n\n')).toBe(text);
  });
});

describe('embeddingInput', () => {
  it("prefixes the previous block's last paragraph", () => {
    expect(embeddingInput('First.\n\nThe last one.', 'Next block.')).toBe('The last one.\n\nNext block.');
  });

  it.each([null, undefined, '', '***', '  \n\n  '])('adds no context for previous block %j', (previous) => {
    expect(embeddingInput(previous, 'Next block.')).toBe('Next block.');
  });

  it('cuts an over-long previous paragraph to its tail', () => {
    const [context] = embeddingInput('a'.repeat(4000) + 'END', 'Next.').split('\n\n');
    expect(context).toHaveLength(CONTEXT_MAX_CHARS);
    expect(context.endsWith('END')).toBe(true);
  });
});

describe('embeddingInput with characters outside the basic plane', () => {
  it('never cuts one in half', () => {
    const previous = `\u{1F642}${'a'.repeat(CONTEXT_MAX_CHARS - 1)}`;
    expect(embeddingInput(previous, 'next')).toBe(`${previous}\n\nnext`);
  });

  it('counts characters, not UTF-16 units, as the ingestion side does', () => {
    expect(embeddingInput('\u{1F642}'.repeat(9), 'next')).toBe('next');
  });
});
