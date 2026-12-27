import { act, render, screen } from '@testing-library/react';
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
    expect(await screen.findByRole('region', { name: 'Confirm upload' })).toBeInTheDocument();
    expect(fileInput()).toBeEnabled();
    await click(/add as chapter/i);
    await vi.waitFor(() => expect(screen.queryByRole('region', { name: 'Confirm upload' })).not.toBeInTheDocument());
    await vi.waitFor(() => expect(fileInput()).toBeEnabled());
    expect(localStorage.getItem(JOB_KEY)).toBeNull();
  });

  const waiting = (extra: object = {}) => ({
    jobId: 'j9', filename: 'interlude.txt', status: 'awaiting_confirmation', storyId: null, error: null,
    createdAt: '2026-12-20T10:00:00Z',
    suggestion: { as: 'chapter', targetStoryId: 's1', nextChapterOrder: 4, title: 'Interlude', candidates: [] },
    ...extra,
  });

  it('lists waiting uploads and confirms one without any stored job id', async () => {
    let confirmed = false;
    const calls = backend([
      [/GET .*\/admin\/jobs\?status=awaiting_confirmation$/, () => ({ jobs: confirmed ? [] : [waiting(), { ...waiting(), jobId: 'done', status: 'completed' }] })],
      [/confirm$/, () => { confirmed = true; return reply(202, {}); }],
      [/jobs\/j9$/, () => job('completed', { jobId: 'j9' })],
    ]);
    renderPage();
    const item = await screen.findByRole('button', { name: /interlude\.txt/i });
    await screen.findByRole('option', { name: 'Saga' });
    expect(item).toHaveTextContent('Saga');
    expect(screen.getAllByRole('button', { name: /interlude\.txt/i })).toHaveLength(1);
    expect(screen.queryByRole('region', { name: 'Confirm upload' })).not.toBeInTheDocument();
    await userEvent.click(item);
    await click(/add as chapter/i);
    expect(calls.find((c) => c.path.endsWith('/admin/jobs/j9/confirm'))?.body)
      .toEqual({ as: 'chapter', storyId: 's1', title: 'Interlude' });
    await vi.waitFor(() => expect(screen.queryByText(/waiting for your answer/i)).not.toBeInTheDocument());
  });

  it('collapses the panel on Decide later and keeps the upload listed', async () => {
    localStorage.setItem(JOB_KEY, 'j9');
    backend([
      [/GET .*\/admin\/jobs\?status=awaiting_confirmation$/, () => ({ jobs: [waiting({ suggestion: {
        as: 'chapter', targetStoryId: 's1', nextChapterOrder: 4, title: 'T', candidates: [], resumeOnly: true,
        target: { as: 'chapter', storyId: 's1' },
      } })] })],
      [/jobs\/j9$/, () => job('awaiting_confirmation', { jobId: 'j9' })],
    ]);
    renderPage();
    await screen.findByRole('region', { name: 'Confirm upload' });
    await click(/decide later/i);
    expect(screen.queryByRole('region', { name: 'Confirm upload' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /interlude\.txt/i })).toHaveTextContent('resume only');
  });

  it('shows the token hint inline when the server withholds the suggestion', async () => {
    localStorage.setItem(JOB_KEY, 'j1');
    backend([
      [/GET .*\/admin\/jobs\?status=awaiting_confirmation$/, () => fail(401, 'UNAUTHORIZED')],
      [/jobs\/j1$/, () => job('awaiting_confirmation')],
    ]);
    renderPage();
    expect(await screen.findByRole('region', { name: 'Confirm upload' })).toHaveTextContent(/admin token/i);
    await userEvent.type(screen.getByLabelText('Admin token'), 'x');
    expect(screen.getByLabelText('Admin token')).toHaveValue('x');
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

  const fillForm = async () => {
    await userEvent.upload(fileInput(), new File(['y'], 'next.txt'));
    await userEvent.type(screen.getByLabelText('Series title'), 'Next');
  };
  const storyFetches = (calls: Call[]) => calls.filter((c) => c.path.endsWith('/admin/stories')).length;

  it('clears the form once the upload is accepted, not when some job completes', async () => {
    let done = false;
    backend([
      [/GET .*\/admin\/jobs\?status=awaiting_confirmation$/, () => ({ jobs: [waiting()] })],
      [/POST .*\/ingest/, () => reply(202, { jobId: 'j1', status: 'queued' })],
      [/confirm$/, () => { done = true; return reply(202, {}); }],
      [/jobs\/j1$/, () => job('awaiting_confirmation', { suggestion: waiting().suggestion })],
      [/jobs\/j9$/, () => job(done ? 'completed' : 'awaiting_confirmation', { jobId: 'j9' })],
    ]);
    renderPage();
    await screen.findByRole('option', { name: 'Saga' });
    await fillForm();
    await click(/upload &/i);
    await vi.waitFor(() => expect(screen.getByLabelText('Series title')).toHaveValue(''));
    expect(fileInput().files).toHaveLength(0);
    // The upload stops at a question, so the form is free for the next one.
    await vi.waitFor(() => expect(fileInput()).toBeEnabled());

    await fillForm();
    expect(fileInput().files).toHaveLength(1);
    await click(/decide later/i);
    await userEvent.click(screen.getByRole('button', { name: /interlude\.txt/i }));
    await click(/add as chapter/i);
    await vi.waitFor(() => expect(localStorage.getItem(JOB_KEY)).toBeNull());
    expect(screen.getByLabelText('Series title')).toHaveValue('Next');
    expect(fileInput().files).toHaveLength(1);
    await vi.waitFor(() => expect(screen.getByRole('button', { name: /upload &/i })).toBeEnabled());
  });

  it('keeps the form when the upload is refused', async () => {
    backend([[/POST .*\/ingest/, () => fail(500, 'INTERNAL')]]);
    renderPage();
    await fillForm();
    await click(/upload &/i);
    expect(await screen.findByText(/INTERNAL|went wrong|failed/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Series title')).toHaveValue('Next');
  });

  it('refreshes the stories when a confirmed upload finishes while another is followed', async () => {
    localStorage.setItem(JOB_KEY, 'j1');
    let finished = false;
    const calls = backend([
      [/GET .*\/admin\/jobs\?status=awaiting_confirmation$/, () => ({ jobs: finished ? [] : [waiting()] })],
      [/confirm$/, () => reply(202, {})],
      [/jobs\/j1$/, () => job('active')],
      [/jobs\/j9$/, () => { finished = true; return job('completed', { jobId: 'j9' }); }],
    ]);
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /interlude\.txt/i }));
    const before = storyFetches(calls);
    await click(/add as chapter/i);
    await vi.waitFor(() => expect(storyFetches(calls)).toBe(before + 1));
    expect(localStorage.getItem(JOB_KEY)).toBe('j1');
  });

  it('puts the token hint beside the token field for an upload with no suggestion', async () => {
    localStorage.setItem(JOB_KEY, 'j1');
    backend([
      [/GET .*\/admin\/jobs\?status=awaiting_confirmation$/, () => fail(401, 'UNAUTHORIZED')],
      [/jobs\/j1$/, () => job('awaiting_confirmation')],
    ]);
    renderPage();
    await screen.findByRole('region', { name: 'Confirm upload' });
    await vi.waitFor(() => expect(screen.getByLabelText('Admin token')).toHaveAccessibleDescription(/upload is waiting/i));
    await click(/decide later/i);
    expect(screen.getByLabelText('Admin token')).toHaveAccessibleDescription(/upload is waiting/i);
  });

  it('gives no token hint when the suggestion arrived', async () => {
    backend([[/GET .*\/admin\/jobs\?status=awaiting_confirmation$/, () => ({ jobs: [waiting()] })]]);
    renderPage();
    await screen.findByRole('button', { name: /interlude\.txt/i });
    expect(screen.getByLabelText('Admin token')).not.toHaveAccessibleDescription();
  });

  it('keeps an answered upload as still running when polling gives up, until the list shows it done', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      localStorage.setItem(JOB_KEY, 'j1');
      const later = { ...waiting(), jobId: 'j8', filename: 'later.txt' };
      let answered = false;
      let done = false;
      let answeredLater = false;
      const calls = backend([
        [/GET .*\/admin\/jobs/, () => ({
          jobs: [{ ...waiting(), status: done ? 'completed' : answered ? 'active' : 'awaiting_confirmation' }, later],
        })],
        [/j8\/confirm$/, () => { answeredLater = true; return reply(202, {}); }],
        [/confirm$/, () => { answered = true; return reply(202, {}); }],
        [/jobs\/j1$/, () => job('active')],
        [/jobs\/j9$/, () => job('active', { jobId: 'j9', filename: 'interlude.txt' })],
        [/jobs\/j8$/, () => job(answeredLater ? 'active' : 'awaiting_confirmation', { jobId: 'j8' })],
      ]);
      renderPage();
      await userEvent.click(await screen.findByRole('button', { name: /interlude\.txt/i }));
      await click(/add as chapter/i);
      const before = storyFetches(calls);
      // 150 polls, two seconds apart; stepped so each response is read before the next timer.
      for (let i = 0; i < 160; i += 1) await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(screen.getByText(/interlude\.txt is still running/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
      expect(storyFetches(calls)).toBe(before);

      // Answering another upload reads the list again.
      done = true;
      await userEvent.click(screen.getByRole('button', { name: /later\.txt/i }));
      await click(/add as chapter/i);
      await vi.waitFor(() => expect(storyFetches(calls)).toBe(before + 1));
      expect(screen.queryByText(/interlude\.txt is still running/)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('follows an upload accepted after the token changed', async () => {
    let accept = () => {};
    backend([
      [/POST .*\/ingest/, () => new Promise((resolve) => {
        accept = () => resolve(reply(202, { jobId: 'j1', status: 'queued' }));
      })],
      [/jobs\/j1$/, () => job('active')],
    ]);
    renderPage();
    await userEvent.upload(fileInput(), new File(['x'], 'a.txt'));
    await click(/upload/i);
    await userEvent.type(screen.getByLabelText(/admin token/i), 'secret');
    await click(/^save/i);
    await act(async () => accept());
    expect(await screen.findByText('Job active')).toBeInTheDocument();
  });

  it('holds the series form while it saves', async () => {
    backend([[/PATCH/, () => new Promise(() => {})]]);
    renderPage();
    await expand();
    await click(/edit series/i);
    await userEvent.type(screen.getByLabelText('Series of Saga'), ' II');
    await click(/^save$/i);
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(screen.getByLabelText('Series of Saga')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  });

  it('offers a backfill for the series a volume left as well', async () => {
    mockApi([
      [/GET .*\/api\/admin\/stories$/, () => [story, { ...story, story_id: 's2', title: 'Sequel', volume_number: 2 }]],
      [/GET .*\/api\/admin\/usage/, () => ({ rows: [], totalCostUsd: 0, totalCalls: 0 })],
      [/PATCH/, () => ({ ...story, series_title: 'Other', needsRelink: true })],
    ]);
    renderPage();
    await expand();
    await userEvent.click(screen.getAllByRole('button', { name: /edit series/i })[0]);
    await userEvent.clear(screen.getByLabelText('Series of Saga'));
    await userEvent.type(screen.getByLabelText('Series of Saga'), 'Other');
    await click(/^save$/i);
    await vi.waitFor(() => expect(screen.getAllByRole('button', { name: /run backfill/i })).toHaveLength(2));
    expect(screen.getByText(/links of "Sequel" were cleared/i)).toBeInTheDocument();
  });
});
