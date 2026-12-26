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

function Library({ onNeedsToken }: { onNeedsToken: (needed: boolean) => void }) {
  const [version, setVersion] = useState(0);
  const { data, error, loading } = useApi<AdminStory[]>('/api/admin/stories', version);
  const stories = data ?? [];
  const reload = () => setVersion((v) => v + 1);

  return (
    <>
      <UploadForm stories={stories} onIngested={reload} onNeedsToken={onNeedsToken} />
      <UsagePanel />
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
      <Library key={tokenVersion} onNeedsToken={setNeedsToken} />
    </div>
  );
}
