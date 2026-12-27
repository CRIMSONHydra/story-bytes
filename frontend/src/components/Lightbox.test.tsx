import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import Lightbox from './Lightbox';

describe('Lightbox', () => {
  const shortcut = vi.fn();
  afterEach(() => {
    window.removeEventListener('keydown', shortcut);
    shortcut.mockReset();
  });

  it('keeps Escape and the arrow keys from the page behind it', async () => {
    window.addEventListener('keydown', shortcut);
    const onClose = vi.fn();
    render(<Lightbox src="a.png" label="A map" onClose={onClose} />);
    await userEvent.keyboard('{ArrowLeft}{ArrowRight}{ArrowUp}{ArrowDown}{Escape}');
    expect(shortcut).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps focus inside when the picture or backdrop is pressed', () => {
    render(<Lightbox src="a.png" label="A map" onClose={() => {}} />);
    // false: the default action, which moves focus, was prevented.
    expect(fireEvent.mouseDown(screen.getByRole('img', { name: 'A map' }))).toBe(false);
    expect(fireEvent.mouseDown(screen.getByRole('dialog'))).toBe(false);
  });
});
