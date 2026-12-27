import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fail, mockApi, position } from '../test/api';
import ChatPage from './ChatPage';

const volume = (id: string, n: number, numbered = true) => ({
  story_id: id, story_title: `Saga ${n}`, volume_number: numbered ? n : null,
  chapters: [{ chapter_order: 1, title: `V${n} One` }, { chapter_order: 2, title: `V${n} Two` }],
});

const show = (furthest: number | null, progress: () => unknown = () => position(furthest)) => {
  mockApi([
    [/progress/, progress],
    [/series-chapters/, () => [volume('v2', 2), volume('v1', 1)]],
    [/\/chapters$/, () => volume('v1', 1).chapters],
    [/api\/stories$/, () => [{ story_id: 'v1', title: 'Saga 1', series_title: 'Saga', volume_number: 1 }]],
  ]);
  render(<MemoryRouter><ChatPage /></MemoryRouter>);
};

const choose = async () => {
  await screen.findByRole('option', { name: 'Saga 1' });
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Story' }), 'v1');
};

describe('ChatPage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('requires a story: no general chat', async () => {
    show(2);
    await screen.findByRole('option', { name: 'Saga 1' });
    expect(screen.queryByText(/general chat/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it("defaults to the chosen story's furthest chapter, volumes in order", async () => {
    show(1);
    await choose();
    await screen.findByRole('option', { name: 'V2 Two' });
    const limit = screen.getByRole('combobox', { name: /spoiler limit/i }) as HTMLSelectElement;
    await vi.waitFor(() => expect(limit.value).toBe('v1:1'));
    expect(screen.getAllByRole('group').map((g) => g.getAttribute('label'))).toEqual(['Vol. 1', 'Vol. 2']);
  });

  it('names an unnumbered volume by its title', async () => {
    mockApi([
      [/progress/, () => position(1)],
      [/series-chapters/, () => [volume('v1', 1), volume('v2', 2, false)]],
      [/api\/stories$/, () => [{ story_id: 'v1', title: 'Saga 1', series_title: 'Saga', volume_number: 1 }]],
    ]);
    render(<MemoryRouter><ChatPage /></MemoryRouter>);
    await choose();
    await screen.findByRole('option', { name: 'V2 Two' });
    expect(screen.getAllByRole('group').map((g) => g.getAttribute('label'))).toEqual(['Vol. 1', 'Saga 2']);
  });

  it('does not call a story unread when its position cannot be loaded', async () => {
    show(null, () => fail(500, 'INTERNAL'));
    await choose();
    expect(await screen.findByText("Couldn't load your reading position")).toBeInTheDocument();
  });

  it('is disabled with a hint for an unread story', async () => {
    show(null);
    await choose();
    expect(await screen.findByText('Open the story and read at least one chapter first')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toBeDisabled();
  });

  it('keeps the conversation across volumes, sending on only what is within the limit', async () => {
    const calls = mockApi([
      [/progress/, () => position(2)],
      [/series-chapters/, () => [volume('v1', 1), volume('v2', 2)]],
      [/\/chapters$/, () => volume('v1', 1).chapters],
      [/api\/stories$/, () => [
        { story_id: 'v1', title: 'Saga 1', series_title: 'Saga', volume_number: 1 },
        { story_id: 'v2', title: 'Saga 2', series_title: 'Saga', volume_number: 2 },
      ]],
      [/api\/chat/, () => ({ answer: 'She left.' })],
    ]);
    render(<MemoryRouter><ChatPage /></MemoryRouter>);
    const pick = async (story: string) => {
      await screen.findByRole('option', { name: 'Saga 2' });
      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Story' }), story);
      await vi.waitFor(() => expect(screen.getByRole('textbox', { name: 'Your question' })).toBeEnabled());
    };
    const ask = async (question: string) => {
      await userEvent.type(screen.getByRole('textbox', { name: 'Your question' }), question);
      await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    };
    const history = () => (calls.filter((c) => c.path.includes('/api/chat')).at(-1)?.body as { history: unknown[] }).history;

    await pick('v2');
    await ask('about two');
    await screen.findByText('She left.');
    await pick('v1');
    expect(screen.getByText('about two')).toBeInTheDocument();
    // Said about volume 2: beyond a limit set in volume 1.
    await ask('about one');
    await vi.waitFor(() => expect(screen.getAllByText('She left.')).toHaveLength(2));
    expect(history()).toEqual([]);
    await pick('v2');
    await ask('again');
    await vi.waitFor(() => expect(screen.getAllByText('She left.')).toHaveLength(3));
    expect(history()).toHaveLength(4);
  });
});
