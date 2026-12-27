/** One-time move of portraits from `<projectRoot>/generated` into DATA_DIR. */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const paths = vi.hoisted(() => ({ root: '', data: '' }));

vi.mock('../db/pool', () => ({ pool: { query: vi.fn() } }));
vi.mock('../services/paths', () => ({ getProjectRoot: () => paths.root, getDataDir: () => paths.data }));

import { pool } from '../db/pool';
import { moveLegacyGeneratedImages } from '../services/generatedStore';

const mockQuery = vi.mocked(pool.query);
let base: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'genstore-'));
  paths.root = join(base, 'project');
  paths.data = join(base, 'data');
  await mkdir(join(paths.root, 'generated'), { recursive: true });
  mockQuery.mockReset();
});

afterEach(() => rm(base, { recursive: true, force: true }));

const rows = (...filePaths: string[]) => {
  mockQuery.mockImplementation((sql: unknown) => Promise.resolve({
    rows: String(sql).startsWith('SELECT')
      ? filePaths.map((file_path, i) => ({ image_id: `img-${i}`, file_path }))
      : [],
  } as never));
};
const updates = () => mockQuery.mock.calls.filter((c) => String(c[0]).startsWith('UPDATE')).map((c) => c[1]);

describe('moveLegacyGeneratedImages', () => {
  it('moves old files and rewrites their rows to relative paths, once', async () => {
    const old = join(paths.root, 'generated', 'a.png');
    await writeFile(old, 'a');
    rows(old);
    expect(await moveLegacyGeneratedImages()).toBe(1);
    expect((await readFile(join(paths.data, 'generated', 'a.png'))).toString()).toBe('a');
    await expect(readFile(old)).rejects.toThrow();
    expect(updates()).toEqual([['img-0', 'generated/a.png']]);
  });

  it('finds the file when the row points at a previous checkout location', async () => {
    await writeFile(join(paths.root, 'generated', 'b.png'), 'b');
    rows('/somewhere/else/generated/b.png');
    expect(await moveLegacyGeneratedImages()).toBe(1);
  });

  it('repairs a row whose file was already moved', async () => {
    await mkdir(join(paths.data, 'generated'), { recursive: true });
    await writeFile(join(paths.data, 'generated', 'c.png'), 'c');
    rows(join(paths.root, 'generated', 'c.png'));
    expect(await moveLegacyGeneratedImages()).toBe(1);
  });

  it('leaves rows without a findable file and never moves files from elsewhere', async () => {
    const outside = join(base, 'private.png');
    await writeFile(outside, 'p');
    rows(outside, join(paths.root, 'generated', 'lost.png'));
    expect(await moveLegacyGeneratedImages()).toBe(0);
    expect((await readFile(outside)).toString()).toBe('p');
    expect(updates()).toEqual([]);
  });

  it('never throws', async () => {
    mockQuery.mockRejectedValue(new Error('db down'));
    await expect(moveLegacyGeneratedImages()).resolves.toBe(0);
  });
});
