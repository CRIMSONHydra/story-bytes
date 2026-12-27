/** An upload as what appending it to a story adds: one chapter, plus its character pages. */

import { nextChapterOrder } from './chapterOrder';
import { defaultChapterTitle, toAppendedChapters, type Extraction } from './extraction';

export const appendedChapter = async (
  extraction: Extraction,
  filePath: string,
  target: { storyId: string; title?: string },
): Promise<Extraction> => {
  // Numbered like the extractors number theirs: the chapter at order 0 is "Chapter 1".
  const fallback = defaultChapterTitle(filePath, (await nextChapterOrder(target.storyId)) + 1);
  return toAppendedChapters(extraction, target.title, fallback);
};
