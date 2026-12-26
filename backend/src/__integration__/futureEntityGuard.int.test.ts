/** The lexical future-entity guard and the no-progress boundary, against a real Postgres. */

import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BOUNDARY, canary, seedCanaryStory, type CanaryStory } from './fixtures';
import { setupIntegrationDb, teardownIntegrationDb } from './setup';

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!hasDb)('future-entity guard (real Postgres)', () => {
  let pool: Pool;
  let story: CanaryStory;
  let guard: typeof import('../services/answerGuard');
  let scope: typeof import('../services/spoilerScope');

  beforeAll(async () => {
    ({ pool } = await setupIntegrationDb());
    story = await seedCanaryStory(pool);
    guard = await import('../services/answerGuard.js');
    scope = await import('../services/spoilerScope.js');
  });

  afterAll(async () => {
    await teardownIntegrationDb();
  });

  const check = (answer: string, boundary = BOUNDARY) =>
    guard.checkFutureEntityMentions(answer, story.storyId, boundary);

  it('flags a not-yet-revealed entity and passes revealed ones', async () => {
    expect(await check(`Then ${canary('entity_name')} arrived.`)).toBe(true);
    expect(await check('Aria and Bram crossed the river.')).toBe(false);
    expect(await check(`Then ${canary('entity_name')} arrived.`, 5)).toBe(false);
  });

  it('flags entities that belong to a later volume only', async () => {
    expect(await check(canary('later_volume_entity'))).toBe(true);
    expect(await check(canary('later_volume_entity'), 6)).toBe(true);
  });

  it('flags the next volume\'s new entity and names, but not a returning character', async () => {
    expect(await check(canary('vol3_entity'))).toBe(true);
    expect(await check(canary('vol3_alias'))).toBe(true);
    expect(await check('Aria crossed the river with Old Tam.')).toBe(false);
  });

  it('resolves -1 without progress and clamps to the last chapter', async () => {
    const volumeOne = story.seriesIds[0];
    expect((await scope.resolveSpoilerScope(volumeOne, undefined)).maxChapterOrder).toBe(-1);
    expect((await scope.resolveSpoilerScope(volumeOne, 999)).maxChapterOrder).toBe(2);
  });
});
