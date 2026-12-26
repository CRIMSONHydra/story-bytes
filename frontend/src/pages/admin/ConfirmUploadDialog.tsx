/**
 * A file with no chapter breaks is taken to be one chapter: the uploader says of which story, or that
 * it is a whole volume after all. A load that already saved something can only be resumed. Shown in
 * the page, not over it: it can be put off, and the token field stays within reach.
 */

import { useState } from 'react';

import { ApiError } from '../../api/client';
import { errorMessage } from '../../api/errors';
import { cancelJob, confirmJob, type ConfirmTarget, type IngestJob } from '../../api/jobs';

interface ConfirmUploadDialogProps {
  job: IngestJob;
  stories: { storyId: string; title: string }[];
  /** The job changed: read it again. */
  onDone: () => void;
  /** Close without answering; the upload stays waiting. */
  onLater: () => void;
}

/** A title the server made up from the chapter number, which depends on the story. */
const NUMBERED_TITLE = /^Chapter \d+$/;

const pinnedBy = (error: unknown): ConfirmTarget | undefined =>
  error instanceof ApiError && error.code === 'CONFIRM_TARGET_PINNED'
    ? (error.details as { target?: ConfirmTarget } | undefined)?.target
    : undefined;

export default function ConfirmUploadDialog({ job, stories, onDone, onLater }: ConfirmUploadDialogProps) {
  const { suggestion } = job;
  const candidates = suggestion?.candidates ?? [];
  const options = [
    ...candidates,
    ...stories.filter((s) => !candidates.some((c) => c.storyId === s.storyId)),
  ];
  const [storyId, setStoryId] = useState(suggestion?.targetStoryId ?? '');
  const [typed, setTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [refused, setRefused] = useState<ConfirmTarget>();

  const pinned = refused ?? (suggestion?.resumeOnly ? suggestion.target : undefined);
  const suggested = suggestion?.title ?? '';
  const title = typed
    ?? (NUMBERED_TITLE.test(suggested) && storyId !== suggestion?.targetStoryId ? '' : suggested);
  const titleOf = (id: string) => options.find((s) => s.storyId === id)?.title ?? 'the story';
  const candidate = candidates.find((c) => c.storyId === storyId);
  // Numbered as the server numbers its default title (appendedChapter.ts): the order it will get, plus
  // one. A story with no chapters gets order 1, so its first is "Chapter 2".
  const chapter = candidate ? `chapter ${(candidate.lastChapterOrder ?? 0) + 2}` : 'the next chapter';

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setFailure(null);
    try {
      await action();
      onDone();
    } catch (error) {
      // "Not awaiting confirmation": something else moved the job on.
      if (error instanceof ApiError && error.code === 'CONFLICT') onDone();
      setRefused(pinnedBy(error) ?? refused);
      setFailure(error);
      setBusy(false);
    }
  };
  const confirmAs = (target: ConfirmTarget) => void run(() => confirmJob(job.jobId, target));

  const failureText = failure === null ? null : errorMessage(
    failure, failure instanceof ApiError ? failure.message : 'Could not reach the server.');

  const question = () => {
    if (pinned) return <p>Part of this upload is already saved, so it can only be finished as it was started.</p>;
    if (!suggestion) {
      return (
        <p>
          This upload is waiting for confirmation. To see and answer it, save the admin token in the field
          at the top of this page.
        </p>
      );
    }
    return (
      <>
        <p>
          This file has no chapter breaks, so it looks like a single chapter.
          {storyId ? ` Add it as ${chapter} of ${titleOf(storyId)}?` : ' Add it to a story, or as a volume?'}
        </p>
        <label htmlFor="confirm-story">Story</label>
        <select id="confirm-story" value={storyId} onChange={(e) => setStoryId(e.target.value)}>
          {!suggestion.targetStoryId && <option value="" disabled>Choose a story</option>}
          {options.map((s) => <option key={s.storyId} value={s.storyId}>{s.title}</option>)}
        </select>
        <label htmlFor="confirm-title">Chapter title</label>
        <input id="confirm-title" placeholder="From the file name, or numbered" maxLength={500} value={title}
          onChange={(e) => setTyped(e.target.value)} />
      </>
    );
  };

  const resumeLabel = pinned?.as === 'chapter' ? `Resume into ${titleOf(pinned.storyId)}` : 'Resume as a volume';

  return (
    <section className="confirm-panel" aria-label="Confirm upload">
      {question()}
      {job.error && <p className="confirm-last-error">Last attempt: {job.error}</p>}
      {failureText && <p className="confirm-error" role="alert">{failureText}</p>}
      <div className="confirm-actions">
        {pinned && (
          <button type="button" disabled={busy} onClick={() => confirmAs(pinned)}>{resumeLabel}</button>
        )}
        {!pinned && suggestion && (
          <>
            <button type="button" disabled={busy || !storyId}
              onClick={() => confirmAs({ as: 'chapter', storyId, title: title.trim() || undefined })}>
              Add as chapter
            </button>
            <button type="button" disabled={busy} onClick={() => confirmAs({ as: 'volume' })}>
              It&apos;s a whole volume
            </button>
          </>
        )}
        <button type="button" className="confirm-cancel" disabled={busy}
          onClick={() => void run(() => cancelJob(job.jobId))}>
          Cancel upload
        </button>
        <button type="button" disabled={busy} onClick={onLater}>Decide later</button>
      </div>
    </section>
  );
}
