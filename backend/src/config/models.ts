/**
 * Centralized Gemini model IDs (plan §11).
 *
 * Kept in one place so a model swap is a one-line, env-overridable change. Defaults are pinned
 * versions (not `-latest` aliases) so behaviour and pricing only change when we change them.
 * Note that the DB embedding TAG (block_embeddings.model, see EMBEDDING_MODEL_TAG in llm.ts) is a
 * separate value that must match stored vectors and is NOT the call-time embedding model id.
 */

import { ThinkingLevel, type ThinkingConfig } from '@google/genai';

/** Main reasoning model: chat, summaries, structured generation, image tagging/enrichment. */
export const MAIN_MODEL = process.env.GEMINI_MAIN_MODEL || 'gemini-3.8-flash';

/** Cheap/fast model: answer-guard, rewrite/judge, other JSON helpers. */
export const LITE_MODEL = process.env.GEMINI_LITE_MODEL || 'gemini-3.5-flash-lite';

/** Which of the two models a call is for. Callers state it; it is never inferred from a model id. */
export type ModelTier = 'main' | 'lite';

export const modelFor = (tier: ModelTier): string => (tier === 'lite' ? LITE_MODEL : MAIN_MODEL);

/**
 * Models known to accept MINIMAL thinking (docs/model-trial-2026-12.md). Others, e.g. gemini-3.8-flash,
 * reject the request, so they keep their default.
 */
const MINIMAL_THINKING_MODELS = new Set(['gemini-3.5-flash-lite', 'gemini-4-helium']);

/**
 * Thinking config for a call: minimal for the lite tier (short classification-style JSON) where its
 * model accepts that, else the model's own default (undefined).
 */
export const thinkingConfigFor = (tier: ModelTier): ThinkingConfig | undefined =>
  tier === 'lite' && MINIMAL_THINKING_MODELS.has(modelFor(tier))
    ? { thinkingLevel: ThinkingLevel.MINIMAL }
    : undefined;

/**
 * Embedding model. Migrated to gemini-embedding-2 (MRL, multimodal, 8192-token input, better MTEB):
 * it has NO task_type param — task instructions go IN the input text (see llm.ts) — and it
 * auto-normalizes truncated (non-3072) dimensions, so cosine works directly at 1536.
 */
export const EMBEDDING_MODEL_ID = process.env.GEMINI_EMBEDDING_MODEL || 'gemini-embedding-2';

/** Output dimensionality (MRL). 1536 is a recommended size, HNSW-indexable (<=2000), auto-normalized. */
export const EMBEDDING_DIMENSIONS = Number(process.env.GEMINI_EMBEDDING_DIMS || 1536);

/**
 * Image generation (M17). Nano Banana via generateContent image output.
 * Live generation is gated + capped: IMAGE_GEN_ENABLED (default on), IMAGE_GEN_DAILY_CAP images/day.
 * Generated character images are private (served from disk; no public sharing) per the IP posture.
 */
export const IMAGE_GEN_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-nano-banana-3';
export const IMAGE_GEN_ENABLED = (process.env.IMAGE_GEN_ENABLED || 'true') !== 'false';
export const IMAGE_GEN_DAILY_CAP = Number(process.env.IMAGE_GEN_DAILY_CAP || 25);
