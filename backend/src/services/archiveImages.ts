/**
 * Images inside legacy EPUB/CBZ archives (both ZIP containers), read by exact entry name. Parsed
 * archives are kept in a small LRU so a page full of illustrations reads the file once.
 */

import { readFile, stat } from 'fs/promises';
import type JSZip from 'jszip';

import { imageMimeForPath } from './imageMime';

const CACHE_SIZE = 4;

interface CachedArchive {
  stamp: string;
  zip: Promise<JSZip>;
}

/** Insertion order is recency order: the first key is the least recently used. */
const cache = new Map<string, CachedArchive>();

export const clearArchiveCache = (): void => cache.clear();

const parse = async (archivePath: string): Promise<JSZip> => {
  const { default: Zip } = await import('jszip');
  return Zip.loadAsync(await readFile(archivePath));
};

const openArchive = async (archivePath: string): Promise<JSZip> => {
  const { mtimeMs, size } = await stat(archivePath);
  const stamp = `${mtimeMs}:${size}`;
  const hit = cache.get(archivePath);
  const entry = hit?.stamp === stamp ? hit : { stamp, zip: parse(archivePath) };
  cache.delete(archivePath);
  cache.set(archivePath, entry);
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value as string);
  try {
    return await entry.zip;
  } catch (err) {
    cache.delete(archivePath);
    throw err;
  }
};

export interface ArchiveImage {
  data: Buffer;
  contentType: string;
}

/**
 * Read the image `internalPath` out of the archive: that entry, or the same path under the usual
 * `OEBPS/`/`OPS/` EPUB roots. Null when there is no such image; throws when the archive is unreadable.
 */
export const extractImageFromArchive = async (
  archivePath: string,
  internalPath: string,
): Promise<ArchiveImage | null> => {
  const contentType = imageMimeForPath(internalPath);
  if (!contentType) return null;
  const zip = await openArchive(archivePath);

  for (const candidate of [internalPath, `OEBPS/${internalPath}`, `OPS/${internalPath}`]) {
    const entry = zip.file(candidate);
    if (entry) return { data: await entry.async('nodebuffer'), contentType };
  }
  return null;
};
