/**
 * Story images: the disk store `<DATA_DIR>/stories/<storyId>/`, then, for stories loaded before it
 * existed, the EPUB archive named by `stories.epub_path`.
 */

import { realpath, stat } from 'fs/promises';
import { join, resolve, sep } from 'path';

import { extractImageFromArchive } from './archiveImages';
import { getStoryById } from './db';
import { imageMimeForPath } from './imageMime';
import { logger } from './logger';
import { getDataDir, getProjectRoot } from './paths';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface StoryAsset {
  /** The file on disk, or the entry name when the bytes came out of an archive. */
  path: string;
  mime: string;
  /** Set only for archive entries, which have no file of their own. */
  data?: Buffer;
}

/** A relative, forward-slash path with no `..` segment or NUL byte. */
export const isSafeRelPath = (relPath: string): boolean =>
  relPath !== '' &&
  !relPath.includes('\0') &&
  !relPath.includes('\\') &&
  !relPath.startsWith('/') &&
  !/^[a-z]:/i.test(relPath) &&
  !relPath.split('/').includes('..');

const fromDisk = async (storyId: string, relPath: string, mime: string): Promise<StoryAsset | null> => {
  // The store names directories with the database's lowercase form.
  const storyDir = join(getDataDir(), 'stories', storyId.toLowerCase());
  try {
    // Real paths, so a symlink inside the store cannot point outside it.
    const [root, path] = await Promise.all([realpath(storyDir), realpath(join(storyDir, relPath))]);
    if (!path.startsWith(root + sep) || !(await stat(path)).isFile()) return null;
    return { path, mime };
  } catch {
    return null;
  }
};

const fromLegacyArchive = async (storyId: string, relPath: string): Promise<StoryAsset | null> => {
  const story = await getStoryById(storyId);
  if (!story?.epub_path) return null;
  // Stored either absolute or relative to the project root.
  const archive = resolve(getProjectRoot(), story.epub_path);
  try {
    const image = await extractImageFromArchive(archive, relPath);
    return image && { path: relPath, mime: image.contentType, data: image.data };
  } catch (err) {
    logger.warn({ err, storyId, archive }, 'Legacy story archive is unreadable');
    return null;
  }
};

/** Locate an image of one story. Null for unsafe paths, non-image types and unknown files. */
export const resolveStoryAsset = async (storyId: string, relPath: string): Promise<StoryAsset | null> => {
  const mime = imageMimeForPath(relPath);
  if (!mime || !UUID.test(storyId) || !isSafeRelPath(relPath)) return null;
  return (await fromDisk(storyId, relPath, mime)) ?? fromLegacyArchive(storyId, relPath);
};
