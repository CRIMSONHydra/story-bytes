/**
 * Stand-in for services/llm: generation ECHOES its prompt, so anything that reached the model also
 * shows up in the response body where the canary sweep can see it.
 */

import { FAKE_MODEL_TAG, FAKE_VECTOR, QUERY_SEED } from './vectors';

export const EMBEDDING_MODEL = 'fake-embedding';
export const EMBEDDING_MODEL_TAG = FAKE_MODEL_TAG;
export const buildEmbeddingInput = (text: string): string => text;
export const generateEmbedding = async (): Promise<number[]> => FAKE_VECTOR(QUERY_SEED);

export const getModel = () => ({
  generateContent: async (prompt: string) => ({ response: { text: () => prompt } }),
});

export const generateJson = async (
  prompt: string,
  options?: { usageContext?: string },
): Promise<Record<string, unknown>> => {
  if (options?.usageContext === 'rewrite') {
    const question = prompt.split('Latest question: ').pop() ?? prompt;
    return { standaloneQuery: question, intent: /recap/i.test(question) ? 'summary' : 'recall' };
  }
  // Answer guard: never block, otherwise its fallback text would hide what the model was given.
  return { leaks: false };
};
