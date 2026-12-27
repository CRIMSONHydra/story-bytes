/**
 * Ingest pipeline handler test (M5). pythonRunner, progress writes, project root, and fs cleanup are
 * mocked — asserts the happy path (active → completed, story_id returned, events recorded) and that a
 * failure marks the job failed and rethrows (so pg-boss can retry).
 */

import { resolve } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/pythonRunner', () => ({ runPythonJson: vi.fn() }));
vi.mock('../jobs/progress', () => ({ recordJobEvent: vi.fn(), setIngestStatus: vi.fn() }));
vi.mock('../controllers/assets', () => ({ getProjectRoot: () => '/proj' }));
vi.mock('fs/promises', () => ({ unlink: vi.fn().mockResolvedValue(undefined), rm: vi.fn().mockResolvedValue(undefined) }));

import { runIngestPipeline } from '../jobs/handlers/ingest';
import { runPythonJson } from '../services/pythonRunner';
import { setIngestStatus, recordJobEvent } from '../jobs/progress';
import { env } from '../config/env';
import { getDataDir, getProjectRoot } from '../services/paths';

const data = { filePath: '/proj/processed/j/x.epub', workDir: '/proj/processed/j', filename: 'x.epub', ext: '.epub' };

describe('runIngestPipeline', () => {
  afterEach(() => vi.restoreAllMocks());

  it('extracts, loads, marks completed, and returns the story_id', async () => {
    vi.mocked(runPythonJson)
      .mockResolvedValueOnce({ result: null, events: [], stderrTail: '' })                 // extract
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
    vi.mocked(runPythonJson).mockReset().mockResolvedValue({ result: null, events: [], stderrTail: '' });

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
      .mockResolvedValueOnce({ result: null, events: [], stderrTail: '' })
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
      .mockResolvedValueOnce({ result: null, events: [], stderrTail: '' })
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
      .mockResolvedValueOnce({ result: null, events: [], stderrTail: '' })  // extract ok
      .mockRejectedValueOnce(new Error('loader boom'));                     // load fails
    await expect(runIngestPipeline('j3', data)).rejects.toThrow('loader boom');
    expect(setIngestStatus).toHaveBeenCalledWith('j3', 'failed', expect.objectContaining({ error: 'loader boom' }));
  });
});
