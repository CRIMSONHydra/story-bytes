/**
 * Backfill handler test (M-Backfill): runs graph → foreshadow → appearance in order and marks the
 * job completed; a step failure marks it failed and rethrows. pythonRunner + progress are mocked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/pythonRunner', () => ({ runPythonJson: vi.fn().mockResolvedValue({ result: { event: 'result' }, events: [], stderrTail: '' }) }));
vi.mock('../jobs/progress', () => ({
  recordJobEvent: vi.fn(), setIngestStatus: vi.fn(), logJobError: vi.fn(),
}));
vi.mock('../controllers/assets', () => ({ getProjectRoot: () => '/proj' }));

import { runBackfillPipeline } from '../jobs/handlers/backfill';
import { runPythonJson } from '../services/pythonRunner';
import { setIngestStatus, recordJobEvent } from '../jobs/progress';

describe('runBackfillPipeline', () => {
  beforeEach(() => {
    vi.mocked(runPythonJson).mockClear();
    vi.mocked(recordJobEvent).mockReset().mockResolvedValue(undefined);
    vi.mocked(setIngestStatus).mockReset().mockResolvedValue(true);
  });
  afterEach(() => vi.useRealTimers());

  it('runs the four steps in dependency order and completes', async () => {
    await runBackfillPipeline('job-1', { storyId: 's1' });
    const scripts = vi.mocked(runPythonJson).mock.calls.map((c) => String(c[1][0]));
    expect(scripts).toEqual([
      'ingestion/graph/extract_graph.py',
      'ingestion/graph/link_foreshadow.py',
      'ingestion/graph/extract_appearance.py',
      'ingestion/enrich_images.py',
    ]);
    expect(setIngestStatus).toHaveBeenCalledWith('job-1', 'active');
    expect(setIngestStatus).toHaveBeenCalledWith('job-1', 'completed', { storyId: 's1' });
    const events = vi.mocked(recordJobEvent).mock.calls.map((c) => c[1].event);
    expect(events).toContain('started');
    expect(events).toContain('completed');
  });

  it('completes but says what failed when a step only partly worked', async () => {
    vi.mocked(runPythonJson)
      .mockResolvedValueOnce({ result: { event: 'result', failed: 2 }, events: [], stderrTail: '' })
      .mockResolvedValueOnce({ result: { event: 'result' }, events: [], stderrTail: '' })
      .mockResolvedValueOnce({ result: { event: 'result', failed: 1 }, events: [], stderrTail: '' })
      .mockResolvedValueOnce({ result: { event: 'result', failed: 3 }, events: [], stderrTail: '' });
    await runBackfillPipeline('job-p', { storyId: 's1' });

    expect(setIngestStatus).toHaveBeenCalledWith('job-p', 'completed', { storyId: 's1' });
    const events = vi.mocked(recordJobEvent).mock.calls.map((c) => c[1]);
    expect(events.filter((e) => e.event === 'partial').map((e) => e.stage)).toEqual(['graph', 'appearance', 'enrich']);
    expect(events.at(-1)).toMatchObject({
      event: 'completed', message: 'Backfill completed with 2 failed chapters, 1 failed character, 3 failed images',
    });
  });

  it('marks the job failed and rethrows when a step fails', async () => {
    vi.mocked(runPythonJson).mockRejectedValueOnce(new Error('extract boom'));
    await expect(runBackfillPipeline('job-2', { storyId: 's1' })).rejects.toThrow('extract boom');
    expect(setIngestStatus).toHaveBeenCalledWith('job-2', 'failed', expect.objectContaining({ error: 'extract boom' }));
  });

  it('shares one six-hour budget between the steps and passes the signal on', async () => {
    vi.useFakeTimers();
    const hour = 60 * 60 * 1000;
    vi.mocked(runPythonJson).mockImplementation(async () => {
      vi.advanceTimersByTime(1.5 * hour);
      return { result: { event: 'result' }, events: [], stderrTail: '' };
    });
    const { signal } = new AbortController();
    await runBackfillPipeline('job-3', { storyId: 's1' }, signal);
    const options = vi.mocked(runPythonJson).mock.calls.map((c) => c[2]);
    expect(options.map((o) => o?.timeoutMs)).toEqual([6 * hour, 4.5 * hour, 3 * hour, 1.5 * hour]);
    expect(options.every((o) => o?.signal === signal)).toBe(true);
  });

  it('does nothing for a job that was already cancelled', async () => {
    vi.mocked(setIngestStatus).mockResolvedValue(false);
    await runBackfillPipeline('job-4', { storyId: 's1' });
    expect(runPythonJson).not.toHaveBeenCalled();
  });
});
