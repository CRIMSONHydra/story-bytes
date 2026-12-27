/**
 * Cross-site request and Host-header (DNS rebinding) guards, through the real app.
 */

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool', () => ({ pool: { query: vi.fn() }, checkDatabase: vi.fn(), closePool: vi.fn() }));
vi.mock('../jobs/queue', () => ({ enqueueTheory: vi.fn(), enqueueIngest: vi.fn(), cancelQueuedJob: vi.fn() }));
vi.mock('../services/ingestSubmit', async (orig) => ({
  ...(await orig<typeof import('../services/ingestSubmit')>()),
  submitUpload: vi.fn(),
}));
vi.mock('../services/recap', () => ({ buildRecap: vi.fn().mockResolvedValue({ recap: 'ok' }) }));
vi.mock('../services/spoilerScope', async (orig) => ({
  ...(await orig<typeof import('../services/spoilerScope')>()),
  resolveSpoilerScope: vi.fn().mockResolvedValue({}),
}));

import { createApp } from '../app';
import { enqueueIngest } from '../jobs/queue';
import { buildRecap } from '../services/recap';

const SID = '123e4567-e89b-12d3-a456-426614174000';
const THEORIES = `/api/stories/${SID}/theories`;
const RECAP = `/api/stories/${SID}/recap`;
const EVIL = 'http://evil.example';

/** A request the route itself rejects with 400, so reaching it proves the guard let it through. */
const post = (headers: Record<string, string>) =>
  request(createApp()).post(THEORIES).set(headers).send({ text: 'short' });

beforeEach(() => vi.clearAllMocks());

describe('cross-site writes', () => {
  it('403s a cross-site multipart ingest before the upload is processed', async () => {
    const res = await request(createApp())
      .post('/api/admin/ingest')
      .set({ Origin: EVIL, 'Sec-Fetch-Site': 'cross-site' })
      .attach('file', Buffer.from('once upon a time'), 'story.txt');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CROSS_SITE_FORBIDDEN');
    expect(enqueueIngest).not.toHaveBeenCalled();
  });

  it.each([
    ['a foreign Origin without fetch metadata', { Origin: EVIL }],
    ['an opaque Origin', { Origin: 'null' }],
    ['another local port', { Origin: 'http://localhost:9999', 'Sec-Fetch-Site': 'same-site' }],
    ['cross-site metadata without an Origin', { 'Sec-Fetch-Site': 'cross-site' }],
  ])('403s %s', async (_name, headers) => {
    expect((await post(headers as Record<string, string>)).status).toBe(403);
  });

  it.each(['patch', 'put', 'delete'] as const)('403s a foreign %s', async (method) => {
    const res = await request(createApp())[method](`/api/admin/stories/${SID}`).set('Origin', EVIL);
    expect(res.status).toBe(403);
  });

  it.each([
    ['the Vite dev origin', { Origin: 'http://localhost:5173', 'Sec-Fetch-Site': 'same-site' }],
    ['an allow-listed origin the browser calls cross-site', { Origin: 'http://127.0.0.1:5173', 'Sec-Fetch-Site': 'cross-site' }],
    ['the same origin on any port', { Host: 'localhost:8080', Origin: 'http://localhost:8080' }],
    ['a same-origin page behind a TLS proxy', { Origin: 'https://localhost', 'Sec-Fetch-Site': 'same-origin' }],
    ['a client with neither header (curl)', {}],
  ])('passes %s', async (_name, headers) => {
    const res = await post(headers as Record<string, string>);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('cross-site GET /recap', () => {
  const get = (path: string, headers: Record<string, string> = {}) => request(createApp()).get(path).set(headers);

  it('403s a same-site request without an Origin (an image from another port)', async () => {
    expect((await get(RECAP, { 'Sec-Fetch-Site': 'same-site' })).status).toBe(403);
    expect(buildRecap).not.toHaveBeenCalled();
  });

  it.each([RECAP, `${RECAP}/`, RECAP.replace('recap', 'Recap')])('403s an <img>-style request to %s', async (path) => {
    const res = await get(path, { 'Sec-Fetch-Site': 'cross-site' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CROSS_SITE_FORBIDDEN');
    expect(buildRecap).not.toHaveBeenCalled();
  });

  it('403s a cross-site HEAD, which would run the same handler', async () => {
    const res = await request(createApp()).head(RECAP).set('Sec-Fetch-Site', 'cross-site');
    expect(res.status).toBe(403);
    expect(buildRecap).not.toHaveBeenCalled();
  });

  it.each([
    ['curl', {}],
    ['an allow-listed origin', { Origin: 'http://127.0.0.1:5173', 'Sec-Fetch-Site': 'cross-site' }],
    ['the app itself', { 'Sec-Fetch-Site': 'same-origin' }],
    ['a typed URL', { 'Sec-Fetch-Site': 'none' }],
  ])('serves %s', async (_name, headers) => {
    expect((await get(RECAP, headers as Record<string, string>)).status).toBe(200);
  });

  it('leaves cross-site reads that cost nothing alone', async () => {
    expect((await get('/', { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(200);
  });
});

describe('Host allow-list', () => {
  it.each(['localhost', 'localhost:5001', '127.0.0.1:5001', '[::1]:5001', 'LOCALHOST'])('serves Host %s', async (host) => {
    expect((await request(createApp()).get('/').set('Host', host)).status).toBe(200);
  });

  it.each(['evil.example', 'evil.example:5001', 'localhost.evil.example', 'evil.example@localhost', 'localhost/x'])(
    '421s Host %s',
    async (host) => {
      const res = await request(createApp()).get('/health').set('Host', host);
      expect(res.status).toBe(421);
      expect(res.body.error.code).toBe('HOST_NOT_ALLOWED');
    },
  );

  it('rejects a rebound page even though it is same-origin to the browser', async () => {
    const res = await post({ Host: 'evil.example', Origin: EVIL, 'Sec-Fetch-Site': 'same-origin' });
    expect(res.status).toBe(421);
  });
});

describe('env: TRUST_PROXY and ALLOWED_HOSTS', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const load = async (vars: Record<string, string>) => {
    vi.resetModules();
    Object.entries(vars).forEach(([k, v]) => vi.stubEnv(k, v));
    return (await import('../config/env.js')).env;
  };

  it.each([
    ['', 1], ['2', 2], ['0', 0], ['false', false], ['true', true], ['loopback', 'loopback'],
  ])('reads TRUST_PROXY=%s as %s, which Express accepts', async (raw, expected) => {
    const loaded = await load({ TRUST_PROXY: raw });
    expect(loaded.trustProxy).toBe(expected);
    expect(() => express().set('trust proxy', loaded.trustProxy)).not.toThrow();
  });

  it('allows loopback names and the CORS_ORIGINS hosts by default', async () => {
    const loaded = await load({ ALLOWED_HOSTS: '', CORS_ORIGINS: 'https://app.example:8443,null' });
    expect(loaded.allowedHosts).toEqual(['localhost', '127.0.0.1', '[::1]', 'app.example']);
  });

  it('adds ALLOWED_HOSTS to those, so health checks on loopback keep working', async () => {
    const loaded = await load({ ALLOWED_HOSTS: ' Stories.Example , nas.local:8080 ', CORS_ORIGINS: '' });
    expect(loaded.allowedHosts).toEqual(['localhost', '127.0.0.1', '[::1]', 'stories.example', 'nas.local']);
  });
});
