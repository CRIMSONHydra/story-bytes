import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ReadingPosition from './ReadingPosition';

const chapters = [1, 2, 3].map((n) => ({ chapter_id: `c${n}`, chapter_order: n, title: `Title ${n}` }));

const view = (current: number | null, furthest: number | null, save = vi.fn().mockResolvedValue(true)) => {
  render(<ReadingPosition current={current} furthest={furthest} chapters={chapters} onSetFurthest={save} />);
  return save;
};
const choose = async (order: string) => {
  await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
  await userEvent.selectOptions(screen.getByRole('combobox', { name: /read up to/i }), order);
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
};

describe('ReadingPosition', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows both positions', () => {
    view(1, 3);
    expect(screen.getByText('Reading ch 1 · read up to ch 3')).toBeInTheDocument();
  });

  it.each([null, -1])('says when nothing is read (%s)', (n) => {
    view(n, n);
    expect(screen.getByText('Nothing read yet')).toBeInTheDocument();
  });

  it('raises furthest without asking', async () => {
    const confirm = vi.fn();
    vi.stubGlobal('confirm', confirm);
    const save = view(1, 2);
    await choose('3');
    expect(save).toHaveBeenCalledWith(3);
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([true, false])('confirms before lowering (%s)', async (answer) => {
    vi.stubGlobal('confirm', vi.fn(() => answer));
    const save = view(3, 3);
    await choose('1');
    expect(save.mock.calls).toEqual(answer ? [[1]] : []);
  });

  it('says when the change was not saved', async () => {
    view(1, 2, vi.fn().mockResolvedValue(false));
    await choose('3');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save');
  });

  it('takes no further choice while a save is pending, and allows a retry after a failed one', async () => {
    let finish: (saved: boolean) => void = () => undefined;
    view(1, 1, vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; })));
    await choose('3');
    expect(screen.getByRole('combobox', { name: /read up to/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    await act(async () => finish(false));
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save');
  });
});
