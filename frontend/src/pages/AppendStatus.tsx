/** How the embedding of a pasted chapter is going. */

import { useJobPoll } from '../hooks/useJobPoll';

interface AppendStatusProps {
  jobId: string;
  order: number;
  blocks: number;
  onRetry: () => void;
}

export default function AppendStatus({ jobId, order, blocks, onRetry }: AppendStatusProps) {
  const { detail, missing, timedOut, restart } = useJobPoll(jobId);
  const status = detail?.job.status;

  if (status === 'failed' || status === 'cancelled' || missing) {
    const reason = detail?.job.error ?? status ?? 'the job is gone';
    return (
      <div className="cm-status" role="alert">
        Embedding of chapter {order} failed: {reason}{' '}
        {/* The same job id can come back, so read it afresh. */}
        <button type="button" onClick={() => { onRetry(); restart(); }}>Retry embedding</button>
      </div>
    );
  }
  let text = `Appended chapter ${order} — embedding ${blocks} block(s)…`;
  if (status === 'completed') text = `Chapter ${order} embedded and searchable.`;
  else if (timedOut) text = `Chapter ${order} is still being embedded. Reload later to check.`;
  return <p className="cm-status" role="status">{text}</p>;
}
