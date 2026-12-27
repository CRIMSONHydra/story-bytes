/**
 * Task 16 hardening: body limits, CORS allow-list, proxy trust, bind host and the LLM limiter.
 */

import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool', () => ({ pool: { query: vi.fn() }, checkDatabase: vi.fn(), closePool: vi.fn() }));

import { createApp } from '../app';
import { adminAuth } from '../middleware/adminAuth';
import { errorHandler } from '../middleware/errors';
import { chatLimiter, llmLimiter } from '../middleware/rateLimits';
import router from '../routes';

const SID = '123e4567-e89b-12d3-a456-426614174000';
const THEORIES = `/api/stories/${SID}/theories`;

describe('JSON body limit', () => {
  const post = (body: string) =>
    request(createApp()).post(THEORIES).set('Content-Type', 'application/json').send(body);

  it('lets a 600k-character body through to schema validation (400, not 413)', async () => {
    const res = await post(JSON.stringify({ text: 'x'.repeat(600_000) }));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('accepts a body above the old 100 KB default in multibyte characters', async () => {
    // 500,001 three-byte characters: about 1.5 MB on the wire, one over the schema maximum.
    const res = await post(JSON.stringify({ text: '語'.repeat(500_001) }));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('413s a body over 4 MB with the error envelope', async () => {
    const res = await post(JSON.stringify({ text: 'x'.repeat(4 * 1024 * 1024 + 1) }));
    expect(res.status).toBe(413);
    expect(res.body.error).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    expect(res.body.error.requestId).toBeDefined();
  });

  it('400s malformed JSON without echoing it back', async () => {
    const res = await post('{"text": "secret-value');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
    expect(JSON.stringify(res.body)).not.toContain('secret-value');
  });
});

describe('other body-parser failures', () => {
  it('keeps their 4xx status with a stable code and no body echo', async () => {
    const res = await request(createApp())
      .post(THEORIES)
      .set('Content-Type', 'application/json; charset=latin9')
      .send('{"text":"secret-value"}');
    expect(res.status).toBe(415);
    expect(res.body.error.code).toBe('CHARSET_UNSUPPORTED');
    expect(JSON.stringify(res.body)).not.toContain('secret-value');
  });

  it('handles a corrupt compressed body, which carries no type', async () => {
    const res = await request(createApp())
      .post(THEORIES)
      .set({ 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' })
      .send('not gzip');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_BODY');
  });

  it('does not take the status of an unrelated error, such as an SDK 429', async () => {
    const app = express();
    app.get('/x', () => { throw Object.assign(new Error('quota'), { status: 429 }); });
    app.use(errorHandler);
    expect((await request(app).get('/x')).status).toBe(500);
  });
});

describe('CORS allow-list', () => {
  const get = (origin?: string) => {
    const req = request(createApp()).get('/');
    return origin ? req.set('Origin', origin) : req;
  };

  it.each(['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost'])('allows %s by default', async (origin) => {
    const res = await get(origin);
    expect(res.headers['access-control-allow-origin']).toBe(origin);
  });

  it.each(['http://evil.example', 'http://localhost.evil.example', 'http://localhost:9999', 'null'])(
    'sends no ACAO header to %s',
    async (origin) => {
      const res = await get(origin);
      expect(res.status).toBe(200);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    },
  );

  it('does not approve a preflight from a disallowed origin', async () => {
    const res = await request(createApp())
      .options('/api/chat')
      .set('Origin', 'http://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('serves a request with no Origin header', async () => {
    const res = await get();
    expect(res.status).toBe(200);
  });
});

describe('proxy trust', () => {
  it('trusts exactly one hop, so a client-supplied X-Forwarded-For entry is ignored', async () => {
    const app = createApp();
    expect(app.get('trust proxy')).toBe(1);
    const probe = express();
    probe.set('trust proxy', app.get('trust proxy'));
    probe.get('/ip', (req, res) => { res.json({ ip: req.ip }); });
    const res = await request(probe).get('/ip').set('X-Forwarded-For', '6.6.6.6, 203.0.113.7');
    expect(res.body.ip).toBe('203.0.113.7');
  });
});

describe('env: HOST and CORS_ORIGINS', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const load = async (vars: Record<string, string>) => {
    vi.resetModules();
    Object.entries(vars).forEach(([k, v]) => vi.stubEnv(k, v));
    return (await import('../config/env.js')).env;
  };

  it('binds loopback and allows the local origins by default', async () => {
    const loaded = await load({ HOST: '', CORS_ORIGINS: '' });
    expect(loaded.host).toBe('127.0.0.1');
    expect(loaded.corsOrigins).toEqual(['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost']);
  });

  it('takes HOST and a comma list of origins, trimming spaces, blanks and trailing slashes', async () => {
    const loaded = await load({ HOST: '0.0.0.0', CORS_ORIGINS: ' https://a.example/ , ,https://b.example:8443' });
    expect(loaded.host).toBe('0.0.0.0');
    expect(loaded.corsOrigins).toEqual(['https://a.example', 'https://b.example:8443']);
  });
});

describe('LLM limiter', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  /** The middleware mounted on one router path + method. */
  const chain = (method: string, path: string) => {
    const layer = router.stack.find(
      (l) => l.route?.path === path && (l.route as unknown as { methods: Record<string, boolean> }).methods[method],
    );
    return layer?.route?.stack.map((s) => s.handle as unknown) ?? [];
  };

  it.each([
    ['post', '/stories/:storyId/summarize'],
    ['get', '/stories/:storyId/recap'],
    ['post', '/stories/:storyId/theories'],
    ['post', '/stories/:storyId/chapters/estimate'],
    ['post', '/stories/:storyId/chapters'],
  ])('guards %s %s', (method, path) => {
    expect(chain(method, path)).toContain(llmLimiter);
  });

  it('runs after adminAuth on append, so rejected callers cannot spend the budget', () => {
    expect(chain('post', '/stories/:storyId/chapters').slice(0, 2)).toEqual([adminAuth, llmLimiter]);
  });

  it('leaves chat on its own limiter and theory reads unlimited', () => {
    expect(chain('post', '/chat')).toContain(chatLimiter);
    expect(chain('post', '/chat')).not.toContain(llmLimiter);
    expect(chain('get', '/stories/:storyId/theories')).not.toContain(llmLimiter);
  });

  it('allows 30 requests an hour per IP across its routes, then 429s', async () => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'production');
    const { llmLimiter: live } = await import('../middleware/rateLimits.js');
    const app = express();
    app.get('/a', live, (_req, res) => { res.json({}); });
    app.get('/b', live, (_req, res) => { res.json({}); });
    for (let i = 0; i < 30; i += 1) {
      expect((await request(app).get(i % 2 ? '/a' : '/b')).status).toBe(200);
    }
    const res = await request(app).get('/a');
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('LLM_RATE_LIMITED');
    expect(Number(res.headers['ratelimit-reset'] ?? res.headers['retry-after'])).toBeGreaterThan(3000);
  });
});
