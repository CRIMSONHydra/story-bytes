import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { apiGet } from '../../api/client';
import { getCurrentUserId, setCurrentUserId } from '../../api/user';
import { useAuth } from '../../hooks/useAuth';
import { fail, mockApi, reply } from '../../test/api';
import AuthGate from './AuthGate';

const account = { accountId: 'a', email: 'r@x.test', isAdmin: false, authMode: 'accounts' };

const Inside = () => {
  const { email, authMode, logout } = useAuth();
  return (
    <>
      <p>inside {authMode} {email}</p>
      <button type="button" onClick={logout}>Log out</button>
      <button type="button" onClick={() => void apiGet('/api/stories').catch(() => {})}>Fetch</button>
    </>
  );
};

const backend = (signupEnabled = false, signedIn = false) => {
  const state = { signedIn };
  const calls = mockApi([
    [/auth\/me/, () => (state.signedIn ? account : fail(401, 'UNAUTHORIZED'))],
    [/auth\/config/, () => ({ authMode: 'accounts', signupEnabled })],
    [/auth\/(login|signup)/, () => { state.signedIn = true; return account; }],
    [/auth\/logout/, () => { state.signedIn = false; return new Response(null, { status: 204 }); }],
    [/api\/stories/, () => (state.signedIn ? [] : fail(401, 'UNAUTHORIZED'))],
  ]);
  render(<AuthGate><Inside /></AuthGate>);
  return { calls, state };
};

const fill = async (button: RegExp) => {
  await userEvent.type(screen.getByLabelText('Email'), 'r@x.test');
  await userEvent.type(screen.getByLabelText('Password'), 'correct horse battery');
  await userEvent.click(screen.getByRole('button', { name: button }));
};

describe('AuthGate', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lets local mode straight through', async () => {
    mockApi([[/auth\/me/, () => ({ ...account, authMode: 'local', isAdmin: true })]]);
    render(<AuthGate><Inside /></AuthGate>);
    expect(await screen.findByText('inside local r@x.test')).toBeInTheDocument();
  });

  it('asks for a login, without a signup link unless enabled', async () => {
    const { calls } = backend();
    expect(await screen.findByRole('heading', { name: 'Log in' })).toBeInTheDocument();
    // Only once the server has answered does the absence mean anything.
    await vi.waitFor(() => expect(calls.some((c) => c.path.endsWith('/api/auth/config'))).toBe(true));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.queryByRole('button', { name: /sign up/i })).not.toBeInTheDocument();
    setCurrentUserId('old-profile');
    await fill(/^log in$/i);
    expect(await screen.findByText('inside accounts r@x.test')).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ email: 'r@x.test', password: 'correct horse battery' });
    expect(getCurrentUserId()).toBeNull();
  });

  it('signs up when enabled', async () => {
    const { calls } = backend(true);
    await userEvent.click(await screen.findByRole('button', { name: /sign up/i }));
    await fill(/create account/i);
    expect(await screen.findByText('inside accounts r@x.test')).toBeInTheDocument();
    expect(calls.some((c) => c.path.endsWith('/api/auth/signup'))).toBe(true);
  });

  it('logs out, forgetting the profile and the saved job', async () => {
    backend(false, true);
    await screen.findByText(/inside accounts/);
    setCurrentUserId('p1');
    localStorage.setItem('story-bytes.lastIngestJob', 'j1');
    await userEvent.click(screen.getByRole('button', { name: 'Log out' }));
    expect(await screen.findByRole('heading', { name: 'Log in' })).toBeInTheDocument();
    expect(getCurrentUserId()).toBeNull();
    expect(localStorage.getItem('story-bytes.lastIngestJob')).toBeNull();
  });

  it('returns to the login page when the session expires', async () => {
    const { state } = backend(false, true);
    await screen.findByText(/inside accounts/);
    state.signedIn = false;
    await userEvent.click(screen.getByRole('button', { name: 'Fetch' }));
    expect(await screen.findByRole('heading', { name: 'Log in' })).toBeInTheDocument();
  });

  it('shows why a login failed', async () => {
    mockApi([
      [/auth\/me/, () => fail(401, 'UNAUTHORIZED')],
      [/auth\/config/, () => ({ authMode: 'accounts', signupEnabled: false })],
      [/auth\/login/, () => reply(401, { error: { code: 'UNAUTHORIZED', message: 'Wrong email or password' } })],
    ]);
    render(<AuthGate><Inside /></AuthGate>);
    await screen.findByRole('heading', { name: 'Log in' });
    await fill(/^log in$/i);
    expect(await screen.findByRole('alert')).toHaveTextContent('Wrong email or password');
  });

  it('asks again, rather than assuming local mode, when the server cannot say who is asking', async () => {
    let up = false;
    mockApi([[/auth\/me/, () => (up ? account : fail(500, 'INTERNAL'))]]);
    render(<AuthGate><Inside /></AuthGate>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the server.');
    expect(screen.queryByText(/^inside/)).not.toBeInTheDocument();
    up = true;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('inside accounts r@x.test')).toBeInTheDocument();
  });

  it('logs out even when the saved job cannot be removed', async () => {
    backend(false, true);
    await screen.findByText(/inside accounts/);
    const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('denied'); });
    await userEvent.click(screen.getByRole('button', { name: 'Log out' }));
    expect(await screen.findByRole('heading', { name: 'Log in' })).toBeInTheDocument();
    remove.mockRestore();
  });

  it('forgets the saved job of the last account when another signs in', async () => {
    backend();
    await screen.findByRole('heading', { name: 'Log in' });
    localStorage.setItem('story-bytes.lastIngestJob', 'theirs');
    await fill(/^log in$/i);
    await screen.findByText('inside accounts r@x.test');
    expect(localStorage.getItem('story-bytes.lastIngestJob')).toBeNull();
  });

  it('ignores a session check that answers after a later one', async () => {
    let calls = 0;
    let late = () => {};
    mockApi([
      [/auth\/me/, () => {
        calls += 1;
        if (calls === 2) return new Promise((resolve) => { late = () => resolve(fail(401, 'UNAUTHORIZED')); });
        return account;
      }],
      [/api\/stories/, () => fail(401, 'UNAUTHORIZED')],
    ]);
    render(<AuthGate><Inside /></AuthGate>);
    await screen.findByText(/inside accounts/);
    await userEvent.click(screen.getByRole('button', { name: 'Fetch' }));
    await userEvent.click(screen.getByRole('button', { name: 'Fetch' }));
    await vi.waitFor(() => expect(calls).toBe(3));
    await act(async () => late());
    expect(screen.getByText('inside accounts r@x.test')).toBeInTheDocument();
  });
});
