/**
 * Manual live smoke test of the configured Gemini models (`pnpm --filter backend smoke:models`).
 * Calls the real API (costs a few cents); never run from automated tests.
 * It records no `llm_usage` rows by design: it needs no database, and its calls are not app usage.
 */

// Must stay first: loads .env so model overrides apply when config/models is evaluated.
import { env } from '../config/env';

import { GoogleGenAI } from '@google/genai';
import * as models from '../config/models';
import { tokenCounts } from '../services/tokens';

const run = async (): Promise<void> => {
  const apiKey = env.geminiApiKey;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set');

  const ai = new GoogleGenAI({ apiKey });
  let failures = 0;

  const check = async (label: string, probe: () => Promise<string>): Promise<void> => {
    try {
      console.log(`OK   ${label}: ${await probe()}`);
    } catch (err) {
      failures++;
      console.log(`FAIL ${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  for (const model of [models.MAIN_MODEL, models.LITE_MODEL]) {
    await check(model, async () => {
      const thinkingConfig = models.thinkingConfigFor(model === models.LITE_MODEL ? 'lite' : 'main');
      const res = await ai.models.generateContent({
        model,
        contents: 'Reply with the single word: ready',
        config: thinkingConfig ? { thinkingConfig } : undefined,
      });
      if (!res.text) throw new Error('empty response');
      const thoughts = res.usageMetadata?.thoughtsTokenCount ?? 0;
      return `modelVersion=${res.modelVersion} text=${JSON.stringify(res.text.trim())} usage=${JSON.stringify(tokenCounts(res.usageMetadata))} thoughts=${thoughts}`;
    });
  }

  await check(models.EMBEDDING_MODEL_ID, async () => {
    const res = await ai.models.embedContent({
      model: models.EMBEDDING_MODEL_ID,
      contents: 'text: smoke test',
      config: { outputDimensionality: models.EMBEDDING_DIMENSIONS },
    });
    const length = res.embeddings?.[0]?.values?.length ?? 0;
    if (length !== models.EMBEDDING_DIMENSIONS) throw new Error(`unexpected vector length ${length}`);
    return `length=${length}`;
  });

  await check(models.IMAGE_GEN_MODEL, async () => {
    const res = await ai.models.generateContent({
      model: models.IMAGE_GEN_MODEL,
      contents: 'A simple flat icon of a closed red book on a white background.',
    });
    const image = res.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData;
    if (!image?.data) throw new Error('no inline image part returned');
    const bytes = Buffer.from(image.data, 'base64').length;
    return `modelVersion=${res.modelVersion} mimeType=${image.mimeType} bytes=${bytes} usage=${JSON.stringify(tokenCounts(res.usageMetadata))}`;
  });

  if (failures > 0) process.exitCode = 1;
};

run().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
