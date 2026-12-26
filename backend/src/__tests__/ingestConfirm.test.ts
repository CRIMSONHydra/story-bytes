/** Confirm endpoint validation, and the job that loads a confirmed upload. */

import { resolve } from 'path';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/pythonRunner', () => ({ runPythonJson: vi.fn(), redactStderr: (m: string) => m }));
vi.mock('../jobs/progress', () => ({
  recordJobEvent: vi.fn(), setIngestStatus: vi.fn(), setJobStory: vi.fn(), logJobError: vi.fn(),
  getIngestJob: vi.fn(), releaseClaimedJob: vi.fn(),
}));
vi.mock('../services/extraction', async (load) => ({
  ...(await load<typeof import('../services/extraction')>()),
  readExtraction: vi.fn(), writeExtraction: vi.fn(),
}));
vi.mock('../services/chapterOrder', () => ({ nextChapterOrder: vi.fn().mockResolvedValue(5) }));
vi.mock('../services/pendingUploads', () => ({ discardPending: vi.fn() }));
vi.mock('../services/ingestConfirm', () => ({ confirmUpload: vi.fn() }));

import { createApp } from '../app';
import { env } from '../config/env';
import { runIngestContinue } from '../jobs/handlers/ingestContinue';
import { getIngestJob, recordJobEvent, releaseClaimedJob, setIngestStatus } from '../jobs/progress';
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
  vi.mocked(releaseClaimedJob).mockResolvedValue(true);
  vi.mocked(getIngestJob).mockResolvedValue({ status: 'completed' } as never);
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

  it('returns a failed load to waiting, keeping its files and the reason', async () => {
    vi.mocked(runPythonJson).mockRejectedValue(new Error('loader boom'));
    vi.mocked(getIngestJob).mockResolvedValue({ status: 'awaiting_confirmation' } as never);
    await expect(runIngestContinue('j', { ...base, target: { as: 'volume' } })).rejects.toThrow('loader boom');
    expect(releaseClaimedJob).toHaveBeenCalledWith('j', 'loader boom', false);
    expect(setIngestStatus).not.toHaveBeenCalledWith('j', 'failed', expect.anything());
    expect(vi.mocked(recordJobEvent).mock.calls.at(-1)?.[1]).toMatchObject(
      { event: 'load_failed', message: 'loader boom' });
    expect(discardPending).not.toHaveBeenCalled();
  });

  it.each(['chapter', 'embedding'])('says so when the load failed after committing (%s)', async (stage) => {
    vi.mocked(runPythonJson).mockImplementation(async (_cwd, _args, options) => {
      options?.onProgress?.({ event: 'progress', stage });
      throw new Error('killed');
    });
    await expect(runIngestContinue('j', { ...base, target: { as: 'volume' } })).rejects.toThrow('killed');
    expect(releaseClaimedJob).toHaveBeenCalledWith('j', 'killed', true);
  });

  it('keeps the files of a job confirmed again before this attempt finished', async () => {
    vi.mocked(runPythonJson).mockRejectedValue(new Error('boom'));
    vi.mocked(getIngestJob).mockResolvedValue({ status: 'queued' } as never);
    await expect(runIngestContinue('j', { ...base, target: { as: 'volume' } })).rejects.toThrow('boom');
    expect(discardPending).not.toHaveBeenCalled();
  });

  it('keeps the files when the job could not be released, and reports the load error', async () => {
    vi.mocked(runPythonJson).mockRejectedValue(new Error('boom'));
    vi.mocked(releaseClaimedJob).mockRejectedValue(new Error('db down'));
    vi.mocked(getIngestJob).mockResolvedValue({ status: 'active' } as never);
    await expect(runIngestContinue('j', { ...base, target: { as: 'volume' } })).rejects.toThrow('boom');
    expect(discardPending).not.toHaveBeenCalled();
  });

  it('keeps the files when shutdown already returned the job to waiting', async () => {
    vi.mocked(runPythonJson).mockRejectedValue(new Error('aborted'));
    vi.mocked(releaseClaimedJob).mockResolvedValue(false);
    vi.mocked(getIngestJob).mockResolvedValue({ status: 'awaiting_confirmation' } as never);
    await expect(runIngestContinue('j', { ...base, target: { as: 'volume' } })).rejects.toThrow();
    expect(discardPending).not.toHaveBeenCalled();
  });

  it('deletes the files of a load that was cancelled', async () => {
    vi.mocked(runPythonJson).mockRejectedValue(new Error('aborted'));
    vi.mocked(releaseClaimedJob).mockResolvedValue(false);
    vi.mocked(getIngestJob).mockResolvedValue({ status: 'cancelled' } as never);
    await expect(runIngestContinue('j', { ...base, target: { as: 'volume' } })).rejects.toThrow();
    expect(vi.mocked(recordJobEvent).mock.calls.at(-1)?.[1].event).toBe('cancelled');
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
