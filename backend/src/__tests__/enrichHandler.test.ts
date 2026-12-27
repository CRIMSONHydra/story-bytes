import { describe, expect, it, vi } from 'vitest';

vi.mock('../services/pythonRunner', () => ({ runPythonJson: vi.fn() }));
vi.mock('../jobs/progress', () => ({
  recordJobEvent: vi.fn(), setIngestStatus: vi.fn().mockResolvedValue(false), logJobError: vi.fn(),
}));

vi.mock('../services/admin', () => ({
  getSeriesTitleForStory: vi.fn().mockResolvedValue('Saga'),
  getStoryIdsBySeriesTitle: vi.fn().mockResolvedValue(['s1', 's2']),
}));

import { runEnrichPipeline } from '../jobs/handlers/enrichStory';
import { recordJobEvent, setIngestStatus } from '../jobs/progress';
import { runPythonJson } from '../services/pythonRunner';

describe('runEnrichPipeline', () => {
  it('does nothing for a job cancelled before the worker picked it up', async () => {
    await runEnrichPipeline('e1', { storyId: 's1' });
    expect(setIngestStatus).toHaveBeenCalledWith('e1', 'active');
    expect(runPythonJson).not.toHaveBeenCalled();
    expect(recordJobEvent).not.toHaveBeenCalled();
  });
});

describe('runEnrichPipeline when the originating story fails', () => {
  it('still enriches its siblings, then reports the job failed', async () => {
    vi.mocked(setIngestStatus).mockReset().mockResolvedValue(true);
    vi.mocked(recordJobEvent).mockReset().mockResolvedValue(undefined);
    vi.mocked(runPythonJson).mockReset()
      .mockRejectedValueOnce(new Error('all 1 attempted image(s) failed'))
      .mockResolvedValue({ result: { event: 'result' }, events: [], stderrTail: '' });

    await runEnrichPipeline('e2', { storyId: 's1' });

    expect(vi.mocked(runPythonJson).mock.calls.map((c) => c[1].at(-1))).toEqual(['s1', 's2']);
    expect(setIngestStatus).toHaveBeenLastCalledWith('e2', 'failed', { error: 'all 1 attempted image(s) failed' });
  });
});
