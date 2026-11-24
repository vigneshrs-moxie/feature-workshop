import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type ApiClient } from '../../api/client';
import type { JobDetail, JobOptions } from '../../api/types';
import { focusables } from '../../components/Drawer';
import { createStore, WorkshopContext, type Store } from '../../state/store';
import { job, LEVELS, REVIEWERS, snapshot } from '../../state/test-fixtures';
import { JobDrawer } from './JobDrawer';
import { NOTES_HINT } from './NotesEditor';
import { ALWAYS_NOTES, FOREMAN_MODEL_NOTE, OPTIONS_CHANGED } from './OptionsEditor';
import { pickOption, optionWords } from '../../components/Select.testing';

// Invented job, notes and paths only.
const OPUS = 'claude-opus-5-5';
const FABLE = 'claude-fable-5-2';
const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';
const L1: JobOptions = {
  schema_version: 2, level: 1, flow: 'quick', skip: ['spec', 'refine', 'investigate', 'spec-update'], provided: {}, reviewers: ['feature-reviewer'],
  review_rounds: 2, manual_test: true, fable_checks: [], models: { foreman: OPUS, build: OPUS, checks: OPUS }, notes: 'Keep it small.',
  updated_at: '2026-10-16T09:00:00.000Z',
};
const LOADED = L1.updated_at;
const LISTS = {
  reviewers: REVIEWERS.map((r) => ({ ...r, what: r.id === 'feature-review-permissions' ? 'who can see and do what' : 'its area' })),
  models: {
    foreman: [OPUS, 'claude-fable-5-2', HAIKU], crew: [OPUS, 'claude-fable-5-2', SONNET, HAIKU],
    choices: [{ id: OPUS, label: 'Opus 5.5', note: 'Everyday.' }, { id: 'claude-fable-5-2', label: 'Fable 5.2' }, { id: SONNET, label: 'Sonnet 5.5' }, { id: HAIKU, label: 'Haiku 5.5' }],
  },
  notesMax: 60,
};

interface Setup {
  options?: JobOptions | null;
  notes?: { text: string; updatedAt: string | null } | Error;
  post?: ReturnType<typeof vi.fn>;
  put?: ReturnType<typeof vi.fn>;
  tab?: 'notes' | 'options';
  /** The job's current stage. */
  stage?: string;
  /** The job has Auto on. */
  auto?: boolean;
  /** The job's level on its card (1 unless a test needs another). */
  jobLevel?: 0 | 1 | 2 | 3;
  /** The job has a Foreman session (it has started): its Foreman model is locked. */
  started?: boolean;
  /** The dashboard's option lists (meta.jobOptions), LISTS unless a test needs more. */
  lists?: typeof LISTS & { skippable?: { id: string; label: string }[] };
}

function setup({ options = L1, notes = { text: 'Ask before renaming the API.', updatedAt: null }, post, put, tab, stage, started = false, auto = false, jobLevel = 1, lists = LISTS }: Setup = {}) {
  const store: Store = createStore();
  store.dispatch({ type: 'snapshot', snapshot: snapshot({ meta: { token: 't', levels: LEVELS, jobOptions: lists }, jobs: [job('alpha', 'idle', { level: jobLevel, ...(stage ? { stage } : {}), ...(auto ? { auto: { on: true } } : {}) })] }) });
  const detail: JobDetail = { slug: 'alpha', thread: [], threadMore: false, level: 1, options, ...(started ? { drive: { mode: 'workshop', model: OPUS, sessionId: 'session-1' } } : {}) };
  const get = vi.fn(async (path: string) => {
    if (path === '/api/job/alpha/notes') { if (notes instanceof Error) throw notes; return notes; }
    if (path === '/api/job/alpha') return detail;
    throw new ApiError(404, 'Not found');
  });
  const postFn = post ?? vi.fn(async (_p: string, body: { options: JobOptions }) => ({ ok: true, options: { ...body.options, schema_version: 2 }, summary: ['Level: L1 Small (quick flow).', 'Reviewers: Head inspector, at most 3 fix rounds.'] }));
  const putFn = put ?? vi.fn(async (_p: string, body: { text: string }) => ({ ok: true, text: body.text, updatedAt: '2026-10-16T10:00:00.000Z' }));
  const api = { get, post: postFn, put: putFn } as unknown as ApiClient;
  const onClose = vi.fn();
  const utils = render(<WorkshopContext.Provider value={{ store, api }}><JobDrawer slug="alpha" job={store.getState().jobs[0]} tab={tab} onClose={onClose} /></WorkshopContext.Provider>);
  return { ...utils, get, post: postFn, put: putFn, onClose, store };
}

const drawer = () => screen.getByRole('dialog', { name: 'Notes and options' });
const notesBox = () => screen.findByRole('textbox', { name: /Notes for the Foreman/ });

afterEach(() => { localStorage.clear(); });

describe('Job drawer', () => {
  it('opens on the Notes tab with focus there, and Escape or Close closes it when nothing is unsaved', async () => {
    const { onClose } = setup();
    expect(drawer()).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByRole('tab', { name: 'Notes' })).toHaveFocus();
    expect(screen.getByRole('tab', { name: 'Notes' })).toHaveAttribute('aria-selected', 'true');
    await notesBox();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close the drawer' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Close the drawer' })).toHaveAttribute('title');
  });

  it('keeps Tab inside: the last control wraps to the first, Shift+Tab the other way; hidden tabs are skipped', async () => {
    setup();
    await notesBox();
    const list = focusables(drawer());
    expect(list.length).toBeGreaterThan(3);
    expect(list.some((el) => el.closest('#drawer-panel-options'))).toBe(false); // the Options tab is hidden
    const first = list[0];
    const last = list[list.length - 1];
    act(() => last.focus());
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
    // Focus that lands outside comes back in.
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    act(() => outside.focus());
    expect(drawer().contains(document.activeElement)).toBe(true);
    outside.remove();
  });

  it('gives focus back to what had it when it closes', async () => {
    const store: Store = createStore();
    store.dispatch({ type: 'snapshot', snapshot: snapshot({ meta: { token: 't', levels: LEVELS } }) });
    const api = { get: vi.fn(async () => ({ text: '', updatedAt: null, slug: 'alpha', thread: [], threadMore: false })) } as unknown as ApiClient;
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Open drawer</button>
          {open && <JobDrawer slug="alpha" job={null} onClose={() => setOpen(false)} />}
        </>
      );
    }
    render(<WorkshopContext.Provider value={{ store, api }}><Host /></WorkshopContext.Provider>);
    const opener = screen.getByRole('button', { name: 'Open drawer' });
    act(() => opener.focus());
    fireEvent.click(opener);
    expect(screen.getByRole('tab', { name: 'Notes' })).toHaveFocus();
    await screen.findByRole('textbox', { name: /Notes for the Foreman/ });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it('arrow keys move between the tabs', async () => {
    setup();
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Notes' }), { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Options' })).toHaveFocus();
    expect(screen.getByRole('tab', { name: 'Options' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: 'Options' })).toBeVisible();
    await screen.findByRole('button', { name: 'Save options' });
  });
});

describe('Job drawer · notes', () => {
  it('loads notes.md, says what they are for, and saves them with PUT', async () => {
    const { put, get } = setup();
    const box = await notesBox();
    expect(get).toHaveBeenCalledWith('/api/job/alpha/notes');
    expect(box).toHaveValue('Ask before renaming the API.');
    expect(screen.getByText(NOTES_HINT)).toBeInTheDocument();
    expect(NOTES_HINT).toBe('The Foreman reads these notes at the start of every session; they shape how it works, never approve anything.');
    expect(screen.getByText('No notes yet')).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save notes' });
    expect(save).toBeDisabled();
    fireEvent.change(box, { target: { value: 'Ask before renaming the API. Keep the CSV header.' } });
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(screen.getByText('49 / 60 characters')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Notes (unsaved changes)' })).toBeInTheDocument();
    fireEvent.click(save);
    await screen.findByText('✓ Saved');
    expect(put).toHaveBeenCalledWith('/api/job/alpha/notes', { text: 'Ask before renaming the API. Keep the CSV header.' });
    expect(screen.getByRole('button', { name: 'Save notes' })).toBeDisabled();
    expect(await screen.findByRole('tab', { name: 'Notes' })).toBeInTheDocument(); // the unsaved mark is gone
  });

  it('Preview shows the notes as you have them now as a clean page, rendered by the dashboard; Edit goes back with your text kept', async () => {
    const post = vi.fn(async (path: string, body: { text: string }) => {
      if (path === '/api/job/alpha/render') return { html: `<h2 id="h-rules">Rules</h2>\n<p>${body.text.split('\n').at(-1)}</p>\n` };
      throw new ApiError(404, 'Not found');
    });
    const { put } = setup({ post });
    const box = await notesBox();
    const edit = screen.getByRole('button', { name: 'Edit' });
    const preview = screen.getByRole('button', { name: 'Preview' });
    expect(edit).toHaveAttribute('aria-pressed', 'true');
    expect(preview).toHaveAttribute('title');
    fireEvent.change(box, { target: { value: '## Rules\nKeep the CSV header.' } });
    fireEvent.click(preview);
    expect(preview).toHaveAttribute('aria-pressed', 'true');
    const region = await screen.findByRole('region', { name: 'Notes preview' });
    expect(await within(region).findByRole('heading', { name: 'Rules' })).toBeInTheDocument();
    expect(region).toHaveTextContent('Keep the CSV header.');
    expect(region).not.toHaveTextContent('##');
    expect(post).toHaveBeenCalledWith('/api/job/alpha/render', { text: '## Rules\nKeep the CSV header.' });
    expect(box).not.toBeVisible();
    expect(put).not.toHaveBeenCalled(); // previewing saves nothing
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    fireEvent.click(edit);
    expect(screen.queryByRole('region', { name: 'Notes preview' })).toBeNull();
    expect(box).toBeVisible();
    expect(box).toHaveValue('## Rules\nKeep the CSV header.');
  });

  it('Preview of empty notes says there is nothing yet, and a refused preview says why', async () => {
    setup({ notes: { text: '', updatedAt: null }, post: vi.fn(async () => { throw new ApiError(413, 'Too long to preview.'); }) });
    const box = await notesBox();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.getByText(/Nothing to preview yet/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(box, { target: { value: 'Something.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t show the preview: Too long to preview.');
  });

  it('won’t save over the cap and says by how much', async () => {
    const { put } = setup();
    const box = await notesBox();
    fireEvent.change(box, { target: { value: 'x'.repeat(65) } });
    expect(screen.getByText('65 / 60 characters')).toHaveClass('is-over');
    expect(screen.getByRole('alert')).toHaveTextContent('at most 60 characters. Shorten them by 5 to save.');
    expect(screen.getByRole('button', { name: 'Save notes' })).toBeDisabled();
    expect(put).not.toHaveBeenCalled();
  });

  it('shows the dashboard’s refusal and keeps your text', async () => {
    setup({ put: vi.fn(async () => { throw new ApiError(413, 'The notes are too long (at most 20,000 characters).'); }) });
    const box = await notesBox();
    fireEvent.change(box, { target: { value: 'New notes.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save notes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The notes are too long');
    expect(box).toHaveValue('New notes.');
  });

  it('says so when the notes can’t be loaded, with Try again', async () => {
    setup({ notes: new ApiError(404, 'This job’s notes.md isn’t a plain file, so it isn’t shown.') });
    expect(await screen.findByRole('alert')).toHaveTextContent('isn’t a plain file');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('asks before closing with unsaved notes: Keep editing, or Discard and close', async () => {
    const { onClose } = setup();
    const box = await notesBox();
    fireEvent.change(box, { target: { value: 'Half-written thought' } });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    const ask = within(drawer()).getByRole('alert');
    expect(ask).toHaveTextContent('Your notes have unsaved changes. Close without saving?');
    expect(within(ask).getByRole('button', { name: 'Keep editing' })).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' }); // Escape on the question keeps editing
    expect(within(drawer()).queryByRole('alert')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(box).toHaveValue('Half-written thought');
    // The backdrop asks too.
    fireEvent.mouseDown(drawer().parentElement!);
    fireEvent.click(within(within(drawer()).getByRole('alert')).getByRole('button', { name: 'Discard and close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('Job drawer · options', () => {
  async function openOptions(s: Setup = {}) {
    const r = setup({ tab: 'options', ...s });
    await screen.findByRole('button', { name: 'Save options' });
    return r;
  }

  it('shows the job’s options, says they choose process not permission, and posts exactly what you set', async () => {
    const { post } = await openOptions({ started: true });
    const panel = screen.getByRole('tabpanel', { name: 'Options' });
    expect(panel).toHaveTextContent('never what it may do without asking');
    expect(panel).toHaveTextContent('applies from the next stage; a worker already running finishes first');
    expect(screen.getByRole('radio', { name: /^L1 Small/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Spec' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Plan' })).not.toBeChecked();
    expect(screen.getByRole('radio', { name: 'Pick them' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /^Head inspector/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: '2' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'I test it by hand before review' })).toBeChecked();
    // The Foreman's model of a started job is shown, locked, not edited.
    expect(screen.queryByRole('combobox', { name: /Foreman/ })).toBeNull();
    const foreman = panel.querySelector('.drawer-model')!;
    expect(foreman).toHaveTextContent('Foreman');
    expect(foreman).toHaveTextContent('Opus 5.5');
    expect(foreman).toHaveTextContent(FOREMAN_MODEL_NOTE);
    expect(FOREMAN_MODEL_NOTE).toBe('Fixed for this job. Change model… in the job menu starts the job again.');
    expect(optionWords(screen.getByRole('combobox', { name: /Checks/ }))).toEqual(['Opus 5.5', 'Fable 5.2', 'Sonnet 5.5', 'Haiku 5.5']);
    expect(screen.getByRole('textbox', { name: 'Process notes' })).toHaveValue('Keep it small.');
    const save = screen.getByRole('button', { name: 'Save options' });
    expect(save).toBeDisabled();
    // Every control has a hover hint.
    for (const el of panel.querySelectorAll('label:not(.sr-only), button, legend, select, textarea')) expect(el.closest('[title]'), el.textContent ?? '').not.toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: /^Locksmith/ }));
    fireEvent.click(screen.getByRole('radio', { name: '3' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Before PR #1 opens' }));
    pickOption(screen.getByRole('combobox', { name: /Checks/ }), HAIKU);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Plan' }));
    expect(screen.getByRole('tab', { name: 'Options (unsaved changes)' })).toBeInTheDocument();
    fireEvent.click(save);
    expect(await screen.findByText(/The Foreman reads this from its next stage/)).toBeInTheDocument();
    expect(post).toHaveBeenCalledWith('/api/job/alpha/options', {
      options: {
        level: 1, skip: ['spec', 'refine', 'investigate', 'spec-update', 'plan'], provided: {},
        reviewers: ['feature-reviewer', 'feature-review-permissions'], review_rounds: 3, manual_test: true,
        fable_checks: ['pr'], models: { foreman: OPUS, build: OPUS, checks: HAIKU }, notes: 'Keep it small.', all_fable: false, effort: null,
      },
      updated_at: LOADED, // the options' updated_at as loaded, so a change made elsewhere isn't overwritten
    });
    const summary = screen.getByText(/The Foreman reads this from its next stage/).closest('.drawer-summary')!;
    expect(summary).toHaveTextContent('Reviewers: Head inspector, at most 3 fix rounds.');
    expect(screen.getByRole('button', { name: 'Save options' })).toBeDisabled();
  });

  it('a new level brings its defaults and names the consequence; Reset puts the level’s defaults back', async () => {
    const { post } = await openOptions();
    fireEvent.click(screen.getByRole('radio', { name: /^L2 Standard/ }));
    expect(screen.getByText(/^If you save: L1→L2 adds:/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Spec' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /^Refine/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Auto' })).toBeChecked();
    expect(screen.getByRole('combobox', { name: /Checks/ })).toHaveAttribute('data-value', SONNET);
    expect(screen.getByRole('radio', { name: '2' })).toBeChecked(); // fix rounds kept
    // Change a few things, then Reset to L2's defaults (fix rounds back to 1, notes kept).
    fireEvent.click(screen.getByRole('checkbox', { name: 'After the spec is written' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'I test it by hand before review' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset to level defaults' }));
    expect(screen.getByRole('checkbox', { name: 'After the spec is written' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'I test it by hand before review' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save options' }));
    await screen.findByText(/The Foreman reads this from its next stage/);
    expect(post).toHaveBeenCalledWith('/api/job/alpha/options', {
      options: {
        level: 2, skip: ['refine'], provided: {}, reviewers: 'auto', review_rounds: 1, manual_test: true,
        fable_checks: [], models: { foreman: OPUS, build: OPUS, checks: SONNET }, notes: 'Keep it small.', all_fable: false, effort: null,
      },
      updated_at: LOADED,
    });
  });

  it('on an Auto job the hand-test option is replaced by a line, and saving leaves its stored value alone', async () => {
    const { post } = await openOptions({ auto: true });
    expect(screen.queryByRole('checkbox', { name: 'I test it by hand before review' })).toBeNull();
    expect(screen.getByText('Auto skips your hand test on this job. The recorded evidence still runs.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'After the spec is written' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save options' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1].options.manual_test).toBe(true);
  });

  it('Effort: Default first, on every job, with when it is used; a pick is saved, and Default again takes it out', async () => {
    const { post, store } = await openOptions();
    act(() => store.dispatch({ type: 'settings', settings: { policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } } }));
    const group = screen.getByRole('group', { name: 'Effort' });
    expect(within(group).getAllByRole('radio').map((r) => r.closest('label')!.textContent!.trim())).toEqual(['Default (Medium)', 'Low', 'Medium', 'High']);
    expect(within(group).getByRole('radio', { name: 'Default (Medium)' })).toBeChecked();
    expect(group).toHaveTextContent('Used when Auto is on.');
    fireEvent.click(within(group).getByRole('radio', { name: 'High' }));
    fireEvent.click(screen.getByRole('radio', { name: /^L2 Standard/ })); // a level change keeps it
    fireEvent.click(screen.getByRole('button', { name: 'Save options' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1].options.effort).toBe('high');
    await screen.findByText(/The Foreman reads this from its next stage/);
    expect(within(group).getByRole('radio', { name: 'High' })).toBeChecked();
    fireEvent.click(within(group).getByRole('radio', { name: 'Default (Medium)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save options' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][1].options.effort).toBeNull();
  });

  it('Effort: Default says High while L3 is picked, and follows the setting’s word', async () => {
    const { store } = await openOptions();
    const group = screen.getByRole('group', { name: 'Effort' });
    fireEvent.click(screen.getByRole('radio', { name: /^L3 Large/ }));
    expect(within(group).getByRole('radio', { name: 'Default (High)' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: /^L1 Small/ }));
    act(() => store.dispatch({ type: 'settings', settings: { policy: 'hands-off', workflow: { finishLine: 'pr1-merged', autoEffort: 'low' } } }));
    expect(within(group).getByRole('radio', { name: 'Default (Low)' })).toBeChecked();
  });

  it('with Auto off the hand-test checkbox is there and the Auto line is not', async () => {
    await openOptions({ auto: false });
    expect(screen.getByRole('checkbox', { name: 'I test it by hand before review' })).toBeInTheDocument();
    expect(screen.queryByText(/Auto skips your hand test/)).toBeNull();
  });

  it('a new level keeps your own testing choice and models (ones not the old level’s default), like the level chips; the Foreman’s model is posted unchanged', async () => {
    // Not testing it yourself and a Sonnet build are this L1 job's own choices; Opus checks are L1's default.
    const { post } = await openOptions({ options: { ...L1, manual_test: false, models: { foreman: FABLE, build: SONNET, checks: OPUS } } });
    fireEvent.click(screen.getByRole('radio', { name: /^L2 Standard/ }));
    expect(screen.getByRole('checkbox', { name: 'I test it by hand before review' })).not.toBeChecked();
    expect(screen.getByRole('combobox', { name: /Build/ })).toHaveAttribute('data-value', SONNET);
    expect(screen.getByRole('combobox', { name: /Checks/ })).toHaveAttribute('data-value', SONNET); // follows L2
    fireEvent.click(screen.getByRole('button', { name: 'Save options' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1].options).toMatchObject({ level: 2, manual_test: false, models: { foreman: FABLE, build: SONNET, checks: SONNET } });
    // Reset puts the level's own defaults back, except the Foreman's model.
    fireEvent.click(await screen.findByRole('radio', { name: /^L3 Large/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset to level defaults' }));
    expect(screen.getByRole('checkbox', { name: 'I test it by hand before review' })).toBeChecked();
    expect(screen.getByRole('combobox', { name: /Build/ })).toHaveAttribute('data-value', OPUS);
    fireEvent.click(screen.getByRole('button', { name: 'Save options' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][1].options.models).toEqual({ foreman: FABLE, build: OPUS, checks: SONNET });
  });

  it('the whole job on Fable 5.2: one switch puts the build and checks on Fable and locks them, and is saved', async () => {
    const { post } = await openOptions();
    const panel = screen.getByRole('tabpanel', { name: 'Options' });
    const all = screen.getByRole('checkbox', { name: 'Run the whole job on Fable 5.2' });
    expect(all).not.toBeChecked();
    fireEvent.click(all);
    expect(all).toBeChecked();
    expect(screen.getByRole('combobox', { name: /Build/ })).toHaveAttribute('data-value', FABLE);
    expect(screen.getByRole('combobox', { name: /Checks/ })).toHaveAttribute('data-value', FABLE);
    expect(screen.getByRole('combobox', { name: /Build/ })).toBeDisabled();
    expect(panel).toHaveTextContent('Everyone runs on Fable 5.2. The Foreman moves to it with your next message.');
    expect(screen.getByRole('combobox', { name: /Foreman/ })).toHaveAttribute('data-value', FABLE);
    fireEvent.click(screen.getByRole('button', { name: 'Save options' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1].options).toMatchObject({ all_fable: true, models: { foreman: FABLE, build: FABLE, checks: FABLE } });
  });

  it('the options editor’s model fields are locked for a started job and open for a job not yet started', async () => {
    const started = await openOptions({ started: true });
    const panelOf = () => screen.getByRole('tabpanel', { name: 'Options' });
    expect(panelOf().querySelector('.drawer-model-label')).toHaveTextContent('Foreman model:');
    expect(panelOf().querySelector('.drawer-model')).toHaveAttribute('title', expect.stringContaining(FOREMAN_MODEL_NOTE));
    expect(screen.queryByRole('combobox', { name: /Foreman/ })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Run the whole job on Fable 5.2' })).toBeDisabled();
    // The crew's models are not the Foreman's: they stay open.
    expect(screen.getByRole('combobox', { name: /Build/ })).toBeEnabled();
    started.unmount();

    await openOptions({ started: false });
    expect(screen.getByRole('combobox', { name: /Foreman/ })).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: 'Run the whole job on Fable 5.2' })).toBeEnabled();
    expect(screen.queryByText(FOREMAN_MODEL_NOTE)).toBeNull();
  });

  it('a job not yet started can have its Foreman model chosen here, and it is posted', async () => {
    const { post } = await openOptions({ started: false });
    pickOption(screen.getByRole('combobox', { name: /Foreman/ }), HAIKU);
    fireEvent.click(screen.getByRole('button', { name: 'Save options' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1].options.models).toEqual({ foreman: HAIKU, build: OPUS, checks: OPUS });
  });

  it('turning the whole job on Fable off puts the build and checks back to the level’s', async () => {
    await openOptions({ options: { ...L1, all_fable: true, models: { foreman: FABLE, build: FABLE, checks: FABLE } } });
    const all = screen.getByRole('checkbox', { name: 'Run the whole job on Fable 5.2' });
    expect(all).toBeChecked();
    fireEvent.click(all);
    expect(screen.getByRole('combobox', { name: /Build/ })).toHaveAttribute('data-value', OPUS); // L1's
    expect(screen.getByRole('combobox', { name: /Checks/ })).toHaveAttribute('data-value', OPUS);
    expect(screen.getByRole('combobox', { name: /Build/ })).toBeEnabled();
  });

  it('a job saved on Fable 5.1 opens on Fable 5.2', async () => {
    await openOptions({ started: true, options: { ...L1, models: { foreman: 'claude-fable-5-1', build: 'claude-fable-5-1', checks: OPUS } } });
    expect(screen.getByRole('combobox', { name: /Build/ })).toHaveAttribute('data-value', FABLE);
    expect(screen.getByRole('tabpanel', { name: 'Options' }).querySelector('.drawer-model-value')).toHaveTextContent('Fable 5.2');
  });

  it('what a level change adds leaves out the stages the job has finished', async () => {
    await openOptions({ options: { ...L1, level: 2, skip: ['refine'], reviewers: 'auto' }, stage: 'plan' });
    fireEvent.click(screen.getByRole('radio', { name: /^L3 Large/ }));
    const line = screen.getByText(/^If you save: L2→L3 adds:/);
    expect(line).toHaveTextContent('Fable at plan + review');
    expect(line).not.toHaveTextContent('product interview');
  });

  it('a save after the options changed elsewhere is refused: it says so, keeps your edits, and Reload loads them as saved', async () => {
    const post = vi.fn(async () => { throw new ApiError(409, 'These options changed elsewhere since you opened them.', { code: 'options-changed' }); });
    const { get } = await openOptions({ post });
    fireEvent.click(screen.getByRole('radio', { name: '3' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save options' }));
    const alert = await within(screen.getByRole('tabpanel', { name: 'Options' })).findByRole('alert');
    expect(alert).toHaveTextContent(OPTIONS_CHANGED);
    expect(OPTIONS_CHANGED).toBe('These options changed elsewhere since you opened them. Reload to see them (your edits will be lost) or keep editing.');
    expect(screen.getByRole('radio', { name: '3' })).toBeChecked(); // your edits stay
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    const loads = get.mock.calls.filter(([p]) => p === '/api/job/alpha').length;
    fireEvent.click(within(alert).getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(screen.getByRole('radio', { name: '2' })).toBeChecked());
    expect(get.mock.calls.filter(([p]) => p === '/api/job/alpha').length).toBe(loads + 1);
    expect(within(screen.getByRole('tabpanel', { name: 'Options' })).queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });

  it('shows the dashboard’s refusal inline and keeps your changes', async () => {
    await openOptions({ post: vi.fn(async () => { throw new ApiError(400, 'Models: “x” isn’t a model the crew can use for the build.'); }) });
    fireEvent.click(screen.getByRole('radio', { name: '1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save options' }));
    expect(await within(screen.getByRole('tabpanel', { name: 'Options' })).findByRole('alert')).toHaveTextContent('isn’t a model the crew can use');
    expect(screen.getByRole('radio', { name: '1' })).toBeChecked();
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  });

  it('lists provided documents read only (no link to the old pages), and their stages stay skipped', async () => {
    await openOptions({ options: { ...L1, level: 2, skip: ['refine', 'plan'], provided: { plan: '/tmp/fw-test/plan.md' }, reviewers: 'auto' } });
    const docs = screen.getByRole('region', { name: 'Documents you provided' });
    expect(docs).toHaveTextContent('Implementation plan /tmp/fw-test/plan.md');
    expect(within(docs).queryByRole('link')).toBeNull();
    expect(docs).toHaveTextContent('isn’t possible from this page yet');
    const plan = screen.getByRole('checkbox', { name: /^Plan/ });
    expect(plan).toBeChecked();
    expect(plan).toBeDisabled();
  });

  it('with unsaved options (and notes), closing asks first, naming both', async () => {
    const { onClose } = await openOptions();
    fireEvent.click(screen.getByRole('radio', { name: '3' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close the drawer' }));
    expect(within(drawer()).getByRole('alert')).toHaveTextContent('Your options have unsaved changes');
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByRole('tab', { name: /^Options/ })).toHaveFocus(); // back where you were
    fireEvent.click(screen.getByRole('tab', { name: 'Notes' }));
    fireEvent.change(await notesBox(), { target: { value: 'Something new.' } });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(within(drawer()).getByRole('alert')).toHaveTextContent('Your notes and options have unsaved changes');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('with Screens or Clarify set to Always, that stage’s skip box is off limits, with the reason; Off or Auto leaves it free', async () => {
    const skippable = [
      { id: 'clarify', label: 'Clarify (questions before the spec)' }, { id: 'spec', label: 'Spec' }, { id: 'refine', label: 'Refine (product interview)' },
      { id: 'wireframe', label: 'Screens (wireframes)' }, { id: 'investigate', label: 'Investigate' }, { id: 'spec-update', label: 'Spec update' }, { id: 'plan', label: 'Plan' }, { id: 'test', label: 'Test (the crew’s checks)' }, { id: 'review', label: 'Review' },
    ];
    const l2: JobOptions = { ...L1, level: 2, skip: ['refine'], reviewers: 'auto' };
    const { post, unmount } = await openOptions({ options: { ...l2, wireframes: 'always', clarify: 'always' }, lists: { ...LISTS, skippable } });
    const screens = screen.getByRole('checkbox', { name: /^Screens \(wireframes\)/ });
    const clarify = screen.getByRole('checkbox', { name: /^Clarify \(questions before the spec\)/ });
    expect(screens).toBeDisabled();
    expect(screens).not.toBeChecked();
    expect(screens.closest('label')).toHaveTextContent('(set to Always)');
    expect(screens.closest('label')).toHaveAttribute('title', ALWAYS_NOTES.wireframes);
    expect(clarify).toBeDisabled();
    const panel = screen.getByRole('tabpanel', { name: 'Options' });
    expect(panel).toHaveTextContent(ALWAYS_NOTES.wireframes);
    expect(panel).toHaveTextContent(ALWAYS_NOTES.clarify);
    expect(ALWAYS_NOTES.wireframes).toBe('Screens is set to Always on this job, so the Screens stage runs: it can’t be skipped here.');
    // Other stages are still yours to skip, and what is posted leaves the kept stages out.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save options' }));
    await screen.findByText(/The Foreman reads this from its next stage/);
    expect(post.mock.calls[0][1].options.skip).toEqual(['refine', 'plan']);
    unmount();
    // Off (or Auto): the boxes work as before.
    await openOptions({ options: { ...l2, wireframes: 'off', clarify: 'auto' }, lists: { ...LISTS, skippable } });
    const free = screen.getByRole('checkbox', { name: /^Screens \(wireframes\)/ });
    expect(free).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: /^Clarify/ })).toBeEnabled();
    expect(screen.getByRole('tabpanel', { name: 'Options' })).not.toHaveTextContent('set to Always');
    fireEvent.click(free);
    expect(free).toBeChecked();
  });

  it('a job with no options yet starts from its level’s defaults', async () => {
    const { post } = await openOptions({ options: null });
    expect(screen.getByRole('radio', { name: /^L1 Small/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: '1' })).toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: 'When the review is wrapped up' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save options' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1].options).toMatchObject({ level: 1, fable_checks: ['review'], notes: '' });
  });

  // The Auto queue (Task 17): Auto runs L3 jobs, so an L3 job in Auto skips the hand test like any other.
  it('an L3 job in Auto: the hand test is replaced by the Auto line; with Auto off the checkbox is there', async () => {
    await openOptions({ auto: true, jobLevel: 3 });
    expect(screen.getByText('Auto skips your hand test on this job. The recorded evidence still runs.')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'I test it by hand before review' })).toBeNull();
    cleanup();
    await openOptions({ auto: false, jobLevel: 3 });
    expect(screen.getByRole('checkbox', { name: 'I test it by hand before review' })).toBeInTheDocument();
    expect(screen.queryByText(/Auto skips your hand test/)).toBeNull();
  });
});
