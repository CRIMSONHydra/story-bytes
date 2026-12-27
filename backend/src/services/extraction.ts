/** The extractors' JSON output: whether it has chapter breaks, and folding it into one chapter. */

import { readFile, writeFile } from 'fs/promises';
import { parse } from 'path';

export interface ExtractedChapter {
  order: number;
  title?: string | null;
  is_front_matter?: boolean;
  text?: string | null;
  content: unknown[];
  raw_html?: unknown[];
}

export interface Extraction {
  title?: string | null;
  chapter_breaks_detected?: boolean;
  chapters: ExtractedChapter[];
}

/** The extractors name their output after the input file. */
// The stem as Python's Path.stem has it: a name like ".txt" has no extension to drop.
export const extractionName = (filename: string): string => `${parse(filename).name}.json`;

export const readExtraction = async (path: string): Promise<Extraction> =>
  JSON.parse(await readFile(path, 'utf8')) as Extraction;

export const writeExtraction = async (path: string, extraction: Extraction): Promise<void> => {
  await writeFile(path, JSON.stringify(extraction), 'utf8');
};

const storyChapters = (extraction: Extraction): ExtractedChapter[] =>
  extraction.chapters.filter((chapter) => !chapter.is_front_matter);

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

/**
 * The same file as exactly one story chapter, for appending: front matter is left out unless there is
 * nothing else. Throws for a file that holds several chapters.
 */
export const toSingleChapter = (extraction: Extraction, title?: string, fallback?: string): Extraction => {
  const story = storyChapters(extraction);
  if (story.length > 1) {
    throw new Error(`This file has ${story.length} chapters; only a single chapter can be added to a story`);
  }
  const parts = story.length === 1 ? story : extraction.chapters;
  if (parts.length === 0) throw new Error('No chapter was extracted from this file');

  const chapter: ExtractedChapter = {
    ...parts[0],
    title: title ?? meaningfulTitle(parts[0].title) ?? fallback,
    is_front_matter: false,
    text: parts.map((p) => p.text).filter(Boolean).join('\n\n'),
    content: parts.flatMap((p) => p.content),
    raw_html: parts.flatMap((p) => p.raw_html ?? []),
  };
  return { ...extraction, chapters: [chapter] };
};
