/**
 * Environment variable configuration and validation.
 * Uses Zod for schema validation and type safety.
 */

import { z } from 'zod';
import dotenv from 'dotenv';

import { logger } from '../services/logger';

// Load environment variables from .env file (check both CWD and parent for monorepo)
import { resolve } from 'path';
dotenv.config({ path: resolve(process.cwd(), '.env') });
dotenv.config({ path: resolve(process.cwd(), '..', '.env') });

/**
 * Environment variable schema definition.
 * Validates and coerces environment variables to their expected types.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(5001),
  HOST: z.string().optional(),
  CORS_ORIGINS: z.string().optional(),
  ALLOWED_HOSTS: z.string().optional(),
  TRUST_PROXY: z.string().optional(),
  LOG_LEVEL: z.string().optional(),
  DATABASE_URL: z.string().optional(),
  GOOGLE_SEARCH_API_KEY: z.string().optional(),
  GOOGLE_CX: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  ADMIN_TOKEN: z.string().optional(),
  // `accounts` adds login and private per-account libraries; `local` is the no-login single user.
  AUTH_MODE: z.enum(['local', 'accounts']).default('local'),
  SIGNUP_ENABLED: z.enum(['true', 'false', '']).optional(),
  // Unset: Secure in production. `false` for plain HTTP on a LAN.
  COOKIE_SECURE: z.enum(['true', 'false', '']).optional(),
  DATA_DIR: z.string().optional(),
  DB_USER: z.string().optional(),
  DB_PASSWORD: z.string().optional(),
  DB_HOST: z.string().optional(),
  DB_PORT: z.coerce.number().optional(),
  DB_NAME: z.string().optional(),
  AWS_BUCKET: z.string().optional(),
  AWS_REGION: z.string().optional(),
  AWS_ACCESS_KEY_ID: z.string().optional(),
  AWS_SECRET_ACCESS_KEY: z.string().optional(),
});

// Validate environment variables
const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  logger.fatal({ issues: parsed.error.format() }, 'Invalid environment variables');
  process.exit(1);
}

const { data } = parsed;

/**
 * Constructs DATABASE_URL from individual components if not provided directly.
 * Falls back to individual DB_* variables if DATABASE_URL is not set.
 */
const databaseUrl = data.DATABASE_URL ||
  (data.DB_USER && data.DB_HOST && data.DB_NAME
    ? `postgresql://${data.DB_USER}:${data.DB_PASSWORD || ''}@${data.DB_HOST}:${data.DB_PORT || 5433}/${data.DB_NAME}`
    : undefined);

/** The Vite dev server (the frontend calls the API cross-origin there) and a same-host web server. */
const DEFAULT_CORS_ORIGINS = 'http://localhost:5173,http://127.0.0.1:5173,http://localhost';

const list = (value: string) => value.split(',').map((item) => item.trim()).filter(Boolean);

const corsOrigins = list(data.CORS_ORIGINS || DEFAULT_CORS_ORIGINS).map((origin) => origin.replace(/\/+$/, ''));

/** The host name of a URL or a `host[:port]` entry, or nothing if it has none. */
const hostName = (value: string): string[] => {
  try {
    return [new URL(value.includes('://') ? value : `http://${value}`).hostname];
  } catch {
    return [];
  }
};

/** Loopback is always allowed (health checks use it), as are the hosts of the allowed origins. */
const allowedHosts = [...new Set([
  'localhost', '127.0.0.1', '[::1]',
  ...corsOrigins.filter((origin) => origin.includes('://')).flatMap(hostName),
  ...list(data.ALLOWED_HOSTS ?? '').flatMap(hostName),
])];

/** Express `trust proxy`: a hop count (default 1, the bundled nginx), true/false, or subnet names. */
const parseTrustProxy = (value: string): number | boolean | string => {
  if (value === 'true' || value === 'false') return value === 'true';
  return /^\d+$/.test(value) ? Number(value) : value;
};

/**
 * Validated and processed environment configuration.
 * Exported for use throughout the application.
 */
export const env = {
  ...data,
  nodeEnv: data.NODE_ENV,
  port: data.PORT,
  /** Loopback unless told otherwise: in local mode the API has no user authentication. */
  host: data.HOST || '127.0.0.1',
  corsOrigins,
  allowedHosts,
  trustProxy: parseTrustProxy(data.TRUST_PROXY?.trim() || '1'),
  databaseUrl: databaseUrl,
  googleSearchApiKey: data.GOOGLE_SEARCH_API_KEY,
  googleCx: data.GOOGLE_CX,
  geminiApiKey: data.GEMINI_API_KEY,
  adminToken: data.ADMIN_TOKEN,
  authMode: data.AUTH_MODE,
  signupEnabled: data.SIGNUP_ENABLED === 'true',
  cookieSecure: data.COOKIE_SECURE ? data.COOKIE_SECURE === 'true' : data.NODE_ENV === 'production',
  dataDir: data.DATA_DIR,
  awsBucket: data.AWS_BUCKET,
  awsRegion: data.AWS_REGION,
  s3Enabled: Boolean(data.AWS_BUCKET && data.AWS_REGION),
};

export type Env = typeof env;

/** The server speaks HTTP, so TLS shows only as an https origin or a proxy in front of nginx. */
const suggestsHttps = (): boolean =>
  env.corsOrigins.some((origin) => origin.startsWith('https://'))
  || (typeof env.trustProxy === 'number' ? env.trustProxy >= 2 : env.trustProxy !== false);

/**
 * Boot-time environment audit (M1). Fails fast on an unresolvable database URL (the one thing the API
 * genuinely can't run without) and warns loudly about degraded/insecure configuration — a missing
 * Gemini key (chat/RAG disabled) or an unset ADMIN_TOKEN (admin routes open). Call once from
 * `server.ts` so unit tests that build the app in isolation aren't forced through it.
 */
export const validateAtBoot = (): void => {
  if (!env.databaseUrl) {
    logger.fatal('No database configuration: set DATABASE_URL or DB_HOST/DB_USER/DB_NAME');
    process.exit(1);
  }
  if (!env.geminiApiKey) {
    logger.warn('GEMINI_API_KEY not set — chat, summaries, embeddings and graph extraction will fail');
  }
  if (env.authMode === 'accounts' && env.cookieSecure && !suggestsHttps()) {
    logger.warn('Session cookies are Secure but nothing here suggests HTTPS: over plain HTTP browsers drop '
      + 'them (except on localhost) and nobody can stay signed in. Serve HTTPS or set COOKIE_SECURE=false');
  }
  if (env.authMode === 'local' && !env.adminToken) {
    logger.warn('ADMIN_TOKEN not set — /api/admin/* routes are UNAUTHENTICATED (fine for local dev only)');
  }
};

