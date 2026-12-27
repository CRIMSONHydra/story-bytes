import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fail, mockApi, position } from '../test/api';
import GraphPage from './GraphPage';

const mounts = vi.hoisted(() => ({ count: 0 }));
vi.mock('../components/StoryGraph', async () => {
  const { useEffect } = await import('react');
  return {
    default: function FakeGraph({ entities }: { entities: { name: string }[] }) {
      useEffect(() => { mounts.count += 1; }, []);
      return <div data-testid="canvas">{entities.map((e) => e.name).join(',')}</div>;
    },
  };
});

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

  it.each([null, -1])('links back to the first chapter when the current one is %s', async (current) => {
    const calls = renderGraph(5, '/story/s1/graph', current);
    await vi.waitFor(() => expect(calls.some((c) => c.path.endsWith('/graph?upToChapter=5'))).toBe(true));
    expect(screen.getByRole('link', { name: /back to reading/i })).toHaveAttribute('href', '/story/s1/chapter/0');
  });

  it('says whether the threads panel is open', async () => {
    renderGraph(5);
    const toggle = screen.getByRole('button', { name: 'Show threads' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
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

describe('GraphPage across boundary changes', () => {
  afterEach(() => vi.unstubAllGlobals());

  const entity = (name: string) => ({
    entityId: name, entityType: 'character', name, aliases: [], latestState: null, firstChapter: 1, degree: 1,
  });

  const open = async (graph: (upTo: string) => unknown = (upTo) => ({ entities: [entity(`upto${upTo}`)], edges: [] })) => {
    mounts.count = 0;
    mockApi([
      [/progress/, () => position(5)],
      [/\/chapters$/, () => [{ chapter_id: 'c', chapter_order: 9, title: 'Nine' }]],
      [/graph\?/, (c) => graph(c.path.split('upToChapter=')[1])],
      [/entities\?/, () => ({ entities: [{ ...entity('Found'), entityId: 'f' }] })],
      [/stories\/s1$/, () => ({ story_id: 's1', title: 'Saga' })],
    ]);
    render(
      <MemoryRouter initialEntries={['/story/s1/graph']}>
        <Routes><Route path="/story/:storyId/graph" element={<GraphPage />} /></Routes>
      </MemoryRouter>,
    );
    await screen.findByText('upto5');
    await vi.waitFor(() => expect(screen.getByRole('slider')).toHaveAttribute('max', '9'));
  };
  const slide = (to: number) => fireEvent.change(screen.getByRole('slider'), { target: { value: String(to) } });

  it('keeps the canvas mounted while the next graph loads', async () => {
    await open();
    slide(7);
    expect(await screen.findByText('upto7')).toBeInTheDocument();
    expect(mounts.count).toBe(1);
  });

  it('shows nothing of a later boundary while an earlier one loads', async () => {
    await open((upTo) => (upTo === '2' ? new Promise(() => {}) : { entities: [entity(`upto${upTo}`)], edges: [] }));
    slide(2);
    expect(await screen.findByText('Loading graph...')).toBeInTheDocument();
    expect(screen.getByTestId('canvas')).toBeEmptyDOMElement();
    expect(mounts.count).toBe(1);
  });

  it('says when the graph cannot be loaded, without the old one', async () => {
    await open((upTo) => (upTo === '7' ? fail(500, 'X') : { entities: [entity(`upto${upTo}`)], edges: [] }));
    slide(7);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the story graph');
    expect(screen.queryByTestId('canvas')).not.toBeInTheDocument();
  });

  it('drops search results when the boundary moves', async () => {
    await open();
    await userEvent.type(screen.getByRole('textbox', { name: /search characters/i }), 'fo');
    expect(await screen.findByRole('button', { name: /Found/ })).toBeInTheDocument();
    slide(3);
    expect(screen.queryByRole('button', { name: /Found/ })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /search characters/i })).toHaveValue('');
  });

  it('ignores a ?upTo too long to be a number', async () => {
    const calls = renderGraph(5, `/story/s1/graph?upTo=${'9'.repeat(309)}`);
    await vi.waitFor(() => expect(calls.some((c) => c.path.endsWith('/graph?upToChapter=5'))).toBe(true));
    expect(calls.some((c) => c.path.includes('Infinity'))).toBe(false);
  });

  it('ends the slider at 0 for a story whose only chapter is 0', async () => {
    mockApi([
      [/progress/, () => position(0)],
      [/\/chapters$/, () => [{ chapter_id: 'c', chapter_order: 0, title: 'Only' }]],
      [/graph\?/, () => ({ entities: [], edges: [], generatedUpTo: 0 })],
      [/stories\/s1$/, () => ({ story_id: 's1', title: 'Saga' })],
    ]);
    render(
      <MemoryRouter initialEntries={['/story/s1/graph']}>
        <Routes><Route path="/story/:storyId/graph" element={<GraphPage />} /></Routes>
      </MemoryRouter>,
    );
    await vi.waitFor(() => expect(screen.getByRole('slider')).toHaveAttribute('max', '0'));
  });
});
