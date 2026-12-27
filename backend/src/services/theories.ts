/**
 * Theory submissions (M19) — bookkeeping for pasted fan theories going through the async classify
 * pipeline. The pipeline (Python) advances status → active/completed/failed; this reads it back.
 */

import { pool } from '../db/pool';
import { currentAccountId } from './requestContext';

export interface TheorySubmission {
  submissionId: string;
  status: 'queued' | 'active' | 'completed' | 'failed';
  chunksKept: number | null;
  error: string | null;
  createdAt: string;
}

interface Row {
  submission_id: string;
  status: TheorySubmission['status'];
  chunks_kept: number | null;
  error: string | null;
  created_at: Date;
}

const map = (r: Row): TheorySubmission => ({
  submissionId: r.submission_id, status: r.status, chunksKept: r.chunks_kept,
  error: r.error, createdAt: r.created_at.toISOString(),
});

const COLS = 'submission_id, status, chunks_kept, error, created_at';

/**
 * Null if the story is no longer the caller's. The story is locked first, so a claim-local running now
 * finishes before ownership is checked, and one starting now waits for this submission.
 */
export const createSubmission = async (
  storyId: string, userId?: string, sourceUrl?: string,
): Promise<string | null> => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const owned = await client.query(
      'SELECT 1 FROM stories WHERE story_id = $1 AND account_id = $2 FOR SHARE', [storyId, currentAccountId()],
    );
    const { rows } = owned.rowCount
      ? await client.query<{ submission_id: string }>(
        `INSERT INTO theory_submissions (story_id, user_id, source_url, status)
         VALUES ($1, $2, $3, 'queued') RETURNING submission_id`,
        [storyId, userId ?? null, sourceUrl ?? null],
      )
      : { rows: [] };
    await client.query('COMMIT');
    return rows[0]?.submission_id ?? null;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

/** Force a submission to 'failed' — a fallback for when the Python pipeline never reaches terminal. */
export const failSubmission = async (submissionId: string, error: string): Promise<void> => {
  await pool.query(
    `UPDATE theory_submissions SET status = 'failed', error = $2, updated_at = NOW()
     WHERE submission_id = $1 AND status IN ('queued', 'active')`,
    [submissionId, error.slice(0, 500)],
  );
};

export const getSubmission = async (submissionId: string): Promise<TheorySubmission | null> => {
  const { rows } = await pool.query<Row>(`SELECT ${COLS} FROM theory_submissions WHERE submission_id = $1`, [submissionId]);
  return rows[0] ? map(rows[0]) : null;
};

export const listSubmissions = async (storyId: string, limit = 20): Promise<TheorySubmission[]> => {
  const { rows } = await pool.query<Row>(
    `SELECT ${COLS} FROM theory_submissions WHERE story_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [storyId, limit],
  );
  return rows.map(map);
};
