// Auto start by tag (Settings → Workflow → Auto start): a ticket assigned to you that carries the
// Orbit tag you wrote starts a job by itself, with Auto on, up to N jobs at a time (the setting's max).
//
// It can't loop, by construction:
//   - at most N working at a time: every open job whose Auto is on and not stopped holds a place,
//     whether the tag or the person switched it on; the next waits until one stops, finishes or is off;
//   - nothing starts while AUTO_CEILING (10) Auto jobs are unfinished (on, stopped or not);
//   - each ticket gets at most one job ever by itself: the memory file is written BEFORE the start, and a
//     ticket that was started is never tried again;
//   - a failed start is tried again by itself at most twice (START_TRIES, three tries in all), each at
//     least START_RETRY_MS (ten minutes) after the last, and only when the earlier try truly made nothing:
//     no job has or had the ticket, and no folder on this laptop is or may be its job (ticketsWithFolders; one
//     that can't be read counts). The person's own Start of the ticket and this one never both go: the
//     second to take it is refused (the runner's start). Every try is counted in the memory file before it begins, so a crash
//     mid-start counts too. After the third, or when something was made, it stays in Couldn't start until
//     Start on its row clears it. A failed start kept from before the tries were counted is never retried;
//   - a pass tries a ticket at most once: a failed one can't be picked again before its nextAt. So a
//     failed start asks for one more pass (the next ticket isn't held up) without ever spinning;
//   - nothing starts while the setting is off, the tag is empty, the Claude limit warning shows or
//     can't be read, Orbit can't be reached, or Orbit shows no tags to this token;
//   - a tag is matched against the row's tag names only, never its title, description or comments.
// The memory file is AUTO_START_FILE in Starbase's state folder: { started: [{ key, at, slug, tag, tries? }],
// failed: [{ key, at, reason, tries, nextAt }] }. tries: how many tries were made (on a started entry only
// while its start is not known to have ended: one cut off with none is never retried); nextAt: when the next one is due, or null (none). A file that can't be read
// starts nothing (the history is unknown).

import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './atomic-write.js';
import { isUnfinished, isWorking } from './auto.js';
import { canonicalKey, slugTicketKey } from './orbit.js';

export const AUTO_START_FILE = 'auto-start.json';
export const TAG_MAX = 60;
/** N, how many Auto jobs work at once: Settings → Workflow → Auto start, 1 to 10, 5 when missing. */
export const AUTO_MAX = Object.freeze({ min: 1, max: 10, default: 5 });
/** Nothing starts by itself while this many Auto jobs are unfinished (working or stopped), whatever N. */
export const AUTO_CEILING = 10;
/** The most tries a start gets by itself: the first and two more. */
export const START_TRIES = 3;
/** How long after a failed try the next one is due. */
export const START_RETRY_MS = 10 * 60_000;

const CLOSED = new Set(['closed', 'resolved']);

/** The setting as saved: { on: boolean, tag: string, max: number } (tag trimmed, at most 60 characters; max a whole number 1 to 10, else 5). */
export function normalizeAutoStart(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const max = Number.isInteger(r.max) && r.max >= AUTO_MAX.min && r.max <= AUTO_MAX.max ? r.max : AUTO_MAX.default;
  return { on: r.on === true, tag: typeof r.tag === 'string' ? r.tag.trim().slice(0, TAG_MAX) : '', max };
}

/** Whether a tag name of the row equals the tag, ignoring case and surrounding spaces. Never any other field. */
export function tagMatches(item, tag) {
  const want = String(tag ?? '').trim().toLowerCase();
  if (!want || !Array.isArray(item?.tags)) return false;
  return item.tags.some((t) => typeof t === 'string' && t.trim().toLowerCase() === want);
}

/**
 * The places taken, from the Auto records of the open jobs (the caller leaves closed jobs out). Pure.
 * working: Auto on and not stopped (lib/auto.js isWorking), whether the tag or the person switched it
 * on; each holds one of the N places. unfinished: Auto on, stopped or not (isUnfinished), against
 * AUTO_CEILING. A job finished (PR #1 open), set aside or switched off counts in neither.
 */
export function countAuto(records = []) {
  let working = 0;
  let unfinished = 0;
  for (const r of records) {
    if (isWorking(r)) working++;
    if (isUnfinished(r)) unfinished++;
  }
  return { working, unfinished };
}

/**
 * Why Auto start is paused, or null. Pure. Fails closed: when the Claude limit reading has an error
 * or has not arrived, it pauses ('limit-reading'), unless the person switched that reading off.
 *   reading  { enabled, error, checkedAt } from the plan usage
 */
export function pausedFor({ orbitError = null, limited = false, warnings = 0, reading = null } = {}) {
  if (orbitError) return 'orbit';
  if (limited || warnings > 0) return 'limit';
  if (reading && reading.enabled !== false && (reading.error || !reading.checkedAt)) return 'limit-reading';
  return null;
}

const tried = (memory, key) => (memory?.started ?? []).some((e) => e.key === key) || (memory?.failed ?? []).some((e) => e.key === key);

/** How many tries a failed start had; one that doesn't say (an old memory file) had them all. */
const triesOf = (e) => (Number.isInteger(e?.tries) && e.tries >= 1 ? e.tries : START_TRIES);
/** When a failed start is due again (ms), or null: never by itself. */
const retryAt = (e) => {
  const at = triesOf(e) < START_TRIES && typeof e?.nextAt === 'string' ? Date.parse(e.nextAt) : NaN;
  return Number.isNaN(at) ? null : at;
};

/** Auto start on with a tag, and the ticket assigned to you, open, with no open job, carrying the tag. `s` is normalized. */
const fits = (item, s) => s.on && Boolean(s.tag) && Array.isArray(item?.why) && item.why.includes('assigned')
  && !CLOSED.has(item.status) && !item.job && tagMatches(item, s.tag);

/** Whether a ticket's failed start is due again now (`now` in ms): it still fits, and every failed entry it has is due. */
function retriesNow(item, s, memory, now) {
  if (!fits(item, s) || (memory?.started ?? []).some((e) => e.key === item.key)) return false;
  const fails = (memory?.failed ?? []).filter((e) => e.key === item.key);
  return fails.length > 0 && fails.every((e) => { const at = retryAt(e); return at !== null && at <= now; });
}

/**
 * The entries' keys (a Set) that have, or may have, a folder in featuresDir, read once for all of them. A folder is a
 * ticket's when its status.json or options.json names it, or its name is the ticket's (or holds its number, when no record
 * names a ticket). One with a record that can't be read, and nothing else naming its ticket, may be any ticket's, unless
 * it is older than the entry's try (`at`, less START_RETRY_MS for how long a try can take). Fails closed: a features folder
 * that can't be listed, or a key that isn't one, counts as having one.
 */
export async function ticketsWithFolders({ featuresDir, entries }) {
  const out = new Set();
  if (!entries.length) return out;
  const wants = [];
  for (const { key, at } of entries) {
    const number = /^ORBIT-(\d+)$/.exec(String(key ?? ''))?.[1];
    if (number) wants.push({ key, token: new RegExp(`(?<!\\d)${number}(?!\\d)`), from: Date.parse(at) - START_RETRY_MS });
    else out.add(key);
  }
  try {
    for (const e of await fs.readdir(featuresDir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const dir = path.join(featuresDir, e.name);
      const named = [slugTicketKey(e.name)].filter(Boolean);
      let unread = false;
      for (const file of ['status.json', 'options.json']) {
        try {
          const k = canonicalKey(JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'))?.ticket?.key);
          if (k) named.push(k);
        } catch (err) { if (err?.code !== 'ENOENT') unread = true; }
      }
      // When it was made; not known: it may be from any try.
      const born = unread && !named.length ? (await fs.stat(dir)).birthtimeMs : 0;
      for (const w of wants) {
        if (named.includes(w.key) || (!named.length && (w.token.test(e.name) || (unread && !(born > 0 && born < w.from))))) out.add(w.key);
      }
    }
  } catch { for (const w of wants) out.add(w.key); }
  return out;
}

/**
 * Whether a ticket would start by itself when a place is free: Auto start on with a tag, the ticket
 * assigned to you, open, with no open job, carrying the tag, and not tried before (memory). Pure. The one
 * rule pickNext and the Auto queue's `next` share; pickNext also leaves out a ticket that had a job.
 */
export function startsByItself(item, setting, memory) {
  return fits(item, normalizeAutoStart(setting)) && !tried(memory, item.key);
}

/**
 * What to do next. Pure.
 *   items          the Inbox's items, in the Inbox's order
 *   setting        { on, tag, max }
 *   memory         { started, failed }
 *   ticketsWithJobs  Set of ticket keys that have or had a job (closed ones too)
 *   working        how many open Auto jobs hold a place now (countAuto), default 0
 *   unfinished     how many open Auto jobs are unfinished (countAuto), default 0
 *   paused         'limit' | 'limit-reading' | 'orbit' | null
 *   tagsShown      Orbit shows tags to this token (the view's tagsShown); anything but true counts as no
 *   now            the time, in ms: a failed start that is due again counts as a ticket to start, in its
 *                  place in the Inbox's order
 *   noRetry        Set of failed tickets that must not be tried again (something may have been made for
 *                  them); not given: none is tried again
 * Returns { start: item } or { wait: reason }.
 */
export function pickNext({ items = [], setting, memory, ticketsWithJobs = new Set(), working = 0, unfinished = 0, paused = null, tagsShown = false, now = Date.now(), noRetry = null } = {}) {
  const s = normalizeAutoStart(setting);
  if (!s.on) return { wait: 'off' };
  if (!s.tag) return { wait: 'no-tag' };
  if (paused === 'orbit') return { wait: 'paused-orbit' };
  if (paused === 'limit' || paused === 'limit-reading') return { wait: 'paused-limit' };
  if (tagsShown !== true) return { wait: 'no-tags-shown' };
  if (working >= s.max) return { wait: 'busy' };
  if (unfinished >= AUTO_CEILING) return { wait: 'ceiling' };
  const again = (i) => noRetry instanceof Set && !noRetry.has(i.key) && retriesNow(i, s, memory, now);
  const hit = items.find((i) => !ticketsWithJobs.has(i.key) && (startsByItself(i, s, memory) || again(i)));
  return hit ? { start: hit } : { wait: 'nothing' };
}

const emptyMemory = () => ({ started: [], failed: [] });
const listOf = (v) => (Array.isArray(v) ? v.filter((e) => e && typeof e.key === 'string') : []);
/** A failed entry as read: with no count of its tries (an old file) it had them all, and with no tries left it has no next one. */
const failedAsRead = (e) => ({ ...e, tries: triesOf(e), nextAt: retryAt(e) === null ? null : e.nextAt });

/**
 * The starter. Each pass tries at most one ticket, and after a start (good or failed) asks for one more
 * pass, so the places fill one after another in one go; runs never overlap (a run asked for
 * during another is folded into it).
 *   file       the memory file
 *   setting()  { on, tag, max }                       inbox()  the inbox view: { items, tagsShown }
 *   jobs(memory)  { ticketsWithJobs, working, unfinished, noRetry }: counted over every open job's Auto record
 *                 (countAuto), not only the ones this starter started; noRetry: pickNext's, over the memory's
 *                 failed tickets and the started ones with no slug   paused() 'limit' | 'orbit' | null
 *   start(item, tag)  starts the job, returns { slug }, throws in plain words when it can't. A throw with
 *                 code 'limited' (Claude's limit) or 'starting' (his own Start of it is going) is not a
 *                 failed start: the ticket stays as it was, and no try is used up
 *   wake()     called by a timer when a failed start is due again; it should come to run() (the default does)
 * It tells nobody (Auto queue, Task 13): a failed start's reason is kept (failedList) and shows in the Inbox's Auto tab.
 */
export class AutoStarter {
  constructor({ file, setting, inbox, jobs, paused, start, wake = null, now = () => new Date().toISOString(), write = writeFileAtomic, setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { file, setting, inbox, jobs, paused, start, now, write, setTimer, clearTimer });
    this.wake = wake ?? (() => { this.run().catch(() => {}); });
    this.timer = null; // wakes the starter when the next failed start is due
    this.noRetry = null; // the failed tickets that must not be tried again, as the last pass saw them; null before it
    this.dirty = false; // a started job's slug is in memory but not yet on disk
    this.memory = null; // null until read; { unreadable: true } when the file can't be trusted
    this.current = null;
    this.again = false;
    this.loading = null; // the memory's one read, while and after it runs
    this.hadJobs = null; // the ticket keys that have or had a job (closed ones too), as the last pass saw them; null before it
  }

  // One read, however many ask at once: the first call's promise is kept, so a late read can never
  // put an older memory over one a pass has already changed.
  #load() {
    if (this.memory) return Promise.resolve(this.memory);
    this.loading ??= (async () => {
      try {
        const raw = JSON.parse(await fs.readFile(this.file, 'utf8'));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
        this.memory = { started: listOf(raw.started), failed: listOf(raw.failed).map(failedAsRead) };
      } catch (err) {
        this.memory = err?.code === 'ENOENT' ? emptyMemory() : { unreadable: true };
      }
      return this.memory;
    })();
    return this.loading;
  }

  #save() { return this.write(this.file, `${JSON.stringify({ started: this.memory.started, failed: this.memory.failed }, null, 2)}\n`, { mode: 0o600 }); }

  /** The sentence a failed start gave, for the row (null when the ticket has none). Known after the first run. */
  failedReason(key) { return this.memory?.failed?.find?.((e) => e.key === key)?.reason ?? null; }

  /** When a failed start is tried again by itself (ISO), or null: it isn't, or no pass has looked yet. */
  failedRetryAt(key) {
    const e = this.memory?.failed?.find?.((x) => x.key === key);
    return e && retryAt(e) !== null && this.noRetry && !this.noRetry.has(key) && !this.hadJobs?.has(key) ? e.nextAt : null;
  }

  /** Every failed start, { key, reason, nextAt? } (nextAt: when it is tried again), for the Auto queue's Couldn't start (empty until the memory is read). */
  failedList() {
    if (!Array.isArray(this.memory?.failed)) return [];
    return this.memory.failed.map((e) => {
      const nextAt = this.failedRetryAt(e.key);
      return { key: e.key, reason: e.reason ?? null, ...(nextAt ? { nextAt } : {}) };
    });
  }

  /** Every ticket Auto started, { key }, so the queue's Next up leaves them out (empty until the memory is read). */
  startedList() { return Array.isArray(this.memory?.started) ? this.memory.started.map((e) => ({ key: e.key })) : []; }

  /** The ticket keys that have or had a job, closed ones too, as the last pass saw them; null before the first pass. */
  hadJobList() { return this.hadJobs ? [...this.hadJobs] : null; }

  /** Read the memory file now (once), so the queue knows what was started or failed before the first pass. */
  async load() { await this.#load(); this.#arm(); }

  /**
   * One timer for the next failed start that will be due. One already due and held back (paused, no place) has none: the
   * next Inbox read or freed place looks again, so nothing spins. Never longer than START_RETRY_MS, whatever the clock did.
   */
  #arm() {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    const now = Date.parse(this.now());
    const due = (this.memory?.failed ?? []).filter((e) => !this.noRetry?.has(e.key)).map(retryAt).filter((at) => at !== null && at > now);
    if (!due.length) return;
    this.timer = this.setTimer(() => { this.timer = null; this.wake(); }, Math.min(Math.min(...due) - now, START_RETRY_MS));
    this.timer?.unref?.();
  }

  /** Start on the row works as usual and clears a failed ticket. */
  async clearFailed(key) {
    const m = await this.#load();
    if (m.unreadable || !m.failed.some((e) => e.key === key)) return;
    m.failed = m.failed.filter((e) => e.key !== key);
    await this.#save();
  }

  /** The memory file can't be read, so nothing starts (the Inbox line says so). */
  memoryUnreadable() { return this.memory?.unreadable === true; }

  /** The slug of the job started last, or null. */
  lastStarted() { return this.memory?.started?.at?.(-1) ?? null; }

  async run() {
    if (this.current) { this.again = true; return this.current; }
    this.current = (async () => {
      try {
        do { this.again = false; await this.#once(); } while (this.again);
      } finally { this.current = null; this.#arm(); }
    })();
    return this.current;
  }

  async #once() {
    const memory = await this.#load();
    if (memory.unreadable) return { wait: 'nothing' };
    if (this.dirty) { try { await this.#save(); this.dirty = false; } catch { /* tried again next pass */ } }
    const setting = await this.setting();
    const view = this.inbox();
    const { ticketsWithJobs, working, unfinished, noRetry = null } = await this.jobs(memory);
    this.hadJobs = new Set(ticketsWithJobs);
    this.noRetry = noRetry instanceof Set ? new Set(noRetry) : null;
    // A crash mid-start left an entry with no slug and no job: show it as a failed start (tried again as one).
    const lost = memory.started.filter((e) => !e.slug && !ticketsWithJobs.has(e.key));
    if (lost.length) {
      memory.started = memory.started.filter((e) => !lost.includes(e));
      for (const e of lost) memory.failed.push(this.#failedEntry(e.key, 'Starbase stopped while it was starting this one.', e.tries, e.at));
      await this.#save();
    }
    const next = pickNext({ items: view.items, setting, memory, ticketsWithJobs, working, unfinished, paused: this.paused(), tagsShown: view.tagsShown, now: Date.parse(this.now()), noRetry: this.noRetry });
    if (!next.start) return next;
    const it = next.start;
    const tag = normalizeAutoStart(setting).tag;
    // A failed start tried again: its failed entry becomes this try's started one, in the same write.
    const before = memory.failed.filter((e) => e.key === it.key);
    const tries = Math.max(0, ...before.map(triesOf)) + 1;
    const entry = { key: it.key, at: this.now(), slug: null, tag, tries };
    memory.failed = memory.failed.filter((e) => e.key !== it.key);
    memory.started.push(entry);
    await this.#save(); // before the start: a crash can never start it twice
    try {
      const { slug } = await this.start(it, tag);
      entry.slug = slug ?? null;
      delete entry.tries;
    } catch (err) {
      memory.started = memory.started.filter((e) => e !== entry);
      const limited = err?.code === 'limited' || err?.extra?.code === 'limited';
      if (limited || err?.code === 'starting' || err?.extra?.code === 'starting') {
        memory.failed.push(...before);
        await this.#save(); // refused for now: not a failed start, the ticket stays as it was (untried, or due again)
        return { wait: limited ? 'paused-limit' : 'nothing' };
      }
      const reason = String(err?.message ?? err).replace(/\s+/g, ' ').trim().slice(0, 300) || 'It did not start.';
      memory.failed.push(this.#failedEntry(it.key, reason, tries));
      await this.#save(); // its reason shows on its row and in the Auto queue, and when it is tried again
      this.again = true; // the next ticket isn't held up (this one can't be picked again before its nextAt)
      return { failed: it };
    }
    try { await this.#save(); } catch { this.dirty = true; } // the job exists: kept as started, saved again next pass
    this.again = true; // a place may be free: look again
    return { started: it };
  }

  /**
   * A failed start's entry: due again in START_RETRY_MS from now while it has tries left (a count it can't read is none
   * left). at: when the try was (a crash's is when it began, not when Starbase noticed: ticketsWithFolders judges by it).
   */
  #failedEntry(key, reason, tries, at = this.now()) {
    const n = triesOf({ tries });
    return { key, at, reason, tries: n, nextAt: n < START_TRIES ? new Date(Date.parse(this.now()) + START_RETRY_MS).toISOString() : null };
  }
}
