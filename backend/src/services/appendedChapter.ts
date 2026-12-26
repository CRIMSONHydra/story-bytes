/** An upload as the one chapter that appending it to a story adds. */

import { nextChapterOrder } from './chapterOrder';
import { defaultChapterTitle, toSingleChapter, type Extraction } from './extraction';

export const appendedChapter = async (
  extraction: Extraction,
  filePath: string,
  target: { storyId: string; title?: string },
): Promise<Extraction> => {
  // Numbered like the extractors number theirs: the chapter at order 0 is "Chapter 1".
  const fallback = defaultChapterTitle(filePath, (await nextChapterOrder(target.storyId)) + 1);
  return toSingleChapter(extraction, target.title, fallback);
};
