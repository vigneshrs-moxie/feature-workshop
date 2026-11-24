// The job drawer's Options tab: the job's options.json in full, replacing the classic Options page.
// Level (with what moving there adds or drops), stages to skip, reviewers, fix rounds, testing it
// yourself, Fable second looks, models, the effort (used while Auto is on), the documents provided (read only here) and process notes.
// Save posts the whole options (POST /api/job/:slug/options { options, updated_at }) and shows the
// dashboard's summary of what it saved; the dashboard's refusals show inline, and a save after the
// options changed elsewhere is refused (409 options-changed) with a Reload offered. Options choose
// process, never permission, and apply from the next stage. The Foreman's model is shown, not
// edited: it is used only when the job starts (later sessions take the composer's model menu).
import { useEffect, useId, useRef, useState } from 'react';
import { ApiError } from '../../api/client';
import { WORKFLOW_CHOICES, type JobDetail, type LevelNumber, type WorkflowChoice } from '../../api/types';
import { saveJobOptions } from '../../app/jobActions';
import { ALL_FABLE_HINT, ALL_FABLE_NOTE, bodyFrom, EFFORT_HINT, EFFORT_NOTE, effortChoices, effortSetting, FABLE, formFrom, levelDefaults, MODEL_ROLES, modelName, optionLists, PROCESS_NOTES_MAX, providedSkips, sameOptions, inOrder, type ModelRole, type OptionsForm } from '../../lib/jobOptions';
import { isLevel, LEVEL_NUMBERS, levelChange, levelLabel, lensNames } from '../../lib/levels';
import { useWorkshop, useWorkshopState } from '../../state/store';
import { Choice } from '../../components/Choice';
import { Select } from '../../components/Select';
import { Button } from '../../components/Button';
import { Icon } from '../../components/Icon';
import { BRAND } from '../../app/brand';

export const OPTIONS_HINT = 'Options choose how much process this job gets, never what it may do without asking (that is the permission setting). A change applies from the next stage; a worker already running finishes first.';

const ROLE_LABELS: Record<ModelRole, { label: string; hint: string }> = {
  foreman: { label: 'Foreman', hint: 'The model the Foreman itself runs on: it plans, dispatches the crew and writes your briefs.' },
  build: { label: 'Build', hint: 'The model the builder (feature-implementer) uses to change the code.' },
  checks: { label: 'Checks', hint: 'The model the tester uses to run the checks and the approved test plan.' },
};

const STAGE_HINTS: Record<string, string> = {
  clarify: 'The Foreman’s questions before the spec, each with what your answer changes. Off here, or set Clarify to Off above.',
  spec: 'The written product spec.',
  refine: 'A short product interview to settle open questions in the spec.',
  wireframe: 'The feature’s screens, drawn from the spec for you to review before the plan. Off here, or set Screens to Off above.',
  investigate: 'A read-only look through the code before planning.',
  'spec-update': 'Updating the spec with what the investigation found.',
  plan: 'The written implementation plan. Skipping it never skips approval: a quick plan still comes to you.',
  test: 'The crew’s own checks after the build.',
  review: 'The review lenses after the build.',
};

// The job's Screens and Clarify fields (options.wireframes, options.clarify: Auto, Always or Off).
// On Always, the dashboard un-skips the stage whatever is ticked (lib/options.js normalize), so the
// checkbox is off limits here with the reason, instead of a tick that comes back undone.
type Workflow = Record<'wireframes' | 'clarify', WorkflowChoice | null>;
const NO_WORKFLOW: Workflow = { wireframes: null, clarify: null };
const workflowChoice = (v: unknown): WorkflowChoice | null => (WORKFLOW_CHOICES.includes(v as WorkflowChoice) ? (v as WorkflowChoice) : null);
const ALWAYS_FIELD: Record<string, keyof Workflow> = { wireframe: 'wireframes', clarify: 'clarify' };
export const ALWAYS_NOTES: Record<keyof Workflow, string> = {
  wireframes: 'Screens is set to Always on this job, so the Screens stage runs: it can’t be skipped here.',
  clarify: 'Clarify questions are set to Always on this job, so the Clarify stage runs: it can’t be skipped here.',
};

/** The Foreman's model of a started job is locked: another one starts the job again (Change model… in the job menu). */
export const FOREMAN_MODEL_NOTE = 'Fixed for this job. Change model… in the job menu starts the job again.';
/** A save refused because the options changed elsewhere since the drawer loaded them. */
/** Shown in place of the hand-test option while Auto is on for the job (the stored value is kept). */
export const AUTO_SKIPS_HAND_TEST = 'Auto skips your hand test on this job. The recorded evidence still runs.';
export const OPTIONS_CHANGED = 'These options changed elsewhere since you opened them. Reload to see them (your edits will be lost) or keep editing.';

type Load = { state: 'loading' } | { state: 'ready' } | { state: 'error'; message: string };
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const toggle = (list: string[], id: string, on: boolean) => (on ? [...new Set([...list, id])] : list.filter((x) => x !== id));

/** stage: the job's current stage, so what a level change adds or drops leaves out finished stages. */
export function OptionsEditor({ slug, level: jobLevel, stage = null, kind = null, onDirtyChange }: { slug: string; level: LevelNumber | null; stage?: string | null; kind?: string | null; onDirtyChange: (dirty: boolean) => void }) {
  const { api } = useWorkshop();
  const state = useWorkshopState();
  const meta = state.meta;
  const levels = meta?.levels;
  const names = lensNames(meta);
  // Auto is on for the job, at any level: the hand test is not asked.
  const autoOn = state.jobs.some((j) => j.slug === slug && j.auto?.on === true);
  // Only the stages and lenses this kind of job has (a job with no kind is a feature).
  const lists = optionLists(meta, kind === 'bug' ? 'bug' : 'feature');
  const id = useId();
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [saved, setSaved] = useState<OptionsForm | null>(null);
  const [form, setForm] = useState<OptionsForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<string[] | null>(null);
  const [tries, setTries] = useState(0);
  // The options' updated_at as loaded (null: none), sent with a save so a change made elsewhere
  // since isn't overwritten; changedElsewhere: the dashboard refused a save for that reason.
  const [stamp, setStamp] = useState<string | null>(null);
  const [changedElsewhere, setChangedElsewhere] = useState(false);
  const [workflow, setWorkflow] = useState<Workflow>(NO_WORKFLOW);
  // A job with a Foreman session has started: its Foreman model (and the whole-job-on-Fable switch, which sets it) is locked.
  const [started, setStarted] = useState(false);
  const forceLoad = useRef(false);

  const dirty = !!form && !!saved && !sameOptions(form, saved);
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);

  // Load the job's options; again when the job changes elsewhere (a gate chip, the level chip),
  // unless you're in the middle of editing them.
  const version = state.threadVersions[slug] ?? 0;
  const editing = useRef(false);
  editing.current = dirty || busy;
  useEffect(() => {
    if (editing.current && load.state === 'ready' && !forceLoad.current) return;
    let cancelled = false;
    api.get<JobDetail>(`/api/job/${encodeURIComponent(slug)}`).then(
      (detail) => {
        if (cancelled || (editing.current && !forceLoad.current)) return;
        forceLoad.current = false;
        const f = formFrom(detail?.options ?? null, isLevel(detail?.level) ? detail.level : jobLevel, levels, lists, kind);
        const at = detail?.options?.updated_at;
        setStamp(typeof at === 'string' ? at : null);
        setWorkflow({ wireframes: workflowChoice(detail?.options?.wireframes), clarify: workflowChoice(detail?.options?.clarify) });
        setChangedElsewhere(false);
        setStarted(typeof detail?.drive?.sessionId === 'string' && detail.drive.sessionId !== '');
        setSaved(f);
        setForm(f);
        setError(null);
        setLoad({ state: 'ready' });
      },
      (err) => { if (!cancelled) setLoad({ state: 'error', message: message(err) }); },
    );
    return () => { cancelled = true; };
    // lists and levels come from meta, which only changes on a resync; the job's version drives it.
  }, [api, slug, version, tries]);

  if (load.state === 'loading' || !form || !saved) {
    if (load.state === 'error') {
      return (
        <div>
          <p className="thread-error" role="alert">Couldn’t load the options: {load.message}</p>
          <Button onClick={() => setTries((n) => n + 1)} title={`Ask ${BRAND.name} for this job’s options again.`}>Try again</Button>
        </div>
      );
    }
    return <p className="muted" role="status">Loading the options…</p>;
  }

  const edit = (patch: Partial<OptionsForm>) => { setForm({ ...form, ...patch }); setError(null); setSummary(null); };
  // A started job's Foreman model isn't edited here: whatever the level, the saved one is posted back
  // unchanged (Fable when the whole job runs on it). A job not yet started keeps the one in the form.
  const keepForeman = (f: OptionsForm): OptionsForm => ({ ...f, models: { ...f.models, foreman: f.all_fable ? FABLE : started ? saved.models.foreman : form.models.foreman } });
  // The whole job on Fable: every model is Fable; off again, the build and checks go back to the level's.
  const setAllFable = (on: boolean) => edit(keepForeman(on
    ? { ...form, all_fable: true, models: { foreman: FABLE, build: FABLE, checks: FABLE } }
    : { ...form, all_fable: false, models: levelDefaults(form.level, levels, lists, { provided: {}, notes: '', review_rounds: 1 }, kind).models }));
  // Your own testing choice and models (ones that differ from the old level's) stay, as with the level chips.
  const pickLevel = (n: LevelNumber) => edit(keepForeman(levelDefaults(n, levels, lists, { provided: form.provided, notes: form.notes, review_rounds: form.review_rounds, effort: form.effort, from: form }, kind)));
  const resetToLevel = () => edit(keepForeman(levelDefaults(form.level, levels, lists, { provided: form.provided, notes: form.notes, review_rounds: 1, effort: form.effort }, kind)));
  const lockedSkips = providedSkips(form.provided, lists);
  // The stages the job's Always settings keep (not at L0, where the dashboard leaves the skip alone).
  const alwaysField = (stage: string): keyof Workflow | null => (form.level !== 0 && ALWAYS_FIELD[stage] && workflow[ALWAYS_FIELD[stage]] === 'always' ? ALWAYS_FIELD[stage] : null);
  const alwaysNotes = lists.skippable.map((s) => alwaysField(s.id)).filter((f): f is keyof Workflow => f !== null);
  const lenses = form.reviewers === 'auto' ? [] : form.reviewers;
  const noLenses = form.reviewers !== 'auto' && lenses.length === 0;
  const reviewSkipped = form.skip.includes('review') || noLenses;
  const change = form.level !== null && form.level !== saved.level ? levelChange(saved.level, form.level, levels, names, stage, kind) : null;
  const providedList = lists.providable.filter((d) => form.provided[d.id]);

  async function save() {
    if (!form) return;
    setBusy(true);
    setError(null);
    setSummary(null);
    try {
      const r = await saveJobOptions(api, slug, bodyFrom(form), stamp);
      const f = formFrom(r.options, form.level, levels, lists);
      if (typeof r.updated_at === 'string') setStamp(r.updated_at);
      setSaved(f);
      setForm(f);
      setSummary(Array.isArray(r.summary) ? r.summary : []);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.body.code === 'options-changed') setChangedElsewhere(true);
      else setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="drawer-options">
      <p className="muted drawer-hint">{OPTIONS_HINT}</p>

      <fieldset className="drawer-section" disabled={busy}>
        <legend className="drawer-legend" title="How much process the job gets. Picking a level here sets its stages, reviewers and Fable points below. Your testing choice and the build and checks models stay if you changed them from the old level’s; otherwise they follow the new level. Change any of them after.">Level</legend>
        <div className="rule-options" role="radiogroup" aria-label="Level">
          {LEVEL_NUMBERS.map((n) => {
            const info = levels?.find((l) => l.level === n);
            return (
              <label key={n} className={`rule-option${form.level === n ? ' is-picked' : ''}`} title={`${levelLabel(n, levels, kind)}: ${info?.hint ?? ''}${saved.level !== n ? ` ${levelChange(saved.level, n, levels, names, stage, kind).text}.` : ' The level saved now.'}`}>
                <Choice type="radio" name={`${id}-level`} value={n} checked={form.level === n} onChange={() => pickLevel(n)} />
                <span className="rule-option-body">
                  <span className="rule-option-kind">{levelLabel(n, levels, kind)}{saved.level === n && <span className="chip">Saved</span>}</span>
                  {info?.hint && <span className="muted">{info.hint}</span>}
                </span>
              </label>
            );
          })}
        </div>
        {form.level === null && <p className="muted drawer-fine">No level yet: the Foreman suggests one in its first brief. Pick one to set it now.</p>}
        {change && <p className="drawer-fine level-consequence" role="status">If you save: {change.text}.</p>}
      </fieldset>

      <fieldset className="drawer-section" disabled={busy}>
        <legend className="drawer-legend" title="Stages this job leaves out. The level’s own choice is ticked; change it for this job.">Stages to skip</legend>
        <div className="drawer-checks">
          {lists.skippable.map((s) => {
            const locked = lockedSkips.includes(s.id);
            const always = alwaysField(s.id);
            return (
              <label key={s.id} className="check drawer-check" title={locked ? 'You provided this document, so the crew doesn’t write it. They can’t be changed from this page yet.' : always ? ALWAYS_NOTES[always] : `Skip ${s.label} for this job. ${STAGE_HINTS[s.id] ?? ''}`}>
                <Choice type="checkbox" checked={(form.skip.includes(s.id) || locked) && !always} disabled={locked || always !== null} onChange={(e) => edit({ skip: inOrder(toggle(form.skip, s.id, e.target.checked), lists) })} />
                <span>{s.label}{locked && <span className="muted"> (document provided)</span>}{always && <span className="muted"> (set to Always)</span>}</span>
              </label>
            );
          })}
        </div>
        {alwaysNotes.map((f) => <p key={f} className="muted drawer-fine">{ALWAYS_NOTES[f]}</p>)}
        <p className="muted drawer-fine">Skipping a stage never skips an approval: every plan still comes to you before anyone acts on it.</p>
      </fieldset>

      <fieldset className="drawer-section" disabled={busy || form.skip.includes('review')}>
        <legend className="drawer-legend" title="Which review lenses look at the change after it is built.">Reviewers</legend>
        <div className="seg">
          <label className={`seg-option${form.reviewers === 'auto' ? ' is-picked' : ''}`} title="The Foreman picks the usual lenses for this kind of change (the head inspector, permissions and tests, plus database or screens when touched).">
            <Choice type="radio" name={`${id}-rev`} checked={form.reviewers === 'auto'} onChange={() => edit({ reviewers: 'auto' })} /> Auto
          </label>
          <label className={`seg-option${form.reviewers !== 'auto' ? ' is-picked' : ''}`} title="Exactly the lenses you tick below, no others.">
            <Choice type="radio" name={`${id}-rev`} checked={form.reviewers !== 'auto'} onChange={() => edit({ reviewers: lenses.length ? lenses : ['feature-reviewer'] })} /> Pick them
          </label>
        </div>
        <div className="drawer-checks">
          {lists.reviewers.map((r) => (
            <label key={r.id} className={`check drawer-check${form.reviewers === 'auto' ? ' is-off' : ''}`} title={`${r.label}: checks ${r.what ?? 'its own area'}${r.model ? ` (runs on ${r.model})` : ''}.${form.reviewers === 'auto' ? ' Choose “Pick them” to tick lenses yourself.' : ''}`}>
              <Choice type="checkbox" checked={form.reviewers === 'auto' ? false : lenses.includes(r.id)} disabled={form.reviewers === 'auto'} onChange={(e) => edit({ reviewers: toggle(lenses, r.id, e.target.checked) })} />
              <span><strong>{r.label}</strong>{r.what ? <span className="muted"> — {r.what}</span> : null}</span>
            </label>
          ))}
        </div>
        {form.skip.includes('review') && <p className="muted drawer-fine">The review stage is skipped, so no lenses run.</p>}
        {!form.skip.includes('review') && noLenses && <p className="perm-warn drawer-fine">No lenses ticked: the review stage is skipped.</p>}
      </fieldset>

      <fieldset className="drawer-section" disabled={busy || reviewSkipped}>
        <legend className="drawer-legend" title="How many times the crew may fix what the review found before it comes back to you.">Fix rounds after review</legend>
        <div className="seg">
          {([1, 2, 3] as const).map((n) => (
            <label key={n} className={`seg-option${form.review_rounds === n ? ' is-picked' : ''}`} title={`At most ${n} fix round${n === 1 ? '' : 's'}: the crew fixes the review’s findings and reviews again, up to ${n} time${n === 1 ? '' : 's'}, then briefs you.`}>
              <Choice type="radio" name={`${id}-rounds`} checked={form.review_rounds === n} onChange={() => edit({ review_rounds: n })} /> {n}
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="drawer-section" disabled={busy}>
        <legend className="drawer-legend" title="Whether you try the change on your computer before review.">You test it</legend>
        {autoOn ? <p className="drawer-fine">{AUTO_SKIPS_HAND_TEST}</p> : (
          <label className="check drawer-check" title="The Foreman waits for you to try the change on your computer (Try it, on your computer) before the review.">
            <Choice type="checkbox" checked={form.manual_test} onChange={(e) => edit({ manual_test: e.target.checked })} />
            <span>I test it by hand before review</span>
          </label>
        )}
      </fieldset>

      <fieldset className="drawer-section" disabled={busy}>
        <legend className="drawer-legend" title="Points where Fable, the strongest and most expensive model, takes a short independent second look.">Fable second looks</legend>
        <div className="drawer-checks">
          {lists.fablePoints.map((p) => (
            <label key={p.id} className="check drawer-check" title={`Fable takes a short second look ${p.label.toLowerCase()}. It costs more and uses your limits faster.`}>
              <Choice type="checkbox" checked={form.fable_checks.includes(p.id)} onChange={(e) => edit({ fable_checks: lists.fablePoints.map((x) => x.id).filter((x) => (x === p.id ? e.target.checked : form.fable_checks.includes(x))) })} />
              <span>{p.label}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="drawer-section" disabled={busy}>
        <legend className="drawer-legend" title="Which Claude model each part of the job runs on.">Models</legend>
        <label className="check drawer-check" title={started ? `${ALL_FABLE_HINT} ${FOREMAN_MODEL_NOTE}` : ALL_FABLE_HINT}>
          <Choice type="checkbox" checked={form.all_fable} disabled={started} onChange={(e) => setAllFable(e.target.checked)} />
          <span>Run the whole job on Fable 5.2</span>
        </label>
        {form.all_fable && <p className="muted drawer-fine">{ALL_FABLE_NOTE}</p>}
        <div className="drawer-models">
          {MODEL_ROLES.map((role) => {
            if (role === 'foreman' && started) {
              // Locked: the job has started on this model; Change model… in the job menu starts it again.
              return (
                <div key={role} className="drawer-model" title={`${ROLE_LABELS.foreman.hint} ${FOREMAN_MODEL_NOTE}`}>
                  <span className="drawer-model-label"><Icon name="lock" size={12} /> Foreman model:</span>
                  <span className="drawer-model-value">{modelName(form.models.foreman, lists)}</span>
                  {!form.all_fable && <span className="muted drawer-model-note">{FOREMAN_MODEL_NOTE}</span>}
                </div>
              );
            }
            const choices = lists.models[role];
            const value = form.models[role];
            const shown = choices.some((c) => c.id === value) ? choices : [...choices, { id: value, label: value }];
            const note = shown.find((c) => c.id === value)?.note;
            return (
              <label key={role} className="drawer-model" title={form.all_fable ? `${ROLE_LABELS[role].hint} ${ALL_FABLE_NOTE} Turn off “Run the whole job on Fable 5.2” to choose.` : `${ROLE_LABELS[role].hint}${note ? ` ${note}` : ''}`}>
                <span className="drawer-model-label">{ROLE_LABELS[role].label}</span>
                <Select value={value} disabled={form.all_fable} onChange={(v) => edit({ models: { ...form.models, [role]: v } })} options={shown.map((c) => ({ value: c.id, label: c.label }))} />
              </label>
            );
          })}
        </div>
      </fieldset>

      <fieldset className="drawer-section" disabled={busy}>
        <legend className="drawer-legend" title={EFFORT_HINT}>Effort</legend>
        <div className="seg">
          {effortChoices(effortSetting(meta), form.level).map((c) => (
            <label key={c.value || 'default'} className={`seg-option${(form.effort ?? '') === c.value ? ' is-picked' : ''}`} title={c.value ? EFFORT_HINT : `Settings → Workflow’s Auto effort; High at L3. ${EFFORT_HINT}`}>
              <Choice type="radio" name={`${id}-effort`} checked={(form.effort ?? '') === c.value} onChange={() => edit({ effort: c.value || null })} /> {c.label}
            </label>
          ))}
        </div>
        <p className="muted drawer-fine">{EFFORT_NOTE}</p>
      </fieldset>

      <section className="drawer-section" aria-label="Documents you provided">
        <h4 className="drawer-legend" title="Documents you handed over instead of having the crew write them. Each one skips its stage.">Documents you provided</h4>
        {providedList.length ? (
          <ul className="drawer-provided">
            {providedList.map((d) => (
              <li key={d.id} title={`The crew uses this ${d.label.toLowerCase()} instead of writing one.`}>
                <span>{d.label}</span> <code className="num">{form.provided[d.id]}</code>
              </li>
            ))}
          </ul>
        ) : <p className="muted drawer-fine">None.</p>}
        <p className="muted drawer-fine">Adding or changing them isn’t possible from this page yet.</p>
      </section>

      <fieldset className="drawer-section" disabled={busy}>
        <legend className="drawer-legend" title="A few lines on how to run this job, sent with the options. For longer guidance use the Notes tab.">Process notes</legend>
        <label className="sr-only" htmlFor={`${id}-notes`}>Process notes</label>
        <textarea
          id={`${id}-notes`}
          className="text-area"
          rows={3}
          maxLength={PROCESS_NOTES_MAX}
          value={form.notes}
          onChange={(e) => edit({ notes: e.target.value })}
          placeholder="For example: “Skip the tester on doc-only steps.”"
          title={`A short note on process for the Foreman (at most ${PROCESS_NOTES_MAX.toLocaleString('en')} characters). It guides how the job runs; it never approves anything.`}
        />
        <p className="muted drawer-fine num">{form.notes.length.toLocaleString('en')} / {PROCESS_NOTES_MAX.toLocaleString('en')} characters</p>
      </fieldset>

      <div className="drawer-bar drawer-foot">
        {dirty && !busy && <span className="drawer-state" role="status">Unsaved changes</span>}
        <span className="composer-spacer" />
        <Button
          kind="quiet"
          disabled={busy || form.level === null}
          onClick={resetToLevel}
          title={form.level === null ? 'Pick a level first.' : `Put stages, reviewers, fix rounds, testing, Fable points and the build and checks models back to ${levelLabel(form.level, levels)}’s defaults. Provided documents, process notes, the effort and the Foreman’s model stay. Nothing is saved until you choose Save.`}
        >
          Reset to level defaults
        </Button>
        <Button
          kind="primary"
          disabled={!dirty || busy}
          onClick={() => void save()}
          title="Save these options for this job. The Foreman reads them before its next stage; a worker already running finishes first."
        >
          {busy ? 'Saving…' : 'Save options'}
        </Button>
        {changedElsewhere && (
          <div className="drawer-conflict" role="alert">
            <span>{OPTIONS_CHANGED}</span>
            <Button
              onClick={() => { forceLoad.current = true; setTries((n) => n + 1); }}
              title="Load the options as they are saved now. Your unsaved edits here are lost."
            >
              Reload
            </Button>
          </div>
        )}
      </div>
      {error && <p className="field-problem" role="alert">{error}</p>}
      {summary && (
        <div className="drawer-summary" role="status">
          <p><strong>✓ Saved.</strong> The Foreman reads this from its next stage:</p>
          <ul>{summary.map((l, i) => <li key={i}>{l}</li>)}</ul>
        </div>
      )}
    </div>
  );
}
