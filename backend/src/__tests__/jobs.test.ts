/**
 * Job API tests (M5). Queue + progress layers mocked — asserts the polling/list/cancel controllers.
 */

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool', () => ({ pool: { query: vi.fn() }, checkDatabase: vi.fn(), closePool: vi.fn() }));
vi.mock('../jobs/progress', () => ({
  getIngestJob: vi.fn(),
  listIngestJobs: vi.fn(),
  getJobEvents: vi.fn(),
  setIngestStatus: vi.fn(),
  // referenced by the admin controller at import time:
  createIngestJob: vi.fn(),
  findReusableJobBySha: vi.fn(),
}));
vi.mock('../jobs/queue', () => ({ cancelQueuedJob: vi.fn(), enqueueIngest: vi.fn() }));
vi.mock('../jobs/cancellation', () => ({ abortRun: vi.fn() }));
vi.mock('../services/pendingUploads', () => ({ discardPending: vi.fn() }));

import { createApp } from '../app';
import { env } from '../config/env';
import { abortRun } from '../jobs/cancellation';
import { getIngestJob, listIngestJobs, getJobEvents, setIngestStatus } from '../jobs/progress';
import { cancelQueuedJob } from '../jobs/queue';
import { discardPending } from '../services/pendingUploads';

const job = { jobId: 'j1', filename: 'x.epub', seriesTitle: null, status: 'completed', storyId: 's1', error: null, queue: 'ingest', createdAt: '', updatedAt: '' };
const queuedJob = { ...job, status: 'queued', storyId: null };

describe('job API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(discardPending).mockResolvedValue(undefined);
  });

  it('GET /api/jobs/:jobId returns the job + event stream', async () => {
    vi.mocked(getIngestJob).mockResolvedValueOnce(job as never);
    vi.mocked(getJobEvents).mockResolvedValueOnce([{ event: 'completed', createdAt: '' }] as never);
    const res = await request(createApp()).get('/api/jobs/j1');
    expect(res.status).toBe(200);
    expect(res.body.job).toMatchObject({ jobId: 'j1', status: 'completed', storyId: 's1' });
    expect(res.body.events).toHaveLength(1);
  });

  it('GET /api/jobs/:jobId → 404 for an unknown job', async () => {
    vi.mocked(getIngestJob).mockResolvedValueOnce(null as never);
    const res = await request(createApp()).get('/api/jobs/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('GET /api/admin/jobs lists recent jobs', async () => {
    vi.mocked(listIngestJobs).mockResolvedValueOnce([job] as never);
    const res = await request(createApp()).get('/api/admin/jobs');
    expect(res.status).toBe(200);
    expect(res.body.jobs).toHaveLength(1);
  });

  it('POST /api/admin/jobs/:jobId/cancel cancels a non-terminal job', async () => {
    vi.mocked(getIngestJob).mockResolvedValueOnce(queuedJob as never);
    vi.mocked(cancelQueuedJob).mockResolvedValueOnce({} as never);
    vi.mocked(setIngestStatus).mockResolvedValueOnce(true);
    const res = await request(createApp()).post('/api/admin/jobs/j1/cancel');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ jobId: 'j1', status: 'cancelled' });
    expect(setIngestStatus).toHaveBeenCalledWith('j1', 'cancelled');
    expect(cancelQueuedJob).toHaveBeenCalledWith('ingest', 'j1');
    expect(abortRun).toHaveBeenCalledWith('j1');
  });

  it('POST cancel on a terminal job → 409 and leaves it untouched', async () => {
    vi.mocked(getIngestJob).mockResolvedValueOnce(job as never); // status: 'completed'
    const res = await request(createApp()).post('/api/admin/jobs/j1/cancel');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
    expect(cancelQueuedJob).not.toHaveBeenCalled();
    expect(setIngestStatus).not.toHaveBeenCalled();
  });

  it('cancels on the queue the job belongs to, even if pg-boss fails', async () => {
    vi.mocked(getIngestJob).mockResolvedValueOnce({ ...queuedJob, queue: 'backfill' } as never);
    vi.mocked(setIngestStatus).mockResolvedValueOnce(true);
    vi.mocked(cancelQueuedJob).mockRejectedValueOnce(new Error('boss down'));
    const res = await request(createApp()).post('/api/admin/jobs/j1/cancel');
    expect(res.status).toBe(200);
    expect(cancelQueuedJob).toHaveBeenCalledWith('backfill', 'j1');
    expect(abortRun).toHaveBeenCalledWith('j1');
  });

  it('answers 409 when the job finished between the read and the cancel', async () => {
    vi.mocked(getIngestJob).mockResolvedValueOnce(queuedJob as never);
    vi.mocked(setIngestStatus).mockResolvedValueOnce(false);
    const res = await request(createApp()).post('/api/admin/jobs/j1/cancel');
    expect(res.status).toBe(409);
    expect(abortRun).not.toHaveBeenCalled();
  });

  it.each(['awaiting_confirmation', 'queued'])('cancelling a %s job deletes its stored upload', async (status) => {
    vi.mocked(getIngestJob).mockResolvedValueOnce({ ...queuedJob, status } as never);
    vi.mocked(setIngestStatus).mockResolvedValueOnce(true);
    expect((await request(createApp()).post('/api/admin/jobs/j1/cancel')).status).toBe(200);
    expect(discardPending).toHaveBeenCalledWith('j1');
  });

  it('shows the upload suggestion to admins only', async () => {
    const waiting = { ...job, status: 'awaiting_confirmation', suggestion: { as: 'chapter' } };
    vi.mocked(getIngestJob).mockResolvedValue(waiting as never);
    vi.mocked(getJobEvents).mockResolvedValue([]);
    expect((await request(createApp()).get('/api/jobs/j1')).body.job.suggestion).toEqual({ as: 'chapter' });
    env.adminToken = 'secret';
    try {
      expect((await request(createApp()).get('/api/jobs/j1')).body.job.suggestion).toBeNull();
    } finally {
      env.adminToken = undefined;
    }
  });

  describe('stderr tails', () => {
    const tail = 'Python process exited 1: Traceback /srv/secret.py';
    const mockFailed = () => {
      vi.mocked(getIngestJob).mockResolvedValueOnce({ ...job, status: 'failed', error: tail } as never);
      vi.mocked(getJobEvents).mockResolvedValueOnce([
        { event: 'failed', message: tail, createdAt: '' }, { event: 'started', createdAt: '' },
      ]);
    };
    afterEach(() => { env.adminToken = undefined; });

    it.each([undefined, 'Bearer wrong'])('are omitted without the admin token (%s)', async (header) => {
      env.adminToken = 'secret';
      mockFailed();
      const res = await request(createApp()).get('/api/jobs/j1').set('Authorization', header ?? '');
      expect(res.status).toBe(200);
      expect(res.body.job.error).toBe('Python process exited 1');
      expect(res.body.events[0].message).toBe('Python process exited 1');
      expect(JSON.stringify(res.body)).not.toContain('secret.py');
    });

    it('are kept for an admin', async () => {
      env.adminToken = 'secret';
      mockFailed();
      const res = await request(createApp()).get('/api/jobs/j1').set('Authorization', 'Bearer secret');
      expect(res.body.job.error).toBe(tail);
      expect(res.body.events[0].message).toBe(tail);
    });
  });
});
