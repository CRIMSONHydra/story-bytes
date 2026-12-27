/** Stage an uploaded file and enqueue its ingest. Images are served from the asset store the loader
 * fills, so the upload itself is not kept once the job is done. */

import { createHash, randomUUID } from 'crypto';
import { copyFile, mkdir, readFile, rm, unlink } from 'fs/promises';
import { basename, resolve } from 'path';

import { createIngestJob, findReusableJobBySha, logJobError, setIngestStatus } from '../jobs/progress';
import { enqueueIngest } from '../jobs/queue';
import { notFound } from '../middleware/errors';
import { confirmUpload } from './ingestConfirm';
import { getProjectRoot } from './paths';
import { assertStoriesIdle } from './storyBusy';
import { withStoryLock } from './storyLock';

export interface IngestUpload {
  /** The upload middleware's temporary file; consumed. */
  tempPath: string;
  originalName: string;
  ext: string;
  seriesTitle?: string;
  volumeNumber?: number;
  /** Append the file to this story as its next chapter. */
  targetStoryId?: string;
  title?: string;
}

export interface IngestSubmission {
  jobId: string;
  status: string;
  deduplicated?: boolean;
}

type JobFields = Parameters<typeof createIngestJob>[1];

/** A job that appends makes its story busy, so the story is checked and recorded in one step. */
const createJobFor = (jobId: string, fields: JobFields, targetStoryId?: string): Promise<void> => {
  if (!targetStoryId) return createIngestJob(jobId, fields);
  return withStoryLock(targetStoryId, async (client, exists) => {
    if (!exists) throw notFound('Story not found');
    await assertStoriesIdle(client, [targetStoryId]);
    await createIngestJob(jobId, { ...fields, storyId: targetStoryId }, client);
  });
};

/** Identical uploads (same sha256) reuse the existing in-flight/completed job. */
export const submitIngest = async (upload: IngestUpload): Promise<IngestSubmission> => {
  const { tempPath, ext, seriesTitle, volumeNumber, targetStoryId, title } = upload;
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
  // The same bytes are already waiting to be told what they are, and this says it.
  if (targetStoryId && existing?.status === 'awaiting_confirmation') {
    await discardWorkDir();
    await confirmUpload(existing.jobId, { as: 'chapter', storyId: targetStoryId, title });
    return { jobId: existing.jobId, status: 'queued', deduplicated: true };
  }
  // A job of another story (or of none) says nothing about adding these bytes to the target.
  if (existing && (!targetStoryId || existing.storyId === targetStoryId)) {
    await discardWorkDir();
    return { jobId: existing.jobId, status: existing.status, deduplicated: true };
  }

  // The row is written first so the worker always finds it. If either step fails, don't orphan the
  // staged work dir on disk.
  const jobId = randomUUID();
  try {
    await createJobFor(jobId, { sourceSha256: sha, filename, seriesTitle }, targetStoryId);
    await enqueueIngest(jobId, { filePath, workDir, filename, ext, seriesTitle, volumeNumber, targetStoryId, title });
    return { jobId, status: 'queued' };
  } catch (error) {
    await setIngestStatus(jobId, 'failed', { error: 'Could not queue the ingest' }).catch(logJobError);
    await discardWorkDir();
    throw error;
  }
};
