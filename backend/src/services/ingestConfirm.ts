/** Act on the uploader's answer about a break-less upload. */

import { basename, join } from 'path';

import { conflict, notFound } from '../middleware/errors';
import { claimAwaitingJob, getIngestJob, releaseClaimedJob } from '../jobs/progress';
import { enqueueIngestContinue } from '../jobs/queue';
import { QUEUE_INGEST_CONTINUE, type ConfirmTarget, type IngestJob } from '../jobs/types';
import { pendingDir } from './pendingUploads';
import { assertStoriesIdle } from './storyBusy';
import { withStoryLock } from './storyLock';

/** Claim the job; a chapter's story must exist and be idle, and is busy from this commit on. */
const claim = (jobId: string, target: ConfirmTarget): Promise<string | null> => {
  if (target.as === 'volume') return claimAwaitingJob(jobId, QUEUE_INGEST_CONTINUE, null);
  return withStoryLock(target.storyId, async (client, exists) => {
    if (!exists) throw notFound('Story not found');
    await assertStoriesIdle(client, [target.storyId]);
    return claimAwaitingJob(jobId, QUEUE_INGEST_CONTINUE, target.storyId, client);
  });
};

/** What the upload form said, unless the confirmation says otherwise. */
const withUploadDefaults = (target: ConfirmTarget, job: IngestJob): ConfirmTarget =>
  target.as === 'chapter'
    ? target
    : {
        ...target,
        seriesTitle: target.seriesTitle ?? job.seriesTitle ?? undefined,
        volumeNumber: target.volumeNumber ?? job.suggestion?.volumeNumber,
      };

export const confirmUpload = async (jobId: string, target: ConfirmTarget): Promise<void> => {
  const job = await getIngestJob(jobId);
  if (!job) throw notFound('Job not found');
  const notWaiting = () => conflict('Job is not awaiting confirmation');
  if (job.status !== 'awaiting_confirmation' || !job.filename) throw notWaiting();

  const extractedJson = await claim(jobId, target);
  if (!extractedJson) throw notWaiting();
  const dir = pendingDir(jobId);
  try {
    await enqueueIngestContinue(jobId, {
      filePath: join(dir, job.filename),
      jsonPath: join(dir, basename(extractedJson)),
      target: withUploadDefaults(target, job),
    });
  } catch (error) {
    await releaseClaimedJob(jobId);
    throw error;
  }
};
