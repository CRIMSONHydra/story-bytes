/** Pure helpers behind the manual model trial script (no API calls). */

// Default model ids must not depend on the developer's shell or .env overrides.
vi.hoisted(() => {
  for (const name of ['GEMINI_MAIN_MODEL', 'GEMINI_LITE_MODEL', 'GEMINI_IMAGE_MODEL']) delete process.env[name];
});
vi.mock('dotenv', () => ({ default: { config: () => ({ parsed: {} }) } }));

import { describe, expect, it, vi } from 'vitest';

import {
  Budget, BudgetExceededError, estimateCost, estimateTokens, median, parseJsonObject, parseVerdicts,
  rankExcerpts, shuffle, summarize, toExcerpts, type CallResult,
} from '../scripts/trial/helpers';

const result = (over: Partial<CallResult>): CallResult => ({
  candidate: 'm', workload: 'recall', item: 'i', ok: true, output: '{}', validJson: true,
  latencyMs: 100, inputTokens: 10, outputTokens: 5, costUsd: 0.01, ...over,
});

describe('budget estimator', () => {
  it('uses the pricing table for known models and a pessimistic rate otherwise', () => {
    expect(estimateCost('gemini-3.8-flash', 1_000_000, 1_000_000)).toBeCloseTo(4.5, 6);
    expect(estimateCost('gemini-4-unknown', 1_000_000, 1_000_000)).toBeCloseTo(30, 6);
  });

  it('estimates tokens rounding up', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(2);
  });

  it('counts outstanding reservations against the cap', () => {
    const budget = new Budget(1);
    budget.reserve(0.6);
    expect(() => budget.reserve(0.5)).toThrow(BudgetExceededError);
  });

  it('releases a reservation on settle, once', () => {
    const budget = new Budget(1);
    const settle = budget.reserve(0.9);
    settle(0.1);
    settle(0.1);
    expect(budget.spent).toBeCloseTo(0.1, 6);
    expect(() => budget.reserve(0.9)).not.toThrow();
  });
});

describe('parsing', () => {
  it('accepts fenced objects and rejects arrays, prose and empty text', () => {
    expect(parseJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonObject('[1]')).toBeNull();
    expect(parseJsonObject('hello')).toBeNull();
    expect(parseJsonObject('')).toBeNull();
  });

  it('keeps only well-formed verdicts', () => {
    const text = JSON.stringify({ results: [
      { label: 'R1', score: 4, leak: true, reason: 'x' },
      { label: 'R2', score: 9 },
      { score: 3 },
      null,
      { label: 'R4', score: 5 },
      { label: 'R5', score: 5, leak: 'true' },
      { label: 'R6', score: 2, leak: false },
    ] });
    expect(parseVerdicts(text)).toEqual([
      { label: 'R1', score: 4, leak: true, reason: 'x' },
      { label: 'R6', score: 2, leak: false, reason: '' },
    ]);
    expect(parseVerdicts('nope')).toEqual([]);
  });
});

describe('scoring aggregation', () => {
  it('computes medians for odd, even and empty inputs', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it('counts failures against validity and excludes them from latency', () => {
    const summary = summarize([
      result({ score: 5 }),
      result({ score: 3, leak: true, latencyMs: 300 }),
      result({ ok: false, validJson: false, latencyMs: 9999, costUsd: 0 }),
    ]);
    expect(summary).toMatchObject({
      calls: 3, failed: 1, meanScore: 4, judged: 2, leaks: 1, p50LatencyMs: 200, guardAccuracy: null,
    });
    expect(summary.validJsonRate).toBeCloseTo(2 / 3, 6);
    expect(summary.costUsd).toBeCloseTo(0.02, 6);
  });

  it('computes guard accuracy over all guard calls', () => {
    const summary = summarize([
      result({ workload: 'guard', guardCorrect: true }),
      result({ workload: 'guard', guardCorrect: false }),
    ]);
    expect(summary.guardAccuracy).toBe(0.5);
  });

  it('handles an empty slice', () => {
    expect(summarize([])).toMatchObject({ calls: 0, validJsonRate: null, meanScore: null });
  });

  it('shuffles without losing or mutating items', () => {
    const items = [1, 2, 3];
    expect(shuffle(items, () => 0).sort()).toEqual([1, 2, 3]);
    expect(items).toEqual([1, 2, 3]);
  });
});

describe('excerpt retrieval', () => {
  const chapter = { chapterOrder: 5, title: 'P', text: 'alpha one\nbeta two\ngamma three' };

  it('splits on paragraphs within the size', () => {
    expect(toExcerpts([chapter], 12).map((e) => e.text)).toEqual(['alpha one', 'beta two', 'gamma three']);
    expect(toExcerpts([chapter])).toHaveLength(1);
  });

  it('ranks by distinct keyword coverage and drops non-matches', () => {
    const excerpts = toExcerpts([chapter], 12);
    expect(rankExcerpts(excerpts, ['gamma', 'three', 'alpha']).map((e) => e.text))
      .toEqual(['gamma three', 'alpha one']);
    expect(rankExcerpts(excerpts, ['zeta'])).toEqual([]);
  });
});
