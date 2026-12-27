/**
 * Gemini wrapper tests: per-tier thinking config and token accounting. The SDK is mocked.
 */

// Default model ids must not depend on the developer's shell or .env overrides.
vi.hoisted(() => {
  for (const name of ['GEMINI_MAIN_MODEL', 'GEMINI_LITE_MODEL']) delete process.env[name];
});
vi.mock('dotenv', () => ({ default: { config: () => ({ parsed: {} }) } }));

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { generateContent, recordUsage } = vi.hoisted(() => ({ generateContent: vi.fn(), recordUsage: vi.fn() }));

vi.mock('@google/genai', async (orig) => ({
  ...(await orig<typeof import('@google/genai')>()),
  GoogleGenAI: class {
    models = { generateContent };
  },
}));
vi.mock('../services/usage', () => ({ recordUsage }));

import { ThinkingLevel } from '@google/genai';
import { LITE_MODEL, MAIN_MODEL } from '../config/models';
import { generateJson, getModel } from '../services/llm';
import { generateImage } from '../services/generator';

const usageMetadata = { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 7 };

describe('llm wrapper', () => {
  beforeEach(() => {
    generateContent.mockReset().mockResolvedValue({ text: '{"ok":true}', usageMetadata });
    recordUsage.mockReset();
  });

  it('uses minimal thinking for lite-tier JSON calls', async () => {
    await generateJson('p', { tier: 'lite', systemInstruction: 's' });
    expect(generateContent.mock.calls[0][0]).toMatchObject({
      model: LITE_MODEL,
      config: {
        responseMimeType: 'application/json',
        systemInstruction: 's',
        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
      },
    });
  });

  it('leaves thinking at the default when the lite model override rejects MINIMAL', async () => {
    vi.stubEnv('GEMINI_LITE_MODEL', 'gemini-3.8-flash');
    vi.resetModules();
    const models = await import('../config/models.js');
    expect(models.thinkingConfigFor('lite')).toBeUndefined();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('leaves thinking at the model default for main-tier calls', async () => {
    await generateJson('p', { tier: 'main' });
    await getModel().generateContent('p', { tier: 'main', temperature: 0 });
    for (const [params] of generateContent.mock.calls) {
      expect(params.model).toBe(MAIN_MODEL);
      expect(params.config?.thinkingConfig).toBeUndefined();
    }
  });

  it('follows the tier, not the model id, for lite text generation', async () => {
    await getModel().generateContent('p', { tier: 'lite' });
    expect(generateContent.mock.calls[0][0]).toMatchObject({
      model: LITE_MODEL,
      config: { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } },
    });
  });

  it('bills thinking tokens as output', async () => {
    await getModel().generateContent('p', { tier: 'main', usageContext: 'chat:recall' });
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({ context: 'chat:recall', inputTokens: 10, outputTokens: 12 }),
    );
  });

  it('records zeros when the response has no usage metadata', async () => {
    generateContent.mockResolvedValueOnce({ text: 'x' });
    await getModel().generateContent('p', { tier: 'main' });
    expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 0, outputTokens: 0 }));
  });

  it('includes thinking tokens in image-generation usage', async () => {
    generateContent.mockResolvedValueOnce({
      candidates: [{ content: { parts: [{ inlineData: { data: 'aGk=', mimeType: 'image/png' } }] } }],
      usageMetadata,
    });
    const onAttempt = vi.fn();
    await expect(generateImage('p', onAttempt)).resolves.toMatchObject({ mimeType: 'image/png' });
    expect(onAttempt.mock.calls).toEqual([[{ inputTokens: 10, outputTokens: 12, produced: true }]]);
  });

  it('reports every image attempt, including ones with no image or an API error', async () => {
    generateContent
      .mockResolvedValueOnce({ candidates: [], usageMetadata })
      .mockRejectedValueOnce(new Error('boom'));
    const onAttempt = vi.fn();
    await expect(generateImage('p', onAttempt)).rejects.toThrow('boom');
    expect(onAttempt.mock.calls).toEqual([
      [{ inputTokens: 10, outputTokens: 12, produced: false }],
      [{ inputTokens: 0, outputTokens: 0, produced: false }],
    ]);
  });
});
