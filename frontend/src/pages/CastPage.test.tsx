import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { mockApi, position } from '../test/api';
import CastPage from './CastPage';

const renderCast = (furthest: number | null) => {
  const calls = mockApi([
    [/progress/, () => position(furthest)],
    [/cast/, () => ({ cast: [{ entityId: 'e', name: 'Aria', entityType: 'character', hasImage: false, imageId: null }] })],
  ]);
  render(
    <MemoryRouter initialEntries={['/story/s1/cast']}>
      <Routes><Route path="/story/:storyId/cast" element={<CastPage />} /></Routes>
    </MemoryRouter>,
  );
  return calls;
};

describe('CastPage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([null, -1])('shows an empty state and asks for no cast when nothing is read (%s)', async (furthest) => {
    const calls = renderCast(furthest);
    expect(await screen.findByText('Start reading to see characters')).toBeInTheDocument();
    expect(calls.some((c) => c.path.includes('/cast'))).toBe(false);
  });

  it('uses chapter 0 as a real boundary', async () => {
    const calls = renderCast(0);
    expect(await screen.findByText('Aria')).toBeInTheDocument();
    expect(calls.some((c) => c.path.endsWith('/cast?upToChapter=0'))).toBe(true);
  });
});
