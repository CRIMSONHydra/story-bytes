/**
 * The library page: upload, usage, and the stories list. In local mode it also holds the admin
 * token; with accounts everyone gets it for their own library, and admins see everyone's usage.
 */

import { useState } from 'react';

import type { AdminStory } from '../api/admin';
import { useApi } from '../hooks/useApi';
import { useAuth } from '../hooks/useAuth';
import AdminTokenField from './admin/AdminTokenField';
import StoriesTable from './admin/StoriesTable';
import UploadForm from './admin/UploadForm';
import UsagePanel from './admin/UsagePanel';
import './admin/admin.css';

interface LibraryProps {
  onNeedsToken: (needed: boolean) => void;
  tokenVersion: number;
}

function Library({ onNeedsToken, tokenVersion }: LibraryProps) {
  const [version, setVersion] = useState(0);
  // Both only ever go up, so their sum changes whenever either does.
  const { data, error, loading } = useApi<AdminStory[]>('/api/admin/stories', version + tokenVersion);
  const stories = data ?? [];
  const reload = () => setVersion((v) => v + 1);

  return (
    <>
      {/* Not remounted on a token change: it may be in the middle of an upload. */}
      <UploadForm stories={stories} onIngested={reload} onNeedsToken={onNeedsToken} refresh={tokenVersion} />
      <UsagePanel key={tokenVersion} />
      <StoriesTable stories={stories} loading={loading} error={error} onChanged={reload} />
    </>
  );
}

export default function AdminPage() {
  const { authMode } = useAuth();
  // Everything below is fetched again when the token changes.
  const [tokenVersion, setTokenVersion] = useState(0);
  const [needsToken, setNeedsToken] = useState(false);

  return (
    <div className="admin-page">
      <h2>Story Management</h2>
      {authMode === 'local' && (
        <AdminTokenField needed={needsToken} onChange={() => setTokenVersion((v) => v + 1)} />
      )}
      <Library tokenVersion={tokenVersion} onNeedsToken={setNeedsToken} />
    </div>
  );
}
