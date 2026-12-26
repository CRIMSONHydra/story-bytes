import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../app';
import { env } from '../config/env';

vi.mock('../db/pool', () => ({
  pool: {
    query: vi.fn(),
  },
  checkDatabase: vi.fn(),
  closePool: vi.fn(),
}));

vi.mock('../services/admin', () => ({
  getAdminStories: vi.fn(),
  deleteStory: vi.fn(),
  getSeriesTitleForStory: vi.fn(),
  getStoryIdsBySeriesTitle: vi.fn(),
  updateStorySeries: vi.fn(),
}));

vi.mock('../services/ingestSubmit', () => ({ submitIngest: vi.fn() }));

import { getAdminStories, deleteStory, updateStorySeries } from '../services/admin';
import { submitIngest } from '../services/ingestSubmit';

const app = createApp();

describe('Admin API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('GET /api/admin/stories', () => {
    it('returns stories with counts', async () => {
      const mockStories = [
        {
          story_id: '123e4567-e89b-12d3-a456-426614174000',
          title: 'Test Story',
          authors: ['Author'],
          content_type: 'novel',
          series_title: null,
          volume_number: null,
          created_at: '2024-01-01',
          chapter_count: 5,
          block_count: 20,
          embedding_count: 18,
          asset_count: 3,
        },
      ];
      vi.mocked(getAdminStories).mockResolvedValue(mockStories);

      const res = await request(app).get('/api/admin/stories');
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0].chapter_count).toBe(5);
    });
  });

  describe('DELETE /api/admin/stories/:storyId', () => {
    it('returns 204 on success', async () => {
      vi.mocked(deleteStory).mockResolvedValue(true);

      const res = await request(app).delete('/api/admin/stories/123e4567-e89b-12d3-a456-426614174000');
      expect(res.status).toBe(204);
    });

    it('returns 404 for nonexistent story', async () => {
      vi.mocked(deleteStory).mockResolvedValue(false);

      const res = await request(app).delete('/api/admin/stories/123e4567-e89b-12d3-a456-426614174000');
      expect(res.status).toBe(404);
    });

    it('returns 400 for invalid UUID', async () => {
      const res = await request(app).delete('/api/admin/stories/not-a-uuid');
      expect(res.status).toBe(400);
    });
  });

  describe('PATCH /api/admin/stories/:storyId', () => {
    const id = '123e4567-e89b-12d3-a456-426614174000';
    const updated = { story_id: id, title: 'T', series_title: 'Saga', volume_number: 2, needsRelink: true };
    const patch = (body: object, storyId = id) => request(app).patch(`/api/admin/stories/${storyId}`).send(body);

    it.each([
      [{ seriesTitle: 'Saga', volumeNumber: 2 }, { seriesTitle: 'Saga', volumeNumber: 2 }],
      [{ seriesTitle: '  Saga  ' }, { seriesTitle: 'Saga' }],
      [{ volumeNumber: 1 }, { volumeNumber: 1 }],
      [{ seriesTitle: null, volumeNumber: null }, { seriesTitle: null, volumeNumber: null }],
    ])('accepts %j', async (body, passed) => {
      vi.mocked(updateStorySeries).mockResolvedValue(updated);
      const res = await patch(body);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(updated);
      expect(updateStorySeries).toHaveBeenCalledWith(id, passed);
    });

    it.each([
      {}, { volumeNumber: 0 }, { volumeNumber: -1 }, { volumeNumber: 1.5 }, { volumeNumber: '2' },
      { volumeNumber: 3_000_000_000 }, { seriesTitle: '   ' }, { seriesTitle: 5 }, { title: 'x' },
      { volumeNumber: 1, title: 'x' },
    ])('rejects %j', async (body) => {
      const res = await patch(body);
      expect(res.status).toBe(400);
      expect(updateStorySeries).not.toHaveBeenCalled();
    });

    it('returns 400 for an invalid UUID and 404 for an unknown story', async () => {
      expect((await patch({ volumeNumber: 1 }, 'nope')).status).toBe(400);
      vi.mocked(updateStorySeries).mockResolvedValue(null);
      expect((await patch({ volumeNumber: 1 })).status).toBe(404);
    });

    it('requires the admin token when one is configured', async () => {
      const original = env.adminToken;
      (env as { adminToken?: string }).adminToken = 'secret';
      try {
        expect((await patch({ volumeNumber: 1 })).status).toBe(401);
        expect(updateStorySeries).not.toHaveBeenCalled();
      } finally {
        (env as { adminToken?: string }).adminToken = original;
      }
    });
  });

  describe('POST /api/admin/ingest', () => {
    it('returns 400 without file', async () => {
      const res = await request(app).post('/api/admin/ingest');
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('No file');
    });

    const STORY = '123e4567-e89b-12d3-a456-426614174000';
    const post = (fields: Record<string, string>) => {
      const req = request(app).post('/api/admin/ingest');
      for (const [name, value] of Object.entries(fields)) req.field(name, value);
      return req.attach('file', Buffer.from('x'), 'a.cbz');
    };

    it('passes the target story, volume number and series on', async () => {
      vi.mocked(submitIngest).mockResolvedValue({ jobId: 'j', status: 'queued' });
      const res = await post({ targetStoryId: STORY, volumeNumber: '3', seriesTitle: ' Saga ', title: ' Nine ' });
      expect(res.status).toBe(202);
      expect(submitIngest).toHaveBeenCalledWith(expect.objectContaining(
        { targetStoryId: STORY, volumeNumber: 3, seriesTitle: 'Saga', title: 'Nine' }));
    });

    it('treats empty form fields as absent', async () => {
      vi.mocked(submitIngest).mockResolvedValue({ jobId: 'j', status: 'queued' });
      expect((await post({ targetStoryId: '', volumeNumber: '', seriesTitle: '' })).status).toBe(202);
      expect(vi.mocked(submitIngest).mock.calls[0][0]).toMatchObject(
        { targetStoryId: undefined, volumeNumber: undefined, seriesTitle: undefined });
    });

    it.each<Record<string, string>>([{ targetStoryId: 'nope' }, { volumeNumber: '0' }, { volumeNumber: '1.5' }, { volumeNumber: 'two' }])(
      'rejects %o', async (fields) => {
        expect((await post(fields)).status).toBe(400);
        expect(submitIngest).not.toHaveBeenCalled();
      });
  });
});
