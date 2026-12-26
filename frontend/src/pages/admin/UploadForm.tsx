/**
 * Upload a book and follow its ingest job, which survives a reload. A file without chapter breaks
 * waits for the uploader's answer (PendingUploads).
 */

import { useRef, useState } from 'react';

import type { AdminStory } from '../../api/admin';
import { errorMessage } from '../../api/errors';
import { isTerminal, JOBS_PATH, submitIngest, type IngestFields, type IngestJob } from '../../api/jobs';
import { JOB_STORAGE_KEY } from '../../api/session';
import { useApi } from '../../hooks/useApi';
import { useJobPoll, type JobPoll } from '../../hooks/useJobPoll';
import PendingUploads from './PendingUploads';

const EMPTY: Required<IngestFields> = { seriesTitle: '', volumeNumber: '', targetStoryId: '', title: '' };

interface UploadFormProps {
  stories: AdminStory[];
  onIngested: () => void;
}

export default function UploadForm({ stories, onIngested }: UploadFormProps) {
  const [file, setFile] = useState<File | null>(null);
  const [fields, setFields] = useState(EMPTY);
  const [jobId, setJobId] = useState(() => localStorage.getItem(JOB_STORAGE_KEY));
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  /** The waiting upload whose panel is open. */
  const [openId, setOpenId] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const { data: recent } = useApi<{ jobs: IngestJob[] }>(JOBS_PATH, version);

  const onUpdate = ({ detail, missing }: JobPoll) => {
    if (missing) {
      localStorage.removeItem(JOB_STORAGE_KEY);
      setJobId(null);
      setNotice('The earlier upload job no longer exists.');
      return;
    }
    if (detail?.job.status === 'awaiting_confirmation') {
      setOpenId(detail.job.jobId);
      setVersion((v) => v + 1);
    }
    if (!detail || !isTerminal(detail.job.status)) return;
    localStorage.removeItem(JOB_STORAGE_KEY);
    if (detail.job.status !== 'completed') return;
    setFile(null);
    setFields(EMPTY);
    if (fileInput.current) fileInput.current.value = '';
    onIngested();
  };
  const { detail, timedOut, restart } = useJobPoll(jobId, onUpdate);
  const job = detail?.job;

  // A waiting upload does not hold up the next one: it stays listed until answered.
  const waiting = job?.status === 'awaiting_confirmation';
  const running = jobId !== null && !timedOut && !waiting && !(job && isTerminal(job.status));
  const locked = uploading || running;

  const listed = recent?.jobs?.filter((j) => j.status === 'awaiting_confirmation') ?? [];
  // The followed job is shown even when the list cannot be read (no admin token).
  const pending = waiting && !listed.some((j) => j.jobId === job.jobId) ? [job, ...listed] : listed;

  /** After an answer, follow the job that was answered, unless another is still being followed. */
  const answered = (id: string) => {
    setOpenId(null);
    setVersion((v) => v + 1);
    if (running) return;
    localStorage.setItem(JOB_STORAGE_KEY, id);
    setNotice('');
    setJobId(id);
    restart();
  };

  const set = (name: keyof IngestFields) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setFields((f) => ({ ...f, [name]: e.target.value }));
  const series = [...new Set(stories.flatMap((s) => s.series_title ?? []))];

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file || locked) return;
    setUploading(true);
    setJobId(null);
    setNotice('Uploading…');
    try {
      const accepted = await submitIngest(file, { ...fields, title: fields.targetStoryId ? fields.title : '' });
      localStorage.setItem(JOB_STORAGE_KEY, accepted.jobId);
      setNotice(accepted.deduplicated ? 'This file was uploaded before — showing that job.' : '');
      setJobId(accepted.jobId);
      restart();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      setNotice(errorMessage(error, `Upload failed: ${reason}`));
    } finally {
      setUploading(false);
    }
  };

  let status = notice;
  if (timedOut) status = 'Still processing — stopped polling. Reload the page to resume tracking.';
  else if (job) status = `Job ${job.status}${job.error ? `: ${job.error}` : ''}`;

  return (
    <div className="admin-upload">
      <h3>Ingest New Story</h3>
      <form onSubmit={submit} className="upload-fields">
        <label htmlFor="upload-file">File</label>
        <input id="upload-file" ref={fileInput} type="file" accept=".epub,.cbz,.cbr,.txt,.md,.pdf"
          onChange={(e) => setFile(e.target.files?.[0] ?? null)} disabled={locked} />
        <label htmlFor="upload-series">Series title</label>
        <input id="upload-series" list="upload-series-list" placeholder="Auto-detect" value={fields.seriesTitle}
          onChange={set('seriesTitle')} disabled={locked} />
        <datalist id="upload-series-list">
          {series.map((s) => <option key={s} value={s} />)}
        </datalist>
        <label htmlFor="upload-volume">Volume number</label>
        <input id="upload-volume" type="number" min={1} step={1} value={fields.volumeNumber}
          onChange={set('volumeNumber')} disabled={locked} />
        <label htmlFor="upload-target">Append to story</label>
        <select id="upload-target" className="series-select" value={fields.targetStoryId}
          onChange={set('targetStoryId')} disabled={locked}>
          <option value="">No — new upload</option>
          {stories.map((s) => <option key={s.story_id} value={s.story_id}>{s.title}</option>)}
        </select>
        {fields.targetStoryId && (
          <>
            <label htmlFor="upload-title">Chapter title</label>
            <input id="upload-title" placeholder="From the file" maxLength={500} value={fields.title}
              onChange={set('title')} disabled={locked} />
          </>
        )}
        <button type="submit" disabled={!file || locked}>{locked ? 'Processing...' : 'Upload & Ingest'}</button>
      </form>
      {status && <p className="upload-status">{status}</p>}
      {!!detail?.events.length && (
        <ul className="upload-events" aria-label="Ingestion progress">
          {detail.events.map((e, i) => (
            <li key={i} className={`upload-event upload-event--${e.event}`}>
              <span className="upload-event__stage">{e.stage ?? e.event}</span>
              {e.message && <span className="upload-event__msg">{e.message}</span>}
            </li>
          ))}
        </ul>
      )}
      <p className="upload-hint">
        Async pipeline: upload returns immediately; extract → embed → tag images → enrich run in the
        background (poll shown above).
      </p>
      <PendingUploads
        jobs={pending}
        stories={stories.map((s) => ({ storyId: s.story_id, title: s.title }))}
        openId={openId}
        onOpen={setOpenId}
        onAnswered={answered}
      />
    </div>
  );
}
