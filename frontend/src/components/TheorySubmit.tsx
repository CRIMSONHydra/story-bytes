/**
 * TheorySubmit (M19): paste a fan theory for a story; it's classified server-side so only
 * spoiler-safe chunks (≤ the reader's chapter) are ever retrievable in theory-mode chat. Submits
 * async (202 + submissionId) and polls until the classify job settles.
 */

import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../api/errors';
import { submitTheory, getSubmission, isTerminal } from '../api/theories';
import './TheorySubmit.css';

/** Consecutive failed status checks before giving up. */
const MAX_POLL_ERRORS = 5;

interface Props {
  storyId: string;
}

export function TheorySubmit({ storyId }: Props) {
  const [text, setText] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const mounted = useRef(true);

  const stopPolling = () => {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = null;
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stopPolling();
    };
  }, []);

  const poll = (submissionId: string) => {
    // The submission can be accepted after the form has gone.
    if (!mounted.current) return;
    stopPolling();
    let attempts = 0;
    let errors = 0;
    const finish = (message: string) => {
      stopPolling();
      setBusy(false);
      setStatus(message);
    };
    const tick = async () => {
      attempts += 1;
      try {
        const s = await getSubmission(submissionId);
        if (!mounted.current) return;
        errors = 0;
        if (isTerminal(s.status)) {
          finish(s.status === 'completed'
            ? `Done — ${s.chunksKept ?? 0} spoiler-safe snippet(s) added.`
            : `Failed: ${s.error ?? 'unknown error'}`);
          if (s.status === 'completed') setText('');
        } else if (attempts > 90) {
          finish('Still processing — check back later.');
        }
      } catch (err) {
        if (!mounted.current) return;
        errors += 1;
        if (errors >= MAX_POLL_ERRORS || attempts > 90) {
          finish(errorMessage(err, 'Could not check on your theory — check back later.'));
        }
      }
    };
    void tick();
    pollRef.current = setInterval(() => void tick(), 2000);
  };

  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setStatus('Classifying…');
    try {
      const res = await submitTheory(storyId, text, sourceUrl.trim() || undefined);
      poll(res.submissionId);
    } catch (err) {
      setBusy(false);
      const reason = err instanceof Error ? err.message : String(err);
      setStatus(errorMessage(err, `Submission failed: ${reason}`));
    }
  };

  return (
    <div className="theory-submit">
      <h4>Share a fan theory</h4>
      <p className="theory-hint">
        Paste a theory or discussion. It's classified so only parts about chapters you've read can ever
        surface — future spoilers are dropped.
      </p>
      <textarea aria-label="Fan theory text" rows={5} placeholder="Paste theory text…" value={text}
                onChange={(e) => setText(e.target.value)} />
      <input aria-label="Source URL (optional)" placeholder="Source URL (optional)" value={sourceUrl}
             onChange={(e) => setSourceUrl(e.target.value)} />
      <div className="theory-actions">
        <button type="button" onClick={submit} disabled={busy || !text.trim()}>
          {busy ? 'Classifying…' : 'Submit theory'}
        </button>
        {status && <span className="theory-status" role="status">{status}</span>}
      </div>
    </div>
  );
}
