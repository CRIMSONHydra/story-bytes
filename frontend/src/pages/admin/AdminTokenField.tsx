/** The server's ADMIN_TOKEN, kept in this browser and sent with every request. */

import { useState } from 'react';

import { getAdminToken, setAdminToken } from '../../api/client';

interface AdminTokenFieldProps {
  onChange: () => void;
  /** An upload is waiting that cannot be answered without the token. */
  needed?: boolean;
}

export default function AdminTokenField({ onChange, needed }: AdminTokenFieldProps) {
  const [token, setToken] = useState(() => getAdminToken() ?? '');
  const [shown, setShown] = useState(false);

  const store = (value: string) => {
    setAdminToken(value || null);
    setToken(value);
    onChange();
  };

  return (
    <form className="admin-token" onSubmit={(e) => { e.preventDefault(); store(token.trim()); }}>
      <label htmlFor="admin-token">Admin token</label>
      <input id="admin-token" type={shown ? 'text' : 'password'} autoComplete="off" value={token}
        aria-describedby={needed ? 'admin-token-hint' : undefined}
        placeholder="Only if the server sets ADMIN_TOKEN" onChange={(e) => setToken(e.target.value)} />
      <button type="button" onClick={() => setShown(!shown)}>{shown ? 'Hide' : 'Show'}</button>
      <button type="submit">Save token</button>
      <button type="button" onClick={() => store('')}>Clear token</button>
      {needed && (
        <span id="admin-token-hint" className="admin-token-hint">
          An upload is waiting for your answer. Save the admin token to see and answer it.
        </span>
      )}
    </form>
  );
}
