/**
 * Accounts at the HTTP layer: what each AUTH_MODE lets through, signup and login rules, the session
 * cookie, admin by role, and the per-account rate-limit keys. Accounts and sessions are mocked here;
 * __integration__/accounts.int.test.ts runs them against Postgres.
 */

import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool', () => ({ pool: { query: vi.fn() }, checkDatabase: vi.fn(), closePool: vi.fn() }));
vi.mock('../services/accounts', async (original) => ({
  ...(await original<typeof import('../services/accounts')>()),
  createAccount: vi.fn(),
  checkCredentials: vi.fn(),
}));
vi.mock('../services/sessions', () => ({
  SESSION_DAYS: 30, createSession: vi.fn(), resolveSession: vi.fn(), deleteSession: vi.fn(),
}));

import { createApp } from '../app';
import { env } from '../config/env';
import { pool } from '../db/pool';
import { adminAuth, ownerAuth } from '../middleware/adminAuth';
import { errorHandler } from '../middleware/errors';
import { createRateLimiter, loginKey, rateLimitKey } from '../middleware/rateLimits';
import { checkCredentials, createAccount } from '../services/accounts';
import { hashPassword, verifyPassword } from '../services/passwords';
import { redactPaths } from '../services/logger';
import { currentAccountId, LOCAL_ACCOUNT_ID, runAsAccount } from '../services/requestContext';
import { createSession, deleteSession, resolveSession } from '../services/sessions';

const TOKEN = 'a'.repeat(43);
const ACCOUNT = { accountId: '11111111-1111-4111-8111-111111111111', email: 'r@example.test', isAdmin: false };
const CREDENTIALS = { email: 'r@example.test', password: 'correct horse battery' };
const cookie = `sb_session=${TOKEN}`;

const accountsMode = () => {
  env.authMode = 'accounts';
};

beforeEach(() => {
  vi.mocked(resolveSession).mockImplementation(async (token) =>
    (token === TOKEN ? { account: ACCOUNT, renewed: false } : null));
  vi.mocked(createSession).mockResolvedValue(TOKEN);
});

afterEach(() => {
  env.authMode = 'local';
  env.signupEnabled = false;
  vi.resetAllMocks();
});

describe('local mode', () => {
  it('is the default, with signup off', () => {
    expect(env.authMode).toBe('local');
    expect(env.signupEnabled).toBe(false);
  });

  it('runs every request as the local admin account, without a session', async () => {
    const res = await request(createApp()).get('/api/auth/me');
    expect(res.body).toEqual({
      accountId: LOCAL_ACCOUNT_ID, email: 'local@localhost', isAdmin: true, authMode: 'local',
    });
    expect(resolveSession).not.toHaveBeenCalled();
  });

  it('offers no signup, whatever SIGNUP_ENABLED says', async () => {
    env.signupEnabled = true;
    const res = await request(createApp()).get('/api/auth/config');
    expect(res.body).toEqual({ authMode: 'local', signupEnabled: false });
  });

  it.each(['login', 'signup'])('has no %s', async (path) => {
    env.signupEnabled = true;
    const res = await request(createApp()).post(`/api/auth/${path}`).send(CREDENTIALS);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACCOUNTS_DISABLED');
  });
});

describe('accounts mode', () => {
  beforeEach(accountsMode);

  it.each([
    ['get', '/api/stories'], ['get', '/api/users'], ['post', '/api/chat'], ['get', '/api/jobs/x'],
    ['get', '/api/admin/stories'], ['get', '/api/auth/me'], ['get', '/api/nothing-here'],
  ] as const)('refuses %s %s without a session', async (method, path) => {
    const res = await request(createApp())[method](path);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('leaves /health open', async () => {
    expect((await request(createApp()).get('/health')).status).toBe(200);
  });

  it('accepts the session cookie among others, and not an unknown token', async () => {
    const known = await request(createApp()).get('/api/auth/me').set('Cookie', `theme=dark; ${cookie}`);
    expect(known.body).toEqual({ ...ACCOUNT, authMode: 'accounts' });
    const unknown = await request(createApp()).get('/api/auth/me').set('Cookie', `sb_session=${'b'.repeat(43)}`);
    expect(unknown.status).toBe(401);
  });

  it('sends the cookie again when the session was extended', async () => {
    vi.mocked(resolveSession).mockResolvedValue({ account: ACCOUNT, renewed: true });
    const res = await request(createApp()).get('/api/auth/me').set('Cookie', cookie);
    expect(res.headers['set-cookie'][0]).toContain('Max-Age=2592000');
  });

  it.each([true, false])('tells a signed-out client whether signup is open (%s)', async (open) => {
    env.signupEnabled = open;
    const res = await request(createApp()).get('/api/auth/config');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ authMode: 'accounts', signupEnabled: open });
  });

  it('refuses signup unless it is enabled', async () => {
    const res = await request(createApp()).post('/api/auth/signup').send(CREDENTIALS);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('SIGNUP_DISABLED');
    expect(createAccount).not.toHaveBeenCalled();
  });

  it.each([
    ['a short password', { ...CREDENTIALS, password: 'elevenchars' }],
    ['a huge password', { ...CREDENTIALS, password: 'x'.repeat(201) }],
    ['a bad email', { ...CREDENTIALS, email: 'not-an-email' }],
    ['an extra field', { ...CREDENTIALS, isAdmin: true }],
    ['nothing', {}],
  ])('refuses signup with %s', async (_name, body) => {
    env.signupEnabled = true;
    const res = await request(createApp()).post('/api/auth/signup').send(body);
    expect(res.status).toBe(400);
    expect(createAccount).not.toHaveBeenCalled();
  });

  it('signs a new account in, with the email lower-cased', async () => {
    env.signupEnabled = true;
    vi.mocked(createAccount).mockResolvedValue(ACCOUNT);
    const res = await request(createApp()).post('/api/auth/signup').send({ ...CREDENTIALS, email: ' R@Example.Test ' });
    expect(res.status).toBe(201);
    expect(createAccount).toHaveBeenCalledWith('r@example.test', CREDENTIALS.password);
    expect(res.headers['set-cookie'][0]).toContain(cookie);
  });

  it('logs in with an httpOnly, SameSite=Lax cookie that is Secure in production', async () => {
    vi.mocked(checkCredentials).mockResolvedValue(ACCOUNT);
    const res = await request(createApp()).post('/api/auth/login').send(CREDENTIALS);
    expect(res.status).toBe(200);
    const [set] = res.headers['set-cookie'];
    expect(set).toContain('HttpOnly');
    expect(set).toContain('SameSite=Lax');
    expect(set).not.toContain('Secure');

    env.cookieSecure = true;
    try {
      const secure = await request(createApp()).post('/api/auth/login').send(CREDENTIALS);
      expect(secure.headers['set-cookie'][0]).toContain('Secure');
    } finally {
      env.cookieSecure = false;
    }
  });

  it('gives one generic answer for a wrong login and sets no cookie', async () => {
    vi.mocked(checkCredentials).mockResolvedValue(null);
    const res = await request(createApp()).post('/api/auth/login').send(CREDENTIALS);
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe('Wrong email or password');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('deletes the session presented with a new login', async () => {
    vi.mocked(checkCredentials).mockResolvedValue(ACCOUNT);
    await request(createApp()).post('/api/auth/login').set('Cookie', cookie).send(CREDENTIALS);
    expect(deleteSession).toHaveBeenCalledWith(TOKEN);
  });

  it('keeps the old session when the login fails', async () => {
    vi.mocked(checkCredentials).mockResolvedValue(null);
    await request(createApp()).post('/api/auth/login').set('Cookie', cookie).send(CREDENTIALS);
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it('logs out by deleting the session and clearing the cookie', async () => {
    const res = await request(createApp()).post('/api/auth/logout').set('Cookie', cookie);
    expect(res.status).toBe(204);
    expect(deleteSession).toHaveBeenCalledWith(TOKEN);
    expect(res.headers['set-cookie'][0]).toContain('Expires=Thu, 01 Jan 1970');
  });

  it.each(['login', 'logout'])('refuses a cross-site %s', async (path) => {
    const res = await request(createApp()).post(`/api/auth/${path}`)
      .set('Origin', 'https://evil.example').set('Cookie', cookie).send(CREDENTIALS);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CROSS_SITE_FORBIDDEN');
    expect(checkCredentials).not.toHaveBeenCalled();
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it('allows credentials to the allow-listed origins only', async () => {
    const listed = await request(createApp()).options('/api/stories').set('Origin', 'http://localhost:5173');
    expect(listed.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(listed.headers['access-control-allow-credentials']).toBe('true');
    const other = await request(createApp()).options('/api/stories').set('Origin', 'https://evil.example');
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('admin routes by AUTH_MODE', () => {
  const app = (isAdmin: boolean) => {
    const a = express();
    a.get('/admin', (req, _res, next) => {
      req.account = { ...ACCOUNT, isAdmin };
      next();
    }, adminAuth, (_req, res) => res.sendStatus(200));
    a.use(errorHandler);
    return a;
  };

  it('needs an admin account in accounts mode, whatever ADMIN_TOKEN says', async () => {
    accountsMode();
    env.adminToken = 'secret';
    try {
      expect((await request(app(true)).get('/admin')).status).toBe(200);
      const res = await request(app(false)).get('/admin').set('Authorization', 'Bearer secret');
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    } finally {
      env.adminToken = undefined;
    }
  });

  it('lets any account through an owner route, and applies the token in local mode', async () => {
    const owner = express();
    owner.get('/x', (req, _res, next) => {
      if (req.query.signedIn) req.account = ACCOUNT;
      next();
    }, ownerAuth, (_req, res) => res.sendStatus(200));
    owner.use(errorHandler);

    accountsMode();
    expect((await request(owner).get('/x?signedIn=1')).status).toBe(200);
    expect((await request(owner).get('/x')).status).toBe(401);

    env.authMode = 'local';
    env.adminToken = 'secret';
    try {
      expect((await request(owner).get('/x?signedIn=1')).status).toBe(401);
      expect((await request(owner).get('/x').set('Authorization', 'Bearer secret')).status).toBe(200);
    } finally {
      env.adminToken = undefined;
    }
  });

  it('keeps the token rule in local mode', async () => {
    env.adminToken = 'secret';
    try {
      expect((await request(app(true)).get('/admin')).status).toBe(401);
      expect((await request(app(false)).get('/admin').set('Authorization', 'Bearer secret')).status).toBe(200);
    } finally {
      env.adminToken = undefined;
    }
  });
});

describe('rate-limit keys', () => {
  const req = (over: object) => ({ ip: '10.0.0.1', body: {}, ...over }) as unknown as express.Request;

  it('counts per account when signed in, else per address', () => {
    expect(rateLimitKey(req({ account: ACCOUNT }))).toBe('10.0.0.1');
    accountsMode();
    expect(rateLimitKey(req({ account: ACCOUNT }))).toBe(`acct:${ACCOUNT.accountId}`);
    expect(rateLimitKey(req({}))).toBe('10.0.0.1');
  });

  it('counts logins per address and email', () => {
    expect(loginKey(req({ body: { email: ' A@Example.Test ' } }))).toBe('10.0.0.1:a@example.test');
    expect(loginKey(req({ body: { email: 7 } }))).toBe('10.0.0.1:');
    expect(loginKey(req({ body: undefined }))).toBe('10.0.0.1:');
  });

  it('limits one account without touching another behind the same address', async () => {
    accountsMode();
    const a = express();
    a.get('/x', (r, _res, next) => {
      r.account = { ...ACCOUNT, accountId: String(r.query.who) };
      next();
    }, createRateLimiter({ windowMs: 60_000, max: 1 }), (_r, res) => res.sendStatus(200));
    expect((await request(a).get('/x?who=a')).status).toBe(200);
    expect((await request(a).get('/x?who=a')).status).toBe(429);
    expect((await request(a).get('/x?who=b')).status).toBe(200);
  });
});

describe('logs', () => {
  it('never carry a session token, in the request or the response', () => {
    const lines: string[] = [];
    const log = pino({ redact: { paths: redactPaths, censor: '[redacted]' } }, { write: (l: string) => lines.push(l) });
    log.info({ req: { headers: { cookie } }, res: { headers: { 'set-cookie': [`${cookie}; Path=/`] } } });
    expect(lines.join('')).not.toContain(TOKEN);
  });
});

describe('signup limiter', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('guards signup, and login keeps its own', async () => {
    const { authRoutes } = await import('../routes.js');
    const { loginLimiter, signupLimiter } = await import('../middleware/rateLimits.js');
    const handlers = (path: string) =>
      authRoutes.stack.find((l) => l.route?.path === path)?.route?.stack.map((h) => h.handle as unknown);
    expect(handlers('/signup')).toContain(signupLimiter);
    expect(handlers('/signup')).not.toContain(loginLimiter);
    expect(handlers('/login')).toContain(loginLimiter);
  });

  it('allows 5 an hour per address, whatever the email', async () => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'production');
    const { signupLimiter } = await import('../middleware/rateLimits.js');
    const a = express();
    a.post('/s', express.json(), signupLimiter, (_req, res) => { res.sendStatus(200); });
    for (let i = 0; i < 5; i += 1) {
      expect((await request(a).post('/s').send({ email: `u${i}@example.test` })).status).toBe(200);
    }
    const res = await request(a).post('/s').send({ email: 'new@example.test' });
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('SIGNUP_RATE_LIMITED');
    expect(Number(res.headers['ratelimit-reset'])).toBeGreaterThan(3000);
  });
});

describe('session cookie security setting', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const load = async (vars: Record<string, string>) => {
    vi.resetModules();
    // validateAtBoot exits without a database URL; nothing connects to this one.
    const base = { NODE_ENV: 'test', COOKIE_SECURE: '', DATABASE_URL: 'postgresql://unused:5433/unused' };
    for (const [name, value] of Object.entries({ ...base, ...vars })) {
      vi.stubEnv(name, value);
    }
    const { logger } = await import('../services/logger.js');
    const warn = vi.spyOn(logger, 'warn');
    const { env: loaded, validateAtBoot } = await import('../config/env.js');
    validateAtBoot();
    const warned = warn.mock.calls.some((c) => String(c[0]).includes('COOKIE_SECURE'));
    return { secure: loaded.cookieSecure, warned };
  };

  it('follows NODE_ENV unless COOKIE_SECURE says otherwise', async () => {
    expect((await load({})).secure).toBe(false);
    expect((await load({ NODE_ENV: 'production' })).secure).toBe(true);
    expect((await load({ NODE_ENV: 'production', COOKIE_SECURE: 'false' })).secure).toBe(false);
    expect((await load({ COOKIE_SECURE: 'true' })).secure).toBe(true);
  });

  it.each([
    ['accounts with Secure cookies and nothing suggesting HTTPS', { COOKIE_SECURE: 'true', TRUST_PROXY: '0' }, true],
    ['the default single proxy', { COOKIE_SECURE: 'true', TRUST_PROXY: '1' }, true],
    ['a TLS proxy in front of nginx', { COOKIE_SECURE: 'true', TRUST_PROXY: '2' }, false],
    ['an https origin', { COOKIE_SECURE: 'true', TRUST_PROXY: '0', CORS_ORIGINS: 'https://a.example' }, false],
    ['cookies that are not Secure', { COOKIE_SECURE: 'false', TRUST_PROXY: '0' }, false],
  ])('warns at boot for %s: %o', async (_name, vars, warns) => {
    expect((await load({ AUTH_MODE: 'accounts', CORS_ORIGINS: 'http://lan.example', ...vars })).warned).toBe(warns);
  });

  it('says nothing about cookies in local mode', async () => {
    expect((await load({ AUTH_MODE: 'local', COOKIE_SECURE: 'true', TRUST_PROXY: '0' })).warned).toBe(false);
  });
});

describe('request context', () => {
  it('falls back to the local account in local mode and to nobody in accounts mode', () => {
    expect(currentAccountId()).toBe(LOCAL_ACCOUNT_ID);
    accountsMode();
    expect(currentAccountId()).toBe('00000000-0000-0000-0000-000000000000');
    expect(runAsAccount('acc', () => currentAccountId())).toBe('acc');
  });
});

describe('passwords', () => {
  it('hashes with argon2id and verifies only the right password', async () => {
    const stored = await hashPassword(CREDENTIALS.password);
    expect(stored).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(stored, CREDENTIALS.password)).toBe(true);
    expect(await verifyPassword(stored, 'wrong horse battery')).toBe(false);
  });

  it.each([null, '!'])('never matches a stored value of %s', async (stored) => {
    expect(await verifyPassword(stored, '!')).toBe(false);
  });
});
