import { readFileSync } from 'fs';
import { resolve } from 'path';

import { describe, expect, it } from 'vitest';

import { COLOR_INSERT_TITLES, isColorInsert } from '../services/colorInserts';

describe('isColorInsert', () => {
  it.each([
    'Color Inserts', '  COLOUR   PAGES ', 'Color Inserts Page', 'Cover and Color Inserts',
    'Frontispiece & Credits', 'Illustrations',
  ])('accepts %j', (title) => {
    expect(isColorInsert(title)).toBe(true);
  });

  it.each([
    null, '', 'Cover', 'Characters', 'Character Gallery', 'The Insert', 'Illustrations of Grief', 'Page',
  ])('rejects %j', (title) => {
    expect(isColorInsert(title)).toBe(false);
  });

  it('lists the same titles as ingestion/front_matter.py', () => {
    const python = readFileSync(resolve(__dirname, '../../../ingestion/front_matter.py'), 'utf8');
    const block = /_INSERT_TITLES = frozenset\(\{(.*?)\}\)/s.exec(python)?.[1] ?? '';
    const titles = [...block.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    expect([...COLOR_INSERT_TITLES].sort()).toEqual(titles.sort());
  });
});
