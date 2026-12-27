/** One story: its counts and actions, and inline editing of its series and volume number. */

import { useState } from 'react';
import { Link } from 'react-router-dom';

import { updateStorySeries, type AdminStory, type SeriesPatch } from '../../api/admin';
import { errorMessage } from '../../api/errors';

interface StoryRowProps {
  story: AdminStory;
  onBackfill: () => void;
  onDelete: () => void;
  onSaved: (needsRelink: boolean, movedSeries: boolean) => void;
}

export default function StoryRow({ story, onBackfill, onDelete, onSaved }: StoryRowProps) {
  const [draft, setDraft] = useState<{ series: string; volume: string } | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const edit = () => {
    setError('');
    setDraft({ series: story.series_title ?? '', volume: story.volume_number?.toString() ?? '' });
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft || saving) return;
    const seriesTitle = draft.series.trim() || null;
    const volumeNumber = draft.volume ? Number(draft.volume) : null;
    // Only what changed; null clears.
    const patch: SeriesPatch = {
      ...(seriesTitle === story.series_title ? {} : { seriesTitle }),
      ...(volumeNumber === story.volume_number ? {} : { volumeNumber }),
    };
    if (Object.keys(patch).length === 0) {
      setDraft(null);
      return;
    }
    setSaving(true);
    try {
      const { needsRelink } = await updateStorySeries(story.story_id, patch);
      setDraft(null);
      onSaved(needsRelink === true, 'seriesTitle' in patch);
    } catch (failure) {
      setError(errorMessage(failure, 'Could not save'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="admin-volume-row">
      <span className="admin-vol-title">{story.title}</span>
      {draft ? (
        <form className="admin-series-edit" onSubmit={save}>
          <input aria-label={`Series of ${story.title}`} placeholder="Series" value={draft.series} disabled={saving}
            onChange={(e) => setDraft({ ...draft, series: e.target.value })} />
          <input aria-label={`Volume of ${story.title}`} placeholder="Vol." type="number" min={1} step={1}
            value={draft.volume} disabled={saving} onChange={(e) => setDraft({ ...draft, volume: e.target.value })} />
          <button type="submit" className="manage-link" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
          <button type="button" className="manage-link" disabled={saving} onClick={() => setDraft(null)}>Cancel</button>
          {error && <span className="admin-error" role="alert">{error}</span>}
        </form>
      ) : (
        <>
          <span className="admin-vol-stat">{story.volume_number === null ? '' : `vol. ${story.volume_number}`}</span>
          <span className="admin-vol-stat">{story.chapter_count} ch</span>
          <span className="admin-vol-stat">{story.block_count} blocks</span>
          <span className="admin-vol-stat">{story.embedding_count} emb</span>
          <span className="admin-vol-stat">{story.asset_count} assets</span>
          <button type="button" className="manage-link" onClick={edit}>Edit series</button>
          <Link className="manage-link" to={`/story/${story.story_id}/manage`}>Chapters</Link>
          <button type="button" className="manage-link" onClick={onBackfill}>Backfill</button>
          <button type="button" className="delete-btn" onClick={onDelete}>Delete</button>
        </>
      )}
    </div>
  );
}
