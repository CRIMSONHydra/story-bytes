/**
 * LLM usage accounting (M6). `recordUsage` is fire-and-forget — it must never block or fail an LLM
 * call, so errors are swallowed (logged at debug). `getUsageSummary` aggregates raw token counts and
 * applies pricing at read time.
 */

import { pool } from '../db/pool';
import { logger } from './logger';
import { contextAccountId } from './requestContext';
import { costFor, costForImage, isPriced } from './pricing';

export interface UsageRecord {
  context: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  storyId?: string;
}

/** Insert a usage row without awaiting it in the hot path (best-effort accounting). */
export const recordUsage = (u: UsageRecord): void => {
  pool
    .query(
      // The account asking, else the story's owner; NULL for system work.
      `INSERT INTO llm_usage (context, model, input_tokens, output_tokens, story_id, account_id)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6::uuid, (SELECT account_id FROM stories WHERE story_id = $5)))`,
      [u.context, u.model, u.inputTokens || 0, u.outputTokens || 0, u.storyId ?? null, contextAccountId()],
    )
    .catch((err) => logger.debug({ err }, 'recordUsage failed (non-fatal)'));
};

export interface UsageRow {
  model: string;
  context: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  priced: boolean;
  /** With `groupBy: 'account'`; null for system work. */
  accountId?: string | null;
  email?: string | null;
}

export interface UsageSummary {
  rows: UsageRow[];
  totalCostUsd: number;
  totalCalls: number;
}

const byModel = (where: string): string => `SELECT model, context, COUNT(*) AS calls,
        SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
 FROM llm_usage ${where} GROUP BY model, context ORDER BY model, context`;

const BY_ACCOUNT = `SELECT u.account_id, a.email, u.model, u.context, COUNT(*) AS calls,
        SUM(u.input_tokens) AS input_tokens, SUM(u.output_tokens) AS output_tokens
 FROM llm_usage u LEFT JOIN accounts a ON a.account_id = u.account_id
 GROUP BY u.account_id, a.email, u.model, u.context
 ORDER BY a.email NULLS LAST, u.model, u.context`;

/**
 * Aggregate usage by (model, context), pricing each group at read time: of everyone, per account
 * (`groupBy`), or of one account only (`accountId`).
 */
export const getUsageSummary = async (
  { groupBy, accountId }: { groupBy?: 'account'; accountId?: string } = {},
): Promise<UsageSummary> => {
  const [sql, params] = accountId ? [byModel('WHERE account_id = $1'), [accountId]]
    : [groupBy === 'account' ? BY_ACCOUNT : byModel(''), []];
  const { rows } = await pool.query<{
    model: string; context: string; calls: string;
    input_tokens: string; output_tokens: string;
    account_id?: string | null; email?: string | null;
  }>(sql, params);

  const summary: UsageRow[] = rows.map((r) => {
    const inputTokens = Number(r.input_tokens);
    const outputTokens = Number(r.output_tokens);
    const calls = Number(r.calls);
    // One row per API response; those that returned no image are not billed per image.
    const images = r.context === 'image-gen-failed' ? 0 : calls;
    const costUsd = costFor(r.model, inputTokens, outputTokens) + costForImage(r.model, images);
    return {
      model: r.model,
      context: r.context,
      calls,
      inputTokens,
      outputTokens,
      costUsd: Number(costUsd.toFixed(6)),
      priced: isPriced(r.model),
      ...(groupBy === 'account' ? { accountId: r.account_id ?? null, email: r.email ?? null } : {}),
    };
  });

  return {
    rows: summary,
    totalCostUsd: Number(summary.reduce((s, r) => s + r.costUsd, 0).toFixed(6)),
    totalCalls: summary.reduce((s, r) => s + r.calls, 0),
  };
};
