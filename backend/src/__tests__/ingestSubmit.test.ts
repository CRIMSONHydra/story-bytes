/** Upload staging: a private work dir per request, deduplicated, and no shared copy in dataset/. */

import { mkdir, mkdtemp, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const paths = vi.hoisted(() => ({ root: '' }));

vi.mock('../services/paths', () => ({ getProjectRoot: () => paths.root }));
vi.mock('../jobs/queue', () => ({ enqueueIngest: vi.fn() }));
vi.mock('../jobs/progress', () => ({
  createIngestJob: vi.fn(), findReusableJobBySha: vi.fn(), setIngestStatus: vi.fn(), logJobError: vi.fn(),
}));

import { createIngestJob, findReusableJobBySha, setIngestStatus } from '../jobs/progress';
import { enqueueIngest } from '../jobs/queue';
import { submitIngest } from '../services/ingestSubmit';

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
});
