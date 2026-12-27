/** The extractors' JSON output: whether it has chapter breaks, and folding it into one chapter. */

import { readFile, writeFile } from 'fs/promises';
import { parse } from 'path';

export interface ExtractedChapter {
  order: number;
  title?: string | null;
  is_front_matter?: boolean;
  /** Set by the extractors (front_matter.is_character_page): pages that come along with a chapter. */
  is_character_page?: boolean;
  text?: string | null;
  content: unknown[];
  raw_html?: unknown[];
}

export interface Extraction {
  title?: string | null;
  chapter_breaks_detected?: boolean;
  chapters: ExtractedChapter[];
}

const severalChapters = (count: number): Error =>
  new Error(`This file has ${count} chapters; only a single chapter can be added to a story`);

/** The extractors name their output after the input file. */
export const extractionName = (filename: string): string => `${filename.replace(/\.[^.]+$/, '')}.json`;

export const readExtraction = async (path: string): Promise<Extraction> =>
  JSON.parse(await readFile(path, 'utf8')) as Extraction;

export const writeExtraction = async (path: string, extraction: Extraction): Promise<void> => {
  await writeFile(path, JSON.stringify(extraction), 'utf8');
};

/** The chapters that are story: neither front matter nor character pages. */
export const storyChapters = (extraction: Extraction): ExtractedChapter[] =>
  extraction.chapters.filter((chapter) => !chapter.is_front_matter && !chapter.is_character_page);

/**
 * Nothing says where one chapter ends and the next begins: loading it as a story of its own would
 * unlock the whole file at once. A lone chapter next to cover or title pages counts too.
 */
export const isBreakless = (extraction: Extraction): boolean =>
  extraction.chapter_breaks_detected === false || storyChapters(extraction).length <= 1;

/** Undefined for no title, and for the "Chapter 1" the extractors give an untitled file. */
export const meaningfulTitle = (title: string | null | undefined): string | undefined => {
  const trimmed = title?.trim();
  return trimmed && !/^Chapter \d+$/.test(trimmed) ? trimmed : undefined;
};

/** For a chapter without a title of its own: the file name, else its number. */
export const defaultChapterTitle = (filename: string, chapterNumber: number): string =>
  parse(filename).name.replace(/[_\s-]+/g, ' ').trim() || `Chapter ${chapterNumber}`;

/** Several extracted pieces as one story chapter. */
const merged = (parts: ExtractedChapter[], title?: string, fallback?: string): ExtractedChapter => ({
  ...parts[0],
  title: title ?? meaningfulTitle(parts[0].title) ?? fallback,
  is_front_matter: false,
  text: parts.map((p) => p.text).filter(Boolean).join('\n\n'),
  content: parts.flatMap((p) => p.content),
  raw_html: parts.flatMap((p) => p.raw_html ?? []),
});

/**
 * The same file as what appending it adds: exactly one story chapter, along with any character pages
 * as ordinary chapters in file order. Front matter is left out. A file with no story chapter is one
 * chapter: its only non-front-matter one, else everything in it. Throws for several chapters.
 */
export const toAppendedChapters = (extraction: Extraction, title?: string, fallback?: string): Extraction => {
  const story = storyChapters(extraction);
  if (story.length > 1) throw severalChapters(story.length);
  if (story.length === 1) {
    const chapters = extraction.chapters.flatMap((chapter) => {
      if (chapter === story[0]) return [merged([chapter], title, fallback)];
      return chapter.is_character_page ? [{ ...chapter, is_front_matter: false }] : [];
    });
    return { ...extraction, chapters };
  }

  const pages = extraction.chapters.filter((chapter) => !chapter.is_front_matter);
  if (pages.length > 1) throw severalChapters(pages.length);
  const parts = pages.length === 1 ? pages : extraction.chapters;
  if (parts.length === 0) throw new Error('No chapter was extracted from this file');
  return { ...extraction, chapters: [merged(parts, title, fallback)] };
};
