/** The lexical future-entity guard and the no-progress boundary, against a real Postgres. */

import { randomUUID } from 'crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BOUNDARY, canary, seedCanaryStory, type CanaryStory } from './fixtures';
import { insertChapter, insertRow } from './inserts';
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

  describe('names already in the read text', () => {
    interface World {
      /** Volume 2 (read up to chapter 2) entities are absent: every name belongs to volume 3. */
      names?: string[];
      aliases?: string[];
      /** Texts by where they are planted. */
      read?: string;
      pastBoundary?: string;
      frontMatter?: string;
      priorVolume?: string;
      laterVolume?: string;
    }

    /** A fresh three-volume series; returns a checker for its volume 2 at boundary 2. */
    const world = async (spec: World) => {
      const series = `Read Text ${randomUUID()}`;
      const [prior, current, later] = await Promise.all([1, 2, 3].map((volume) =>
        insertRow(pool, 'stories', 'story_id', {
          external_id: `${series}-${volume}`, title: `${series} ${volume}`,
          series_title: series, volume_number: volume,
        })));
      const chapter = (storyId: string, order: number, text: string, frontMatter = false) =>
        insertChapter(pool, storyId, order, { title: `Chapter ${order}`, text, frontMatter });

      await chapter(current, 0, spec.frontMatter ?? 'Contents.', true);
      await chapter(current, 1, 'Nothing happens here.');
      await chapter(current, 2, spec.read ?? 'Nothing happens here either.');
      await chapter(current, 3, spec.pastBoundary ?? 'Nothing yet.');
      await chapter(prior, 7, spec.priorVolume ?? 'An old tale.');
      await chapter(later, 1, spec.laterVolume ?? 'A new tale.');

      const names = spec.names ?? ['Earth'];
      for (const name of names) {
        const entityId = await insertRow(pool, 'kg_entities', 'entity_id', {
          story_id: later, entity_type: 'character', canonical_name: name,
          description: 'fixture', first_chapter_order: 1,
        });
        for (const alias of spec.aliases ?? []) {
          await insertRow(pool, 'kg_entity_aliases', 'alias_id', {
            entity_id: entityId, alias, first_chapter_order: 1,
          });
        }
      }
      return (answer: string, boundary = 2) => guard.checkFutureEntityMentions(answer, current, boundary);
    };

    it('passes a name in a read chapter of the current volume', async () => {
      const run = await world({ read: 'She had lived on Earth once.' });
      expect(await run('He remembers Earth.')).toBe(false);
    });

    it.each([
      ['only past the boundary', { pastBoundary: 'Earth appears.' }],
      ['only in a later volume', { laterVolume: 'Earth appears.' }],
      ['only in front matter', { frontMatter: 'Earth ...... 12' }],
      ['only inside a longer word', { read: 'An Earthen jar, an unEarth, Earth_2 and Eartha.' }],
      ['only in another case', { read: 'He dug the earth.' }],
    ])('flags a name that occurs %s', async (_case, spec) => {
      const run = await world(spec);
      expect(await run('He remembers Earth.')).toBe(true);
    });

    it('passes a name from any chapter of a prior volume, even with nothing read here', async () => {
      const run = await world({ priorVolume: 'Earth was far away.' });
      expect(await run('He remembers Earth.')).toBe(false);
      expect(await run('He remembers Earth.', -1)).toBe(false);
    });

    it('matches a capitalised name only as written', async () => {
      const run = await world({ names: ['Hope'], read: 'There was still hope.' });
      expect(await run('Hope arrived.')).toBe(true);
    });

    it('flags a future lowercase alias that the read text does not hold', async () => {
      const run = await world({ names: ['Zenobia'], aliases: ['midwife'], read: 'Nobody came.' });
      expect(await run('The midwife left.')).toBe(true);
      expect(await run('Midwife or not, she left.')).toBe(true);
    });

    it('never matches a lowercase name shorter than five characters', async () => {
      const run = await world({ names: ['Zenobia'], aliases: ['seer'] });
      expect(await run('A seer spoke.')).toBe(false);
    });

    it('matches an all-lowercase name in any case', async () => {
      const run = await world({ names: ['Zenobia'], aliases: ['midwife'], read: 'Midwife or not, she stayed.' });
      expect(await run('The midwife left.')).toBe(false);
    });

    it('treats accented letters as part of a word', async () => {
      const run = await world({ read: 'The Earth\u00e9 festival and \u00e9Earth.' });
      expect(await run('He remembers Earth.')).toBe(true);
    });

    it.each(['Man-God (Hitogami)', 'C.C.+', 'Rank [S]* \\ {1}|^$?'])('matches %s literally', async (name) => {
      const found = await world({ names: [name], read: `They spoke of ${name} at night.` });
      expect(await found(`Then ${name} came.`)).toBe(false);
      const missing = await world({ names: [name], read: 'They spoke of CxCxx and Man-God Hitogami.' });
      expect(await missing(`Then ${name} came.`)).toBe(true);
    });

    it('flags two names when only one was read, and passes them when both were', async () => {
      const names = ['Earth', 'Kingdom of Asura'];
      const one = await world({ names, read: 'She had lived on Earth.' });
      expect(await one('Earth and the Kingdom of Asura.')).toBe(true);
      const both = await world({ names, read: 'Earth is not the Kingdom of Asura.' });
      expect(await both('Earth and the Kingdom of Asura.')).toBe(false);
    });
  });
});
