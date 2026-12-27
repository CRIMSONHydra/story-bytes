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

  it('ignores a save for the previous story that answers after the switch', async () => {
    let release = () => {};
    mockApi([
      [/^GET .*\/s1\//, () => position(1)],
      [/^GET .*\/s2\//, () => position(2)],
      [/^PUT .*\/s1\//, () => new Promise((resolve) => { release = () => resolve(position(9)); })],
    ]);
    const { result, rerender } = renderHook(({ id }) => useProgress(id), { initialProps: { id: 's1' } });
    await waitFor(() => expect(result.current.furthest).toBe(1));
    const save = result.current.setCurrent(9);
    rerender({ id: 's2' });
    await waitFor(() => expect(result.current.furthest).toBe(2));
    await act(async () => { release(); await save; });
    expect(result.current).toMatchObject({ furthest: 2, loading: false });
  });

  it("does not let a save through the previous story's callback touch the new one", async () => {
    mockApi([
      [/^GET .*\/s1\//, () => position(1)],
      [/^GET .*\/s2\//, () => position(2)],
      [/^PUT .*\/s1\//, () => position(9)],
    ]);
    const { result, rerender } = renderHook(({ id }) => useProgress(id), { initialProps: { id: 's1' } });
    const stale = result.current.setCurrent;
    rerender({ id: 's2' });
    await waitFor(() => expect(result.current.furthest).toBe(2));
    await act(() => stale(9));
    expect(result.current).toMatchObject({ furthest: 2, loading: false });
  });

  it('starts unknown on each visit to a story, not from the last one', async () => {
    let s1 = 0;
    mockApi([
      [/^GET .*\/s1\//, () => { s1 += 1; return s1 === 1 ? position(10) : new Promise(() => {}); }],
      [/^GET .*\/s2\//, () => new Promise(() => {})],
    ]);
    const { result, rerender } = renderHook(({ id }) => useProgress(id), { initialProps: { id: 's1' } });
    await waitFor(() => expect(result.current.furthest).toBe(10));
    rerender({ id: 's2' });
    rerender({ id: 's1' });
    expect(result.current).toMatchObject({ furthest: null, loading: true });
  });

  it('sends the saves of a story one at a time, in order', async () => {
    const sent: number[] = [];
    let release = () => {};
    mockApi([
      [/^GET/, () => position(1)],
      [/^PUT/, (call) => {
        sent.push((call.body as { chapterOrder: number }).chapterOrder);
        return sent.length === 1 ? new Promise((resolve) => { release = () => resolve(position(2)); }) : position(3);
      }],
    ]);
    const { result } = renderHook(() => useProgress('s9'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    let done: Promise<boolean[]> = Promise.resolve([]);
    act(() => { done = Promise.all([result.current.setCurrent(2), result.current.setCurrent(3)]); });
    await waitFor(() => expect(sent).toEqual([2]));
    await act(async () => { release(); await done; });
    expect(sent).toEqual([2, 3]);
    expect(result.current.current).toBe(3);
  });
});
