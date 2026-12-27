/** Which names occur in the text a reader has already read. */

import { pool } from '../db/pool';

/** A name with a capital is a proper noun and matches only as written ("Hope" is not "I hope so"). */
export const isProperName = (name: string): boolean => /\p{Lu}/u.test(name);

/** Backslash-escapes a name for use inside a regex (JavaScript and Postgres ARE alike). */
export const escapeRegex = (name: string): string => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** What counts as read: every chapter of the prior volumes, and this story up to the boundary. */
export interface ReadExtent {
  storyId: string;
  priorVolumeIds: readonly string[];
  boundary: number;
}

/**
 * The `names` that occur, as whole words and with the case rule of `isProperName`, in a text block of
 * a non-front-matter chapter within `extent`. One query; it stops at the first block holding a name.
 */
export const namesFoundInReadText = async (
  names: string[],
  { storyId, priorVolumeIds, boundary }: ReadExtent,
): Promise<Set<string>> => {
  const patterns = names.map((name) => `(?<![[:alnum:]_])${escapeRegex(name)}(?![[:alnum:]_])`);
  const { rows } = await pool.query<{ name: string }>(
    `SELECT n.name
     FROM unnest($1::text[], $2::text[], $3::boolean[]) AS n(name, pattern, proper)
     WHERE EXISTS (
       SELECT 1
       FROM chapters c
       JOIN chapter_blocks b ON b.chapter_id = c.chapter_id
       WHERE (c.story_id = ANY($4::uuid[]) OR (c.story_id = $5::uuid AND c.chapter_order <= $6))
         AND c.is_front_matter = false
         AND b.block_type = 'text'
         AND CASE WHEN n.proper THEN b.text_content ~ n.pattern ELSE b.text_content ~* n.pattern END
     )`,
    [names, patterns, names.map(isProperName), priorVolumeIds, storyId, boundary],
  );
  return new Set(rows.map((r) => r.name));
};
