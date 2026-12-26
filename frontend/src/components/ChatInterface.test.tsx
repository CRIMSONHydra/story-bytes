import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ChatInterface from './ChatInterface';

const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));
const limit = () => screen.getByRole('combobox') as HTMLSelectElement;

describe('ChatInterface spoiler limit', () => {
  beforeEach(() => {
    // jsdom has no layout, so scrollIntoView is not implemented.
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal('fetch', vi.fn((url: string) =>
      url.endsWith('/api/chat')
        ? json({ answer: 'Because.', sources: [{ chapterOrder: 2, blockId: 'b1', title: 'Two' }] })
        : json([])));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.location.hash = '';
  });

  it('follows the reader to a new chapter or story, replacing a manual choice', async () => {
    const { rerender } = render(<ChatInterface storyId="s1" currentChapter={3} totalChapters={10} />);
    expect(limit().value).toBe('s1:3');

    await userEvent.selectOptions(limit(), 's1:7');
    expect(limit().value).toBe('s1:7');

    rerender(<ChatInterface storyId="s1" currentChapter={3} totalChapters={10} />);
    expect(limit().value).toBe('s1:7');

    rerender(<ChatInterface storyId="s1" currentChapter={4} totalChapters={10} />);
    expect(limit().value).toBe('s1:4');

    rerender(<ChatInterface storyId="s2" currentChapter={4} totalChapters={10} />);
    expect(limit().value).toBe('s2:4');
  });

  it('jumps to the cited block in reader mode', async () => {
    render(<ChatInterface storyId="s1" currentChapter={3} totalChapters={10} />);
    await userEvent.type(screen.getByRole('textbox'), 'why?');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Ch. 2' }));
    expect(window.location.hash).toBe('#block-b1');
  });
});
