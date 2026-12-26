import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setCurrentUserId } from '../api/user';
import { fail, mockApi, position } from '../test/api';
import RecapPage from './RecapPage';

const recap = (storySoFar: string, upToChapter = 1) => ({
  storyId: 's', upToChapter, storySoFar, recentChapters: [], lastEvent: null, mainCast: [],
  openThreads: [], foreshadowing: null, meta: { hasGraph: false, foreshadowEnabled: false },
});

const renderRecap = (reply: () => unknown, path = '/story/s/recap') => {
  const calls = mockApi([
    [/recap/, reply],
    [/progress/, () => position(null)],
    [/stories\/s$/, () => ({ story_id: 's', title: 'Saga' })],
  ]);
  const view = render(
    <MemoryRouter initialEntries={[path]}>
      <Routes><Route path="/story/:storyId/recap" element={<RecapPage />} /></Routes>
    </MemoryRouter>,
  );
  return { calls, ...view };
};

describe('RecapPage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('renders volume headings of a series summary as headings', async () => {
    renderRecap(() => recap('## Saga, Vol. 1\n\nAria left.\n\n---\n\n## Saga, Vol. 2\n\nAria arrived.'));
    expect(await screen.findByRole('heading', { name: 'Saga, Vol. 2' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Saga, Vol. 1' })).toBeInTheDocument();
    expect(screen.queryByText(/##/)).not.toBeInTheDocument();
  });

  it('asks as the active profile', async () => {
    setCurrentUserId('u-1');
    const { calls } = renderRecap(() => recap('Aria lit the lantern.'));
    expect(await screen.findByText('Aria lit the lantern.')).toBeInTheDocument();
    expect(calls.find((c) => c.path.includes('/recap'))?.headers['x-user-id']).toBe('u-1');
  });

  it('shows an empty state, never chapter -1 or 0, when nothing has been read', async () => {
    renderRecap(() => recap('', -1));
    expect(await screen.findByText('Start reading to see characters')).toBeInTheDocument();
    expect(screen.queryByText(/as of chapter/)).not.toBeInTheDocument();
  });

  it('never renders images from the summary', async () => {
    const { container } = renderRecap(() => recap('Then ![x](https://evil.example/x.png) she left.'));
    await screen.findByText(/she left/);
    expect(container.querySelector('img')).toBeNull();
  });

  it('says when the story was last read, and links cast to the graph panel', async () => {
    const day = 24 * 60 * 60 * 1000;
    mockApi([
      [/recap/, () => ({
        ...recap('So far.'),
        mainCast: [{ entityId: 'e1', name: 'Aria', entityType: 'character', latestState: null }],
      })],
      [/progress/, () => ({ ...position(1, 1), updatedAt: new Date(Date.now() - 65 * day).toISOString() })],
      [/chapters$/, () => []],
      [/stories\/s$/, () => ({ story_id: 's', title: 'Saga' })],
    ]);
    render(
      <MemoryRouter initialEntries={['/story/s/recap']}>
        <Routes><Route path="/story/:storyId/recap" element={<RecapPage />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Last read 2 months ago')).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Aria' })).toHaveAttribute('href', '/story/s/graph?entity=e1');
    expect(screen.getByText('Reading ch 1 · read up to ch 1')).toBeInTheDocument();
  });

  it('hides the old recap while one for a lowered boundary loads', async () => {
    vi.stubGlobal('confirm', () => true);
    let release = () => {};
    let n = 0;
    mockApi([
      [/recap/, () => {
        n += 1;
        return n === 1 ? recap('Ending revealed.', 2)
          : new Promise((resolve) => { release = () => resolve(recap('Only the start.', 1)); });
      }],
      [/PUT .*progress/, () => position(1, 1)],
      [/progress/, () => position(2, 2)],
      [/chapters$/, () => [1, 2].map((i) => ({ chapter_id: `c${i}`, chapter_order: i, title: `T${i}` }))],
      [/stories\/s$/, () => ({ story_id: 's', title: 'Saga' })],
    ]);
    render(
      <MemoryRouter initialEntries={['/story/s/recap']}>
        <Routes><Route path="/story/:storyId/recap" element={<RecapPage />} /></Routes>
      </MemoryRouter>,
    );
    await screen.findByText('Ending revealed.');
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: /read up to/i }), '1');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(n).toBe(2));
    expect(screen.queryByText('Ending revealed.')).not.toBeInTheDocument();
    expect(screen.queryByText(/as of chapter/)).not.toBeInTheDocument();
    expect(screen.getByText('Preparing your recap...')).toBeInTheDocument();
    release();
    expect(await screen.findByText('Only the start.')).toBeInTheDocument();
  });

  it.each([
    [429, 'LLM_RATE_LIMITED', "You've hit the hourly limit for AI features — try again later."],
    [409, 'STORY_BUSY', 'This story is busy with a background job — try again when it finishes.'],
    [500, 'INTERNAL', 'Could not load your recap. Please try again.'],
  ])('explains a %i', async (status, code, message) => {
    renderRecap(() => fail(status, code));
    expect(await screen.findByText(message)).toBeInTheDocument();
  });
});
