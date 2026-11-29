// Auto mode's switch (design Part 2): a per-job switch that lets Starbase answer gates for the person
// up to PR #1. Pure: no files, no clock unless one is given.
//
// A job that starts in the locked workspace stays locked for good (lockedNow), whatever Auto is later: Auto off, finished at
// PR #1, closed or reopened, restarted (the new job inherits the lock) only ends Auto's own answers and its push gate.
//
// Where it lives is the safety property. The only thing that says a job is in Auto is its record in
// Starbase's own sessions.json (lib/state.js setSession), which the Foreman cannot write. options.json
// in the job's folder carries `auto: true` and `auto_since` (and `locked: true`) for the skills to read, but it only
// mirrors the record (autoOption): Starbase writes those fields, and when the record says off it
// takes them out again, whoever put them there (the runner's pass over the jobs).
//
// The record, per job folder: { on, since, by: 'you' | 'tag', tag, ran, stopped, step, failures, lastBrief, … }
//   on         Auto is on now
//   since      when it was last turned on (options.json's auto_since)
//   by, tag    who turned it on: you, or the Auto tag (with the tag's name)
//   ran        it has been on at some point; stays true once set (the finish line is PR #1 open)
//   stopped    { reason, rule (one of AUTO_RULES), at } while Auto has stopped and waits for you, else null
//   step       { stage, count }: how many times Auto has answered at one stage, else null
//   failures   the Approver's failed answers in a row
//   lastBrief  the last brief Auto answered, else null
//   cards      the cards (a worker's question or permission) Auto has answered since the last gate; at
//              AUTO_CARDS_PER_REPLY the next one stops it (rule loop). Absent until the first card; back to 0 when a gate is answered or you clear a stop.
// refusals   the cards Auto refused itself since then (no Approver), counted apart: AUTO_REFUSALS_PER_REPLY is their limit (a loop).
// carry      { total, stage, mark, here, idle }: the Carry on messages Starbase sent this job (CARRY_ON_KIND): all of them, and at
//              the last one's stage, with how the job stood then (the runner's mark: commit, artifacts, stage), how many went with
//              nothing new since (here), and whether one was for a job nothing moved (idle). Null or absent: none, or you have
//              decided a gate yourself or switched Auto on since.
// resumed    the id of the last cut-off reply Auto resumed (the run's id): each is resumed once.
// cutOffs    how many cut-offs in a row Auto has resumed with no reply that ended well in between (endedSince); the next one
//              after CUT_OFF_LIMIT - 1 stops it. Back to 0 when you clear a stop.
// Auto's pass (runner/auto.js) also keeps, while it runs: problem (why the last Approver answer failed),
// spent (the Approver's cost not yet written to an audit line) and finished (when PR #1 was seen open).
// retryAt (an ISO time, gates only): the Approver has failed twice running on a step, and is not asked again before it;
//              a wait, not a stop. Null or absent otherwise; cleared wherever failures goes back to 0.
// retried (0, 1 or 2) which asks with the larger budget were used since then: 1 the retry at once, 2 the one after the wait.
// cardFailures ({ id, count, retried }, else null) the failures counted on one card, cleared with it (runner/auto.js).
// The Auto queue adds (a record from before has none of them; readers take a missing one as not known):
//   began      'tag' | 'you': how the job first came into Auto. Written by the first on, kept by every
//              later on and off. Missing: beganOf reads it from by.
//   beganTag   the tag that started it, else null; kept like began
//   risky      the risky calls Auto made on this job; kept by on and off (missing: 0)
//   tooBig     { at, reason } while it is set aside as too big for Auto, else null (missing: null).
//              Cleared by his switch on, his send, and Run as a stack instead.
//   asOne      he acted on a set-aside job (switched Auto back on, or sent it a message of his own, Run as a stack
//              instead too): it runs as one job and is never set aside again
//   acted      when he acted after PR #1, else null; cleared by on
//   locked     true: the job runs in its locked workspace (lib/auto-worktree.js), with what that is: worktree (its folder,
//              and its session's at every reply), branch, base (the org's main it was made from), gitDir and gitCommonDir
//              (the worktree's and the repository's git folders). Written once, by the start of a new job, before its first
//              session; on and off and on again keep it, and nothing else ever writes it: a job switched to Auto later is
//              never locked, and one that is stays so to its end, whatever Settings says by then (workspaceOf, lockedNow).
//              options.json mirrors it as `locked: true`, which tells the skills that the worktree is there.
//   cleaned    (a locked job whose Auto is off) when Starbase swapped its worktree for a fresh one (lib/auto-unlock.js), with
//              leftovers, where the old folder went; cleanFailed { at, why } when that failed (the job stays locked). Any on drops
//              all three, so the next off swaps again. The swap may write a new gitDir (the fresh worktree's record).
// finished is cleared by on as well. Which group a record shows in under Auto: autoGroup.

import { PRODUCT } from './brand.js';

/** The highest level Auto runs at: every level. An L3 job runs to PR #1 like any other. */
export const AUTO_MAX_LEVEL = 3;

/** The most cards (a worker's question or permission) the Approver answers between two gates of one job. */
export const AUTO_CARDS_PER_REPLY = 150;

/** The most cards Auto refuses itself (no Approver, refuseNote) between two gates of one job: more is a loop. */
export const AUTO_REFUSALS_PER_REPLY = 300;

/** The audit `send` kind of Carry on (carryOnText), and the most of them in one job before it needs the person. */
export const CARRY_ON_KIND = 'auto-carry-on';
export const CARRY_ON_LIMIT = 6;

/** The fixed stop rules: the reasons Auto stops and waits for you, decided by code. */
export const AUTO_RULES = Object.freeze(['merge', 'database', 'outside', 'push', 'level', 'loop', 'approver', 'judgment', 'blocked', 'status', 'tool']);

/**
 * The fixed stops that, on a card, Auto refuses instead of stopping (Auto queue, Task 5): the call is denied with
 * refuseNote, the crew is told why, and the job carries on. So is a hard line other than the plain push (runner/auto.js).
 */
export const REFUSED_RULES = Object.freeze(['merge', 'database', 'push', 'outside', 'tool']);

/**
 * Why Auto refused a call, in words for the crew (it reads them; the owner's stop sentences, AUTO_STOP_REASONS,
 * OUTSIDE_REASONS and a hard line's reason, stay his). Keyed by the rule; `outside-<key>` by which OUTSIDE_REASONS
 * sentence hit; `tool-hidden` for a program started where Auto cannot read it (a git setting, git bisect run, an
 * environment variable); a hard line by its id, and `hard-line` for one with no row. Fixed sentences only: no path, address or
 * command's arguments can reach a note. The database row is the first sentence of its own note (refuseNote).
 */
export const REFUSE_REASONS = Object.freeze({
  database: `${PRODUCT} applies this job's migrations to Auto's own copy of the database when the job's turn to test comes.`,
  merge: 'Auto never merges a pull request.',
  push: "this would push somewhere other than the job's own branch on its fork.",
  outside: "this would change or delete something outside the job's own folders.",
  'outside-secret': 'this reads a place that holds secrets (keys, tokens or passwords).',
  'outside-unknown': 'this runs a program Auto does not know.',
  'outside-deploy': 'this would deploy or publish something.',
  'outside-read': 'this reads in a way Auto cannot judge (another folder, a setting or a place it cannot work out).',
  'outside-unread': 'Auto could not read this command as it is written (a comment, a line break after cd, brackets, a backtick or a trailing &).',
  'outside-orgMain': "the commit is not on the org's main as this computer knows it: fetch the org's main first (git fetch with the org remote), then run the same call again.",
  'outside-worktree': "this is not how the job's worktree is made here. Run it as one plain command with nothing else on the line: git -C <main checkout> worktree add -b <branch> ../<job's slug> <org remote>/main (fetch the org remote first).",
  tool: 'this tool is not one Auto can judge.',
  'tool-hidden': 'this starts a program through a git setting, a git command or an environment variable, where Auto cannot check what runs.',
  'gh-pr-create': 'gh pr create is a hard line, and Auto does not allow it here.',
  'git-push': 'a push together with a gh call is a hard line, and Auto does not allow it.',
  'rm-rf': 'deleting with rm -rf here is a hard line, and Auto does not allow it.',
  'too-long': `this command is too long for ${PRODUCT} to check.`,
  'hard-line': 'this is a hard line, and Auto does not allow it.',
});
const HARD_LINE_ROWS = new Set(['gh-pr-create', 'git-push', 'rm-rf', 'too-long']);
const OUTSIDE_ROWS = new Set(['secret', 'unknown', 'deploy', 'read', 'unread', 'orgMain', 'worktree']);

/**
 * The crew's reason for one refusal, looked up in REFUSE_REASONS, never built from the owner's sentence: hardLine (the id)
 * when a hard line was refused, else the rule; for outside, `outside` names which of auto-rules.js OUTSIDE_REASONS hit
 * (its key, worked out by the runner: this file imports nothing that reaches the machine). Anything with no row of its
 * own gets the general hard line's. unread: the call is refused only for how its command is written (the runner's
 * finding, auto-rules.js refusedAsWritten), under any rule or as a hard line. Its row is `outside-unread`: the name is
 * from when only the outside rule had it, and it is kept because it is pinned and listed.
 */
export function refuseReason({ rule, outside = null, hardLine = null, hidden = false, unread = false } = {}) {
  if (unread === true) return REFUSE_REASONS['outside-unread'];
  if (hardLine !== null && hardLine !== undefined) return REFUSE_REASONS[HARD_LINE_ROWS.has(hardLine) ? hardLine : 'hard-line'];
  if (rule === 'outside') return OUTSIDE_ROWS.has(outside) ? REFUSE_REASONS[`outside-${outside}`] : REFUSE_REASONS.outside;
  if (rule === 'tool' && hidden === true) return REFUSE_REASONS['tool-hidden'];
  return ['database', 'merge', 'push', 'tool'].includes(rule) ? REFUSE_REASONS[rule] : REFUSE_REASONS['hard-line'];
}

/** What the crew is told when Auto refuses a call on its card: reason is refuseReason's. The database row has its own ending,
 *  and so has a command Auto could not read, whatever the rule it is refused under: that one is not refused for what it
 *  does, so the crew may write it again plainly. */
export function refuseNote(rule, reason) {
  if (reason === REFUSE_REASONS['outside-unread']) return `Auto refused this: ${reason} Write it plainly on one line, as cd <folder> && <command>, with no comment, and run it again.`;
  if (rule === 'database') return `Auto refused this: ${REFUSE_REASONS.database} Don't run database commands. Carry on without it.`;
  if (reason === REFUSE_REASONS['outside-worktree']) return `Auto refused this: ${reason}`; // the same step in the form that is allowed (Nov 23)
  if (reason === REFUSE_REASONS['outside-orgMain']) return `Auto refused this: ${reason}`; // the org branch call: fetch, then the same call again (Nov 17)
  return ['Auto refused this:', String(reason ?? '').trim(), "Don't try the same thing another way. Carry on without it inside the job's folders, or leave it for after PR #1."].filter(Boolean).join(' ');
}

const isLevel = (v) => Number.isInteger(v) && v >= 0 && v <= 3;
// Kept on purpose: with AUTO_MAX_LEVEL at 3 it is never true, but it stays the one place a lower ceiling would take effect.
const aboveAuto = (v) => isLevel(v) && v > AUTO_MAX_LEVEL;

/**
 * Whether a job may run in Auto: at every level, with no level yet, and whatever level the Foreman
 * suggests (Auto applies a suggestion by raising the job's level, never lowering it). Returns
 * { ok: true, why: null }; kept with its shape so the job's start and the card need no change.
 */
export function autoAllowed() {
  return { ok: true, why: null };
}

/**
 * How the job first came into Auto: 'tag' or 'you', from the record's began; a record from before
 * (no began) that has been on reads as its by. Null when there is no record, or it was never on.
 */
export function beganOf(record) {
  if (!record || typeof record !== 'object') return null;
  if (record.began === 'tag' || record.began === 'you') return record.began;
  if (record.ran !== true && record.on !== true) return null;
  return record.by === 'tag' ? 'tag' : 'you';
}

const LOCK_PATHS = ['worktree', 'gitDir', 'gitCommonDir'];
const LOCK_FIELDS = ['worktree', 'branch', 'base', 'gitDir', 'gitCommonDir'];

/** Is there anything of a locked workspace in this record: locked, or one of its fields? A record that is not whole counts. */
export const saysLocked = (record) => Boolean(record) && ((record.locked ?? false) !== false || LOCK_FIELDS.some((k) => (record[k] ?? null) !== null));

/**
 * A locked job's workspace, { worktree, branch, base, gitDir, gitCommonDir }, from its Auto record, whether Auto is on or
 * off; null for a job that is not locked. Throws when the record is neither (saysLocked): such a job must not be taken for
 * an unlocked one.
 */
export function workspaceOf(record) {
  if (!saysLocked(record)) return null;
  const whole = record.locked === true && LOCK_PATHS.every((k) => typeof record[k] === 'string' && record[k].startsWith('/')) && typeof record.branch === 'string' && record.branch !== '' && /^[0-9a-f]{40}$/.test(record.base);
  if (!whole) throw new Error('This job has a locked workspace, but Starbase\'s record of it is not whole, so nothing can run in it.');
  return Object.fromEntries(LOCK_FIELDS.map((k) => [k, record[k]]));
}

/** Has Starbase swapped a locked job's worktree for a fresh one since its Auto ended (lib/auto-unlock.js)? The record's cleaned. */
const cleanedOf = (record) => typeof record?.cleaned === 'string' && record.cleaned !== '';

/**
 * Does this job's session run inside the lock now? A job that was ever locked is locked for good (third look, F), whatever its
 * Auto is and whether it is closed or not: every later reply (PR feedback, review rounds, his own messages, a message to a
 * closed job) runs in the lock, with its pushes and gh run by Starbase. Only the push gate (green checks first) is Auto's
 * alone. A restart's new job inherits the lock (runner). A record that is not whole counts as locked: its lock can't be made
 * (workspaceOf throws), so nothing of it runs. The swap at Auto's end and at close (cleaned) still happens; it unlocks nothing.
 */
export const lockedNow = (record) => saysLocked(record);
/** A locked job whose Auto is off, whose worktree has not been swapped yet, and whose last swap did not fail (cleanFailed waits for him). */
export const needsUnlock = (record) => saysLocked(record) && record.on !== true && !cleanedOf(record) && !record.cleanFailed;
/** Why a locked job's recording (Auto on or off), or its Try it Set up while Auto is on, is refused while "Record evidence in locked Auto jobs" is off. */
export const LOCKED_OFF = `This job runs in a locked workspace, so ${PRODUCT} copies nothing of yours into it and records nothing there unless "Record evidence in locked Auto jobs" is on (Settings, Workflow).`;

const riskyOf = (record) => (Number.isInteger(record?.risky) && record.risky > 0 ? record.risky : 0);

/**
 * The words of the notice when PR #1 opens (Ready for you to try): `PR #1 is open.`, then ` L3.` at L3, then
 * ` 1 risky call.` or ` <n> risky calls.` when there are any (a count that is not a whole number above 0 reads as none).
 */
export function finishBody({ level = null, risky = 0 } = {}) {
  const n = riskyOf({ risky });
  return `PR #1 is open.${level === 3 ? ' L3.' : ''}${n === 1 ? ' 1 risky call.' : n > 1 ? ` ${n} risky calls.` : ''}`;
}

// The lock's fields as they are, whole or not: turning Auto on never makes a damaged record a clean one.
const lockFields = (from) => Object.fromEntries(['locked', ...LOCK_FIELDS].filter((k) => from && from[k] !== undefined).map((k) => [k, from[k]]));

/**
 * The record after turning Auto on or off. On starts fresh (since now, nothing stopped, no steps
 * or failures counted, finished, acted and tooBig cleared) but keeps began, beganTag and risky, and
 * remembers asOne once it has been set aside; off keeps the rest of the record, so `ran` stays true.
 * lock (lib/auto-worktree.js's answer) makes the job a locked one, only on a job's first on; a locked job keeps its own.
 */
export function autoRecord(prev, { on, by = 'you', tag = null, now = new Date().toISOString(), lock = null } = {}) {
  const old = prev && typeof prev === 'object' ? prev : null;
  if (on) {
    const who = by === 'tag' ? 'tag' : 'you';
    const tagNow = who === 'tag' ? tag ?? null : null;
    // The first on writes began; every later on keeps it. A record from before (no began) keeps what
    // beganOf reads from it, with its tag when that was a tag start.
    const before = beganOf(old);
    let began = who, beganTag = tagNow;
    if (before !== null) {
      began = before;
      beganTag = old.began === before ? old.beganTag ?? null : before === 'tag' ? old.tag ?? null : null;
    }
    return {
      on: true, since: now, by: who, tag: tagNow, ran: true, stopped: null, step: null, failures: 0, lastBrief: null,
      began, beganTag, risky: riskyOf(old), tooBig: null, asOne: old?.asOne === true || Boolean(old?.tooBig), acted: null, finished: null,
      ...lockFields(old === null ? lock && { ...lock, locked: true } : old),
    };
  }
  const was = old ?? { since: null, by: 'you', tag: null, ran: false, stopped: null, step: null, failures: 0, lastBrief: null };
  return { ...was, on: false, ran: was.ran === true };
}

const realString = (v) => typeof v === 'string' && v !== '';
/** The record's too-big mark as { at, reason } when it is whole (both real strings), else null: no half mark reaches a page or a group. */
const tooBigOf = (record) => {
  const t = record?.tooBig;
  return t && typeof t === 'object' && realString(t.at) && realString(t.reason) ? { at: t.at, reason: t.reason } : null;
};

/** Auto is on and has not stopped: the job takes one of Auto's places. */
export const isWorking = (r) => r?.on === true && !r.stopped;

/** Auto is on, stopped or not: the job counts against the ceiling until it finishes or is switched off. */
export const isUnfinished = (r) => r?.on === true;

/**
 * The group a job shows in under Auto: 'working' (on, not stopped), 'needs-you' (on and stopped, or
 * off and set aside as too big), 'ready' (off, PR #1 seen open, and he has not acted since), else null:
 * the job is in Yours. A closed job (marked done or dropped) is in no Auto group.
 */
export function autoGroup(record, { closed = false } = {}) {
  if (closed || !record || typeof record !== 'object') return null;
  if (record.on === true) return record.stopped ? 'needs-you' : 'working';
  if (tooBigOf(record)) return 'needs-you';
  if (record.finished && !record.acted) return 'ready';
  return null;
}

/**
 * What a job's options.json should say about Auto: { on, since } from its record. On only while the
 * record says a literal true, and never above AUTO_MAX_LEVEL (normalize does the same): at every level. locked: true is there
 * for a locked job, on or off: the skills use the worktree that is there in both.
 */
export function autoOption(record, level = null) {
  const on = record?.on === true && !aboveAuto(level);
  return { on, since: on ? record.since ?? null : null, ...(saysLocked(record) ? { locked: true } : {}) };
}

/**
 * The board card's `auto`: { on, by, ran, stopped, deciding, allowed, why } (by: who turned it on; the tag is the job page's, added with it). deciding is false until
 * Auto answers gates (a later part); allowed and why are autoAllowed's (allowed at every level, why
 * null). The Auto queue adds began (beganOf), group (autoGroup; null when closed),
 * waitingToTest (the runner's: its recording waits its turn), tooBig ({ at, reason } when both are strings, else null), risky
 * (a count, 0 when not known) and finished (when PR #1 was seen open, else null).
 */
export function autoCardView(sessionAuto, { level = null, suggestedLevel = null, closed = false, waitingToTest = false } = {}) {
  const on = sessionAuto?.on === true;
  const a = autoAllowed({ level, suggestedLevel });
  const tooBig = tooBigOf(sessionAuto);
  return {
    on, by: on ? (sessionAuto.by === 'tag' ? 'tag' : 'you') : null, ran: sessionAuto?.ran === true, stopped: on ? sessionAuto.stopped ?? null : null, deciding: false, allowed: a.ok, why: a.why,
    began: beganOf(sessionAuto), group: autoGroup(sessionAuto, { closed }), waitingToTest: waitingToTest === true, tooBig, risky: riskyOf(sessionAuto),
    finished: typeof sessionAuto?.finished === 'string' ? sessionAuto.finished : null,
    // What the last red checks before PR #1 named (runner/auto.js), until they are green: the card says "Checks failed: …". Absent: none.
    ...(on && Array.isArray(sessionAuto?.carry?.failed) && sessionAuto.carry.failed.length ? { checksFailed: sessionAuto.carry.failed.filter((n) => typeof n === 'string').slice(0, 20) } : {}),
  };
}

// What Auto writes into the replies it sends for the person. A reply that carries this mark was
// sent by Starbase's Auto, not typed by the person: Decisions and Copy decisions say "(Auto)" for
// it and leave the mark itself out of the why.

export const AUTO_MARK = "(Sent by Starbase's Auto for the person. options.json says auto: true.)";

/**
 * The text without Auto's mark at its end (however many copies, with any spaces or lines between), for every message
 * Starbase sends to the Foreman other than Auto's own reply: only Auto's reply may end with the mark.
 */
export function withoutMark(text) {
  const t = String(text ?? '');
  let end = t.trimEnd();
  if (!end.endsWith(AUTO_MARK)) return t;
  while (end.endsWith(AUTO_MARK)) end = end.slice(0, -AUTO_MARK.length).trimEnd();
  return end;
}

/** Anything an agent or a ticket wrote, on one line: nothing in it can start a line of its own, and no copy of the mark gets through. */
export const oneLine = (s) => {
  const flat = (t) => t.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  // Taking a copy of the mark out can join the rest into a new copy (one inside another): until none is left.
  let t = flat(String(s ?? ''));
  for (let i = 0; i < 20 && t.includes(AUTO_MARK); i++) t = flat(t.split(AUTO_MARK).join(' '));
  return t.includes(AUTO_MARK) ? '' : t;
};

// ---------- Carry on (hands-off Auto, section 2) ----------
// Starbase's own message to a job that stopped with nothing to ask: fixed text, never the Approver's words. It carries no mark,
// approves nothing and answers nothing (the skills: job-options.md, Auto, rule 7, which knows it by its first words).

const CARRY_HEAD = 'Carry on. This is Starbase, not the person: it approves nothing and answers nothing.';
const CARRY_TAIL = "Try again, or go on without what was refused and say what you left out in your next brief. If it can't be done without the person, report blocked again with the question.";
const CARRY_QUOTE = 300; // the most of the job's own words that are quoted
const CARRY_NAMES = 20; // the most names of one list

/** Words of the job's own, quoted: one line, cut, with no quote mark inside that could end the quote. '' for none. */
const quoted = (s, max = CARRY_QUOTE) => {
  const t = oneLine(s).replace(/["\u201C\u201D]/g, "'");
  return t ? `"${t.length > max ? `${t.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…` : t}"` : '';
};
const names = (list) => (Array.isArray(list) ? list : list ? [list] : []).map((x) => quoted(x, 120)).filter(Boolean).slice(0, CARRY_NAMES).join(', ');

/** Why a blocked job was blocked, in its own words (status.json next_proposed): `The job reported that it is blocked: "…".` */
export function blockedWhy(words) {
  const q = quoted(words);
  return q ? `The job reported that it is blocked: ${q}.` : 'The job reported that it is blocked.';
}

/** The same words for Auto's stop: `It was blocked on: "…".`; null when it gave none. */
export function blockedOnLine(words) {
  const q = quoted(words);
  return q ? `It was blocked on: ${q}.` : null;
}

/** Carry on's text. why: Starbase's sentence on why it comes; refused, failed: what was refused, and the checks that failed, by name. */
export function carryOnText({ why = '', refused = null, failed = null } = {}) {
  const no = names(refused);
  const red = names(failed);
  return [CARRY_HEAD, oneLine(why), no && `Auto refused: ${no}.`, red && `These checks failed on the branch: ${red}.`, CARRY_TAIL].filter(Boolean).join(' ');
}

/** The why of a Carry on that was sent, from its text, for the job's conversation; '' when there is none. */
export function carryOnWhy(text) {
  const t = String(text ?? '');
  return t.startsWith(CARRY_HEAD) && t.endsWith(CARRY_TAIL) ? t.slice(CARRY_HEAD.length, t.length - CARRY_TAIL.length).trim() : '';
}

/**
 * Sends that are Starbase's own, not the person's words: a nudge, a resume (after a restart, or the carry-on after a usage
 * limit), a status fix, PR feedback, a review round, a stack's start and its own news (ready, merged, stuck, checks failed),
 * a migration of an Auto job's that failed, Carry on, and the checks' message after a refused push (auto-checks).
 * A stack's messages that carry the person's own note or go (stack-plan, -plan-change, -push, -push-no, -sendback) are theirs.
 */
export const OWN_SENDS = new Set(['nudge', 'resume', 'resume-after-restart', 'status-fix', 'pr-feedback', 'review-round', 'stack-section', 'stack-ready', 'stack-merged', 'stack-stuck', 'stack-checks-failed', 'auto-migration', CARRY_ON_KIND, 'auto-checks']);

/** A message of the person's own: a send that is not Auto's nor one of Starbase's own, or one steered into a running reply. */
const ownMessage = (l) => l.by !== 'auto' && ((l.action === 'send' && !OWN_SENDS.has(l.kind)) || l.action === 'steer');

const decided = (l) => l.action === 'send' && ['approve', 'changes', 'stop'].includes(l.kind); // lib/gate.js DECIDING_KINDS; this file imports nothing
const carriedOn = (l) => l.action === 'send' && l.kind === CARRY_ON_KIND;
/** The line that starts a job is the request itself (its kind is the job's own). */
const startsJob = (l) => l.action === 'send' && (l.kind === 'feature' || l.kind === 'bug');

/** Has the person decided a gate himself since the last Carry on? Its counts then start afresh. lines: the job's, oldest first. */
export function decidedSinceCarryOn(lines) {
  const all = lines ?? [];
  const last = all.findLastIndex(carriedOn);
  return last >= 0 && all.slice(last + 1).some((l) => decided(l) && l.by !== 'auto');
}

/**
 * Is the newest thing said to the job the person's own message (or one he steered in), later than the last gate's answer and the
 * last Carry on, with Auto not switched on since? Then a job that says it is blocked, or that nothing moves, is his: no Carry on.
 */
export function hisWordsLast(lines) {
  const all = lines ?? [];
  const from = all.findLastIndex((l) => decided(l) || carriedOn(l) || startsJob(l) || (l.action === 'auto' && l.what === 'on'));
  return all.slice(from + 1).some(ownMessage);
}

/**
 * Is the job paused or stopped by the person himself, by its audit lines (oldest first)? Then Auto never sends it anything of
 * its own accord (Carry on, Resume): that is his.
 *   his Stop on a gate card      the last message of his own decided `stop`, and Auto was not switched on since
 *   his plain Pause or Stop      the last reply ended `stopped` for no reason of Starbase's (the usage limit gives one), and
 *                                nothing was sent since
 * cutOff: { runId, clean } of a reply a crash or a restart cut off, which has no end of its own. It is his when he had pressed
 * Pause on it before the crash (a `stop-now` line of his for that reply). clean: Starbase's own stop paused it (which writes
 * the same line) and could not carry it on.
 */
export function pausedByYou(lines, { cutOff = null } = {}) {
  const all = lines ?? [];
  const said = all.findLastIndex(ownMessage);
  if (said >= 0 && all[said].kind === 'stop' && !all.slice(said + 1).some((l) => l.action === 'auto' && l.what === 'on')) return true;
  if (cutOff) return cutOff.clean !== true && all.some((l) => l.action === 'stop-now' && l.runId === cutOff.runId && !l.reason);
  const ended = all.findLastIndex((l) => l.action === 'run-ended');
  return ended >= 0 && all[ended].status === 'stopped' && all[ended].stopReason !== 'usage-limit' && !all.slice(ended + 1).some((l) => l.action === 'send');
}

/** The cut-offs in a row (no reply that ended well in between) that stop Auto: a reply that brings Starbase down is not resumed for ever. */
export const CUT_OFF_LIMIT = 3;
/** Has a reply of the job ended well (done) since the reply `runId` was sent? A send that is not in the lines says no. */
export function endedSince(lines, runId) {
  const all = lines ?? [];
  const sent = all.findLastIndex((l) => l.action === 'send' && l.runId === runId);
  return sent >= 0 && all.slice(sent + 1).some((l) => l.action === 'run-ended' && l.status === 'done');
}

/** Auto's stop when the person wrote to a job while its step waited (I5). The board's lane says it from the moment they write. */
export const YOURS_NOW = 'you wrote to this job while this step waited, so it is yours to decide.';
/** Auto's stop when no step waits and his own message is the newest thing said to the job (hisWordsLast): his next message clears it. */
export const HIS_LAST = 'you wrote to this job after its last step, so it is yours to decide.';

/**
 * Did the person write to a job while its step waited? A message of their own in the job's audit `lines` (a send not by Auto
 * whose kind is not one of Starbase's own, OWN_SENDS; or one they steered into a running reply, which only their steer command
 * writes) later than both the current brief's time (`briefAt`, its file's time) and when Auto was last switched on or carried
 * on (`since`). A time not known sets no bound. Pure: the lines are given.
 */
export function wroteWhileWaiting(lines, { briefAt = null, since = null } = {}) {
  const times = [Date.parse(briefAt ?? ''), Date.parse(since ?? '')].filter(Number.isFinite);
  const from = times.length ? Math.max(...times) : -Infinity;
  return (lines ?? []).some((l) => ownMessage(l) && Date.parse(l.at) > from);
}
