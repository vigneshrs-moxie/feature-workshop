// The options editor's form (the job drawer's Options tab): built from a job's options.json, moved
// to another level, reset to a level's defaults, and turned back into the body POST
// /api/job/:slug/options takes. The dashboard checks and tidies whatever is sent (lib/options.js
// normalize), so these mirror its rules only as far as the page needs to show them right.
import { AUTO_EFFORTS, DEFAULT_AUTO_EFFORT, type AutoEffort, type JobOptionLists, type JobOptions, type LevelInfo, type LevelNumber, type Meta, type ModelInfo, type OptionChoice, type ReviewerInfo } from '../api/types';
import { isLevel, levelForKind } from './levels';

export const OPUS = 'claude-opus-5-5';
export const FABLE = 'claude-fable-5-2';
/** Fable ids no longer offered: a job saved with one shows (and saves) the current Fable. KEEP IN STEP with RETIRED_FABLE_IDS in options.js. */
const RETIRED_FABLE = ['claude-fable-5-1', 'claude-fable-5'];
export const currentModel = (id: string): string => (RETIRED_FABLE.includes(id) ? FABLE : id);
export const SONNET = 'claude-sonnet-5-5';
export const HAIKU = 'claude-haiku-5-5';

/** notes.md's cap (the dashboard's NOTES_MAX) and the options' own process notes cap. */
export const NOTES_MAX = 20000;
export const PROCESS_NOTES_MAX = 1000;

// The dashboard's lists (meta.jobOptions), with these as a fallback until meta has loaded.
const SKIPPABLE: OptionChoice[] = [
  { id: 'spec', label: 'Spec' }, { id: 'refine', label: 'Refine (product interview)' }, { id: 'investigate', label: 'Investigate' },
  { id: 'spec-update', label: 'Spec update' }, { id: 'plan', label: 'Plan' }, { id: 'test', label: 'Test (the crew’s checks)' }, { id: 'review', label: 'Review' },
];
const PROVIDABLE: OptionChoice[] = [
  { id: 'spec', label: 'Spec', skips: ['spec', 'refine'] },
  { id: 'findings', label: 'Investigation findings', skips: ['investigate'] },
  { id: 'plan', label: 'Implementation plan', skips: ['plan'] },
  { id: 'test_plan', label: 'Test plan', skips: [] },
];
const FABLE_POINTS: OptionChoice[] = [
  { id: 'spec', label: 'After the spec is written', feature: true }, { id: 'plan', label: 'Before you approve the plan', bugLabel: 'Before you approve the diagnosis' },
  { id: 'review', label: 'When the review is wrapped up' }, { id: 'pr', label: 'Before PR #1 opens' },
];
const MODEL_CHOICES: ModelInfo[] = [
  { id: OPUS, label: 'Opus 5.5' }, { id: FABLE, label: 'Fable 5.2' }, { id: SONNET, label: 'Sonnet 5.5' }, { id: HAIKU, label: 'Haiku 5.5' },
];
const FOREMAN_IDS = [OPUS, FABLE, HAIKU];
const CREW_IDS = [OPUS, FABLE, SONNET, HAIKU];
const DEFAULT_MODELS = { foreman: OPUS, build: OPUS, checks: SONNET };

export type ModelRole = 'foreman' | 'build' | 'checks';
export const MODEL_ROLES: ModelRole[] = ['foreman', 'build', 'checks'];

/** The lists the editor shows, from meta.jobOptions (or the fallbacks above). */
export interface OptionLists {
  skippable: OptionChoice[];
  providable: OptionChoice[];
  reviewers: ReviewerInfo[];
  fablePoints: OptionChoice[];
  models: Record<ModelRole, ModelInfo[]>;
  notesMax: number;
}

const listOr = <T,>(v: T[] | undefined, fallback: T[]) => (Array.isArray(v) && v.length ? v : fallback);

/**
 * kind: the job's ('bug' or 'feature'): only the stages and lenses that kind of job has (a bug job
 * is offered triage and reproduce, not the spec or the plan; a feature job never the Examiner).
 * Left out (no job in hand), every one.
 */
export function optionLists(meta: Meta | null | undefined, kind: 'bug' | 'feature' | null = null): OptionLists {
  const o: JobOptionLists = meta?.jobOptions ?? {};
  const choices = listOr(o.models?.choices, MODEL_CHOICES);
  const named = (ids: string[]) => ids.map((id) => choices.find((c) => c.id === id) ?? { id, label: id });
  const crew = named(listOr(o.models?.crew, CREW_IDS));
  const forKind = <T extends { bug?: boolean; feature?: boolean }>(list: T[]) => (kind === 'bug' ? list.filter((x) => !x.feature) : kind === 'feature' ? list.filter((x) => !x.bug) : list);
  return {
    skippable: forKind(listOr(o.skippable, SKIPPABLE)),
    providable: listOr(o.providable, PROVIDABLE),
    reviewers: forKind(listOr(o.reviewers, [])),
    // A bug job's Fable points: no spec, and its plan is the diagnosis.
    fablePoints: forKind(listOr(o.fablePoints, FABLE_POINTS)).map((p) => (kind === 'bug' && p.bugLabel ? { ...p, label: p.bugLabel } : p)),
    models: { foreman: named(listOr(o.models?.foreman, FOREMAN_IDS)), build: crew, checks: crew },
    notesMax: typeof o.notesMax === 'number' && o.notesMax > 0 ? o.notesMax : NOTES_MAX,
  };
}

/** What the editor edits. reviewers: 'auto' (the Foreman picks the usual ones) or exactly these lenses. */
export interface OptionsForm {
  level: LevelNumber | null;
  /** Only for a job with no level yet: its flow (else the level decides it). */
  flow: string;
  skip: string[];
  provided: Record<string, string>;
  reviewers: 'auto' | string[];
  review_rounds: 1 | 2 | 3;
  manual_test: boolean;
  fable_checks: string[];
  models: Record<ModelRole, string>;
  notes: string;
  /** The whole job on Fable: the Foreman, the build, the checks and every other worker and lens. */
  all_fable: boolean;
  /** How hard the job thinks while Auto is on; null: the default (effortChoices). */
  effort: AutoEffort | null;
}

/** An effort's word. */
export const EFFORT_WORDS: Record<AutoEffort, string> = { low: 'Low', medium: 'Medium', high: 'High' };
export const EFFORT_NOTE = 'Used when Auto is on.';
export const EFFORT_HINT = 'How hard the Foreman and the workers think while Auto is on. Reviewers keep their own. A change applies from the next reply.';
const effortOf = (v: unknown): AutoEffort | null => (AUTO_EFFORTS.includes(v as AutoEffort) ? (v as AutoEffort) : null);

/**
 * The Effort choices, Default first with what it comes to: the setting's word, or High at L3 (the
 * dashboard's effortOf). setting null: not known (the website before the laptop's settings are here).
 */
export function effortChoices(setting: AutoEffort | null, level: LevelNumber | null): { value: AutoEffort | ''; label: string }[] {
  const now = level === 3 ? 'high' : setting;
  return [{ value: '', label: now ? `Default (${EFFORT_WORDS[now]})` : 'Default' }, ...AUTO_EFFORTS.map((e) => ({ value: e, label: EFFORT_WORDS[e] }))];
}

/** The Auto effort setting as the page knows it: Medium when the laptop's settings say none, null without any settings. */
export function effortSetting(meta: Meta | null | undefined): AutoEffort | null {
  const w = meta?.settings?.workflow;
  return w ? effortOf(w.autoEffort) ?? DEFAULT_AUTO_EFFORT : null;
}

/** The whole job on Fable: what the switch does, in its hint and under it while it's on. */
export const ALL_FABLE_HINT = 'The Foreman, the builder, the tester and every other worker and reviewer run on Fable 5.2. Best judgment, but it costs the most and uses up your limits fastest.';
export const ALL_FABLE_NOTE = 'Everyone runs on Fable 5.2. The Foreman moves to it with your next message.';

/** The models when the whole job runs on Fable. */
const ALL_FABLE: Record<ModelRole, string> = { foreman: FABLE, build: FABLE, checks: FABLE };

const rounds = (v: unknown): 1 | 2 | 3 => (v === 2 || v === 3 ? v : 1);
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Put stage ids in workflow order, once each. */
export function inOrder(skip: string[], lists: OptionLists): string[] {
  const order = lists.skippable.map((s) => s.id);
  return order.filter((id) => skip.includes(id));
}

/** The stages the provided documents skip (they're skipped whatever you tick). */
export function providedSkips(provided: Record<string, string>, lists: OptionLists): string[] {
  return lists.providable.filter((d) => provided[d.id]).flatMap((d) => d.skips ?? []);
}

/** The form for a job's options as saved (or the defaults for its level when it has no options.json yet). */
export function formFrom(options: JobOptions | null | undefined, jobLevel: LevelNumber | null | undefined, levels: LevelInfo[] | null | undefined, lists: OptionLists, kind: string | null = null): OptionsForm {
  const level = isLevel(options?.level) ? options.level : options ? null : isLevel(jobLevel) ? jobLevel : null;
  const base = levelDefaults(level, levels, lists, { provided: {}, notes: '', review_rounds: 1 }, kind);
  if (!options) return base;
  const provided = Object.fromEntries(Object.entries(options.provided ?? {}).filter(([, p]) => typeof p === 'string' && p));
  return {
    level,
    flow: typeof options.flow === 'string' ? options.flow : base.flow,
    skip: inOrder(Array.isArray(options.skip) ? strings(options.skip) : base.skip, lists),
    provided,
    reviewers: options.reviewers === 'auto' ? 'auto' : Array.isArray(options.reviewers) ? strings(options.reviewers) : base.reviewers,
    review_rounds: rounds(options.review_rounds),
    manual_test: typeof options.manual_test === 'boolean' ? options.manual_test : base.manual_test,
    fable_checks: Array.isArray(options.fable_checks) ? strings(options.fable_checks) : base.fable_checks,
    models: options.all_fable === true ? { ...ALL_FABLE } : Object.fromEntries(MODEL_ROLES.map((r) => [r, typeof options.models?.[r] === 'string' && options.models[r] ? currentModel(options.models[r]) : base.models[r]])) as Record<ModelRole, string>,
    notes: typeof options.notes === 'string' ? options.notes : '',
    all_fable: options.all_fable === true,
    effort: effortOf(options.effort),
  };
}

/** What carries over when the level changes: always these, and your own testing, models and whole-job Fable from `from`. */
export type LevelKeep = Pick<OptionsForm, 'provided' | 'notes' | 'review_rounds'> & Partial<Pick<OptionsForm, 'effort'>> & { from?: Pick<OptionsForm, 'level' | 'manual_test' | 'models'> & Partial<Pick<OptionsForm, 'all_fable'>> };

/**
 * A level's own defaults (meta.levels: stages skipped, reviewers, you testing it, Fable points,
 * models), keeping what isn't the level's: the documents provided (and the stages they skip), the
 * process notes, the fix rounds and the job's own effort given in `keep`. No level: the dashboard's defaults for a job
 * the Foreman will size (nothing skipped, the usual reviewers).
 * keep.from (moving from another level): you testing it and each model are kept only when they are
 * your own choice, i.e. differ from the OLD level's default; otherwise they follow the new level.
 * The whole job on Fable is never a level's: it carries over from `from` (and puts every model on Fable).
 * The same rule as the dashboard's optionsAtLevel (the header's level chip and the gate card's L↑/L↓),
 * so all three behave the same. Without it (Reset to level defaults) everything is the level's.
 * kind: the job's; on a bug job the level's bug skip list and reviewers (meta.levels[n].bug).
 */
export function levelDefaults(level: LevelNumber | null, levels: LevelInfo[] | null | undefined, lists: OptionLists, keep: LevelKeep, kind: string | null = null): OptionsForm {
  const info = level === null ? null : levelForKind(levels?.find((l) => l.level === level) ?? null, kind);
  const skip = [...(info?.skip ?? []), ...providedSkips(keep.provided, lists)];
  const out: OptionsForm = {
    level,
    flow: info?.flow ?? 'auto',
    skip: inOrder(skip, lists),
    provided: { ...keep.provided },
    reviewers: info ? (info.reviewers === 'auto' ? 'auto' : [...info.reviewers]) : 'auto',
    review_rounds: keep.review_rounds,
    manual_test: Boolean(info?.manualTest),
    fable_checks: [...(info?.fable ?? [])],
    models: { ...DEFAULT_MODELS, ...(info?.models ?? {}) },
    notes: keep.notes,
    all_fable: keep.from?.all_fable === true,
    effort: keep.effort ?? null,
  };
  if (keep.from) {
    const old = levelDefaults(keep.from.level, levels, lists, { provided: {}, notes: '', review_rounds: 1 }, kind);
    if (keep.from.manual_test !== old.manual_test) out.manual_test = keep.from.manual_test;
    for (const role of MODEL_ROLES) if (keep.from.models[role] && keep.from.models[role] !== old.models[role]) out.models[role] = keep.from.models[role];
  }
  if (out.all_fable) out.models = { ...ALL_FABLE };
  return out;
}

/** The body for POST /api/job/:slug/options ({ options: … }). A job with no level sends its flow. */
export function bodyFrom(form: OptionsForm): JobOptions {
  return {
    level: form.level,
    ...(form.level === null ? { flow: form.flow } : {}),
    skip: [...form.skip],
    provided: { ...form.provided },
    reviewers: form.reviewers === 'auto' ? 'auto' : [...form.reviewers],
    review_rounds: form.review_rounds,
    manual_test: form.manual_test,
    fable_checks: [...form.fable_checks],
    models: { ...form.models },
    notes: form.notes.trim(),
    all_fable: form.all_fable,
    effort: form.effort, // null (Default) takes it out
  };
}

/** Whether two forms would save the same options. */
export const sameOptions = (a: OptionsForm, b: OptionsForm) => JSON.stringify(bodyFrom(a)) === JSON.stringify(bodyFrom(b));

/** A model's friendly name ("Opus 5.5"), else its id. */
export function modelName(id: string, lists: OptionLists): string {
  for (const role of MODEL_ROLES) {
    const m = lists.models[role].find((x) => x.id === id);
    if (m) return m.label;
  }
  return id;
}
