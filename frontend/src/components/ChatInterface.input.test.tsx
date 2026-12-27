import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { mockApi } from '../test/api';
import ChatInterface from './ChatInterface';

const renderChat = () => {
  const calls = mockApi([
    [/series-chapters/, () => []],
    [/chapters$/, () => []],
    [/api\/chat$/, () => ({ answer: 'a'.repeat(9000), sources: [], images: [] })],
  ]);
  render(<ChatInterface storyId="s1" furthest={2} />);
  return calls;
};

describe('ChatInterface input', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('marks the selected mode as pressed', async () => {
    renderChat();
    const pressed = () => ['Recall', 'Hints', 'Theory']
      .map((name) => screen.getByRole('button', { name }).getAttribute('aria-pressed'));
    expect(pressed()).toEqual(['true', 'false', 'false']);
    await userEvent.click(screen.getByRole('button', { name: 'Hints' }));
    expect(pressed()).toEqual(['false', 'true', 'false']);
  });

  it('stays within the server caps: the question box and the history sent back', async () => {
    const calls = renderChat();
    const box = screen.getByRole('textbox', { name: 'Your question' });
    expect(box).toHaveAttribute('maxlength', '4000');
    const ask = async (question: string) => {
      await userEvent.type(box, question);
      await userEvent.click(screen.getByRole('button', { name: 'Send' }));
      await vi.waitFor(() => expect(box).toBeEnabled());
    };
    await ask('one');
    await ask('two');
    const sent = calls.filter((c) => c.path.endsWith('/api/chat')).at(-1)?.body as { history: { content: string }[] };
    expect(sent.history.map((t) => t.content.length)).toEqual([3, 8000]);
  });
});
