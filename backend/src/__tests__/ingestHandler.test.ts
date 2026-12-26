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
}));
vi.mock('../controllers/assets', () => ({ getProjectRoot: () => '/proj' }));
vi.mock('fs/promises', () => ({ unlink: vi.fn().mockResolvedValue(undefined), rm: vi.fn().mockResolvedValue(undefined) }));

import { runIngestPipeline } from '../jobs/handlers/ingest';
import { runPythonJson } from '../services/pythonRunner';
import { setIngestStatus, setJobStory, recordJobEvent, logJobError } from '../jobs/progress';
import { env } from '../config/env';
import { getDataDir, getProjectRoot } from '../services/paths';

const data = { filePath: '/proj/processed/j/x.epub', workDir: '/proj/processed/j', filename: 'x.epub', ext: '.epub' };

describe('runIngestPipeline', () => {
  beforeEach(() => {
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
});
