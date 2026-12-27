/**
 * Assets controller tests.
 * Verifies GET /api/assets/:assetId/image and GET /api/stories/:storyId/image endpoints.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../app';
import { env } from '../config/env';

vi.mock('../db/pool', () => ({
  pool: { query: vi.fn() },
  checkDatabase: vi.fn(),
  closePool: vi.fn(),
}));

vi.mock('../services/db', () => ({
  getAllStories: vi.fn(),
  getStoryById: vi.fn(),
  getChaptersByStoryId: vi.fn(),
  getChapterById: vi.fn(),
  getAssetById: vi.fn(),
  getSeriesChapters: vi.fn(),
}));

vi.mock('../services/admin', () => ({
  getAdminStories: vi.fn(),
  deleteStory: vi.fn(),
  getSeriesTitleForStory: vi.fn(),
  getStoryIdsBySeriesTitle: vi.fn(),
  getDistinctSeries: vi.fn(),
}));

import { getAssetById, getStoryById } from '../services/db';

const TEST_UUID = '123e4567-e89b-12d3-a456-426614174000';

let dataDir: string;
const originalDataDir = env.dataDir;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'assets-http-'));
  env.dataDir = dataDir;
  const assets = join(dataDir, 'stories', TEST_UUID, 'assets');
  await mkdir(assets, { recursive: true });
  await writeFile(join(assets, 'p.webp'), 'webp-bytes');
});

afterAll(async () => {
  env.dataDir = originalDataDir;
  await rm(dataDir, { recursive: true, force: true });
});

const expectImageHeaders = (headers: Record<string, string>, mime: string) => {
  expect(headers['content-type']).toContain(mime);
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['content-security-policy']).toBe("default-src 'none'");
  expect(headers['cache-control']).toContain('private'); // never a shared cache: the library may be claimed by an account
};

const storyImage = (path: string) =>
  request(createApp()).get(`/api/stories/${TEST_UUID}/image`).query({ path });

describe('GET /api/assets/:assetId/image', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns 404 for nonexistent asset', async () => {
    vi.mocked(getAssetById).mockResolvedValueOnce(undefined);

    const response = await request(createApp()).get(`/api/assets/${TEST_UUID}/image`);

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'NOT_FOUND', message: 'Asset not found' } });
  });

  it('serves binary_data from DB with correct content-type', async () => {
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47]); // PNG magic bytes
    vi.mocked(getAssetById).mockResolvedValueOnce({
      asset_id: TEST_UUID,
      href: 'test.png',
      media_type: 'image/png',
      binary_data: pngHeader,
      storage_url: null,
    });

    const response = await request(createApp()).get(`/api/assets/${TEST_UUID}/image`);

    expect(response.status).toBe(200);
    expectImageHeaders(response.headers, 'image/png');
  });

  it.each([
    ['evil.svg', 'image/svg+xml'],
    ['evil.html', 'image/png'],
    [null, 'text/html'],
  ])('404s database bytes that are not a whitelisted image (%s, %s)', async (href, mediaType) => {
    vi.mocked(getAssetById).mockResolvedValueOnce({
      asset_id: TEST_UUID, href, media_type: mediaType, binary_data: Buffer.from('<script>'), storage_url: null,
    });
    const response = await request(createApp()).get(`/api/assets/${TEST_UUID}/image`);
    expect(response.status).toBe(404);
  });

  it('serves a stored asset from the story store', async () => {
    vi.mocked(getAssetById).mockResolvedValueOnce({
      asset_id: TEST_UUID, story_id: TEST_UUID, href: 'assets/p.webp', media_type: 'image/webp',
      binary_data: null, storage_url: null,
    });
    const response = await request(createApp()).get(`/api/assets/${TEST_UUID}/image`);
    expect(response.status).toBe(200);
    expectImageHeaders(response.headers, 'image/webp');
    expect(response.body.toString()).toBe('webp-bytes');
  });

  it('never reads an href relative to the process directory', async () => {
    vi.mocked(getAssetById).mockResolvedValueOnce({
      asset_id: TEST_UUID, story_id: TEST_UUID, href: '../../../etc/passwd', media_type: 'image/png',
      binary_data: null, storage_url: null,
    });
    const response = await request(createApp()).get(`/api/assets/${TEST_UUID}/image`);
    expect(response.status).toBe(404);
  });

  it('redirects when storage_url is set', async () => {
    vi.mocked(getAssetById).mockResolvedValueOnce({
      asset_id: TEST_UUID,
      href: 'test.jpg',
      media_type: 'image/jpeg',
      binary_data: null,
      storage_url: 'https://s3.example.com/test.jpg',
    });

    const response = await request(createApp()).get(`/api/assets/${TEST_UUID}/image`);

    expect(response.status).toBe(302);
    expect(response.headers['location']).toBe('https://s3.example.com/test.jpg');
  });

  it('returns 404 when asset has no binary_data, storage_url, or accessible href', async () => {
    vi.mocked(getAssetById).mockResolvedValueOnce({
      asset_id: TEST_UUID,
      href: 'nonexistent/image.jpg',
      media_type: null,
      binary_data: null,
      storage_url: null,
    });

    const response = await request(createApp()).get(`/api/assets/${TEST_UUID}/image`);

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'NOT_FOUND', message: 'Asset file not found' } });
  });
});

describe('GET /api/stories/:storyId/image', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns 404 when no story found', async () => {
    vi.mocked(getStoryById).mockResolvedValueOnce(undefined);

    const response = await request(createApp())
      .get(`/api/stories/${TEST_UUID}/image`)
      .query({ path: 'Images/cover.jpg' });

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'NOT_FOUND', message: 'Story not found' } });
  });

  it('returns 400 when no path query parameter', async () => {
    const response = await request(createApp()).get(`/api/stories/${TEST_UUID}/image`);

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: 'Image path required (use ?path=...)' } });
  });

  it('serves a stored asset by story path with safe headers', async () => {
    vi.mocked(getStoryById).mockResolvedValueOnce({ story_id: TEST_UUID, epub_path: null });
    const response = await storyImage('assets/p.webp');
    expect(response.status).toBe(200);
    expectImageHeaders(response.headers, 'image/webp');
  });

  it.each(['../../etc/passwd', '/etc/passwd', 'assets\\p.webp', 'assets/p.webp\0', 'a/../../x.png'])(
    'rejects the unsafe path %j with 400', async (path) => {
      const response = await storyImage(path);
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    });

  it('rejects a repeated path parameter', async () => {
    const response = await request(createApp()).get(`/api/stories/${TEST_UUID}/image?path=a.png&path=b.png`);
    expect(response.status).toBe(400);
  });

  it('rejects a malformed story id', async () => {
    const response = await request(createApp()).get('/api/stories/nope/image').query({ path: 'a.png' });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'INVALID_ID' } });
  });

  it('returns 404 when neither the store nor a legacy archive has the image', async () => {
    vi.mocked(getStoryById).mockResolvedValue({ story_id: TEST_UUID, epub_path: '/nonexistent/path.epub' });
    const response = await storyImage('Images/cover.jpg');
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'NOT_FOUND', message: 'Image not found' } });
  });
});

describe('getProjectRoot resolution', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses process.cwd() in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');

    vi.mocked(getStoryById).mockResolvedValueOnce({
      story_id: TEST_UUID,
      title: 'Test',
      epub_path: null,
    });

    const response = await request(createApp())
      .get(`/api/stories/${TEST_UUID}/image`)
      .query({ path: 'Images/test.jpg' });

    // Should be 404 (not 500 from path resolution crash)
    expect(response.status).toBe(404);
  });
});
