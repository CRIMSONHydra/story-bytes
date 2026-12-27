import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fail, mockApi, reply } from '../test/api';
import ChapterManager from './ChapterManager';

const open = (append: () => unknown, status = 'completed', error: string | null = null) => {
  const calls = mockApi([
    [/chapters\/manage/, () => ({ chapters: [] })],
    [/POST .*\/chapters$/, append],
    [/jobs\/j1$/, () => ({ job: { jobId: 'j1', status, error }, events: [] })],
    [/jobs\/j2$/, () => ({ job: { jobId: 'j2', status: 'completed', error: null }, events: [] })],
  ]);
  render(
    <MemoryRouter initialEntries={['/story/s1/manage']}>
      <Routes><Route path="/story/:storyId/manage" element={<ChapterManager />} /></Routes>
    </MemoryRouter>,
  );
  return calls;
};

const submit = async () => {
  await userEvent.type(screen.getByLabelText('New chapter title'), 'T');
  await userEvent.type(screen.getByLabelText('New chapter text'), 'Body');
  await userEvent.click(screen.getByRole('button', { name: /append \+ embed/i }));
};
const accepted = () => reply(202, { chapterId: 'c', order: 4, blocks: 1, jobId: 'j1' });

describe('ChapterManager access', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('says what to do when the admin token is missing', async () => {
    mockApi([[/chapters\/manage/, () => fail(401, 'UNAUTHORIZED')]]);
    render(
      <MemoryRouter initialEntries={['/story/s1/manage']}>
        <Routes><Route path="/story/:storyId/manage" element={<ChapterManager />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Save the admin token on the Admin page.')).toBeInTheDocument();
  });
});

describe('ChapterManager append', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('follows the embedding job to completion', async () => {
    const calls = open(accepted);
    await submit();
    expect(await screen.findByText('Chapter 4 embedded and searchable.')).toBeInTheDocument();
    expect(calls.some((c) => c.path.endsWith('/api/jobs/j1'))).toBe(true);
  });

  it('shows progress while the job runs', async () => {
    open(accepted, 'active');
    await submit();
    expect(await screen.findByText(/Appended chapter 4 — embedding 1 block/)).toBeInTheDocument();
  });

  it('shows a failed embedding and can retry it', async () => {
    let n = 0;
    const calls = open(() => {
      n += 1;
      return reply(202, { chapterId: 'c', order: 4, blocks: 1, jobId: `j${n}` });
    }, 'failed', 'quota');
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Embedding of chapter 4 failed: quota');
    await userEvent.click(screen.getByRole('button', { name: /retry embedding/i }));
    await vi.waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2));
    expect(calls.filter((c) => c.method === 'POST')[1].body).toEqual({ title: 'T', text: 'Body' });
    expect(await screen.findByText('Chapter 4 embedded and searchable.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(calls.filter((c) => c.path.endsWith('/api/jobs/j1'))).toHaveLength(1);
  });

  it('says clearly that the story is busy, keeping the text', async () => {
    open(() => fail(409, 'STORY_BUSY'));
    await submit();
    expect(await screen.findByText(
      'This story is busy with a background job — try again when it finishes.')).toBeInTheDocument();
    expect(screen.getByLabelText('New chapter text')).toHaveValue('Body');
  });

  it('says when the chapters cannot be loaded', async () => {
    mockApi([[/chapters\/manage/, () => fail(403, 'FORBIDDEN', 'Not yours')]]);
    render(
      <MemoryRouter initialEntries={['/story/s1/manage']}>
        <Routes><Route path="/story/:storyId/manage" element={<ChapterManager />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('status')).toHaveTextContent('Failed to load chapters');
  });

  it('renames a chapter', async () => {
    const calls = mockApi([
      [/chapters\/manage/, () => ({ chapters: [{ chapterId: 'c', order: 1, title: 'Old', blockCount: 2, isFrontMatter: false }] })],
      [/PATCH/, () => ({})],
    ]);
    vi.stubGlobal('prompt', () => 'New');
    render(
      <MemoryRouter initialEntries={['/story/s1/manage']}>
        <Routes><Route path="/story/:storyId/manage" element={<ChapterManager />} /></Routes>
      </MemoryRouter>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Rename' }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ title: 'New' }));
  });
});

describe('ChapterManager retry', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('follows the job anew when a retry is answered with the same one', async () => {
    let asked = 0;
    mockApi([
      [/chapters\/manage/, () => ({ chapters: [] })],
      [/POST .*\/chapters$/, accepted],
      [/jobs\/j1$/, () => {
        asked += 1;
        return { job: { jobId: 'j1', status: asked === 1 ? 'failed' : 'completed', error: null }, events: [] };
      }],
    ]);
    render(
      <MemoryRouter initialEntries={['/story/s1/manage']}>
        <Routes><Route path="/story/:storyId/manage" element={<ChapterManager />} /></Routes>
      </MemoryRouter>,
    );
    await submit();
    await userEvent.click(await screen.findByRole('button', { name: /retry embedding/i }));
    expect(await screen.findByText('Chapter 4 embedded and searchable.')).toBeInTheDocument();
  });

  it('drops the retry once its chapter is deleted', async () => {
    vi.stubGlobal('confirm', () => true);
    mockApi([
      [/chapters\/manage/, () => ({
        chapters: [{ chapterId: 'c', order: 4, title: 'T', isFrontMatter: false, blockCount: 1 }],
      })],
      [/POST .*\/chapters$/, accepted],
      [/jobs\/j1$/, () => ({ job: { jobId: 'j1', status: 'failed', error: null }, events: [] })],
      [/DELETE/, () => ({ deleted: true, annotationCount: 0 })],
    ]);
    render(
      <MemoryRouter initialEntries={['/story/s1/manage']}>
        <Routes><Route path="/story/:storyId/manage" element={<ChapterManager />} /></Routes>
      </MemoryRouter>,
    );
    await submit();
    await screen.findByRole('button', { name: /retry embedding/i });
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await vi.waitFor(() =>
      expect(screen.queryByRole('button', { name: /retry embedding/i })).not.toBeInTheDocument());
  });
});
