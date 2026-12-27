/**
 * Backfill pipeline (M-Backfill). Brings an EXISTING story up to the current feature set by running,
 * in dependency order, the graph extraction → foreshadow linking → appearance-fact extraction → image
 * enrichment. This
 * is what populates the Graph, Recap threads, and Cast portraits for a story that was ingested before
 * those features existed (e.g. the seed dump). Progress is streamed to job_events; status on
 * ingest_jobs (reused as the generic job record so GET /api/jobs/:jobId works).
 *
 * Note: chapter_micro_summaries + the RETRIEVAL_DOCUMENT re-embed steps are folded in once the
 * micro-summaries tier lands (deferred in M10) — the graph/foreshadow/appearance steps are what
 * unblock the Graph, Recap, and Cast surfaces today.
 */

import { runPythonJson } from '../../services/pythonRunner';
import { getProjectRoot } from '../../services/paths';
import { logger } from '../../services/logger';
import { JOB_TIMEOUT_MS } from '../timeouts';
import { QUEUE_BACKFILL, type BackfillJobData } from '../types';
import { logJobError, recordJobEvent, setIngestStatus } from '../progress';

/** `unit`: what a script's `failed` count counts. */
const STEPS: { stage: string; script: string; unit: string }[] = [
  { stage: 'graph', script: 'ingestion/graph/extract_graph.py', unit: 'chapter' },
  { stage: 'foreshadow', script: 'ingestion/graph/link_foreshadow.py', unit: 'link' },
  { stage: 'appearance', script: 'ingestion/graph/extract_appearance.py', unit: 'character' },
  // Names the characters in images that have none yet, from the graph built above.
  { stage: 'enrich', script: 'ingestion/enrich_images.py', unit: 'image' },
];

export const runBackfillPipeline = async (
  jobId: string,
  data: BackfillJobData,
  signal?: AbortSignal,
): Promise<void> => {
  const projectRoot = getProjectRoot();
  const ev = (event: string, stage?: string, message?: string) =>
    recordJobEvent(jobId, { queue: QUEUE_BACKFILL, event, stage, message });

  if (!(await setIngestStatus(jobId, 'active'))) return;
  // The three steps share one budget.
  const deadline = Date.now() + JOB_TIMEOUT_MS[QUEUE_BACKFILL];
  await ev('started', 'graph', 'Backfilling graph → foreshadow → appearance → image enrichment');

  try {
    const shortfalls: string[] = [];
    for (const step of STEPS) {
      await ev('progress', step.stage, `Running ${step.stage} extraction`);
      const { result } = await runPythonJson(projectRoot, [step.script, '--story-id', data.storyId], {
        signal,
        timeoutMs: Math.max(deadline - Date.now(), 1),
        // Forward any per-step progress the Python script emits for finer-grained visibility.
        onProgress: (e) => {
          ev('progress', step.stage, typeof e.message === 'string' ? e.message : undefined).catch(logJobError);
        },
      });
      // The script exits 0 when only some of its work failed.
      const failed = typeof result.failed === 'number' ? result.failed : 0;
      if (failed > 0) {
        const shortfall = `${failed} failed ${step.unit}${failed === 1 ? '' : 's'}`;
        shortfalls.push(shortfall);
        await ev('partial', step.stage, `${shortfall}; run the backfill again to retry`);
      }
    }
    // False if it was cancelled after the last step.
    if (!(await setIngestStatus(jobId, 'completed', { storyId: data.storyId }))) return;
    await ev('completed', 'enrich',
      shortfalls.length > 0 ? `Backfill completed with ${shortfalls.join(', ')}` : 'Backfill complete');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ err: error, jobId, storyId: data.storyId }, 'Backfill failed');
    const failed = await setIngestStatus(jobId, 'failed', { error: message });
    await ev(failed ? 'failed' : 'cancelled', undefined, message);
    throw error;
  }
};
