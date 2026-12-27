import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fail, mockApi, position } from '../test/api';
import Reader from './Reader';

const chapters = [1, 2, 3].map((n) => ({ chapter_id: `c${n}`, chapter_order: n, title: `Title ${n}` }));
const chapter = (n: number) => ({
  ...chapters[n - 1], blocks: [{ block_id: `b${n}`, block_type: 'text', text_content: `Body ${n}` }],
});

const backend = (load: (n: number) => unknown = chapter) => mockApi([
  [/series-chapters/, () => []],
  [/progress/, (c) => (c.method === 'PUT' ? position((c.body as { chapterOrder: number }).chapterOrder) : position(null))],
  [/stories\/s1\/chapters$/, () => chapters],
  [/api\/chapters\/c\d/, (c) => load(Number(c.path.slice(-1)))],
  [/stories\/s1$/, () => ({ story_id: 's1', title: 'Saga', content_type: 'novel' })],
]);

const open = (path: string) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes><Route path="/story/:storyId/chapter/:chapterId" element={<Reader />} /></Routes>
  </MemoryRouter>,
);

describe('Reader', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows the chapter, saves the position, and links to Recap, Cast and Graph', async () => {
    const calls = backend();
    open('/story/s1/chapter/2');
    expect(await screen.findByText('Body 2')).toBeInTheDocument();
    await vi.waitFor(() => expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ chapterOrder: 2 }));
    for (const [name, page] of [['Recap', 'recap'], ['Cast', 'cast'], ['Graph', 'graph']]) {
      expect(screen.getByRole('link', { name })).toHaveAttribute('href', `/story/s1/${page}`);
    }
    await vi.waitFor(() =>
      expect((screen.getByRole('combobox', { name: /spoiler limit/i }) as HTMLSelectElement).value).toBe('s1:2'));
  });

  it('keeps the latest chapter when an earlier request answers last', async () => {
    let release = () => {};
    const calls = backend((n) => (n === 1
      ? new Promise((resolve) => { release = () => resolve(chapter(1)); })
      : chapter(n)));
    open('/story/s1/chapter/1');
    await userEvent.click(await screen.findByRole('button', { name: /next/i }));
    expect(await screen.findByText('Body 2')).toBeInTheDocument();
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText('Body 2')).toBeInTheDocument();
    expect(screen.queryByText('Body 1')).not.toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ chapterOrder: 2 }]);
  });

  it('scrolls to the cited block once loaded', async () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    backend();
    open('/story/s1/chapter/2#block-b2');
    await screen.findByText('Body 2');
    await vi.waitFor(() => expect(scroll.mock.instances.map((el) => (el as Element).id)).toContain('block-b2'));
  });

  it('scrolls to the top on a new chapter', async () => {
    const scroll = vi.spyOn(window, 'scrollTo');
    backend();
    open('/story/s1/chapter/1');
    await screen.findByText('Body 1');
    scroll.mockClear();
    await userEvent.click(screen.getByRole('button', { name: /next/i }));
    await screen.findByText('Body 2');
    expect(scroll).toHaveBeenCalledWith(0, 0);
  });

  it('shows an error when the chapter cannot be loaded', async () => {
    backend(() => fail(500, 'INTERNAL'));
    open('/story/s1/chapter/2');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load this chapter');
  });
});

describe('Reader reading position', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends furthestChapterOrder when the reader edits how far they have read', async () => {
    const calls = backend();
    open('/story/s1/chapter/2');
    await screen.findByText('Reading ch 2 · read up to ch 2');
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: /read up to/i }), '3');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body))
      .toContainEqual({ furthestChapterOrder: 3 }));
  });
});

describe('Reader chat across volumes', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the conversation when a citation opens another volume', async () => {
    mockApi([
      [/series-chapters/, () => []],
      [/progress/, () => position(2)],
      [/stories\/s\d\/chapters$/, () => chapters],
      [/api\/chapters\/c\d/, (c) => chapter(Number(c.path.slice(-1)))],
      [/POST .*\/api\/chat/, () => ({
        answer: 'In the first book.',
        sources: [{ storyId: 's0', chapterOrder: 1, blockId: 'b1', title: 'Title 1' }],
      })],
      [/stories\/s\d$/, () => ({ story_id: 's1', title: 'Saga', content_type: 'novel' })],
    ]);
    open('/story/s1/chapter/2');
    await screen.findByText('Body 2');
    await userEvent.click(screen.getByRole('button', { name: 'Theory' }));
    await userEvent.type(screen.getByPlaceholderText('Ask about theories...'), 'when?');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Ch. 1' }));

    expect(await screen.findByText('Body 1')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Recap' })).toHaveAttribute('href', '/story/s0/recap');
    expect(screen.getByText('when?')).toBeInTheDocument();
    expect(screen.getByText('In the first book.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Theory' })).toHaveClass('active');
  });

  it('says so when the reading position cannot be loaded', async () => {
    mockApi([
      [/series-chapters/, () => []],
      [/progress/, () => fail(500, 'INTERNAL')],
      [/chapters$/, () => chapters],
      [/api\/chapters\/c\d/, () => chapter(2)],
      [/stories\/s1$/, () => ({ story_id: 's1', title: 'Saga', content_type: 'novel' })],
    ]);
    open('/story/s1/chapter/2');
    expect(await screen.findByText("Couldn't load your reading position")).toBeInTheDocument();
  });

  it('keeps the chosen comic fit from one chapter to the next', async () => {
    mockApi([
      [/series-chapters/, () => []],
      [/progress/, () => position(null)],
      [/stories\/s1\/chapters$/, () => chapters],
      [/api\/chapters\/c\d/, (c) => ({
        ...chapter(Number(c.path.slice(-1))),
        blocks: [{ block_id: 'p', block_type: 'image', image_src: 'p.png' }],
      })],
      [/stories\/s1$/, () => ({ story_id: 's1', title: 'Saga', content_type: 'comic' })],
    ]);
    open('/story/s1/chapter/1');
    await userEvent.click(await screen.findByRole('button', { name: 'Fit Height' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Chapter' }), '2');
    expect(await screen.findByRole('heading', { name: 'Title 2' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Fit Width' })).toBeInTheDocument();
  });
});
