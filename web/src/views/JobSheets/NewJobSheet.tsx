// Start a new job: what to build or fix, the repository (from GET /api/repos, or any folder path),
// the kind, the Foreman model, and optionally a past Claude Code conversation to start from (GET
// /api/history?q=...): a fresh Foreman reading a summary of it, or that conversation continued.
// POST /api/jobs; the job then opens. The level (L0–L3, decision D5) starts at the rules' instant
// suggestion from the description and follows it as you type, until you pick one yourself; it is
// sent as options.level, and the level's defaults set the stages and reviewers. Change it later
// from the level chip in the job header.
//
// The Orbit ticket (plan D1): a job started from a ticket shares its key; the dashboard names the
// job's folder orbit-<n>-<short-title> and its branch feature/ (or fix/) plus that, and Starbase
// writes the ticket's details to ticket.md in the job's folder for the Foreman. Started from the Inbox (a `ticket`, or a
// description the Inbox filled in as "ORBIT-<n>: <title>"), the field is filled in and read-only;
// otherwise you may type a key yourself, or leave it empty.
//
// The branch (Auto queue, Task 20): with a ticket and a repository, the form asks the laptop for a
// short name (POST /api/jobs/name) and shows it after the branch's prefix (feature/orbit-471-), with
// Suggest again. Typing makes the name his: an answer that comes by itself never replaces it. Start
// sends `name` only for the model's name or his own that keeps the rule; otherwise the laptop names
// the job when it starts. Start never waits for the answer.
//
// On the hosted website (the `hosted` prop) the same form starts a job on one of your laptops: the
// repositories are the chosen laptop's (names only), there is no past conversation, the branch is
// named when the job starts (the site can't ask for a name), and Start job hands the choices to
// `hosted.onStart` instead of POSTing /api/jobs.
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { AutoEffort, HistoryList, HistoryRow, JobNameAnswer, LaneChoice, LevelNumber, ModelChoice, Repo } from '../../api/types';
import { BRAND } from '../../app/brand';
import { navigate } from '../../app/router';
import { HowThisWorks } from '../../components/HowThisWorks';
import { Sheet } from '../../components/Sheet';
import { plainInline } from '../../lib/inlineMarkdown';
import { ALL_FABLE_HINT, EFFORT_HINT, EFFORT_NOTE, effortChoices, effortSetting, FABLE } from '../../lib/jobOptions';
import { AutoSwitch } from '../../job/AutoSwitch';
import { suggestFromDescription } from '../../lib/levels';
import { readStored, writeStored } from '../../lib/stored';
import { relativeTime, useNow } from '../../lib/time';
import { useWorkshop, useWorkshopPick } from '../../state/store';
import { LevelPicker } from './LevelPicker';
import { OptionRow, Segmented } from '../../components/Choice';
import { Select } from '../../components/Select';
import { Button } from '../../components/Button';
import { TextArea, TextInput } from '../../components/Field';
import { Chip } from '../../components/Chip';
import './jobSheets.css';

export const LAST_REPO_KEY = 'fw.newJob.repo';
const OTHER = '__other';
const SEARCH_DELAY_MS = 250;
const SHOWN_ROWS = 8;

/** A ticket a job starts from: the key (ORBIT-<n>), and its title, link and severity when the Inbox knows them. */
export interface TicketRef { key: string; title?: string | null; url?: string | null; /** For the branch preview's lane only; the laptop reads the ticket itself at the start. */ severity?: string | null }

/** What the website's Start sends: the form's choices; the laptop checks them again. */
export interface StartChoices {
  description: string; kind: 'feature' | 'bug'; laptopId: number; repo?: string; model?: string;
  options: { level?: LevelNumber; stack?: true; all_fable?: true; auto?: true; effort?: AutoEffort; lane?: LaneChoice };
}

/** The Lane field's choices (a bug job's only; dashboard/lib/lane.js): auto decides from the ticket's severity on the laptop. */
export const LANE_OPTIONS: { value: LaneChoice; label: string; title: string }[] = [
  { value: 'auto', label: 'Auto (from severity)', title: 'A production bug of severity critical or high goes in the hotfix lane; anything else in the release lane. Your laptop reads the ticket’s severity when the job starts.' },
  { value: 'release', label: 'Release', title: 'PR #2 goes into staging; the Monday release takes it to main.' },
  { value: 'hotfix', label: 'Hotfix', title: 'A hotfix/ branch from main. PR #2 goes into main with the hotfix template, after you tried it on your computer and on the org branch’s preview. Never for a bug that exists only on staging.' },
];
/** The website's side of the form: each laptop with the repository names it offered, and what to do with the choices. */
export interface HostedStart {
  laptops: { id: number; name: string; online: boolean; repos: { name: string; default: boolean }[] }[];
  onStart: (choices: StartChoices) => Promise<void>;
}
/** The Foreman models, for the form where the laptop's own list isn't to hand (the website). */
const SITE_MODELS: ModelChoice[] = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5', note: 'The everyday Foreman: strong and much cheaper than Fable.' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2', note: 'Best judgment, highest cost and quickest to use up your limits.' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', note: `Cheapest. For trying ${BRAND.name} out, not real jobs.` },
];

export const TICKET_KEY_PROBLEM = 'That isn’t a ticket key: use ORBIT- and the number, like ORBIT-479.';
/** ORBIT-<n> for ORBIT-479, orbit-479, orbit479, #479 or 479; else null (the dashboard's own rule). */
export function ticketKeyOf(raw: string): string | null {
  const m = /^(?:orbit-?)?#?([1-9]\d{0,8})$/i.exec(raw.trim());
  return m ? `ORBIT-${Number(m[1])}` : null;
}
/** The ticket in a description the Inbox's Start filled in ("ORBIT-479: Feedback API"), else null. */
export function ticketFromDescription(text: string): TicketRef | null {
  const m = /^(ORBIT-[1-9]\d{0,8}):\s*(.*)$/s.exec(text.trim());
  return m ? { key: m[1], title: m[2].trim() || null, url: null } : null;
}

/** The ticket that goes with the job: the Inbox's title and link; for a key you typed, the description (the dashboard drops a leading "ORBIT-<n>:"). */
function ticketOf(key: string, fromInbox: TicketRef | null, text: string): { key: string; title: string | null; url: string | null } {
  return { key, title: fromInbox?.key === key ? fromInbox.title ?? null : text, url: fromInbox?.key === key ? fromInbox.url ?? null : null };
}

export const BRANCH_RULE = 'Use short words joined by hyphens, like employee-status-filter (up to five words, 40 characters).';
const BRANCH_LATER = 'named when the job starts';
const NAME_DELAY_MS = 300;
// A typed key's title is the description: the form asks once he has left it alone this long (or left the field).
const TITLE_SETTLE_MS = 1500;
const AVOID_MAX = 5;
/** A branch name of his own as the laptop's ownName reads it (trimmed, lowercased; one to five words of letters and digits joined by hyphens; at most 40 characters), else null. */
function ownBranchName(raw: string): string | null {
  const name = raw.trim().toLowerCase();
  return name.length <= 40 && /^[a-z0-9]+(-[a-z0-9]+){0,4}$/.test(name) ? name : null;
}
/** An answer's branch as prefix + name + ending (the ending '' or "-2"), or null when the branch isn't built that way. */
function splitBranch(a: JobNameAnswer): { prefix: string; suffix: string } | null {
  if (!a.name) return null;
  if (a.branch.endsWith(a.name)) return { prefix: a.branch.slice(0, -a.name.length), suffix: '' };
  const at = a.branch.lastIndexOf(a.name);
  const rest = at > 0 ? a.branch.slice(at + a.name.length) : '';
  return /^-\d+$/.test(rest) ? { prefix: a.branch.slice(0, at), suffix: rest } : null;
}
/** A bug's branch whose first word is decided at the start (the laptop doesn't know the ticket's severity yet): "fix/… or hotfix/…". */
function laneOpenWords(a: JobNameAnswer): string | null {
  if (!a.laneOpen || typeof a.hotfixBranch !== 'string') return null;
  const word = (b: string) => (b.includes('/') ? `${b.split('/')[0]}/…` : null);
  const [fix, hot] = [word(a.branch), word(a.hotfixBranch)];
  return fix && hot && fix !== hot ? `${fix} or ${hot}` : null;
}
const isNameAnswer = (a: unknown): a is JobNameAnswer => {
  const x = a as Partial<JobNameAnswer> | null;
  return !!x && typeof x.name === 'string' && (x.by === 'model' || x.by === 'title') && typeof x.branch === 'string';
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const tilde = (p: string) => p.replace(/^\/Users\/[^/]+/, '~');
const tokens = (n: number | null | undefined) => (!n ? null : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

type Repos = { state: 'loading' } | { state: 'ready'; list: Repo[] } | { state: 'error'; message: string };
type Search = { state: 'idle' } | { state: 'loading' } | { state: 'ready'; list: HistoryList } | { state: 'error'; message: string };

function PastConversation({ picked, onPick, mode, onMode, canContinue }: {
  picked: HistoryRow | null; onPick: (row: HistoryRow | null, canContinue: boolean) => void;
  mode: 'summary' | 'continue'; onMode: (m: 'summary' | 'continue') => void; canContinue: boolean;
}) {
  const { api } = useWorkshop();
  const now = useNow();
  const [open, setOpen] = useState(picked !== null);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<Search>({ state: 'idle' });
  const searchId = useId();

  useEffect(() => {
    if (!open || picked) return;
    let cancelled = false;
    const t = setTimeout(() => {
      setSearch({ state: 'loading' });
      const q = new URLSearchParams({ q: query.trim() });
      api.get<HistoryList>(`/api/history?${q}`).then(
        (list) => { if (!cancelled) setSearch({ state: 'ready', list }); },
        (err) => { if (!cancelled) setSearch({ state: 'error', message: message(err) }); },
      );
    }, query ? SEARCH_DELAY_MS : 0);
    return () => { cancelled = true; clearTimeout(t); };
  }, [api, open, picked, query]);

  if (picked) {
    const continueOff = !canContinue ? 'Not available here (the demo, or a custom history folder).' : !picked.repo ? 'Only for conversations that ran inside a repository.' : null;
    const size = tokens(picked.contextTokens);
    return (
      <fieldset className="from-session">
        <legend className="field-label">Starting from a past conversation</legend>
        <div className="from-what">
          <span className="from-what-words">
            <strong>{plainInline(picked.title)}</strong>
            <span className="muted"> · {relativeTime(picked.lastAt, now) || 'unknown time'}{picked.messages ? ` · ${picked.messages} message${picked.messages === 1 ? '' : 's'}` : ''}{picked.branch ? ` · branch ${picked.branch}` : ''}</span>
          </span>
          <Button kind="quiet" size="sm" onClick={() => onPick(null, canContinue)} title="Don’t start from this conversation after all.">Remove</Button>
        </div>
        {!picked.repo && <p className="perm-warn">That conversation ran in {picked.cwd ?? 'an unknown folder'}, which isn’t a git repository. Pick the repository this job is for above.</p>}
        <div className="sheet-options">
          <OptionRow type="radio" name="fromMode" checked={mode === 'summary'} onChange={() => onMode('summary')} title="The Foreman reads a short extract of it, saved as history.md in the job’s private folder. Cheap, and a clean start.">
            <span className="option-body">
              <span className="option-title">Fresh Foreman with a summary<Chip tone="accent">Recommended</Chip></span>
              <span className="option-desc">It reads what you asked, the files changed, the branch and how it ended.</span>
            </span>
          </OptionRow>
          <OptionRow
            type="radio"
            name="fromMode"
            checked={mode === 'continue'}
            disabled={Boolean(continueOff)}
            onChange={() => onMode('continue')}
            title={continueOff ?? 'A copy of the conversation becomes the Foreman, so it remembers everything said. Your original stays as it was.'}
          >
            <span className="option-body">
              <span className="option-title">Continue that conversation</span>
              <span className="option-desc">{continueOff ?? `It remembers everything said, and costs more: ${size ? `about ${size} tokens` : 'the whole conversation'} re-read on every reply.`}</span>
            </span>
          </OptionRow>
        </div>
      </fieldset>
    );
  }

  return (
    <details className="from-search" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary title="Optional: start from something you already discussed with Claude Code in a terminal.">Start from a past conversation (optional)</summary>
      <div className="field from-search-body">
        <label className="field-label" htmlFor={searchId}>Search your past Claude Code conversations</label>
        <TextInput
          id={searchId}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Words from its title or first message"
          title="Searches the titles and first messages of your past conversations. Leave it empty to see the latest."
        />
      </div>
      {search.state === 'loading' && <p className="muted from-status" role="status">Searching…</p>}
      {search.state === 'error' && <p className="field-problem" role="alert">{search.message}</p>}
      {search.state === 'ready' && (
        search.list.rows.length === 0 ? (
          <p className="muted from-status" role="status">{query ? `No conversation matches “${query}”.` : 'No past conversations found.'}</p>
        ) : (
          <ul className="history-results" aria-label="Past conversations">
            {search.list.rows.slice(0, SHOWN_ROWS).map((r) => (
              <li key={r.id} className="history-row">
                <span className="history-row-main">
                  <span className="history-title">{plainInline(r.title)}</span>
                  <span className="muted history-meta">{[relativeTime(r.lastAt, now), r.repo ? r.repo.split('/').pop() : 'no repository', r.messages ? `${r.messages} messages` : ''].filter(Boolean).join(' · ')}</span>
                </span>
                <Button size="sm" onClick={() => onPick(r, search.list.canContinue)} aria-label={`Use “${plainInline(r.title)}”`} title="Start this job from that conversation. You choose how on the next step.">Use this</Button>
              </li>
            ))}
          </ul>
        )
      )}
      {search.state === 'ready' && search.list.matched > SHOWN_ROWS && <p className="sheet-fine">Showing {SHOWN_ROWS} of {search.list.matched}. Add words to narrow it.</p>}
    </details>
  );
}

export function NewJobSheet({ onClose, description: initialDescription = '', ticket: givenTicket, stack: startAsStack = false, kind: initialKind = 'feature', hosted }: {
  onClose: () => void; description?: string; ticket?: TicketRef | null; stack?: boolean; kind?: 'feature' | 'bug'; hosted?: HostedStart;
}) {
  const { api } = useWorkshop();
  const { meta } = useWorkshopPick('meta');
  const models: ModelChoice[] = hosted ? SITE_MODELS : meta?.models ?? [];
  const [description, setDescription] = useState(initialDescription || (givenTicket ? `${givenTicket.key}: ${givenTicket.title ?? ''}`.trim() : ''));
  // From the Inbox: fixed. Typed here: optional, checked when you start.
  const [fromInbox] = useState<TicketRef | null>(() => givenTicket ?? ticketFromDescription(initialDescription));
  const [ticketText, setTicketText] = useState(fromInbox?.key ?? '');
  const ticketId = useId();
  const [kind, setKind] = useState<'feature' | 'bug'>(initialKind);
  // The lane (a bug job's; dashboard/lib/lane.js): Auto lets the laptop decide from the ticket's severity.
  const [lane, setLane] = useState<LaneChoice>('auto');
  // What is sent: a bug job with a ticket says its lane choice. A feature never goes in the hotfix lane, and the hotfix lane
  // needs an Orbit ticket, so with no key the job is in the release lane and no lane is sent.
  const laneSent = kind === 'bug' && ticketText.trim() && ticketKeyOf(ticketText) ? { lane } : {};
  // Run as a stack (views/Stack): ticked by the Inbox's Start as stack.
  const [asStack, setAsStack] = useState(startAsStack);
  // The whole job on Fable: the Foreman too, so its model picker is fixed on Fable while this is on.
  const [allFable, setAllFable] = useState(false);
  const [auto, setAuto] = useState(false);
  // '' is Default: nothing is sent, and the job follows Settings → Workflow's Auto effort.
  const [effort, setEffort] = useState<AutoEffort | ''>('');
  const [repos, setRepos] = useState<Repos>(hosted ? { state: 'ready', list: [] } : { state: 'loading' });
  const [repo, setRepo] = useState<string>('');
  // The website: which laptop. One laptop, or one that is on, is picked for you.
  const [laptopId, setLaptopId] = useState<number | null>(() => {
    if (!hosted) return null;
    const on = hosted.laptops.filter((l) => l.online);
    return hosted.laptops.length === 1 ? hosted.laptops[0].id : on.length === 1 ? on[0].id : null;
  });
  const [otherPath, setOtherPath] = useState('');
  const [model, setModel] = useState<string>(models[0]?.id ?? '');
  const [from, setFrom] = useState<HistoryRow | null>(null);
  const [fromMode, setFromMode] = useState<'summary' | 'continue'>('summary');
  const [canContinue, setCanContinue] = useState(false);
  // Your own pick; until there is one, the level follows the rules' suggestion as you type.
  const [picked, setPicked] = useState<LevelNumber | null>(null);
  const suggestion = useMemo(() => suggestFromDescription(description), [description]);
  const level: LevelNumber | null = picked ?? suggestion?.level ?? null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const descId = useId();
  const repoId = useId();
  const pathId = useId();

  // The website: the repositories are the chosen laptop's, by name; its default first.
  useEffect(() => {
    if (!hosted) return;
    const mine = hosted.laptops.find((l) => l.id === laptopId)?.repos ?? [];
    setRepos({ state: 'ready', list: mine.map((r) => ({ path: r.name, name: r.name })) });
    setRepo((mine.find((r) => r.default) ?? mine[0])?.name ?? '');
  }, [hosted, laptopId]);

  useEffect(() => {
    if (hosted) return;
    let cancelled = false;
    api.get<{ repos: Repo[] }>('/api/repos').then(
      (r) => {
        if (cancelled) return;
        const list = Array.isArray(r?.repos) ? r.repos : [];
        setRepos({ state: 'ready', list });
        const last = readStored(LAST_REPO_KEY);
        setRepo((cur) => cur || (last && list.some((x) => x.path === last) ? last : list[0]?.path ?? OTHER));
      },
      (err) => { if (!cancelled) { setRepos({ state: 'error', message: message(err) }); setRepo((cur) => cur || OTHER); } },
    );
    return () => { cancelled = true; };
  }, [api, hosted]);

  useEffect(() => { if (!model && models[0]) setModel(models[0].id); }, [model, models]);

  const list = repos.state === 'ready' ? repos.list : [];
  const options = from?.repo && !list.some((r) => r.path === from.repo) ? [{ path: from.repo, name: from.repo.split('/').pop() ?? from.repo }, ...list] : list;

  // The branch (Task 20). The form asks by itself once a ticket key and its title have settled (an
  // Inbox ticket at once; a typed key once the description is left alone), and again on a kind or
  // repository switch. Editing the description after that asks nothing. An answer that comes by
  // itself only fills an empty field, so a name in the field changes only by his hand (typing, or
  // Suggest again). After a switch, the old prefix stays only while the new ask is out.
  const ticketKey = ticketText.trim() ? ticketKeyOf(ticketText) : null;
  const chosenRepo = repo === OTHER ? otherPath.trim() : repo;
  const nameBody = ticketKey && chosenRepo && !hosted
    ? { ticket: ticketOf(ticketKey, fromInbox, description.trim()), description: description.trim(), kind, repoPath: chosenRepo, ...laneSent, ...(kind === 'bug' && fromInbox?.key === ticketKey && fromInbox.severity ? { severity: fromInbox.severity } : {}) }
    : null;
  // The description is left alone: it lost the focus, or no key went in it for a moment.
  const [descSettled, setDescSettled] = useState(true);
  const descTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The ticket key the form has asked for (by itself or by Suggest again).
  const [askedFor, setAskedFor] = useState<string | null>(null);
  // A typed key's title is the description: it waits until that is written and left alone.
  const titleReady = fromInbox?.key === ticketKey || (descSettled && description.trim() !== '');
  const autoKey = nameBody && (askedFor === ticketKey || titleReady) ? `${ticketKey} ${kind} ${kind === 'bug' ? lane : ''} ${chosenRepo}` : null;
  // His own once he types; until then the model's name, or empty (the laptop names it at the start).
  const [branchName, setBranchName] = useState<{ value: string; by: 'model' | 'own' }>({ value: '', by: 'model' });
  const [nameAnswer, setNameAnswer] = useState<JobNameAnswer | null>(null);
  // What the last answer says about the branch, for the ticket, kind and repository it was asked
  // with (`at`): the prefix before a name, or, when its branch can't be split, that branch whole.
  // open: the words for a branch whose first word (fix/ or hotfix/) is decided at the start, from the ticket's severity.
  const [shape, setShape] = useState<{ at: string; ticket: string; prefix: string | null; odd: { name: string; branch: string } | null; open?: string | null } | null>(null);
  // A name's ending in the branch: '' or a "-2" when a job with that name exists (the same for every kind).
  const [suffixes, setSuffixes] = useState<Record<string, string>>({});
  const [shownNames, setShownNames] = useState<string[]>([]);
  // X5: his own name while he types in the field; one hyphen at its end is a word still coming.
  const [branchFocused, setBranchFocused] = useState(false);
  const [ruleForced, setRuleForced] = useState(false);
  // The prefix sits over the field's own left padding; the field's text starts after it.
  const prefixRef = useRef<HTMLSpanElement | null>(null);
  const [prefixWidth, setPrefixWidth] = useState(0);
  // Suggest again's ask while it runs: the button rests (keeping its focus) and its answer lands.
  const [handBusy, setHandBusy] = useState(false);
  const handSeq = useRef(0);
  const askSeq = useRef(0);
  // The ask Suggest again started: its answer replaces even his own name, unless he types meanwhile.
  const askedByHand = useRef(0);
  const autoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The latest body, for an ask that goes out after a wait.
  const bodyRef = useRef(nameBody);
  useEffect(() => { bodyRef.current = nameBody; });
  const branchId = useId();
  const prefixId = useId();
  const ruleId = useId();

  function settleDescription() {
    if (descTimer.current) clearTimeout(descTimer.current);
    descTimer.current = null;
    setDescSettled(true);
  }
  function editDescription(text: string) {
    setDescription(text);
    setDescSettled(false);
    if (descTimer.current) clearTimeout(descTimer.current);
    descTimer.current = setTimeout(settleDescription, TITLE_SETTLE_MS);
  }
  useEffect(() => () => { if (descTimer.current) clearTimeout(descTimer.current); }, []);

  function askName(body: NonNullable<typeof nameBody>, byHand: boolean, avoid?: string[]) {
    const seq = ++askSeq.current;
    if (byHand) { askedByHand.current = seq; handSeq.current = seq; setHandBusy(true); }
    const key = body.ticket.key;
    const at = `${key} ${body.kind} ${body.lane ?? ''} ${body.repoPath}`;
    const done = () => { if (byHand) { handSeq.current = 0; setHandBusy(false); } };
    // After a switch, a branch shown for the old kind or repository is wrong once this ask ends without a new one.
    const dropOld = () => setShape((cur) => (cur && cur.at !== at ? null : cur));
    api.post<unknown>('/api/jobs/name', avoid?.length ? { ...body, avoid } : body).then(
      (a) => {
        // Only the latest ask lands: a later ask, or another ticket, kind or repository, drops this one.
        if (seq !== askSeq.current) return;
        done();
        if (isNameAnswer(a)) takeName(a, key, at, seq);
        else dropOld();
      },
      // A failed or slow ask shows nothing new: the form stays as it was, less a branch now out of date.
      () => { if (seq === askSeq.current) { done(); dropOld(); } },
    );
  }

  function takeName(a: JobNameAnswer, key: string, at: string, seq: number) {
    setNameAnswer(a);
    const split = splitBranch(a);
    const open = laneOpenWords(a);
    if (split) {
      setShape({ at, ticket: key, prefix: split.prefix, odd: null, open });
      setSuffixes((s) => (s[a.name] === split.suffix ? s : { ...s, [a.name]: split.suffix }));
    } else if (a.name) {
      setShape({ at, ticket: key, prefix: null, odd: { name: a.name, branch: a.branch }, open });
    } else {
      setShape((cur) => (cur && cur.at !== at ? null : cur));
    }
    // A title answer is only the placeholder; its name never goes in the field or back to the laptop.
    if (a.by !== 'model' || !a.name) return;
    const byHand = askedByHand.current === seq;
    setBranchName((cur) => (byHand || (cur.by === 'model' && !cur.value) ? { value: a.name, by: 'model' } : cur));
  }

  useEffect(() => {
    if (!autoKey) return;
    const t = setTimeout(() => {
      autoTimer.current = null;
      const body = bodyRef.current;
      if (!body) return;
      setAskedFor(body.ticket.key);
      // Suggest again's ask is out: its answer is the one that lands.
      if (handSeq.current && handSeq.current === askSeq.current) return;
      askName(body, false);
    }, NAME_DELAY_MS);
    autoTimer.current = t;
    return () => {
      clearTimeout(t);
      autoTimer.current = null;
      // Answers to asks for the earlier ticket, kind or repository no longer land.
      askSeq.current++;
      handSeq.current = 0;
      setHandBusy(false);
    };
    // One ask per autoKey; the body is read when the wait ends.
  }, [autoKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Another ticket: the last one's suggestions don't fit it. His own name stays.
  useEffect(() => {
    setBranchName((cur) => (cur.by === 'model' && cur.value ? { value: '', by: 'model' } : cur));
    setShownNames((s) => (s.length ? [] : s));
    setNameAnswer(null);
    setSuffixes((s) => (Object.keys(s).length ? {} : s));
  }, [ticketKey]);

  // The model's names shown in the field, latest last: Suggest again asks to avoid them.
  useEffect(() => {
    const shown = branchName.by === 'model' ? branchName.value : '';
    if (shown) setShownNames((s) => (s[s.length - 1] === shown ? s : [...s.filter((x) => x !== shown), shown]));
  }, [branchName]);

  function suggestAgain() {
    if (handBusy || !nameBody) return;
    // An automatic ask still waiting never goes; one already out is dropped (askName raises the count).
    if (autoTimer.current) { clearTimeout(autoTimer.current); autoTimer.current = null; }
    setAskedFor(nameBody.ticket.key);
    // The name on screen is always avoided, even before the effect that collects it has run.
    const onScreen = branchName.by === 'model' ? branchName.value : '';
    askName(nameBody, true, (onScreen ? [...shownNames.filter((x) => x !== onScreen), onScreen] : shownNames).slice(-AVOID_MAX));
  }

  const branchPlaceholder = nameAnswer?.by === 'title' && nameAnswer.name ? nameAnswer.name : BRANCH_LATER;
  const ownName = branchName.by === 'own' ? ownBranchName(branchName.value) : null;
  // The branch the field's name gets. With a "-2" (or a branch that can't be split) it is shown
  // whole on the label's line; else the prefix sits in the box. Nothing is shown rather than a wrong one.
  const nameNow = branchName.by === 'own' ? ownName ?? '' : branchName.value;
  const shapeNow = shape && shape.ticket === ticketKey ? shape : null;
  const suffixNow = nameNow && shapeNow?.prefix != null ? suffixes[nameNow] : undefined;
  // Its first word not decided yet (shapeNow.open): shown as "…/", with a line that says what it will be.
  const laneWord = (b: string) => (shapeNow?.open ? b.replace(/^[^/]+\//, '…/') : b);
  const wholeBranchRaw = shapeNow?.odd && shapeNow.odd.name === nameNow ? shapeNow.odd.branch
    : suffixNow && shapeNow?.prefix != null ? `${shapeNow.prefix}${nameNow}${suffixNow}` : null;
  const wholeBranch = wholeBranchRaw ? laneWord(wholeBranchRaw) : null;
  const branchPrefix = !wholeBranch && shapeNow?.prefix != null ? laneWord(shapeNow.prefix) : null;
  // Breaks the rule: Start is off. The sentence (and aria-invalid) wait while he is still typing a
  // word: one hyphen at the end, in the field, before he leaves it or tries Start.
  const branchBroken = branchName.by === 'own' && branchName.value.trim() !== '' && !ownName;
  const wordComing = branchFocused && !ruleForced && /-$/.test(branchName.value.trim()) && ownBranchName(branchName.value.trim().slice(0, -1)) !== null;
  const branchProblem = branchBroken && !wordComing;

  useLayoutEffect(() => {
    const el = prefixRef.current;
    const measure = () => setPrefixWidth(el ? Math.ceil(el.getBoundingClientRect().width) : 0);
    measure();
    if (!el || typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [branchPrefix]);
  // What Start sends as `name`: the model's name, or his own that keeps the rule; else nothing.
  const sentName = branchName.by === 'model' ? branchName.value || null : ownName;

  function pick(row: HistoryRow | null, cont: boolean) {
    setFrom(row);
    setFromMode('summary');
    setCanContinue(cont);
    if (!row) return;
    if (!description.trim()) setDescription(row.title.slice(0, 600));
    setRepo(row.repo ?? OTHER);
  }

  async function submit() {
    if (busy) return;
    const text = description.trim();
    const repoPath = repo === OTHER ? otherPath.trim() : repo;
    if (text.length < 4) { setError('Describe the job in a few words.'); return; }
    if (hosted) {
      if (laptopId === null) { setError('Pick which laptop starts it.'); return; }
      setBusy(true);
      setError(null);
      try {
        await hosted.onStart({
          description: text, kind, laptopId, ...(repoPath ? { repo: repoPath } : {}), ...((allFable ? FABLE : model) ? { model: allFable ? FABLE : model } : {}),
          options: { ...(level !== null ? { level } : {}), ...(asStack ? { stack: true as const } : {}), ...(allFable ? { all_fable: true as const } : {}), ...(auto ? { auto: true as const } : {}), ...(effort ? { effort } : {}), ...laneSent },
        });
        onClose();
      } catch (err) { setError(message(err)); setBusy(false); }
      return;
    }
    if (!repoPath) { setError('Pick the repository, or type the full path of its folder.'); return; }
    const key = ticketText.trim() ? ticketKeyOf(ticketText) : null;
    if (ticketText.trim() && !key) { setError(TICKET_KEY_PROBLEM); return; }
    const ticket = key ? ticketOf(key, fromInbox, text) : undefined;
    // A name of his own that breaks the rule: its sentence is under the field and Start is off.
    if (key && branchBroken) { setRuleForced(true); return; }
    // A waiting automatic ask never goes: no model call beside the start's own.
    if (autoTimer.current) { clearTimeout(autoTimer.current); autoTimer.current = null; }
    setBusy(true);
    setError(null);
    try {
      const fromSession = from ? { id: from.id, mode: fromMode } : undefined;
      const options = { ...(level !== null ? { level } : {}), ...(asStack ? { stack: true } : {}), ...(allFable ? { all_fable: true } : {}), ...(auto ? { auto: true } : {}), ...(effort ? { effort } : {}), ...laneSent };
      const r = await api.post<{ slug: string }>('/api/jobs', { description: text, kind, repoPath, model: (allFable ? FABLE : model) || undefined, options, fromSession, ticket, ...(key && sentName ? { name: sentName } : {}) });
      writeStored(LAST_REPO_KEY, repoPath);
      onClose();
      if (r?.slug) navigate({ name: 'job', slug: r.slug });
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  }

  return (
    <Sheet title="Start a new job" onClose={onClose} busy={busy} className="new-job-sheet">
      <HowThisWorks id="new-job">
        <p>Describe the job in a line and pick where it runs. A Foreman (a Claude Code session) starts on it straight away: it writes up what it will do and asks you before any code changes. Pushes and pull requests always ask you too.</p>
        <p><strong>Levels</strong> set how much process the job gets. <strong>L0 Tweak</strong>: one build, the checks, and you look at the diff. <strong>L1 Small</strong>: a quick plan you approve, one reviewer. <strong>L2 Standard</strong>: a short spec and plan, the tester, 3–4 reviewers. <strong>L3 Large</strong>: the full workflow, every reviewer and Fable second looks. Each level shows what runs next to it.</p>
        <p>As you type, the rules suggest a level from your description (no AI involved): risky areas such as sign-in, data scoping or migrations need at least L2 or L3. Pick another level any time; after that the suggestion no longer changes your pick. If you pick below what the rules suggest, the Foreman asks before building. The Foreman also suggests a level in its first brief; if it differs, a card in the conversation lets you choose. Change it later with the level chip in the job header.</p>
        <p>The level sets the job’s <strong>options</strong> (stages, reviewers); fine-tune them later with <strong>Notes and options…</strong> in the job menu.{!hosted && <> To pick up something you already discussed with Claude Code, open <strong>Start from a past conversation</strong>.</>}</p>
      </HowThisWorks>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <fieldset className="sheet-fields" disabled={busy}>
          <div className="field">
            <label className="field-label" htmlFor={descId}>What should the crew build or fix?</label>
            <TextArea
              id={descId}
              data-autofocus
              rows={3}
              maxLength={600}
              value={description}
              onChange={(e) => editDescription(e.target.value)}
              onBlur={settleDescription}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit(); } }}
              placeholder="e.g. Add a Copy ID button next to the ticket ID on the admin ticket page"
              title="One or two sentences. It also becomes the job’s name. ⌘/Ctrl+Enter starts the job."
            />
          </div>

          {hosted && hosted.laptops.length > 1 && (
            <fieldset className="field hosted-laptop-choice">
              <legend className="field-label">Which laptop starts it?</legend>
              {[...hosted.laptops].sort((a, b) => Number(b.online) - Number(a.online)).map((l) => (
                <OptionRow key={l.id} type="radio" name="start-laptop" value={String(l.id)} checked={laptopId === l.id} onChange={() => setLaptopId(l.id)}>
                  <span className="option-body">
                    <span className="option-title">{l.name}</span>
                    <span className="option-desc">{l.online ? 'Online: it starts in a moment.' : 'Off: it starts when the laptop is back.'}</span>
                  </span>
                </OptionRow>
              ))}
            </fieldset>
          )}

          {hosted && laptopId !== null && list.length === 0 ? (
            <p className="field-hint">This laptop hasn’t told {BRAND.name} about a repository yet, so it picks the one a ticket goes in. Add repositories in Settings → Repos on the laptop.</p>
          ) : (
          <div className="field">
            <label className="field-label" htmlFor={repoId}>Repository</label>
            <Select
              id={repoId}
              className="sheet-select"
              value={repo}
              onChange={setRepo}
              disabled={repos.state === 'loading'}
              title="The git repository the job works in. The ones you used most recently with Claude Code are listed first."
              options={[
                ...(repos.state === 'loading' ? [{ value: '', label: 'Loading your repositories…' }] : []),
                ...options.map((r) => ({ value: r.path, label: hosted ? <span className="repo-name">{r.name}</span> : <><span className="repo-name">{r.name}</span><span className="repo-path">{tilde(r.path)}</span></>, text: r.name })),
                ...(hosted ? [] : [{ value: OTHER, label: 'Another folder…' }]),
              ]}
            />
            {repos.state === 'error' && <p className="field-hint">Couldn’t list your repositories ({repos.message}). Type the folder’s path instead.</p>}
          </div>
          )}
          {!hosted && repo === OTHER && (
            <div className="field">
              <label className="field-label" htmlFor={pathId}>Folder path</label>
              <TextInput
                id={pathId}
                className="num"
                value={otherPath}
                onChange={(e) => setOtherPath(e.target.value)}
                placeholder="/Users/you/Projects/your-repo"
                spellCheck={false}
                title="The full path of a folder inside a git repository, starting with /."
              />
            </div>
          )}

          <div className="sheet-row">
            <div className="field">
              <label className="field-label" htmlFor={ticketId}>{fromInbox ? 'Orbit ticket' : 'Orbit ticket (optional)'}</label>
              <TextInput
                id={ticketId}
                className="num"
                value={ticketText}
                readOnly={Boolean(fromInbox)}
                aria-readonly={fromInbox ? true : undefined}
                onChange={(e) => setTicketText(e.target.value)}
                placeholder="ORBIT-479"
                spellCheck={false}
                title={fromInbox ? 'Started from this ticket in the Inbox. The job, its branch and the ticket share this key.' : 'The Orbit ticket this job is for, like ORBIT-479. The job’s folder and branch are then named after it. Leave it empty for a job without a ticket.'}
              />
            </div>
            <div className="field">
              <span className="field-label" aria-hidden="true">Kind</span>
              <Segmented
                label="Kind"
                className="kind-segments"
                value={kind}
                onChange={(v) => setKind(v === 'bug' ? 'bug' : 'feature')}
                disabled={busy}
                options={[
                  { value: 'feature', label: 'Feature', title: 'Something new, or a change to how something works.' },
                  { value: 'bug', label: 'Bug fix', title: 'Something that’s broken. The Foreman starts by finding the cause.' },
                ]}
              />
            </div>
          </div>
          {fromInbox
            ? <p className="field-hint">From the Inbox. The job, its branch and the ticket share this key, and the Foreman reads the ticket through Orbit (read only).</p>
            : ticketText.trim() && !ticketKeyOf(ticketText) ? <p className="field-problem">{TICKET_KEY_PROBLEM}</p> : null}
          {kind === 'bug' && ticketKey && (
            <div className="field">
              <span className="field-label" aria-hidden="true">Lane</span>
              <Segmented<LaneChoice>
                label="Lane"
                className="lane-segments"
                value={lane}
                onChange={setLane}
                disabled={busy}
                options={LANE_OPTIONS}
              />
              <p className="field-hint">{LANE_OPTIONS.find((o) => o.value === lane)?.title}</p>
            </div>
          )}

          {ticketKey && (hosted ? (
            <p className="field-hint">{`Branch · ${BRANCH_LATER}`}</p>
          ) : (
            <div className="field branch-field">
              <div className="branch-head">
                <label className="field-label" htmlFor={branchId}>Branch</label>
                {wholeBranch && <span className="branch-whole">{wholeBranch}</span>}
              </div>
              <div className="branch-line">
                {/* The box is the field itself (a real .text-input, so every theme's focus, error and
                    disabled looks reach it), the same place and size in every state. The prefix lies
                    over its left padding, quiet and cut at its left when long, and lets clicks
                    through to the field; the field's text starts after it. */}
                <div className="branch-box" style={{ '--branch-prefix-w': `${branchPrefix ? prefixWidth : 0}px` } as CSSProperties}>
                  {branchPrefix && <span ref={prefixRef} className="branch-prefix" id={prefixId}><span dir="ltr">{branchPrefix}</span></span>}
                  <TextInput
                    id={branchId}
                    className="branch-input"
                    value={branchName.value}
                    onChange={(e) => { askedByHand.current = 0; setRuleForced(false); setBranchName({ value: e.target.value, by: 'own' }); }}
                    onFocus={() => setBranchFocused(true)}
                    onBlur={() => setBranchFocused(false)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && branchBroken) setRuleForced(true); }}
                    placeholder={branchPlaceholder}
                    spellCheck={false}
                    autoComplete="off"
                    aria-invalid={branchProblem || undefined}
                    aria-describedby={[branchPrefix ? prefixId : '', branchProblem ? ruleId : ''].filter(Boolean).join(' ') || undefined}
                    title={`The end of the job’s branch name. Type your own to keep it; leave it empty and ${BRAND.name} names it when the job starts.`}
                  />
                </div>
                {/* While its ask runs it rests through aria-disabled (the app's Button convention), so it keeps the focus. */}
                <Button kind="quiet" size="sm" onClick={suggestAgain} aria-disabled={handBusy || !nameBody || undefined} title="Ask for another name.">Suggest again</Button>
              </div>
              {shapeNow?.open && <p className="field-hint">{`The branch is ${shapeNow.open}, decided at the start from the ticket’s severity.`}</p>}
              {/* Announced as it appears, like the form's other problems (Field's problem line). */}
              {branchProblem && <p className="field-problem" id={ruleId} role="alert">{BRANCH_RULE}</p>}
            </div>
          ))}

          <LevelPicker levels={meta?.levels} value={level} suggestion={suggestion} byHand={picked !== null} onPick={setPicked} disabled={busy} kind={kind} />

          {models.length > 0 && (
            <div className="field">
              <span className="field-label" aria-hidden="true">Foreman model</span>
              <Segmented
                label="Foreman model"
                className="model-segments"
                value={allFable ? FABLE : model}
                onChange={setModel}
                disabled={busy || allFable}
                options={models.map((m) => ({
                  value: m.id,
                  title: `Run this job’s Foreman on ${m.label}. You can change it for any later message.`,
                  label: <>{m.label}{m.note && <span className="sr-only">: {m.note}</span>}</>,
                }))}
              />
              <p className="field-hint">{allFable ? 'The whole job runs on Fable 5.2, so the Foreman does too.' : models.find((m) => m.id === model)?.note ?? '\u00a0'}</p>
            </div>
          )}

          <OptionRow type="checkbox" className="sheet-option" checked={allFable} onChange={(e) => setAllFable(e.target.checked)} disabled={busy} title={ALL_FABLE_HINT}>
            <span className="option-body" data-setting="all-fable">
              <span className="option-title">Run the whole job on Fable 5.2</span>
              <span className="option-desc">{ALL_FABLE_HINT}</span>
            </span>
          </OptionRow>

          <OptionRow type="checkbox" className="sheet-option" checked={asStack} onChange={(e) => setAsStack(e.target.checked)} disabled={busy} title="For a big ticket: the work is split into parts that are built side by side, then joined in order.">
            <span className="option-body" data-setting="run-as-stack">
              <span className="option-title">Run as a stack</span>
              <span className="option-desc">For a big ticket: the Foreman splits the work into parts that are built side by side, then joined in order. You check the parts on the Stack page before anything is built.</span>
            </span>
          </OptionRow>

          <AutoSwitch checked={auto} onChange={setAuto} disabled={busy} />

          <div className="field">
            <span className="field-label" aria-hidden="true" title={EFFORT_HINT}>Effort</span>
            <Segmented<AutoEffort | ''>
              label="Effort"
              className="effort-segments"
              value={effort}
              onChange={setEffort}
              disabled={busy}
              options={effortChoices(effortSetting(meta), level).map((c) => ({ ...c, title: EFFORT_HINT }))}
            />
            <p className="field-hint">{EFFORT_NOTE}</p>
          </div>

          {!hosted && <PastConversation picked={from} onPick={pick} mode={fromMode} onMode={setFromMode} canContinue={canContinue} />}
        </fieldset>

        <p className="sheet-fine">Runs with your own Claude Code login. {allFable ? 'Every worker and reviewer runs on Fable 5.2.' : 'Workers use the models set in their agent files.'}{meta?.demo ? ' Demo mode: a pretend Foreman answers; nothing real runs.' : ''}</p>
        {error && <p className="field-problem" role="alert">{error}</p>}
        <div className="sheet-actions">
          <Button onClick={onClose} disabled={busy} title="Close without starting anything.">Cancel</Button>
          <Button type="submit" kind="primary" busy={busy} busyLabel="Starting…" disabled={Boolean(ticketKey) && branchBroken} title="Start the job now. Its Foreman reads your request and replies in the conversation.">
            Start job
          </Button>
        </div>
      </form>
    </Sheet>
  );
}
