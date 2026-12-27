/** Pure helpers for the manual model trial: budgeting, parsing, aggregation and retrieval. */

import { costFor, isPriced } from '../../services/pricing';

/** Assumed $/1M for models absent from the pricing table (deliberately pessimistic). */
export const UNKNOWN_RATE = { input: 5, output: 25 };

export const estimateCost = (model: string, inputTokens: number, outputTokens: number): number =>
  isPriced(model)
    ? costFor(model, inputTokens, outputTokens)
    : (inputTokens * UNKNOWN_RATE.input + outputTokens * UNKNOWN_RATE.output) / 1_000_000;

/** Rough pre-call token estimate, rounded up. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 3);

export class BudgetExceededError extends Error {}

/**
 * Tracks estimated spend against a hard cap. A call reserves its worst case before it is made and
 * settles to the actual cost afterwards, so concurrent calls cannot jointly overshoot.
 */
export class Budget {
  private spentUsd = 0;
  private reservedUsd = 0;

  constructor(private readonly capUsd: number) {}

  get spent(): number {
    return this.spentUsd;
  }

  /** `headroomUsd` is held back for later stages (judge, images). */
  reserve(worstCaseUsd: number, headroomUsd = 0): (actualUsd: number) => void {
    if (this.spentUsd + this.reservedUsd + worstCaseUsd > this.capUsd - headroomUsd) {
      throw new BudgetExceededError(`budget cap $${this.capUsd} would be exceeded`);
    }
    this.reservedUsd += worstCaseUsd;
    let settled = false;
    return (actualUsd: number) => {
      if (settled) return;
      settled = true;
      this.reservedUsd -= worstCaseUsd;
      this.spentUsd += actualUsd;
    };
  }
}

/** Parse a JSON object, tolerating ``` fences (as production does). Null if not an object. */
export const parseJsonObject = (text: string): Record<string, unknown> | null => {
  const t = text.trim().replace(/^```[a-z]*\n?/i, '').replace(/```$/, '').trim();
  try {
    const value: unknown = JSON.parse(t);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

export const median = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

export const mean = (values: number[]): number | null =>
  values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;

export interface CallResult {
  candidate: string;
  workload: string;
  item: string;
  ok: boolean;
  error?: string;
  output: string;
  validJson: boolean;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  finishReason?: string;
  thinking?: string;
  score?: number;
  leak?: boolean;
  judgeReason?: string;
  guardCorrect?: boolean;
}

export interface Summary {
  calls: number;
  failed: number;
  validJsonRate: number | null;
  meanScore: number | null;
  judged: number;
  leaks: number;
  guardAccuracy: number | null;
  p50LatencyMs: number | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/** Aggregate one candidate/workload slice. Failed calls count against JSON and guard accuracy. */
export const summarize = (results: CallResult[]): Summary => {
  const ok = results.filter((r) => r.ok);
  const scores = results.flatMap((r) => (r.score === undefined ? [] : [r.score]));
  const guarded = results.filter((r) => r.workload === 'guard');
  const sum = (pick: (r: CallResult) => number) => results.reduce((s, r) => s + pick(r), 0);
  return {
    calls: results.length,
    failed: results.length - ok.length,
    validJsonRate: results.length ? results.filter((r) => r.validJson).length / results.length : null,
    meanScore: mean(scores),
    judged: scores.length,
    leaks: results.filter((r) => r.leak === true).length,
    guardAccuracy: guarded.length
      ? guarded.filter((r) => r.guardCorrect === true).length / guarded.length
      : null,
    p50LatencyMs: median(ok.map((r) => r.latencyMs)),
    inputTokens: sum((r) => r.inputTokens),
    outputTokens: sum((r) => r.outputTokens),
    costUsd: sum((r) => r.costUsd),
  };
};

export const shuffle = <T>(items: T[], random: () => number = Math.random): T[] => {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

export interface Verdict {
  label: string;
  score: number;
  leak: boolean;
  reason: string;
}

/** Validate the judge's JSON; entries without a label, a 1-5 score or a boolean leak are dropped. */
export const parseVerdicts = (text: string): Verdict[] => {
  const list = parseJsonObject(text)?.results;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { label, score, leak, reason } = entry as Record<string, unknown>;
    if (typeof label !== 'string' || typeof score !== 'number' || score < 1 || score > 5) return [];
    if (typeof leak !== 'boolean') return [];
    return [{ label, score, leak, reason: typeof reason === 'string' ? reason : '' }];
  });
};

export interface Passage {
  chapterOrder: number;
  title: string;
  text: string;
}

/** Split chapters into sentence-aligned excerpts of at most about `size` characters. */
export const toExcerpts = (chapters: Passage[], size = 1500): Passage[] =>
  chapters.flatMap((chapter) => {
    const pieces: string[] = [];
    let current = '';
    // Sentence or line boundaries: some ingested chapters are one long line.
    for (const paragraph of chapter.text.split(/(?<=[.!?”])\s+|\n+/)) {
      if (current && current.length + paragraph.length > size) {
        pieces.push(current);
        current = '';
      }
      current = current ? `${current}\n${paragraph}` : paragraph;
    }
    if (current) pieces.push(current);
    return pieces.map((text) => ({ ...chapter, text }));
  });

/** Keyword retrieval: excerpts matching the most distinct keywords (then most hits) come first. */
export const rankExcerpts = (excerpts: Passage[], keywords: string[], limit = 5): Passage[] => {
  const scored = excerpts.map((excerpt) => {
    const haystack = excerpt.text.toLowerCase();
    const counts = keywords.map((k) => haystack.split(k.toLowerCase()).length - 1);
    return { excerpt, score: counts.filter((c) => c > 0).length * 100 + counts.reduce((a, b) => a + b, 0) };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.excerpt);
};
