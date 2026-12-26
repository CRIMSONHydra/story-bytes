import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fail, mockApi } from '../test/api';
import EntityPanel from './EntityPanel';

const detail = {
  entity: { entityId: 'e2', entityType: 'character', name: 'Paul', aliases: [], description: null, firstChapter: 1, volume: 1 },
  states: [{ chapter: 3, description: 'A knight', status: null, volume: 1 }, { chapter: 2, description: 'North', status: null }],
  edges: [{ relId: 'r', sourceId: 'e2', targetId: 'z', relType: 'ally_of', description: null, sinceChapter: 4, untilChapter: 5, sinceVolume: 1 }],
  events: [],
  evidence: [
    { chapter: 1, quote: 'Then.', blockId: 'b1', volume: 1, storyId: 'vol-1' },
    { chapter: 2, quote: 'Now.', blockId: null },
  ],
};

const show = () => {
  const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify(detail)));
  vi.stubGlobal('fetch', fetchMock);
  render(
    <MemoryRouter>
      <EntityPanel storyId="vol-2" entityId="e1" upToChapter={2} onClose={() => {}} />
    </MemoryRouter>,
  );
  return fetchMock;
};

describe('EntityPanel across volumes', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks for the entity as read from the current volume', async () => {
    const fetchMock = show();
    await screen.findByText('Paul');
    expect(fetchMock.mock.calls[0][0]).toContain('/api/entities/e1?upToChapter=2&storyId=vol-2');
  });

  it('names the volume of prior facts and links their evidence into it', async () => {
    show();
    expect(await screen.findByText('First seen Vol. 1, Ch. 1')).toBeInTheDocument();
    expect(screen.getByText('Vol. 1, Ch. 3')).toBeInTheDocument();
    expect(screen.getByText('since Vol. 1, Ch. 4 · ended Ch. 5')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Jump to Vol. 1, Ch. 1/ })).toHaveAttribute('href', '/story/vol-1/chapter/1#block-b1');
    expect(screen.getByRole('link', { name: /Jump to Ch. 2/ })).toHaveAttribute('href', '/story/vol-2/chapter/2');
  });
});

describe('EntityPanel states', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [404, 'This entity has not been revealed yet at your current chapter.'],
    [500, 'Could not load this entity. Please try again.'],
  ])('explains a %s and can still be closed', async (status, message) => {
    mockApi([[/entities/, () => fail(status, 'X')]]);
    const onClose = vi.fn();
    render(<MemoryRouter><EntityPanel storyId="s1" entityId="e1" upToChapter={1} onClose={onClose} /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    await userEvent.click(screen.getByRole('button', { name: 'Close entity panel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
