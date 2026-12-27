/** Act on the uploader's answer about a break-less upload. */

import { basename, join } from 'path';

import { ApiError, conflict, notFound } from '../middleware/errors';
import { claimAwaitingJob, getIngestJob, releaseClaimedJob } from '../jobs/progress';
import { enqueueIngestContinue } from '../jobs/queue';
import { QUEUE_INGEST_CONTINUE, type ConfirmTarget, type IngestJob } from '../jobs/types';
import { appendedChapter } from './appendedChapter';
import { extractionName, readExtraction } from './extraction';
import { pendingDir } from './pendingUploads';
import { assertStoriesIdle } from './storyBusy';
import { withStoryLock } from './storyLock';

/** Claim the job; a chapter's story must exist and be idle, and is busy from this commit on. */
const claim = (jobId: string, target: ConfirmTarget): Promise<string | null> => {
  if (target.as === 'volume') return claimAwaitingJob(jobId, QUEUE_INGEST_CONTINUE, target);
  return withStoryLock(target.storyId, async (client, exists) => {
    if (!exists) throw notFound('Story not found');
    await assertStoriesIdle(client, [target.storyId]);
    return claimAwaitingJob(jobId, QUEUE_INGEST_CONTINUE, target, client);
  });
};

/**
 * Everything the load depends on, decided now: a chapter's title, and for a volume what the upload
 * form said unless the confirmation says otherwise.
 */
const resolveTarget = async (target: ConfirmTarget, job: IngestJob, filePath: string): Promise<ConfirmTarget> => {
  if (target.as === 'volume') {
    return {
      ...target,
      seriesTitle: target.seriesTitle ?? job.seriesTitle ?? undefined,
      volumeNumber: target.volumeNumber ?? job.suggestion?.volumeNumber,
    };
  }
  if (target.title) return target;
  const extraction = await readExtraction(join(pendingDir(job.jobId), extractionName(basename(filePath))));
  const { chapters } = await appendedChapter(extraction, filePath, target);
  // The title is the story chapter's, which character pages may precede.
  const chapter = chapters.find((c) => !c.is_character_page) ?? chapters[0];
  return { ...target, title: chapter.title ?? undefined };
};

/**
 * A job whose load committed content can only be resumed: the request must ask for the same thing
 * (fields it leaves out are taken from the first attempt).
 */
const resumeTarget = (requested: ConfirmTarget, pinned: ConfirmTarget): ConfirmTarget => {
  const stored: Record<string, unknown> = { ...pinned };
  const differs = Object.entries(requested).some(([key, value]) => value !== undefined && stored[key] !== value);
  if (differs) {
    throw new ApiError(409, 'CONFIRM_TARGET_PINNED',
      'Part of this upload is already saved; it can only be resumed as it was started', { target: pinned });
  }
  return pinned;
};

export const confirmUpload = async (jobId: string, requested: ConfirmTarget): Promise<void> => {
  const job = await getIngestJob(jobId);
  if (!job) throw notFound('Job not found');
  const notWaiting = () => conflict('Job is not awaiting confirmation');
  if (job.status !== 'awaiting_confirmation' || !job.filename) throw notWaiting();

  const filePath = join(pendingDir(jobId), job.filename);
  const pinned = job.suggestion?.resumeOnly ? job.suggestion.target : undefined;
  const target = pinned ? resumeTarget(requested, pinned) : await resolveTarget(requested, job, filePath);

  const extractedJson = await claim(jobId, target);
  if (!extractedJson) throw notWaiting();
  try {
    await enqueueIngestContinue(jobId, {
      filePath,
      jsonPath: join(pendingDir(jobId), basename(extractedJson)),
      target,
    });
  } catch (error) {
    await releaseClaimedJob(jobId);
    throw error;
  }
};
