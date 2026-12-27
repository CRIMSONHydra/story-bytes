/** Extractor output helpers: when an upload has no chapter breaks, and folding it into one chapter. */

import { describe, expect, it } from 'vitest';

import { defaultChapterTitle, isBreakless, meaningfulTitle, toSingleChapter, type Extraction } from '../services/extraction';

const chapter = (order: number, extra: Partial<Extraction['chapters'][number]> = {}) => ({
  order, title: `C${order}`, text: `text ${order}`, content: [{ type: 'text', text: `text ${order}` }], ...extra,
});
const doc = (breaks: boolean, chapters: Extraction['chapters']): Extraction => ({
  title: 'Book', chapter_breaks_detected: breaks, chapters,
});

describe('isBreakless', () => {
  it('is true when the extractor found no breaks', () => {
    expect(isBreakless(doc(false, [chapter(0)]))).toBe(true);
  });

  it('is true for one story chapter among front matter, whatever the extractor said', () => {
    const cover = chapter(0, { is_front_matter: true });
    expect(isBreakless(doc(true, [cover, chapter(1), chapter(2, { is_front_matter: true })]))).toBe(true);
    expect(isBreakless(doc(true, [cover]))).toBe(true);
  });

  it('is false for more than one story chapter', () => {
    expect(isBreakless(doc(true, [chapter(0), chapter(1)]))).toBe(false);
  });
});

describe('toSingleChapter', () => {
  it('keeps the only story chapter and drops front matter', () => {
    const out = toSingleChapter(doc(true, [chapter(0, { is_front_matter: true }), chapter(1)]));
    expect(out.chapters).toHaveLength(1);
    expect(out.chapters[0]).toMatchObject({ title: 'C1', text: 'text 1', is_front_matter: false });
  });

  it('uses the given title, else the chapter title, else the fallback', () => {
    expect(toSingleChapter(doc(false, [chapter(0)]), 'Named', 'F').chapters[0].title).toBe('Named');
    expect(toSingleChapter(doc(false, [chapter(0)]), undefined, 'F').chapters[0].title).toBe('C0');
  });

  it.each([null, '', '  ', 'Chapter 1', 'Chapter 12'])('replaces the extractor default %j', (title) => {
    expect(toSingleChapter(doc(false, [chapter(0, { title })]), undefined, 'F').chapters[0].title).toBe('F');
  });

  it('keeps a lone chapter that was taken for front matter, as story content', () => {
    const out = toSingleChapter(doc(false, [chapter(0, { is_front_matter: true })]));
    expect(out.chapters[0]).toMatchObject({ is_front_matter: false, text: 'text 0' });
  });

  it('joins several pieces when none is a story chapter', () => {
    const fm = { is_front_matter: true };
    const out = toSingleChapter(doc(false, [chapter(0, fm), chapter(1, fm)]));
    expect(out.chapters[0].content).toHaveLength(2);
    expect(out.chapters[0].text).toBe('text 0\n\ntext 1');
  });

  it('refuses a file with several story chapters, or none at all', () => {
    expect(() => toSingleChapter(doc(true, [chapter(0), chapter(1)]))).toThrow(/2 chapters/);
    expect(() => toSingleChapter(doc(false, []))).toThrow(/no chapter/i);
  });
});

describe('titles', () => {
  it('counts only a real title as one', () => {
    expect(meaningfulTitle('Chapter 1: The Gate')).toBe('Chapter 1: The Gate');
    expect(meaningfulTitle('Chapter 3')).toBeUndefined();
    expect(meaningfulTitle(undefined)).toBeUndefined();
  });

  it('defaults to the file name, tidied', () => {
    expect(defaultChapterTitle('iron_garden-ch--05.cbz', 6)).toBe('iron garden ch 05');
  });

  it('numbers the chapter when the file name says nothing', () => {
    expect(defaultChapterTitle('__-.cbz', 6)).toBe('Chapter 6');
  });
});
