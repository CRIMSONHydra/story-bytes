/**
 * Private libraries. Every route parameter that names something belonging to a story is checked
 * against the caller's account; another account's id gets the same 404 as one that does not exist.
 * Ids that arrive in a query or body go through `assertStoryAccess`.
 */

import type { Request, Router } from 'express';

import { env } from '../config/env';
import { pool } from '../db/pool';
import { isScoping } from '../services/libraryScope';
import { currentAccountId } from '../services/requestContext';
import { invalidId, notFound } from './errors';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Owned {
  label: string;
  /** Finds a row when $1 (the id) belongs to account $2. */
  sql: string;
  /** Job ids are text. */
  anyId?: boolean;
  /** An administrator may act on another account's. Only for actions that reveal nothing. */
  adminToo?: boolean;
}

const inStory = (label: string, from: string, id: string): Owned => ({
  label,
  sql: `SELECT 1 FROM ${from} JOIN stories s ON s.story_id = t.story_id WHERE ${id} = $1 AND s.account_id = $2`,
});

const STORY: Owned = { label: 'Story', sql: 'SELECT 1 FROM stories WHERE story_id = $1 AND account_id = $2' };

export const OWNED_PARAMS: Record<string, Owned> = {
  storyId: STORY,
  chapterId: inStory('Chapter', 'chapters t', 't.chapter_id'),
  entityId: inStory('Entity', 'kg_entities t', 't.entity_id'),
  assetId: inStory('Asset', 'assets t', 't.asset_id'),
  imageId: inStory('Generated image',
    'generated_images g JOIN kg_entities t ON t.entity_id = g.entity_id', 'g.image_id'),
  submissionId: inStory('Submission', 'theory_submissions t', 't.submission_id'),
  jobId: { label: 'Job', sql: 'SELECT 1 FROM ingest_jobs WHERE job_id = $1 AND account_id = $2', anyId: true },
  cancelJobId: {
    label: 'Job', sql: 'SELECT 1 FROM ingest_jobs WHERE job_id = $1 AND account_id = $2', anyId: true,
    adminToo: true,
  },
};

const actsAsAdmin = (req: Request, owned: Owned): boolean =>
  Boolean(owned.adminToo) && env.authMode === 'accounts' && req.account?.isAdmin === true;

const assertOwned = async (owned: Owned, id: string): Promise<void> => {
  if (!isScoping()) return;
  if (!owned.anyId && !UUID_RE.test(id)) throw invalidId();
  const { rows } = await pool.query(owned.sql, [id, currentAccountId()]);
  if (rows.length === 0) throw notFound(`${owned.label} not found`);
};

/** 404 unless the story is in the caller's library. */
export const assertStoryAccess = (storyId: string): Promise<void> => assertOwned(STORY, storyId);

/** Guard every owned parameter of the router's routes, including routes added later. */
export const registerStoryAccess = (router: Router): void => {
  for (const [name, owned] of Object.entries(OWNED_PARAMS)) {
    router.param(name, (req, _res, next, value: string) => {
      if (actsAsAdmin(req, owned)) next();
      else assertOwned(owned, value).then(() => next(), next);
    });
  }
};
