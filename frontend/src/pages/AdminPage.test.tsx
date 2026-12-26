import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getJob } from '../api/jobs';
import AdminPage from './AdminPage';

vi.mock('../api/jobs', () => ({
  getJob: vi.fn(),
  submitIngest: vi.fn(),
  isTerminal: (status: string) => status === 'completed' || status === 'failed',
}));

const renderPage = () => render(<MemoryRouter><AdminPage /></MemoryRouter>);
const fileInput = (container: HTMLElement) => container.querySelector('input[type="file"]') as HTMLInputElement;

describe('AdminPage', () => {
  const fetchMock = vi.fn((url: string) => Promise.resolve(url.endsWith('/usage')
    ? new Response('', { status: 500 })
    : new Response('[]')));
  const storyLoads = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/api/admin/stories')).length;

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getJob).mockReset();
    fetchMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loads stories and leaves upload enabled when no job is in flight', async () => {
    const { container } = renderPage();
    expect(fileInput(container)).toBeEnabled();
    await vi.waitFor(() => expect(storyLoads()).toBe(1));
    expect(getJob).not.toHaveBeenCalled();
  });

  it('resumes polling a saved job with the upload form locked', async () => {
    localStorage.setItem('story-bytes.lastIngestJob', 'job-1');
    vi.mocked(getJob).mockResolvedValue({ job: { status: 'running', error: null }, events: [] } as never);
    const { container } = renderPage();
    expect(fileInput(container)).toBeDisabled();
    expect(await screen.findByText('Job running')).toBeInTheDocument();
    expect(getJob).toHaveBeenCalledWith('job-1');
  });

  it('unlocks the form, forgets the job and reloads stories once it completes', async () => {
    localStorage.setItem('story-bytes.lastIngestJob', 'job-1');
    vi.mocked(getJob).mockResolvedValue({ job: { status: 'completed', error: null }, events: [] } as never);
    const { container } = renderPage();
    await vi.waitFor(() => expect(storyLoads()).toBe(2));
    await vi.waitFor(() => expect(fileInput(container)).toBeEnabled());
    expect(localStorage.getItem('story-bytes.lastIngestJob')).toBeNull();
  });
});
