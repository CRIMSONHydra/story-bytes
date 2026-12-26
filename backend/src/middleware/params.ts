/**
 * Parsers for the path and query values several controllers share.
 */

import { z } from 'zod';

import { badRequest, invalidId } from './errors';

const uuidSchema = z.string().uuid();
const boundarySchema = z.coerce.number().int().min(0);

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
