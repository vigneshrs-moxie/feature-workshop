import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../../api/client';
import type { Meta, Settings } from '../../api/types';
import { createStore, WorkshopContext, type Store } from '../../state/store';
import { snapshot } from '../../state/test-fixtures';
import { finishLineLabel, WorkflowSettings } from './WorkflowSettings';

const FINISH_LINES: NonNullable<Meta['finishLines']> = [
  { id: 'pr1-open', label: 'PR #1 open', hint: 'Done when the Foreman has opened PR #1 from your fork.' },
  { id: 'pr1-merged', label: 'PR #1 merged', hint: 'Done when your work is on the Moxie branch. From here on it waits on other people.' },
  { id: 'staging', label: 'In staging', hint: 'Done when PR #2 is merged and QA can see it.' },
  { id: 'main', label: 'In main', hint: 'Done when the release PR has carried it to main.' },
  { id: 'marked', label: 'When I mark it done', hint: 'Only Mark done counts.' },
];

// What the Inbox's answer says about Orbit showing tags to the token.
let inboxTagsShown: boolean | undefined;
let inboxTokenPresent: boolean | undefined;

function setup(settings: Settings, finishLines: Meta['finishLines'] = FINISH_LINES, post?: (path: string, body: unknown) => Promise<unknown>) {
  const store: Store = createStore();
  store.dispatch({ type: 'snapshot', snapshot: snapshot({ meta: { token: 't', settings, finishLines } }) });
  // The dashboard answers with the settings merged, as POST /api/settings does.
  const answer = post ?? (async (_p: string, body: unknown) => {
    const now = store.getState().meta!.settings!;
    const b = body as { workflow?: Partial<Settings['workflow']> };
    return { ...now, workflow: { ...now.workflow, ...b.workflow } };
  });
  const api = { post: vi.fn(answer), get: vi.fn(async () => ({ tagsShown: inboxTagsShown, tokenPresent: inboxTokenPresent })) } as unknown as ApiClient;
  render(<WorkshopContext.Provider value={{ store, api }}><WorkflowSettings /></WorkshopContext.Provider>);
  return { store, post: api.post as ReturnType<typeof vi.fn> };
}

afterEach(() => { localStorage.clear(); inboxTagsShown = undefined; inboxTokenPresent = undefined; });

describe('Settings → Workflow', () => {
  it('offers the finish line’s choices in the dashboard’s words, the default marked, and saves a pick', async () => {
    const { post, store } = setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } });
    const group = screen.getByRole('group', { name: 'Finish line' });
    const radios = within(group).getAllByRole('radio');
    expect(radios.map((r) => (r as HTMLInputElement).value)).toEqual(['pr1-open', 'pr1-merged', 'staging', 'main', 'marked']);
    expect(within(group).getByRole('radio', { name: /PR #1 merged/ })).toBeChecked();
    expect(within(group).getByRole('radio', { name: /PR #1 merged/ }).closest('label')).toHaveTextContent('Default');
    expect(within(group).getByText('Done when PR #2 is merged and QA can see it.')).toBeInTheDocument();
    for (const r of radios) expect(r.closest('label')).toHaveAttribute('title');
    fireEvent.click(within(group).getByRole('radio', { name: /In main/ }));
    await waitFor(() => expect(within(group).getByRole('radio', { name: /In main/ })).toBeChecked());
    expect(post).toHaveBeenCalledWith('/api/settings', { workflow: { finishLine: 'main' } });
    expect(store.getState().meta?.settings?.workflow?.finishLine).toBe('main');
  });

  it('Screens and Clarify for new jobs: Auto by default, each with what Auto means, saved on their own', async () => {
    const { post } = setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } });
    const screens = screen.getByRole('radiogroup', { name: 'Screens (wireframes) for new jobs' });
    const clarify = screen.getByRole('radiogroup', { name: 'Clarify questions for new jobs' });
    for (const g of [screens, clarify]) {
      expect(within(g).getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['auto', 'always', 'off']);
      expect(within(g).getByRole('radio', { name: 'Auto' })).toBeChecked();
    }
    expect(screen.getByText('Auto: At L2 and L3, when the spec names a screen.')).toBeInTheDocument();
    expect(screen.getByText('Auto: When the request leaves a product decision open.')).toBeInTheDocument();
    fireEvent.click(within(screens).getByRole('radio', { name: 'Always' }));
    await waitFor(() => expect(within(screens).getByRole('radio', { name: 'Always' })).toBeChecked());
    expect(post).toHaveBeenLastCalledWith('/api/settings', { workflow: { wireframes: 'always' } });
    fireEvent.click(within(clarify).getByRole('radio', { name: 'Off' }));
    await waitFor(() => expect(within(clarify).getByRole('radio', { name: 'Off' })).toBeChecked());
    expect(post).toHaveBeenLastCalledWith('/api/settings', { workflow: { clarify: 'off' } });
    // Screens kept its own value: the dashboard merged, the page followed.
    expect(within(screens).getByRole('radio', { name: 'Always' })).toBeChecked();
  });

  it('reads a stored choice, and says when the dashboard sent no finish line choices', () => {
    setup({ policy: 'hands-off', workflow: { finishLine: 'staging', wireframes: 'off', clarify: 'always' } }, []);
    expect(screen.getByRole('note')).toHaveTextContent('didn’t send the finish line’s choices');
    expect(screen.getByRole('note')).toHaveTextContent('In staging');
    expect(within(screen.getByRole('radiogroup', { name: /Screens/ })).getByRole('radio', { name: 'Off' })).toBeChecked();
    expect(within(screen.getByRole('radiogroup', { name: /Clarify/ })).getByRole('radio', { name: 'Always' })).toBeChecked();
  });

  it('says what went wrong when a save fails', async () => {
    setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } }, FINISH_LINES, async () => { throw new Error('The dashboard is away.'); });
    fireEvent.click(screen.getByRole('radio', { name: /In main/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The dashboard is away.');
    expect(screen.getByRole('radio', { name: /PR #1 merged/ })).toBeChecked();
  });

  it('finishLineLabel prefers the dashboard’s words and falls back before they arrive', () => {
    expect(finishLineLabel('main', FINISH_LINES)).toBe('In main');
    expect(finishLineLabel(undefined, FINISH_LINES)).toBe('PR #1 merged');
    expect(finishLineLabel('marked', undefined)).toBe('When I mark it done');
    expect(finishLineLabel('staging', [{ id: 'staging', label: 'Staging, says the server' }])).toBe('Staging, says the server');
  });

  it('Choose the level for me: off by default, saves autoLevel when ticked', async () => {
    const { post, store } = setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } });
    const box = screen.getByRole('checkbox', { name: 'Choose the level for me' });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/settings', { workflow: { autoLevel: true } }));
    await waitFor(() => expect(store.getState().meta?.settings?.workflow?.autoLevel).toBe(true));
  });

  it('the Inbox switch saves inboxSuggest and shows the explanation', async () => {
    const { post, store } = setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } });
    const group = screen.getByRole('group', { name: 'Inbox' });
    const box = within(group).getByRole('checkbox', { name: 'Suggest what to start next' });
    expect(box).toBeChecked();
    expect(group).toHaveTextContent('Haiku on this laptop picks up to three to start next and says why.');
    // m15: what the small model gets, said truly: a name typed into a ticket is still there.
    expect(group).toHaveTextContent('It gets each ticket’s title and the start of its description, without mentions, email addresses or the names Orbit attaches. A name typed into the text is still there.');
    expect(group).not.toHaveTextContent('Never names');
    fireEvent.click(box);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/settings', { workflow: { inboxSuggest: false } }));
    await waitFor(() => expect(store.getState().meta?.settings?.workflow?.inboxSuggest).toBe(false));
    expect(box).not.toBeChecked();
  });

  it('Auto workspace: on unless turned off, its words, saves autoLock', async () => {
    const { post, store } = setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } });
    const group = screen.getByRole('group', { name: 'Auto workspace' });
    const box = within(group).getByRole('checkbox', { name: 'Run Auto jobs in a locked workspace' });
    expect(box).toBeChecked();
    expect(group).toHaveTextContent('Commands run inside the job’s own folder; only pushes and pull requests leave it. Applies to jobs started from now on, and a job started locked stays locked until the job is closed.');
    fireEvent.click(box);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/settings', { workflow: { autoLock: false } }));
    await waitFor(() => expect(store.getState().meta?.settings?.workflow?.autoLock).toBe(false));
    expect(box).not.toBeChecked();
  });

  it('Auto workspace: with skills too old for a locked workspace, the toggle says so (final fix wave, item 8)', () => {
    const show = (skill: Meta['skill']) => {
      const store: Store = createStore();
      store.dispatch({ type: 'snapshot', snapshot: snapshot({ meta: { token: 't', settings: { policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } }, finishLines: FINISH_LINES, skill } }) });
      const api = { post: vi.fn(), get: vi.fn(async () => ({})) } as unknown as ApiClient;
      const view = render(<WorkshopContext.Provider value={{ store, api }}><WorkflowSettings /></WorkshopContext.Provider>);
      const text = screen.getByRole('group', { name: 'Auto workspace' }).textContent;
      view.unmount();
      return text;
    };
    const words = 'The installed workflow skills are too old for a locked workspace.';
    expect(show({ installed: true, levels: true, locked: false, path: '/s/feature/job-options.md' })).toContain(words);
    expect(show({ installed: false, levels: false, locked: false, path: '/s/feature/job-options.md' })).toContain(words);
    expect(show({ installed: true, levels: true, locked: true, path: '/s/feature/job-options.md' })).not.toContain(words);
  });

  it('Record evidence in locked Auto jobs: off unless turned on, its words, saves autoLockRecord', async () => {
    const { post, store } = setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } });
    const group = screen.getByRole('group', { name: 'Auto workspace' });
    const box = within(group).getByRole('checkbox', { name: 'Record evidence in locked Auto jobs' });
    expect(box).not.toBeChecked();
    expect(group).toHaveTextContent('Off: nothing is recorded, and Starbase never copies your settings file into a locked job’s worktree.');
    fireEvent.click(box);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/settings', { workflow: { autoLockRecord: true } }));
    await waitFor(() => expect(store.getState().meta?.settings?.workflow?.autoLockRecord).toBe(true));
    // On: the line says what that opens (the final fix wave, item 5).
    await waitFor(() => expect(group).toHaveTextContent('On: while it records, a locked job’s code reaches Auto’s database as its owner, so it can do anything that owner can on this computer’s database server.'));
    expect(group).not.toHaveTextContent('Off: nothing is recorded');
  });

  it('Auto effort: Low, Medium or High, Medium unless set, saved on its own', async () => {
    const { post, store } = setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } });
    const group = screen.getByRole('radiogroup', { name: 'Auto effort' });
    expect(within(group).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Low', 'Medium', 'High']);
    expect(within(group).getByRole('radio', { name: 'Medium' })).toBeChecked();
    expect(screen.getByText('How hard Auto jobs think. Reviewers keep their own.')).toBeInTheDocument();
    fireEvent.click(within(group).getByRole('radio', { name: 'Medium' }));
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(within(group).getByRole('radio', { name: 'High' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/settings', { workflow: { autoEffort: 'high' } }));
    await waitFor(() => expect(store.getState().meta?.settings?.workflow?.autoEffort).toBe('high'));
    expect(within(group).getByRole('radio', { name: 'High' })).toBeChecked();
  });

  it('Auto start: its words, a switch that needs a tag, and a save of the whole setting', async () => {
    const { post, store } = setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } });
    const group = screen.getByRole('group', { name: 'Auto start' });
    const box = within(group).getByRole('checkbox', { name: 'Start a job by itself for tickets with this tag' });
    const tag = within(group).getByRole('textbox', { name: 'Orbit tag' });
    expect(tag).toHaveAttribute('placeholder', 'auto');
    expect(box).not.toBeChecked();
    expect(group).toHaveTextContent('Only tickets assigned to you, in Inbox order. Nothing starts while the Claude limit warning shows.');
    fireEvent.click(box);
    expect(await within(group).findByText('Write a tag’s name to turn this on.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    fireEvent.change(tag, { target: { value: ' auto ' } });
    fireEvent.click(box);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/settings', { workflow: { autoStart: { on: true, tag: 'auto' } } }));
    await waitFor(() => expect(store.getState().meta?.settings?.workflow?.autoStart).toEqual({ on: true, tag: 'auto' }));
    expect(box).toBeChecked();
  });

  it('Auto start says so when Orbit shows no tags to the token', async () => {
    inboxTagsShown = false;
    setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged', autoStart: { on: true, tag: 'auto' } } });
    const group = screen.getByRole('group', { name: 'Auto start' });
    expect(await within(group).findByText('Orbit doesn’t show tags to your token, so nothing starts by itself.')).toBeInTheDocument();
  });

  it('Auto start: changing the tag saves it, and the box takes at most 60 characters', async () => {
    const { post } = setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged', autoStart: { on: true, tag: 'auto' } } });
    const tag = within(screen.getByRole('group', { name: 'Auto start' })).getByRole('textbox', { name: 'Orbit tag' });
    expect(tag).toHaveAttribute('maxlength', '60');
    fireEvent.change(tag, { target: { value: 'nightly' } });
    fireEvent.blur(tag);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/settings', { workflow: { autoStart: { on: true, tag: 'nightly' } } }));
  });

  // m10: the Auto start group's small faults.
  it('Auto start: typing the tag then clicking the switch saves once', async () => {
    const { post } = setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } });
    const group = screen.getByRole('group', { name: 'Auto start' });
    const tag = within(group).getByRole('textbox', { name: 'Orbit tag' });
    const box = within(group).getByRole('checkbox', { name: 'Start a job by itself for tickets with this tag' });
    tag.focus();
    fireEvent.change(tag, { target: { value: 'auto' } });
    // A click on the switch: the press moves the focus off the tag box first, then the switch changes.
    fireEvent.mouseDown(box);
    fireEvent.blur(tag);
    fireEvent.click(box);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/settings', { workflow: { autoStart: { on: true, tag: 'auto' } } }));
    expect(post.mock.calls.filter(([p]) => p === '/api/settings')).toHaveLength(1);
  });

  it('Auto start: clearing the tag while it is on says it is off because it needs a tag', async () => {
    const { post } = setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged', autoStart: { on: true, tag: 'auto' } } });
    const group = screen.getByRole('group', { name: 'Auto start' });
    const tag = within(group).getByRole('textbox', { name: 'Orbit tag' });
    fireEvent.change(tag, { target: { value: '' } });
    fireEvent.blur(tag);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/settings', { workflow: { autoStart: { on: false, tag: '' } } }));
    expect(await within(group).findByText('Auto start is off: it needs a tag.')).toBeInTheDocument();
    // M5: it goes as soon as the box has text again.
    fireEvent.change(tag, { target: { value: 'n' } });
    expect(within(group).queryByText('Auto start is off: it needs a tag.')).toBeNull();
  });

  it('Auto start with no Orbit token says it needs the token first', async () => {
    inboxTokenPresent = false;
    setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged', autoStart: { on: true, tag: 'auto' } } });
    const group = screen.getByRole('group', { name: 'Auto start' });
    expect(await within(group).findByText('Auto start needs the Orbit token (below) before it can start anything.')).toBeInTheDocument();
  });

  it('Auto start’s "Orbit tag" label stays on one line', () => {
    const css = readFileSync(path.join(process.cwd(), 'src/views/Settings/settings.css'), 'utf8');
    expect(/\.auto-start-tag-label\s*\{([^}]*)\}/.exec(css)?.[1]).toMatch(/white-space:\s*nowrap/);
    setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } });
    expect(within(screen.getByRole('group', { name: 'Auto start' })).getByText('Orbit tag')).toHaveClass('auto-start-tag-label');
  });

  it('Count my Claude Code use outside the app: on by default, posts countClaudeCode and says Saved beside it', async () => {
    const { post, store } = setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } });
    const group = screen.getByRole('group', { name: 'Telemetry' });
    const box = within(group).getByRole('checkbox', { name: 'Count my Claude Code use outside the app' });
    expect(box).toBeChecked();
    expect(group).toHaveTextContent('usage numbers only');
    expect(group).toHaveTextContent('Off: it is in Other use, as before.');
    fireEvent.click(box);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/settings', { workflow: { countClaudeCode: false } }));
    await waitFor(() => expect(store.getState().meta?.settings?.workflow?.countClaudeCode).toBe(false));
    expect(box).not.toBeChecked();
    expect(within(group).getByRole('status')).toHaveTextContent('Saved');
    fireEvent.click(box);
    await waitFor(() => expect(post).toHaveBeenLastCalledWith('/api/settings', { workflow: { countClaudeCode: true } }));
    await waitFor(() => expect(box).toBeChecked());
  });

  it('Count my Claude Code use: reads a stored off', () => {
    setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged', countClaudeCode: false } });
    expect(screen.getByRole('checkbox', { name: 'Count my Claude Code use outside the app' })).not.toBeChecked();
  });

  it('Sections at once across every stack: 3 until set, saved through the stacks cap, a plain refusal outside 1 to 20', async () => {
    const answer = async (p: string, body: unknown) => {
      const b = body as { cap: number };
      expect(p).toBe('/api/stacks/cap');
      return { settings: { policy: 'hands-off', workflow: { finishLine: 'pr1-merged', sectionsAtOnce: b.cap } }, stacks: [], globalCap: b.cap, globalRunning: 0 };
    };
    const { post, store } = setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged' } }, FINISH_LINES, answer);
    const box = screen.getByRole('spinbutton', { name: 'Sections at once, across every stack' });
    expect(box).toHaveValue('3');
    expect(screen.getByText(/A stack can set a lower number on its own page/)).toBeInTheDocument();
    fireEvent.change(box, { target: { value: '5' } });
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/stacks/cap', { cap: 5 }));
    await waitFor(() => expect(store.getState().meta?.settings?.workflow?.sectionsAtOnce).toBe(5));
    expect(box).toHaveValue('5');
    post.mockClear();
    fireEvent.change(box, { target: { value: '25' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Sections at once must be a whole number from 1 to 20.');
    expect(post).not.toHaveBeenCalled();
  });

  it('Sections at once: reads a stored number', () => {
    setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged', sectionsAtOnce: 7 } });
    expect(screen.getByRole('spinbutton', { name: 'Sections at once, across every stack' })).toHaveValue('7');
  });

  it('Auto start: Up to N jobs at a time goes to the settings route as max', async () => {
    const { post, store } = setup({ policy: 'hands-off', workflow: { finishLine: 'pr1-merged', autoStart: { on: true, tag: 'auto', max: 3 } } });
    const box = within(screen.getByRole('group', { name: 'Auto start' })).getByRole('spinbutton', { name: 'Jobs at a time' });
    expect(box).toHaveValue('3');
    fireEvent.change(box, { target: { value: '6' } });
    // Typing saves on leaving the box (Task 16 fix round 1, I1).
    fireEvent.focusOut(box);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/settings', { workflow: { autoStart: { on: true, tag: 'auto', max: 6 } } }));
    await waitFor(() => expect(store.getState().meta?.settings?.workflow?.autoStart).toEqual({ on: true, tag: 'auto', max: 6 }));
  });
});
