/**
 * Ingest pipeline (M5) — the extract → load steps, moved out of the HTTP controller so they run in a
 * pg-boss worker. Records per-stage `job_events` and the terminal status on `ingest_jobs`. Returns
 * the story_id (from the loader's JSONL `result` event) so the queue can enqueue enrichment.
 * A file without chapter breaks stops after extraction, until the uploader says what it is.
 */

import { resolve } from 'path';
import { rm, unlink } from 'fs/promises';

import {
  defaultChapterTitle, isBreakless, meaningfulTitle, readExtraction, type Extraction,
} from '../../services/extraction';
import { discardPending, keepUpload } from '../../services/pendingUploads';
import { runPythonJson } from '../../services/pythonRunner';
import { getProjectRoot } from '../../services/paths';
import { logger } from '../../services/logger';
import { suggestUploadTarget, type UploadSuggestion } from '../../services/uploadSuggestion';
import { SCRIPT_TIMEOUT_MS } from '../timeouts';
import { QUEUE_INGEST, type IngestJobData } from '../types';
import {
  getIngestJob, recordJobEvent, setAwaitingConfirmation, setIngestStatus,
} from '../progress';
import { appendArgs, runLoad, volumeArgs } from './load';

const extractScriptFor = (ext: string, filePath: string, workDir: string): string[] | null => {
  if (ext === '.epub') return ['ingestion/epub/extract_epub.py', filePath, '-o', workDir, '-v'];
  if (ext === '.cbz' || ext === '.cbr') {
    return ['ingestion/comic/extract_comic.py', filePath, '-o', workDir, '-v', '--ocr'];
  }
  if (ext === '.txt' || ext === '.md') return ['ingestion/extract_text.py', filePath, '-o', workDir, '-v'];
  if (ext === '.pdf') return ['ingestion/extract_pdf.py', filePath, '-o', workDir, '-v'];
  return null;
};

/** Keep the extraction and ask the uploader whether this is a chapter or a volume. */
const awaitConfirmation = async (
  jobId: string,
  data: IngestJobData,
  extraction: Extraction,
  jsonName: string,
): Promise<void> => {
  const candidates = await suggestUploadTarget(data.filename, data.seriesTitle);
  const best = candidates.at(0);
  const suggestion: UploadSuggestion = {
    as: 'chapter',
    targetStoryId: best?.storyId ?? null,
    nextChapterOrder: best ? (best.lastChapterOrder ?? 0) + 1 : null,
    title: meaningfulTitle(extraction.chapters.find((c) => !c.is_front_matter)?.title)
      ?? defaultChapterTitle(data.filename, (best?.lastChapterOrder ?? -1) + 2),
    candidates,
    volumeNumber: data.volumeNumber,
  };
  const dir = await keepUpload(jobId, data.workDir);
  if (!(await setAwaitingConfirmation(jobId, resolve(dir, jsonName), suggestion))) {
    await discardPending(jobId); // cancelled meanwhile
    return;
  }
  await recordJobEvent(jobId, {
    queue: QUEUE_INGEST,
    event: 'awaiting_confirmation',
    stage: 'extract',
    message: 'No chapter breaks found: confirm whether this is a chapter of a story or a new volume',
  });
};

/** Run the ingest pipeline for one job. Returns the story_id, or null if none was produced. */
export const runIngestPipeline = async (
  jobId: string,
  data: IngestJobData,
  signal?: AbortSignal,
): Promise<string | null> => {
  const ev = (event: string, stage?: string, message?: string) =>
    recordJobEvent(jobId, { queue: QUEUE_INGEST, event, stage, message });

  try {
    // Cancelled before the worker picked it up.
    if (!(await setIngestStatus(jobId, 'active'))) return null;
    await ev('started', 'extract', `Ingesting ${data.filename}`);

    const extractScript = extractScriptFor(data.ext, data.filePath, data.workDir);
    if (!extractScript) throw new Error(`Unsupported file type: ${data.ext}`);
    await runPythonJson(getProjectRoot(), extractScript, { signal, timeoutMs: SCRIPT_TIMEOUT_MS.extract });

    const jsonName = `${data.filename.replace(/\.[^.]+$/, '')}.json`;
    const outputJson = resolve(data.workDir, jsonName);
    const extraction = await readExtraction(outputJson);

    let loadArgs: string[];
    if (data.targetStoryId) {
      loadArgs = await appendArgs(outputJson, data.filePath, { storyId: data.targetStoryId, title: data.title }, extraction);
    } else if (isBreakless(extraction) && !(await getIngestJob(jobId))?.storyId) {
      // A job already tied to a story is a re-upload of that story's file: nothing left to ask.
      await awaitConfirmation(jobId, data, extraction, jsonName);
      return null;
    } else {
      loadArgs = volumeArgs(outputJson, data.filePath, data);
    }
    await ev('progress', 'load', 'Extraction complete; loading into the database');
    return await runLoad(jobId, QUEUE_INGEST, loadArgs, signal);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ err: error, jobId }, 'Ingest pipeline failed');
    const failed = await setIngestStatus(jobId, 'failed', { error: message });
    await ev(failed ? 'failed' : 'cancelled', undefined, message);
    await discardPending(jobId).catch(() => { /* the sweep gets it */ });
    throw error;
  } finally {
    // Both are already gone if the upload was moved to wait for confirmation.
    await unlink(data.filePath).catch(() => { /* best effort */ });
    await rm(data.workDir, { recursive: true, force: true }).catch(() => { /* best effort */ });
  }
};
