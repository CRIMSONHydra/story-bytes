import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fail, mockApi, position } from '../test/api';
import CastPage from './CastPage';

const renderPage = () => render(
  <MemoryRouter initialEntries={['/story/s1/cast']}>
    <Routes><Route path="/story/:storyId/cast" element={<CastPage />} /></Routes>
  </MemoryRouter>,
);

const renderCast = (furthest: number | null) => {
  const calls = mockApi([
    [/progress/, () => position(furthest)],
    [/cast/, () => ({ cast: [{ entityId: 'e', name: 'Aria', entityType: 'character', hasImage: false, imageId: null }] })],
  ]);
  renderPage();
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

  it('shows why the cast could not be loaded', async () => {
    mockApi([[/progress/, () => position(3)], [/cast/, () => fail(500, 'INTERNAL', 'Cast is down')]]);
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load cast');
  });

  it('says what to do when the admin token is missing', async () => {
    mockApi([[/progress/, () => position(3)], [/cast/, () => fail(401, 'UNAUTHORIZED')]]);
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Save the admin token on the Admin page.');
  });

  it('opens a portrait as a modal, closes on Escape and gives focus back', async () => {
    mockApi([
      [/progress/, () => position(3)],
      [/cast/, () => ({ cast: [{ entityId: 'e', name: 'Aria', entityType: 'character', hasImage: true, imageId: 'i1' }] })],
    ]);
    renderPage();
    const portrait = await screen.findByRole('button', { name: 'Enlarge portrait of Aria' });
    await userEvent.click(portrait);
    const dialog = screen.getByRole('dialog', { name: 'Portrait of Aria' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const close = screen.getByRole('button', { name: 'Close' });
    expect(close).toHaveFocus();
    await userEvent.tab();
    expect(close).toHaveFocus();
    await userEvent.tab({ shift: true });
    expect(close).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(portrait).toHaveFocus();
  });

  it("does not leave one story's cast on screen for an unread one", async () => {
    mockApi([
      [/s1\/progress/, () => position(3)],
      [/s2\/progress/, () => position(null)],
      [/cast/, () => ({ cast: [{ entityId: 'e', name: 'Aria', entityType: 'character', hasImage: false, imageId: null }] })],
    ]);
    render(
      <MemoryRouter initialEntries={['/story/s1/cast']}>
        <Link to="/story/s2/cast">other</Link>
        <Routes><Route path="/story/:storyId/cast" element={<CastPage />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Aria')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'other' }));
    expect(await screen.findByText('Start reading to see characters')).toBeInTheDocument();
    expect(screen.queryByText('Aria')).not.toBeInTheDocument();
  });
});
