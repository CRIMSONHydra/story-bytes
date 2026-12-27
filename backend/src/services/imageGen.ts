/**
 * Entity image orchestration (M17). Spoiler-gates the entity (existence at the boundary), builds the
 * canon-only prompt, and runs a cache → cap → generate state machine:
 *   - cache: one image per (entity_id, canon_hash); an unchanged canon reuses it (unless `force`)
 *   - cap:   IMAGE_GEN_DAILY_CAP generations started/day, forced ones included (cost guard); per
 *            account in accounts mode
 *   - gate:  IMAGE_GEN_ENABLED must be on
 * Images are written under DATA_DIR (private; served by id) and the exact prompt is stored for audit.
 * A ready row whose file is gone is marked 'missing' and rendered again on the next request.
 */

import { randomUUID } from 'crypto';
import { readFile } from 'fs/promises';

import { env } from '../config/env';
import { pool } from '../db/pool';
import { currentAccountId } from './requestContext';
import { fileExists, generatedFilePath, removeGeneratedFile, writeGeneratedFile } from './generatedStore';
import { imageMimeForPath } from './imageMime';
import { getEntityCanon } from './canon';
import { loadSeriesView } from './seriesNodes';
import type { GraphScope } from './spoilerScope';
import { buildImagePrompt } from './promptBuilder';
import { generateImage, type ImageAttempt } from './generator';
import { recordUsage } from './usage';
import { logger } from './logger';
import { IMAGE_GEN_MODEL, IMAGE_GEN_ENABLED, IMAGE_GEN_DAILY_CAP } from '../config/models';

export interface EntityImageResult {
  status: 'ready' | 'blocked' | 'failed';
  imageId?: string;
  cached?: boolean;
  reason?: string;
}

const extFor = (mime: string): string =>
  mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';

const markMissing = async (imageId: string): Promise<void> => {
  await pool.query("UPDATE generated_images SET status = 'missing' WHERE image_id = $1", [imageId]);
};

/** A ready render of any of the character's rows with this canon: same facts, same picture. */
const findRender = async (memberIds: string[], canonHash: string): Promise<string | null> => {
  const { rows } = await pool.query<{ image_id: string; file_path: string | null }>(
    `SELECT image_id, file_path FROM generated_images
     WHERE entity_id = ANY($1::uuid[]) AND canon_hash = $2 AND status = 'ready'
     ORDER BY created_at DESC`,
    [memberIds, canonHash],
  );
  for (const row of rows) {
    if (row.file_path && (await fileExists(generatedFilePath(row.file_path)))) return row.image_id;
    await markMissing(row.image_id);
  }
  return null;
};

/** Take one of today's generations, in a single statement so concurrent requests cannot overshoot. */
const reserveGeneration = async (): Promise<boolean> => {
  if (IMAGE_GEN_DAILY_CAP < 1) return false;
  const [table, key, value, params] = env.authMode === 'accounts'
    ? ['image_generation_account_days', 'account_id, day', '$2, CURRENT_DATE', [currentAccountId()]]
    : ['image_generation_days', 'day', 'CURRENT_DATE', []];
  const { rows } = await pool.query(
    `INSERT INTO ${table} AS d (${key}, used) VALUES (${value}, 1)
     ON CONFLICT (${key}) DO UPDATE SET used = d.used + 1 WHERE d.used < $1
     RETURNING used`,
    [IMAGE_GEN_DAILY_CAP, ...params],
  );
  return rows.length > 0;
};

/** Every API response is billed, whether or not the image in it ends up stored. */
const recordAttempt = (attempt: ImageAttempt): void =>
  recordUsage({
    context: attempt.produced ? 'image-gen' : 'image-gen-failed',
    model: IMAGE_GEN_MODEL,
    inputTokens: attempt.inputTokens,
    outputTokens: attempt.outputTokens,
  });

/** Call the model, store the file, then the row. The file is removed again if the row fails. */
const renderPortrait = async (entityId: string, canonHash: string, prompt: string): Promise<string> => {
  const image = await generateImage(prompt, recordAttempt);
  const imageId = randomUUID();
  const filePath = await writeGeneratedFile(`${imageId}.${extFor(image.mimeType)}`, image.data);
  try {
    await pool.query(
      `INSERT INTO generated_images (image_id, entity_id, canon_hash, file_path, prompt, model, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'ready')
       ON CONFLICT (entity_id, canon_hash)
       DO UPDATE SET image_id = EXCLUDED.image_id, file_path = EXCLUDED.file_path,
                     prompt = EXCLUDED.prompt, model = EXCLUDED.model, status = 'ready', created_at = NOW()`,
      [imageId, entityId, canonHash, filePath, prompt, IMAGE_GEN_MODEL],
    );
  } catch (err) {
    await removeGeneratedFile(filePath);
    throw err;
  }
  return imageId;
};

/** Note a failure without clobbering an existing row (a failed force-regen keeps the old image). */
const recordFailure = async (entityId: string, canonHash: string, prompt: string): Promise<void> => {
  try {
    await pool.query(
      `INSERT INTO generated_images (entity_id, canon_hash, prompt, model, status)
       VALUES ($1, $2, $3, $4, 'failed') ON CONFLICT (entity_id, canon_hash) DO NOTHING`,
      [entityId, canonHash, prompt, IMAGE_GEN_MODEL],
    );
  } catch (err) {
    logger.warn({ err, entityId }, 'Could not record the failed image generation');
  }
};

/**
 * Return (or generate) the image for an entity as this reader knows it. Returns null when the entity
 * is unknown or not yet revealed (existence is a spoiler → the controller 404s).
 */
export const getOrGenerateEntityImage = async (
  entityId: string,
  scope: GraphScope,
  opts: { force?: boolean } = {},
): Promise<EntityImageResult | null> => {
  const { nodes } = await loadSeriesView(scope);
  const node = nodes.find((n) => n.memberIds.includes(entityId));
  if (!node) return null; // unrevealed = spoiler

  const canon = await getEntityCanon(node.memberIds, scope);

  const cached = await findRender(node.memberIds, canon.canonHash);
  if (cached && !opts.force) return { status: 'ready', imageId: cached, cached: true };

  if (!IMAGE_GEN_ENABLED) return { status: 'blocked', reason: 'Image generation is disabled' };

  if (!(await reserveGeneration())) return { status: 'blocked', reason: 'Daily image cap reached' };

  const prompt = buildImagePrompt(node.entityType, canon);
  try {
    const imageId = await renderPortrait(node.entityId, canon.canonHash, prompt);
    return { status: 'ready', imageId, cached: false };
  } catch (err) {
    logger.error({ err, entityId }, 'Image generation failed');
    await recordFailure(node.entityId, canon.canonHash, prompt);
    return { status: 'failed', reason: err instanceof Error ? err.message : 'generation error' };
  }
};

/** Serve a generated image's bytes from disk (ready only). */
export const getGeneratedImageFile = async (
  imageId: string,
): Promise<{ data: Buffer; contentType: string } | null> => {
  const row = (await pool.query<{ file_path: string | null }>(
    "SELECT file_path FROM generated_images WHERE image_id = $1 AND status = 'ready'",
    [imageId],
  )).rows[0];
  if (!row?.file_path) return null;
  const contentType = imageMimeForPath(row.file_path);
  if (!contentType) return null;
  try {
    return { data: await readFile(generatedFilePath(row.file_path)), contentType };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') await markMissing(imageId);
    else logger.error({ err, imageId }, 'Could not read a generated image');
    return null;
  }
};

export interface CastMember {
  entityId: string;
  name: string;
  entityType: string;
  hasImage: boolean;
  imageId: string | null;
}

/** Revealed characters, each flagged with whether their CURRENT canon has an image. */
export const listCast = async (scope: GraphScope): Promise<CastMember[]> => {
  const characters = (await loadSeriesView(scope)).nodes
    .filter((n) => n.entityType === 'character')
    .sort((a, b) => a.name.localeCompare(b.name));

  // Parallelize the per-entity canon + image lookup (was a 2N+1 sequential round-trip).
  return Promise.all(characters.map(async (n) => {
    const canon = await getEntityCanon(n.memberIds, scope);
    const imageId = await findRender(n.memberIds, canon.canonHash);
    return {
      entityId: n.entityId, name: n.name, entityType: n.entityType,
      hasImage: imageId !== null, imageId,
    };
  }));
};
