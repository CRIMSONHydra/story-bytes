/**
 * CastPage (M17): revealed characters at the reader's current chapter, each with a generated portrait
 * or a generate button. Boundary comes from the reader's saved progress, so no post-boundary
 * character (or appearance) is ever shown. Click a portrait to enlarge (lightbox).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import Lightbox from '../components/Lightbox';
import { ownerErrorMessage } from '../api/errors';
import { useAuth } from '../hooks/useAuth';
import { useProgress } from '../hooks/useProgress';
import { listCast, generateEntityImage, generatedImageUrl, type CastMember } from '../api/cast';
import './CastPage.css';

export default function CastPage() {
  const { storyId } = useParams<{ storyId: string }>();
  const { authMode } = useAuth();
  const { furthest, loading, error: progressError } = useProgress(storyId);
  // null until something has been read: there is no boundary then, and nothing to ask for.
  const boundary = furthest !== null && furthest >= 0 ? furthest : null;
  // A cast, and an error, belong to the story and boundary they were asked for.
  const scope = `${storyId}:${boundary}`;
  const shown = useRef(scope);
  useEffect(() => {
    shown.current = scope;
  }, [scope]);
  const [answer, setAnswer] = useState<{ scope: string; cast: CastMember[] } | null>(null);
  const [failure, setFailure] = useState<{ scope: string; message: string } | null>(null);
  const loaded = answer?.scope === scope;
  const cast = loaded ? answer.cast : [];
  const error = failure?.scope === scope ? failure.message : null;
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [lightbox, setLightbox] = useState<{ src: string; name: string } | null>(null);

  const refresh = useCallback(() => {
    if (!storyId || boundary === null) return;
    const asked = `${storyId}:${boundary}`;
    listCast(storyId, boundary)
      .then((d) => { if (shown.current === asked) setAnswer({ scope: asked, cast: d.cast }); })
      .catch((err: unknown) => {
        if (shown.current === asked) setFailure({ scope: asked, message: ownerErrorMessage(err, 'Failed to load cast', authMode) });
      });
  }, [storyId, boundary, authMode]);

  useEffect(refresh, [refresh]);

  const generate = async (m: CastMember) => {
    if (!storyId || boundary === null) return;
    setBusy((b) => ({ ...b, [m.entityId]: 'Generating…' }));
    try {
      const res = await generateEntityImage(storyId, m.entityId, boundary);
      if (res.status === 'ready') refresh();
      else setBusy((b) => ({ ...b, [m.entityId]: res.reason ?? res.status }));
    } catch (err) {
      setBusy((b) => ({ ...b, [m.entityId]: ownerErrorMessage(err, 'Failed', authMode) }));
    }
  };

  return (
    <div className="cast-page">
      <p><Link to="/">&larr; Home</Link></p>
      <h2>Cast {boundary !== null && <span className="cast-boundary">(as of chapter {boundary})</span>}</h2>
      {error && <p role="alert">{error}</p>}
      {progressError !== null && <p role="alert">Could not load your reading progress.</p>}
      {!loading && progressError === null && boundary === null && <p>Start reading to see characters</p>}
      {cast.length === 0 && loaded && <p>No characters revealed yet.</p>}

      <div className="cast-grid">
        {cast.map((m) => (
          <div key={m.entityId} className="cast-card">
            {m.hasImage && m.imageId ? (
              <button
                type="button"
                className="image-button cast-portrait-button"
                aria-label={`Enlarge portrait of ${m.name}`}
                onClick={() => m.imageId && setLightbox({ src: generatedImageUrl(m.imageId), name: m.name })}
              >
                <img className="cast-portrait" src={generatedImageUrl(m.imageId)} alt={`Portrait of ${m.name}`} />
              </button>
            ) : (
              <div className="cast-placeholder">
                <button type="button" onClick={() => generate(m)} disabled={busy[m.entityId] === 'Generating…'}>
                  {busy[m.entityId] ?? 'Generate portrait'}
                </button>
              </div>
            )}
            <span className="cast-name">{m.name}</span>
          </div>
        ))}
      </div>

      {lightbox && (
        <Lightbox src={lightbox.src} label={`Portrait of ${lightbox.name}`} onClose={() => setLightbox(null)} />
      )}
    </div>
  );
}
