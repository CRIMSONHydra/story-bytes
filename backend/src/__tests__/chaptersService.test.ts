/**
 * Chapter endpoints (M13) with the database-backed services mocked: request validation, status
 * codes, and when a pasted chapter is queued for embedding. The SQL itself is covered against a real
 * Postgres in __integration__/chapterMutations.int.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('../services/chapters', () => ({
  listChaptersForAdmin: vi.fn(),
  updateChapter: vi.fn(),
  deleteChapterWithCount: vi.fn(),
  reorderChapters: vi.fn(),
}));
vi.mock('../services/chapterAppend', () => ({ appendChapter: vi.fn(), estimateAppendCost: vi.fn() }));
vi.mock('../jobs/queue', () => ({ enqueueEmbedChapter: vi.fn(), enqueueIngest: vi.fn() }));
vi.mock('../jobs/progress', () => ({ setIngestStatus: vi.fn() }));

import { createApp } from '../app';
import * as append from '../services/chapterAppend';
import * as chapters from '../services/chapters';
import * as queue from '../jobs/queue';
import * as progress from '../jobs/progress';

const STORY = '11111111-1111-4111-8111-111111111111';
const CHAPTER = '22222222-2222-4222-8222-222222222222';
const app = createApp();
const appended = { chapterId: CHAPTER, order: 3, blocks: 2, jobId: 'job-1', needsEmbedding: true };
const post = (path: string, body: object) => request(app).post(`/api/stories/${STORY}/chapters${path}`).send(body);

describe('chapter endpoints', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('append answers 202 with the job and queues embedding', async () => {
    vi.mocked(append.appendChapter).mockResolvedValue(appended);
    const res = await post('', { title: 'T', text: 'body' }).expect(202);
    expect(res.body).toEqual({ chapterId: CHAPTER, order: 3, blocks: 2, jobId: 'job-1' });
    expect(queue.enqueueEmbedChapter).toHaveBeenCalledWith('job-1', { storyId: STORY, chapterId: CHAPTER });
  });

  it('append with nothing to embed completes the job without queueing', async () => {
    vi.mocked(append.appendChapter).mockResolvedValue({ ...appended, needsEmbedding: false });
    await post('', { title: 'T', text: 'body' }).expect(202);
    expect(queue.enqueueEmbedChapter).not.toHaveBeenCalled();
    expect(progress.setIngestStatus).toHaveBeenCalledWith('job-1', 'completed');
  });

  it('a queueing failure fails the job and the request', async () => {
    vi.mocked(append.appendChapter).mockResolvedValue(appended);
    vi.mocked(queue.enqueueEmbedChapter).mockRejectedValue(new Error('down'));
    await post('', { title: 'T', text: 'body' }).expect(500);
    expect(progress.setIngestStatus).toHaveBeenCalledWith('job-1', 'failed', expect.anything());
  });

  it.each([{}, { title: '', text: 'x' }, { title: 'T', text: '   ' }])('rejects append body %j', async (body) => {
    await post('', body).expect(400);
    expect(append.appendChapter).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown story', async () => {
    vi.mocked(append.appendChapter).mockResolvedValue(null);
    vi.mocked(append.estimateAppendCost).mockResolvedValue(null);
    await post('', { title: 'T', text: 'body' }).expect(404);
    await post('/estimate', { text: 'body' }).expect(404);
  });

  it('reorder answers 400 when the ids are not the story chapter set', async () => {
    vi.mocked(chapters.reorderChapters).mockResolvedValue(false);
    await post('/reorder', { order: [CHAPTER, CHAPTER] }).expect(400);
  });

  it('reorder answers 200 on success', async () => {
    vi.mocked(chapters.reorderChapters).mockResolvedValue(true);
    expect((await post('/reorder', { order: [CHAPTER] }).expect(200)).body).toEqual({ reordered: 1 });
  });

  it('delete and update answer 404 for an unknown chapter', async () => {
    vi.mocked(chapters.deleteChapterWithCount).mockResolvedValue(null);
    vi.mocked(chapters.updateChapter).mockResolvedValue(null);
    await request(app).delete(`/api/chapters/${CHAPTER}`).expect(404);
    await request(app).patch(`/api/chapters/${CHAPTER}`).send({ title: 'x' }).expect(404);
  });
});
