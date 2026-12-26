/**
 * Usage/cost tests (M6): read-time pricing math + the aggregated /api/admin/usage report.
 */

// Default model ids must not depend on the developer's shell or .env overrides.
vi.hoisted(() => {
  for (const name of ['GEMINI_MAIN_MODEL', 'GEMINI_LITE_MODEL', 'GEMINI_IMAGE_MODEL']) delete process.env[name];
});
vi.mock('dotenv', () => ({ default: { config: () => ({ parsed: {} }) } }));

import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool', () => ({ pool: { query: vi.fn() }, checkDatabase: vi.fn(), closePool: vi.fn() }));

import { pool } from '../db/pool';
import { costFor, costForImage, isPriced, PRICING_VERIFIED_ON } from '../services/pricing';
import { IMAGE_GEN_MODEL, LITE_MODEL, MAIN_MODEL } from '../config/models';
import { getUsageSummary } from '../services/usage';
import { createApp } from '../app';

const mockQuery = vi.mocked(pool.query);

describe('pricing', () => {
  it('prices flash-lite input+output per 1M tokens', () => {
    // 1M input @ $0.10 + 1M output @ $0.40 = $0.50
    expect(costFor('gemini-flash-lite-latest', 1_000_000, 1_000_000)).toBeCloseTo(0.5, 6);
  });

  it('prices embeddings on input only', () => {
    expect(costFor('gemini-embedding-2', 1_000_000, 0)).toBeCloseTo(0.2, 6);
  });

  it('returns 0 and flags unmodeled models', () => {
    expect(costFor('some-future-model', 1_000_000, 0)).toBe(0);
    expect(isPriced('some-future-model')).toBe(false);
    expect(isPriced('gemini-embedding-2')).toBe(true);
  });
});

describe('current model pricing', () => {
  it('prices every default model', () => {
    for (const model of ['gemini-3.8-flash', 'gemini-3.5-flash-lite', MAIN_MODEL, LITE_MODEL, IMAGE_GEN_MODEL]) {
      expect(isPriced(model)).toBe(true);
    }
  });

  it('applies the 3.x token rates', () => {
    expect(costFor('gemini-3.5-flash-lite', 1e6, 1e6)).toBeCloseTo(0.3 + 2.5, 6);
    expect(costFor('gemini-3.8-flash', 1e6, 1e6)).toBeCloseTo(0.75 + 3.75, 6);
  });

  it('prices image models per output image', () => {
    expect(costForImage(IMAGE_GEN_MODEL, 1)).toBeCloseTo(0.039, 6);
    expect(costForImage('gemini-3.1-flash-image', 2)).toBeCloseTo(0.078, 6);
    expect(costForImage(IMAGE_GEN_MODEL, 0)).toBe(0);
    expect(costForImage('gemini-3.8-flash', 3)).toBe(0);
    expect(costForImage('some-future-model', 3)).toBe(0);
  });

  it('dates the rates', () => {
    expect(PRICING_VERIFIED_ON).toBe('2026-12-26');
  });
});

describe('getUsageSummary', () => {
  afterEach(() => vi.restoreAllMocks());

  it('aggregates rows and totals cost at read time', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        { model: 'gemini-flash-lite-latest', context: 'chat:recall', calls: '2', input_tokens: '1000000', output_tokens: '1000000' },
        { model: 'gemini-embedding-2', context: 'embedding-query', calls: '5', input_tokens: '1000000', output_tokens: '0' },
      ],
    } as never);
    const summary = await getUsageSummary();
    expect(summary.totalCalls).toBe(7);
    expect(summary.totalCostUsd).toBeCloseTo(0.7, 6); // 0.5 + 0.2
    expect(summary.rows[0]).toMatchObject({ model: 'gemini-flash-lite-latest', priced: true });
  });
});

describe('getUsageSummary failed image attempts', () => {
  it('counts the calls but adds no per-image price', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce({
      rows: [{ model: 'gemini-nano-banana-3', context: 'image-gen-failed', calls: '3', input_tokens: '30', output_tokens: '0' }],
    } as never);
    const summary = await getUsageSummary();
    expect(summary).toMatchObject({ totalCalls: 3, totalCostUsd: 0 });
  });
});

describe('getUsageSummary image rows', () => {
  it('adds the per-image price for each recorded generation', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ model: 'gemini-nano-banana-3', context: 'image-gen', calls: '3', input_tokens: '30', output_tokens: '3000' }],
    } as never);
    const summary = await getUsageSummary();
    expect(summary.totalCostUsd).toBeCloseTo(0.117, 6);
    expect(summary.rows[0].priced).toBe(true);
  });
});

describe('GET /api/admin/usage', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns the usage report', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] } as never);
    const res = await request(createApp()).get('/api/admin/usage');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ rows: [], totalCostUsd: 0, totalCalls: 0 });
  });
});
