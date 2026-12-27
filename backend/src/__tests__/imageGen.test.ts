/**
 * Image pillar tests (M17): the spoiler-safe prompt (golden) + the cache/cap/spoiler state machine.
 * The live generator + database are mocked; files live in a temporary DATA_DIR.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { buildImagePrompt } from '../services/promptBuilder';
import type { Canon } from '../services/canon';

describe('buildImagePrompt (spoiler-safety golden)', () => {
  it('includes canon traits but never a name or free-text description', () => {
    const canon: Canon = { facts: [{ factType: 'hair', value: 'brown' }, { factType: 'eyes', value: 'green' }], canonHash: 'h' };
    const prompt = buildImagePrompt('character', canon);
    expect(prompt).toContain('hair: brown');
    expect(prompt).toContain('eyes: green');
    expect(prompt).toContain('a person');
  });

  it('does NOT contain a post-boundary trait (canon already excludes it, prompt only uses canon)', () => {
    // A ch10 "scar" trait is absent from a boundary-5 canon → absent from the prompt.
    const boundary5Canon: Canon = { facts: [{ factType: 'hair', value: 'brown' }], canonHash: 'h' };
    expect(buildImagePrompt('character', boundary5Canon)).not.toContain('scar');
  });

  it('empty canon → a deliberately generic prompt (no Appearance clause)', () => {
    expect(buildImagePrompt('character', { facts: [], canonHash: 'e' })).not.toContain('Appearance');
  });
});

// --- State machine (mocked deps) ---------------------------------------------------------------

vi.mock('../db/pool', () => ({ pool: { query: vi.fn() }, checkDatabase: vi.fn(), closePool: vi.fn() }));
vi.mock('../services/generator', () => ({ generateImage: vi.fn() }));
vi.mock('../services/usage', () => ({ recordUsage: vi.fn() }));

import { env } from '../config/env';
import { pool } from '../db/pool';
import * as generator from '../services/generator';
import { getGeneratedImageFile, getOrGenerateEntityImage } from '../services/imageGen';
import { recordUsage } from '../services/usage';

let dataDir: string;
const originalDataDir = env.dataDir;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'imagegen-'));
  env.dataDir = dataDir;
  await mkdir(join(dataDir, 'generated'), { recursive: true });
  await writeFile(join(dataDir, 'generated', 'present.png'), 'old');
});

afterAll(async () => {
  env.dataDir = originalDataDir;
  await rm(dataDir, { recursive: true, force: true });
});

/** The mocked generator reports one API response, as the real one does, then resolves. */
const generates = () =>
  vi.mocked(generator.generateImage).mockImplementationOnce(async (_prompt, onAttempt) => {
    onAttempt?.({ inputTokens: 12, outputTokens: 3, produced: true });
    return { data: Buffer.from('img'), mimeType: 'image/png' };
  });

const mockQuery = vi.mocked(pool.query);
const SCOPE = { storyId: 's1', priorVolumeIds: [], maxChapterOrder: 10 };

interface QueryOpts {
  firstChapter?: number;
  renders?: { image_id: string; file_path: string }[];
  capped?: boolean;
  failInsert?: boolean;
}

/** Route queries by SQL. */
const routeQueries = (opts: QueryOpts = {}) => {
  const firstChapter = opts.firstChapter ?? 1;
  mockQuery.mockImplementation((sql: unknown) => {
    const s = String(sql);
    const rows = (list: object[]) => Promise.resolve({ rows: list, rowCount: list.length } as never);
    if (s.includes('FROM kg_entities ')) {
      // The series view selects only revealed rows.
      const row = {
        entity_id: 'e1', story_id: 's1', volume_number: 1, entity_type: 'character', canonical_name: 'Aria',
        description: null, first_chapter_order: firstChapter, series_root_id: null, aliases: [], latest_state: null,
      };
      return rows(firstChapter <= 10 ? [row] : []);
    }
    if (s.includes('FROM entity_appearance_facts')) return rows([{ fact_type: 'hair', value: 'brown' }]);
    if (s.includes('SELECT image_id, file_path FROM generated_images')) return rows(opts.renders ?? []);
    if (s.includes('INSERT INTO image_generation_days')) return rows(opts.capped ? [] : [{ used: 1 }]);
    if (opts.failInsert && s.includes("'ready')")) return Promise.reject(new Error('insert failed'));
    return rows([]);
  });
};

const ran = (fragment: string) => mockQuery.mock.calls.filter((c) => String(c[0]).includes(fragment));
const usage = () => vi.mocked(recordUsage).mock.calls.map((c) => c[0]);

describe('getOrGenerateEntityImage', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns null for an entity not yet revealed at the boundary (spoiler)', async () => {
    routeQueries({ firstChapter: 40 });
    expect(await getOrGenerateEntityImage('e1', SCOPE)).toBeNull();
    expect(generator.generateImage).not.toHaveBeenCalled();
  });

  it('returns the cached image without generating or spending the cap', async () => {
    routeQueries({ renders: [{ image_id: 'img-1', file_path: 'generated/present.png' }] });
    const res = await getOrGenerateEntityImage('e1', SCOPE);
    expect(res).toMatchObject({ status: 'ready', imageId: 'img-1', cached: true });
    expect(generator.generateImage).not.toHaveBeenCalled();
    expect(ran('image_generation_days')).toHaveLength(0);
  });

  it('marks a render whose file is gone as missing and regenerates', async () => {
    routeQueries({ renders: [{ image_id: 'img-1', file_path: 'generated/gone.png' }] });
    generates();
    const res = await getOrGenerateEntityImage('e1', SCOPE);
    expect(res).toMatchObject({ status: 'ready', cached: false });
    expect(ran("status = 'missing'")[0][1]).toEqual(['img-1']);
    expect(ran('image_generation_days')).toHaveLength(1);
  });

  it('blocks a regeneration of a missing file at the cap', async () => {
    routeQueries({ renders: [{ image_id: 'img-1', file_path: 'generated/gone.png' }], capped: true });
    expect(await getOrGenerateEntityImage('e1', SCOPE)).toMatchObject({ status: 'blocked' });
  });

  it('blocks when the daily cap is reached, also with force', async () => {
    routeQueries({ capped: true, renders: [{ image_id: 'img-1', file_path: 'generated/present.png' }] });
    const res = await getOrGenerateEntityImage('e1', SCOPE, { force: true });
    expect(res).toMatchObject({ status: 'blocked' });
    expect(generator.generateImage).not.toHaveBeenCalled();
    expect(usage()).toHaveLength(0);
  });

  it('generates under DATA_DIR, stores a relative path and records usage', async () => {
    routeQueries();
    generates();
    const res = await getOrGenerateEntityImage('e1', SCOPE);
    expect(res).toMatchObject({ status: 'ready', cached: false });
    const filePath = (ran('INSERT INTO generated_images')[0][1] as string[])[3];
    expect(filePath).toBe(`generated/${res?.imageId}.png`);
    expect((await readFile(join(dataDir, filePath))).toString()).toBe('img');
    expect(usage()).toEqual([expect.objectContaining({ context: 'image-gen', inputTokens: 12, outputTokens: 3 })]);
  });

  it('records usage for responses without an image', async () => {
    routeQueries();
    vi.mocked(generator.generateImage).mockImplementationOnce(async (_p, onAttempt) => {
      onAttempt?.({ inputTokens: 9, outputTokens: 1, produced: false });
      throw new Error('model returned no image part');
    });
    expect(await getOrGenerateEntityImage('e1', SCOPE)).toMatchObject({ status: 'failed' });
    expect(usage()).toEqual([expect.objectContaining({ context: 'image-gen-failed', inputTokens: 9 })]);
  });

  it('records usage and removes the file when the row cannot be written', async () => {
    routeQueries({ failInsert: true });
    generates();
    expect(await getOrGenerateEntityImage('e1', SCOPE)).toMatchObject({ status: 'failed' });
    expect(usage()).toEqual([expect.objectContaining({ context: 'image-gen' })]);
    const filePath = (ran('INSERT INTO generated_images')[0][1] as string[])[3];
    await expect(readFile(join(dataDir, filePath))).rejects.toThrow();
  });

  it('records usage when the image file cannot be written', async () => {
    routeQueries();
    generates();
    const blocker = join(dataDir, 'blocker');
    await writeFile(blocker, 'a file where the data directory should be');
    env.dataDir = blocker;
    try {
      expect(await getOrGenerateEntityImage('e1', SCOPE)).toMatchObject({ status: 'failed' });
    } finally {
      env.dataDir = dataDir;
    }
    expect(usage()).toHaveLength(1);
  });

  it('returns failed, not an error, when recording the failure also fails', async () => {
    routeQueries();
    const routed = mockQuery.getMockImplementation();
    mockQuery.mockImplementation((...args) => String(args[0]).includes("'failed')")
      ? Promise.reject(new Error('db down')) as never
      : routed!(...args));
    vi.mocked(generator.generateImage).mockRejectedValueOnce(new Error('model 500'));
    expect(await getOrGenerateEntityImage('e1', SCOPE)).toEqual({ status: 'failed', reason: 'model 500' });
  });
});

describe('getGeneratedImageFile', () => {
  afterEach(() => vi.restoreAllMocks());

  const row = (file_path: string) =>
    mockQuery.mockResolvedValue({ rows: [{ file_path }], rowCount: 1 } as never);

  it('reads a relative path from DATA_DIR and a legacy absolute path as is', async () => {
    for (const path of ['generated/present.png', join(dataDir, 'generated', 'present.png')]) {
      row(path);
      expect(await getGeneratedImageFile('img-1')).toMatchObject({ contentType: 'image/png' });
    }
    expect(ran("status = 'missing'")).toHaveLength(0);
  });

  it('marks the row missing when the file is gone', async () => {
    row('generated/gone.png');
    expect(await getGeneratedImageFile('img-1')).toBeNull();
    expect(ran("status = 'missing'")).toHaveLength(1);
  });

  it('refuses a non-image path without marking it', async () => {
    row('generated/present.html');
    expect(await getGeneratedImageFile('img-1')).toBeNull();
    expect(ran("status = 'missing'")).toHaveLength(0);
  });
});
