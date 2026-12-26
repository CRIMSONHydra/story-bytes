/** Who is signed in. The default is local mode, where there is no login and everyone administers. */

import { createContext, useContext } from 'react';

export interface Auth {
  authMode: 'local' | 'accounts';
  isAdmin: boolean;
  email: string | null;
  logout: () => void;
}

export const AuthContext = createContext<Auth>({ authMode: 'local', isAdmin: true, email: null, logout: () => {} });

export const useAuth = (): Auth => useContext(AuthContext);
