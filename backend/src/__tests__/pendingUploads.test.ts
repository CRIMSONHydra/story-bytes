/** Where an unconfirmed upload is kept, and when it is deleted. */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool', () => ({ pool: { query: vi.fn() } }));

import { env } from '../config/env';
import { pool } from '../db/pool';
import { discardPending, keepUpload, pendingDir, sweepPendingUploads } from '../services/pendingUploads';

let root: string;
const before = env.dataDir;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pending-'));
  env.dataDir = join(root, 'data');
  vi.mocked(pool.query).mockReset();
});
afterEach(async () => {
  env.dataDir = before;
  await rm(root, { recursive: true, force: true });
});

const staged = async () => {
  const workDir = join(root, 'work');
  await mkdir(join(workDir, 'x_images'), { recursive: true });
  await writeFile(join(workDir, 'x_images', 'a.png'), 'img');
  return workDir;
};

describe('pending uploads', () => {
  it('moves the work dir under the data dir, images and all', async () => {
    const workDir = await staged();
    const dir = await keepUpload('j1', workDir);
    expect(dir).toBe(join(root, 'data', 'pending', 'j1'));
    expect(await readFile(join(dir, 'x_images', 'a.png'), 'utf8')).toBe('img');
    await expect(readdir(workDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('discards one upload, and does not mind if it is already gone', async () => {
    await keepUpload('j1', await staged());
    await discardPending('j1');
    await discardPending('j1');
    expect(await readdir(join(root, 'data', 'pending'))).toEqual([]);
  });

  it('refuses a job id that would leave the pending dir', () => {
    expect(() => pendingDir('../x')).toThrow();
    expect(() => pendingDir('..')).toThrow();
    expect(() => pendingDir('')).toThrow();
  });

  it('sweeps the uploads of jobs that will not use them any more', async () => {
    for (const id of ['waiting', 'done', 'gone']) await mkdir(pendingDir(id), { recursive: true });
    vi.mocked(pool.query).mockResolvedValue({ rows: [{ job_id: 'waiting' }] } as never);
    await sweepPendingUploads();
    expect(await readdir(join(root, 'data', 'pending'))).toEqual(['waiting']);
  });

  it('does nothing when nothing was ever pending', async () => {
    await sweepPendingUploads();
    expect(pool.query).not.toHaveBeenCalled();
  });
});
