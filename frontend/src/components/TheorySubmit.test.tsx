import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getSubmission, submitTheory } from '../api/theories';
import { TheorySubmit } from './TheorySubmit';

vi.mock('../api/theories', () => ({
  submitTheory: vi.fn(),
  getSubmission: vi.fn(),
  isTerminal: (status: string) => status === 'completed' || status === 'failed',
}));

const queued = { submissionId: 't', status: 'queued' };
const running = { submissionId: 't', status: 'active', chunksKept: null, error: null, createdAt: '' } as const;

const submit = async () => {
  fireEvent.change(screen.getByRole('textbox', { name: 'Fan theory text' }), { target: { value: 'A theory about the lighthouse keeper' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Submit theory' })); });
};
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('TheorySubmit polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(submitTheory).mockReset().mockResolvedValue(queued);
    vi.mocked(getSubmission).mockReset().mockResolvedValue(running);
  });
  afterEach(() => vi.useRealTimers());

  it('never starts polling if unmounted while submitting', async () => {
    let accept = () => {};
    vi.mocked(submitTheory).mockReturnValue(new Promise((resolve) => { accept = () => resolve(queued); }));
    const { unmount } = render(<TheorySubmit storyId="s1" />);
    await submit();
    unmount();
    await act(async () => accept());
    await wait(10_000);
    expect(getSubmission).not.toHaveBeenCalled();
  });

  it('stops polling on unmount', async () => {
    const { unmount } = render(<TheorySubmit storyId="s1" />);
    await submit();
    await wait(2000);
    unmount();
    const polls = vi.mocked(getSubmission).mock.calls.length;
    await wait(10_000);
    expect(getSubmission).toHaveBeenCalledTimes(polls);
  });

  it('asks for 20 characters before sending anything', async () => {
    render(<TheorySubmit storyId="s1" />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Fan theory text' }), { target: { value: '  too short  ' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Submit theory' })); });
    expect(screen.getByRole('status')).toHaveTextContent('at least 20 characters');
    expect(submitTheory).not.toHaveBeenCalled();
  });

  it('bounds each check, so a stalled one cannot stop the polling', async () => {
    vi.mocked(getSubmission).mockReturnValue(new Promise(() => {}));
    render(<TheorySubmit storyId="s1" />);
    await submit();
    expect(getSubmission).toHaveBeenCalledWith(expect.any(String), expect.any(AbortSignal));
  });

  it('does not check again while a check is still unanswered', async () => {
    vi.mocked(getSubmission).mockReturnValue(new Promise(() => {}));
    render(<TheorySubmit storyId="s1" />);
    await submit();
    await wait(10_000);
    expect(getSubmission).toHaveBeenCalledTimes(1);
  });

  it.each(['completed', 'failed'] as const)('stops polling once %s', async (status) => {
    vi.mocked(getSubmission).mockResolvedValue({ ...running, status });
    render(<TheorySubmit storyId="s1" />);
    await submit();
    await wait(10_000);
    expect(getSubmission).toHaveBeenCalledTimes(1);
  });

  it('gives up after repeated errors', async () => {
    vi.mocked(getSubmission).mockRejectedValue(new Error('down'));
    render(<TheorySubmit storyId="s1" />);
    await submit();
    await wait(60_000);
    expect(getSubmission).toHaveBeenCalledTimes(5);
    expect(screen.getByRole('status')).toHaveTextContent('Could not check on your theory');
  });

  it('keeps going through an occasional error', async () => {
    vi.mocked(getSubmission)
      .mockRejectedValueOnce(new Error('blip'))
      .mockResolvedValue({ ...running, status: 'completed', chunksKept: 2 });
    render(<TheorySubmit storyId="s1" />);
    await submit();
    await wait(4000);
    expect(screen.getByRole('status')).toHaveTextContent('2 spoiler-safe snippet(s) added');
  });

  it('says why a submission failed and lets it be tried again', async () => {
    vi.mocked(submitTheory).mockRejectedValue(new Error('offline'));
    render(<TheorySubmit storyId="s1" />);
    await submit();
    expect(screen.getByRole('status')).toHaveTextContent('Submission failed: offline');
    expect(screen.getByRole('button', { name: 'Submit theory' })).toBeEnabled();
  });
});
