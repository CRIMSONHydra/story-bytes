/**
 * A picture enlarged over the page. It is modal: focus moves in and back out again, Tab stays inside,
 * Escape or a click closes it, and no key reaches the page's shortcuts.
 */

import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import './Lightbox.css';

interface LightboxProps {
  src: string;
  label: string;
  caption?: string;
  onClose: () => void;
}

export default function Lightbox({ src, label, caption, onClose }: LightboxProps) {
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const opener = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, []);

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Escape') onClose();
    // The close button is the only thing to focus.
    else if (e.key === 'Tab') e.preventDefault();
  };

  return createPortal(
    // Preventing the mouse down keeps focus on the close button.
    <div className="lightbox" role="dialog" aria-modal="true" aria-label={label} onClick={onClose} onKeyDown={onKeyDown}
      onMouseDown={(e) => e.preventDefault()}>
      <button ref={closeRef} type="button" className="lightbox-close" aria-label="Close">&times;</button>
      <img src={src} alt={label} />
      {caption && <p>{caption}</p>}
    </div>,
    document.body,
  );
}
