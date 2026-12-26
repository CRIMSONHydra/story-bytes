/**
 * Token counts from a Gemini response. Thinking tokens are reported separately from the candidate
 * tokens but billed as output, so they are added to the output count.
 */

import type { GenerateContentResponseUsageMetadata } from '@google/genai';

export const tokenCounts = (
  usage: GenerateContentResponseUsageMetadata | undefined,
): { inputTokens: number; outputTokens: number } => ({
  inputTokens: usage?.promptTokenCount ?? 0,
  outputTokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
});
