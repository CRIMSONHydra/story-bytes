/**
 * Shows the app once it is known who is asking. In accounts mode without a session that is the login
 * page; in local mode the app is shown as it always was.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { fetchMe, logout as endSession, type Account } from '../../api/auth';
import { ApiError, setUnauthorizedHandler } from '../../api/client';
import { JOB_STORAGE_KEY } from '../../api/session';
import { clearCurrentUser } from '../../api/user';
import { AuthContext } from '../../hooks/useAuth';
import LoginPage from './LoginPage';

type State =
  | { status: 'loading' } | { status: 'out' } | { status: 'unreachable' } | { status: 'in'; account: Account };

/** The followed upload job belongs to the account that started it. */
const forgetJob = () => {
  try {
    localStorage.removeItem(JOB_STORAGE_KEY);
  } catch {
    /* best effort */
  }
};

export default function AuthGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ status: 'loading' });
  // Bumped by every check, sign-in and sign-out: an answer to an earlier question is ignored.
  const latest = useRef(0);

  const check = useCallback(() => {
    const asked = ++latest.current;
    fetchMe().then(
      (account) => { if (asked === latest.current) setState({ status: 'in', account }); },
      (error: unknown) => {
        if (asked !== latest.current) return;
        if (error instanceof ApiError && error.status === 401) setState({ status: 'out' });
        // The server cannot say. Who was signed in stays so; before anyone was known, ask again.
        else setState((s) => (s.status === 'in' || s.status === 'out' ? s : { status: 'unreachable' }));
      },
    );
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(check);
    check();
    return () => setUnauthorizedHandler(null);
  }, [check]);

  const signedIn = (account: Account) => {
    latest.current += 1;
    // The stored profile and job may be another account's.
    clearCurrentUser();
    forgetJob();
    setState({ status: 'in', account });
  };

  const logout = useCallback(() => {
    void endSession().then(() => {
      latest.current += 1;
      clearCurrentUser();
      forgetJob();
      setState({ status: 'out' });
    }, check);
  }, [check]);

  if (state.status === 'loading') return <div className="loading">Loading...</div>;
  if (state.status === 'out') return <LoginPage onSignedIn={signedIn} />;
  if (state.status === 'unreachable') {
    return (
      <div className="loading" role="alert">
        Could not reach the server.{' '}
        <button type="button" onClick={() => { setState({ status: 'loading' }); check(); }}>Retry</button>
      </div>
    );
  }

  const { account } = state;
  return (
    <AuthContext.Provider
      value={{
        authMode: account.authMode,
        isAdmin: account.isAdmin,
        email: account.email,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
