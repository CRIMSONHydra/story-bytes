/**
 * Portrait files under `<DATA_DIR>/generated/`. Rows store the path relative to DATA_DIR; absolute
 * paths are rows written when portraits lived in `<projectRoot>/generated`.
 */

import { access, copyFile, mkdir, rename, unlink, writeFile } from 'fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'path';

import { pool } from '../db/pool';
import { logger } from './logger';
import { getDataDir, getProjectRoot } from './paths';

const SUBDIR = 'generated';

export const generatedFilePath = (storedPath: string): string =>
  isAbsolute(storedPath) ? storedPath : resolve(getDataDir(), storedPath);

export const fileExists = async (path: string): Promise<boolean> => {
  try {
    await access(path);
    return true;
  } catch (err) {
    // Only a file that is really gone may be regenerated; a permission or I/O error may pass.
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
};

/** Write one portrait and return the path to store in its row. */
export const writeGeneratedFile = async (name: string, data: Buffer): Promise<string> => {
  const storedPath = `${SUBDIR}/${name}`;
  await mkdir(join(getDataDir(), SUBDIR), { recursive: true });
  await writeFile(generatedFilePath(storedPath), data);
  return storedPath;
};

export const removeGeneratedFile = (storedPath: string): Promise<void> =>
  unlink(generatedFilePath(storedPath)).catch(() => { /* best effort */ });

const move = async (from: string, to: string): Promise<void> => {
  await mkdir(dirname(to), { recursive: true });
  try {
    await rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err; // DATA_DIR on another volume
    await copyFile(from, to);
    await unlink(from);
  }
};

/** Move one old file (only ever from `<projectRoot>/generated`) and point its row at it. */
const moveOne = async (imageId: string, oldPath: string): Promise<boolean> => {
  const storedPath = `${SUBDIR}/${basename(oldPath)}`;
  const target = generatedFilePath(storedPath);
  const source = join(getProjectRoot(), SUBDIR, basename(oldPath));
  if (source !== target && (await fileExists(source))) await move(source, target);
  if (!(await fileExists(target))) return false;
  await pool.query('UPDATE generated_images SET file_path = $2 WHERE image_id = $1', [imageId, storedPath]);
  return true;
};

/** One-time, best-effort move of portraits into DATA_DIR at boot. Returns how many rows moved. */
export const moveLegacyGeneratedImages = async (): Promise<number> => {
  let moved = 0;
  try {
    const { rows } = await pool.query<{ image_id: string; file_path: string }>(
      `SELECT image_id, file_path FROM generated_images WHERE file_path LIKE '/%'`,
    );
    for (const row of rows) {
      try {
        if (await moveOne(row.image_id, row.file_path)) moved += 1;
      } catch (err) {
        logger.warn({ err, file: row.file_path }, 'Could not move a generated portrait');
      }
    }
    if (moved > 0) logger.info({ moved }, 'Moved generated portraits into DATA_DIR');
  } catch (err) {
    logger.warn({ err }, 'Could not move generated portraits into DATA_DIR');
  }
  return moved;
};
