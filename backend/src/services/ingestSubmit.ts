/** Stage an uploaded file and enqueue its ingest. Images are served from the asset store the loader
 * fills, so the upload itself is not kept once the job is done. */

import { createHash, randomUUID } from 'crypto';
import { copyFile, mkdir, readFile, rm, unlink } from 'fs/promises';
import { basename, resolve } from 'path';

import { createIngestJob, findReusableJobBySha, logJobError, setIngestStatus } from '../jobs/progress';
import { enqueueIngest } from '../jobs/queue';
import { getProjectRoot } from './paths';

export interface IngestUpload {
  /** The upload middleware's temporary file; consumed. */
  tempPath: string;
  originalName: string;
  ext: string;
  seriesTitle?: string;
}

export interface IngestSubmission {
  jobId: string;
  status: string;
  deduplicated?: boolean;
}

/** Identical uploads (same sha256) reuse the existing in-flight/completed job. */
export const submitIngest = async (upload: IngestUpload): Promise<IngestSubmission> => {
  const { tempPath, ext, seriesTitle } = upload;
  const filename = basename(upload.originalName);

  // Durable per-request work dir (survives the response; the worker cleans it up).
  const workDir = resolve(getProjectRoot(), 'processed', `ingest-${randomUUID()}`);
  await mkdir(workDir, { recursive: true });
  const filePath = resolve(workDir, filename);
  const discardWorkDir = () => rm(workDir, { recursive: true, force: true }).catch(() => { /* best effort */ });
  await copyFile(tempPath, filePath);

  const sha = createHash('sha256').update(await readFile(filePath)).digest('hex');
  await unlink(tempPath).catch(() => { /* multer temp no longer needed */ });

  const existing = await findReusableJobBySha(sha);
  if (existing) {
    await discardWorkDir();
    return { jobId: existing.jobId, status: existing.status, deduplicated: true };
  }

  // The row is written first so the worker always finds it. If either step fails, don't orphan the
  // staged work dir on disk.
  const jobId = randomUUID();
  try {
    await createIngestJob(jobId, { sourceSha256: sha, filename, seriesTitle });
    await enqueueIngest(jobId, { filePath, workDir, filename, ext, seriesTitle });
    return { jobId, status: 'queued' };
  } catch (error) {
    await setIngestStatus(jobId, 'failed', { error: 'Could not queue the ingest' }).catch(logJobError);
    await discardWorkDir();
    throw error;
  }
};
