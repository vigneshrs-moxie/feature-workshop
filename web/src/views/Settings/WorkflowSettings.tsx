// Settings → Workflow: the finish line (what counts as a job being done: dashboard/lib/finish.js; the
// choices and their words come from the dashboard, meta.finishLines), then what a new job starts
// with: Screens (wireframes) and Clarify questions, each Auto / Always / Off. Saved on the dashboard
// (POST /api/settings { workflow }), so every browser agrees; follows changes made elsewhere (the
// 'settings' event). A job can change its own screens and clarify choice in its Notes and options.
// Last, how many sections of stacks build at once across every stack (POST /api/stacks/cap; a
// stack's own number, on its page, can be lower).
// Auto effort: how hard Auto jobs think (dashboard/lib/auto-effort.js); a job can choose its own.
// Review rounds (packet Q), next to the finish line: how often GitHub is checked while a job waits
// on a reviewer or its checks (1, 5, 10 or 30 minutes; POST /api/review/settings), and who reviews
// and merges each pull request, read from each repository's profile (GET /api/review routes).
// Telemetry (packet U): "Count my Claude Code use outside the app", on unless turned off
// (POST /api/settings { workflow: { countClaudeCode } }; the dashboard keeps it beside Telemetry's
// cache, lib/claude-code-usage.js). Off, Telemetry counts it in Other use, as before.
// Simple first (packet R): the finish line shows; the rest (GitHub, what a new job starts with, the
// level, stacks, Claude Code use and the Orbit token SettingsView passes in) waits in one More that
// names it. Each change says "Saved" beside its heading.
import { useEffect, useId, useState, type ReactNode } from 'react';
import { AUTO_EFFORTS, type AutoEffort, DEFAULT_AUTO_EFFORT, DEFAULT_FINISH_LINE, DEFAULT_SECTIONS_AT_ONCE, type FinishLine, MAX_SECTIONS_AT_ONCE, type Settings, WORKFLOW_CHOICES, type WorkflowChoice, type WorkflowSettings as Workflow } from '../../api/types';
import { HowThisWorks } from '../../components/HowThisWorks';
import { useWorkshop, useWorkshopPick } from '../../state/store';
import { useReviewList } from '../Review/useReview';
import '../Review/review.css';
import { Choice, Segmented } from '../../components/Choice';
import { NumberInput } from '../../components/Field';
import { Saved, useSaved } from '../../components/Saved';
import { SettingGroup, SettingsMore } from './SettingsMore';
import { AutoStartGroup } from './AutoStartGroup';
import type { InboxAnswer } from '../../api/types';
import { EFFORT_WORDS } from '../../lib/jobOptions';
import { BRAND } from '../../app/brand';

/** Only for a rail line before the dashboard has said its words (meta.finishLines is the source). */
const FALLBACK_LABELS: Record<FinishLine, string> = { 'pr1-open': 'PR #1 open', 'pr1-merged': 'PR #1 merged', staging: 'In staging', main: 'In main', marked: 'When I mark it done' };

/** The finish line's label, from the dashboard's list when it has arrived. */
export function finishLineLabel(line: FinishLine | undefined, lines: { id: string; label: string }[] | undefined): string {
  const id = line ?? DEFAULT_FINISH_LINE;
  return lines?.find((l) => l.id === id)?.label ?? FALLBACK_LABELS[id] ?? id;
}

const CHOICE_WORDS: Record<WorkflowChoice, string> = { auto: 'Auto', always: 'Always', off: 'Off' };

export const CHOICES: { id: 'wireframes' | 'clarify'; label: string; auto: string; hint: string }[] = [
  { id: 'wireframes', label: 'Screens (wireframes) for new jobs', auto: 'At L2 and L3, when the spec names a screen.', hint: 'Whether the crew draws the feature’s screens before the plan, for you to review. Always: every job that touches a screen. Off: never, unless you ask in the job.' },
  { id: 'clarify', label: 'Clarify questions for new jobs', auto: 'When the request leaves a product decision open.', hint: 'Whether the Foreman asks you a few questions, with the consequence of each answer, before the spec is drafted. Always: every job. Off: never; the spec writer decides alone.' },
];

export function WorkflowSettings({ children }: { children?: ReactNode }) {
  const { api, store } = useWorkshop();
  const { meta } = useWorkshopPick('meta');
  const w: Workflow = { finishLine: DEFAULT_FINISH_LINE, wireframes: 'auto', clarify: 'auto', ...(meta?.settings?.workflow ?? {}) };
  const lines = meta?.finishLines;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  const saved = useSaved();

  // Sections at once: typed into a box, saved once it is a whole number from 1 to 20.
  const atOnce = w.sectionsAtOnce ?? DEFAULT_SECTIONS_AT_ONCE;
  const [atOnceDraft, setAtOnceDraft] = useState(String(atOnce));
  useEffect(() => { setAtOnceDraft(String(atOnce)); }, [atOnce]);
  async function saveAtOnce(raw: string) {
    setAtOnceDraft(raw);
    const n = Number(raw);
    if (!raw.trim()) return;
    if (!Number.isInteger(n) || n < 1 || n > MAX_SECTIONS_AT_ONCE) { setError(`Sections at once must be a whole number from 1 to ${MAX_SECTIONS_AT_ONCE}.`); return; }
    if (n === atOnce) { setError(null); return; }
    setBusy(true);
    setError(null);
    try { store.dispatch({ type: 'settings', settings: (await api.post<{ settings: Settings }>('/api/stacks/cap', { cap: n })).settings }); saved.mark('stacks'); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  // Whether Orbit shows tags to this token, read from the Inbox's answer while Auto start is on.
  const [tagsShown, setTagsShown] = useState<boolean | undefined>(undefined);
  // And whether a token is saved at all (m10): Auto start can start nothing without one.
  const [tokenSet, setTokenSet] = useState<boolean | undefined>(undefined);
  const autoOn = w.autoStart?.on === true;
  useEffect(() => {
    if (!autoOn) { setTagsShown(undefined); setTokenSet(undefined); return undefined; }
    let live = true;
    Promise.resolve(api.get<InboxAnswer>('/api/orbit/inbox')).then((a) => {
      if (!live) return;
      setTagsShown(typeof a?.tagsShown === 'boolean' ? a.tagsShown : undefined);
      setTokenSet(typeof a?.tokenPresent === 'boolean' ? a.tokenPresent : undefined);
    }).catch(() => {});
    return () => { live = false; };
  }, [api, autoOn]);

  async function save(patch: Partial<Workflow>, what: string) {
    setBusy(true);
    setError(null);
    try { store.dispatch({ type: 'settings', settings: await api.post<Settings>('/api/settings', { workflow: patch }) }); saved.mark(what); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  return (
    <section className="workflow-settings" aria-label="Workflow" aria-busy={busy}>
      <h3 className="settings-heading">Workflow</h3>
      <HowThisWorks id="workflow-settings">
        <p>The <strong>finish line</strong> says what counts as a job being done, everywhere at once: the Done group and notification, the Play quest, the goal flag on each job’s trail. Marking a job done always counts. A job past the line but not in main yet sits in <strong>Shipping</strong>, where nothing asks you anything.</p>
        <p><strong>Screens</strong> and <strong>Clarify questions</strong> are what a new job starts with; its Notes and options can change them for that job. On Auto the workflow decides from the job’s level and what the request says.</p>
      </HowThisWorks>
      <SettingGroup className="rule-options finish-line" disabled={busy} setting="finish-line" title="Finish line" saved={<Saved tick={saved.tick('finish')} />}>
        {lines?.length ? lines.map((l) => (
          <label key={l.id} className={`rule-option${w.finishLine === l.id ? ' is-picked' : ''}`} title={l.hint}>
            <Choice type="radio" name={`${id}-finish`} value={l.id} checked={w.finishLine === l.id} onChange={() => void save({ finishLine: l.id }, 'finish')} />
            <span className="rule-option-body">
              <span className="rule-option-kind">{l.label}{l.id === DEFAULT_FINISH_LINE && <span className="chip">Default</span>}</span>
              <span className="muted">{l.hint}</span>
            </span>
          </label>
        )) : (
          <p className="muted" role="note">{BRAND.name} didn’t send the finish line’s choices. Update it and start it again; until then it uses {finishLineLabel(w.finishLine, undefined)}.</p>
        )}
      </SettingGroup>
      <SettingsMore id="workflow-more" label="More: GitHub, the Inbox and Auto start, what new jobs start with, the level, stacks, Claude Code use and the Orbit token" holds={['github-every', 'pr-route', 'wireframes', 'clarify', 'auto-level', 'inbox-suggest', 'auto-start', 'auto-lock', 'auto-effort', 'sections-at-once', 'count-claude-code', 'orbit-token']}>
        <GithubEvery />
        <RouteTable />
        {CHOICES.map((c) => (
          <SettingGroup key={c.id} className="workflow-choice" disabled={busy} setting={c.id} hint={c.hint} title={c.label} saved={<Saved tick={saved.tick(c.id)} />}>
            <Segmented<WorkflowChoice>
              label={c.label}
              value={w[c.id] ?? 'auto'}
              disabled={busy}
              onChange={(v) => { if (v !== w[c.id]) void save(c.id === 'wireframes' ? { wireframes: v } : { clarify: v }, c.id); }}
              options={WORKFLOW_CHOICES.map((v) => ({ value: v, label: CHOICE_WORDS[v] }))}
            />
            <p className="muted settings-note-under">Auto: {c.auto}</p>
          </SettingGroup>
        ))}
        <SettingGroup className="workflow-choice" disabled={busy} setting="auto-level" title="Level" saved={<Saved tick={saved.tick('level')} />}>
          <label className="check">
            <Choice type="checkbox" checked={w.autoLevel === true} onChange={(e) => void save({ autoLevel: e.currentTarget.checked }, 'level')} />
            Choose the level for me
          </label>
          <p className="muted settings-note-under">The higher of the rules’ level and the Foreman’s wins, and it is never lowered. After each build the real changes are checked again and the level raised if a rule says so; the Foreman then stops before any PR. You are asked instead when L3 applies, the two differ by 2 or more, or the request is too short to judge.</p>
        </SettingGroup>
        <SettingGroup className="workflow-choice" disabled={busy} setting="inbox-suggest" title="Inbox" saved={<Saved tick={saved.tick('inbox')} />}>
          <label className="check">
            <Choice type="checkbox" checked={w.inboxSuggest !== false} onChange={(e) => void save({ inboxSuggest: e.currentTarget.checked }, 'inbox')} />
            Suggest what to start next
          </label>
          <p className="muted settings-note-under">When none of your tickets is ranked in Orbit, Haiku on this laptop picks up to three to start next and says why. It gets each ticket’s title and the start of its description, without mentions, email addresses or the names Orbit attaches. A name typed into the text is still there. It also gets each ticket’s type, severity, age and size, and which files your open jobs are changing; never internal notes or comments. It asks again only when your list changes, at most every 30 minutes, for less than a cent each time.</p>
        </SettingGroup>
        <AutoStartGroup
          setting={w.autoStart}
          tagsShown={tagsShown}
          tokenSet={tokenSet}
          busy={busy}
          onSave={async (next) => { store.dispatch({ type: 'settings', settings: await api.post<Settings>('/api/settings', { workflow: { autoStart: next } }) }); }}
        />
        <SettingGroup className="workflow-choice" disabled={busy} setting="auto-lock" title="Auto workspace" saved={<Saved tick={saved.tick('auto-lock')} />}>
          <label className="check">
            <Choice type="checkbox" checked={w.autoLock !== false} onChange={(e) => void save({ autoLock: e.currentTarget.checked }, 'auto-lock')} />
            Run Auto jobs in a locked workspace
          </label>
          <p className="muted settings-note-under">Commands run inside the job’s own folder; only pushes and pull requests leave it. Applies to jobs started from now on, and a job started locked stays locked for good.</p>
          {w.autoLock !== false && meta?.skill && meta.skill.locked !== true ? (
            <p className="perm-warn settings-note-under" role="note">The installed workflow skills are too old for a locked workspace. Until they are updated, new Auto jobs run as before, unlocked.</p>
          ) : null}
          <label className="check">
            <Choice type="checkbox" checked={w.autoLockRecord === true} onChange={(e) => void save({ autoLockRecord: e.currentTarget.checked }, 'auto-lock')} />
            Record evidence in locked Auto jobs
          </label>
          <p className="muted settings-note-under">
            {w.autoLockRecord === true
              ? 'On: while it records, a locked job’s code reaches Auto’s database as its owner, so it can do anything that owner can on this computer’s database server.'
              : `Off: nothing is recorded, and ${BRAND.name} never copies your settings file into a locked job’s worktree.`}
          </p>
        </SettingGroup>
        <SettingGroup className="workflow-choice" disabled={busy} setting="auto-effort" title="Auto effort" saved={<Saved tick={saved.tick('auto-effort')} />}>
          <Segmented<AutoEffort>
            label="Auto effort"
            value={w.autoEffort ?? DEFAULT_AUTO_EFFORT}
            disabled={busy}
            onChange={(v) => { if (v !== (w.autoEffort ?? DEFAULT_AUTO_EFFORT)) void save({ autoEffort: v }, 'auto-effort'); }}
            options={AUTO_EFFORTS.map((v) => ({ value: v, label: EFFORT_WORDS[v] }))}
          />
          <p className="muted settings-note-under">How hard Auto jobs think. Reviewers keep their own.</p>
        </SettingGroup>
        <SettingGroup className="workflow-choice" disabled={busy} setting="sections-at-once" title="Stacks" saved={<Saved tick={saved.tick('stacks')} />}>
          <div className="check">
            <NumberInput value={atOnceDraft} min={1} max={MAX_SECTIONS_AT_ONCE} onChange={(v) => void saveAtOnce(v)} aria-label="Sections at once, across every stack" />
            <span>Sections at once, across every stack</span>
          </div>
          <p className="muted settings-note-under">How many sections of big jobs split into a stack are built side by side, counting every stack. A stack can set a lower number on its own page. The rest wait, and the page says why. Default {DEFAULT_SECTIONS_AT_ONCE}.</p>
        </SettingGroup>
        <SettingGroup className="workflow-choice" disabled={busy} setting="count-claude-code" title="Telemetry" saved={<Saved tick={saved.tick('claude-code')} />}>
          <label className="check">
            <Choice type="checkbox" checked={w.countClaudeCode !== false} onChange={(e) => void save({ countClaudeCode: e.currentTarget.checked }, 'claude-code')} />
            Count my Claude Code use outside the app
          </label>
          <p className="muted settings-note-under">Telemetry reads this computer’s Claude Code logs for usage numbers only (never what was said or which files), so your Claude Code use shows by name instead of in Other use. This app’s own jobs are never counted twice. A teammate’s Claude Code on their own computer stays in Other use. Off: it is in Other use, as before.</p>
        </SettingGroup>
        {children}
      </SettingsMore>
      {error && <p className="field-problem" role="alert">{error}</p>}
    </section>
  );
}

/** How often GitHub is checked while a job waits: the choices, in minutes (lib/review-round.js GITHUB_EVERY_CHOICES). */
export const GITHUB_EVERY: readonly (1 | 5 | 10 | 30)[] = [1, 5, 10, 30];
export const GITHUB_EVERY_DEFAULT = 1;

/** "every 1 min" for the rail line. */
export const githubEveryLine = (settings: Settings | null | undefined) => `GitHub every ${settings?.review?.githubEveryMin ?? GITHUB_EVERY_DEFAULT} min`;

function GithubEvery() {
  const { api } = useWorkshop();
  const { meta } = useWorkshopPick('meta');
  const saved = meta?.settings?.review?.githubEveryMin ?? GITHUB_EVERY_DEFAULT;
  const [picked, setPicked] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const note = useSaved();
  useEffect(() => { setPicked(null); }, [saved]);
  const now = picked ?? saved;
  async function pick(n: 1 | 5 | 10 | 30) {
    if (n === now) return;
    setPicked(n);
    setBusy(true);
    setError(null);
    try { await api.post('/api/review/settings', { githubEveryMin: n }); note.mark(); }
    catch (err) { setPicked(null); setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  const words = 'How often to check GitHub while waiting';
  return (
    <SettingGroup className="workflow-choice" disabled={busy} setting="github-every" title={words} saved={<Saved tick={note.tick()} />}>
      <p className="muted settings-note-under">While a job waits on a reviewer, or on its checks after a push. The rest of the time GitHub is read every 10 minutes, and right after any push or reply.</p>
      <Segmented
        label={words}
        value={String(now)}
        disabled={busy}
        onChange={(v) => void pick(Number(v) as 1 | 5 | 10 | 30)}
        options={GITHUB_EVERY.map((n) => ({ value: String(n), label: `${n} min` }))}
      />
      <p className="muted settings-note-under">Default: {GITHUB_EVERY_DEFAULT} min. Each check reads every repository’s pull requests, read-only. Check now (u), in Jobs and on a job’s Ship stop, works any time.</p>
      {error && <p className="field-problem" role="alert">{error}</p>}
    </SettingGroup>
  );
}

function RouteTable() {
  const { list, error, loaded } = useReviewList();
  const routes = list?.routes ?? [];
  return (
    <section className="workflow-choice workflow-route" data-setting="pr-route" aria-labelledby="workflow-route-head">
      <h4 className="look-heading" id="workflow-route-head">Who reviews and merges each pull request</h4>
      <p className="muted settings-note-under">Read from each repository’s profile (its PR route, and its hotfix lane’s route when it has one: a critical or high production bug whose PR #2 goes into main). Review rounds use these names. Change them in the profile.</p>
      {!loaded && <p className="muted" role="status">Reading the profiles…</p>}
      {loaded && error && <p className="muted" role="note">Not shown here: {error}</p>}
      {loaded && !error && routes.length === 0 && <p className="muted" role="note">No repository in Settings → Repos has a profile yet. Add one there, and its route shows here.</p>}
      {routes.map((r) => (
        <div key={r.name} className="route-table-wrap">
          {routes.length > 1 && <p className="route-name"><b>{r.name}</b></p>}
          {!r.named && <p className="muted settings-note-under">{r.name}’s profile names no route, so nobody is named: you may merge, and merging always asks.</p>}
          <table className="route-table">
            <thead><tr><th scope="col">Pull request</th><th scope="col">From → into</th><th scope="col">Reviews</th><th scope="col">Merges</th></tr></thead>
            <tbody>
              {r.steps.map((s) => (
                <tr key={s.pr}>
                  <th scope="row" className="num">PR #{s.pr}</th>
                  <td>{[s.from, s.into].filter(Boolean).join(' → ') || '—'}</td>
                  <td>{s.reviews}</td>
                  <td>{s.merges}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </section>
  );
}
