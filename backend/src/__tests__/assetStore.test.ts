/** Disk asset store + legacy EPUB fallback, on a real temporary DATA_DIR. */

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'fs/promises';
import JSZip from 'jszip';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db', () => ({ getStoryById: vi.fn() }));

import { env } from '../config/env';
import { clearArchiveCache, extractImageFromArchive } from '../services/archiveImages';
import { isSafeRelPath, resolveStoryAsset } from '../services/assetStore';
import { getStoryById } from '../services/db';

const STORY = '123e4567-e89b-12d3-a456-426614174000';
const OTHER = '123e4567-e89b-12d3-a456-426614174999';
let root: string;
let storyRoot: string;
let epub: string;
const originalDataDir = env.dataDir;

const writeZip = async (path: string, entries: Record<string, string>) => {
  const zip = new JSZip();
  for (const [name, body] of Object.entries(entries)) zip.file(name, body);
  await writeFile(path, await zip.generateAsync({ type: 'nodebuffer' }));
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'assetstore-'));
  env.dataDir = root;
  storyRoot = join(root, 'stories', STORY);
  await mkdir(join(storyRoot, 'assets'), { recursive: true });
  await writeFile(join(storyRoot, 'assets', 'a.png'), 'png-bytes');
  await writeFile(join(storyRoot, 'assets', 'b.svg'), '<svg/>');
  await mkdir(join(storyRoot, 'assets', 'dir.png'));
  await mkdir(join(root, 'stories', OTHER, 'assets'), { recursive: true });
  await writeFile(join(root, 'stories', OTHER, 'assets', 'o.png'), 'other');
  await writeFile(join(root, 'secret.png'), 'secret');
  await symlink(join(root, 'secret.png'), join(storyRoot, 'assets', 'link.png'));
  epub = join(root, 'legacy.epub');
  await writeZip(epub, { 'OEBPS/Images/pic.jpg': 'jpg', 'Images/top.gif': 'gif', 'OEBPS/notes.xhtml': 'x' });
});

afterAll(async () => {
  env.dataDir = originalDataDir;
  await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  clearArchiveCache();
  vi.mocked(getStoryById).mockReset();
  vi.mocked(getStoryById).mockResolvedValue({ story_id: STORY, epub_path: epub });
});

describe('isSafeRelPath', () => {
  it.each([
    '', '../x.png', 'a/../../x.png', 'assets/..', '/etc/passwd.png', 'C:/x.png',
    'assets\\a.png', 'assets/a.png\0.jpg',
  ])('rejects %j', (p) => expect(isSafeRelPath(p)).toBe(false));

  it.each(['assets/a.png', 'OEBPS/Images/a..b.jpg', 'x.png'])('accepts %j', (p) =>
    expect(isSafeRelPath(p)).toBe(true));
});

describe('resolveStoryAsset', () => {
  it('finds the store directory for an uppercase story id', async () => {
    expect(await resolveStoryAsset(STORY.toUpperCase(), 'assets/a.png')).not.toBeNull();
  });

  it('serves a file from the story store without consulting the database', async () => {
    const found = await resolveStoryAsset(STORY, 'assets/a.png');
    expect(found).toMatchObject({ mime: 'image/png' });
    expect(found?.path.endsWith(join('assets', 'a.png'))).toBe(true);
    expect(found?.data).toBeUndefined();
    expect(getStoryById).not.toHaveBeenCalled();
  });

  it.each([
    'assets/b.svg', 'assets/dir.png', 'assets/link.png', `../${OTHER}/assets/o.png`,
    '../../secret.png', 'assets/missing.png',
  ])('refuses %j', async (p) => {
    expect(await resolveStoryAsset(STORY, p)).toBeNull();
  });

  it('refuses a story id that is not a UUID', async () => {
    expect(await resolveStoryAsset('..', 'secret.png')).toBeNull();
  });

  it.each([
    ['OEBPS/Images/pic.jpg', 'image/jpeg', 'jpg'],
    ['Images/pic.jpg', 'image/jpeg', 'jpg'],
    ['Images/top.gif', 'image/gif', 'gif'],
  ])('falls back to the legacy EPUB for %s', async (path, mime, body) => {
    const found = await resolveStoryAsset(STORY, path);
    expect(found?.mime).toBe(mime);
    expect(found?.data?.toString()).toBe(body);
  });

  it('matches archive entries exactly, never by basename or suffix', async () => {
    expect(await resolveStoryAsset(STORY, 'pic.jpg')).toBeNull();
    expect(await resolveStoryAsset(STORY, 'Other/pic.jpg')).toBeNull();
  });

  it('never reads source_path', async () => {
    vi.mocked(getStoryById).mockResolvedValue({ story_id: STORY, source_path: epub, epub_path: null });
    expect(await resolveStoryAsset(STORY, 'Images/top.gif')).toBeNull();
  });

  it.each([
    ['no such story', undefined],
    ['a missing archive', { epub_path: '/nonexistent.epub' }],
    ['a file that is not a ZIP', { epub_path: 'NOT_ZIP' }],
  ])('returns null for %s', async (_label, story) => {
    if (story?.epub_path === 'NOT_ZIP') story.epub_path = join(root, 'secret.png');
    vi.mocked(getStoryById).mockResolvedValue(story);
    expect(await resolveStoryAsset(STORY, 'Images/top.gif')).toBeNull();
  });
});

describe('archive cache', () => {
  const archive = async (name: string, body: string) => {
    const path = join(root, name);
    await writeZip(path, { 'i.png': body });
    return path;
  };
  const read = async (path: string) => (await extractImageFromArchive(path, 'i.png'))?.data.toString();

  it('re-reads a replaced archive', async () => {
    const path = await archive('r.epub', 'one');
    expect(await read(path)).toBe('one');
    await writeZip(path, { 'i.png': 'second-version' });
    expect(await read(path)).toBe('second-version');
  });

  it('keeps at most four archives, evicting the least recently used', async () => {
    const load = vi.spyOn(JSZip, 'loadAsync');
    const paths = await Promise.all([1, 2, 3, 4, 5].map((n) => archive(`${n}.epub`, String(n))));
    for (const p of paths.slice(0, 4)) await read(p);
    await read(paths[0]); // refresh 1: 2 is now the oldest
    expect(load).toHaveBeenCalledTimes(4);
    await read(paths[4]); // evicts 2
    await read(paths[0]);
    expect(load).toHaveBeenCalledTimes(5);
    await read(paths[1]);
    expect(load).toHaveBeenCalledTimes(6);
    load.mockRestore();
  });
});
