/** Extractor output helpers: when an upload has no chapter breaks, and folding it into one chapter. */

import { describe, expect, it } from 'vitest';

import { defaultChapterTitle, isBreakless, meaningfulTitle, toAppendedChapters, type Extraction } from '../services/extraction';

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

describe('toAppendedChapters', () => {
  it('keeps the only story chapter and drops front matter', () => {
    const out = toAppendedChapters(doc(true, [chapter(0, { is_front_matter: true }), chapter(1)]));
    expect(out.chapters).toHaveLength(1);
    expect(out.chapters[0]).toMatchObject({ title: 'C1', text: 'text 1', is_front_matter: false });
  });

  it('uses the given title, else the chapter title, else the fallback', () => {
    expect(toAppendedChapters(doc(false, [chapter(0)]), 'Named', 'F').chapters[0].title).toBe('Named');
    expect(toAppendedChapters(doc(false, [chapter(0)]), undefined, 'F').chapters[0].title).toBe('C0');
  });

  it.each([null, '', '  ', 'Chapter 1', 'Chapter 12'])('replaces the extractor default %j', (title) => {
    expect(toAppendedChapters(doc(false, [chapter(0, { title })]), undefined, 'F').chapters[0].title).toBe('F');
  });

  it('keeps a lone chapter that was taken for front matter, as story content', () => {
    const out = toAppendedChapters(doc(false, [chapter(0, { is_front_matter: true })]));
    expect(out.chapters[0]).toMatchObject({ is_front_matter: false, text: 'text 0' });
  });

  it('joins several pieces when none is a story chapter', () => {
    const fm = { is_front_matter: true };
    const out = toAppendedChapters(doc(false, [chapter(0, fm), chapter(1, fm)]));
    expect(out.chapters[0].content).toHaveLength(2);
    expect(out.chapters[0].text).toBe('text 0\n\ntext 1');
  });

  it('refuses a file with several story chapters, or none at all', () => {
    expect(() => toAppendedChapters(doc(true, [chapter(0), chapter(1)]))).toThrow(/2 chapters/);
    expect(() => toAppendedChapters(doc(false, []))).toThrow(/no chapter/i);
  });
});

describe('character pages', () => {
  const page = (order: number, extra = {}) =>
    chapter(order, { title: 'Characters', is_character_page: true, ...extra });

  it('do not count towards the break-less check', () => {
    expect(isBreakless(doc(true, [chapter(0), page(1)]))).toBe(true);
    expect(isBreakless(doc(true, [page(0), page(1)]))).toBe(true);
    expect(isBreakless(doc(true, [chapter(0), chapter(1), page(2)]))).toBe(false);
  });

  it('are appended with the story chapter, in file order, as ordinary chapters', () => {
    const cover = chapter(0, { is_front_matter: true });
    // JSON from before the loader rule may still flag a character page.
    const out = toAppendedChapters(
      doc(true, [cover, page(1), chapter(2), page(3, { is_front_matter: true })]), 'The Gate');
    expect(out.chapters.map((c) => [c.order, c.title, Boolean(c.is_front_matter)])).toEqual([
      [1, 'Characters', false], [2, 'The Gate', false], [3, 'Characters', false],
    ]);
    expect(out.chapters[1].content).toHaveLength(1);
  });

  it('do not let several story chapters through', () => {
    expect(() => toAppendedChapters(doc(true, [chapter(0), chapter(1), page(2)]))).toThrow(/2 chapters/);
  });

  it('are all appended, under their own titles, when there is no story chapter', () => {
    const out = toAppendedChapters(
      doc(true, [chapter(0, { is_front_matter: true }), page(1), page(2, { title: 'Character Gallery' })]),
      'Ignored', 'F');
    expect(out.chapters.map((c) => [c.order, c.title, c.is_front_matter])).toEqual([
      [1, 'Characters', false], [2, 'Character Gallery', false],
    ]);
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
