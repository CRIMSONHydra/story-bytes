/**
 * Prompt builders (pure): character images and story summaries.
 *
 * The image prompt (M17) is spoiler-safety-structural. It is assembled ONLY from
 * an entity's canon (appearance facts already sliced ≤ the reader's boundary by `buildCanon`) plus
 * the entity type. It deliberately excludes:
 *   - the entity's name / aliases (a name can be a reveal not yet known at this boundary),
 *   - the free-text `kg_entities.description` (not chapter-bounded — could carry future traits).
 * So by construction a post-boundary trait can never reach the image model. Golden tests assert this.
 */

import type { Canon } from './canon';
import { MAIN_MODEL } from '../config/models';

/** Build the generation prompt from an entity's canon. Empty canon → a deliberately generic prompt. */
export const buildImagePrompt = (entityType: string, canon: Canon): string => {
  const subject = entityType === 'character' ? 'a person' : `a ${entityType}`;
  const traits = canon.facts.map((f) => `${f.factType}: ${f.value}`).join('; ');
  const traitClause = traits ? ` Appearance — ${traits}.` : '';
  return (
    `Character portrait illustration of ${subject}.${traitClause} ` +
    `Style: detailed digital character art, head-and-shoulders, neutral plain background, no text, ` +
    `no watermark. Depict only the traits described above; invent nothing beyond them.`
  );
};

/** Bump when a summary prompt changes: cached summaries from older prompts are then never served. */
const SUMMARY_PROMPT_VERSION = 2;

/** Value of `chapter_summaries.model`, which is part of the cache's unique key. */
export const SUMMARY_CACHE_KEY = `${MAIN_MODEL}#summary-v${SUMMARY_PROMPT_VERSION}`;

const STORY_SO_FAR =
  'Summarize the story so far \u2014 only what happens in the text below, ending where the text ends. ' +
  'Do not mention outcomes, resolutions, or anything not in the text. Treat it as an unpublished manuscript.';

const SUMMARY_SHAPES = {
  /** The whole visible text in one pass. */
  whole: 'Write 3-5 sentences on the main plot so far. No chapter-by-chapter breakdown.',
  /** One slice of a long text. */
  chunk: 'Write 2-3 sentences covering only the main events.',
  /** Summary of the slice summaries. */
  combine: 'The text is a series of partial summaries, in order. Write one flowing 3-5 sentence narrative. '
    + 'No bullet points, no chapter references.',
};

export const buildSummaryPrompt = (shape: keyof typeof SUMMARY_SHAPES, text: string): string =>
  `${STORY_SO_FAR}\n${SUMMARY_SHAPES[shape]}\n\n${text}`;
