import { describe, expect, it } from 'vitest';

import { lastRead } from './lastRead';

const now = Date.parse('2026-12-27T12:00:00Z');

describe('lastRead', () => {
  it.each([
    ['2026-12-27T01:00:00Z', 'Last read today'],
    ['2026-12-28T00:00:00Z', 'Last read today'],
    ['2026-12-26T12:00:00Z', 'Last read 1 day ago'],
    ['2026-11-28T12:00:00Z', 'Last read 29 days ago'],
    ['2026-11-27T12:00:00Z', 'Last read 1 month ago'],
    ['2025-12-27T12:00:00Z', 'Last read 12 months ago'],
  ])('words %s', (at, text) => {
    expect(lastRead(at, now)).toBe(text);
  });
});
