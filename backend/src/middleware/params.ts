/**
 * Parsers for the path and query values several controllers share.
 */

import { z } from 'zod';

import { badRequest, invalidId } from './errors';

const uuidSchema = z.string().uuid();
/** Digits only: `z.coerce` reads '' and ' ' as 0 and '0x10' as 16. Capped at the int column. */
export const boundarySchema = z.string().regex(/^\d+$/).transform(Number)
  .pipe(z.number().int().max(2_147_483_647));

/** A UUID route or query value, else 400 `INVALID_ID`. */
export const parseUuidParam = (value: unknown, message = 'Invalid id'): string => {
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) throw invalidId(message);
  return parsed.data;
};

/** The required `upToChapter` spoiler boundary, else 400. */
export const parseBoundary = (value: unknown): number => {
  const parsed = boundarySchema.safeParse(value);
  if (!parsed.success) throw badRequest('upToChapter (int >= 0) is required');
  return parsed.data;
};
