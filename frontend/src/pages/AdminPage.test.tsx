import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuthContext, type Auth } from '../hooks/useAuth';
import { fail, mockApi, reply, type Call } from '../test/api';
import AdminPage from './AdminPage';

const JOB_KEY = 'story-bytes.lastIngestJob';
const story = {
  story_id: 's1', title: 'Saga', authors: [], content_type: 'novel', series_title: 'Cycle', volume_number: 1,
  created_at: '', chapter_count: 3, block_count: 4, embedding_count: 4, asset_count: 0,
};
const job = (status: string, extra: object = {}) =>
  ({ job: { jobId: 'j1', filename: 'a.txt', status, storyId: null, error: null, suggestion: null, ...extra }, events: [] });

type Route = [RegExp, (c: Call) => unknown];

const backend = (routes: Route[] = []) => mockApi([
  ...routes,
  [/GET .*\/api\/admin\/stories$/, () => [story]],
  [/GET .*\/api\/admin\/usage/, () => ({
    rows: [{ model: 'm', context: 'chat', calls: 1, inputTokens: 1, outputTokens: 1, costUsd: 0, priced: true }],
    totalCostUsd: 0, totalCalls: 1,
  })],
]);

const renderPage = (auth?: Auth) => {
  const page = <MemoryRouter><AdminPage /></MemoryRouter>;
  return render(auth ? <AuthContext.Provider value={auth}>{page}</AuthContext.Provider> : page);
};
const fileInput = () => screen.getByLabelText('File') as HTMLInputElement;
const click = (name: RegExp) => userEvent.click(screen.getByRole('button', { name }));
const expand = async () => userEvent.click(await screen.findByRole('button', { name: /cycle/i }));

describe('AdminPage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uploads with series, volume, target story and title', async () => {
    const calls = backend([
      [/POST .*\/ingest/, () => reply(202, { jobId: 'j1', status: 'queued' })],
      [/jobs\/j1$/, () => job('completed')],
    ]);
    renderPage();
    await screen.findByRole('option', { name: 'Saga' });
    expect(fileInput()).toHaveAttribute('accept', '.epub,.cbz,.cbr,.txt,.md,.pdf');
    await userEvent.upload(fileInput(), new File(['x'], 'a.txt'));
    await userEvent.type(screen.getByLabelText('Series title'), 'Cycle');
    await userEvent.type(screen.getByLabelText('Volume number'), '2');
    await userEvent.selectOptions(screen.getByLabelText('Append to story'), 's1');
    await userEvent.type(screen.getByLabelText('Chapter title'), 'Coda');
    await click(/upload/i);
    const form = calls.find((c) => c.method === 'POST')?.body as FormData;
    expect([...form.keys()].sort()).toEqual(['file', 'seriesTitle', 'targetStoryId', 'title', 'volumeNumber']);
    expect(form.get('volumeNumber')).toBe('2');
    await vi.waitFor(() => expect(localStorage.getItem(JOB_KEY)).toBeNull());
  });

  it('shows the confirmation for a waiting job and resumes polling after it', async () => {
    localStorage.setItem(JOB_KEY, 'j1');
    let confirmed = false;
    backend([
      [/confirm$/, () => { confirmed = true; return reply(202, {}); }],
      [/jobs\/j1$/, () => (confirmed ? job('completed') : job('awaiting_confirmation', {
        suggestion: { as: 'chapter', targetStoryId: 's1', nextChapterOrder: 4, title: 'T', candidates: [] },
      }))],
    ]);
    renderPage();
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(fileInput()).toBeDisabled();
    await click(/add as chapter/i);
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await vi.waitFor(() => expect(fileInput()).toBeEnabled());
    expect(localStorage.getItem(JOB_KEY)).toBeNull();
  });

  it('forgets a saved job that no longer exists', async () => {
    localStorage.setItem(JOB_KEY, 'gone');
    backend([[/jobs\/gone$/, () => fail(404, 'NOT_FOUND')]]);
    renderPage();
    await vi.waitFor(() => expect(localStorage.getItem(JOB_KEY)).toBeNull());
    expect(fileInput()).toBeEnabled();
  });

  it('stores the admin token, sends it, and clears it', async () => {
    const calls = backend();
    renderPage();
    const field = screen.getByLabelText('Admin token');
    expect(field).toHaveAttribute('type', 'password');
    await userEvent.type(field, 'sekrit');
    await click(/show/i);
    expect(field).toHaveAttribute('type', 'text');
    calls.length = 0;
    await click(/save token/i);
    expect(localStorage.getItem('sb.adminToken')).toBe('sekrit');
    await vi.waitFor(() => expect(calls.find((c) => c.path.endsWith('/admin/stories'))?.headers.Authorization)
      .toBe('Bearer sekrit'));
    await click(/clear token/i);
    expect(localStorage.getItem('sb.adminToken')).toBeNull();
  });

  it('edits series and volume, then offers the backfill that relinks', async () => {
    const calls = backend([
      [/PATCH .*\/admin\/stories\/s1$/, () => ({ ...story, series_title: null, volume_number: 2, needsRelink: true })],
      [/backfill$/, () => reply(202, { jobId: 'b1' })],
    ]);
    renderPage();
    await expand();
    await click(/edit series/i);
    await userEvent.clear(screen.getByLabelText('Series of Saga'));
    await userEvent.clear(screen.getByLabelText('Volume of Saga'));
    await userEvent.type(screen.getByLabelText('Volume of Saga'), '2');
    await click(/^save$/i);
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ seriesTitle: null, volumeNumber: 2 });
    await userEvent.click(await screen.findByRole('button', { name: /run backfill/i }));
    expect(calls.some((c) => c.path.endsWith('/admin/stories/s1/backfill'))).toBe(true);
    expect(await screen.findByText(/backfill queued/i)).toBeInTheDocument();
  });

  it('shows list and delete failures', async () => {
    backend([[/DELETE/, () => fail(409, 'STORY_BUSY')]]);
    vi.stubGlobal('confirm', () => true);
    renderPage();
    await expand();
    await click(/delete/i);
    expect(await screen.findByRole('alert')).toHaveTextContent('This story is busy');
  });

  it('says when stories cannot be loaded', async () => {
    mockApi([[/admin\/stories/, () => fail(401, 'UNAUTHORIZED')]]);
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent(/admin token/i);
    expect(screen.queryByText('No stories ingested yet.')).not.toBeInTheDocument();
  });

  it('shows all usage and no token field to an account admin', async () => {
    backend();
    renderPage({ authMode: 'accounts', isAdmin: true, email: 'a@x.test', logout: vi.fn() });
    expect(await screen.findByRole('heading', { name: /^llm usage/i })).toBeInTheDocument();
    expect(screen.queryByLabelText('Admin token')).not.toBeInTheDocument();
  });

  it('lets a non-admin upload and see only their own usage', async () => {
    backend();
    renderPage({ authMode: 'accounts', isAdmin: false, email: 'r@x.test', logout: vi.fn() });
    expect(await screen.findByRole('heading', { name: /your llm usage/i })).toBeInTheDocument();
    expect(fileInput()).toBeEnabled();
  });
});
