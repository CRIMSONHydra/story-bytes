/**
 * The ownership guard: every route parameter is covered, it answers 404 for what the account does not
 * own, and it costs nothing when the database holds one library.
 */

import express, { Router } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool', () => ({ pool: { query: vi.fn() }, checkDatabase: vi.fn(), closePool: vi.fn() }));

import { env } from '../config/env';
import { pool } from '../db/pool';
import { errorHandler } from '../middleware/errors';
import { OWNED_PARAMS, registerStoryAccess } from '../middleware/storyAccess';
import { detectForeignAccounts, isScoping } from '../services/libraryScope';
import { runAsAccount } from '../services/requestContext';
import routes from '../routes';

const ID = '22222222-2222-4222-8222-222222222222';
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const query = vi.mocked(pool.query) as unknown as ReturnType<typeof vi.fn>;

const app = () => {
  const router = Router();
  registerStoryAccess(router);
  for (const name of Object.keys(OWNED_PARAMS)) {
    router.get(`/${name}/:${name}`, (_req, res) => res.sendStatus(200));
  }
  const a = express();
  a.use((_req, _res, next) => runAsAccount(ACCOUNT, () => next()));
  a.use(router);
  a.use(errorHandler);
  return a;
};

afterEach(async () => {
  env.authMode = 'local';
  query.mockResolvedValue({ rows: [] });
  await detectForeignAccounts();
  query.mockReset();
});

describe('route coverage', () => {
  it('guards every parameter of every API route', () => {
    // `userId` profiles are filtered in services/users; `traceId` in services/db (getRagTrace).
    const elsewhere = ['userId', 'traceId'];
    const paths = routes.stack.flatMap((layer) => (layer.route ? [String(layer.route.path)] : []));
    const params = paths.flatMap((path) => [...path.matchAll(/:(\w+)/g)].map((m) => m[1]));
    expect(params.length).toBeGreaterThan(20);
    const unguarded = [...new Set(params)].filter((p) => !(p in OWNED_PARAMS) && !elsewhere.includes(p));
    expect(unguarded).toEqual([]);
  });
});

describe.each(Object.keys(OWNED_PARAMS))(':%s', (name) => {
  it('passes the owner and 404s anyone else', async () => {
    env.authMode = 'accounts';
    query.mockResolvedValueOnce({ rows: [{}] }).mockResolvedValueOnce({ rows: [] });
    expect((await request(app()).get(`/${name}/${ID}`)).status).toBe(200);
    const res = await request(app()).get(`/${name}/${ID}`);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(query.mock.calls[0][1]).toEqual([ID, ACCOUNT]);
  });
});

describe('when to check', () => {
  it('asks nothing while there is one library', async () => {
    expect((await request(app()).get(`/storyId/${ID}`)).status).toBe(200);
    expect(query).not.toHaveBeenCalled();
  });

  it('keeps checking in local mode once other accounts exist', async () => {
    query.mockResolvedValueOnce({ rows: [{}] });
    await detectForeignAccounts();
    query.mockResolvedValueOnce({ rows: [] });
    expect((await request(app()).get(`/storyId/${ID}`)).status).toBe(404);
  });

  it('assumes other accounts exist if it cannot find out', async () => {
    query.mockRejectedValueOnce(new Error('down'));
    await detectForeignAccounts();
    expect(isScoping()).toBe(true);
  });

  it('rejects a malformed id before querying, except a job id', async () => {
    env.authMode = 'accounts';
    const bad = await request(app()).get('/storyId/nope');
    expect(bad.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
    query.mockResolvedValueOnce({ rows: [] });
    expect((await request(app()).get('/jobId/nope')).status).toBe(404);
  });
});
