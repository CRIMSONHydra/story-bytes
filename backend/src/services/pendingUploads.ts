/**
 * Uploads awaiting confirmation: `<DATA_DIR>/pending/<jobId>/` holds the original file, the extracted
 * JSON and its images until the job is loaded, cancelled or expired. DATA_DIR because it is the
 * directory that survives restarts.
 */

import { cp, mkdir, readdir, rename, rm } from 'fs/promises';
import { basename, dirname, join } from 'path';

import { pool } from '../db/pool';
import { getDataDir } from './paths';

const root = (): string => join(getDataDir(), 'pending');

export const pendingDir = (jobId: string): string => {
  if (!jobId || jobId === '..' || jobId === '.' || basename(jobId) !== jobId) {
    throw new Error(`Invalid job id: ${jobId}`);
  }
  return join(root(), jobId);
};

/** Move a job's work dir into the pending store and return its new place. */
export const keepUpload = async (jobId: string, workDir: string): Promise<string> => {
  const target = pendingDir(jobId);
  await mkdir(dirname(target), { recursive: true });
  try {
    await rename(workDir, target);
  } catch (error) {
    // DATA_DIR may be on another volume than the work dir.
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await cp(workDir, target, { recursive: true });
    await rm(workDir, { recursive: true, force: true });
  }
  return target;
};

export const discardPending = async (jobId: string): Promise<void> => {
  await rm(pendingDir(jobId), { recursive: true, force: true });
};

/** Delete what no job will use any more: cancelled, expired, failed or left behind by a crash. */
export const sweepPendingUploads = async (): Promise<void> => {
  const ids = await readdir(root()).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (ids.length === 0) return;
  const { rows } = await pool.query<{ job_id: string }>(
    `SELECT job_id FROM ingest_jobs
     WHERE job_id = ANY($1::text[]) AND status IN ('queued', 'active', 'awaiting_confirmation')`,
    [ids],
  );
  const wanted = new Set(rows.map((r) => r.job_id));
  await Promise.all(ids.filter((id) => !wanted.has(id)).map(discardPending));
};
