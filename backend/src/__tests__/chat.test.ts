/**
 * Chat controller tests.
 * Verifies POST /api/chat endpoint with various modes and validation.
 */

import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../app';

vi.mock('../db/pool', () => ({
  pool: { query: vi.fn() },
  checkDatabase: vi.fn(),
  closePool: vi.fn(),
}));

vi.mock('../services/rag', () => ({
  answerQuery: vi.fn(),
}));

vi.mock('../services/db', () => ({
  getAllStories: vi.fn(),
  getStoryById: vi.fn(),
  getChaptersByStoryId: vi.fn(),
  getChapterById: vi.fn(),
  getAssetById: vi.fn(),
  getSeriesChapters: vi.fn(),
}));

import { answerQuery } from '../services/rag';
import { DEFAULT_USER_ID } from '../services/spoilerScope';

const TEST_UUID = '123e4567-e89b-12d3-a456-426614174000';

describe('POST /api/chat', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('valid recall query returns answer, sources, and images', async () => {
    const mockResult = {
      answer: 'The protagonist is named Alice.',
      sources: [{ storyId: TEST_UUID, chapterOrder: 1, blockId: 'b1', title: 'Chapter 1' }],
      images: [{ assetId: TEST_UUID, href: 'images/alice.jpg', description: 'Alice portrait' }],
      confidence: 'high' as const,
      insufficientContext: false,
      traceId: TEST_UUID,
    };
    vi.mocked(answerQuery).mockResolvedValueOnce(mockResult);

    const response = await request(createApp())
      .post('/api/chat')
      .send({ query: 'Who is the protagonist?', storyId: TEST_UUID, currentChapter: 3 });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      answer: 'The protagonist is named Alice.',
    });
    expect(response.body.sources).toBeDefined();
    expect(response.body.images).toBeDefined();
    expect(answerQuery).toHaveBeenCalledWith(
      'Who is the protagonist?', TEST_UUID, 3, undefined, DEFAULT_USER_ID, undefined
    );
  });

  it('missing query returns 400', async () => {
    const response = await request(createApp())
      .post('/api/chat')
      .send({ storyId: TEST_UUID });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it.each([
    ['a query over 4000 characters', { query: 'q'.repeat(4001) }],
    ['a history turn over 8000 characters', { query: 'q', history: [{ role: 'user', content: 'h'.repeat(8001) }] }],
  ])('rejects %s without calling the pipeline', async (_case, body) => {
    vi.mocked(answerQuery).mockClear();
    const response = await request(createApp()).post('/api/chat').send({ storyId: TEST_UUID, ...body });

    expect(response.status).toBe(400);
    expect(answerQuery).not.toHaveBeenCalled();
  });

  it('accepts a query and history turn at the limits', async () => {
    vi.mocked(answerQuery).mockClear().mockResolvedValueOnce({
      answer: 'a', sources: [], images: [], confidence: 'low', insufficientContext: true, traceId: TEST_UUID,
    });
    await request(createApp()).post('/api/chat').send({
      storyId: TEST_UUID, query: 'q'.repeat(4000), history: [{ role: 'user', content: 'h'.repeat(8000) }],
    }).expect(200);
  });

  it.each([undefined, '', null])('rejects a missing storyId (%j) without calling the pipeline', async (storyId) => {
    vi.mocked(answerQuery).mockClear();
    const response = await request(createApp()).post('/api/chat').send({ query: 'Who?', storyId });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    expect(answerQuery).not.toHaveBeenCalled();
  });

  it('invalid storyId returns 400', async () => {
    const response = await request(createApp())
      .post('/api/chat')
      .send({ query: 'Who is the protagonist?', storyId: 'not-a-uuid' });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it('theory mode passes mode to service', async () => {
    const mockResult = {
      answer: 'Based on the evidence, this theory is plausible.',
      sources: [],
      images: [],
      confidence: 'medium' as const,
      insufficientContext: false,
      traceId: TEST_UUID,
    };
    vi.mocked(answerQuery).mockResolvedValueOnce(mockResult);

    const response = await request(createApp())
      .post('/api/chat')
      .send({ query: 'Could the villain be the hero?', storyId: TEST_UUID, mode: 'theory' });

    expect(response.status).toBe(200);
    expect(answerQuery).toHaveBeenCalledWith(
      'Could the villain be the hero?',
      TEST_UUID,
      undefined,
      'theory',
      DEFAULT_USER_ID,
      undefined
    );
  });

  it('returns 502 with a correlation id on pipeline failure', async () => {
    vi.mocked(answerQuery).mockRejectedValueOnce(new Error('LLM API timeout'));

    const response = await request(createApp())
      .post('/api/chat')
      .send({ query: 'What happened?', storyId: TEST_UUID });

    expect(response.status).toBe(502);
    expect(response.body.error).toMatchObject({ code: 'CHAT_PIPELINE_FAILED' });
    expect(typeof response.body.error.requestId).toBe('string');
  });
});
