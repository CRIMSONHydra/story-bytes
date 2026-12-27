/**
 * Enrichment pipeline (M5). Runs the image-enrichment script for a story and its series siblings.
 * Events are recorded under the ORIGINATING ingest job id (`parentJobId`) so the admin UI shows
 * enrichment progress on the same job timeline. Enrichment is post-completion polish: failures are
 * logged and surfaced as an event, but do not fail the ingest (which is already 'completed'). The
 * enrich job also has a tracking row of its own, which marks the story busy while it runs.
 */

import { runPythonJson } from '../../services/pythonRunner';
import { getProjectRoot } from '../../services/paths';
import { getSeriesTitleForStory, getStoryIdsBySeriesTitle } from '../../services/admin';
import { logger } from '../../services/logger';
import { JOB_TIMEOUT_MS, SCRIPT_TIMEOUT_MS } from '../timeouts';
import { QUEUE_ENRICH, type EnrichJobData } from '../types';
import { logJobError, recordJobEvent, setIngestStatus } from '../progress';

export const runEnrichPipeline = async (
  jobId: string,
  data: EnrichJobData & { parentJobId?: string },
  signal?: AbortSignal,
): Promise<void> => {
  const projectRoot = getProjectRoot();
  const trackId = data.parentJobId ?? data.storyId;
  const ev = (event: string, message?: string, payload?: Record<string, unknown>) =>
    recordJobEvent(trackId, { queue: QUEUE_ENRICH, event, stage: 'enrich', message, payload });

  const deadline = Date.now() + JOB_TIMEOUT_MS[QUEUE_ENRICH];
  const enrich = (storyId: string) =>
    runPythonJson(projectRoot, ['ingestion/enrich_images.py', '--story-id', storyId], {
      signal,
      timeoutMs: Math.max(Math.min(SCRIPT_TIMEOUT_MS.enrich, deadline - Date.now()), 1),
    });

  try {
    if (!(await setIngestStatus(jobId, 'active'))) return;
    await ev('progress', 'Enriching images with story context');
    // A failure here is reported after the siblings have had their turn.
    let ownFailure: unknown;
    try {
      await enrich(data.storyId);
    } catch (error) {
      if (signal?.aborted) throw error;
      ownFailure = error;
    }

    // Re-enrich the whole series so cross-volume character references resolve.
    const seriesTitle = await getSeriesTitleForStory(data.storyId);
    if (seriesTitle) {
      const seriesIds = await getStoryIdsBySeriesTitle(seriesTitle);
      for (const sid of seriesIds) {
        if (sid === data.storyId) continue;
        // Isolate each sibling: one failure shouldn't skip the rest (enrichment is non-fatal).
        try {
          await enrich(sid);
        } catch (siblingErr) {
          if (signal?.aborted) throw siblingErr;
          logger.warn({ err: siblingErr, storyId: sid }, 'Sibling enrichment failed (non-fatal)');
        }
      }
    }
    if (ownFailure !== undefined) throw ownFailure;
    if (!(await setIngestStatus(jobId, 'completed'))) return; // cancelled meanwhile
    await ev('progress', 'Enrichment complete');
  } catch (error) {
    // Non-fatal: the story is already ingested and readable.
    logger.warn({ err: error, storyId: data.storyId }, 'Enrichment failed (non-fatal)');
    const message = error instanceof Error ? error.message : String(error);
    await setIngestStatus(jobId, 'failed', { error: message }).catch(logJobError);
    await ev('warning', 'Image enrichment failed (non-fatal)').catch(logJobError);
  }
};
