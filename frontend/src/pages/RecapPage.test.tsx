import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import RecapPage from './RecapPage';

const recap = (storySoFar: string) => ({
  storyId: 's', upToChapter: 1, storySoFar, recentChapters: [], lastEvent: null, mainCast: [],
  openThreads: [], foreshadowing: null, meta: { hasGraph: false, foreshadowEnabled: false },
});

const renderRecap = (storySoFar: string) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(recap(storySoFar)))));
  render(
    <MemoryRouter initialEntries={['/story/s/recap?chapter=1']}>
      <Routes><Route path="/story/:storyId/recap" element={<RecapPage />} /></Routes>
    </MemoryRouter>,
  );
};

describe('RecapPage story so far', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('renders volume headings of a series summary as headings', async () => {
    renderRecap('## Saga, Vol. 1\n\nAria left.\n\n---\n\n## Saga, Vol. 2\n\nAria arrived.');
    expect(await screen.findByRole('heading', { name: 'Saga, Vol. 2' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Saga, Vol. 1' })).toBeInTheDocument();
    expect(screen.queryByText(/##/)).not.toBeInTheDocument();
  });

  it('shows a plain single-volume summary unchanged', async () => {
    renderRecap('Aria lit the lantern.');
    expect(await screen.findByText('Aria lit the lantern.')).toBeInTheDocument();
  });
});
