/** Deterministic fake embeddings shared by the fixtures and the LLM mock. */

import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_ID } from '../config/models';

export const FAKE_MODEL_TAG = `${EMBEDDING_MODEL_ID}/${EMBEDDING_DIMENSIONS}`;

/** Seed the mocked query embedding uses: blocks seeded with it rank first. */
export const QUERY_SEED = 1;
/** Seed for ordinary (already-read) content: further from the query than QUERY_SEED rows. */
export const BENIGN_SEED = 2;

/** A normalized, deterministic vector for `seed`. */
export const FAKE_VECTOR = (seed: number): number[] => {
  const raw = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => Math.sin(seed * (i + 1)));
  const norm = Math.hypot(...raw);
  return raw.map((x) => x / norm);
};
