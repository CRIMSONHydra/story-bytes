/** The only image types the API serves (the loader stores the same set). */

import { extname } from 'path';

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp',
};

/** Content type for an image path, or null when the extension is not servable. */
export const imageMimeForPath = (path: string): string | null =>
  IMAGE_MIME[extname(path).toLowerCase()] ?? null;

export const isImageMime = (mime: string): boolean => Object.values(IMAGE_MIME).includes(mime);
