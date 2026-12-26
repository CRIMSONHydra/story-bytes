import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { mockApi, position } from '../test/api';
import GraphPage from './GraphPage';

vi.mock('../components/StoryGraph', () => ({ default: () => null }));

const renderGraph = (furthest: number | null, path = '/story/s1/graph', current = furthest) => {
  const calls = mockApi([
    [/progress/, () => position(current, furthest)],
    [/\/chapters$/, () => [{ chapter_id: 'c', chapter_order: 9, title: 'Nine' }]],
    [/graph\?/, () => ({ entities: [], edges: [], generatedUpTo: 0 })],
    [/stories\/s1$/, () => ({ story_id: 's1', title: 'Saga' })],
  ]);
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes><Route path="/story/:storyId/graph" element={<GraphPage />} /></Routes>
    </MemoryRouter>,
  );
  return calls;
};

describe('GraphPage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([null, -1])('shows an empty state and asks for no graph when nothing is read (%s)', async (furthest) => {
    const calls = renderGraph(furthest);
    expect(await screen.findByText('Start reading to see characters')).toBeInTheDocument();
    expect(calls.some((c) => c.path.includes('/graph?'))).toBe(false);
  });

  it('starts at the furthest chapter and links back to the current one', async () => {
    const calls = renderGraph(5, '/story/s1/graph', 2);
    await vi.waitFor(() => expect(calls.some((c) => c.path.endsWith('/graph?upToChapter=5'))).toBe(true));
    await vi.waitFor(() =>
      expect(screen.getByRole('link', { name: /back to reading/i })).toHaveAttribute('href', '/story/s1/chapter/2'));
  });

  it('opens the entity panel named in the URL', async () => {
    const calls = renderGraph(5, '/story/s1/graph?entity=e1');
    await vi.waitFor(() => expect(calls.some((c) => c.path.includes('/api/entities/e1?upToChapter=5'))).toBe(true));
  });

  it('honours a chosen ?upTo even with no progress', async () => {
    const calls = renderGraph(null, '/story/s1/graph?upTo=3');
    await vi.waitFor(() => expect(calls.some((c) => c.path.endsWith('/graph?upToChapter=3'))).toBe(true));
  });
});
