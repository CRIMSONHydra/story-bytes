/**
 * Token → dollar pricing (M6). Applied at READ time so re-pricing never needs a data backfill.
 * Rates are USD per 1M tokens; image models are priced per output image. Unknown models price at 0
 * (and are surfaced in the usage report) rather than guessing.
 *
 * Rates come from third-party sources as of PRICING_VERIFIED_ON — verify at
 * https://ai.google.dev/pricing before relying on them. The per-image price is an estimate.
 */

export const PRICING_VERIFIED_ON = '2026-12-26';

interface Rate {
  input: number; // $/1M input tokens
  output: number; // $/1M output tokens
  perImage?: number; // $ per generated image
}

const IMAGE_RATE: Rate = { input: 0, output: 0, perImage: 0.039 }; // estimate

const RATES: Record<string, Rate> = {
  'gemini-3.8-flash': { input: 0.75, output: 3.75 },
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
  'gemini-embedding-2': { input: 0.2, output: 0 },
  'gemini-nano-banana-3': IMAGE_RATE,
  'gemini-3.1-flash-image': IMAGE_RATE,
  // Earlier ids kept so historical rows still price correctly.
  'gemini-flash-latest': { input: 0.3, output: 2.5 },
  'gemini-flash-lite-latest': { input: 0.1, output: 0.4 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4 },
  'gemini-2.5-flash-image': IMAGE_RATE,
  'gemini-embedding-001': { input: 0.15, output: 0 },
};

export const isPriced = (model: string): boolean => model in RATES;

/** Dollar cost for a call. Returns 0 for unmodeled models (use isPriced to flag those). */
export const costFor = (model: string, inputTokens: number, outputTokens: number): number => {
  const rate = RATES[model];
  if (!rate) return 0;
  return (inputTokens / 1_000_000) * rate.input + (outputTokens / 1_000_000) * rate.output;
};

/** Dollar cost of `images` generated images; 0 for models not priced per image. */
export const costForImage = (model: string, images: number): number =>
  images * (RATES[model]?.perImage ?? 0);
