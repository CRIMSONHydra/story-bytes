import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fail, mockApi, position } from '../test/api';
import StoryList from './StoryList';

const story = (id: string, title: string, volume_number: number | null = null) => ({
  story_id: id, title, authors: ['A'], language: 'en', content_type: 'novel', volume_number, series_title: null as string | null,
});

const show = (stories: unknown[], progress: (id: string) => unknown) => {
  mockApi([
    [/progress/, (c) => progress(c.path.split('/')[3])],
    [/api\/stories$/, () => stories],
  ]);
  render(<MemoryRouter><StoryList /></MemoryRouter>);
};

describe('StoryList', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('continues at the current chapter, not the furthest', async () => {
    show([story('s1', 'Solo')], () => position(2, 7));
    expect(await screen.findByText('Continue: Chapter 2')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Solo/ })).toHaveAttribute('href', '/story/s1/chapter/2');
  });

  it('falls back to the furthest chapter when there is no current one', async () => {
    show([story('s1', 'Solo')], () => position(null, 7));
    expect(await screen.findByText('Continue: Chapter 7')).toBeInTheDocument();
  });

  it('offers to continue at chapter 0, and not at all when unread', async () => {
    show([story('s1', 'Zero'), story('s2', 'Unread')], (id) => position(id === 's1' ? 0 : null));
    expect(await screen.findByText('Continue: Chapter 0')).toBeInTheDocument();
    expect(screen.getAllByText(/Continue:/)).toHaveLength(1);
  });

  it('orders volumes by volume number, unnumbered last', async () => {
    show([
      story('x', 'Saga Vol. 1 Extra'), story('b', 'Saga Vol. 10', 10), story('a', 'Saga Vol. 2', 2),
    ], () => position(null));
    await userEvent.click(await screen.findByRole('button', { name: 'Saga' }));
    expect(screen.getAllByRole('link', { name: /Saga Vol/ }).map((l) => l.getAttribute('href'))).toEqual([
      '/story/a/chapter/0', '/story/b/chapter/0', '/story/x/chapter/0',
    ]);
  });

  it('groups by the series title when there is one, and labels only numbered volumes', async () => {
    show([
      { ...story('a', 'The Fall', 1), series_title: 'Saga' },
      { ...story('b', 'The Rise'), series_title: 'Saga' },
    ], () => position(null));
    await userEvent.click(await screen.findByRole('button', { name: 'Saga' }));
    expect(screen.getByText('Vol. 1')).toBeInTheDocument();
    expect(screen.getAllByText(/^Vol\./)).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'The Rise' })).toBeInTheDocument();
  });

  it('shows an error when the stories cannot be loaded', async () => {
    mockApi([[/api\/stories$/, () => fail(500, 'INTERNAL')]]);
    render(<MemoryRouter><StoryList /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your stories.');
  });

  it('opens and closes a series from the keyboard', async () => {
    show([story('a', 'Saga Vol. 1', 1), story('b', 'Saga Vol. 2', 2)], () => position(null));
    const toggle = await screen.findByRole('button', { name: /Saga/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    toggle.focus();
    await userEvent.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('link', { name: /Saga Vol. 2/ })).toBeInTheDocument();
    await userEvent.keyboard(' ');
    expect(screen.queryByRole('link', { name: /Saga Vol. 2/ })).not.toBeInTheDocument();
  });
});
