/**
 * Ingest pipeline handler test (M5). pythonRunner, progress writes, project root, and fs cleanup are
 * mocked — asserts the happy path (active → completed, story_id returned, events recorded) and that a
 * failure marks the job failed and rethrows (so pg-boss can retry).
 */

import { resolve } from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/pythonRunner', () => ({ runPythonJson: vi.fn() }));
vi.mock('../jobs/progress', () => ({
  recordJobEvent: vi.fn(), setIngestStatus: vi.fn(), setJobStory: vi.fn(), logJobError: vi.fn(),
  getIngestJob: vi.fn(), setAwaitingConfirmation: vi.fn(),
}));
vi.mock('../services/extraction', async (load) => ({
  ...(await load<typeof import('../services/extraction')>()),
  readExtraction: vi.fn(), writeExtraction: vi.fn(),
}));
vi.mock('../services/pendingUploads', () => ({ keepUpload: vi.fn(), discardPending: vi.fn() }));
vi.mock('../services/chapterOrder', () => ({ nextChapterOrder: vi.fn().mockResolvedValue(5) }));
vi.mock('../services/uploadSuggestion', () => ({ suggestUploadTarget: vi.fn() }));
vi.mock('../controllers/assets', () => ({ getProjectRoot: () => '/proj' }));
vi.mock('fs/promises', () => ({ unlink: vi.fn().mockResolvedValue(undefined), rm: vi.fn().mockResolvedValue(undefined) }));

import { runIngestPipeline } from '../jobs/handlers/ingest';
import { runPythonJson } from '../services/pythonRunner';
import {
  setIngestStatus, setJobStory, recordJobEvent, logJobError, getIngestJob, setAwaitingConfirmation,
} from '../jobs/progress';
import { readExtraction, writeExtraction, type Extraction } from '../services/extraction';
import { keepUpload, discardPending } from '../services/pendingUploads';
import { suggestUploadTarget } from '../services/uploadSuggestion';
import { env } from '../config/env';
import { getDataDir, getProjectRoot } from '../services/paths';

const data = { filePath: '/proj/processed/j/x.epub', workDir: '/proj/processed/j', filename: 'x.epub', ext: '.epub' };

const chapters = (n: number) => Array.from({ length: n }, (_, order) => ({ order, title: null, content: [] }));
const volume: Extraction = { title: 'x', chapter_breaks_detected: true, chapters: chapters(3) };
const flat: Extraction = { title: 'x', chapter_breaks_detected: false, chapters: chapters(1) };

describe('runIngestPipeline', () => {
  beforeEach(() => {
    vi.mocked(readExtraction).mockReset().mockResolvedValue(volume);
    vi.mocked(writeExtraction).mockReset();
    vi.mocked(getIngestJob).mockReset().mockResolvedValue(null);
    vi.mocked(setAwaitingConfirmation).mockReset().mockResolvedValue(true);
    vi.mocked(keepUpload).mockReset().mockResolvedValue('/data/pending/j1');
    vi.mocked(discardPending).mockReset().mockResolvedValue(undefined);
    vi.mocked(suggestUploadTarget).mockReset().mockResolvedValue([]);
    vi.mocked(runPythonJson).mockReset();
    vi.mocked(recordJobEvent).mockReset().mockResolvedValue(undefined);
    vi.mocked(setIngestStatus).mockReset().mockResolvedValue(true);
    vi.mocked(setJobStory).mockReset().mockResolvedValue(undefined);
  });

  it('extracts, loads, marks completed, and returns the story_id', async () => {
    vi.mocked(runPythonJson)
      .mockResolvedValueOnce({ result: { event: 'result' }, events: [], stderrTail: '' })                 // extract
      .mockResolvedValueOnce({ result: { event: 'result', story_id: 's-42' }, events: [], stderrTail: '' }); // load

    const storyId = await runIngestPipeline('j1', data);

    expect(storyId).toBe('s-42');
    expect(setIngestStatus).toHaveBeenCalledWith('j1', 'active');
    expect(setIngestStatus).toHaveBeenCalledWith('j1', 'completed', { storyId: 's-42' });
    const events = vi.mocked(recordJobEvent).mock.calls.map((c) => c[1].event);
    expect(events).toContain('started');
    expect(events).toContain('completed');
  });

  it('gives the loader the uploaded file, the data dir and diff mode', async () => {
    vi.mocked(runPythonJson).mockReset().mockResolvedValue({ result: { event: 'result' }, events: [], stderrTail: '' });

    await runIngestPipeline('j4', { ...data, seriesTitle: 'Saga' });

    const loadArgs = vi.mocked(runPythonJson).mock.calls[1][1];
    expect(loadArgs.slice(0, 2)).toEqual(['ingestion/load_to_db.py', resolve('/proj/processed/j', 'x.json')]);
    const valueOf = (flag: string) => loadArgs[loadArgs.indexOf(flag) + 1];
    expect(valueOf('--source-path')).toBe(data.filePath);
    expect(valueOf('--data-dir')).toBe(getDataDir());
    expect(valueOf('--mode')).toBe('diff');
    expect(valueOf('--series-title')).toBe('Saga');
    expect(loadArgs).toContain('--tag-images');
  });

  it('resolves DATA_DIR against the project root, defaulting to data/', () => {
    const before = env.dataDir;
    env.dataDir = undefined;
    expect(getDataDir()).toBe(resolve(getProjectRoot(), 'data'));
    env.dataDir = 'store';
    expect(getDataDir()).toBe(resolve(getProjectRoot(), 'store'));
    env.dataDir = '/var/lib/story-bytes';
    expect(getDataDir()).toBe('/var/lib/story-bytes');
    env.dataDir = before;
  });

  it('surfaces the loader warning on the completed event', async () => {
    vi.mocked(recordJobEvent).mockClear();
    vi.mocked(runPythonJson)
      .mockReset()
      .mockResolvedValueOnce({ result: { event: 'result' }, events: [], stderrTail: '' })
      .mockResolvedValueOnce({
        result: { event: 'result', story_id: 's-1', message: '3 of 9 text blocks have no embedding' },
        events: [], stderrTail: '',
      });

    await runIngestPipeline('j5', data);

    const completed = vi.mocked(recordJobEvent).mock.calls.map((c) => c[1]).find((e) => e.event === 'completed');
    expect(completed?.message).toBe('3 of 9 text blocks have no embedding');
  });

  it('records a partial event with the counts when blocks are left without embeddings', async () => {
    vi.mocked(recordJobEvent).mockClear();
    vi.mocked(runPythonJson)
      .mockReset()
      .mockResolvedValueOnce({ result: { event: 'result' }, events: [], stderrTail: '' })
      .mockResolvedValueOnce({
        result: { event: 'result', story_id: 's-1', partial: true, embedded: 100, text_blocks: 150 },
        events: [], stderrTail: '',
      });

    await runIngestPipeline('j6', data);

    const events = vi.mocked(recordJobEvent).mock.calls.map((c) => c[1]);
    expect(events.find((e) => e.event === 'partial')?.payload).toEqual({ embedded: 100, textBlocks: 150 });
    expect(events.some((e) => e.event === 'completed')).toBe(true);
  });

  it('records no partial event for a complete load', async () => {
    vi.mocked(recordJobEvent).mockClear();
    vi.mocked(runPythonJson)
      .mockReset()
      .mockResolvedValue({ result: { event: 'result', story_id: 's-1', partial: false }, events: [], stderrTail: '' });

    await runIngestPipeline('j7', data);

    expect(vi.mocked(recordJobEvent).mock.calls.map((c) => c[1].event)).not.toContain('partial');
  });

  it('rejects unsupported file types and marks the job failed', async () => {
    await expect(runIngestPipeline('j2', { ...data, ext: '.xyz' })).rejects.toThrow(/Unsupported/);
    expect(setIngestStatus).toHaveBeenCalledWith('j2', 'failed', expect.objectContaining({ error: expect.any(String) }));
  });

  it('propagates a loader failure (so the queue can retry) after marking failed', async () => {
    vi.mocked(runPythonJson)
      .mockResolvedValueOnce({ result: { event: 'result' }, events: [], stderrTail: '' })  // extract ok
      .mockRejectedValueOnce(new Error('loader boom'));                     // load fails
    await expect(runIngestPipeline('j3', data)).rejects.toThrow('loader boom');
    expect(setIngestStatus).toHaveBeenCalledWith('j3', 'failed', expect.objectContaining({ error: 'loader boom' }));
  });

  it('does not run a job that was cancelled before the worker picked it up', async () => {
    vi.mocked(setIngestStatus).mockResolvedValue(false);
    expect(await runIngestPipeline('j8', data)).toBeNull();
    expect(runPythonJson).not.toHaveBeenCalled();
  });

  it('passes the signal and per-script timeouts to the runner', async () => {
    vi.mocked(runPythonJson).mockResolvedValue({ result: { event: 'result' }, events: [], stderrTail: '' });
    const { signal } = new AbortController();
    await runIngestPipeline('j9', data, signal);
    const options = vi.mocked(runPythonJson).mock.calls.map((c) => c[2]);
    expect(options[0]).toMatchObject({ signal, timeoutMs: 30 * 60 * 1000 });
    expect(options[1]).toMatchObject({ signal, timeoutMs: 2 * 60 * 60 * 1000 });
  });

  it('notes the story on the job as soon as the loader names it, and survives a failed event write', async () => {
    vi.mocked(recordJobEvent).mockImplementation((_id, e) =>
      e.payload?.stage === 'story' ? Promise.reject(new Error('db down')) : Promise.resolve());
    vi.mocked(runPythonJson).mockImplementation(async (_cwd, _args, options) => {
      options?.onProgress?.({ event: 'progress', stage: 'story', story_id: 's-7' });
      return { result: { event: 'result', story_id: 's-7' }, events: [], stderrTail: '' };
    });
    expect(await runIngestPipeline('j10', data)).toBe('s-7');
    expect(setJobStory).toHaveBeenCalledWith('j10', 's-7');
    expect(logJobError).toHaveBeenCalled();
  });

  it('records a failure after cancellation as cancelled', async () => {
    vi.mocked(runPythonJson).mockRejectedValue(new Error('Python process was aborted: '));
    vi.mocked(setIngestStatus).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(runIngestPipeline('j11', data)).rejects.toThrow('aborted');
    expect(vi.mocked(recordJobEvent).mock.calls.at(-1)?.[1].event).toBe('cancelled');
  });

  it('records no completion and returns no story when cancelled during the load', async () => {
    vi.mocked(runPythonJson).mockResolvedValue({
      result: { event: 'result', story_id: 's-9', partial: true }, events: [], stderrTail: '',
    });
    vi.mocked(setIngestStatus).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await runIngestPipeline('j12', data)).toBeNull();
    const events = vi.mocked(recordJobEvent).mock.calls.map((c) => c[1].event);
    expect(events).not.toContain('completed');
    expect(events).not.toContain('partial');
  });

  describe('uploads without chapter breaks', () => {
    const ran = () => vi.mocked(runPythonJson).mock.calls.map((c) => c[1][0]);
    const extracted = () => vi.mocked(runPythonJson).mockResolvedValue({
      result: { event: 'result', story_id: 's-1' }, events: [], stderrTail: '',
    });

    it('waits for confirmation with a suggestion, without loading anything', async () => {
      extracted();
      vi.mocked(readExtraction).mockResolvedValue(flat);
      vi.mocked(suggestUploadTarget).mockResolvedValue([
        { storyId: 's-a', title: 'X', seriesTitle: null, volumeNumber: null, lastChapterOrder: 4 },
      ]);

      expect(await runIngestPipeline('j1', { ...data, seriesTitle: 'Saga', volumeNumber: 2 })).toBeNull();

      expect(ran()).toEqual(['ingestion/epub/extract_epub.py']);
      expect(suggestUploadTarget).toHaveBeenCalledWith('x.epub', 'Saga');
      expect(keepUpload).toHaveBeenCalledWith('j1', data.workDir);
      const [jobId, jsonPath, suggestion] = vi.mocked(setAwaitingConfirmation).mock.calls[0];
      expect(jobId).toBe('j1');
      expect(jsonPath).toBe(resolve('/data/pending/j1', 'x.json'));
      expect(suggestion).toMatchObject({
        as: 'chapter', targetStoryId: 's-a', nextChapterOrder: 5, title: 'x', volumeNumber: 2,
        candidates: [expect.objectContaining({ storyId: 's-a' })],
      });
      expect(setIngestStatus).not.toHaveBeenCalledWith('j1', 'completed', expect.anything());
      expect(vi.mocked(recordJobEvent).mock.calls.at(-1)?.[1].event).toBe('awaiting_confirmation');
      expect(discardPending).not.toHaveBeenCalled();
    });

    it('suggests no target in an empty library', async () => {
      vi.mocked(readExtraction).mockResolvedValue(flat);
      extracted();
      await runIngestPipeline('j1', data);
      expect(vi.mocked(setAwaitingConfirmation).mock.calls[0][2])
        .toMatchObject({ targetStoryId: null, nextChapterOrder: null, candidates: [] });
    });

    it('deletes the stored upload when the job was cancelled meanwhile', async () => {
      vi.mocked(readExtraction).mockResolvedValue(flat);
      extracted();
      vi.mocked(setAwaitingConfirmation).mockResolvedValue(false);
      await runIngestPipeline('j1', data);
      expect(discardPending).toHaveBeenCalledWith('j1');
    });

    it('asks about an EPUB with one story chapter among front matter', async () => {
      vi.mocked(readExtraction).mockResolvedValue({
        ...volume,
        chapters: [{ order: 0, is_front_matter: true, content: [] }, { order: 1, content: [] }],
      });
      extracted();
      await runIngestPipeline('j1', data);
      expect(setAwaitingConfirmation).toHaveBeenCalled();
    });

    it('asks about one story chapter with a character page, suggesting the chapter title', async () => {
      vi.mocked(readExtraction).mockResolvedValue({
        ...volume,
        chapters: [
          { order: 0, title: 'Characters', is_character_page: true, content: [] },
          { order: 1, title: 'The Gate', content: [] },
        ],
      });
      extracted();
      await runIngestPipeline('j1', data);
      expect(vi.mocked(setAwaitingConfirmation).mock.calls[0][2].title).toBe('The Gate');
    });

    it('never waits for an EPUB with several chapters', async () => {
      extracted();
      expect(await runIngestPipeline('j1', data)).toBe('s-1');
      expect(setAwaitingConfirmation).not.toHaveBeenCalled();
    });

    it('does not ask again about a file that already is a story', async () => {
      vi.mocked(readExtraction).mockResolvedValue(flat);
      vi.mocked(getIngestJob).mockResolvedValue({ storyId: 's-1' } as never);
      extracted();
      expect(await runIngestPipeline('j1', data)).toBe('s-1');
      expect(setAwaitingConfirmation).not.toHaveBeenCalled();
    });

    it('appends straight away when the upload named a story', async () => {
      vi.mocked(readExtraction).mockResolvedValue(flat);
      extracted();
      await runIngestPipeline('j1', { ...data, targetStoryId: 's-t' });
      const args = vi.mocked(runPythonJson).mock.calls[1][1];
      expect(args[args.indexOf('--append-to-story') + 1]).toBe('s-t');
      expect(writeExtraction).toHaveBeenCalled();
      expect(setAwaitingConfirmation).not.toHaveBeenCalled();
    });

    it('fails a targeted upload that holds several chapters', async () => {
      extracted();
      await expect(runIngestPipeline('j1', { ...data, targetStoryId: 's-t' })).rejects.toThrow(/3 chapters/);
      expect(ran()).toHaveLength(1);
    });

    it('passes the volume number from the upload to the loader', async () => {
      extracted();
      await runIngestPipeline('j1', { ...data, volumeNumber: 3 });
      const args = vi.mocked(runPythonJson).mock.calls[1][1];
      expect(args[args.indexOf('--volume-number') + 1]).toBe('3');
    });
  });

  describe('chapter titles', () => {
    const flatComic: Extraction = {
      title: 'iron_garden', chapter_breaks_detected: false,
      chapters: [{ order: 0, title: 'Chapter 1', content: [] }],
    };
    beforeEach(() => {
      vi.mocked(readExtraction).mockResolvedValue(flatComic);
      vi.mocked(runPythonJson).mockResolvedValue({ result: { event: 'result' }, events: [], stderrTail: '' });
    });
    const comic = {
      ...data, filename: 'iron_garden-05.cbz', filePath: '/proj/processed/j/iron_garden-05.cbz', ext: '.cbz',
    };
    const written = () => vi.mocked(writeExtraction).mock.calls[0][1].chapters[0].title;

    it('suggests the file name rather than the extractor default', async () => {
      await runIngestPipeline('j1', comic);
      expect(vi.mocked(setAwaitingConfirmation).mock.calls[0][2].title).toBe('iron garden 05');
    });

    it('appends a targeted upload under the file name, or the title given with it', async () => {
      await runIngestPipeline('j1', { ...comic, targetStoryId: 's-t' });
      expect(written()).toBe('iron garden 05');
      vi.mocked(writeExtraction).mockClear();
      await runIngestPipeline('j1', { ...comic, targetStoryId: 's-t', title: 'The Gate' });
      expect(written()).toBe('The Gate');
    });
  });
});
