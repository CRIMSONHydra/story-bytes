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
  jobId: 'j1', filename: 'x.txt', status: 'awaiting_confirmation', storyId: null, error: null, suggestion, ...over,
});

const stories = [{ storyId: 's2', title: 'Other' }, { storyId: 's1', title: 'Saga' }];

const open = (over: Partial<IngestJob> = {}, confirm: () => unknown = () => reply(202, { jobId: 'j1' })) => {
  const calls = mockApi([[/confirm$/, confirm], [/cancel$/, () => ({ jobId: 'j1' })]]);
  const onDone = vi.fn();
  render(<ConfirmUploadDialog job={job(over)} stories={stories} onDone={onDone} />);
  return { calls, onDone };
};

const click = (name: RegExp) => userEvent.click(screen.getByRole('button', { name }));

describe('ConfirmUploadDialog', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks where the chapter goes, candidates first, and posts a chapter confirmation', async () => {
    const { calls, onDone } = open();
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'This file has no chapter breaks, so it looks like a single chapter. Add it as chapter 8 of Saga?');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Saga', 'Other']);
    await click(/add as chapter/i);
    expect(calls[0]).toMatchObject({
      method: 'POST', path: expect.stringContaining('/api/admin/jobs/j1/confirm'),
      body: { as: 'chapter', storyId: 's1', title: 'Chapter 9' },
    });
    await vi.waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it('posts a volume confirmation', async () => {
    const { calls } = open();
    await click(/whole volume/i);
    expect(calls[0].body).toEqual({ as: 'volume' });
  });

  it('leaves a numbered default title to the server when another story is picked', async () => {
    const { calls } = open();
    await userEvent.selectOptions(screen.getByRole('combobox'), 's2');
    expect(screen.getByRole('dialog')).toHaveTextContent('Add it as the next chapter of Other?');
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
    render(<ConfirmUploadDialog onDone={vi.fn()} stories={[]}
      job={job({ suggestion: { ...suggestion, targetStoryId: null, candidates: [] } })} />);
    expect(screen.getByRole('button', { name: /add as chapter/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /whole volume/i })).toBeEnabled();
  });

  it('offers only resume and cancel for a partly loaded upload, with its error', async () => {
    const target = { as: 'chapter' as const, storyId: 's2', title: 'Nine' };
    const { calls } = open({ error: 'embedding quota', suggestion: { ...suggestion, resumeOnly: true, target } });
    expect(screen.getByRole('dialog')).toHaveTextContent('embedding quota');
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
    render(<ConfirmUploadDialog job={job({ suggestion: null })} stories={stories} onDone={vi.fn()} />);
    expect(screen.getByRole('dialog')).toHaveTextContent(/admin token/i);
  });
});
