/**
 * Paste-append against a real Postgres: stored blocks repeat nothing, and each embedding input
 * carries the previous block's last paragraph.
 */

import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { insertRow } from './inserts';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';
import { FAKE_VECTOR, QUERY_SEED } from './vectors';

const { embed } = vi.hoisted(() => ({ embed: vi.fn() }));
vi.mock('../services/llm', async () => ({
  ...(await import('./llmMock.js')),
  generateEmbedding: embed,
}));

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!hasDb)('appended chapter embedding (real Postgres)', () => {
  let pool: Pool;
  let service: typeof import('../services/chapterAppend');

  beforeAll(async () => {
    ({ pool } = await setupIntegrationDb());
    service = await import('../services/chapterAppend.js');
  });

  afterAll(async () => {
    await teardownIntegrationDb();
  });

  it('stores disjoint blocks and embeds each with its lead-in', async () => {
    embed.mockResolvedValue(FAKE_VECTOR(QUERY_SEED));
    const paragraphs = Array.from({ length: 9 }, (_, i) => `Paragraph ${i} ${'word '.repeat(80)}`.trim());
    const storyId = await insertRow(pool, 'stories', 'story_id', { title: 'T' });

    const result = await service.appendChapter(storyId, 'One', paragraphs.join('\n\n'));
    await service.embedChapterBlocks(result!.chapterId);

    const { rows } = await pool.query<{ text_content: string }>(
      'SELECT text_content FROM chapter_blocks WHERE chapter_id = $1 ORDER BY block_index',
      [result!.chapterId],
    );
    const blocks = rows.map((r) => r.text_content);
    expect(blocks.length).toBeGreaterThan(2);
    expect(blocks.join('\n\n')).toBe(paragraphs.join('\n\n'));
    expect(embed.mock.calls.map((c) => c[0])).toEqual(
      blocks.map((block, i) => (i === 0 ? block : `${blocks[i - 1].split('\n\n').at(-1)}\n\n${block}`)),
    );
  });

  it("borrows nothing from the previous chapter for a chapter's first block", async () => {
    embed.mockClear();
    embed.mockResolvedValue(FAKE_VECTOR(QUERY_SEED));
    const storyId = await insertRow(pool, 'stories', 'story_id', { title: 'Two' });
    const first = 'The first chapter ends here.';
    const second = 'The second chapter starts here.';

    const one = await service.appendChapter(storyId, 'One', first);
    // the first chapter's embed job holds the story until it is finished
    await pool.query("UPDATE ingest_jobs SET status = 'completed' WHERE story_id = $1", [storyId]);
    const two = await service.appendChapter(storyId, 'Two', second);
    await service.embedChapterBlocks(one!.chapterId);
    await service.embedChapterBlocks(two!.chapterId);

    expect(embed.mock.calls.map((c) => c[0])).toEqual([first, second]);
  });
});
