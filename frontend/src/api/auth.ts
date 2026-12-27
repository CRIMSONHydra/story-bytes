/** Session API: who am I, and signing in and out (accounts mode). */

import { apiGet, apiPost } from './client';

export interface Account {
  accountId: string;
  email: string;
  isAdmin: boolean;
  authMode: 'local' | 'accounts';
}

export interface Credentials {
  email: string;
  password: string;
}

export const fetchMe = (): Promise<Account> => apiGet('/api/auth/me');
export const login = (body: Credentials): Promise<Account> => apiPost('/api/auth/login', body);
export const signup = (body: Credentials): Promise<Account> => apiPost('/api/auth/signup', body);
export const logout = (): Promise<void> => apiPost('/api/auth/logout');
