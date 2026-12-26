import { useState } from 'react';

import { login, signup, type Account } from '../../api/auth';
import { ApiError } from '../../api/client';
import { errorMessage } from '../../api/errors';
import { useApi } from '../../hooks/useApi';
import './auth.css';

/** Matches the server's minimum for a new password. */
const MIN_PASSWORD_CHARS = 12;

export default function LoginPage({ onSignedIn }: { onSignedIn: (account: Account) => void }) {
  const { data: config } = useApi<{ signupEnabled: boolean }>('/api/auth/config');
  const [creating, setCreating] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onSignedIn(await (creating ? signup : login)({ email, password }));
    } catch (failure) {
      const reason = failure instanceof ApiError ? failure.message : 'Could not reach the server.';
      setError(errorMessage(failure, reason));
      setBusy(false);
    }
  };

  const title = creating ? 'Create account' : 'Log in';

  return (
    <div className="login-page">
      <h1>Story Bytes</h1>
      <h2>{title}</h2>
      <form className="login-form" onSubmit={submit}>
        <label htmlFor="login-email">Email</label>
        <input id="login-email" type="email" autoComplete="email" required
          value={email} onChange={(e) => setEmail(e.target.value)} />
        <label htmlFor="login-password">Password</label>
        <input id="login-password" type="password" required
          autoComplete={creating ? 'new-password' : 'current-password'}
          minLength={creating ? MIN_PASSWORD_CHARS : undefined}
          value={password} onChange={(e) => setPassword(e.target.value)} />
        <button type="submit" disabled={busy}>{title}</button>
      </form>
      {error && <p className="login-error" role="alert">{error}</p>}
      {config?.signupEnabled && (
        <button type="button" className="login-switch" onClick={() => { setCreating(!creating); setError(''); }}>
          {creating ? 'Back to login' : 'Need an account? Sign up'}
        </button>
      )}
    </div>
  );
}
