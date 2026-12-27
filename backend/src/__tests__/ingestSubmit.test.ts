/** Upload staging: a private work dir per request, deduplicated, and no shared copy in dataset/. */

import { mkdir, mkdtemp, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const paths = vi.hoisted(() => ({ root: '' }));

vi.mock('../services/paths', () => ({ getProjectRoot: () => paths.root }));
vi.mock('../jobs/queue', () => ({ enqueueIngest: vi.fn() }));
vi.mock('../jobs/progress', () => ({ createIngestJob: vi.fn(), findReusableJobBySha: vi.fn() }));

import { createIngestJob, findReusableJobBySha } from '../jobs/progress';
import { enqueueIngest } from '../jobs/queue';
import { submitIngest } from '../services/ingestSubmit';

let upload: string;
const submit = () => submitIngest({ tempPath: upload, originalName: 'Book.epub', ext: '.epub' });

beforeEach(async () => {
  paths.root = await mkdtemp(join(tmpdir(), 'ingest-'));
  upload = join(paths.root, 'multer-temp');
  await writeFile(upload, 'bytes');
  vi.mocked(findReusableJobBySha).mockResolvedValue(null);
  vi.mocked(enqueueIngest).mockReset().mockResolvedValue('job-1');
});

afterEach(() => rm(paths.root, { recursive: true, force: true }));

const work = () => readdir(join(paths.root, 'processed'));

describe('submitIngest', () => {
  it('stages the upload, enqueues it and leaves dataset/ untouched', async () => {
    await mkdir(join(paths.root, 'dataset'));
    await writeFile(join(paths.root, 'dataset', 'Book.epub'), 'another story');
    expect(await submit()).toEqual({ jobId: 'job-1', status: 'queued' });
    expect(await readdir(join(paths.root, 'dataset'))).toEqual(['Book.epub']);
    const [dir] = await work();
    expect(await readdir(join(paths.root, 'processed', dir))).toEqual(['Book.epub']);
    expect(createIngestJob).toHaveBeenCalledWith('job-1', expect.objectContaining({ filename: 'Book.epub' }));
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
    expect(await work()).toEqual([]);
  });
});
