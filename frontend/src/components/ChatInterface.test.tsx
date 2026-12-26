import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setCurrentUserId } from '../api/user';
import { fail, mockApi } from '../test/api';
import ChatInterface from './ChatInterface';

const chapters = [0, 1, 4].map((n) => ({ chapter_id: `c${n}`, chapter_order: n, title: `Chapter ${n}` }));

const backend = (chat: () => unknown = () => ({
  answer: 'Because.', sources: [{ chapterOrder: 1, blockId: 'b1', title: 'One', storyId: 's0' }], images: [],
})) => mockApi([
  [/series-chapters/, () => []],
  [/stories\/s\d\/chapters/, () => chapters],
  [/POST .*\/api\/chat/, chat],
]);

const Where = () => {
  const { pathname, hash } = useLocation();
  return <output data-testid="where">{pathname + hash}</output>;
};

const view = (furthest: number | null, currentChapter?: number) => (
  <MemoryRouter>
    <ChatInterface storyId="s1" furthest={furthest} currentChapter={currentChapter} />
    <Where />
  </MemoryRouter>
);

const limit = () => screen.getByRole('combobox', { name: /spoiler limit/i }) as HTMLSelectElement;
const box = () => screen.getByRole('textbox', { name: 'Your question' });
const ask = async (question: string) => {
  await userEvent.type(box(), question);
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
};

describe('ChatInterface', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('limits spoilers to the furthest chapter read, listing the real chapters', async () => {
    backend();
    render(view(4, 1));
    await screen.findByRole('option', { name: 'Chapter 1 (current)' });
    expect(limit().value).toBe('s1:4');
    expect(screen.getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['s1:0', 's1:1', 's1:4']);
  });

  it('treats chapter 0 as a real boundary', async () => {
    const calls = backend();
    render(view(0));
    await ask('who?');
    expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({ storyId: 's1', currentChapter: 0 });
  });

  it('keeps a manual choice while the reader moves within the story', async () => {
    backend();
    const { rerender } = render(view(4, 1));
    await screen.findByRole('option', { name: 'Chapter 0' });
    await userEvent.selectOptions(limit(), 's1:0');
    rerender(view(4, 1));
    expect(limit().value).toBe('s1:0');
    rerender(view(4, 4));
    expect(limit().value).toBe('s1:0');
    rerender(<MemoryRouter><ChatInterface storyId="s2" furthest={4} currentChapter={4} /><Where /></MemoryRouter>);
    expect(limit().value).toBe('s2:4');
  });

  it.each([null, -1])('is disabled with a hint when nothing has been read (%s)', async (furthest) => {
    backend();
    render(view(furthest));
    expect(box()).toBeDisabled();
    expect(screen.getByText('Open the story and read at least one chapter first')).toBeInTheDocument();
    await screen.findByRole('option', { name: 'Chapter 1' });
    await userEvent.selectOptions(limit(), 's1:1');
    expect(box()).toBeEnabled();
  });

  it('sends the profile and the last 10 turns as history, without greeting or errors', async () => {
    setCurrentUserId('u-1');
    let n = 0;
    const calls = backend(() => {
      n += 1;
      return n === 2 ? fail(502, 'CHAT_PIPELINE_FAILED') : { answer: `a${n}`, sources: [] };
    });
    render(view(4));
    for (let i = 1; i <= 8; i += 1) await ask(`q${i}`);
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts[0].headers['x-user-id']).toBe('u-1');
    expect(posts[0].body).toMatchObject({ query: 'q1', history: [] });
    const history = (posts[7].body as { history: { role: string; content: string }[] }).history;
    expect(history).toHaveLength(10);
    expect(history.at(-1)).toEqual({ role: 'assistant', content: 'a7' });
    expect(history.map((t) => t.content)).not.toContain('q8');
    expect((posts[2].body as { history: unknown }).history).toEqual([
      { role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'q2' },
    ]);
  });

  it('navigates to a citation in the volume it came from', async () => {
    backend();
    render(view(4));
    await ask('why?');
    await userEvent.click(await screen.findByRole('button', { name: 'Ch. 1' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/story/s0/chapter/1#block-b1');
  });

  it.each([
    [429, 'CHAT_RATE_LIMITED', "You're sending messages quickly — wait a minute and try again."],
    [409, 'STORY_BUSY', 'This story is busy with a background job — try again when it finishes.'],
    [502, 'CHAT_PIPELINE_FAILED', 'Sorry, something went wrong. Please try again.'],
  ])('explains a %i', async (status, code, message) => {
    backend(() => fail(status, code));
    render(view(4));
    await ask('why?');
    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it('says so when the reading position could not be loaded', () => {
    backend();
    render(<MemoryRouter><ChatInterface storyId="s1" furthest={null} progressError /></MemoryRouter>);
    expect(screen.getByText("Couldn't load your reading position")).toBeInTheDocument();
    expect(screen.queryByText('Open the story and read at least one chapter first')).not.toBeInTheDocument();
    expect(box()).toBeDisabled();
  });

  it('never renders images from the answer text', async () => {
    backend(() => ({ answer: 'Look ![tracker](https://evil.example/x.png) here', sources: [] }));
    const { container } = render(view(4));
    await ask('why?');
    expect(await screen.findByText(/Look/)).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });

  it('keeps a half-written theory across a change of mode', async () => {
    backend();
    render(view(4));
    await userEvent.click(screen.getByRole('button', { name: 'Theory' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Fan theory text' }), 'Aria lies');
    await userEvent.click(screen.getByRole('button', { name: 'Recall' }));
    expect(screen.queryByRole('textbox', { name: 'Fan theory text' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Theory' }));
    expect(screen.getByRole('textbox', { name: 'Fan theory text' })).toHaveValue('Aria lies');
  });

  it('announces the conversation as a polite log', () => {
    backend();
    render(view(4));
    expect(screen.getByRole('log')).toHaveAttribute('aria-live', 'polite');
  });

  it('enlarges a source image in a modal that Escape closes', async () => {
    backend(() => ({ answer: 'Look.', sources: [], images: [{ assetId: 'a1', description: 'A map', href: 'm.png' }] }));
    render(view(4));
    await ask('map?');
    const thumb = await screen.findByRole('button', { name: 'Enlarge image: A map' });
    await userEvent.click(thumb);
    expect(screen.getByRole('dialog', { name: 'A map' })).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(thumb).toHaveFocus();
  });
});
