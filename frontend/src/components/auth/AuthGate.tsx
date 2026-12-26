/**
 * Shows the app once it is known who is asking. In accounts mode without a session that is the login
 * page; in local mode the app is shown as it always was.
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react';

import { fetchMe, logout as endSession, type Account } from '../../api/auth';
import { ApiError, setUnauthorizedHandler } from '../../api/client';
import { JOB_STORAGE_KEY } from '../../api/session';
import { clearCurrentUser } from '../../api/user';
import { AuthContext } from '../../hooks/useAuth';
import LoginPage from './LoginPage';

type State = { status: 'loading' } | { status: 'out' } | { status: 'in'; account: Account | null };

export default function AuthGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ status: 'loading' });

  const check = useCallback(() => {
    fetchMe().then(
      (account) => setState({ status: 'in', account }),
      (error: unknown) => {
        if (error instanceof ApiError && error.status === 401) setState({ status: 'out' });
        // The server cannot say: show the app, whose pages report their own failures.
        else setState((s) => (s.status === 'loading' ? { status: 'in', account: null } : s));
      },
    );
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(check);
    check();
    return () => setUnauthorizedHandler(null);
  }, [check]);

  const signedIn = (account: Account) => {
    // The stored profile may be another account's.
    clearCurrentUser();
    setState({ status: 'in', account });
  };

  const logout = useCallback(() => {
    void endSession().then(() => {
      clearCurrentUser();
      localStorage.removeItem(JOB_STORAGE_KEY);
      setState({ status: 'out' });
    }, check);
  }, [check]);

  if (state.status === 'loading') return <div className="loading">Loading...</div>;
  if (state.status === 'out') return <LoginPage onSignedIn={signedIn} />;

  const { account } = state;
  return (
    <AuthContext.Provider
      value={{
        authMode: account?.authMode ?? 'local',
        isAdmin: account?.isAdmin ?? true,
        email: account?.email ?? null,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
