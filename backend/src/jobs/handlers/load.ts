/** The loader step shared by the ingest job and the job that loads a confirmed upload. */

import { dirname, parse, resolve } from 'path';

import { appendedChapter } from '../../services/appendedChapter';
import { readExtraction, writeExtraction, type Extraction } from '../../services/extraction';
import { getDataDir, getProjectRoot } from '../../services/paths';
import { runPythonJson } from '../../services/pythonRunner';
import { currentAccountId, LOCAL_ACCOUNT_ID } from '../../services/requestContext';
import { SCRIPT_TIMEOUT_MS } from '../timeouts';
import { logJobError, recordJobEvent, setIngestStatus, setJobStory } from '../progress';

/** Which library the loader writes to; it defaults to the local account. */
const accountArgs = (): string[] => {
  const accountId = currentAccountId();
  return accountId === LOCAL_ACCOUNT_ID ? [] : ['--account-id', accountId];
};

/** The loader hashes the upload for story identity and copies images from beside the JSON. */
const loaderArgs = (jsonPath: string, filePath: string): string[] => [
  'ingestion/load_to_db.py', jsonPath, '--tag-images', '--source-path', filePath, '--data-dir', getDataDir(),
  ...accountArgs(),
];

/** Load the file as a story of its own (or update the one it already is). */
export const volumeArgs = (
  jsonPath: string,
  filePath: string,
  options: { seriesTitle?: string; volumeNumber?: number },
): string[] => {
  const args = [...loaderArgs(jsonPath, filePath), '--mode', 'diff'];
  if (options.seriesTitle) args.push('--series-title', options.seriesTitle);
  if (options.volumeNumber !== undefined) args.push('--volume-number', String(options.volumeNumber));
  return args;
};

/** Add the file to a story as its next chapter. */
export const appendArgs = async (
  jsonPath: string,
  filePath: string,
  target: { storyId: string; title?: string },
  extraction?: Extraction,
): Promise<string[]> => {
  const chapter = await appendedChapter(extraction ?? await readExtraction(jsonPath), filePath, target);
  // Beside the original, so the image paths in it still resolve.
  const appendJson = resolve(dirname(jsonPath), `${parse(jsonPath).name}.append.json`);
  await writeExtraction(appendJson, chapter);
  return [...loaderArgs(appendJson, filePath), '--append-to-story', target.storyId];
};

/**
 * Run the loader and complete the job. Returns the story_id, or null if nothing should follow.
 * `onCommitted` is called once the loader reports that content is saved.
 */
export const runLoad = async (
  jobId: string,
  queue: string,
  args: string[],
  signal?: AbortSignal,
  onCommitted?: () => void,
): Promise<string | null> => {
  const ev = (event: string, message?: string, payload?: Record<string, unknown>) =>
    recordJobEvent(jobId, { queue, event, stage: 'load', message, payload });

  const load = await runPythonJson(getProjectRoot(), args, {
    signal,
    timeoutMs: SCRIPT_TIMEOUT_MS.load,
    onProgress: (e) => {
      // The story exists from here on: mark it busy so chapter edits wait for the load.
      if (e.stage === 'story' && typeof e.story_id === 'string') {
        void setJobStory(jobId, e.story_id).catch(logJobError);
      }
      // Both are only reported after a commit.
      if (e.stage === 'chapter' || e.stage === 'embedding') onCommitted?.();
      ev('progress', typeof e.title === 'string' ? e.title : undefined, e).catch(logJobError);
    },
  });
  const storyId = typeof load.result.story_id === 'string' ? load.result.story_id : null;

  // Cancelled while loading: the job did not complete, so nothing follows from it.
  if (!(await setIngestStatus(jobId, 'completed', { storyId: storyId ?? undefined }))) return null;
  // The loader explains here when some blocks were saved without embeddings.
  const warning = typeof load.result.message === 'string' ? load.result.message : null;
  // The job is completed: a failed event write must not turn it into a failed load.
  if (load.result.partial === true) {
    const { embedded, text_blocks: textBlocks } = load.result;
    await ev('partial', warning ?? 'Some text blocks have no embedding', { embedded, textBlocks }).catch(logJobError);
  }
  await ev('completed',
    warning ?? (storyId ? 'Loaded; enrichment queued' : 'Loaded (no story_id returned)'),
    storyId ? { storyId } : undefined).catch(logJobError);
  return storyId;
};
