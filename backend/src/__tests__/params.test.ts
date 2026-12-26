import { describe, expect, it } from 'vitest';

import { parseBoundary, parseUuidParam } from '../middleware/params';

const ID = '3f2b8c1e-9a4d-4e6b-8f10-2c7d5a9b1e34';

describe('parseUuidParam', () => {
  it('returns a UUID unchanged', () => {
    expect(parseUuidParam(ID)).toBe(ID);
  });

  it.each([undefined, '', 'abc', 42, [ID]])('rejects %j as INVALID_ID', (value) => {
    expect(() => parseUuidParam(value)).toThrowError(expect.objectContaining({ status: 400, code: 'INVALID_ID' }));
  });

  it('uses the given message', () => {
    expect(() => parseUuidParam('x', 'Invalid story ID')).toThrow('Invalid story ID');
  });
});

describe('parseBoundary', () => {
  it.each([['0', 0], ['12', 12]])('reads %j as %d', (value, expected) => {
    expect(parseBoundary(value)).toBe(expected);
  });

  it.each([undefined, '', ' ', '0x10', '1e3', '-1', '1.5', 'ten', '2147483648', ['1', '2'], 3])('rejects %j', (value) => {
    expect(() => parseBoundary(value)).toThrow('upToChapter (int >= 0) is required');
  });
});
