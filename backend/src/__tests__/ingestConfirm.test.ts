/** Confirm endpoint validation, and the job that loads a confirmed upload. */

import { resolve } from 'path';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/pythonRunner', () => ({ runPythonJson: vi.fn(), redactStderr: (m: string) => m }));
vi.mock('../jobs/progress', () => ({
  recordJobEvent: vi.fn(), setIngestStatus: vi.fn(), setJobStory: vi.fn(), logJobError: vi.fn(),
}));
vi.mock('../services/extraction', async (load) => ({
  ...(await load<typeof import('../services/extraction')>()),
  readExtraction: vi.fn(), writeExtraction: vi.fn(),
}));
vi.mock('../services/pendingUploads', () => ({ discardPending: vi.fn() }));
vi.mock('../services/ingestConfirm', () => ({ confirmUpload: vi.fn() }));

import { createApp } from '../app';
import { env } from '../config/env';
import { runIngestContinue } from '../jobs/handlers/ingestContinue';
import { recordJobEvent, setIngestStatus } from '../jobs/progress';
import { readExtraction, writeExtraction } from '../services/extraction';
import { confirmUpload } from '../services/ingestConfirm';
import { discardPending } from '../services/pendingUploads';
import { runPythonJson } from '../services/pythonRunner';
import { getDataDir } from '../services/paths';

const STORY = '11111111-1111-4111-8111-111111111111';
const base = { filePath: '/d/pending/j/x.cbz', jsonPath: '/d/pending/j/x.json' };
const loaded = { result: { event: 'result', story_id: STORY }, events: [], stderrTail: '' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(setIngestStatus).mockResolvedValue(true);
  vi.mocked(recordJobEvent).mockResolvedValue(undefined);
  vi.mocked(discardPending).mockResolvedValue(undefined);
  vi.mocked(runPythonJson).mockResolvedValue(loaded);
  vi.mocked(readExtraction).mockResolvedValue({
    title: 'x', chapter_breaks_detected: false, chapters: [{ order: 0, title: null, content: [] }],
  });
});

const loadArgs = () => vi.mocked(runPythonJson).mock.calls[0][1];
const valueOf = (flag: string) => loadArgs()[loadArgs().indexOf(flag) + 1];

describe('runIngestContinue', () => {
  it('appends to the chosen story and deletes the stored upload', async () => {
    const storyId = await runIngestContinue('j', { ...base, target: { as: 'chapter', storyId: STORY, title: 'Ch 9' } });

    expect(storyId).toBe(STORY);
    expect(valueOf('--append-to-story')).toBe(STORY);
    expect(valueOf('--source-path')).toBe(base.filePath);
    expect(valueOf('--data-dir')).toBe(getDataDir());
    const [path, data] = vi.mocked(writeExtraction).mock.calls[0];
    expect(path).toBe(resolve('/d/pending/j', 'x.append.json'));
    expect(data.chapters[0].title).toBe('Ch 9');
    expect(loadArgs()[1]).toBe(path);
    expect(setIngestStatus).toHaveBeenCalledWith('j', 'completed', { storyId: STORY });
    expect(discardPending).toHaveBeenCalledWith('j');
  });

  it('loads a volume as a new story with its series and volume number', async () => {
    await runIngestContinue('j', { ...base, target: { as: 'volume', seriesTitle: 'Saga', volumeNumber: 2 } });

    expect(loadArgs()[1]).toBe(base.jsonPath);
    expect(loadArgs()).not.toContain('--append-to-story');
    expect(valueOf('--mode')).toBe('diff');
    expect(valueOf('--series-title')).toBe('Saga');
    expect(valueOf('--volume-number')).toBe('2');
  });

  it('marks the job failed and still deletes the stored upload', async () => {
    vi.mocked(runPythonJson).mockRejectedValue(new Error('loader boom'));
    await expect(runIngestContinue('j', { ...base, target: { as: 'volume' } })).rejects.toThrow('loader boom');
    expect(setIngestStatus).toHaveBeenCalledWith('j', 'failed', { error: 'loader boom' });
    expect(discardPending).toHaveBeenCalledWith('j');
  });

  it('does nothing for a job cancelled before it started', async () => {
    vi.mocked(setIngestStatus).mockResolvedValue(false);
    expect(await runIngestContinue('j', { ...base, target: { as: 'volume' } })).toBeNull();
    expect(runPythonJson).not.toHaveBeenCalled();
    expect(discardPending).toHaveBeenCalledWith('j');
  });
});

describe('POST /api/admin/jobs/:jobId/confirm', () => {
  const confirm = (body: object) => request(createApp()).post('/api/admin/jobs/j1/confirm').send(body);

  it.each([
    { as: 'chapter', storyId: STORY, title: 'Nine' },
    { as: 'volume', seriesTitle: 'Saga', volumeNumber: 2 },
    { as: 'volume' },
  ])('answers 202 for %o', async (body) => {
    const res = await confirm(body);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ jobId: 'j1', status: 'queued' });
    expect(confirmUpload).toHaveBeenCalledWith('j1', body);
  });

  it.each([
    {}, { as: 'other' }, { as: 'chapter' }, { as: 'chapter', storyId: 'nope' },
    { as: 'chapter', storyId: STORY, title: '  ' }, { as: 'chapter', storyId: STORY, volumeNumber: 1 },
    { as: 'volume', volumeNumber: 0 }, { as: 'volume', volumeNumber: 1.5 },
    { as: 'volume', volumeNumber: 2_147_483_648 },
  ])('rejects %o', async (body) => {
    expect((await confirm(body)).status).toBe(400);
    expect(confirmUpload).not.toHaveBeenCalled();
  });

  it('requires the admin token when one is set', async () => {
    env.adminToken = 'secret';
    try {
      expect((await confirm({ as: 'volume' })).status).toBe(401);
    } finally {
      env.adminToken = undefined;
    }
  });
});
