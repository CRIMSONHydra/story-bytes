/** Uploads waiting to be told what they are. Choosing one opens its confirmation beneath it. */

import type { IngestJob } from '../../api/jobs';
import ConfirmUploadDialog from './ConfirmUploadDialog';

interface PendingUploadsProps {
  jobs: IngestJob[];
  stories: { storyId: string; title: string }[];
  openId: string | null;
  onOpen: (jobId: string | null) => void;
  /** The upload was confirmed or cancelled, or had already moved on. */
  onAnswered: (jobId: string) => void;
}

export default function PendingUploads({ jobs, stories, openId, onOpen, onAnswered }: PendingUploadsProps) {
  if (jobs.length === 0) return null;

  const suggested = ({ suggestion }: IngestJob): string | null => {
    const target = suggestion?.resumeOnly ? suggestion.target : undefined;
    if (target?.as === 'volume') return 'a new volume';
    const id = target?.storyId ?? suggestion?.targetStoryId;
    const found = suggestion?.candidates.find((c) => c.storyId === id) ?? stories.find((s) => s.storyId === id);
    return found?.title ?? null;
  };

  return (
    <div className="pending-uploads">
      <h4>Waiting for your answer</h4>
      <ul>
        {jobs.map((job) => {
          const open = job.jobId === openId;
          const target = suggested(job);
          return (
            <li key={job.jobId}>
              <button type="button" className="pending-item" aria-expanded={open}
                onClick={() => onOpen(open ? null : job.jobId)}>
                <strong>{job.filename ?? 'Upload'}</strong>
                <span>uploaded {new Date(job.createdAt).toLocaleString()}</span>
                {target && <span>for {target}</span>}
                {job.suggestion?.resumeOnly && <span className="pending-badge">resume only</span>}
              </button>
              {open && (
                <ConfirmUploadDialog job={job} stories={stories}
                  onDone={() => onAnswered(job.jobId)} onLater={() => onOpen(null)} />
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
