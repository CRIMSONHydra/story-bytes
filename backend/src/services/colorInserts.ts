/**
 * Colour-insert pages are front matter whose images depict later scenes, so they unlock at the end of
 * the volume. Mirrors `is_color_insert` in ingestion/front_matter.py; a test keeps the lists equal.
 */

export const COLOR_INSERT_TITLES: ReadonlySet<string> = new Set([
  'color insert', 'color inserts', 'colour insert', 'colour inserts',
  'insert illustration', 'insert illustrations', 'illustrations', 'frontispiece',
  'color illustrations', 'colour illustrations', 'color gallery', 'colour gallery',
  'color pages', 'colour pages', 'insert', 'inserts', 'illustration gallery',
]);

/** True if any part of the title ("Cover and Color Inserts") names a colour insert. */
export const isColorInsert = (title: string | null): boolean =>
  (title ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ')
    .replace(/ page$/, '')
    .split(/ (?:and|&) /)
    .some((part) => COLOR_INSERT_TITLES.has(part));
