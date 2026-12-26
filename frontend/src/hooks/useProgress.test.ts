import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fail, mockApi, position } from '../test/api';
import { useProgress } from './useProgress';

describe('useProgress', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('takes a later save over an earlier read that answers after it', async () => {
    let release = () => {};
    mockApi([
      [/^GET/, () => new Promise((resolve) => { release = () => resolve(position(1)); })],
      [/^PUT/, () => position(5)],
    ]);
    const { result } = renderHook(() => useProgress('s1'));
    await act(() => result.current.setCurrent(5));
    await act(async () => release());
    expect(result.current.furthest).toBe(5);
  });

  it('still knows the position when saving fails', async () => {
    mockApi([[/^GET/, () => position(2, 4)], [/^PUT/, () => fail(500, 'INTERNAL')]]);
    const { result } = renderHook(() => useProgress('s1'));
    await act(() => result.current.setFurthest(9));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current).toMatchObject({ current: 2, furthest: 4, error: null });
  });

  it('is null, not 0, when the position cannot be read', async () => {
    mockApi([[/^GET/, () => fail(500, 'INTERNAL')]]);
    const { result } = renderHook(() => useProgress('s1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current).toMatchObject({ current: null, furthest: null });
    expect(result.current.error).not.toBeNull();
  });
});
