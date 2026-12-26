import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IngestJob, UploadSuggestion } from '../../api/jobs';
import { fail, mockApi, reply } from '../../test/api';
import ConfirmUploadDialog from './ConfirmUploadDialog';

const candidate = (storyId: string, title: string, last: number) =>
  ({ storyId, title, seriesTitle: null, volumeNumber: null, lastChapterOrder: last });

const suggestion: UploadSuggestion = {
  as: 'chapter', targetStoryId: 's1', nextChapterOrder: 8, title: 'Chapter 9',
  candidates: [candidate('s1', 'Saga', 7)],
};

const job = (over: Partial<IngestJob> = {}): IngestJob => ({
  createdAt: '2026-12-27T00:00:00Z', jobId: 'j1', filename: 'x.txt', status: 'awaiting_confirmation', storyId: null, error: null, suggestion, ...over,
});

const stories = [{ storyId: 's2', title: 'Other' }, { storyId: 's1', title: 'Saga' }];

const open = (over: Partial<IngestJob> = {}, confirm: () => unknown = () => reply(202, { jobId: 'j1' })) => {
  const calls = mockApi([[/confirm$/, confirm], [/cancel$/, () => ({ jobId: 'j1' })]]);
  const onDone = vi.fn();
  const onLater = vi.fn();
  render(<ConfirmUploadDialog job={job(over)} stories={stories} onDone={onDone} onLater={onLater} />);
  return { calls, onDone, onLater };
};

const panel = () => screen.getByRole('region', { name: 'Confirm upload' });
const click = (name: RegExp) => userEvent.click(screen.getByRole('button', { name }));

describe('ConfirmUploadDialog', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks where the chapter goes, candidates first, and posts a chapter confirmation', async () => {
    const { calls, onDone } = open();
    expect(panel()).toHaveTextContent(
      'This file has no chapter breaks, so it looks like a single chapter. Add it as chapter 9 of Saga?');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Saga', 'Other']);
    await click(/add as chapter/i);
    expect(calls[0]).toMatchObject({
      method: 'POST', path: expect.stringContaining('/api/admin/jobs/j1/confirm'),
      body: { as: 'chapter', storyId: 's1', title: 'Chapter 9' },
    });
    await vi.waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it('can be put off without answering', async () => {
    const { calls, onLater } = open();
    await click(/decide later/i);
    expect(onLater).toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('switches to resume when the server says the load is pinned', async () => {
    const target = { as: 'chapter', storyId: 's2', title: 'Nine' };
    let n = 0;
    const { calls } = open({}, () => {
      n += 1;
      return n === 1
        ? reply(409, { error: { code: 'CONFIRM_TARGET_PINNED', message: 'pinned', details: { target } } })
        : reply(202, { jobId: 'j1' });
    });
    await click(/add as chapter/i);
    await click(/resume into other/i);
    expect(screen.queryByRole('button', { name: /add as chapter/i })).not.toBeInTheDocument();
    expect(calls[1].body).toEqual(target);
  });

  it('posts a volume confirmation', async () => {
    const { calls } = open();
    await click(/whole volume/i);
    expect(calls[0].body).toEqual({ as: 'volume' });
  });

  it('leaves a numbered default title to the server when another story is picked', async () => {
    const { calls } = open();
    await userEvent.selectOptions(screen.getByRole('combobox'), 's2');
    expect(panel()).toHaveTextContent('Add it as the next chapter of Other?');
    await click(/add as chapter/i);
    expect(calls[0].body).toEqual({ as: 'chapter', storyId: 's2' });
  });

  it('keeps a typed title', async () => {
    const { calls } = open();
    await userEvent.clear(screen.getByRole('textbox'));
    await userEvent.type(screen.getByRole('textbox'), 'Interlude');
    await userEvent.selectOptions(screen.getByRole('combobox'), 's2');
    await click(/add as chapter/i);
    expect(calls[0].body).toEqual({ as: 'chapter', storyId: 's2', title: 'Interlude' });
  });

  it('only offers a volume when there is no story to add to', () => {
    mockApi([]);
    render(<ConfirmUploadDialog onDone={vi.fn()} onLater={vi.fn()} stories={[]}
      job={job({ suggestion: { ...suggestion, targetStoryId: null, candidates: [] } })} />);
    expect(screen.getByRole('button', { name: /add as chapter/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /whole volume/i })).toBeEnabled();
  });

  it('offers only resume and cancel for a partly loaded upload, with its error', async () => {
    const target = { as: 'chapter' as const, storyId: 's2', title: 'Nine' };
    const { calls } = open({ error: 'embedding quota', suggestion: { ...suggestion, resumeOnly: true, target } });
    expect(panel()).toHaveTextContent('embedding quota');
    expect(screen.queryByRole('button', { name: /add as chapter|whole volume/i })).not.toBeInTheDocument();
    await click(/resume into other/i);
    expect(calls[0].body).toEqual(target);
  });

  it('cancels the upload', async () => {
    const { calls, onDone } = open();
    await click(/cancel upload/i);
    expect(calls[0].path).toContain('/api/admin/jobs/j1/cancel');
    await vi.waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it.each([
    ['STORY_BUSY', 'This story is busy with a background job — try again when it finishes.'],
    ['CONFIRM_TARGET_PINNED', 'This upload already started loading into another story — resume it there or cancel it.'],
  ])('explains %s', async (code, message) => {
    open({}, () => fail(409, code));
    await click(/add as chapter/i);
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
  });

  it('says what to do without the suggestion', () => {
    mockApi([]);
    render(<ConfirmUploadDialog job={job({ suggestion: null })} stories={stories} onDone={vi.fn()} onLater={vi.fn()} />);
    expect(panel()).toHaveTextContent(/admin token/i);
  });

  it('numbers the first chapter of an empty story as the server titles it', () => {
    mockApi([]);
    render(<ConfirmUploadDialog onDone={vi.fn()} onLater={vi.fn()} stories={[]}
      job={job({ suggestion: {
        ...suggestion, targetStoryId: 's9',
        candidates: [{ storyId: 's9', title: 'Blank', seriesTitle: null, volumeNumber: null, lastChapterOrder: null }],
      } })} />);
    expect(panel()).toHaveTextContent('Add it as chapter 2 of Blank?');
  });
});
