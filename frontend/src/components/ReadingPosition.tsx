/** Where the reader is and how far they have read (the default spoiler limit), which they can edit. */

import { useState } from 'react';

import type { ChapterRef } from '../api/types';
import './ReadingPosition.css';

interface ReadingPositionProps {
  current: number | null;
  furthest: number | null;
  chapters: ChapterRef[];
  /** Resolves to whether it was saved. */
  onSetFurthest: (order: number) => Promise<boolean>;
}

export default function ReadingPosition({ current, furthest, chapters, onSetFurthest }: ReadingPositionProps) {
  // The chapter picked in the editor; null while not editing.
  const [picked, setPicked] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const read = furthest !== null && furthest >= 0 ? furthest : null;
  const summary = read === null
    ? 'Nothing read yet'
    : `Reading ch ${current !== null && current >= 0 ? current : read} · read up to ch ${read}`;

  const save = async (order: number) => {
    if (read !== null && order < read
      && !confirm(`Lower how far you've read to ch ${order}? Later chapters count as unread again.`)) return;
    setFailed(false);
    setSaving(true);
    const saved = order === read || await onSetFurthest(order);
    setSaving(false);
    if (saved) setPicked(null);
    else setFailed(true);
  };

  return (
    <div className="reading-position">
      <span>{summary}</span>
      {picked === null ? (
        <button type="button" disabled={chapters.length === 0}
          onClick={() => { setFailed(false); setPicked(read ?? chapters[0].chapter_order); }}>
          Edit
        </button>
      ) : (
        <>
          <label>
            Read up to{' '}
            <select aria-label="Read up to" value={picked} disabled={saving}
              onChange={(e) => setPicked(Number(e.target.value))}>
              {!chapters.some((c) => c.chapter_order === picked) && <option value={picked}>Ch. {picked}</option>}
              {chapters.map((c) => (
                <option key={c.chapter_id} value={c.chapter_order}>ch {c.chapter_order}: {c.title}</option>
              ))}
            </select>
          </label>
          <button type="button" disabled={saving} onClick={() => void save(picked)}>{saving ? 'Saving…' : 'Save'}</button>
          <button type="button" onClick={() => setPicked(null)}>Cancel</button>
        </>
      )}
      {failed && <span className="reading-position-error" role="alert">Could not save. Try again.</span>}
    </div>
  );
}
