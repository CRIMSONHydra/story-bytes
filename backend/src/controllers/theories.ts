/**
 * Theory submission endpoints (M19). Paste a fan theory → staged, classified async, spoiler-scoped.
 * POST returns 202 + submissionId; the client polls GET /api/theories/:submissionId.
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { mkdir, writeFile } from 'fs/promises';
import { resolve } from 'path';

import { unlink } from 'fs/promises';

import { isAdmin } from '../middleware/adminAuth';
import { asyncHandler, fromZod, invalidId, notFound } from '../middleware/errors';
import { publicMessage } from '../services/pythonRunner';
import { getProjectRoot } from '../services/paths';
import { enqueueTheory } from '../jobs/queue';
import { createSubmission, getSubmission, listSubmissions, failSubmission } from '../services/theories';
import { DEFAULT_USER_ID } from '../services/spoilerScope';

const uuidSchema = z.string().uuid();
const parseId = (v: unknown): string => {
  const p = uuidSchema.safeParse(v);
  if (!p.success) throw invalidId('Invalid id');
  return p.data;
};

const submitSchema = z.object({
  text: z.string().trim().min(20).max(500_000),
  sourceUrl: z.string().url().max(2000).optional(),
});

export const handleSubmitTheory = asyncHandler(async (req: Request, res: Response) => {
  const storyId = parseId(req.params.storyId);
  const parsed = submitSchema.safeParse(req.body);
  if (!parsed.success) throw fromZod(parsed.error);
  const userId = req.userId ?? DEFAULT_USER_ID;

  // Stage the pasted text FIRST (durable file the worker cleans up), then create the submission, then
  // enqueue — so a failure at any step doesn't leave a submission stuck in 'queued' with no worker.
  const dir = resolve(getProjectRoot(), 'processed');
  await mkdir(dir, { recursive: true });
  const filePath = resolve(dir, `theory-${randomUUID()}.txt`);
  await writeFile(filePath, parsed.data.text, 'utf-8');

  const submissionId = await createSubmission(storyId, userId, parsed.data.sourceUrl);
  if (!submissionId) {
    await unlink(filePath).catch(() => { /* best effort */ });
    throw notFound('Story not found');
  }
  try {
    await enqueueTheory({ submissionId, storyId, filePath, sourceUrl: parsed.data.sourceUrl, userId });
  } catch (err) {
    // Enqueue failed: mark the just-created submission failed and remove the orphaned file.
    await failSubmission(submissionId, err instanceof Error ? err.message : 'enqueue failed').catch(() => { /* best effort */ });
    await unlink(filePath).catch(() => { /* best effort */ });
    throw err;
  }
  res.status(202).json({ submissionId, status: 'queued' });
});

/** Script errors can name server paths. */
const withPublicError = <T extends { error: string | null }>(submission: T): T =>
  ({ ...submission, error: submission.error && publicMessage(submission.error) });

export const handleGetSubmission = asyncHandler(async (req: Request, res: Response) => {
  const submission = await getSubmission(parseId(req.params.submissionId));
  if (!submission) throw notFound('Submission not found');
  res.json(isAdmin(req) ? submission : withPublicError(submission));
});

export const handleListSubmissions = asyncHandler(async (req: Request, res: Response) => {
  const submissions = await listSubmissions(parseId(req.params.storyId));
  res.json({ submissions: isAdmin(req) ? submissions : submissions.map(withPublicError) });
});
