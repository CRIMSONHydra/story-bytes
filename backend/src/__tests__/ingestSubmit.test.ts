/** Upload staging: a private work dir per request, deduplicated, and no shared copy in dataset/. */

import { mkdir, mkdtemp, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const paths = vi.hoisted(() => ({ root: '' }));

vi.mock('../services/paths', () => ({ getProjectRoot: () => paths.root }));
vi.mock('../jobs/queue', () => ({ enqueueIngest: vi.fn() }));
vi.mock('../services/ingestConfirm', () => ({ confirmUpload: vi.fn() }));
vi.mock('../services/storyLock', () => ({ withStoryLock: vi.fn() }));
vi.mock('../services/storyBusy', () => ({ assertStoriesIdle: vi.fn() }));
vi.mock('../jobs/progress', () => ({
  createIngestJob: vi.fn(), findReusableJobBySha: vi.fn(), setIngestStatus: vi.fn(), logJobError: vi.fn(),
}));

import { createIngestJob, findReusableJobBySha, setIngestStatus } from '../jobs/progress';
import { enqueueIngest } from '../jobs/queue';
import { confirmUpload } from '../services/ingestConfirm';
import { submitIngest } from '../services/ingestSubmit';
import { assertStoriesIdle } from '../services/storyBusy';
import { withStoryLock } from '../services/storyLock';

let upload: string;
const submit = () => submitIngest({ tempPath: upload, originalName: 'Book.epub', ext: '.epub' });

beforeEach(async () => {
  paths.root = await mkdtemp(join(tmpdir(), 'ingest-'));
  upload = join(paths.root, 'multer-temp');
  await writeFile(upload, 'bytes');
  vi.mocked(findReusableJobBySha).mockResolvedValue(null);
  vi.mocked(enqueueIngest).mockReset().mockResolvedValue(undefined);
  vi.mocked(setIngestStatus).mockReset().mockResolvedValue(true);
});

afterEach(() => rm(paths.root, { recursive: true, force: true }));

const work = () => readdir(join(paths.root, 'processed'));

describe('submitIngest', () => {
  it('stages the upload, enqueues it and leaves dataset/ untouched', async () => {
    await mkdir(join(paths.root, 'dataset'));
    await writeFile(join(paths.root, 'dataset', 'Book.epub'), 'another story');
    const { jobId, status } = await submit();
    expect(status).toBe('queued');
    expect(await readdir(join(paths.root, 'dataset'))).toEqual(['Book.epub']);
    const [dir] = await work();
    expect(await readdir(join(paths.root, 'processed', dir))).toEqual(['Book.epub']);
    expect(createIngestJob).toHaveBeenCalledWith(jobId, expect.objectContaining({ filename: 'Book.epub' }));
    expect(enqueueIngest).toHaveBeenCalledWith(jobId, expect.objectContaining({ filename: 'Book.epub' }));
    // The row exists before the worker can pick the job up.
    expect(vi.mocked(createIngestJob).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(enqueueIngest).mock.invocationCallOrder[0]);
    await expect(readdir(upload)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reuses an existing job and removes the staged copy', async () => {
    vi.mocked(findReusableJobBySha).mockResolvedValue({ jobId: 'old', status: 'completed' } as never);
    expect(await submit()).toEqual({ jobId: 'old', status: 'completed', deduplicated: true });
    expect(await work()).toEqual([]);
    expect(enqueueIngest).not.toHaveBeenCalled();
  });

  it('removes the staged copy when enqueueing fails', async () => {
    vi.mocked(enqueueIngest).mockRejectedValue(new Error('queue down'));
    await expect(submit()).rejects.toThrow('queue down');
    expect(setIngestStatus).toHaveBeenCalledWith(expect.any(String), 'failed', expect.anything());
    expect(await work()).toEqual([]);
  });

  describe('with a target story', () => {
    const into = () => submitIngest({
      tempPath: upload, originalName: 'Book.epub', ext: '.epub', targetStoryId: 's-t', volumeNumber: 2,
    });
    const lock = (exists: boolean) => vi.mocked(withStoryLock).mockImplementation(
      (_id, work) => work({} as never, exists));

    beforeEach(() => {
      vi.mocked(createIngestJob).mockReset();
      vi.mocked(assertStoriesIdle).mockReset().mockResolvedValue(undefined);
      lock(true);
    });

    it('records the job against the story and tells the worker', async () => {
      const { jobId } = await into();
      expect(createIngestJob).toHaveBeenCalledWith(jobId, expect.objectContaining({ storyId: 's-t' }), {});
      expect(enqueueIngest).toHaveBeenCalledWith(
        jobId, expect.objectContaining({ targetStoryId: 's-t', volumeNumber: 2 }));
    });

    it('is a 404 for an unknown story and leaves nothing staged', async () => {
      lock(false);
      await expect(into()).rejects.toMatchObject({ status: 404 });
      expect(await work()).toEqual([]);
      expect(enqueueIngest).not.toHaveBeenCalled();
    });

    it('is refused while the story is busy', async () => {
      vi.mocked(assertStoriesIdle).mockRejectedValue(Object.assign(new Error('busy'), { code: 'story_busy' }));
      await expect(into()).rejects.toMatchObject({ code: 'story_busy' });
      expect(await work()).toEqual([]);
    });

    it('reuses only a job of the same story', async () => {
      vi.mocked(findReusableJobBySha).mockResolvedValue(
        { jobId: 'old', status: 'completed', storyId: 'other' } as never);
      expect((await into()).deduplicated).toBeUndefined();
      await writeFile(upload, 'bytes');
      vi.mocked(findReusableJobBySha).mockResolvedValue(
        { jobId: 'old', status: 'completed', storyId: 's-t' } as never);
      expect(await into()).toMatchObject({ jobId: 'old', deduplicated: true });
    });

    it('confirms a waiting upload of the same file as a chapter of the target', async () => {
      vi.mocked(findReusableJobBySha).mockResolvedValue(
        { jobId: 'w', status: 'awaiting_confirmation', storyId: null } as never);
      const result = await submitIngest({
        tempPath: upload, originalName: 'Book.epub', ext: '.epub', targetStoryId: 's-t', title: 'Nine',
      });
      expect(result).toEqual({ jobId: 'w', status: 'queued', deduplicated: true });
      expect(confirmUpload).toHaveBeenCalledWith('w', { as: 'chapter', storyId: 's-t', title: 'Nine' });
      expect(createIngestJob).not.toHaveBeenCalled();
      expect(enqueueIngest).not.toHaveBeenCalled();
      expect(await work()).toEqual([]);
    });

    it('reports why a waiting upload could not be confirmed', async () => {
      vi.mocked(findReusableJobBySha).mockResolvedValue(
        { jobId: 'w', status: 'awaiting_confirmation', storyId: null } as never);
      vi.mocked(confirmUpload).mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'story_busy' }));
      await expect(into()).rejects.toMatchObject({ code: 'story_busy' });
      expect(await work()).toEqual([]);
    });
  });
});
