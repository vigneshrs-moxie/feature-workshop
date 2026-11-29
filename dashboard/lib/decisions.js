// A job's "Your decisions" log: every choice you made on it, newest first, read from its audit
// lines. Approvals, changes asked for and stops sent from a gate; permissions allowed or refused;
// level and option changes; the job's own permission setting; closing and reopening; nudges taken
// or dismissed. Plain messages, steers and anything the workshop did by itself are left out.
// Pure: no files, no clock. (decisions.md, below, is the one part that reads and writes files:
// writeDecisionsFile.)

import { execGit } from './git.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PRODUCT, stateDirFor } from './state.js';
import { writeFileAtomic } from './atomic-write.js';
import { inPlace } from './plain-read.js';
import { cleanTicketText } from './ticket-file.js';
import { AUTO_MARK } from './auto.js';
import { DECISIONS_HEADING, PR1_ONLY_LINE, RECORDING_LINE } from './auto-log.js';

const firstLine = (text, max = 160) => {
  const line = String(text ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const SEND = {
  approve: (e) => ({ kind: 'approve', text: Number.isInteger(e.gateBrief) ? `Approved brief ${e.gateBrief}` : 'Approved' }),
  changes: (e) => ({ kind: 'changes', text: `Sent back${Number.isInteger(e.gateBrief) ? ` brief ${e.gateBrief}` : ''} for changes`, note: firstLine(e.text) }),
  stop: () => ({ kind: 'stop', text: 'Stopped the job' }),
};

// A reply or permission answer that Auto sent for the person carries by: 'auto' and the mark.
const isAutoSent = (e) => e.by === 'auto' && (e.action === 'send' || e.action === 'permission');
// The mark comes off the end of what Auto sent, and nowhere else: anyone else's text is left as written.
const unmark = (s, e) => {
  const t = String(s ?? '');
  if (!isAutoSent(e)) return t;
  const end = t.trimEnd();
  return end.endsWith(AUTO_MARK) ? end.slice(0, -AUTO_MARK.length).trimEnd() : t;
};

/** One entry for an audit line that records a decision of yours, else null. */
export function decisionOf(e) {
  if (!e || typeof e !== 'object') return null;
  const at = e.at ?? null;
  let d = null;
  if (e.action === 'send' && SEND[e.kind]) d = SEND[e.kind](e);
  else if (e.action === 'permission') d = { kind: e.decision === 'deny' ? 'deny' : 'allow', text: `${e.decision === 'deny' ? 'Said no to' : 'Allowed'}: ${e.headline ?? e.tool ?? 'a step'}`, note: e.note ? firstLine(e.note) : undefined };
  else if (e.action === 'options') {
    const level = e.options?.level;
    d = Number.isInteger(level) && level !== e.was ? { kind: 'level', text: `Level ${Number.isInteger(e.was) ? `L${e.was} → ` : ''}L${level}${e.via === 'gate' ? ' (from a gate)' : ''}${e.overrode === 'auto' ? ' (you changed the automatic pick)' : ''}` } : { kind: 'options', text: 'Changed the job’s options' };
  } else if (e.action === 'auto-level') d = { kind: 'level', text: `Level ${Number.isInteger(e.was) ? `L${e.was} → ` : ''}L${e.level} (automatic${e.how === 'diff' ? ', after a build' : ''})` };
  else if (e.action === 'job-policy') d = { kind: 'policy', text: e.policy ? `Permissions set to ${e.policy}` : 'Permissions back to your global setting' };
  else if (e.action === 'close') d = { kind: 'close', text: e.as === 'dropped' ? 'Dropped the job' : 'Marked the job done', note: e.note ? firstLine(e.note) : undefined };
  else if (e.action === 'reopen') d = { kind: 'reopen', text: 'Reopened the job' };
  else if (e.action === 'nudge') d = { kind: 'nudge', text: `Said yes: ${firstLine(e.text, 100)}` };
  else if (e.action === 'nudge-dismissed') d = { kind: 'nudge', text: 'Dismissed a suggestion' };
  if (!d) return null;
  if (d.note) d.note = unmark(d.note, e);
  if (!d.note) delete d.note;
  if (isAutoSent(e)) d.text += ' (Auto)';
  return { at, ...d };
}

/** The log, newest first. */
export function decisionLog(audit = []) {
  return audit.map(decisionOf).filter(Boolean).sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
}

// ---------- decisions.md: the job's decision file (plan §8) ----------
// One plain file in the job folder, for engineers and agents: a table of the decisions made on the
// job (id, question, options, choice, who, when, why), the Foreman's own rows, and a "Not doing"
// list. The rows made from the audit are written again after every gate; the Foreman's rows and
// the "Not doing" list are kept as they are.

/**
 * What every decision id starts with: the job's ticket key ("ORBIT-479") when it has one, from
 * status.json's ticket.key, else from a slug that starts "orbit-<n>-"; otherwise the slug.
 */
export function decisionPrefix({ slug = '', ticketKey = null } = {}) {
  const key = String(ticketKey ?? '').trim();
  if (/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(key)) return key.toUpperCase();
  const m = /^orbit-(\d+)(?:-|$)/i.exec(String(slug));
  if (m) return `ORBIT-${Number(m[1])}`;
  return String(slug || 'job');
}

/** The k-th decision's id (k from 1, in audit order): "ORBIT-479.D3". */
export const decisionId = (prefix, k) => `${prefix}.D${k}`;

const GATE_KINDS = ['approve', 'changes', 'stop'];
const GATE_CHOICE = { approve: 'approve', changes: 'send back', stop: 'stop' };
const PERMISSION_CHOICE = { allow: 'allow', 'allow-run': 'allow for this reply', deny: 'say no' };
// The fixed sentences a gate reply's own words follow (lib/compose.js composeReply).
const GATE_ANCHOR = { approve: /^I approve\./, changes: /^Please make changes before moving on/, stop: /^Stop here\./ };
const HEAD_LINE = /^(My answers to |\d+\.\s.*\s→\s|Decided on my behalf|Not confirmed yet|Option change for the next step:|At these versions:)/;

const oneLine = (s, max = 200) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/**
 * The note typed on the gate card, read back out of the reply it was composed into ('' when none). auto: Auto sent the reply.
 * Then the mark comes off first, and the block for PR #1's description (from its heading on), the line about PR #1 only and the
 * one about the recording are left out, so the row holds Auto's why alone and never ends in a piece of the mark.
 */
export function gateNote(kind, text, { auto = false } = {}) {
  let lines = String(text ?? '').split('\n').map((l) => l.trim());
  if (auto) {
    const end = lines.findLastIndex(Boolean);
    if (end >= 0 && lines[end].endsWith(AUTO_MARK)) lines[end] = lines[end].slice(0, -AUTO_MARK.length).trim();
    const block = lines.indexOf(DECISIONS_HEADING);
    lines = (block >= 0 ? lines.slice(0, block) : lines).filter((l) => l !== PR1_ONLY_LINE && !l.startsWith(RECORDING_LINE));
  }
  const at = lines.findIndex((l) => GATE_ANCHOR[kind]?.test(l));
  // A reply you edited before sending: its first line of your own words.
  if (at < 0) return oneLine(lines.find((l) => l && !HEAD_LINE.test(l)) ?? '');
  const own = lines.slice(at + 1).filter((l) => l && !/^At these versions:/.test(l) && l !== '(describe the changes)');
  return oneLine(own.join(' '));
}

/** The answers in a gate reply ("My answers to brief 3:" then "1. question → b) choice"). */
export function gateAnswers(text) {
  const out = [];
  let inside = false;
  for (const l of String(text ?? '').split('\n').map((x) => x.trim())) {
    if (/^My answers to /.test(l)) { inside = true; continue; }
    if (!inside) continue;
    const m = /^\d+\.\s+(.+?)\s+→\s+(.+)$/.exec(l);
    if (!m) break;
    out.push({ question: m[1], choice: m[2].replace(/^[a-z0-9]{1,3}\)\s+/i, '') });
  }
  return out;
}

/** The decisions you changed in a gate reply ("Decided on my behalf, changed: ORBIT-9.D2: note"). */
export function gateChanges(text) {
  const out = [];
  for (const l of String(text ?? '').split('\n').map((x) => x.trim())) {
    const m = /^Decided on my behalf, changed:\s*(\S+?):\s+(.+)$/.exec(l);
    if (m) out.push({ id: m[1], note: m[2] });
  }
  return out;
}

/** Today's date (YYYY-MM-DD) where the person is, not in UTC. */
export function localDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const day = (at) => (typeof at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(at) ? at.slice(0, 10) : '');

function briefQuestion(e, briefs) {
  const n = Number.isInteger(e.gateBrief) && e.gateBrief > 0 ? e.gateBrief : null;
  if (!n) return 'The Foreman’s latest brief: go ahead?';
  const name = briefs?.[n];
  return `Brief ${n}${name ? ` (${name})` : ''}: go ahead?`;
}

/**
 * The decisions in a job's audit lines (oldest first), as rows for decisions.md, each with its id.
 * Gate decisions (approve, send back, stop) and the answers given with them; level changes;
 * questions answered; permissions allowed or refused with a reason. Anything else is left out.
 * person: the name in the "who" column. briefs: { [number]: short name } for the gate's question.
 * after: how many decisions come before these (a stack's sections are numbered on from the
 * parent's own: the first section row after five of the parent's is D6).
 */
export function decisionRows(audit = [], { prefix = 'job', person = 'You', briefs = {}, after = 0 } = {}) {
  const rows = [];
  let by = null; // the line being read, when Auto sent it
  const add = (e, r) => rows.push({ id: decisionId(prefix, after + rows.length + 1), who: by ? 'Auto' : person, when: day(e.at), options: '', ...r, why: unmark(r.why ?? '', e), ...(by ? { by } : {}) });
  for (const e of audit) {
    if (!e || typeof e !== 'object') continue;
    by = isAutoSent(e) ? 'auto' : null;
    if (e.action === 'send' && GATE_KINDS.includes(e.kind)) {
      for (const a of gateAnswers(e.text)) add(e, { kind: 'answer', question: a.question, choice: a.choice });
      for (const c of gateChanges(e.text)) add(e, { kind: 'answer', question: c.id, choice: c.note });
      add(e, { kind: e.kind === 'changes' ? 'send-back' : 'gate', question: briefQuestion(e, briefs), options: 'approve · send back · stop', choice: GATE_CHOICE[e.kind], why: gateNote(e.kind, e.text, { auto: Boolean(by) }) });
    } else if (e.action === 'options') {
      const level = e.options?.level;
      if (!Number.isInteger(level) || level === e.was) continue;
      const why = [Number.isInteger(e.was) ? `was L${e.was}` : '', e.overrode === 'auto' ? 'over the automatic pick' : '', e.via === 'gate' ? 'from a gate' : ''].filter(Boolean).join(', ');
      add(e, { kind: 'level', question: 'Level for this job', options: 'L0 · L1 · L2 · L3', choice: `L${level}`, why, ...(e.overrode === 'auto' ? { overrode: 'auto' } : {}) });
    } else if (e.action === 'permission') {
      const answers = e.answers && typeof e.answers === 'object' ? Object.entries(e.answers) : [];
      if (answers.length) for (const [q, label] of answers) add(e, { kind: 'answer', question: oneLine(q), choice: oneLine(label), why: oneLine(e.note) });
      else if (oneLine(e.note) && PERMISSION_CHOICE[e.decision]) add(e, { kind: 'permission', question: `Allow “${oneLine(e.headline ?? e.tool ?? 'a step', 120)}”?`, options: 'allow · allow for this reply · say no', choice: PERMISSION_CHOICE[e.decision], why: oneLine(e.note) });
    }
  }
  return rows;
}

export const DECISIONS_FILE = 'decisions.md';
const FOREMAN_MARK = /<!--\s*foreman\s*-->\s*$/i;
const NOT_DOING = /^##\s+Not doing\s*$/i;
const SECTION = /^##\s+Section:\s*(.+?)\s*$/;
const HEADER = ['| id | question | options | choice | who | when | why |', '|---|---|---|---|---|---|---|'];
const NOTE = '<!-- Written from the job’s record after every gate. Rows that end in a foreman mark, and the Not doing list, are kept as they are; the other rows are written again each time. -->';

// One table cell: on one line, pipes escaped, not too long.
const cell = (s) => oneLine(s).replace(/\|/g, '\\|');

/**
 * What a decisions.md keeps when it is written again: the Foreman's rows (lines ending in
 * <!-- foreman -->), each with the "## Section:" it sits under (null for the main table), and the
 * "## Not doing" list's lines, verbatim. A Foreman row written below "## Not doing" moves up to the
 * main table; the list itself ends at the next "## " heading.
 */
export function keptParts(text) {
  const foreman = [];
  let notDoing = null;
  let section = null;
  let inNot = false;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (NOT_DOING.test(line)) { inNot = true; notDoing ??= []; continue; }
    if (/^##\s/.test(line)) { inNot = false; section = SECTION.exec(line)?.[1] ?? null; continue; }
    if (inNot && !(line.startsWith('|') && FOREMAN_MARK.test(line))) { notDoing.push(line); continue; }
    if (FOREMAN_MARK.test(line)) foreman.push({ section: inNot ? null : section, line });
  }
  if (notDoing) {
    while (notDoing.length && !notDoing[0].trim()) notDoing.shift();
    while (notDoing.length && !notDoing.at(-1).trim()) notDoing.pop();
  }
  return { foreman, notDoing: notDoing ?? [] };
}

/**
 * The text of decisions.md (plan §8): a title, the table (the rows made from the audit, then the
 * Foreman's own rows), a "## Section: <name>" part for each section, and "## Not doing" at the end.
 * existing: the file as it is now; its Foreman rows and its Not doing list are kept verbatim.
 * Everything else in it is written again.
 * sections: a stack's sections in its plan's order (plan G27), [{ name, rows, notDoing }]: each
 * gets its heading with the decisions made on that section's job (rows, numbered on from the
 * parent's), then the Foreman's own rows under that heading; its Not doing lines join the one list
 * at the end. Sections the Foreman's rows name that aren't in the list follow, as before.
 */
export function render({ prefix = 'job', title = null, rows = [], existing = '', sections = [] } = {}) {
  const { foreman, notDoing } = keptParts(existing);
  const head = title && oneLine(title) !== prefix ? `# ${prefix} · ${oneLine(title, 120)}` : `# ${prefix}`;
  const out = [head, '', NOTE, '', ...HEADER];
  const line = (r) => `| ${[r.id, r.question, r.options, r.choice, r.who, r.when, r.why].map(cell).join(' | ')} |`;
  for (const r of rows) out.push(line(r));
  out.push(...foreman.filter((f) => f.section === null).map((f) => f.line));
  const named = sections.map((x) => x.name);
  const order = [...named, ...new Set(foreman.map((f) => f.section).filter((x) => x !== null && !named.includes(x)))];
  for (const name of order) {
    const sec = sections.find((x) => x.name === name);
    const own = foreman.filter((f) => f.section === name).map((f) => f.line);
    out.push('', `## Section: ${name}`);
    if (sec?.rows?.length || own.length) out.push(...(sec?.rows ?? []).map(line), ...own);
    else out.push('No decisions yet.');
  }
  const not = [...notDoing];
  for (const sec of sections) for (const l of sec.notDoing ?? []) if (l.trim() && !not.includes(l)) not.push(l);
  out.push('', '## Not doing', ...not, '');
  return out.join('\n');
}

// The name in the "who" column: git's user.name, else the login name. Asked once.
let personAsked = null;
export function personName() {
  personAsked ??= new Promise((resolve) => {
    const fallback = () => { try { return os.userInfo().username || 'You'; } catch { return 'You'; } };
    execGit(['config', '--get', 'user.name'], { timeout: 3000 }, (err, out) => resolve((!err && String(out).trim()) || fallback()));
  });
  return personAsked;
}

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; }
}

// The briefs' short names by number, from their file names (briefs/003-plan.md → { 3: 'plan' }).
export async function briefNames(dir) {
  const out = {};
  let names = [];
  try { names = await fs.readdir(path.join(dir, 'briefs')); } catch { return out; }
  for (const n of names.sort()) {
    const m = /^(\d+)-(.+)\.md$/.exec(n);
    if (m && !/(^|-)detail$/.test(m[2])) out[Number(m[1])] ??= m[2].replace(/[-_]+/g, ' ').trim();
  }
  return out;
}

const defaultAuditFile = () => path.join(stateDirFor(), 'audit.jsonl');
async function auditOf(jobDir, file) {
  let text = '';
  try { text = await fs.readFile(file, 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e?.featureDir === jobDir);
}

// Writes to one job's file go one after another.
const writing = new Map();

/**
 * Write the job's decisions.md again: the rows from its audit lines, plus what the file keeps (its
 * Foreman rows and Not doing list). Only into a job folder that exists, and never through a link or
 * over anything but a plain file. Written to a temp file and renamed over, and only when the text
 * changed. Returns { file, text, changed }, or null when there is no folder to write in.
 * audit: the job's audit lines, oldest first (read from auditFile, the dashboard's audit.jsonl,
 * when not given). slug, title, ticketKey: from the folder's name and status.json when not given.
 * person: the "who" (git's user.name when not given). auditFor(dir): another way to read a job
 * folder's audit lines (the runner's own, for a stack's sections).
 * A stack's parent (its folder has stack.json) also gathers each section's decisions under its
 * "## Section: <name>" heading, numbered on in the parent's ticket (ORBIT-512.D7), with one
 * "## Not doing" at the end (plan §8, G27).
 */
export function writeDecisionsFile(jobDir, opts = {}) {
  const after = writing.get(jobDir) ?? Promise.resolve();
  const mine = after.catch(() => {}).then(() => writeNow(jobDir, opts));
  writing.set(jobDir, mine);
  mine.finally(() => { if (writing.get(jobDir) === mine) writing.delete(jobDir); }).catch(() => {});
  return mine;
}

// A stack's parent (its folder holds the runner's stack.json, lib/stack.js): each section's own
// decisions, in the plan's order, from its job folder beside the parent's (<parent>--<section>).
// auditFor(dir): that folder's audit lines; null reads them from auditFile.
async function sectionParts(jobDir, { prefix, person, after, auditFor, auditFile }) {
  const stack = await readJson(path.join(jobDir, 'stack.json'));
  if (!stack || !Array.isArray(stack.sections)) return [];
  const out = [];
  let count = after;
  for (const sec of stack.sections) {
    if (typeof sec?.name !== 'string') continue;
    const slug = typeof sec.slug === 'string' && !/[\\/]/.test(sec.slug) && !sec.slug.startsWith('.') ? sec.slug : null;
    const dir = slug ? path.join(path.dirname(jobDir), slug) : null;
    let audit = [];
    let notDoing = [];
    if (dir) {
      audit = auditFor ? await auditFor(dir) : await auditOf(dir, auditFile);
      const own = await fs.readFile(path.join(dir, DECISIONS_FILE), 'utf8').catch(() => '');
      notDoing = keptParts(own).notDoing;
    }
    const rows = decisionRows(audit ?? [], { prefix, person, briefs: dir ? await briefNames(dir) : {}, after: count });
    count += rows.length;
    out.push({ name: sec.name, rows, notDoing });
  }
  return out;
}

async function writeNow(jobDir, { audit = null, auditFile = defaultAuditFile(), auditFor = null, slug = null, title = null, ticketKey = null, person = null } = {}) {
  const dirStat = await fs.lstat(jobDir).catch(() => null);
  if (!dirStat?.isDirectory()) return null;
  const file = path.join(jobDir, DECISIONS_FILE);
  const fileStat = await fs.lstat(file).catch(() => null);
  if (fileStat && !fileStat.isFile()) return null;
  const status = await readJson(path.join(jobDir, 'status.json'));
  const prefix = decisionPrefix({ slug: slug ?? path.basename(jobDir), ticketKey: ticketKey ?? status?.ticket?.key ?? null });
  const who = person ?? (await personName());
  const rows = decisionRows(audit ?? (auditFor ? await auditFor(jobDir) : await auditOf(jobDir, auditFile)), { prefix, person: who, briefs: await briefNames(jobDir) });
  const sections = await sectionParts(jobDir, { prefix, person: who, after: rows.length, auditFor, auditFile });
  const existing = fileStat ? await fs.readFile(file, 'utf8') : '';
  const text = render({ prefix, title: title ?? status?.title ?? null, rows, existing, sections });
  const parts = { prefix, rows, notDoing: keptParts(text).notDoing };
  if (text === existing) return { file, text, changed: false, ...parts };
  await writeFileAtomic(file, text, { mode: 0o600 });
  return { file, text, changed: true, ...parts };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayMonth = (iso) => {
  const m = /^\d{4}-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  return m && MONTHS[Number(m[1]) - 1] ? `${Number(m[2])} ${MONTHS[Number(m[1]) - 1]}` : '';
};
const ORBIT_KINDS = new Set(['answer', 'send-back']);
// The rows Copy decisions keeps: an answered question, a send back, a level changed over the automatic pick.
const orbitKept = (r) => ORBIT_KINDS.has(r.kind) || (r.kind === 'level' && r.overrode === 'auto');
// One kept row's line, as Copy decisions writes it, before its number and its mark.
const orbitLine = (r) => `${cleanTicketText(oneLine(r.question, 300))} ${r.kind === 'send-back' ? 'Sent back.' : cleanTicketText(oneLine(r.choice, 400))}`;

/**
 * The job's decisions as a plain list to paste into an Orbit comment ("Copy decisions"). Starbase
 * never sends it anywhere. rows: decisionRows' rows; only the product decisions are kept: an
 * answered question and a send-back with its reason. Go-aheads, stops, level changes and
 * permissions are left out (pushes, pull requests and installs are never rows). notDoing: the
 * "Not doing" lines. No names of people. No cut. Returns { text, count }.
 */
export function orbitCopy(rows = [], { ticket = null, title = null, today = '', notDoing = [] } = {}) {
  const kept = rows.filter(orbitKept);
  const head = [oneLine(ticket || title || 'Job', 120), 'decisions'].join(' ') + (dayMonth(today) ? `, ${dayMonth(today)}` : '');
  const not = notDoing.map((l) => cleanTicketText(String(l).trim().replace(/^[-*]\s+/, ''))).filter(Boolean);
  if (!kept.length && !not.length) return { text: `${head}\nNo product decisions recorded yet.`, count: 0 };
  const out = [head];
  kept.forEach((r, i) => {
    out.push(`${i + 1}. ${orbitLine(r)}${r.by === 'auto' ? ' (Auto)' : ''}`.replace(/\s+$/, ''));
    if (oneLine(r.why)) out.push(`   Why: ${cleanTicketText(oneLine(r.why, 400))}`);
  });
  if (not.length) out.push(`Not doing: ${not.join('; ')}`);
  return { text: out.join('\n'), count: kept.length };
}

/**
 * What Auto decided on the job that Copy decisions keeps, oldest first: for each of decisionRows'
 * rows Auto sent that orbitCopy keeps (an answered question, a send back), the line orbitCopy
 * writes for it, without its number and its (Auto) mark. Auto's go-aheads are left out, as
 * orbitCopy leaves them out, so this count is the count of lines Copy decisions marks (Auto).
 */
export function autoLines(rows = []) {
  return rows.filter((r) => r.by === 'auto' && orbitKept(r)).map((r) => orbitLine(r).replace(/\s+$/, ''));
}

// ---------- The repository copy (plan G21, G22, G27) ----------
// At the ship stage the job's decisions.md is copied into the repository's tracked docs/decisions/
// folder on the feature branch (docs/decisions/ORBIT-0479-feedback-api.md), and the folder's index,
// docs/decisions/README.md, is rebuilt beside it, so both ride PR #1. Only a job with a ticket gets
// a file there.

const KEY = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/;

// Lowercase words from a title, accents dropped, anything that isn't a letter or digit a gap.
const words = (s) => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/**
 * The file a job's decisions get in the repository: "ORBIT-0479-feedback-api.md". The ticket
 * key's number zero-padded to four digits (so the files sort), then a short slug from the ticket's
 * title: lowercase, words joined by "-", at most 6 words, the ticket's number not repeated. With no
 * title, the job's slug gives the words (orbit-479-feedback-api → feedback-api). No ticket (or a
 * key that isn't one, like "job"): null, since a job without a ticket isn't written into the repo.
 */
export function repoFileName({ ticketKey = null, title = null, slug = null } = {}) {
  const m = KEY.exec(String(ticketKey ?? '').trim());
  if (!m) return null;
  const prefix = m[1].toUpperCase();
  const n = Number(m[2]);
  if (!Number.isSafeInteger(n) || n < 1) return null;
  const p = prefix.toLowerCase();
  const isNumber = (w) => /^\d+$/.test(w) && Number(w) === n;
  const from = (text) => {
    const ws = words(text);
    const out = [];
    for (let i = 0; i < ws.length; i++) {
      if (ws[i] === p && isNumber(ws[i + 1] ?? '')) { i++; continue; } // "ORBIT-479", "orbit 479"
      if (isNumber(ws[i])) continue; // "#479"
      out.push(ws[i]);
    }
    return out;
  };
  let picked = from(title);
  if (!picked.length) picked = from(slug);
  const short = picked.slice(0, 6).join('-');
  return `${prefix}-${String(n).padStart(4, '0')}${short ? `-${short}` : ''}.md`;
}

// ---------- The index: docs/decisions/README.md ----------
// Rebuilt from the files each time one is written: a table of the ticket files (ticket, title,
// how many decisions, the newest "when"), sorted by ticket number, then the files under general/
// (decisions that span tickets) in a second table. No clock and no locale in it: the same files
// always give the same index, byte for byte, so two branches that rebuild it conflict only when
// their files really differ.

export const INDEX_FILE = 'README.md';
export const GENERAL_FOLDER = 'general';
const ROW_SPLIT = /(?<!\\)\|/;
const SEPARATOR = /^\|(\s*:?-{3,}:?\s*\|)+\s*$/;
const DATE = /\d{4}-\d{2}-\d{2}/;
const isIndexName = (name) => /^readme\.md$/i.test(name);

const cells = (line) => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(ROW_SPLIT).map((c) => c.trim());

/**
 * What the index says about one decision file. name: its path in the folder ("ORBIT-0479-x.md",
 * "general/0002-y.md"); text: its contents. The ticket comes from the name ("ORBIT-0479-…" is
 * ORBIT-479, "0001-…" is 0001), the title from the "# <ticket> · <title>" line (else the name's
 * words), the count from the decision tables' rows (every table but "## Not doing"), and the last
 * update from the newest date in a "when" column.
 * Returns { name, ticket, prefix, number, title, count, updated }.
 */
export function indexEntry(name, text) {
  const base = path.posix.basename(name).replace(/\.md$/i, '');
  let ticket = base;
  let prefix = '';
  let number = null;
  let rest = base;
  let m = /^([A-Za-z][A-Za-z0-9]*)-(\d+)(?:-(.*))?$/.exec(base);
  if (m) { prefix = m[1].toUpperCase(); number = Number(m[2]); ticket = `${prefix}-${number}`; rest = m[3] ?? ''; }
  else if ((m = /^(\d+)(?:-(.*))?$/.exec(base))) { number = Number(m[1]); ticket = m[1]; rest = m[2] ?? ''; }
  const lines = String(text ?? '').replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/);
  const head = lines.find((l) => /^#\s/.test(l))?.replace(/^#\s+/, '').trim() ?? '';
  const dot = head.indexOf(' · ');
  let title = dot >= 0 ? head.slice(dot + 3).trim() : head;
  if (!title || title.toUpperCase() === ticket.toUpperCase()) title = rest.replace(/-+/g, ' ').trim();
  let count = 0;
  let updated = '';
  let when = -1;
  let inNot = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^##\s/.test(line)) { inNot = NOT_DOING.test(line); continue; } // a stack's sections share the table's columns
    if (inNot || !line.startsWith('|') || SEPARATOR.test(line)) continue;
    if (SEPARATOR.test(lines[i + 1]?.trim() ?? '')) { when = cells(line).findIndex((c) => /^when$/i.test(c)); continue; }
    count++;
    const date = when >= 0 ? DATE.exec(cells(line)[when] ?? '')?.[0] : null;
    if (date && date > updated) updated = date;
  }
  return { name, ticket, prefix, number, title, count, updated };
}

// Ticket order: by key (ORBIT before others' keys), then number, then name; no number last.
const byTicket = (a, b) => (a.number === null) - (b.number === null) || (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0) || (a.number ?? 0) - (b.number ?? 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const link = (name) => name.split('/').map(encodeURIComponent).join('/');

function indexTable(entries, first) {
  const out = [`| ${first} | Title | Decisions | Last updated |`, '|---|---|---|---|'];
  for (const e of [...entries].sort(byTicket)) out.push(`| [${cell(e.ticket)}](${link(e.name)}) | ${cell(e.title) || '—'} | ${e.count} | ${e.updated || '—'} |`);
  return out;
}

/**
 * The index's text from the files: files [{ name, text }] in the folder itself, general
 * [{ name: 'general/…', text }] from its general/ folder.
 */
export function indexText({ files = [], general = [] } = {}) {
  const top = files.map((f) => indexEntry(f.name, f.text));
  const across = general.map((f) => indexEntry(f.name, f.text));
  const out = [
    '# Decisions',
    '',
    `One file per ticket (or per numbered record) with the decisions made while building it (id, question, options, choice, who, when, why) and what was left out on purpose, so engineers and agents can read later why the code is the way it is. Files that span tickets are under ${GENERAL_FOLDER}/. ${PRODUCT} rebuilds this table from the files: change a file, not the table.`,
    '',
  ];
  if (top.length) out.push(...indexTable(top, top.every((e) => e.prefix) ? 'Ticket' : 'Number'));
  else out.push('No decision files yet.');
  if (across.length) out.push('', '## Across tickets', '', ...indexTable(across, 'Number'));
  out.push('');
  return out.join('\n');
}

// The .md files in a folder that are plain files (no links, no index), with their text. root: a locked job's worktree, whose
// files are each opened with no link followed and never waited on (lib/plain-read.js inPlace); one that isn't plain is left out.
async function markdownFiles(dir, prefix = '', root = null) {
  let list = [];
  try { list = await fs.readdir(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const d of list) {
    if (!d.isFile() || !/\.md$/i.test(d.name) || d.name.startsWith('.') || isIndexName(d.name)) continue;
    let text = null;
    try { text = root ? inPlace(root, path.join(dir, d.name)) : await fs.readFile(path.join(dir, d.name), 'utf8'); } catch (err) { if (!root) throw err; }
    if (text !== null) out.push({ name: `${prefix}${d.name}`, text });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// Write a plain file by a temp file and a rename, only when the text changed; never through a link
// or over anything but a plain file. Returns { file, text, changed }.
async function writePlain(file, text, root = null) {
  if (root) {
    const now = inPlace(root, file);
    if (now === text) return { file, text, changed: false };
    inPlace(root, file, text);
    return { file, text, changed: true };
  }
  const st = await fs.lstat(file).catch(() => null);
  if (st && !st.isFile()) throw Object.assign(new Error(`${file} isn’t a plain file, so it was left alone.`), { plain: true });
  const now = st ? await fs.readFile(file, 'utf8') : null;
  if (now === text) return { file, text, changed: false };
  await writeFileAtomic(file, text, { mode: 0o644 });
  return { file, text, changed: true };
}

/**
 * Rebuild dir/README.md (dir is the decisions folder itself, like <repo>/docs/decisions) from every
 * dir/*.md and dir/general/*.md except README.md. Returns { file, text, changed }.
 */
export async function renderIndex(dir, { root = null } = {}) {
  const text = indexText({ files: await markdownFiles(dir, '', root), general: await markdownFiles(path.join(dir, GENERAL_FOLDER), `${GENERAL_FOLDER}/`, root) });
  return writePlain(path.join(dir, INDEX_FILE), text, root);
}

// ---------- Writing the copy into a worktree ----------

/** Where a job's decisions go in a repository, from its root. */
export const REPO_FOLDER = 'docs/decisions';
// G22: Orbit's .gitignore has "docs/" until Vignesh changes it; Starbase never changes it.
export const IGNORED_REASON = 'Orbit still ignores docs/decisions/. Its .gitignore needs `docs/*` and `!docs/decisions/` first.';

/**
 * decisions.md without the notes meant for agents: every HTML comment (the note under the title,
 * the foreman marks at the ends of rows) goes, and a line that held only a comment goes with it,
 * with the blank line it would leave doubled. Everything else, the "## Section:" parts and
 * "## Not doing" among it, stays exactly as it is.
 */
export function withoutAgentNotes(markdown) {
  const out = [];
  let inside = false;
  let dropped = false;
  for (const raw of String(markdown ?? '').split('\n')) {
    let line = '';
    let touched = inside;
    let rest = raw;
    while (rest) {
      if (inside) {
        const end = rest.indexOf('-->');
        if (end < 0) { rest = ''; break; }
        rest = rest.slice(end + 3);
        inside = false;
        continue;
      }
      const start = rest.indexOf('<!--');
      if (start < 0) { line += rest; break; }
      line += rest.slice(0, start);
      rest = rest.slice(start + 4);
      inside = true;
      touched = true;
    }
    if (touched) {
      const cr = raw.endsWith('\r') ? '\r' : '';
      line = line.replace(/[ \t\r]+$/, '');
      if (!line) { dropped = true; continue; }
      line += cr;
    }
    const blank = !line.trim();
    if (blank && dropped && (!out.length || !out.at(-1).trim())) continue;
    dropped = false;
    out.push(line);
  }
  return out.join('\n');
}

const git = (cwd, args) => new Promise((resolve) => {
  execGit(['-C', cwd, ...args], { timeout: 15_000, windowsHide: true }, (err, stdout, stderr) => {
    resolve({ code: err ? (Number.isInteger(err.code) ? err.code : -1) : 0, out: String(stdout ?? ''), err: String(stderr ?? '') });
  });
});

// The job's ticket: the one given ("ORBIT-479" or { key, title }), else status.json's ticket, else
// the key in a slug made from a ticket (orbit-479-…). The title: the ticket's, else the job's.
function ticketOf(ticket, status, slug) {
  const given = typeof ticket === 'string' ? { key: ticket } : ticket && typeof ticket === 'object' ? ticket : null;
  const fromStatus = status?.ticket && typeof status.ticket === 'object' ? status.ticket : null;
  const m = /^orbit-(\d+)(?:-|$)/i.exec(slug);
  const key = given?.key ?? fromStatus?.key ?? (m ? `ORBIT-${Number(m[1])}` : null);
  const title = given?.title ?? fromStatus?.title ?? status?.title ?? null;
  return { key: typeof key === 'string' ? key.trim() : null, title: typeof title === 'string' ? title : null };
}

const refuse = (code, reason) => ({ ok: false, code, reason });

/**
 * Copy a job's decisions.md into a worktree's docs/decisions/ folder and rebuild the folder's index
 * (plan G22, G27). The copy is the file as it is, without the notes meant for agents. It never
 * stages, commits or pushes: the Foreman commits the two files on the feature branch.
 * jobDir: the job's folder. worktree: the checkout of the feature branch. ticket: "ORBIT-479" or
 * { key, title }, read from the job's status.json when not given.
 * Returns { ok: true, file, index, paths: [the two, from the repository's root], changed:
 * { file, index } }, or { ok: false, code, reason } with the reason in plain words: no ticket,
 * no decisions.md, not a git checkout, the folder is ignored, or something in the way.
 */
export async function writeRepoCopy({ jobDir, worktree, ticket = null, locked = false } = {}) {
  if (!jobDir || !worktree) return refuse('missing', 'Say which job and which worktree.');
  // A locked job (Starbase writes it, before PR #1): the job folder's files and the worktree's are opened with no link followed
  // and never waited on (lib/plain-read.js inPlace), and the folders made are checked to be where they say.
  const ownText = (file) => { try { return inPlace(jobDir, file, null, { max: 4 * 1024 * 1024 }); } catch { return null; } };
  let status = null;
  if (locked) { try { status = JSON.parse(ownText(path.join(jobDir, 'status.json')) ?? 'null'); } catch { status = null; } } else status = await readJson(path.join(jobDir, 'status.json'));
  const t = ticketOf(ticket, status, path.basename(jobDir));
  const name = repoFileName({ ticketKey: t.key, title: t.title, slug: path.basename(jobDir) });
  if (!name) return refuse('no-ticket', 'This job has no ticket, so its decisions aren’t written into the repository: only a job for a ticket gets a file in docs/decisions/.');
  const src = path.join(jobDir, DECISIONS_FILE);
  const srcText = locked ? ownText(src) : null;
  const srcStat = locked ? null : await fs.lstat(src).catch(() => null);
  if (locked ? srcText === null : !srcStat?.isFile()) return refuse('no-file', 'This job has no decisions.md yet. It is written after the first gate.');
  const wtStat = await fs.stat(worktree).catch(() => null);
  if (!wtStat?.isDirectory()) return refuse('not-git', `${worktree} isn’t a folder, so there is nowhere to write the decisions.`);
  const top = await git(worktree, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0 || !top.out.trim()) return refuse('not-git', `${worktree} isn’t a git checkout, so there is nowhere to write the decisions.`);
  const root = path.resolve(top.out.trim());
  const rel = [`${REPO_FOLDER}/${name}`, `${REPO_FOLDER}/${INDEX_FILE}`];
  // Never through a link: docs/ and docs/decisions/ are real folders inside the checkout, or not there yet.
  const folders = [];
  for (const part of REPO_FOLDER.split('/')) folders.push(path.join(folders.at(-1) ?? root, part));
  for (const dir of folders) {
    const st = await fs.lstat(dir).catch(() => null);
    if (st && !st.isDirectory()) return refuse('in-the-way', `${dir} isn’t a plain folder, so nothing was written.`);
  }
  const ignored = await git(root, ['check-ignore', '--', ...rel]); // exit 0: one of them is ignored, 1: neither
  if (ignored.code === 0) return refuse('ignored', IGNORED_REASON);
  if (ignored.code !== 1) return refuse('git', `Git couldn’t say whether docs/decisions/ is ignored there: ${oneLine(ignored.err) || 'no reason given'}.`);
  const dir = folders.at(-1);
  for (const f of folders) await fs.mkdir(f).catch((err) => { if (err.code !== 'EEXIST') throw err; });
  if (locked) {
    const real = await fs.realpath(root).catch(() => null);
    if (!real || (await fs.realpath(dir).catch(() => null)) !== path.join(real, ...REPO_FOLDER.split('/'))) return refuse('in-the-way', `${dir} isn’t a plain folder, so nothing was written.`);
  }
  try {
    const file = await writePlain(path.join(dir, name), withoutAgentNotes(locked ? srcText : await fs.readFile(src, 'utf8')), locked ? root : null);
    const index = await renderIndex(dir, { root: locked ? root : null });
    return { ok: true, name, file: file.file, index: index.file, paths: rel, changed: { file: file.changed, index: index.changed } };
  } catch (err) {
    if (err?.plain) return refuse('in-the-way', err.message);
    throw err;
  }
}
