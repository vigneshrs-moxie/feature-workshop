// Starbase's side of Portal Feedback (ORBIT-479): read the person's tickets with their own
// read-only token, and nothing else. Every request this file makes is a GET to /api/feedback/v1;
// there is no write path, and a test (orbit.test.js) greps dashboard/lib to keep it that way.
//
//   the token     setToken / clearToken: validated, kept in the OS credential store
//                 (lib/orbit-token.js), and wired into Claude Code's MCP settings for the Foreman
//                 as ${ORBIT_FEEDBACK_TOKEN} (never the token itself)
//   ticket keys   parseTicketKey / canonicalKey: ORBIT-479, orbit-479, orbit479, #479, 479
//   the client    orbitClient: the four v1 GETs, paging, 401 and 429
//   scrub         scrub / scrubDeep: hides tokens and keys (orbfb_, ghp_, sk-ant-, .env secrets)
//                 in every record that leaves: the /api/orbit answers and each audit line
//   the inbox     OrbitInbox: polls what's assigned to you, every minute while Auto start is on
//                 (a tagged ticket starts soon after it arrives), else every 3 minutes
//                 while a browser has the Inbox open, every 15 otherwise; keeps the last list
//
// Paths, the store, fetch and the clock are injectable, so tests never touch ~/.claude, the
// Keychain or a real Orbit.

import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PRODUCT } from './brand.js';
import { writeFileAtomic } from './atomic-write.js';

// ---------- Tokens ----------

export const TOKEN_PREFIX = 'orbfb_';
/** The prefix plus 32 random bytes in base64url (43 characters), as Orbit mints them. */
export const TOKEN_PATTERN = /^orbfb_[A-Za-z0-9_-]{43}$/;
/** The Claude Code MCP server name the Foreman reads tickets through, and the variable it reads the token from. */
export const MCP_NAME = 'orbit-feedback';
export const TOKEN_ENV = 'ORBIT_FEEDBACK_TOKEN';

export class OrbitError extends Error {
  /** kind: 'token' (bad or missing token), 'auth' (401), 'scope' (403), 'not-found', 'rate' (429), 'network', 'http', 'settings'. */
  constructor(message, { kind = 'http', status = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'OrbitError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/** The pasted token, trimmed, or an OrbitError saying what is wrong with it in plain words. */
export function checkToken(raw) {
  const token = typeof raw === 'string' ? raw.trim().replace(/^Bearer\s+/i, '') : '';
  if (!token) throw new OrbitError('Paste your Orbit token first.', { kind: 'token' });
  if (!token.startsWith(TOKEN_PREFIX)) throw new OrbitError('That is not an Orbit feedback token: it should start with orbfb_. Make one on Orbit’s API tokens page.', { kind: 'token' });
  if (!TOKEN_PATTERN.test(token)) throw new OrbitError('That token is the wrong length or has a stray character. Copy it again from Orbit, all of it.', { kind: 'token' });
  return token;
}

/**
 * Orbit's address as typed (https://orbit.example.com, with or without a trailing slash), or an
 * OrbitError. https only, except on this computer (http://127.0.0.1 or localhost, for a local Orbit).
 */
export function normalizeOrbitUrl(raw) {
  let u;
  try { u = new URL(String(raw ?? '').trim()); } catch { throw new OrbitError('Orbit’s address should look like https://orbit.example.com.', { kind: 'settings' }); }
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new OrbitError('Orbit’s address must start with https:// (http:// only for one on this computer).', { kind: 'settings' });
  if (u.username || u.password || u.search || u.hash) throw new OrbitError('Orbit’s address should be just the site, like https://orbit.example.com.', { kind: 'settings' });
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

/** The MCP entry the Foreman's Claude Code session reads tickets through. The token is a variable, never the value. */
export function mcpEntry(orbitUrl) {
  return { type: 'http', url: `${orbitUrl}/api/mcp/feedback`, headers: { Authorization: `Bearer \${${TOKEN_ENV}}` } };
}

async function readJsonFile(file) {
  let text;
  try { text = await fs.readFile(file, 'utf8'); } catch (err) { if (err.code === 'ENOENT') return { data: {}, mode: 0o600 }; throw err; }
  let data;
  try { data = text.trim() ? JSON.parse(text) : {}; } catch { throw new OrbitError(`${file} isn’t valid JSON, so it was left alone. Fix it, then save the token again.`, { kind: 'settings' }); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new OrbitError(`${file} isn’t a settings object, so it was left alone.`, { kind: 'settings' });
  const mode = (await fs.stat(file)).mode & 0o777;
  return { data, mode };
}

async function writeJsonFile(file, data, mode) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`, { mode });
}

/** Adds (or replaces) mcpServers['orbit-feedback'] in Claude Code's settings file, keeping everything else. */
export async function writeMcpEntry(settingsFile, orbitUrl) {
  const { data, mode } = await readJsonFile(settingsFile);
  const servers = data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers) ? data.mcpServers : {};
  data.mcpServers = { ...servers, [MCP_NAME]: mcpEntry(orbitUrl) };
  await writeJsonFile(settingsFile, data, mode);
}

/** Takes mcpServers['orbit-feedback'] out again (and mcpServers, if nothing else is left). True when it was there. */
export async function removeMcpEntry(settingsFile) {
  let read;
  try { read = await readJsonFile(settingsFile); } catch { return false; } // unreadable: not ours to touch
  const { data, mode } = read;
  if (!data.mcpServers || typeof data.mcpServers !== 'object' || !(MCP_NAME in data.mcpServers)) return false;
  const { [MCP_NAME]: _gone, ...rest } = data.mcpServers;
  if (Object.keys(rest).length) data.mcpServers = rest; else delete data.mcpServers;
  await writeJsonFile(settingsFile, data, mode);
  return true;
}

/**
 * Saves a pasted token: checks it, keeps it in `store` (lib/orbit-token.js), and writes the
 * Foreman's MCP entry for `orbitUrl` into `claudeSettingsFile`. Returns { store: kind }.
 */
export async function setToken(raw, { store, claudeSettingsFile, orbitUrl }) {
  const token = checkToken(raw);
  const url = normalizeOrbitUrl(orbitUrl);
  await store.set(token);
  await writeMcpEntry(claudeSettingsFile, url);
  rememberSecret(token);
  return { store: store.kind };
}

/** Forgets the token: out of the store, and the MCP entry out of Claude Code's settings. */
export async function clearToken({ store, claudeSettingsFile }) {
  await store.clear();
  const removed = await removeMcpEntry(claudeSettingsFile);
  return { removed };
}

/** The variable a Foreman session needs for the MCP entry: { ORBIT_FEEDBACK_TOKEN } when a token is saved, else {}. */
export async function sessionEnv(store) {
  const token = await store.get().catch(() => null);
  return token ? { [TOKEN_ENV]: token } : {};
}

// ---------- Ticket keys ----------

/** The number in ORBIT-123, orbit-123, orbit123, #123 or 123 (Orbit's own lenient rule), else null. */
export function parseTicketKey(raw) {
  const m = /^(?:orbit-?)?#?(\d{1,9})$/i.exec(String(raw ?? '').trim());
  return m ? Number(m[1]) : null;
}

export const ticketKey = (n) => `ORBIT-${n}`;

/** ORBIT-123 for any lenient form, else null. */
export function canonicalKey(raw) {
  const n = parseTicketKey(raw);
  return n === null ? null : ticketKey(n);
}

// ---------- Scrub: no token or key in any record ----------

// Tokens saved while the dashboard runs: scrub() hides them by value as well as by shape.
const knownSecrets = new Set();
export function rememberSecret(value) { if (typeof value === 'string' && value.length >= 12) knownSecrets.add(value); }
export const rememberedSecrets = () => [...knownSecrets];

export const HIDDEN = '[hidden]';
/** Secrets by their shape (plan §5 T7): Orbit, GitHub and Anthropic tokens, and the well-known key shapes below. Each is replaced whole. */
export const SECRET_PATTERNS = [
  { name: 'Orbit token', re: /orbfb_[A-Za-z0-9_-]{16,}/g }, // a real one is orbfb_ + 43; shorter pieces are hidden too
  { name: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g },
  { name: 'Anthropic key', re: /sk-ant-[A-Za-z0-9_-]{10,}/g },
  // Well-known key shapes a command line can carry (a crew member's last command goes up to the website).
  { name: 'AWS key', re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { name: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'Stripe key', re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/g },
  // sk-…, sk-proj-…: key length, with a digit in its first 200 characters (not a word like sk-learn-…).
  // The digit is looked for 200 characters at most, so a long run (sk-sk-sk-…) stays quick.
  { name: 'OpenAI key', re: /\bsk-(?!ant-)(?=[A-Za-z0-9_-]{0,200}\d)[A-Za-z0-9_-]{20,}/g },
  // The header, its body (base64, spaces, and \n as JSON or a shell writes it) and the end line when there.
  { name: 'Private key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[A-Za-z0-9+/=\s]|\\[nr])*(?:-----END [A-Z0-9 ]*PRIVATE KEY-----)?/g },
  // A JWT: three base64url parts, the first starting eyJ. Its first part (the header) is read
  // 500 characters at most (a header is far shorter), so a long run (-eyJ-eyJ…) stays quick.
  // Replaced after SECRET_PLACES (afterPlaces): a password in front of one inside an address
  // (https://me:pw-eyJ…@host) is then hidden whole by the address rule, not left showing.
  { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{5,500}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, afterPlaces: true },
];
// Secrets by where they sit on a command line: group 1 (the flag, header or address before it) is
// kept and the value becomes [hidden]. A value already hidden ([…]) is left as it is. No value
// takes a quote or a backslash unpaired, so a JSON line stays valid: a quoted value is a pair of
// \" inside a JSON string, or a pair of plain quotes with no JSON punctuation between them.
const QUOTED_OR_BARE = String.raw`(\\"[^"\\\n]*\\"|"[^"\\\n,:{}]*"|'[^'\n]*'|(?!\[)[^\s"'\\]+)`;
const SECRET_PLACES = [
  // Authorization: Bearer …, Basic …, token … (any scheme word), and a bare Bearer value with a digit in it.
  new RegExp(String.raw`(\bAuthorization:\s*(?:(?:Bearer|Basic|token|Digest)\s+)?)(?!\[|(?:Bearer|Basic|token|Digest)\b)([^\s"'\\]+)`, 'gi'),
  /(\bBearer\s+)(?!\[)(?=[A-Za-z0-9._~+/=-]*\d)([A-Za-z0-9._~+/=-]{8,})/g,
  // curl -u user:pass, --user user:pass, --user=, --user= and --user = alike (a name alone, which
  // curl asks the password for, is left).
  /((?:^|[\s"'])(?:-u\s*|--user(?:\s*=\s*|\s+)))(?!\[)([^\s"'\\:]+:[^\s"'\\]+)/g,
  // A name and password inside an address, any scheme: scheme://[hidden]@host. The kept part is the
  // whole run of scheme characters before ://, from where none is before it (-https://, 1.https:// too),
  // so a long run (a-a-a-…) is read once.
  /((?<![A-Za-z0-9+.-])[A-Za-z0-9+.-]+:\/\/)(?!\[)([^\s/@"'\\:]+:[^\s/@"'\\]*)(?=@)/g,
  // --password SECRET, --password=SECRET, and --passwd, --token, --api-key, --secret, --client-secret alike (never a next flag).
  new RegExp(String.raw`((?:^|[\s"'])--(?:password|passwd|token|api[-_]?key|secret|client[-_]secret)(?:=|\s+))(?!-)${QUOTED_OR_BARE}`, 'gi'),
  // mysql -pSECRET: the attached form, only on a mysql-family command (psql -p 5432, ssh -p 22 and mkdir -p are ports and flags).
  /(\b(?:mysql|mysqldump|mysqladmin|mysqlimport|mysqlshow|mariadb|mariadb-dump)\b[^\n|;&]{0,300}?\s-p)(?!\[)([^\s"'\\]+)/g,
];
// NAME=value where NAME reads like a .env secret (…_TOKEN, …SECRET…, …PASSWORD, …_KEY, DATABASE_URL…):
// the value is hidden, the name kept. The value may be quoted, also inside a JSON string (\").
// The secret-like word is looked for once (a lookahead) and the name taken whole after it, so a long
// name (_KEY_KEY_KEY…) is read once, not again from every word in it.
const ENV_SECRET = /((?:^|[^A-Za-z0-9_])(?=[A-Za-z0-9_]*?(?:TOKEN|SECRET|PASSWORD|PASSWD|PWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|_KEY|DATABASE_URL|DSN|CONNECTION_STRING|CREDENTIALS?))[A-Za-z0-9_]+\s*=\s*)(\\?"[^"\\\n]*\\?"|'[^'\n]*'|[^\s"'\\,;}[]+)/gi; // a value already hidden ([…]) is left as it is

/**
 * The text with every secret replaced by [Orbit token hidden] and the like: the token shapes in
 * SECRET_PATTERNS, the values of .env-style secrets (API_KEY=…), every token saved while the
 * dashboard runs, and any `secrets` passed in (say, the values of a job's .env.local). Safe on a
 * JSON line: what it puts in has no quotes or backslashes.
 */
export function scrub(text, { secrets = [] } = {}) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const { name, re, afterPlaces } of SECRET_PATTERNS) if (!afterPlaces) out = out.replace(re, `[${name} hidden]`);
  for (const value of [...knownSecrets, ...secrets]) {
    if (typeof value === 'string' && value.length >= 8 && out.includes(value)) out = out.split(value).join(HIDDEN);
  }
  out = out.replace(ENV_SECRET, (_m, name) => `${name}${HIDDEN}`);
  for (const re of SECRET_PLACES) out = out.replace(re, (_m, before) => `${before}${HIDDEN}`);
  for (const { name, re, afterPlaces } of SECRET_PATTERNS) if (afterPlaces) out = out.replace(re, `[${name} hidden]`);
  return out;
}

/** scrub() on every string in a value (objects and arrays copied, keys kept). */
export function scrubDeep(value, opts) {
  if (typeof value === 'string') return scrub(value, opts);
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, opts));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubDeep(v, opts)]));
  return value;
}

// ---------- The client: four GETs, nothing else ----------

export const API_BASE = '/api/feedback/v1';
/** Orbit's page size for the tickets list. */
export const PAGE_SIZE = 50;
const MAX_PAGES = 20; // 1000 tickets: more than any inbox; the list says when it stopped short
const TIMEOUT_MS = 15_000;
// After a 429 without a Retry-After, every request waits this long; never more than MAX_WAIT_MS.
const WAIT_429_MS = 60_000;
const MAX_WAIT_MS = 15 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Retry-After in milliseconds (seconds or an HTTP date), else null. */
export function retryAfterMs(header, now = Date.now()) {
  if (header === null || header === undefined || header === '') return null;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, MAX_WAIT_MS);
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.min(Math.max(0, at - now), MAX_WAIT_MS);
}

/** YYYY-MM-DD for `from=`: the day before `since` (UTC), so Orbit's own time zone can't skip an hour. */
export function fromDay(since) {
  return new Date(new Date(since).getTime() - 86_400_000).toISOString().slice(0, 10);
}

/** A ticket's last change: activityAt on the team's rows, updatedAt on a participant's. */
export const changedAt = (row) => row?.activityAt ?? row?.updatedAt ?? null;

/** The ref for a URL: ORBIT-<n> for any lenient form, a UUID as is; else an OrbitError. */
export function ticketRef(raw) {
  const s = String(raw ?? '').trim();
  if (UUID.test(s)) return s.toLowerCase();
  const key = canonicalKey(s);
  if (!key) throw new OrbitError('That isn’t a ticket key: use ORBIT- and the number, like ORBIT-479.', { kind: 'not-found', status: 404 });
  return key;
}

const STATUS_WORDS = {
  401: 'Your Orbit token expired or was revoked. Make a new one on Orbit’s API tokens page and paste it in Settings.',
  403: 'Your Orbit token can’t read this: it needs the tickets:read and views:read scopes, and views are for the feedback team only.',
  404: 'Orbit has no ticket by that key that you can see.',
};

/**
 * A client for one Orbit, as the person whose token it is. `baseUrl` and `getToken` may change
 * while it runs (Settings), so both are read on every request. Every method is a GET.
 *   listTickets(query, { since })   every page of the tracker query (50 at a time); with `since`,
 *                                   only tickets changed since then (`datefield=updated&from=<day>`,
 *                                   then to the minute here)
 *   getTicket(ref)                  one ticket, with its timeline
 *   listReferences(ref)             its branches, PRs and links
 *   listViews()                     your saved tracker views
 * A 429 pauses every request until Retry-After (or a minute) has passed: they fail at once with
 * kind 'rate' until then, without asking Orbit.
 */
export function orbitClient({ baseUrl, getToken, fetchFn = globalThis.fetch, now = () => Date.now() }) {
  let waitUntil = 0;
  const base = () => (typeof baseUrl === 'function' ? baseUrl() : baseUrl);

  async function get(pathname, params = null) {
    if (now() < waitUntil) {
      throw new OrbitError(`Orbit asked ${PRODUCT} to slow down; it tries again in a moment.`, { kind: 'rate', status: 429, retryAfterMs: waitUntil - now() });
    }
    const url = base();
    if (!url) throw new OrbitError('Orbit’s address isn’t set yet. Add it in Settings with your token.', { kind: 'settings' });
    const token = await getToken();
    if (!token) throw new OrbitError('No Orbit token yet. Paste one in Settings.', { kind: 'token' });
    const qs = params && [...params].length ? `?${params}` : '';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetchFn(`${url}${API_BASE}${pathname}${qs}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        redirect: 'error', // a redirect could carry the token somewhere else
        signal: ctrl.signal,
      });
    } catch (err) {
      throw new OrbitError(err?.name === 'AbortError' ? 'Orbit did not answer in time.' : 'Could not reach Orbit. Check its address and your connection.', { kind: 'network' });
    } finally { clearTimeout(timer); }
    if (res.status === 429) {
      const wait = retryAfterMs(res.headers?.get?.('retry-after'), now()) ?? WAIT_429_MS;
      waitUntil = now() + wait;
      throw new OrbitError(`Orbit asked ${PRODUCT} to slow down; it tries again in a moment.`, { kind: 'rate', status: 429, retryAfterMs: wait });
    }
    if (!res.ok) {
      const kind = res.status === 401 ? 'auth' : res.status === 403 ? 'scope' : res.status === 404 ? 'not-found' : 'http';
      throw new OrbitError(STATUS_WORDS[res.status] ?? `Orbit answered ${res.status}.`, { kind, status: res.status });
    }
    try { return await res.json(); } catch { throw new OrbitError('Orbit sent something that isn’t JSON.', { kind: 'http', status: res.status }); }
  }

  async function listTickets(query = '', { since = null } = {}) {
    const params = new URLSearchParams(typeof query === 'string' ? query.replace(/^\?/, '') : query);
    params.delete('page');
    if (since) { params.set('datefield', 'updated'); params.set('from', fromDay(since)); }
    const tickets = [];
    const ignored = new Set(); // every filter Orbit set aside, on any page
    let first = null;
    let truncated = false;
    for (let page = 1; ; page++) {
      params.set('page', String(page));
      const body = await get('/tickets', params);
      first ??= body;
      if (Array.isArray(body?.ignored)) for (const f of body.ignored) ignored.add(f);
      const rows = Array.isArray(body?.tickets) ? body.tickets : [];
      tickets.push(...rows);
      const total = Number(body?.total) || 0;
      if (rows.length < PAGE_SIZE || tickets.length >= total) break;
      if (page >= MAX_PAGES) { truncated = true; break; }
    }
    const cutoff = since ? Math.floor(new Date(since).getTime() / 60_000) * 60_000 : null;
    const kept = cutoff === null ? tickets : tickets.filter((t) => Date.parse(changedAt(t)) >= cutoff);
    return { audience: first?.audience ?? 'tech', total: Number(first?.total) || kept.length, ignored: [...ignored], statusCounts: first?.statusCounts ?? {}, tickets: kept, truncated };
  }

  return {
    listTickets,
    getTicket: async (ref) => get(`/tickets/${encodeURIComponent(ticketRef(ref))}`),
    listReferences: async (ref) => get(`/tickets/${encodeURIComponent(ticketRef(ref))}/references`),
    listViews: () => get('/views'),
    /** Milliseconds until Orbit's Retry-After has passed (0 when nothing waits). */
    waiting: () => Math.max(0, waitUntil - now()),
  };
}

// ---------- The inbox: polled, cached, one request at a time ----------

/** Every status but resolved and closed (Orbit's UNFINISHED_STATUSES). */
export const OPEN_STATUSES = ['open', 'backlog', 'planning', 'ready_for_development', 'in_progress', 'code_review', 'testing', 'uat', 'ready_for_release'];
/** What the inbox reads: tickets assigned to you, open ones only. */
export const INBOX_QUERIES = [
  { id: 'assigned', query: `assignee=me&status=${OPEN_STATUSES.join(',')}` },
];
/**
 * Did Orbit apply "assigned to me"? False when its answer says it set the assignee filter aside
 * (`ignored` lists filter names and may be missing, which counts as applied). Then the list it sent
 * is everyone's tickets, not yours, so the inbox shows none.
 */
export function assigneeApplied(result) {
  return !(Array.isArray(result?.ignored) && result.ignored.includes('assignee'));
}
export const AUTO_EVERY_MS = 60_000; // Auto start is on, whether or not a browser looks
export const OPEN_EVERY_MS = 3 * 60_000; // a browser has the Inbox open
export const IDLE_EVERY_MS = 15 * 60_000; // nobody is looking
const VIEW_LIST_MS = 60_000; // a saved view's tickets, fetched when its tab opens
const VIEWS_MS = 24 * 60 * 60_000; // the saved views themselves: daily, and after a new token

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

/**
 * One inbox row from an Orbit row (the team's TrackerRow or a participant's ParticipantRow).
 * `why`: ['assigned'] (which inbox list it came from; empty for a saved view's list).
 * Priority and severity are null where Orbit doesn't show them (a participant's rows).
 * The queue fields (Queue #, rank, size) are the assignee's own, so a participant row has none.
 * `tags`: the tag names the team's rows carry (archived included); `[]` for a participant's row.
 */
export function inboxItem(row, { why = [], audience = 'tech', orbitUrl = null } = {}) {
  const key = ticketKey(row.number);
  const assignedToYou = why.includes('assigned');
  const tech = audience === 'tech';
  const place = row.queuePosition;
  const assignee = assignedToYou ? { name: 'You', you: true }
    : row.assignee?.name ? { name: row.assignee.name, you: false }
      : row.assignedToId ? { name: 'Someone else', you: false } : null;
  return {
    key, number: row.number, id: row.id ?? null, title: String(row.subject ?? ''), type: row.type ?? null, status: row.status ?? null,
    priority: audience === 'tech' ? row.priority ?? null : null,
    severity: audience === 'tech' ? row.severity ?? null : null,
    queuePosition: tech && Number.isInteger(place) && place >= 1 ? place : null,
    workOrder: tech && Number.isInteger(row.workOrder) ? row.workOrder : null,
    size: tech && Number.isInteger(row.storyPoints) ? row.storyPoints : null,
    queueKnown: tech && 'queuePosition' in row,
    // The tag names (archived too), for Auto start (lib/auto-start.js). A participant's row has none.
    tags: tech && Array.isArray(row.tags) ? row.tags.filter((t) => typeof t?.name === 'string' && t.name).map((t) => t.name) : [],
    createdAt: row.createdAt ?? null, changedAt: changedAt(row), assignee, why: [...why],
    url: orbitUrl ? `${orbitUrl}${audience === 'tech' ? '/admin/feedback/' : '/feedback/'}${key}` : null,
  };
}

/**
 * Orbit's queue order, read through Queue #: severity (critical first, none last), ranked before
 * unranked, Queue # ascending, oldest first, then ticket number. The list reads like Plan my queue.
 */
export function queueOrder(a, b) {
  const sev = (v) => (v && v in SEVERITY_ORDER ? SEVERITY_ORDER[v] : 9);
  const ranked = (v) => (Number.isInteger(v?.queuePosition) ? 0 : 1);
  return sev(a.severity) - sev(b.severity)
    || ranked(a) - ranked(b)
    || (ranked(a) === 0 ? a.queuePosition - b.queuePosition : 0)
    || String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))
    || a.number - b.number;
}

export function sortItems(items) {
  return [...items].sort(queueOrder);
}

/**
 * The inbox poller. Emits 'change' with view() whenever the list, its time or its error changes.
 *   start() / stop()   poll now (when due) and on the cadence, or not at all
 *   watch()            a browser opened the Inbox: the cadence is OPEN_EVERY_MS until the
 *                      returned function is called (IDLE_EVERY_MS once nobody watches)
 *   setAutoWatch(on)   Auto start is on: the cadence is AUTO_EVERY_MS, whoever watches (the setting's, so
 *                      reset() keeps it). Orbit's own wait (a 429's Retry-After) still comes first
 *   refresh()          poll now (always a whole read); while one runs, callers share it (one request in flight)
 *   reset()            forget everything (the token was cleared or replaced)
 * The last list is kept with its time, so the Inbox still shows it while Orbit is out of reach.
 */
export class OrbitInbox extends EventEmitter {
  constructor({ client, orbitUrl = () => null, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout, queries = INBOX_QUERIES } = {}) {
    super();
    Object.assign(this, { client, orbitUrl, now, setTimer, clearTimer, queries });
    this.watchers = 0;
    this.autoWatch = false;
    this.running = false;
    this.timer = null;
    this.busy = null;
    this.#clear();
  }

  #clear() {
    this.rows = new Map(); // number → { row, audience, why: Set }
    this.audience = 'tech';
    this.ignored = []; // filters Orbit set aside on the last read
    this.checkedAt = null; // when the last good poll started (ISO)
    this.lastTryAt = null; // when the last poll, good or not, started (ms)
    this.error = null;
    this.errorKind = null;
    this.viewLists = new Map(); // view id → { at, items, error }
    this.savedViews = null; // { at, views }
  }

  everyMs() { return this.autoWatch ? AUTO_EVERY_MS : this.watchers > 0 ? OPEN_EVERY_MS : IDLE_EVERY_MS; }

  setAutoWatch(on) {
    if (this.autoWatch === (on === true)) return;
    this.autoWatch = on === true;
    this.#schedule();
  }

  view() {
    const url = this.orbitUrl();
    const applied = !this.ignored.includes('assignee');
    const items = !applied ? [] : [...this.rows.values()].map((r) => inboxItem(r.row, { why: [...r.why].sort(), audience: r.audience, orbitUrl: url }));
    // Orbit shows tags to this token: the team's audience, and every row carries a tags list.
    const tagsShown = this.audience === 'tech' && [...this.rows.values()].every((r) => Array.isArray(r.row.tags));
    return {
      items: sortItems(items), tagsShown, filter: { audience: this.audience, ignored: [...this.ignored], applied }, checkedAt: this.checkedAt, error: this.error, errorKind: this.errorKind,
      lastTryAt: this.lastTryAt ? new Date(this.lastTryAt).toISOString() : null,
      everyMs: this.everyMs(), watchers: this.watchers, waitingMs: this.client.waiting?.() ?? 0, polling: this.running,
    };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.#schedule();
  }

  stop() {
    this.running = false;
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
  }

  reset() {
    this.stop();
    this.#clear();
    this.emit('change', this.view());
  }

  watch() {
    this.watchers++;
    if (this.watchers === 1) this.#schedule();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.watchers = Math.max(0, this.watchers - 1);
      if (this.watchers === 0) this.#schedule();
    };
  }

  refresh() {
    this.busy ??= this.#poll().finally(() => { this.busy = null; this.#schedule(); });
    return this.busy;
  }

  #schedule() {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    if (!this.running || this.busy) return; // a poll in flight schedules the next when it ends
    const due = this.lastTryAt === null ? this.now() : this.lastTryAt + this.everyMs();
    const wait = Math.max(0, due - this.now(), this.client.waiting?.() ?? 0);
    this.timer = this.setTimer(() => { this.timer = null; this.refresh().catch(() => {}); }, wait);
    this.timer?.unref?.();
  }

  async #poll() {
    const before = JSON.stringify(this.view());
    const started = this.now();
    this.lastTryAt = started;
    try {
      const ignored = new Set();
      let audience = this.audience;
      const next = new Map();
      for (const q of this.queries) {
        const list = await this.client.listTickets(q.query);
        audience = list.audience;
        for (const f of list.ignored) ignored.add(f);
        for (const row of list.tickets) {
          if (!Number.isInteger(row?.number)) continue;
          const had = next.get(row.number);
          next.set(row.number, { row, audience: list.audience, why: new Set([...(had?.why ?? []), q.id]) });
        }
      }
      this.audience = audience;
      this.ignored = [...ignored];
      // When Orbit set "assigned to me" aside, that read held everyone's tickets: keep none.
      this.rows = assigneeApplied({ ignored: this.ignored }) ? next : new Map();
      this.checkedAt = new Date(started).toISOString();
      this.error = null;
      this.errorKind = null;
    } catch (err) {
      this.error = err instanceof Error ? err.message : 'Could not read the inbox.';
      this.errorKind = err?.kind ?? 'http';
    }
    const view = this.view();
    if (JSON.stringify(view) !== before) this.emit('change', view);
    return view;
  }

  /** Your saved views, for the Inbox's tabs: read daily (and after a new token). */
  async views() {
    if (this.savedViews && this.now() - this.savedViews.at < VIEWS_MS) return this.savedViews.views;
    const body = await this.client.listViews();
    const views = (Array.isArray(body?.views) ? body.views : []).map((v) => ({ id: String(v.id), name: String(v.name ?? 'Untitled view'), query: String(v.query ?? ''), isDefault: v.isDefault === true }));
    this.savedViews = { at: this.now(), views };
    return views;
  }

  /** A saved view's tickets, read when its tab opens (kept for a minute). */
  async viewList(id) {
    const hit = this.viewLists.get(id);
    if (hit && this.now() - hit.at < VIEW_LIST_MS) return hit;
    const view = (await this.views()).find((v) => v.id === id);
    if (!view) throw new OrbitError('That saved view is gone. Its tab goes when the list of views is read again.', { kind: 'not-found', status: 404 });
    const list = await this.client.listTickets(view.query);
    const url = this.orbitUrl();
    const entry = { at: this.now(), checkedAt: new Date(this.now()).toISOString(), items: list.tickets.filter((r) => Number.isInteger(r?.number)).map((r) => inboxItem(r, { audience: list.audience, orbitUrl: url })), truncated: list.truncated };
    this.viewLists.set(id, entry);
    return entry;
  }
}

// ---------- Jobs already on a ticket ----------

/** ORBIT-<n> from a job slug made for a ticket (orbit-<n>-<short-title>), else null. */
export function slugTicketKey(slug) {
  const m = /^orbit-(\d{1,9})(?:-|$)/i.exec(String(slug ?? ''));
  return m ? ticketKey(Number(m[1])) : null;
}

/** The ticket key a job's status.json names (`ticket.key`, schema version 2), else null. */
export async function statusTicketKey(dir) {
  try { return canonicalKey(JSON.parse(await fs.readFile(path.join(dir, 'status.json'), 'utf8'))?.ticket?.key); } catch { return null; }
}

/**
 * Open jobs by the ticket they are on: Map ORBIT-<n> → { slug, title }. A job's status.json
 * ticket.key wins; else its slug (orbit-<n>-…). Closed jobs don't count: a ticket can be taken up
 * again once its job is closed.
 */
export async function jobsByTicket(jobs, { readKey = statusTicketKey } = {}) {
  const map = new Map();
  for (const j of jobs ?? []) {
    if (!j?.slug || j.closed) continue;
    const key = (j.dir ? await readKey(j.dir) : null) ?? slugTicketKey(j.slug);
    if (key && !map.has(key)) map.set(key, { slug: j.slug, title: j.title ?? j.slug });
  }
  return map;
}
