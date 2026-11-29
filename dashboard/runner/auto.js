// Auto's pass (design Part 2): for each job whose record says Auto is on, answer the gate that waits,
// the way a click would (the same gateDecision path), or stop and tell the person why. The runner
// wires it (createRunner) and calls pass() from the change timer and when a reply ends, next to
// checkWaiting; this file asks nothing of the world but what it is given:
//
//   read()              the Auto jobs now (runner `autoJobs`): one object per job, see `handle`
//   update(dir, fn)     change the job's record under the Auto lock: fn(prev) returns the next record
//                       (or null for no change); resolves the record as saved. Keeps options.json in line.
//   decide.gate(kind, body, { by })   gateDecision
//   decide.permission(id, { decision, note, answers }, { by })   driver.decide: a card, answered for the person
//   decide.carryOn(job, text)         Carry on (lib/auto.js carryOnText), Starbase's own message, by 'auto'; none given: Auto stops instead
//   decide.resume(job)                the person's Resume of a cut-off reply, by 'auto'; none given: Auto stops instead
//   decide.send(job, text, kind)      one message of Starbase's own of that kind, by 'auto' (the checks' message after a refused push)
//   mark(job)           what has moved on the job: its commit, its artifacts and their times, its stage, as one string; null when it can't be read
//   pendingCard(id)     the card as it waits now, with its full input, or null once it is gone
//   cardCtx(card)       what fixedStop needs to know about the card's reply (the runner's autoCtxFor), or null
//   askApprover(task, { roots, job }) lib/approver.js askApprover with the runner's query and options
//   raiseLevel(job, level)            apply the Foreman's suggested level (setLevelAutomatically)
//   changed()           a record changed in a way other parts show (permission modes, the page)
//   freed()             a job stopped or finished: its Auto start place is free now (the runner's runAutoStart)
//   left(card)          Auto is done with a card that still waits: it is the person's now (the pages are told)
//   state               audit() and auditFor()
//   notify(n)           one notification { level, title, body, slug, key }
//   stopping(slug, on)  Auto is about to write (on) or has finished writing (off) a stop and its notice: the job is not told "waiting" meanwhile
//   checks              runner/auto-checks.js: look(job) -> { state: 'off' | 'dirty' | 'nothing' | 'queued' | 'running' | 'green' | 'red', sha, failed },
//                       again(dir, sha) once a red commit has been acted on; none given: no checks (a job with no workspace record never has them)
//   decisions(job)      write the job's decisions file into its worktree (green checks, before the go-ahead to PR #1); a throw is logged
//   recording(job)      how the job's recording stands: { state: 'off' | 'none' | 'queued' | 'running' | 'done' | 'failed',
//                       passed, total, reason } (runner/evidence.js recordingState)
//   now()               a Date, for tests
//   wait(ms)            resolves after that long, for tests: a card's wait before the Approver's third ask, and between its tries after an error
//
// The Approver recovers (hands-off Auto): a question that fails at a step or a card is asked again at once, on Opus with
// APPROVER_RETRY_BUDGET_USD; a second failure running waits APPROVER_RETRY_WAIT_MS and asks once more, the same way; a third
// stops Auto (APPROVER_FAILURE_LIMIT). A step's wait is retryAt on the job's record (a pass comes back to it); a card's is
// inside attendCard, as its reply is held by it. Those two asks are the only ones with the larger budget before an answer is
// sent or Auto stops, and which of them were used is on the record (retried), so a restart adds none; every other ask (a
// second look too) is an ordinary one. A failure that is not the Approver's (a throw, a refused send) counts to the same
// limit and waits for nothing. Failures counted on a card go with the card (cardFailures): when the person answers it, or its
// reply ends; not when Claude Code takes the card back while the reply goes on.
//
// Auto recovers (hands-off Auto, section 2). A job that stopped with nothing to ask is sent Carry on: one that reports blocked
// with no question, at once; one nothing moves, after ten minutes. A second with nothing new since (blocked), or a second at one
// stage (nothing moves), stops Auto, and so does the need of a seventh in one job. A reply cut off by a crash or a restart is
// resumed, once each, and the third in a row with no reply that ended in between stops. What is refused only for now (Carry on, Resume, a go-ahead) or fails on a card is tried for ten minutes,
// then Auto stops. Nothing of these goes to a job the person paused or stopped, or that is running, locked, closed, restarting,
// set aside or past PR #1.
//
// No job waits to go into Test: only a recording takes turns (runner/evidence.js), and it never stops Auto. The go-ahead that
// opens PR #1 waits while the job's recording is queued or running, at most RECORDING_WAIT_MS, and its note says how it went
// (readyForPr1, lib/auto-log.js recordingLine).
//
// Never past red (hands-off Auto, section 2): before that, for a job with a locked workspace, Starbase runs its checks on the
// worktree's commit (runner/auto-checks.js). While they run the go-ahead waits, as for a recording, and nobody is told. Red:
// Carry on with the names of what failed, and the third red in a job stops Auto. Changes not committed: Carry on "commit
// your work first", with nothing run. Green: Starbase writes the job's decisions file into the worktree, then the go-ahead
// goes as before.
//
// Everything Auto writes is an audit line { action: 'auto', what, stage, asked, chose, why, ... } and
// nothing reaches the Foreman but through decide.gate, decide.carryOn and decide.resume, each by 'auto'.

import { AUTO_CARDS_PER_REPLY, AUTO_MARK, AUTO_REFUSALS_PER_REPLY, CARRY_ON_KIND, CARRY_ON_LIMIT, CUT_OFF_LIMIT, OWN_SENDS, REFUSED_RULES, YOURS_NOW, HIS_LAST, blockedOnLine, blockedWhy, carryOnText, decidedSinceCarryOn, endedSince, finishBody, hisWordsLast, oneLine, refuseNote, refuseReason, saysLocked, wroteWhileWaiting } from '../lib/auto.js';
import { APPROVER_FAILURE_LIMIT, AUTO_STOP_REASONS, HIDDEN_PROGRAM_REASON, OUTSIDE_REASONS, autoVerdict, fixedStop, plainPushCard, pr1StepGate, refusedAsWritten, refusedOutright } from '../lib/auto-rules.js';
import { APPROVER_RETRY_BUDGET_USD, APPROVER_RETRY_WAIT_MS, approverBudget, approverCut, approverModelFor, approverModelName, approverPaths, approverRoots, callPreview, checkAnswer } from '../lib/approver.js';
import { DECIDING_KINDS } from '../lib/gate.js';
import { ownLevelStands } from '../lib/auto-level.js';
import { PR1_ONLY_LINE, autoCost, prDecisions, recordingLine } from '../lib/auto-log.js';
import { OPUS } from '../lib/options.js';
import { STAGE_IDS } from '../lib/stages.js';

// Anything the Approver wrote goes on one line, with no copy of the mark: lib/auto.js oneLine.
/** A refusal that is only "not now": the answer waits and the next pass sends it, with no failure counted. */
const NOT_NOW = new Set(['busy', 'limited', 'job-locked']);
/**
 * A refusal that says the answer is for something that has moved on: it is dropped. 'auto-gone': at the moment of sending,
 * Auto was off or stopped, or the job was being closed or restarted (the runner's last check, under the job's Auto lock).
 */
const MOVED_ON = new Set(['stale-brief', 'stale-gate', 'auto-gone']);
const codeOf = (err) => err?.extra?.code ?? err?.code ?? null;
const TIMED_OUT = /^It took longer/;
/**
 * Only a reply that decides a gate (approve, changes, stop: lib/gate.js) is the person's decision. A message, even one
 * from the gate card's own box, approves nothing; nor do Starbase's own sends (resume, nudge, a stack's message).
 */
const DECIDES = new Set(DECIDING_KINDS);
// OWN_SENDS (Starbase's own sends) and YOURS_NOW (Auto's stop when the person wrote to a job while its step waited, I5) are lib/auto.js's.
/**
 * An Approver answer that would act (go, allow) but calls its own risk high, or a stop: not acted on. Auto asks once more for the
 * safer answer (APPROVER_SAFER, Auto queue Task 6), sends that one whatever its risk, and writes it down as a risky call.
 */
const tooRisky = (answer) => answer?.risk === 'high' && (answer.decision === 'go' || answer.decision === 'allow');
const askSafer = (answer) => answer?.decision === 'stop' || tooRisky(answer);
/** What the Approver first said, for a risky call's line: `Stop: <why>`, `Go, high risk: <why>`, `Allow, high risk: <why>`. */
function firstWords(answer) {
  const why = oneLine(answer?.why);
  if (answer?.decision === 'stop') return `Stop: ${why}`;
  return `${answer?.decision === 'allow' ? 'Allow' : 'Go'}, high risk: ${why}`;
}
/** A risky call's count, one more (a record from before has none). */
const riskyPlusOne = (prev) => (Number.isInteger(prev?.risky) && prev.risky > 0 ? prev.risky : 0) + 1;
/** Auto's stop for a job nothing moves (I3), and for a reply cut off by a crash or restart, when it can't be carried on. */
const IDLE = 'nothing is running on this job and no step waits, so it needs you.';
const CUT_OFF = 'Starbase stopped while this job was working, so it needs you: press Resume.';
const CUT_OFF_AGAIN = 'Starbase stopped three times while this job was working, so it needs you.';
/**
 * Auto never leaves a card silently (Task 13, fix round 1): while Auto is on and not stopped, a card it does not answer is a
 * stop on that card, with one of these reasons, and he is told Needs you. His answer to the card clears the stop.
 */
const CARD_THREW = 'Auto hit an error while answering a card, so the card is yours.';
const CARD_YOURS = 'You wrote to this job while a card waited, so the card is yours.';
const CARD_NOT_SENT = 'Starbase could not send Auto\'s answer to a card, so the card is yours.';
const CARD_LEFT = 'Auto left a card unanswered, so the card is yours.';
/** A gate Auto can't act on (stale, or no brief number) stops Auto after this long; what is refused only for now is tried this long. */
const STUCK_MS = 10 * 60_000;
/** A card Auto hit an error on, or whose answer could not be sent, is tried again this often, for STUCK_MS in all. */
const CARD_RETRY_MS = 60_000;
/** Why a Carry on is sent to a job nothing moves. */
const IDLE_WHY = 'Nothing has run on this job for ten minutes and no step waits.';
/** Why a Carry on is sent before PR #1: the checks Starbase ran on the branch failed, or there is work not committed. */
const CHECKS_WHY = 'Before PR #1, Starbase ran the checks on the branch\'s last commit. Fix what failed, commit it, then raise the step again.';
const DIRTY_WHY = 'Commit your work first: the worktree has changes that are not in a commit, and Starbase checks only what is committed before PR #1.';
/** The audit kind of Starbase's message once a refused push's checks end (afterPush): its own, not a Carry on (lib/auto.js OWN_SENDS). */
export const CHECKS_KIND = 'auto-checks';
/** No command found to run before PR #1 is not green (review I1): Auto stops, once. */
export const NO_CHECKS = 'Starbase found no checks to run for this repository, so it needs you.';
const STILL_DIRTY = 'the worktree still had changes that were not committed after a second Carry on, so it needs you.';
/** The third red in a job stops Auto: the names, cut. */
export const redStop = (failed) => {
  const names = (failed ?? []).join(', ').replace(/\s+/g, ' ');
  return { rule: 'loop', reason: `the checks failed three times (${names.length > 300 ? `${names.slice(0, 299)}…` : names || 'no name'}).` };
};
/** A card's answer (or refusal) that could not be sent while the card still waits (attendCard). */
const NOT_SENT = Symbol('not sent');
const CARRIED_TOO_OFTEN = { rule: 'loop', reason: 'Auto has carried this job on six times, so it needs you.' };
const isNotNow = (err) => {
  const code = err?.extra?.code ?? err?.code ?? null;
  return NOT_NOW.has(code) || err?.constructor?.name === 'Busy' || err?.name === 'Busy' || err?.name === 'JobLocked';
};
/** The record with nothing counted against the Approver: after an answer that was sent, or a decision of the person's. */
const NOTHING_FAILED = Object.freeze({ failures: 0, problem: null, retryAt: null, retried: 0, cardFailures: null });
/** The two asks with the larger budget, as the record's `retried` counts them: the retry at once, and the one after the wait. */
const RETRY_NOW = 1;
const RETRY_LATE = 2;
/** The record without what was counted on a card that has gone; null for no change (nothing counted on one, or a stop, which has its own rule). */
function withoutCardFailures(prev) {
  const c = prev?.cardFailures;
  if (!c || prev.stopped) return null;
  const failures = Math.max(0, (prev.failures ?? 0) - c.count);
  return failures ? { ...prev, failures, retried: c.retried, cardFailures: null } : { ...prev, ...NOTHING_FAILED };
}
/** How long the go-ahead that opens PR #1 waits for the job's recording, once everything else it waits for is ready. */
export const RECORDING_WAIT_MS = 30 * 60_000;

/** A stage after PR #1: nothing of Auto's own accord goes there. An unknown stage is not. */
const pastPr1 = (stage) => STAGE_IDS.indexOf(stage) > STAGE_IDS.indexOf('pr1');

export function createAuto({ read, update, decide, askApprover, mark = async () => null, pendingCard = () => null, cardCtx = async () => null, checks = null, decisions = async () => {}, recording = async () => ({ state: 'off' }), raiseLevel = async () => {}, changed = () => {}, freed = () => {}, left = () => {}, state, notify = () => {}, stopping = () => {}, now = () => new Date(), wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); }) }) {
  let running = null;
  let again = false;
  // An answer the Approver gave that could not be sent "not now" is kept for that job and brief and sent
  // on a later pass without asking (and paying) again; and since when what Auto sends a job has been refused only for now.
  const held = new Map(); // dir -> { brief, task, answer }
  const refused = new Map(); // dir -> { key (what is being sent), since (ms) }
  // What the Approver's failed answers at a step leave for the next ask, across the wait (retryAt): what was wrong with the
  // last one, and the first answer of a second look. Only for the same brief, while Auto has not been switched on again.
  const unanswered = new Map(); // dir -> { brief, since, retry, firstAnswer, firstAt }
  const stuckSince = new Map(); // dir -> when a gate Auto can't act on was first seen (ms)
  // The cards Auto has taken up (id -> true) until each is gone, and the order a job's cards are handled in.
  const cards = new Map();
  const queues = new Map(); // dir -> the promise of the last card queued
  const wakes = new Map(); // id -> ends the wait of a card that has gone (retryWait)
  const cardRuns = new Map(); // the cards Auto is handling: id -> the reply's id
  const cancelled = new Map(); // a card Claude Code took back in the middle of its reply: id -> that reply
  // Before PR #1 (readyForPr1): since when a job's go-ahead waits for its recording, the lines its note carries, and the jobs
  // that waited for theirs on the last pass (none of them is waiting for the person: nobody is told).
  const recordingFrom = new Map(); // dir -> { since, at }
  const pr1Notes = new Map(); // dir -> { brief, notes }
  let waitingRecording = new Map(); // dir -> what the go-ahead waits for: 'recording' or 'checks'
  const decided = new Map(); // dir -> the green commit whose decisions file was written

  /** One pass at a time; a request during one runs once after it. */
  function pass() {
    if (running) { again = true; return running; }
    running = run().catch((err) => console.error('auto pass:', err)).finally(() => {
      running = null;
      if (again) { again = false; pass(); }
    });
    return running;
  }

  // The checks that need no Approver (level, fixed stops, finished) run for every job first; only then
  // is the Approver asked, job by job, so a slow answer for one job never delays another job's stop.
  async function run() {
    const waiting = [];
    const jobs = await read();
    const waitingNow = new Map();
    for (const job of jobs) {
      try { const gate = await triage(job, waitingNow); if (gate) waiting.push([job, gate]); } catch (err) { console.error(`auto (${job.slug}):`, err.message); }
    }
    waitingRecording = waitingNow;
    for (const [job, gate] of waiting) {
      try { await attend(job, gate); } catch (err) {
        console.error(`auto (${job.slug}):`, err.message);
        // A throw while handling a gate counts as a failure, like the Approver failing: three running stop Auto.
        try { await failedOnGate(job, err); } catch (again) { console.error(`auto (${job.slug}):`, again.message); }
      }
    }
  }

  /**
   * Whether the go-ahead that opens PR #1 may go: { ok: true, notes } (notes: what its note reports, one line each) or
   * { wait }, what it waits for. Any other go-ahead: always, with nothing to report. Its recording is waited for while it is
   * queued or running, at most RECORDING_WAIT_MS from when this is first asked with everything before it ready; once over,
   * the next go-ahead to PR #1 does not wait again. A job that has been back through another step, or whose Auto was switched
   * on again, begins anew. A recorder that can't say holds nothing.
   */
  async function readyForPr1(job, gate) {
    if (gate.nextStage !== 'pr1' && !pr1StepGate({ stage: job.stage, nextStage: gate.nextStage, prOpen: job.prOpen })) {
      recordingFrom.delete(job.dir);
      return { ok: true, notes: [] };
    }
    const red = await checksFirst(job, gate);
    if (red) return red;
    let made;
    try { made = await recording(job); } catch { made = { state: 'none', reason: 'Starbase could not read how it went' }; }
    if (made?.state === 'queued' || made?.state === 'running') {
      const ms = now().getTime();
      const from = recordingFrom.get(job.dir);
      const at = from?.since === job.auto.since ? Math.min(from.at, ms) : ms; // never later than now: a clock set back adds no more than the wait
      recordingFrom.set(job.dir, { since: job.auto.since, at });
      if (ms - at < RECORDING_WAIT_MS) return { wait: 'recording' };
      made = { state: 'none', reason: `it was not finished after ${RECORDING_WAIT_MS / 60_000} minutes` };
    }
    const line = recordingLine(made);
    return { ok: true, notes: line ? [line] : [] };
  }

  /**
   * A refused push waits on its commit's checks (runner/index.js pushGate): while they run, 'checks' or 'checks-queued' (the job
   * is not stuck); once they end, if the commit is still the worktree's, one message of Starbase's own (CHECKS_KIND, not a Carry
   * on): green "push it now", red the Carry on's words with the names, counted toward the three reds (the third stops instead).
   * 'sent' once that is done; null when nothing waits (or what waited is over: another commit, no checks known).
   */
  async function afterPush(job) {
    const sha = checks?.awaiting?.(job.dir) ?? null;
    if (!sha || !saysLocked(job.auto)) return null;
    const st = checks.statusFor(job.dir, sha);
    if (st.state === 'queued') return 'checks-queued';
    if (st.state === 'running') return 'checks';
    let head = null;
    try { head = await checks.headFor(job); } catch { head = null; }
    if (head !== sha || (st.state !== 'green' && st.state !== 'red') || typeof decide.send !== 'function') { await checks.doneWaiting(job.dir); return null; }
    if (st.state === 'red') {
      const { stopped } = await redAt(job, sha, st.failed);
      if (stopped) { await checks.doneWaiting(job.dir); return 'sent'; }
    }
    const text = st.state === 'green' ? `Checks passed on ${sha.slice(0, 7)}. Push it and open PR #1 now.` : carryOnText({ why: CHECKS_WHY, failed: st.failed });
    try { await decide.send(job, text, CHECKS_KIND); } catch (err) {
      if (isNotNow(err)) return 'checks'; // tried again on the next pass
      console.error(`auto checks message (${job.slug}):`, err.message);
    }
    await checks.doneWaiting(job.dir);
    if (st.state === 'red') checks.again(job.dir, sha);
    return 'sent';
  }

  /**
   * A red of this commit, counted toward the three once ever (the count per commit is on disk: checks.countRed). The third stops
   * Auto with the names. { red: the job's count now, counted: this one was new, stopped }.
   */
  async function redAt(job, sha, failed) {
    const counted = checks?.countRed ? await checks.countRed(job.dir, sha) : true;
    let red = job.auto.carry?.red ?? 0;
    await update(job.dir, (prev) => {
      if (prev?.on !== true || prev.stopped) return null;
      red = (prev.carry?.red ?? 0) + (counted ? 1 : 0);
      return { ...prev, carry: { ...(prev.carry ?? { total: 0, stage: null, mark: null, here: 0, idle: false }), red, failed: [...(failed ?? [])] } };
    });
    if (counted && red >= 3) { await stop(job, redStop(failed)); return { red, counted, stopped: true }; }
    return { red, counted, stopped: false };
  }

  /**
   * The checks before PR #1, for a job with a workspace record: null when the go-ahead may go on (no checks, or green), else
   * { wait: 'checks' } while they run, or { ok: false } once Carry on went (or Auto stopped). A look that throws stops Auto.
   */
  async function checksFirst(job, gate) {
    if (!checks || !saysLocked(job.auto)) return null;
    let c;
    try { c = await checks.look(job); } catch (err) {
      await stop(job, { rule: 'blocked', reason: `Starbase could not run the checks before PR #1 (${oneLine(err?.message).replace(/\.$/, '') || 'no reason given'}), so it needs you.` });
      return { ok: false };
    }
    if (c?.state === 'off') return null;
    if (c?.state === 'green') {
      if (job.auto.carry?.failed) await update(job.dir, (prev) => { if (!prev?.carry?.failed) return null; const { failed: _gone, ...carry } = prev.carry; return { ...prev, carry }; });
      if (decided.get(job.dir) !== c.sha) {
        try { await decisions(job); } catch (err) { console.error(`auto decisions (${job.slug}):`, err.message); }
        decided.set(job.dir, c.sha);
      }
      return null;
    }
    if (c?.state === 'queued') return { wait: 'checks-queued' }; // its turn behind other jobs' checks
    if (c?.state === 'running') return { wait: 'checks' };
    if (c?.state === 'red') {
      const counts = checks.countRed ? await checks.countRed(job.dir, c.sha) : true; // once per commit, kept on disk
      if (await carryOn(job, needOf.red(gate, c.failed, counts))) checks.again(job.dir, c.sha);
      return { ok: false };
    }
    if (c?.state === 'dirty') { await carryOn(job, needOf.dirty(gate)); return { ok: false }; }
    if (c?.state === 'nothing') { await stop(job, { rule: 'blocked', reason: NO_CHECKS }); return { ok: false }; }
    return { wait: 'checks' };
  }

  async function failedOnGate(job, err) {
    let count = 0;
    const problem = oneLine(err?.message).replace(/\.$/, '') || 'something went wrong while handling the step';
    await update(job.dir, (prev) => {
      if (prev?.on !== true || prev.stopped) return null;
      count = (prev.failures ?? 0) + 1;
      return { ...prev, failures: count, problem };
    });
    const hit = count ? fixedStop({ kind: 'job', failures: count, problem }) : null;
    if (hit) await stop(job, hit);
  }

  const audit = (job, what, fields) => state.audit({ action: 'auto', what, featureDir: job.dir, slug: job.slug, stage: job.stage ?? null, asked: '', chose: '', why: '', ...fields });

  /**
   * Auto stops and waits for you: the record says why, one audit line, one notification (none if it already had). Resolves true when it wrote the stop.
   * why: the Approver's own words when the reason is Starbase's (they go on the line; the reason is what the person is told).
   */
  async function stop(job, { rule, reason }, { why = null, card = false, cardId = null } = {}) {
    stopping(job.slug, true);
    try { return await writeStop(job, { rule, reason }, { why, card, cardId }); } finally { stopping(job.slug, false); }
  }
  // card: the stop was written on a card (stopOnCard); only then does the person's answer to a card clear it (N1).
  // cardId: that card's request id; only the person's answer to that card clears the stop (F1).
  async function writeStop(job, { rule, reason }, { why, card, cardId }) {
    const at = now().toISOString();
    let spent = 0;
    let wrote = false;
    await update(job.dir, (prev) => {
      // Auto was switched off, or already stopped: nothing to stop.
      if (prev?.on !== true || prev.stopped) return null;
      wrote = true;
      spent = prev.spent ?? 0;
      return { ...prev, stopped: { reason, rule, at, ...(card ? { card: true, ...(cardId ? { cardId } : {}) } : {}) } };
    });
    if (!wrote) return false;
    try {
      await audit(job, 'stop', { rule, reason, why: why || reason, ...(spent > 0 ? { costUsd: spent } : {}) });
      await paidOff(job, spent);
    } finally {
      // Once the record says stopped, the person is told (a dead end: Needs you), even when the line could not be written.
      // The reason ends with its own full stop.
      const said = /[.!?]$/.test(reason) ? reason : `${reason}.`;
      notify({ level: 'needs', title: `Needs you: ${job.title}`, body: `Auto stopped: ${said}`, slug: job.slug, key: `auto-stop:${job.slug}:${at}` });
      freed(); // a stopped job frees its Auto start place: it can be filled now
    }
    return true;
  }

  /**
   * PR #1 is open: Auto is off, `ran` stays, and the person is told once, Ready for you to try, with the level when it is L3 and
   * the risky calls when there are any (not at all if Auto was already off).
   */
  async function finish(job) {
    const at = now().toISOString();
    let spent = 0;
    let risky = 0;
    let wrote = false;
    await update(job.dir, (prev) => {
      if (prev?.on !== true) return null;
      wrote = true;
      spent = prev.spent ?? 0;
      risky = prev.risky;
      return { ...prev, on: false, stopped: null, finished: at };
    });
    if (!wrote) return;
    await audit(job, 'finished', { why: 'PR #1 is open.', ...(spent > 0 ? { costUsd: spent } : {}) });
    await paidOff(job, spent);
    notify({ level: 'done', title: `Ready for you to try: ${job.title}`, body: finishBody({ level: job.level, risky }), slug: job.slug, key: `auto-finish:${job.slug}` });
    changed();
    freed();
  }

  /** You decided something yourself after Auto stopped: it carries on from the next step. */
  async function carryOnIfYouDecided(job) {
    const stoppedAt = Date.parse(job.auto.stopped?.at ?? '');
    // All of the job's lines since the stop: a long reply after the person's decision must not push it out of view.
    const lines = await state.auditFor(job.dir, Infinity);
    // Only the person's decision clears a stop: a deciding gate reply (a send that carries its brief) clears any stop; their
    // answer to a card clears only a stop that was written on a card (N1: a yes or no to a tool call decides no step);
    // an answer on the status card clears a stop made by a status card, and no other.
    const statusStop = job.auto.stopped?.rule === 'status';
    // A stop written on a card is cleared by the person's answer to that card, named by its request id (F1); a stop whose
    // card is gone is cleared by a gate decision, or by switching Auto off and on.
    const cardStop = job.auto.stopped?.card === true ? job.auto.stopped.cardId ?? null : null;
    // The cut-off stop asks for Resume: the person's Resume (a `resumed` line not via Starbase's own carry-on) clears it (N5),
    // and so does a message of their own, which ends the pause as Resume would (F2).
    const cutOffStop = [CUT_OFF, CUT_OFF_AGAIN].includes(job.auto.stopped?.reason); // Auto could not resume it, or it is not Auto's to resume
    // His words were the last thing said to the job (no step waited): his next message of his own, or one he steers in, clears it.
    const hisLastStop = job.auto.stopped?.reason === HIS_LAST;
    const yours = lines.some((l) => l.by !== 'auto' && Date.parse(l.at) > stoppedAt
      && ((l.action === 'send' && DECIDES.has(l.kind) && l.gateBrief) || (cardStop && l.action === 'permission' && l.requestId === cardStop) || (statusStop && l.action === 'status_invalid_answer')
        || (cutOffStop && l.action === 'resumed' && l.via !== 'auto')
        // A message of the person's own after the cut-off stop does what Resume would (it ends the pause, F2).
        || (cutOffStop && l.action === 'send' && !OWN_SENDS.has(l.kind))
        || (hisLastStop && ((l.action === 'send' && !OWN_SENDS.has(l.kind)) || l.action === 'steer'))));
    if (!yours) return false;
    // Only his decision on a gate starts the Carry on counts afresh (six in one job), not his message, Resume or answer to a card.
    const decision = lines.some((l) => l.by !== 'auto' && Date.parse(l.at) > stoppedAt && l.action === 'send' && DECIDES.has(l.kind));
    const at = now().toISOString();
    await update(job.dir, (prev) => (prev?.stopped ? { ...prev, stopped: null, ...NOTHING_FAILED, step: null, cards: 0, refusals: 0, cutOffs: 0, ...(decision ? { carry: null } : {}), since: at } : null));
    return true;
  }

  /**
   * A retryAt further ahead than the whole wait (the clock was set back, or the record is wrong) counts as the wait from now,
   * written down once: it never holds a job longer than that.
   */
  async function trimRetry(job) {
    const { retryAt } = job.auto;
    const latest = now().getTime() + APPROVER_RETRY_WAIT_MS;
    if (!(Date.parse(retryAt) > latest)) return;
    const trimmed = new Date(latest).toISOString();
    await update(job.dir, (prev) => (prev?.retryAt === retryAt ? { ...prev, retryAt: trimmed } : null));
    job.auto = { ...job.auto, retryAt: trimmed };
  }
  /** The Approver failed twice running on a step and its five minutes are not over: nobody is asked, and the job is not stuck. */
  const retryWaits = (rec) => Date.parse(rec?.retryAt ?? '') > now().getTime();
  /**
   * You decided the step yourself while Auto waited to ask again: the next step starts with nothing counted. Only a deciding
   * gate reply of the person's, as for a stop (carryOnIfYouDecided), sent since the wait began.
   */
  async function clearRetryIfYouDecided(job) {
    const { retryAt } = job.auto;
    const from = Date.parse(retryAt ?? '') - APPROVER_RETRY_WAIT_MS;
    if (!Number.isFinite(from)) return;
    const lines = await state.auditFor(job.dir, Infinity);
    if (!lines.some((l) => l.by !== 'auto' && l.action === 'send' && DECIDES.has(l.kind) && l.gateBrief && Date.parse(l.at) > from)) return;
    await update(job.dir, (prev) => (prev?.retryAt === retryAt ? { ...prev, ...NOTHING_FAILED } : null));
    job.auto = { ...job.auto, ...NOTHING_FAILED };
  }

  /** What was counted on a card that has gone is cleared with it. The record, and the job as it was read. */
  async function dropCardFailures(job) {
    await update(job.dir, withoutCardFailures);
    job.auto = withoutCardFailures(job.auto) ?? job.auto;
  }

  /** Everything about one job that needs no Approver. Returns the gate to ask about, or null. waitingNow: this pass's waits for a recording. */
  async function triage(job, waitingNow) {
    // The ten minutes of a step Auto can't act on count only passes that found it so one after another: any pass that
    // returns before the check below (a reply running, a lock, a pause, a stop, a restart) forgets the time.
    const stuckFirst = stuckSince.get(job.dir);
    stuckSince.delete(job.dir);
    if (job.restarting) return null;
    if (job.prOpen) { await finish(job); return null; }
    if (job.auto.stopped) { await carryOnIfYouDecided(job); return null; }
    if (job.auto.retryAt) { await trimRetry(job); await clearRetryIfYouDecided(job); }
    if (job.running || job.locked || job.paused) { refused.delete(job.dir); return null; }
    // No reply runs, so the card has gone with its own (its reply was cut off, by a restart too).
    if (job.auto.cardFailures) await dropCardFailures(job);
    // A reply cut off by a Starbase crash or restart: Auto resumes it, once, or stops.
    if (job.cutOff) { await resumeCutOff(job); return null; }
    // A suggested L1, L2 or L3 above the job's level is applied before the gate is answered (the higher one wins, never lowered),
    // unless the job's latest level line is his own change after an automatic level: his choice stands. All of the job's lines: on a long
    // job the automatic level line would drop out of a window first (one cached parse of the file serves both, as at youWroteWhileWaiting).
    const suggested = job.suggestedLevel;
    if ((suggested === 1 || suggested === 2 || suggested === 3) && !(job.level >= suggested) && !ownLevelStands(await state.auditFor(job.dir, Infinity))) {
      try { await raiseLevel(job, suggested); job.level = suggested; } catch (err) { console.error(`auto level (${job.slug}):`, err.message); return null; }
    }
    const gate = gateOf(job);
    // Blocked is no stop here: with a question that waits the Approver is asked (below), else it is told to carry on.
    const hit = stopFor(job, job.auto, gate, { goesOn: true });
    if (hit) { await stop(job, hit); return null; }
    // A push Starbase refused waits on its commit's checks: not stuck, nobody is told, and a job that wrote "blocked" while it
    // waits gets no Carry on (it would push again into the same refusal); when they end, one message goes. Whatever the gate.
    const after = await afterPush(job);
    if (after) { if (after !== 'sent') waitingNow.set(job.dir, after); stuckSince.delete(job.dir); return null; }
    if (job.stageState === 'blocked' && !asks(gate)) { await carryOn(job, needOf.blocked(job)); return null; }
    // This pass found no step Auto can act on, and nothing is running, locked or paused: the job waits for the person by its
    // own record (a gate card that is stale, has no brief number or was answered; or needsYou), or nothing moves it at all
    // (a reply that ended with the job still working). Nobody is told by the pass, so after a while Auto says so.
    if (!gate) {
      if (retryWaits(job.auto)) return null; // the wait to ask again is not the ten minutes of a job nothing moves
      const first = stuckFirst ?? now().getTime();
      if (now().getTime() - first >= STUCK_MS) {
        const waits = Boolean(job.gate) || job.needsYou === true;
        if (waits || !isIdle(job)) {
          await stop(job, { rule: 'blocked', reason: waits ? "the step that waits can't be approved as it stands, so it needs you." : IDLE });
          return null;
        }
        stuckSince.set(job.dir, first); // refused only for now: tried again on the next pass, not ten minutes on
        if (await carryOn(job, needOf.idle(job))) stuckSince.delete(job.dir);
        return null;
      }
      refused.delete(job.dir);
      stuckSince.set(job.dir, first);
      return null;
    }
    const route = fixedStop({ kind: 'gate', stage: job.stage, nextStage: gate.nextStage, prOpen: job.prOpen });
    if (route) { await stop(job, route); return null; }
    // The person wrote to this job while this step waited: the step is theirs, and the stop is written here, in the pass's first
    // round, before any job's Approver is asked (attend checks again, for a message sent while the Approver thinks).
    if (await youWroteWhileWaiting(job)) {
      // The pass read this job a while ago: his own Go or Send back since then is a send too. Read it again, as attend does: a step
      // he has answered (or that moved on), or a reply now running, is not one he wrote to while it waited. The next pass looks again.
      const fresh = await look(job, gate.briefNumber);
      if (!fresh || notNow(fresh)) return null;
      if (await youWroteWhileWaiting(fresh)) {
        held.delete(job.dir); refused.delete(job.dir);
        await stop(fresh, { rule: 'blocked', reason: YOURS_NOW });
        return null;
      }
    }
    // The Approver failed twice running here: it is asked once more at retryAt, and nobody before it. After the fixed stops and
    // "you wrote while waiting" (they stop at once), before what PR #1 waits for.
    if (retryWaits(job.auto)) return null;
    // The go-ahead that opens PR #1 waits for what must be ready first; a later pass looks again. After "you wrote while
    // waiting", so a job he wrote to stops at once. No stuck time is counted (the gate is there) and nobody is told.
    const ready = await readyForPr1(job, gate);
    if (!ready.ok) { if (ready.wait) waitingNow.set(job.dir, ready.wait); return null; }
    pr1Notes.set(job.dir, { brief: gate.briefNumber, notes: ready.notes });
    // The first brief suggests a stack (Auto queue, Task 12): the ticket is too big for Auto. After every fixed stop and "you
    // wrote while waiting", straight before the Approver is asked: set aside once, on brief 1 only, and never after he has acted
    // on a set-aside job (asOne).
    if (tooBigForAuto(job, gate)) { await setAside(job, gate.briefNumber); return null; }
    return gate;
  }

  /**
   * Why the Foreman thinks the ticket is big enough for a stack, when that sets this job aside at this gate: else null. Only the
   * job's first brief (a job switched to Auto at a later brief never is), before Auto has answered one, and not once asOne is set.
   */
  const tooBigForAuto = (job, gate) => {
    const why = typeof job.stackSuggested === 'string' ? job.stackSuggested.trim() : '';
    return why && gate?.briefNumber === 1 && (job.auto.lastBrief ?? null) === null && job.auto.asOne !== true ? why : null;
  };

  /**
   * Too big for Auto (Auto queue, Task 12): Auto switches itself off on the job and marks it (tooBig), under the Auto lock,
   * with one line and one notice (Task 13); the job takes no place, so the next ticket can start. No Approver, no gate answered.
   * Nothing is written or told when Auto went off, stopped or answered a brief meanwhile, or he switched it back on after a set-aside.
   * Marked as being stopped meanwhile, as a stop is, so the job is not also told "waiting" before its notice goes.
   */
  async function setAside(job, n) {
    stopping(job.slug, true);
    try { await writeAside(job, n); } finally { stopping(job.slug, false); }
  }
  async function writeAside(first, n) {
    // The pass read this job a while ago: read it again, as the other paths do. A brief he has answered or that moved on, Auto
    // switched off, the job closed or restarting, or a reply now running: nothing is written or told. The next pass looks again.
    const job = await look(first, n);
    if (!job || notNow(job)) return;
    const reason = tooBigForAuto(job, job.gate);
    if (!reason) return;
    const at = now().toISOString();
    let spent = 0;
    let wrote = false;
    await update(job.dir, (prev) => {
      if (prev?.on !== true || prev.stopped || prev.asOne === true || (prev.lastBrief ?? null) !== null) return null;
      wrote = true;
      spent = prev.spent ?? 0;
      return { ...prev, on: false, tooBig: { at, reason } };
    });
    if (!wrote) return;
    held.delete(job.dir); refused.delete(job.dir);
    try {
      await audit(job, 'set-aside', { why: reason, ...(spent > 0 ? { costUsd: spent } : {}) });
      await paidOff(job, spent);
    } finally {
      // Once the record says set aside, the person is told, the pages show it and its place is free, even when the line could not be written.
      notify({ level: 'needs', title: `Too big for Auto: ${job.title}`, body: 'The Foreman thinks this ticket is big enough for a stack.', slug: job.slug, key: `auto-too-big:${job.slug}` });
      changed();
      freed();
    }
  }

  /** The gate Auto may act on at this read: it waits, is not stale, has a brief's number, and is not answered; else null. */
  const gateOf = (job) => (job.gate && !job.gate.stale && job.gate.briefNumber !== null && !job.answered.includes(job.gate.briefNumber) && job.gate.briefNumber !== job.auto.lastBrief ? job.gate : null);
  const asks = (gate) => (gate?.questions ?? []).length > 0;
  /** Nothing moves this job: no step waits, it does not say it is blocked, and it does not say it is done. */
  const isIdle = (job) => !job.gate && job.needsYou !== true && job.stageState !== 'blocked' && job.stageState !== 'done';

  /** Refused only for now, under `key`: has it been so for ten minutes? The time starts with the first refusal under that key. */
  function refusedTooLong(dir, key) {
    const was = refused.get(dir);
    const since = was?.key === key ? was.since : now().getTime();
    refused.set(dir, { key, since });
    return now().getTime() - since >= STUCK_MS;
  }

  /**
   * What a Carry on is for: the job still needs it (still), why it comes, the stop when it is not sent (hit), and whether one at
   * this stage was already sent for it (spent): blocked, with nothing new since; nothing moving, whatever is new.
   */
  const needOf = {
    blocked: (job) => {
      const why = blockedWhy(job.blockedOn);
      return { key: 'carry-on:blocked', why, hit: stopFor(job, {}, null, { blockedOn: blockedOnLine(job.blockedOn) }), still: (j) => j.stageState === 'blocked' && !asks(gateOf(j)), spent: (c) => c.here > 0 };
    },
    // Before PR #1 (checksFirst): while the same step waits. The third red in the job stops; changes still not committed after a second Carry on at the same mark stop.
    red: (gate, failed, counts = true) => ({ key: 'carry-on:checks', why: CHECKS_WHY, failed, red: counts, hit: redStop(failed), still: (j) => gateOf(j)?.briefNumber === gate.briefNumber, spent: (c) => counts && c.red >= 2 }),
    dirty: (gate) => ({ key: 'carry-on:dirty', why: DIRTY_WHY, hit: { rule: 'blocked', reason: STILL_DIRTY }, still: (j) => gateOf(j)?.briefNumber === gate.briefNumber, spent: (c) => c.here > 1 }),
    idle: () => ({ key: 'carry-on:idle', why: IDLE_WHY, hit: { rule: 'blocked', reason: IDLE }, still: isIdle, spent: (c) => c.idle || c.here > 0, idle: true }),
  };

  /**
   * Send a job that stopped with nothing to ask Carry on, or stop. True when one went. Counted on the record (carry) before it
   * goes, under the job's Auto lock, so that a crash in between never sends one more; taken off again when it was refused.
   */
  async function carryOn(first, need) {
    // Read again, as the other paths do: anything that changed meanwhile is the next pass's.
    const [job] = await read(first.dir);
    if (!job || job.auto?.on !== true || job.auto.stopped || job.restarting || job.prOpen || notNow(job) || job.cutOff || job.resuming || !need.still(job)) return false; // resuming: a reply the last stop paused carries on first
    const stopHere = async (hit) => { refused.delete(job.dir); await stop(job, hit); return false; };
    const gate = gateOf(job);
    // He wrote to the job while this step waited, or the ticket is too big for Auto: as for any step.
    if (gate && await youWroteWhileWaiting(job)) return stopHere({ rule: 'blocked', reason: YOURS_NOW });
    if (gate && tooBigForAuto(job, gate)) { await setAside(job, gate.briefNumber); return false; }
    // Paused or stopped by him, a message of his that waits, or a stage past PR #1: nothing goes to it, and Auto stops as it did.
    if (typeof decide.carryOn !== 'function' || job.pausedByYou === true || job.waitingHeld === true || pastPr1(job.stage)) return stopHere(need.hit);
    // Questions that wait in a gate Auto can't answer (stale, or with no brief's number): the person can, so nothing goes over them.
    if (asks(job.gate) && !gate && (job.gate.briefNumber === null || (job.gate.stale && !job.answered.includes(job.gate.briefNumber) && job.gate.briefNumber !== job.auto.lastBrief))) return stopHere(need.hit);
    const lines = await state.auditFor(job.dir, Infinity);
    if (hisWordsLast(lines)) return stopHere({ rule: 'blocked', reason: HIS_LAST });
    // Counted afresh once he has decided a gate himself since the last one.
    const before = job.auto.carry ?? null;
    const counted = before && !decidedSinceCarryOn(lines) ? before : null;
    const total = counted?.total ?? 0;
    if (total >= CARRY_ON_LIMIT) return stopHere(CARRIED_TOO_OFTEN);
    let at = null;
    try { at = await mark(job); } catch (err) { console.error(`auto carry on (${job.slug}):`, err.message); }
    const sameStage = counted !== null && counted.stage === job.stage;
    // A mark that can't be read says nothing is new.
    const nothingNew = sameStage && (at === null || counted.mark === null || counted.mark === at);
    const here = { here: nothingNew ? counted.here : 0, idle: sameStage && counted.idle === true, red: counted?.red ?? 0 };
    if (need.spent(here)) return stopHere(need.hit);
    const red = here.red + (need.red === true ? 1 : 0);
    // failed: what the last red named, for the job's card ("Checks failed: …"), until its checks are green.
    const next = { total: total + 1, stage: job.stage ?? null, mark: at, here: here.here + 1, idle: here.idle || need.idle === true, ...(red ? { red } : {}), ...(Array.isArray(need.failed) ? { failed: need.failed } : {}) };
    let reserved = false;
    await update(job.dir, (prev) => {
      if (prev?.on !== true || prev.stopped) return null;
      reserved = true;
      return { ...prev, carry: next };
    });
    if (!reserved) return false;
    try {
      await decide.carryOn(job, carryOnText({ why: need.why, failed: need.failed ?? null }));
    } catch (err) {
      const went = (ls) => ls.filter((l) => l.action === 'send' && l.kind === CARRY_ON_KIND).length;
      // Something failed after the message itself had gone: it stays counted.
      if (went(await state.auditFor(job.dir, Infinity)) > went(lines)) { refused.delete(job.dir); throw err; }
      await update(job.dir, (prev) => (prev?.carry?.total === next.total && prev.carry.mark === next.mark ? { ...prev, carry: before } : null));
      if (MOVED_ON.has(codeOf(err))) { refused.delete(job.dir); return false; }
      if (!isNotNow(err)) console.error(`auto carry on (${job.slug}):`, err.message);
      if (refusedTooLong(job.dir, need.key)) return stopHere(need.hit);
      return false;
    }
    refused.delete(job.dir);
    await audit(job, 'carry-on', { why: need.why });
    return true;
  }

  /**
   * A reply cut off by a crash or a restart: resumed as the person's Resume does, once per cut-off (its id, on the record before it
   * goes). Refused, it is tried on each pass for ten minutes. Otherwise Auto stops and asks for Resume. Never one he paused himself.
   */
  async function resumeCutOff(job) {
    const hit = { rule: 'blocked', reason: CUT_OFF };
    const id = job.cutOffId ?? null;
    const before = { resumed: job.auto.resumed ?? null, cutOffs: job.auto.cutOffs ?? 0 };
    if (typeof decide.resume !== 'function' || id === null || before.resumed === id || job.pausedByYou === true || job.waitingHeld === true || pastPr1(job.stage)) return stop(job, hit);
    const inARow = before.cutOffs > 0 && !endedSince(await state.auditFor(job.dir, Infinity), before.resumed) ? before.cutOffs + 1 : 1;
    if (inARow >= CUT_OFF_LIMIT) return stop(job, { rule: 'loop', reason: CUT_OFF_AGAIN });
    let reserved = false;
    await update(job.dir, (prev) => {
      if (prev?.on !== true || prev.stopped) return null;
      reserved = true;
      return { ...prev, resumed: id, cutOffs: inARow };
    });
    if (!reserved) return null;
    try {
      await decide.resume(job);
    } catch (err) {
      await update(job.dir, (prev) => (prev?.resumed === id ? { ...prev, ...before } : null));
      if (MOVED_ON.has(codeOf(err)) || codeOf(err) === 'not-paused') { refused.delete(job.dir); return null; }
      if (!isNotNow(err)) console.error(`auto resume (${job.slug}):`, err.message);
      if (refusedTooLong(job.dir, `resume:${id}`)) { refused.delete(job.dir); return stop(job, hit); }
      return null;
    }
    refused.delete(job.dir);
    return null;
  }

  const stopFor = (job, rec, gate, { goesOn = false, blockedOn = null } = {}) => {
    const again = rec.step?.stage === job.stage ? rec.step.count : 0;
    return fixedStop({
      kind: 'job', level: job.level, suggestedLevel: job.suggestedLevel, stageState: job.stageState, goesOn: goesOn || asks(gate), blockedOn, statusCard: job.statusCard,
      step: gate ? { stage: job.stage, count: again + 1 } : null, failures: rec.failures ?? 0, problem: rec.problem ? String(rec.problem).replace(/\.$/, '') : null,
    });
  };

  /**
   * The job read again, for the answer the Approver gave about brief `n`: null when it no longer
   * stands (Auto is off, the record is stopped, no gate waits, the brief moved on or was answered).
   */
  async function look(job, n) {
    const [fresh] = await read(job.dir);
    if (!fresh || fresh.auto?.on !== true || fresh.auto.stopped || fresh.restarting) return null;
    const g = fresh.gate;
    if (!g || g.stale || g.briefNumber !== n) return null;
    if (fresh.answered.includes(n) || fresh.auto.lastBrief === n) return null;
    return fresh;
  }
  const notNow = (j) => Boolean(j.running || j.locked || j.paused);
  /**
   * Did the person say something to this job after the Approver was asked (a message of their own: a send that
   * is not Auto's, or, for a card, a message steered into the reply)? The Approver never saw it, so its answer is dropped.
   * All of the job's lines are read: the Foreman's reply to that message can write many while the Approver thinks.
   */
  async function youSpokeSince(job, askedAt, { steer = false } = {}) {
    const lines = await state.auditFor(job.dir, Infinity);
    return lines.some((l) => l.by !== 'auto' && (l.action === 'send' || (steer && l.action === 'steer')) && Date.parse(l.at) >= askedAt);
  }
  /**
   * Did the person send a message of their own (not Auto's, not one of Starbase's own sends; or steer one in) to this job after its
   * current brief was raised (the brief file's time) and after Auto was last switched on or carried on (`since`)?
   * All of the job's lines are read: the Foreman's reply to that message can write many. The rule is lib/auto.js wroteWhileWaiting.
   */
  async function youWroteWhileWaiting(job) {
    // His message waiting for the Foreman that can't go now counts as one he wrote (the job page's R8).
    if (job.waitingHeld === true) return true;
    return wroteWhileWaiting(await state.auditFor(job.dir, Infinity), { briefAt: job.briefAt, since: job.auto?.since });
  }
  /**
   * An answer that was dropped cost money. While Auto is still on (stopped, or the card or gate has gone)
   * it goes to spent, for the next line. With Auto off nothing will ever write spent, so the money gets
   * its own line at once.
   */
  async function settleDropped(job, cost) {
    if (!(cost > 0)) return;
    const [now] = await read(job.dir);
    if (now?.auto?.on === true) { await addSpent(job, cost); return; }
    await audit(job, 'cost', { why: 'The Approver answered after Auto was switched off.', costUsd: cost });
  }
  /** Auto went off before its answer could go: money left on the record (added after its off line was written) gets a line of its own. */
  async function settleIfOff(job) {
    let owed = 0;
    await update(job.dir, (prev) => {
      if (prev && prev.on !== true && prev.spent > 0) owed = prev.spent;
      return null;
    });
    if (!(owed > 0)) return;
    await audit(job, 'cost', { why: 'The Approver answered after Auto was switched off.', costUsd: owed });
    await paidOff(job, owed);
  }
  /**
   * The money `amount` is on a line now: it comes off spent (never below 0). Called only once that line is written, so a
   * failed write leaves the money in spent for the next line; anything added meanwhile stays.
   */
  const paidOff = (job, amount) => (amount > 0
    ? update(job.dir, (prev) => (prev ? { ...prev, spent: Math.max(0, Math.round(((prev.spent ?? 0) - amount) * 1e9) / 1e9) } : null))
    : null);
  const addSpent = (job, cost) => (cost > 0 ? update(job.dir, (prev) => (prev ? { ...prev, spent: (prev.spent ?? 0) + cost } : null)) : null);
  /**
   * The model for this job's next ask (lib/approver.js approverModelFor): by everything its Approver has spent, the costUsd on
   * all its Auto lines (autoCost) and the money on its record not on a line yet (spent). A failed read counts as nothing spent.
   */
  async function approverModel(job) {
    let lines = [];
    try { lines = await state.auditFor(job.dir, Infinity); } catch { lines = []; }
    const rec = job.auto?.spent;
    return approverModelFor(autoCost(lines) + (Number.isFinite(rec) && rec > 0 ? rec : 0));
  }
  /**
   * Which of the two larger asks this one may be, or 0: the one after the wait (late), or the retry at once of a question that
   * itself just failed (justFailed) with that one failure counted. Each once (retried), until an answer is sent or Auto stops.
   */
  const retryKind = ({ failures, retried, justFailed, late }) => (late && retried < RETRY_LATE ? RETRY_LATE
    : justFailed && failures === 1 && retried < RETRY_NOW ? RETRY_NOW : 0);
  /**
   * The model and the budget of an ask: for a retry (retryKind), Opus with the larger budget, whatever the job has spent, and
   * the record says it is used before it begins; else approverModel's, with the ordinary budget.
   */
  async function askWith(job, kind) {
    if (!kind) return { model: await approverModel(job) };
    await update(job.dir, (prev) => (prev ? { ...prev, retried: kind } : null));
    return { model: OPUS, budgetUsd: APPROVER_RETRY_BUDGET_USD };
  }
  /** What a finished ask cost. A run that timed out is charged the ceiling it was given, whatever partial cost it reported. */
  const costOf = (task, res) => (res?.ok === false && TIMED_OUT.test(res.problem ?? '') ? approverBudget(task) : Number.isFinite(res?.costUsd) ? res.costUsd : 0);
  /** What the next ask is told after a failed one (lib/approver.js approverPrompt's retry): Starbase's own words, never an id. */
  const retryWords = (res, checked) => (res?.ok ? checked?.retry ?? checked?.problem : res?.retry ?? res?.problem) ?? 'It ended with an error.';
  /** The model that answered, for the Auto line: its name, or nothing. */
  const modelLine = (model) => (approverModelName(model) ? { model: approverModelName(model) } : {});

  async function attend(first, firstGate) {
    const n = firstGate.briefNumber;
    // The Approver's first answer once it asked for a second look, and when that first ask began: it survives a failed second
    // ask, so the next try asks only the safer question again, and the dead end shows its words.
    let firstAnswer = null;
    let firstAt = null;
    // What was wrong with the last failed answer, told to the next ask; and the model of the answer that is sent.
    let retry = null;
    let answeredBy = null;
    // Left by a failed answer before the wait (or before a throw). A kept first answer only if nobody has written to the job
    // since that ask: an answer to it would be dropped each time (youSpokeSince).
    const before = unanswered.get(first.dir);
    if (before?.brief === n && before.since === first.auto.since && !(before.firstAnswer && (await youSpokeSince(first, before.firstAt)))) {
      ({ retry, firstAnswer, firstAt } = before);
    } else {
      unanswered.delete(first.dir); // all of it: what was wrong with a safer answer is nothing to tell a first ask
    }
    // One turn more than the limit: the failure at the limit writes its stop in this pass.
    for (let tries = 0; tries <= APPROVER_FAILURE_LIMIT; tries++) {
      // Everything is read again at each turn: the Approver can take minutes.
      const job = await look(first, n);
      if (!job) return;
      const gate = job.gate;
      const rec = job.auto;
      if (job.stageState === 'blocked' && !asks(gate)) return; // blocked since: the next pass's (Carry on)
      const hit = stopFor(job, rec, gate);
      if (hit) return stop(job, hit, hit.rule === 'approver' && firstAnswer ? { why: firstWords(firstAnswer) } : {});
      const route = fixedStop({ kind: 'gate', stage: job.stage, nextStage: gate.nextStage, prOpen: job.prOpen });
      if (route) return stop(job, route);
      if (notNow(job) || retryWaits(rec)) return; // retryAt: the second failure running, just now or before a restart
      // The person wrote to this job while this step waited: the step is theirs. Auto neither asks nor sends a kept answer
      // (whose cost, already in spent, goes on the stop line). A brief the Foreman raised after their message is Auto's.
      if (await youWroteWhileWaiting(job)) {
        held.delete(job.dir); refused.delete(job.dir);
        return stop(job, { rule: 'blocked', reason: YOURS_NOW });
      }

      let task;
      let answer;
      let askedAt;
      const kept = held.get(job.dir);
      // A kept answer is sent only if the person has said nothing since the Approver was asked (for one, before switching
      // Auto off and on again); otherwise it is dropped and the next pass asks afresh. Its cost is already counted.
      if (kept?.brief === n && (await youSpokeSince(job, kept.askedAt))) { held.delete(job.dir); refused.delete(job.dir); return; }
      if (kept?.brief === n) {
        ({ task, answer, askedAt } = kept);
        if (task.safer) { firstAnswer = task.safer; firstAt = askedAt; }
      } else {
        held.delete(job.dir);
        askedAt = firstAnswer ? firstAt : Date.now();
        task = taskFor(job, gate);
        // The Approver never judges a step it cannot see whole (C4, N14): a question or a decision it would be shown cut stops instead.
        const cut = approverCut(task);
        if (cut) return stop(job, { rule: 'blocked', reason: `this ${cut} is too long for the Approver to read, so it needs you.` });
        const roots = approverRoots({ featureDir: job.dir, worktrees: job.worktrees, specDirs: job.specDirs });
        // One ask, by the same rules for the first and the second: the answer, or 'dropped' or 'failed'.
        let retried = rec.retried ?? 0;
        const ask = async (t) => {
          const kind = retryKind({ failures: rec.failures ?? 0, retried, justFailed: retry !== null, late: Number.isFinite(Date.parse(rec.retryAt ?? '')) });
          const asked = { ...t, ...(await askWith(job, kind)), ...(retry ? { retry } : {}) };
          retried = Math.max(retried, kind);
          const res = await askApprover(asked, { roots, job });
          const cost = costOf(asked, res);
          const checked = res?.ok ? checkAnswer(t, res.answer) : null;
          // Immediately before anything is written or sent: is the answer still for something that waits?
          // And may the go still be sent, by the facts read now: PR #1 can open while the Approver thinks (the next pass finishes the job).
          const fresh = await look(job, n);
          if (!fresh || fixedStop({ kind: 'gate', stage: fresh.stage, nextStage: fresh.gate.nextStage, prOpen: fresh.prOpen })) { await settleDropped(job, cost); return 'dropped'; }
          // The person wrote to the job while the Approver was thinking: it never saw that. Dropped (its cost in spent); once the
          // Foreman's reply to them ends, the next pass leaves the step to them unless that reply raised a new brief.
          if (await youSpokeSince(job, askedAt)) { await settleDropped(job, cost); return 'dropped'; }
          if (!checked?.ok) {
            await update(job.dir, (prev) => {
              if (!prev) return null;
              const failures = (prev.failures ?? 0) + 1;
              // The last try before the limit waits: retryAt, on the record, so it holds over a restart.
              const later = failures === APPROVER_FAILURE_LIMIT - 1 ? { retryAt: new Date(now().getTime() + APPROVER_RETRY_WAIT_MS).toISOString() } : {};
              return { ...prev, failures, problem: res?.ok ? checked.problem : res?.problem ?? 'It ended with an error.', spent: (prev.spent ?? 0) + cost, ...later };
            });
            retry = retryWords(res, checked);
            unanswered.set(job.dir, { brief: n, since: job.auto.since, retry, firstAnswer, firstAt });
            return 'failed';
          }
          await addSpent(job, cost);
          retry = null;
          answeredBy = asked.model;
          return checked.answer;
        };
        if (!firstAnswer) {
          answer = await ask(task);
          if (answer === 'dropped') return;
          if (answer === 'failed') continue;
          // A stop, or a go the Approver itself calls high risk, is not acted on: it is asked once more, for the safer answer.
          if (askSafer(answer)) { firstAnswer = answer; firstAt = askedAt; }
        }
        // The second look (the task carries the first answer, so send writes it down as a risky call): its answer goes whatever
        // its risk. A failure is the Approver's, as for the first ask; the next try asks only this question again.
        if (firstAnswer) {
          task = { ...task, safer: firstAnswer };
          answer = await ask(task);
          if (answer === 'dropped') return;
          if (answer === 'failed') continue;
        }
        if (answeredBy) task = { ...task, model: answeredBy };
      }
      const sent = await send(job, gate, task, answer, askedAt);
      if (sent === 'failed') continue;
      return;
    }
  }

  function taskFor(job, gate) {
    const roots = approverRoots({ featureDir: job.dir, worktrees: job.worktrees, specDirs: job.specDirs });
    return {
      kind: 'gate',
      job: { title: job.title, slug: job.slug, level: job.level, ticketKey: job.ticketKey },
      stage: job.stage,
      brief: { number: gate.briefNumber, path: job.briefPath },
      paths: approverPaths({ featureDir: job.dir, artifacts: job.artifacts, roots }),
      questions: (gate.questions ?? []).map((q) => ({ id: q.id, text: q.text, recommendation: q.recommendation ?? null, options: (q.options ?? []).map((o) => ({ id: o.id, label: o.label })) })),
      // What the Foreman decided for the person and has not confirmed: the Approver sees each on one line, never sliced here:
      // one longer than the Approver is shown stops Auto (approverCut, N14) instead of being confirmed half read.
      decided: (gate.decided ?? []).filter((d) => !d.confirmed).map((d) => ({ id: oneLine(d.id ?? ''), decision: oneLine(d.decision), why: oneLine(d.reason) })),
      request: null,
    };
  }

  /**
   * The reply for one go: labelled lines, each of the Approver's strings on one line, then `decisions` (the go-ahead for
   * PR #1's Decisions Auto made block, lib/auto-log.js prDecisions, each line already one line), the mark last.
   * prOnly: a go on a brief at the PR #1 step (pr1StepGate) says what it is for, before the block, so it never reaches the PR.
   * notes: what Starbase reports with that go-ahead (readyForPr1), one line each, before the block.
   */
  function noteFor(task, answer, { notes = [], decisions = [], prOnly = false } = {}) {
    const lines = [`Why: ${oneLine(answer.why)}`];
    task.questions.forEach((q, i) => {
      const a = answer.answers.find((x) => x.id === String(q.id));
      if (a && oneLine(a.reason)) lines.push(`Reason for question ${i + 1}: ${oneLine(a.reason)}`);
    });
    if (prOnly) lines.push(PR1_ONLY_LINE);
    lines.push(...notes, ...decisions);
    lines.push(AUTO_MARK);
    return lines.join('\n');
  }

  /** Send the approval through the same path as a click. Returns 'sent', 'not-now', 'dropped' or 'failed'. */
  async function send(job, gate, task, answer, askedAt) {
    const n = gate.briefNumber;
    const answers = {};
    for (const a of answer.answers) answers[a.id] = { choice: a.choice ?? undefined, other: a.other === null ? undefined : oneLine(a.other) };
    const verdicts = {};
    // Confirmed only on a go (a stop never gets here), and only the ones the Approver was shown; never on a second look: its first
    // answer doubted the step, so the items stay open for the person (the reply says "Not confirmed yet").
    if (answer.decision === 'go' && !task.safer) for (const d of gate.decided ?? []) if (!d.confirmed) verdicts[d.id ?? d.decision] = { verdict: 'confirm' };
    // The second ask's answer (task.safer holds the first): a risky call, counted with the brief it answered. open: the decided
    // items it left unconfirmed, for the person.
    const open = task.safer ? (gate.decided ?? []).filter((d) => !d.confirmed).length : 0;
    const risky = task.safer ? { risky: true, first: firstWords(task.safer), ...(open ? { open } : {}) } : null;
    // The go-ahead that leads to PR #1 carries the job's risky calls (this one last) for the PR's description. Reading the
    // lines never holds the go-ahead up: if it fails, the go-ahead goes without the block.
    let decisions = [];
    if (gate.nextStage === 'pr1' || job.stage === 'pr1') {
      const extra = risky ? { stage: job.stage, asked: oneLine(gate.headline) || `Brief ${gate.briefNumber}`, why: oneLine(answer.why), ...risky } : null;
      try {
        decisions = prDecisions(await state.auditFor(job.dir, Infinity), { extra });
      } catch (err) {
        decisions = [];
        console.error(`auto decisions (${job.slug}): the go-ahead goes without Decisions Auto made:`, err?.message);
      }
    }
    const prOnly = pr1StepGate({ stage: job.stage, nextStage: gate.nextStage, prOpen: job.prOpen });
    const notes = pr1Notes.get(job.dir)?.brief === n ? pr1Notes.get(job.dir).notes : [];
    try {
      await decide.gate('approve', { slug: job.slug, briefNumber: n, answers, verdicts, note: noteFor(task, answer, { notes, decisions, prOnly }) }, { by: 'auto' });
    } catch (err) {
      if (MOVED_ON.has(codeOf(err))) { held.delete(job.dir); await settleIfOff(job); return 'dropped'; }
      if (isNotNow(err)) {
        // Kept for a later pass (no second ask, no second charge); after ten minutes of it Auto stops.
        held.set(job.dir, { brief: n, task, answer, askedAt });
        if (refusedTooLong(job.dir, `brief:${n}`)) {
          held.delete(job.dir); refused.delete(job.dir);
          const problem = oneLine(err?.message).replace(/\.$/, '') || 'the reply could not be sent';
          await stop(job, fixedStop({ kind: 'job', failures: APPROVER_FAILURE_LIMIT, problem }));
        }
        return 'not-now';
      }
      held.delete(job.dir);
      await update(job.dir, (prev) => (prev ? { ...prev, failures: (prev.failures ?? 0) + 1, problem: oneLine(err?.message) || 'The reply was refused.' } : null));
      return 'failed';
    }
    held.delete(job.dir); refused.delete(job.dir); unanswered.delete(job.dir);
    let spent = 0;
    await update(job.dir, (prev) => {
      if (!prev) return null;
      spent = prev.spent ?? 0;
      const count = prev.step?.stage === job.stage ? prev.step.count + 1 : 1;
      return { ...prev, lastBrief: gate.briefNumber, ...NOTHING_FAILED, cards: 0, refusals: 0, cardsBrief: gate.briefNumber, step: { stage: job.stage, count }, ...(risky ? { risky: riskyPlusOne(prev) } : {}) };
    });
    const labelOf = (q, id) => (q?.options ?? []).find((o) => String(o.id) === String(id))?.label ?? id;
    await audit(job, 'gate', {
      briefNumber: gate.briefNumber,
      asked: oneLine(gate.headline) || `Brief ${gate.briefNumber}`,
      chose: 'Approved',
      why: oneLine(answer.why),
      risk: answer.risk,
      answers: answer.answers.map((a) => {
        const q = task.questions.find((x) => String(x.id) === a.id);
        return { question: oneLine(q?.text ?? a.id), choice: oneLine(a.choice !== null ? labelOf(q, a.choice) : a.other), reason: oneLine(a.reason) };
      }),
      costUsd: spent,
      ...risky,
      ...modelLine(task.model),
    });
    await paidOff(job, spent);
    return 'sent';
  }


  // ---------- Cards: a worker's question or permission in the middle of a reply ----------

  /** The Approver's words as the worker is told them when Auto says no: one line, no copy of the mark. */
  const NO = (why) => `Auto said no: ${oneLine(why)}`;
  /** A card the Approver called high risk on both looks (an allow): Auto denies it. The worker's note, and the line's why. */
  const BOTH_HIGH_NOTE = 'Auto refused this: it looked high risk on both looks. Don\'t try the same thing another way. Carry on without it inside the job\'s folders, or leave it for after PR #1.';
  const BOTH_HIGH_WHY = 'High risk on both looks, so Auto denied it.';

  /**
   * A card has been raised (the driver's 'permission'; the runner sends only cards of a job whose Auto is on and not stopped).
   * An error on it, or an answer that could not be sent, is tried again on the same card each minute, for ten minutes (CARD_RETRY_MS,
   * STUCK_MS); an answer the Approver has given is kept for the next try (never asked, or paid for, twice), and the call is judged again.
   * Auto answers it, refuses it (refuseCard), or stops on it with a reason, and he is told Needs you (Task 13, fix round 1): while
   * Auto is on and not stopped, no card is left silently. A card left while the record is still on and not stopped, by a path
   * that wrote no stop, gets its stop here (CARD_THREW after a throw, else CARD_LEFT). Left without a stop on purpose ("quiet"):
   * the job is closing or restarting (auto-gone), and PR feedback and review round cards.
   * What a left card tells is decided once, here, from the record when Auto is done with it (follow-up K1): Auto off, gone or
   * restarting, nothing; Auto stopped by another card or a gate, leftWaiting(card), the runner's tellPermission, as on any job
   * (he answered that card, the stop clears, and this one would wait unannounced); stopped on this card, nothing more (its Needs
   * you told him); on and not stopped, a stop on it unless it is quiet. leftWaiting is called at most once.
   * Cards of one job are handled one at a time, in the order they came; a card is taken up once. Resolves when this card is done with.
   */
  function onPermission(card, { leftWaiting = () => {} } = {}) {
    if (!card?.id || cards.has(card.id)) return Promise.resolve();
    cards.set(card.id, true);
    // From when Auto took the card up: words the person writes while it waits make it theirs (N3).
    const takenAt = Date.now();
    const dir = card.featureDir;
    let told = false;
    const tell = () => { if (!told) { told = true; leftWaiting(card); } };
    let quiet = false;
    let failed = null; // the reason of the stop when the last try failed
    let last = false; // and no more tries
    const kept = {}; // the Approver's answer to this card, across its tries
    cardRuns.set(card.id, card.runId);
    const oneTry = async () => {
      quiet = false;
      failed = null;
      try {
        if (await attendCard(card, takenAt, () => { quiet = true; }, kept) === NOT_SENT) failed = CARD_NOT_SENT;
      } catch (err) {
        console.error(`auto card (${card.slug}):`, err.message);
        failed = CARD_THREW;
        last = err.last === true;
      }
    };
    const mine = (queues.get(dir) ?? Promise.resolve())
      .then(async () => {
        await oneTry();
        for (let waited = 0; failed && !last && waited < STUCK_MS && pendingCard(card.id); waited += CARD_RETRY_MS) {
          await retryWait(card.id, CARD_RETRY_MS);
          if (pendingCard(card.id)) await oneTry();
        }
      })
      .catch((err) => {
        console.error(`auto card (${card.slug}):`, err.message);
        failed = CARD_THREW;
      })
      .then(async () => {
        if (!cards.has(card.id) || !pendingCard(card.id)) return;
        // Done with, and it still waits: Auto has left it to the person (a stop, Auto gone, a card it never answers).
        cards.set(card.id, 'left');
        try { left(card); } catch (err) { console.error(`auto card (${card.slug}):`, err.message); }
        await whenLeft(card, failed ?? CARD_LEFT, { quiet, tell });
      })
      .catch((err) => console.error(`auto card (${card.slug}):`, err.message))
      .finally(() => { cardRuns.delete(card.id); if (queues.get(dir) === mine) queues.delete(dir); });
    queues.set(dir, mine);
    return mine;
  }

  /** A card Auto has left, by the record now (see onPermission): told as on any job, a stop on it, or nothing. */
  async function whenLeft(card, reason, { quiet, tell }) {
    const byRecord = (job) => {
      if (!job || job.auto?.on !== true || job.restarting) return 'silent'; // off, finished, set aside, closed or restarting
      if (job.auto.stopped) return job.auto.stopped.cardId === card.id ? 'silent' : 'tell'; // stopped on another card or a gate
      return quiet ? 'silent' : 'stop';
    };
    const [job] = await read(card.featureDir);
    const what = byRecord(job);
    if (what === 'tell') tell();
    if (what !== 'stop') return;
    if (await stop(job, { rule: 'blocked', reason }, { card: true, cardId: card.id })) return;
    // No stop was written: the record went off or stopped meanwhile. Decide again.
    const [now] = await read(card.featureDir);
    if (byRecord(now) === 'tell') tell();
  }

  /**
   * A card that has gone away is forgotten. reason: the driver's ('answered', 'run-ended', …, or 'cancelled': Claude Code took
   * it back while its reply goes on, so what was counted on it stays, askOne).
   */
  function cardGone(id, reason = null) {
    if (reason === 'cancelled' && cardRuns.has(id)) {
      cancelled.set(id, cardRuns.get(id));
      if (cancelled.size > 200) cancelled.delete(cancelled.keys().next().value);
    }
    cards.delete(id);
    wakes.get(id)?.();
  }
  /** Whether Auto has left this card to the person: it took it up, is done with it, and did not answer it. */
  function leftCard(id) { return cards.get(id) === 'left'; }
  /** Whether Auto is handling this card now: taken up, and not done with. Any other card that waits is the person's. */
  function handlingCard(id) { return cards.get(id) === true; }

  /** A card's wait (before the third ask, or its next try). It ends early when the card goes away, so the job's next card is not held up by it. */
  async function retryWait(id, ms = APPROVER_RETRY_WAIT_MS) {
    try { await Promise.race([wait(ms), new Promise((resolve) => { wakes.set(id, resolve); })]); } finally { wakes.delete(id); }
  }

  /**
   * A stop on the card: its own notification tells the person. When none was written (Auto went off or stopped meanwhile),
   * leave() is called; what that card tells is decided in onPermission's last step (whenLeft).
   */
  async function stopOnCard(job, hit, leave, opts = {}) {
    if (!(await stop(job, hit, { ...opts, card: true }))) leave();
  }

  // leave(): Auto is done with the card without answering it; onPermission's last step (whenLeft) decides what it tells.
  // hush(): it is left without a stop on purpose while Auto is on and not stopped (auto-gone while closing or restarting, or a
  // PR feedback or review round card), so no stop is written for it.
  // kept: what the tries of one card share, { asked, answer } once the Approver has answered. NOT_SENT: try again (onPermission).
  async function attendCard(card, takenAt = Date.now(), hush = () => {}, kept = {}) {
    const leave = () => {};
    const quietly = () => { hush(); };
    const waits = () => pendingCard(card.id);
    let unsent = false; // a refusal that could not be sent: the card is tried again
    if (!waits()) { cards.delete(card.id); return; } // gone while it queued: answered, or the reply ended
    let [job] = await read(card.featureDir);
    // Off, gone, restarting or stopped: Auto does not take the card up. A stopped Auto's card is told as on any job (whenLeft).
    if (!job || job.auto?.on !== true || job.auto.stopped || job.restarting) return leave();
    // Never answered: a card about Starbase's own checks, PR feedback, a review round (they come after PR #1, when the finish
    // that follows tells him). A status card also stops Auto.
    if (card.feedbackCard || card.roundCard) return quietly();
    if (card.statusCard) return stopOnCard(job, fixedStop({ kind: 'job', statusCard: true }), leave, { cardId: card.id });
    // The call as it is judged now: what the Approver is asked about it, or null once the card is done with here (refused, or a
    // stop on it). Judged again after the wait: the reply's other workers go on meanwhile, so the folders and facts can change.
    const judgeCard = async () => {
      const full = waits();
      if (!full) { cards.delete(card.id); return null; }
      // The fixed stop list decides first; so does a hard line (the hook refused a deny one before any card existed).
      let hit;
      let ctx = null;
      let why = null; // why Starbase asked (autoVerdict), for the Approver's facts (I10)
      // A call the hard lines refuse outright never comes as a card: the hook and the driver refuse it first, so the fixed
      // stops have no answer for it. Auto's own pass does not rest on those two: such a card is refused as its hard line.
      let outright = null;
      try {
        ctx = await cardCtx(card);
        if (!ctx) throw new Error('no folders for this card');
        const asked = { kind: 'card', toolName: full.toolName, input: full.input, hardLine: full.hardLine ? { decision: 'ask', ...full.hardLine } : null, blockedPath: full.blockedPath ?? null };
        hit = fixedStop(asked, ctx);
        if (!hit) outright = refusedOutright(asked, ctx);
        if (!hit) why = autoVerdict(asked, ctx)?.why ?? null;
      } catch (err) {
        // Refused on the card like a tool Auto can't judge; said here, so a broken job context is not silent (m3).
        console.warn(`auto card ctx (${card.slug}):`, err?.message);
        hit = { rule: 'tool', reason: AUTO_STOP_REASONS.tool };
      }
      // The hook stopped this call, in the folder it runs in (Round 3): it stays a stop, whatever is read here.
      if (!hit && full.hookStop?.rule) hit = { rule: full.hookStop.rule, reason: full.hookStop.reason || AUTO_STOP_REASONS[full.hookStop.rule] || AUTO_STOP_REASONS.tool };
      // A push is the one hard line the Approver may judge: the fixed stops already refuse any push but the job's own branch to its fork.
      // Only the plain push: a command that also holds a gh call (an early pull request would end Auto with unreviewed work) is not it.
      // The job's own branch names are taken out first (n3), so a branch like feature/gh-pages is not read as a gh call.
      // The test is lib/auto-rules.js's (plainPushCard), which its own gh pr create rule reads too, so the two cannot drift.
      const plainPush = plainPushCard(full.hardLine, full.input?.command, ctx?.branches);
      const hardLineHit = !hit && (Boolean(outright) || (Boolean(full.hardLine) && !plainPush));
      // A refused hard line's note and line come from REFUSE_REASONS by its id (refuseCard): no owner sentence is built for it (n1).
      if (hardLineHit) hit = { rule: 'blocked', reason: null };
      // A call Auto may never allow (a rule in REFUSED_RULES, or a hard line other than the plain push) is refused on its card,
      // and the job carries on (Auto queue, Task 5). Any other stop stays a stop.
      const refused = Boolean(hit) && (hardLineHit || REFUSED_RULES.includes(hit.rule));
      if (hit && !refused) { await stopOnCard(job, hit, leave, { cardId: card.id }); return null; }
      // The counts belong to one reply: they start from 0 when the last answered brief is not the one they were kept with. The cards
      // the Approver answered and those Auto refused itself are counted apart, each with its own limit (a loop).
      const lastAnswered = Math.max(0, ...(job.answered ?? []));
      const count = countsOf(job.auto, lastAnswered);
      const tooMany = refused ? count.refusals >= AUTO_REFUSALS_PER_REPLY && `Auto has refused ${AUTO_REFUSALS_PER_REPLY} cards`
        : count.cards >= AUTO_CARDS_PER_REPLY && `Auto has answered ${AUTO_CARDS_PER_REPLY} cards`;
      if (tooMany) {
        await stopOnCard(job, { rule: 'loop', reason: `${tooMany} in one reply, so it needs you.` }, leave, { cardId: card.id });
        return null;
      }
      // Before youSpokeSince on purpose: the call is one Auto may never allow, so his message does not make the card his to
      // answer here. To take such a card himself he switches Auto off (m1).
      if (refused) {
        // Refused only for how its command is written (a comment, brackets, a trailing &), where the same commands written
        // plainly would not be refused at this step: the card is refused all the same, and the crew is told to write it
        // plainly and run it again, not to leave it. The outside rule's stop says so itself (auto-rules.js bashVerdict);
        // for the other rules and for a hard line Auto refuses, the same test is asked here, where the step is known.
        let unread = false;
        if (ctx && !outright && hit.rule !== 'outside' && full.toolName === 'Bash') {
          try { unread = refusedAsWritten({ toolName: full.toolName, input: full.input }, ctx, job.stage ?? null); } catch { unread = false; } // the family's own words
        }
        if (await refuseCard(job, full, hit, { quietly, lastAnswered, hardLine: hardLineHit ? (outright ?? full.hardLine).line ?? '' : null, unread }) === NOT_SENT) unsent = true;
        return null;
      }

      // The person wrote to the job (a message, or one steered into the reply) since Auto took the card up, while it
      // queued behind another: it is theirs, and the Approver is not asked. A stop on the card, and he is told.
      if (await youSpokeSince(job, takenAt, { steer: true })) { await stopOnCard(job, { rule: 'blocked', reason: CARD_YOURS }, leave, { cardId: card.id }); return null; }
      const task = { ...cardTask(job, full), facts: cardFacts(ctx, why, full, plainPush) };
      // The Approver never judges a card it cannot see whole (C4): a command or a field it would be shown cut stops instead.
      const cut = approverCut(task);
      if (cut) { await stopOnCard(job, { rule: 'blocked', reason: `this ${cut} is too long for the Approver to read, so it needs you.` }, leave, { cardId: card.id }); return null; }
      return { full, task, lastAnswered, roots: approverRoots({ featureDir: job.dir, worktrees: job.worktrees, specDirs: job.specDirs }) };
    };
    // What was counted on another card that has gone (its reply was cut off, or he answered it) is not this one's.
    // One Claude Code took back in this same reply is neither: its count stays, and goes on with this card's (askOne).
    const other = job.auto.cardFailures;
    if (other && other.id !== card.id && !pendingCard(other.id) && !(cancelled.has(other.id) && cancelled.get(other.id) === card.runId)) await dropCardFailures(job);
    let at = await judgeCard();
    if (!at) return unsent ? NOT_SENT : undefined;
    // One ask, by the same rules for the first and the second: the answer, FAILED after a failure that is no dead end yet, or
    // null once the card is done with here. more: { safer } on a second look. asked: the task as it was last asked.
    const FAILED = Symbol('failed');
    let asked = null;
    let retry = null; // what was wrong with the last failed answer, told to the next ask
    let failures = job.auto.failures ?? 0; // the failed answers running, kept as askOne counts them
    let retried = job.auto.retried ?? 0; // which of the two larger asks were used (retryKind)
    let late = false; // the wait is over
    // The job read again while the card is still Auto's, or null when it is done with here: the card has gone, Auto is off,
    // stopped or restarting, or the person wrote to the job since Auto took the card up. Looked at after an ask (which can take
    // minutes; `cost` is what it cost) and after the wait to ask again.
    const stillAutos = async (cost) => {
      const [fresh] = await read(job.dir);
      if (!waits() || !fresh || fresh.auto?.on !== true || fresh.auto.stopped || fresh.restarting) {
        await settleDropped(job, cost);
        // Auto went off, stopped or is restarting meanwhile: no stop is written for it (whenLeft: stopped, it is told; else silent).
        if (waits()) leave();
        else if (fresh?.auto?.cardFailures?.id === card.id && !cancelled.has(card.id)) await dropCardFailures(fresh); // he answered it, or its reply ended
        return null;
      }
      // The person wrote to the job since Auto took the card up (while it waited, or while the Approver thought): the
      // Approver never saw that. The card is theirs: a stop on it, and he is told.
      if (await youSpokeSince(job, takenAt, { steer: true })) {
        await settleDropped(job, cost);
        await stopOnCard(job, { rule: 'blocked', reason: CARD_YOURS }, leave, { cardId: card.id });
        return null;
      }
      return fresh;
    };
    const askOne = async (more) => {
      asked = { ...at.task, ...more };
      const kind = retryKind({ failures, retried, justFailed: retry !== null, late });
      const sent = { ...asked, ...(await askWith(job, kind)), ...(retry ? { retry } : {}) };
      retried = Math.max(retried, kind);
      const res = await askApprover(sent, { roots: at.roots, job });
      const cost = costOf(sent, res);
      const checked = res?.ok ? checkAnswer(asked, res.answer) : null;
      if (!(await stillAutos(cost))) return null;
      if (!checked?.ok) {
        let count = 0;
        const problem = res?.ok ? checked.problem : res?.problem ?? 'It ended with an error.';
        // A paid failure that can't be written down would be asked, and paid for, again on every try: no more tries (onPermission).
        try { await update(job.dir, (prev) => {
          if (!prev) return null;
          count = (prev.failures ?? 0) + 1;
          // One of another card that is still on the record was kept (cancelled, above): the two go together.
          const onThis = prev.cardFailures ?? { count: 0, retried: job.auto.retried ?? 0 };
          return { ...prev, failures: count, problem, spent: (prev.spent ?? 0) + cost, cardFailures: { ...onThis, id: card.id, count: onThis.count + 1 } };
        }); } catch (err) { throw Object.assign(err, { last: true }); }
        failures = count;
        // The same sentence as for a gate (stopFor): the problem without its closing full stop. On a second look the dead end
        // shows what the Approver first said, as for a gate.
        const hitAgain = fixedStop({ kind: 'job', failures: count, problem: String(problem).replace(/\.$/, '') });
        retry = retryWords(res, checked);
        if (!hitAgain) return FAILED;
        await stopOnCard(job, hitAgain, leave, { cardId: card.id, ...(asked.safer ? { why: firstWords(asked.safer) } : {}) });
        return null;
      }
      await addSpent(job, cost);
      retry = null;
      asked.model = sent.model; // the model that answered, for the Auto line (answerCard)
      return checked.answer;
    };
    // A card has no later pass (the reply counts as running while it waits): a failure is asked again here, about the same card
    // (a second look keeps the first answer). At once after the first; when only one try is left before the limit, after the
    // wait, with everything looked at and the call judged again. The failure at the limit is the approver dead end, written by askOne.
    const ask = async (more = {}) => {
      for (let tries = 0; tries < APPROVER_FAILURE_LIMIT; tries++) {
        const got = await askOne(more);
        if (got !== FAILED) return got;
        if (failures < APPROVER_FAILURE_LIMIT - 1) continue;
        if (waits()) await retryWait(card.id); // gone while the failure was written: its end would not be heard
        const fresh = await stillAutos(0);
        if (!fresh) return null;
        job = fresh;
        at = await judgeCard();
        if (!at) return null;
        late = true;
      }
      return null; // still no dead end (the record could not count it): onPermission stops on the card
    };
    // Answered on an earlier try, which failed after it (the card is the same, and its call was judged again above).
    if (kept.answer) return (await answerCard(job, at.full, kept.asked, kept.answer, { quietly, lastAnswered: at.lastAnswered })) === NOT_SENT ? NOT_SENT : undefined;
    let answer = await ask();
    if (!answer) return unsent ? NOT_SENT : undefined;
    // A stop, or an allow (or a question's go) the Approver itself calls high risk, is not acted on: it is asked once more, for
    // the safer answer, which is sent (the task carries the first answer: answerCard writes the risky call); an allow it calls
    // high risk again is sent as a deny.
    if (askSafer(answer)) {
      answer = await ask({ safer: answer });
      if (!answer) return unsent ? NOT_SENT : undefined;
    }
    Object.assign(kept, { asked, answer });
    return (await answerCard(job, at.full, asked, answer, { quietly, lastAnswered: at.lastAnswered })) === NOT_SENT ? NOT_SENT : undefined;
  }
  /** The cards answered, and those refused, in the reply that followed the last answered brief. */
  const countsOf = (rec, lastAnswered) => ((rec?.cardsBrief ?? 0) === lastAnswered ? { cards: rec?.cards ?? 0, refusals: rec?.refusals ?? 0 } : { cards: 0, refusals: 0 });

  /**
   * Starbase's own facts for the Approver (I10): the job's folders, where the call runs, the job's branch and fork remote,
   * and why Starbase asked; for a plain push or the org-branch step, a sentence saying what it is and what was checked.
   */
  function cardFacts(ctx, why, full, plainPush) {
    if (!ctx) return null;
    const name = ctx.forkRemote || 'origin';
    let url = null;
    try { url = typeof ctx.remoteUrl === 'function' ? ctx.remoteUrl(name) : null; } catch { url = null; }
    const orgStep = typeof why === 'string' && why.startsWith('the workflow\'s org branch step');
    const note = plainPush
      ? `This is a push of the job's own branch to its fork: Starbase checked that the remote is the fork ${name}, not the org repository, and that the branch is the job's own.`
      : orgStep ? `This is the workflow's org branch step: it creates the job's branch on ${ctx.orgRepo}, the job's org repository; Starbase checked the repository, that the branch is the job's own, and that the commit is on ${ctx.orgRemote ?? 'the org remote'}/main.`
        : typeof why === 'string' && why.startsWith('a script of the installed workflow') ? 'This runs a script of the workflow skills the person installed on this computer, from a folder no job can change. The workflow tells the crew to run it, so running it is part of the job; judge the paths the command names. You cannot read the script from the job\'s folders, and that alone is no reason to say no.' : null;
    return {
      folders: [...(ctx.worktrees ?? []), ctx.featureDir, ...(ctx.specDirs ?? [])].filter(Boolean), cwd: ctx.cwd ?? null,
      branches: ctx.branches ?? [], fork: { name, url }, why: why ?? (plainPush ? 'a push is a hard line, so it is asked about before it runs' : null), note,
    };
  }

  /** What the Approver is asked about a card: the questions, or the request in words. */
  function cardTask(job, card) {
    const roots = approverRoots({ featureDir: job.dir, worktrees: job.worktrees, specDirs: job.specDirs });
    const base = {
      job: { title: job.title, slug: job.slug, level: job.level, ticketKey: job.ticketKey },
      stage: job.stage,
      brief: null,
      paths: approverPaths({ featureDir: job.dir, artifacts: job.artifacts, roots }),
    };
    if (card.kind === 'question') {
      const asked = Array.isArray(card.input?.questions) ? card.input.questions : [];
      return {
        ...base, kind: 'question', request: null, labels: asked.map((q) => (q?.options ?? []).map((o) => String(o?.label ?? ''))),
        questions: asked.map((q, i) => {
          const options = (q?.options ?? []).map((o, k) => ({ id: String(k), label: String(o?.label ?? '') }));
          const rec = options.find((o) => /\(recommended\)/i.test(o.label));
          return { id: String(i), text: String(q?.question ?? ''), recommendation: rec?.id ?? null, options };
        }),
      };
    }
    // A command is given whole, from the card's own input, not the card's trimmed preview (C4); so is a MultiEdit's, a
    // NotebookEdit's or an Agent's call (N15, callPreview), and the input as JSON for any tool whose preview is empty.
    // Another tool's preview says when it was cut. Whatever is longer than the Approver is shown stops Auto (approverCut).
    const command = card.toolName === 'Bash' && typeof card.input?.command === 'string' ? card.input.command : null;
    const call = command ?? callPreview(card.toolName, card.input);
    const shown = card.plain?.preview || card.plain?.detail || '';
    const whole = call ?? (shown ? null : JSON.stringify(card.input ?? {}, null, 2));
    return {
      ...base, kind: 'permission', questions: [],
      request: { tool: card.toolName, headline: card.plain?.headline ?? card.toolName, preview: whole ?? shown, cut: whole === null && card.plain?.previewCut != null },
    };
  }

  /**
   * A call Auto may never allow, refused on its card (Auto queue, Task 5): a deny with refuseNote, sent the way a click is, by
   * 'auto'; the Approver is never asked. One refuse line; the card counts toward AUTO_REFUSALS_PER_REPLY; failures stay as they
   * were; nobody is told. The answer is a deny on every path: a decision that fails leaves the card as answerCard does.
   */
  async function refuseCard(job, card, { rule, reason }, { quietly, lastAnswered, hardLine = null, unread = false }) {
    // The crew's reason, looked up (REFUSE_REASONS), never the owner's stop sentence; the refuse line's why is the same.
    let why = '';
    // For outside: which of its sentences hit (its key in OUTSIDE_REASONS), else the general row.
    const outside = rule === 'outside' ? Object.keys(OUTSIDE_REASONS).find((k) => OUTSIDE_REASONS[k] === reason) ?? null : null;
    // For tool: a program started where Auto cannot read it (a git setting, git bisect run, an environment variable) has its own row.
    const hidden = rule === 'tool' && reason === HIDDEN_PROGRAM_REASON;
    // unread: refused only for how the command is written, under any rule or as a hard line (attendCard): one row for all.
    try { why = refuseReason({ rule, outside, hardLine, hidden, unread }); } catch { why = ''; }
    let note = '';
    try { note = refuseNote(rule, why); } catch { note = ''; } // still a deny, with the driver's own words for one of Auto's
    try {
      await decide.permission(card.id, { decision: 'deny', note }, { by: 'auto' });
    } catch (err) {
      return cardNotSent(job, card, err, { quietly });
    }
    await update(job.dir, (prev) => {
      if (!prev) return null;
      const count = countsOf(prev, lastAnswered);
      return { ...prev, ...count, refusals: count.refusals + 1, cardsBrief: lastAnswered };
    });
    const asked = oneLine(card.plain?.headline ?? card.toolName);
    await audit(job, 'refuse', { rule, asked, chose: `Refused: ${asked}`, why });
    return null;
  }

  /**
   * Auto's decision on a card was refused at the driver. Auto-gone (Auto went off or stopped, or the job is closing or
   * restarting): nothing is written or told. Any other refusal while the card still waits: NOT_SENT, so it is tried again
   * (onPermission: for ten minutes, then a stop on it, and he is told).
   */
  async function cardNotSent(job, card, err, { quietly }) {
    const gone = codeOf(err) === 'auto-gone';
    if (!gone) console.error(`auto card (${job.slug}):`, err.message);
    await settleIfOff(job);
    if (!pendingCard(card.id)) return null;
    // Auto-gone: no stop (quiet even while the record is on, for a job being closed or restarted); stopped, whenLeft tells it.
    if (gone) quietly();
    return gone ? null : NOT_SENT;
  }

  /** Send the decision the way a click does, by 'auto': once, or no. Writes the Auto line and counts the card. */
  async function answerCard(job, card, task, answer, { quietly, lastAnswered }) {
    let decision;
    let note = '';
    let answers = null;
    let chose;
    let lines = null;
    let why = oneLine(answer.why);
    if (task.kind === 'question') {
      decision = 'allow';
      answers = {};
      lines = [];
      task.questions.forEach((q, i) => {
        const a = answer.answers.find((x) => x.id === q.id);
        const label = a.choice !== null ? task.labels[i][Number(a.choice)] ?? a.choice : oneLine(a.other);
        answers[q.text] = label;
        lines.push({ question: oneLine(q.text), choice: oneLine(label), reason: oneLine(a.reason) });
      });
      chose = lines.map((l) => l.choice).join('; ');
    } else if (answer.decision === 'allow' && task.safer && answer.risk === 'high') {
      // High risk on both looks: the safer option on a card is a deny, and the job carries on.
      decision = 'deny';
      note = BOTH_HIGH_NOTE;
      chose = 'Said no';
      why = BOTH_HIGH_WHY;
    } else if (answer.decision === 'allow') {
      decision = 'allow';
      chose = 'Allowed';
    } else {
      decision = 'deny';
      note = NO(answer.why);
      chose = 'Said no';
    }
    try {
      await decide.permission(card.id, { decision, note, answers }, { by: 'auto' });
    } catch (err) {
      // Refused (the card went away between the look and the decision, or Auto went off or stopped): nothing was sent.
      // The cost stays in spent, or, with Auto off, goes on a line of its own.
      return cardNotSent(job, card, err, { quietly });
    }
    // The second ask's answer (task.safer holds the first): a risky call, counted with the card.
    const risky = task.safer ? { risky: true, first: firstWords(task.safer) } : null;
    let spent = 0;
    await update(job.dir, (prev) => {
      if (!prev) return null;
      spent = prev.spent ?? 0;
      const count = countsOf(prev, lastAnswered);
      return { ...prev, ...NOTHING_FAILED, ...count, cards: count.cards + 1, cardsBrief: lastAnswered, ...(risky ? { risky: riskyPlusOne(prev) } : {}) };
    });
    await audit(job, task.kind === 'question' ? 'question' : 'permission', {
      asked: oneLine(task.kind === 'question' ? task.questions.map((q) => q.text).join(' / ') : card.plain?.headline ?? card.toolName),
      chose, why, risk: answer.risk, ...(lines ? { answers: lines } : {}), costUsd: spent, ...risky, ...modelLine(task.model),
    });
    await paidOff(job, spent);
  }

  /** Whether this job's go-ahead to PR #1 waits for its recording (as of the last pass). */
  function waitsForRecording(dir) { return waitingRecording.has(dir); }
  /** What a job's go-ahead to PR #1 waited for on the last pass: 'recording', 'checks' (running), 'checks-queued', or null. */
  function waitsFor(dir) { return waitingRecording.get(dir) ?? null; }

  return {
    pass, onPermission, cardGone, leftCard, handlingCard, waitsForRecording, waitsFor, stopWith: (job, hit) => stop(job, hit), redAt,
    // A failure that is Starbase's own on the job (the push gate threw): counted with the Approver's, three running stop Auto.
    failed: (job, err) => failedOnGate(job, err),
  };
}
