import { describe, expect, it, vi } from 'vitest';

vi.mock('../services/pythonRunner', () => ({ runPythonJson: vi.fn() }));
vi.mock('../jobs/progress', () => ({
  recordJobEvent: vi.fn(), setIngestStatus: vi.fn().mockResolvedValue(false), logJobError: vi.fn(),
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
