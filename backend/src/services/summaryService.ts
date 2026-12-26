/**
 * Spoiler-safe "story so far" summaries. Long texts are summarized in chunks and then combined;
 * results are cached per (story, boundary, prompt version) and pass the future-entity guard.
 */

import { getModel } from './llm';
import { getChapterTexts, getCachedSummary, saveSummary } from './db';
import { buildSummaryPrompt, SUMMARY_CACHE_KEY } from './promptBuilder';
import { checkFutureEntityMentions } from './answerGuard';
import { clampToStory, listSeriesVolumes, priorVolumesOf } from './spoilerScope';

const MAX_CHUNK_CHARS = 30000;

export const SUMMARY_FALLBACK =
  "A summary isn't available for this point in the story without risking a spoiler from further ahead.";

interface ChapterText {
  chapter_order: number;
  title: string;
  aggregated_text: string;
}

const formatChapter = (c: ChapterText): string =>
  `## Chapter ${c.chapter_order}: ${c.title}\n${c.aggregated_text || '(no text)'}`;

/** Split formatted chapters into groups of at most MAX_CHUNK_CHARS (an oversized chapter is alone). */
const toChunks = (entries: string[]): string[] => {
  const chunks: string[] = [];
  let chunk = '';
  for (const entry of entries) {
    if (chunk && chunk.length + entry.length > MAX_CHUNK_CHARS) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += `${entry}\n\n`;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
};

const generateSummary = async (storyId: string, chapters: ChapterText[]): Promise<string> => {
  const model = getModel();
  const run = async (shape: Parameters<typeof buildSummaryPrompt>[0], text: string): Promise<string> => {
    const result = await model.generateContent(buildSummaryPrompt(shape, text), {
      tier: 'main', usageContext: 'summary', storyId,
    });
    return result.response.text();
  };

  const entries = chapters.map(formatChapter);
  const allText = entries.join('\n\n');
  if (allText.length <= MAX_CHUNK_CHARS) return run('whole', allText);

  const parts: string[] = [];
  for (const chunk of toChunks(entries)) parts.push(await run('chunk', chunk));
  return run('combine', parts.map((s, i) => `Part ${i + 1}:\n${s}`).join('\n\n'));
};

/**
 * `reader` is who the summary is shown to, when that is not a reader of this volume itself: the
 * future-entity guard judges against what they have read.
 */
export const summarizeStory = async (
  storyId: string,
  upToChapter: number,
  reader?: { storyId: string; boundary: number },
): Promise<string> => {
  const boundary = await clampToStory(storyId, upToChapter);
  const leaks = (text: string): Promise<boolean> =>
    checkFutureEntityMentions(text, reader?.storyId ?? storyId, reader?.boundary ?? boundary);

  // A cached summary is guarded again: the graph may have been extracted after it was written.
  const cached = await getCachedSummary(storyId, boundary, SUMMARY_CACHE_KEY);
  if (cached) {
    return (await leaks(cached)) ? SUMMARY_FALLBACK : cached;
  }

  const chapters = await getChapterTexts(storyId, boundary);
  if (chapters.length === 0) return 'No chapters found for this story.';

  const summary = await generateSummary(storyId, chapters);
  if (await leaks(summary)) return SUMMARY_FALLBACK;

  await saveSummary(storyId, boundary, summary, SUMMARY_CACHE_KEY);
  return summary;
};

/**
 * The story so far: every prior volume of the series in full, then this one up to the boundary. With
 * no prior volume (first, unnumbered or standalone) it is this story's summary alone.
 */
export const summarizeSeriesSoFar = async (storyId: string, boundary: number): Promise<string> => {
  const volumes = await listSeriesVolumes(storyId);
  const prior = priorVolumesOf(volumes, storyId);
  if (prior.length === 0) return summarizeStory(storyId, boundary);

  const current = volumes.filter((v) => v.storyId === storyId);
  const parts: string[] = [];
  for (const volume of [...prior, ...current]) {
    // Prior volumes are fully read; summarizeStory clamps this to their last chapter.
    const upTo = volume.storyId === storyId ? boundary : Number.MAX_SAFE_INTEGER;
    const summary = await summarizeStory(volume.storyId, upTo, { storyId, boundary });
    parts.push(`## ${volume.title}\n\n${summary}`);
  }
  return parts.join('\n\n---\n\n');
};
