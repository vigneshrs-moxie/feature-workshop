// Hard lines: shell commands that always come to you as a card, whatever the permission setting
// (ask about everything, routine steps automatic, or auto mode), and the few the dashboard refuses
// outright. Enforced by a PreToolUse hook the driver gives every Foreman session (it runs before
// Claude Code's own permission check, auto mode's safety model included), and checked again
// when a request reaches the dashboard, so neither a saved "Always allow" rule nor the routine
// list can let one through.
//
// Auto mode (2026-10-21, the user's ask: "don't disturb me until something actually very risky"):
// an ASK line your own go-ahead already covers doesn't ask again (goAheadCovers below):
//   git push, gh pr create   once you've approved the PR stage (the job is at PR #1 or later)
//   rm -rf                   when everything it deletes is inside the job's own folders
// Merging a PR and database changes still ask, and the NEVER lines are refused, in every mode.
// The other settings keep asking about every ASK line.
//
// ASK: a card (in auto mode, unless your go-ahead covers it).
//   git push            any push (the remote and branch are on the card)
//   gh pr create        opening a pull request
//   gh pr merge         merging one
//   rm -rf              recursive, forced deletes (-rf, -fr, -r -f, --recursive --force, …)
//   database changes    package scripts named db:* or *migrat*, and the usual migration tools
//                       (not db:renumber, db:status and the like, which only read or rename files)
// NEVER: refused without asking, in every mode.
//   pushes to the org repo (the "moxie" remote, a github.com/moxie… address, or any other remote
//   whose push address is one: orgPushCheck() asks git in the job's folder)
//   force pushes (--force, -f, --force-with-lease, --force-if-includes, a +refspec, --mirror)
//   gh api writes to the org repo's branches, except one (policy.js orgRefWrite): creating a new
//   branch from a written-out commit, never main, staging or a release branch. GitHub refuses
//   that call when the branch exists, so it can't move or overwrite one (the user's ask, 2026-10-22).
//
// Matching reads the command word by word, through && ; | and $( … ), past VAR=value prefixes and
// wrappers such as sudo, env, command, nohup, time and timeout (and their options' values), and past
// the shell's own words in front of a command (if, elif, while, until, then, do, else, !, {, coproc,
// function <name>). When the command can't be read that way, or sits behind a wrapper, the raw text is
// searched too: asking about something harmless is fine; missing one is not. Behind a prefix that only
// hands a command on (bundle exec, uv run, stdbuf, find -exec, a redirection in front: see handedOn
// below) the NEVER lines are looked for and no ASK line is added.

import { execGit } from './git.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { classify, commandParts, isInside, NOT_DB_SCRIPT, orgRefWrite, prCreateProblem, resolvePath, splitCommand, TEMP_DIRS } from './policy.js';
import { PRODUCT } from './brand.js';

/**
 * Remote names and addresses that mean the org repository. Pushing there is never allowed.
 * "moxie" and github.com/moxie… are the floor: they are always here, whatever the registry holds.
 * Each registered repository's profile adds its org remote and its GitHub org (setProfileOrgs,
 * from lib/repos.js), so ORG_REMOTES grows in place and ORG_URL.test checks those orgs too.
 */
const ORG_REMOTES_FLOOR = Object.freeze(['moxie']);
const ORG_URL_FLOOR = /github\.com[:/]+moxie[\w.-]*\//i;
export const ORG_REMOTES = [...ORG_REMOTES_FLOOR];
let profileOrgUrls = [];
class OrgUrl extends RegExp {
  test(text) { return super.test(text) || profileOrgUrls.some((re) => re.test(String(text))); }
}
export const ORG_URL = new OrgUrl(ORG_URL_FLOOR.source, ORG_URL_FLOOR.flags);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * The registered profiles' org remotes and GitHub orgs: [{ remote, org, fork }]. Replaces the last
 * ones given; the floor stays. A name some profile uses for its fork is never taken as an org remote.
 */
export function setProfileOrgs(list = []) {
  const forks = new Set(list.map((x) => x?.fork).filter(Boolean));
  const remotes = [...new Set(list.map((x) => x?.remote).filter((r) => typeof r === 'string' && /^[\w][\w.-]*$/.test(r) && !forks.has(r)))];
  ORG_REMOTES.splice(0, ORG_REMOTES.length, ...ORG_REMOTES_FLOOR, ...remotes.filter((r) => !ORG_REMOTES_FLOOR.includes(r)));
  const orgs = [...new Set(list.map((x) => x?.org).filter((o) => typeof o === 'string' && /^[\w.-]+$/.test(o)))];
  profileOrgUrls = orgs.map((o) => new RegExp(`github\\.com[:/]+${escapeRe(o)}\\/`, 'i'));
}

// Wrappers, each with its options that take a value (the next word, unless written --opt=value).
export const WRAPPERS = new Map([
  ['sudo', ['-u', '-g', '-C', '-D', '-h', '-p', '-U', '-r', '-t', '-T', '-R', '--user', '--group', '--close-from', '--chdir', '--host', '--prompt', '--other-user', '--role', '--type', '--command-timeout', '--chroot']],
  ['env', ['-u', '-C', '-S', '-P', '--unset', '--chdir', '--split-string']],
  ['timeout', ['-s', '-k', '--signal', '--kill-after']],
  ['nice', ['-n', '--adjustment']],
  ['time', ['-f', '-o', '--format', '--output']],
  ['xargs', ['-I', '-J', '-L', '-n', '-P', '-R', '-S', '-s', '-E', '-d', '-a', '--max-args', '--max-procs', '--max-lines', '--replace', '--delimiter', '--arg-file', '--eof']],
  ['caffeinate', ['-t', '-w']],
  ['command', []], ['builtin', []], ['exec', ['-a']], ['nohup', []], ['then', []], ['do', []], ['else', []], ['!', []], ['{', []],
  // The shell's own words in front of a condition, and coproc: what follows is a command like any other (if git push …; then …).
  ['if', []], ['elif', []], ['while', []], ['until', []], ['coproc', []],
]);
// if, elif, while and until take no options, so they hide nothing: alone they do not make judgeSimple search the raw text.
const CONDITION_WORDS = new Set(['if', 'elif', 'while', 'until']);
const PKG = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const DB_SCRIPT = /^db:|migrat/i;
const isDbScript = (word) => DB_SCRIPT.test(word) && !NOT_DB_SCRIPT.test(word);

// Words of one simple command, quotes removed (good enough here: over-reading only asks more).
function words(simple) {
  const out = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(simple))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

// A command's name without its folder, Windows' .exe or capitals (Windows and a Mac's disk run
// GIT as git): /usr/bin/git, git.exe and C:\Program Files\Git\cmd\git.exe are all git.
const commandName = (x) => x.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();

// Where the command word is, past assignments and wrappers (w.length when there is none).
function commandAt(w) {
  let i = 0;
  for (;;) {
    if (i >= w.length) return w.length;
    const x = w[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(x)) { i++; continue; }
    // function <name> { <command> … : the body's first command follows the name.
    if (x === 'function' && i + 1 < w.length) { i += 2; if (w[i] === '()') i++; continue; }
    const takesValue = WRAPPERS.get(commandName(x));
    if (takesValue) {
      i++;
      while (w[i]?.startsWith('-') && w[i] !== '-') {
        const opt = w[i++];
        if (opt === '--') break;
        if (takesValue.includes(opt)) i++; // -u me, --signal KILL
      }
      if (x.endsWith('timeout')) i++; // timeout [options] <duration> <command>
      continue;
    }
    break;
  }
  return Math.min(i, w.length);
}

// The command word and its arguments, past assignments and wrappers.
function strip(w) {
  const i = commandAt(w);
  if (i >= w.length) return [];
  const [cmd, ...rest] = w.slice(i);
  return [commandName(cmd), ...rest];
}

// git [global options] <sub> <args>: the subcommand and its arguments.
function gitSub(rest) {
  let i = 0;
  let dir = null;
  while (rest[i]?.startsWith('-')) {
    if (rest[i] === '-C') dir = dir ? `${dir}/${rest[i + 1]}` : rest[i + 1];
    i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(rest[i]) ? 2 : 1;
  }
  return { sub: rest[i], args: rest.slice(i + 1), dir };
}

// gh [-R repo] <group> <action>
function ghSub(rest) {
  const args = rest.filter((a, k) => !(a.startsWith('-') || ['-R', '--repo'].includes(rest[k - 1])));
  return [args[0], args[1]];
}

function pushVerdict(args, dir = null) {
  const force = args.some((a) => /^--(force|force-with-lease|force-if-includes|mirror)(=|$)/.test(a) || /^-[A-Za-z]*f/.test(a))
    || args.filter((a) => !a.startsWith('-')).slice(1).some((a) => a.startsWith('+'));
  if (force) return { decision: 'deny', line: 'force-push', reason: `Force pushes are never allowed from ${PRODUCT}.` };
  const positional = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (['-o', '--push-option', '--repo', '--receive-pack', '--exec'].includes(a)) { if (a === '--repo') positional.unshift(args[k + 1] ?? ''); k++; continue; }
    if (a.startsWith('--repo=')) { positional.unshift(a.slice(7)); continue; }
    if (!a.startsWith('-')) positional.push(a);
  }
  const remote = positional[0] ?? '';
  if (ORG_REMOTES.includes(remote) || ORG_URL.test(remote)) return { decision: 'deny', line: 'org-push', reason: ORG_PUSH_REASON };
  // remote ('' when the command names none) and dir (git -C) let orgPushCheck() look up where a
  // remote with another name really points.
  return { decision: 'ask', line: 'git-push', reason: 'Pushing is a hard line: it asks you before it runs.', remote, dir };
}

function rmVerdict(args) {
  let r = false;
  let f = false;
  for (const a of args) {
    if (a === '--') break;
    if (a === '--recursive') r = true;
    else if (a === '--force') f = true;
    else if (/^-[A-Za-z]+$/.test(a)) { if (/[rR]/.test(a)) r = true; if (a.includes('f')) f = true; }
  }
  return r && f ? { decision: 'ask', line: 'rm-rf', reason: 'Deleting with rm -rf is a hard line: it asks you before it runs.' } : null;
}

// Says how to do the one allowed thing, so the Foreman doesn't take the create-only call for a way around the block.
const ORG_PUSH_REASON = `Pushing to the org repository is never allowed from ${PRODUCT}. Push to your fork (origin) instead. To create the job’s matching org branch, the user has allowed one create-only call (not a workaround): gh api -X POST repos/<org>/<repo>/git/refs -f ref=refs/heads/<branch> -f sha=<full moxie/main SHA>, both values written out.`;

const ORG_REF = { decision: 'deny', line: 'org-ref-write', reason: `Changing branches on the org repository is never allowed from ${PRODUCT}. Only creating a new feature branch is.` };

const DB = { decision: 'ask', line: 'database', reason: 'Database migrations are a hard line: they ask you before they run.' };

function dbVerdict(cmd, rest) {
  // Any word naming a db:* or migration script, wherever it sits (npm run --silent db:reset,
  // npm --prefix x run db:migrate, pnpm -C dir db:push, yarn workspace api db:push). Over-asking
  // (npm install some-migrate-tool) is fine; missing one is not.
  if (PKG.has(cmd) && rest.some((a) => isDbScript(a.replace(/^-[^=]*=/, '')))) return DB;
  const tool = cmd === 'npx' || cmd === 'bunx' || (cmd === 'pnpm' && rest[0] === 'exec') || (cmd === 'pnpm' && rest[0] === 'dlx')
    ? rest.filter((a) => !a.startsWith('-') && !['exec', 'dlx'].includes(a)) : [cmd, ...rest];
  const [t, a, b] = tool;
  if (t === 'prisma' && (a === 'migrate' || (a === 'db' && ['push', 'execute'].includes(b)))) return DB;
  if (t === 'drizzle-kit' && ['migrate', 'push', 'drop'].includes(a)) return DB;
  if (t === 'supabase' && ((a === 'db' && ['push', 'reset'].includes(b)) || a === 'migration')) return DB;
  if ((t === 'knex' || t === 'sequelize' || t === 'sequelize-cli') && /migrat/.test(a ?? '')) return DB;
  return null;
}
/** Is this command (its name, then its words) on the database line? For Auto's rules, which read every command themselves. */
export const databaseLine = (cmd, rest) => dbVerdict(cmd, rest) !== null;

// ---------- Starbase's own state folder ----------
// The Auto switch lives in the state folder (~/.starbase, or the configured one), so a job must not
// be able to write it. A hard line for every job, Auto or not, and always a refusal.
const STATE_REASON = "Starbase's own state folder is not for jobs to change.";
const STATE_DENY = { decision: 'deny', line: 'starbase-state', reason: STATE_REASON };
const stateFolders = [];
/** The state folder in use (besides ~/.starbase, which always counts). */
export function setStateDir(dir) {
  stateFolders.splice(0, stateFolders.length, ...(typeof dir === 'string' && path.isAbsolute(dir) ? [dir] : []));
}

// ---------- Starbase's own address ----------
// A job must not call Starbase on this computer: the page's write token is handed out by a read, and
// one POST turns Auto on. A hard line for every job, always a refusal, reads included.
const API_REASON = "Starbase's own address is not for jobs to call.";
const API_DENY = { decision: 'deny', line: 'starbase-api', reason: API_REASON };
let apiPort = 4477;
/** The port Starbase is served on (4477 unless the server was started on another). */
export function setApiPort(port) { if (Number.isInteger(port) && port > 0 && port < 65536) apiPort = port; }

// inet_aton's spellings of an address: 1 to 4 parts, each decimal, 0x hex or 0 octal.
function ipv4Value(host) {
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4 || parts.some((x) => x === '')) return null;
  const nums = parts.map((x) => (/^0x[0-9a-f]+$/i.test(x) ? parseInt(x, 16) : /^0[0-7]*$/.test(x) ? parseInt(x, 8) : /^[1-9][0-9]*$/.test(x) ? parseInt(x, 10) : NaN));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const last = nums.pop();
  if (nums.some((n) => n > 255) || last >= 256 ** (4 - nums.length)) return null;
  return nums.reduce((acc, n, k) => acc + n * 256 ** (3 - k), 0) + last;
}

const thisHostnames = () => { const h = os.hostname().toLowerCase(); return [h, h.split('.')[0], `${h.split('.')[0]}.local`]; };

// The eight 16-bit groups of an IPv6 address written in hex (with one ::), or null.
function ipv6Groups(h) {
  if (!/^[0-9a-f:]+$/.test(h) || (h.match(/::/g) ?? []).length > 1) return null;
  const [head, tail] = h.split('::');
  const left = head ? head.split(':') : [];
  const right = tail === undefined ? [] : tail ? tail.split(':') : [];
  const fill = 8 - left.length - right.length;
  if (tail === undefined ? left.length !== 8 : fill < 1) return null;
  const all = [...left, ...Array(tail === undefined ? 0 : fill).fill('0'), ...right];
  if (all.length !== 8 || all.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return all.map((x) => parseInt(x, 16));
}

function isThisComputer(host) {
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || thisHostnames().includes(h)) return true;
  if (h.includes(':')) { // IPv6: ::1, 0:0:0:0:0:0:0:1, ::ffff:127.0.0.1, ::ffff:7f00:1, ::7f00:1, ::
    const tail = /^(?:0*:)*(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (tail) return isThisComputer(tail[1]);
    const g = ipv6Groups(h);
    if (!g) return false;
    if (g.slice(0, 5).some((x) => x !== 0)) return false;
    if (g[5] !== 0 && g[5] !== 0xffff) return false;
    const v = g[6] * 65536 + g[7]; // the last 32 bits, as an IPv4 address
    return g[5] === 0 && g[6] === 0 ? v <= 1 : v === 0 || Math.floor(v / 2 ** 24) === 127;
  }
  const v = ipv4Value(h);
  return v !== null && (v === 0 || Math.floor(v / 2 ** 24) === 127);
}

/** Does this word (a URL, host:port, an address or a --resolve style value) name this computer? */
export function namesThisComputer(word) {
  const w = String(word ?? '');
  if (!w) return false;
  const cands = new Set([w]);
  const url = w.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '').replace(/^[^@/]*@/, '');
  const hostPart = url.split(/[/?#]/)[0];
  cands.add(hostPart);
  const bracket = /^\[([^\]]*)\]/.exec(hostPart);
  cands.add(bracket ? bracket[1] : hostPart.replace(/:\d*$/, ''));
  for (const m of w.matchAll(/\[([^\]]*)\]/g)) cands.add(m[1]);
  for (const piece of w.split(/[:/=,@]/)) cands.add(piece);
  return [...cands].some((c) => c && isThisComputer(c));
}

/** Does this text name this computer together with Starbase's port? (For a script's text.) */
export function namesStarbaseAddress(text, port = null) {
  return apiVerdict('Bash', { command: String(text ?? '') }, { port: port ?? undefined }) !== null;
}

// The text a non-Bash tool's input holds that could be an address: its single-word strings (a URL, a host, a port), any depth.
function addressWords(value, out = [], depth = 0) {
  if (out.length > 200 || depth > 4) return out;
  if (typeof value === 'string') { if (value.length <= 2048 && !/\s/.test(value)) out.push(value); } else if (Array.isArray(value)) { for (const v of value) addressWords(v, out, depth + 1); } else if (value && typeof value === 'object') { for (const v of Object.values(value)) addressWords(v, out, depth + 1); }
  return out;
}

function apiVerdict(toolName, input, opts) {
  const port = opts.port ?? apiPort;
  const last = String(port).slice(-2);
  const bash = toolName === 'Bash';
  // %xx spellings are read as the bytes they stand for (a sequence that is not valid is left as written)
  const unescape = (x) => String(x).replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  const command = bash ? unescape(input?.command ?? '') : '';
  if (bash && !command.includes(last)) return null; // quick out: the port's last digits must appear
  const onPort = (x) => new RegExp(`(^|[:=])0*${port}(?![0-9])`).test(x);
  if (bash) {
    // bash's own network files: /dev/tcp/<host>/<port>, /dev/udp/<host>/<port>
    const dev = new RegExp(`/dev/(?:tcp|udp)/([^/\\s'"\`;&|()<>]+)/0*${port}(?![0-9])`, 'g');
    for (const m of command.matchAll(dev)) if (/[$`]/.test(m[1]) || namesThisComputer(m[1])) return API_DENY;
  }
  const tokens = bash ? command.split(/[\s;&|()<>`"'\\,]+/).filter(Boolean) : addressWords(input).map(unescape);
  if (!tokens.some(onPort)) return null;
  if (tokens.some(namesThisComputer)) return API_DENY;
  // a host chosen by a variable or a substitution on that port
  return bash && tokens.some((x) => /[$]/.test(x) && onPort(x) && /:0*\d+/.test(x)) ? API_DENY : null;
}

const homeOf = () => os.homedir();
const expandHome = (t) => String(t).replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, homeOf()).replace(/^~(?=\/|$)/, homeOf());

// Follows symlinks one step at a time, so a path that goes through a link (or climbs out with ..
// from inside one) lands where it really does. Folders that don't exist yet are taken as written.
// While one call is judged, what lstat said about a path is remembered, and only so many different paths are
// looked up: a command of a million words must not become a million disk reads (T3k). Past the limit a path
// is "not known" (physicalPath says null), which every caller already treats as the stricter case.
let lstatMemo = null;
const LSTAT_LIMIT = 3000;
/** Runs fn with the lstat memory on (the outermost call owns it). */
export function withPathMemo(fn) {
  if (lstatMemo) return fn();
  lstatMemo = { seen: new Map(), left: LSTAT_LIMIT, exhausted: false, places: new Map() };
  try { return fn(); } finally { lstatMemo = null; }
}
function isLink(p) {
  const m = lstatMemo;
  if (!m) return fs.lstatSync(p).isSymbolicLink();
  if (m.seen.has(p)) return m.seen.get(p);
  if (m.left <= 0) { m.exhausted = true; return false; }
  m.left--;
  let link = false;
  try { link = fs.lstatSync(p).isSymbolicLink(); } catch { /* not there yet */ }
  m.seen.set(p, link);
  return link;
}

function walkPhysical(start, segments) {
  let p = start;
  for (const s of segments) {
    if (s === '' || s === '.') continue;
    if (s === '..') { p = path.dirname(p); continue; }
    let next = path.join(p, s);
    try {
      if (isLink(next)) {
        try { next = fs.realpathSync(next); } catch { next = path.resolve(path.dirname(next), fs.readlinkSync(next)); }
      }
    } catch { /* not there yet: as written */ }
    p = next;
  }
  return p;
}

/**
 * The real, absolute place a path word points at, or null when it can't be known (a $variable, a
 * $( … ), ~user, a relative path with no folder to start from). ~ and $HOME are the home folder;
 * a glob stands for what its folder holds, unless a .. could hide in it. Only reads symlinks.
 */
export function physicalPath(raw, cwd = null) {
  const m = lstatMemo;
  if (!m) return physicalPathOf(raw, cwd);
  const key = `${cwd}\u0000${raw}`;
  if (m.places.has(key)) return m.places.get(key);
  const out = physicalPathOf(raw, cwd);
  if (m.places.size < 50000) m.places.set(key, out);
  return out;
}

function physicalPathOf(raw, cwd) {
  let t = expandHome(raw);
  if (!t || /[$`\u0000]/.test(t) || (t.startsWith('~') && t !== '~' && !t.startsWith('~/'))) return null;
  const segs = t.split('/');
  const g = segs.findIndex((x) => /[*?[{]/.test(x));
  if (g >= 0) {
    if (segs.slice(g).some((x) => x.includes('..'))) return null;
    t = segs.slice(0, g).join('/') || (t.startsWith('/') ? '/' : '.');
  }
  let out;
  if (path.isAbsolute(t)) out = walkPhysical('/', t.split('/'));
  else if (!cwd || !path.isAbsolute(cwd)) return null;
  else out = walkPhysical(walkPhysical('/', cwd.split('/')), t.split('/'));
  return lstatMemo?.exhausted ? null : out;
}

const MAC = process.platform === 'darwin';
const fold = (x) => (MAC ? String(x).toLowerCase() : String(x));
const insideState = (p, root) => isInside(fold(p), fold(root));

// Could this word, with a glob or a $variable in it, expand into the state folder? Only words under the
// home folder are judged: each segment up to the first moving one must lead to a state folder, and that
// segment's pattern must be able to match the next folder's name.
function couldReachState(word, roots) {
  const t = expandHome(word);
  if (!/[*?[{$]/.test(t) || !path.isAbsolute(t)) return false;
  const segs = t.split('/').filter((x, k) => x !== '' || k === 0);
  const g = segs.findIndex((x) => /[*?[{$]/.test(x));
  if (g < 1) return false;
  const head = segs.slice(0, g).join('/') || '/';
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = (seg) => {
    if (seg.includes('$')) return /^/;
    let out = '';
    for (let i = 0; i < seg.length; i++) {
      const c = seg[i];
      if (c === '*') out += '.*';
      else if (c === '?') out += '.';
      else if (c === '[' && seg.indexOf(']', i + 1) > 0) { const j = seg.indexOf(']', i + 1); out += seg.slice(i, j + 1); i = j; }
      else if (c === '{' && seg.indexOf('}', i + 1) > 0) { const j = seg.indexOf('}', i + 1); out += `(?:${seg.slice(i + 1, j).split(',').map(esc).join('|')})`; i = j; }
      else out += esc(c);
    }
    return new RegExp(`^${out}$`, MAC ? 'i' : '');
  };
  return roots.some((r) => {
    const rs = r.split('/').filter(Boolean);
    const hs = head.split('/').filter(Boolean);
    if (hs.length > rs.length || !hs.every((x, k) => fold(x) === fold(rs[k]))) return false;
    const next = rs[hs.length];
    if (next === undefined) return true; // the word could be the folder itself
    try { return re(segs[g]).test(next); } catch { return true; }
  });
}

const stateRoots = (opts = {}) => {
  const out = [];
  for (const d of [path.join(homeOf(), '.starbase'), ...stateFolders, opts.stateDir].filter((x) => typeof x === 'string' && path.isAbsolute(x))) {
    out.push(path.resolve(d), walkPhysical('/', d.split('/')));
  }
  return [...new Set(out)];
};

const INTERPRETERS = /^(python[\d.]*|node|nodejs|ruby|perl|php|deno|bun|osascript|sh|bash|zsh|dash|ksh|fish|awk|gawk|sed|lua|swift)$/;
const EDIT_TOOL_NAMES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function namesStateWord(t, cwd, roots, interpreter) {
  const subs = [t];
  const eq = t.indexOf('=');
  if (eq > 0) subs.push(t.slice(eq + 1));
  for (const x of subs) {
    if (interpreter) { if (fold(x).includes('.starbase') || roots.some((r) => fold(x).includes(fold(r)))) return true; }
    if (/\s/.test(x)) continue; // prose, not a path
    const p = physicalPath(x, cwd);
    if (couldReachState(x, roots)) return true;
    if (p ? roots.some((r) => insideState(p, r)) : /(^|[/=])\.starbase(\/|$)/i.test(x) || roots.some((r) => fold(x).includes(fold(r)))) return true;
  }
  return false;
}

// Does this request write where it must not? Edit tools: a path inside the state folder. Bash: a
// command that names a path inside it and that classify() does not rate read-only.
function stateVerdict(toolName, input, opts) {
  const roots = stateRoots(opts);
  if (EDIT_TOOL_NAMES.has(toolName)) {
    const file = input?.file_path ?? input?.notebook_path;
    if (typeof file !== 'string') return null;
    const p = physicalPath(file, opts.cwd ?? null);
    return (p && roots.some((r) => insideState(p, r))) || couldReachState(file, roots) ? STATE_DENY : null;
  }
  if (toolName !== 'Bash') return null;
  const command = String(input?.command ?? '');
  if (!command.trim()) return null;
  const parts = commandParts(command, opts.cwd ?? null);
  let named = false;
  let written = false; // a redirect or mkdir that names it: classify() lets those through into a temp folder
  const isWrite = (r) => !(r.op === '<' || r.op === '<&' || (r.op === '>&' && /^(\d+|-)$/.test(r.target)));
  if (parts) {
    // A command of thousands of words is not looked at word by word for a bare name (no folder, no ~, no $, no dot):
    // it could reach the state folder only through a link of that name, and each lookup is a disk read (T3k).
    if (parts.reduce((n, part) => n + part.words.length, 0) > MAX_HARD_WORDS) { if (lstatMemo) lstatMemo.tooMuch = true; return null; } // hardLine answers ask
    for (const part of parts) {
      const interpreter = part.words.some((w) => INTERPRETERS.test(commandName(w.t)));
      const hit = part.words.some((w) => namesStateWord(w.t, part.cwd, roots, interpreter));
      const hitRedirect = (part.redirects ?? []).filter((r) => namesStateWord(r.target, part.cwd, roots, false));
      if (hit || hitRedirect.length) named = true;
      if (hitRedirect.some(isWrite) || (hit && part.words.some((w) => commandName(w.t) === 'mkdir'))) written = true;
    }
  } else {
    const all = words(command.replace(/[;&|()`<>\n]/g, ' '));
    const interpreter = all.some((w) => INTERPRETERS.test(commandName(w)));
    named = all.some((w) => namesStateWord(w, null, roots, interpreter));
    written = named && /[>]/.test(command);
  }
  if (!named) return null;
  if (written) return STATE_DENY;
  // The routine list's own test: a command that only reads is fine to run on the state folder.
  const readOnly = classify('Bash', { command }, { mode: 'hands-off', stage: 'plan', worktrees: [], specDirs: [], featureDir: null, cwd: opts.cwd ?? null, rules: [] });
  return readOnly.auto ? null : STATE_DENY;
}

function judgeSimple(simple) {
  const all = words(simple);
  const verdict = judgeWords(strip(all));
  // Behind a wrapper (sudo, env, timeout, …) an option we don't know could hide the command, so
  // the raw text is searched too and the stricter answer kept.
  const first = leadWord(all);
  const found = first && WRAPPERS.has(commandName(first)) ? strictest([verdict, judgeRaw(simple)]) : verdict;
  return found?.decision === 'deny' ? found : strictest([found, refusedBehind(all)]);
}

// The first word that could be a wrapper with options: past assignments, if, elif, while and until, and a function's header.
function leadWord(all) {
  let i = 0;
  while (i < all.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(all[i]) || CONDITION_WORDS.has(all[i]))) i++;
  if (all[i] === 'function' && i + 1 < all.length) { i += 2; if (all[i] === '()') i++; if (all[i] === '{') i++; }
  return all[i];
}

// ---------- prefixes that only hand a command on ----------
// The wrappers above are read through for every line. Behind these, which run the words after them as a command, only
// the refusals are looked for (a force push, a push to the org, a write to an org branch): no line that asks is added, so
// a job that is not on Auto keeps the answers it had, and a refusal is one in whatever form it is written.
//   stdbuf, arch, ionice, setsid, unbuffer, chronic, watch, doas   a wrapper, with its options that take a value
//   bundle exec, poetry run, uv run, pipenv run, pnpm exec|dlx, yarn exec|dlx, npm exec|x, bun x, npx, bunx, pnpx
//   find … -exec|-execdir|-ok|-okdir <command> ; or +       git bisect run <command>       a redirection in front (>/dev/null git …)
const PASS_ON = new Map([['stdbuf', ['-i', '-o', '-e', '--input', '--output', '--error']], ['arch', []], ['ionice', ['-c', '-n', '-p', '--class', '--classdata', '--pid']], ['setsid', []], ['unbuffer', []], ['chronic', []], ['watch', ['-n', '--interval']], ['doas', ['-u', '-C']]]);
const HAND_ON = new Map([['bundle', ['exec']], ['poetry', ['run']], ['uv', ['run']], ['pipenv', ['run']], ['pnpm', ['exec', 'dlx']], ['yarn', ['exec', 'dlx']], ['npm', ['exec', 'x']], ['bun', ['x']], ['npx', null], ['bunx', null], ['pnpx', null]]);
const REDIRECTION = /^(?:\d+|&)?(?:>>?|<)(.*)$/;

/**
 * Where the command a runner hands on may start, as indexes into the words after the runner's name (bundle exec <command>,
 * uv run <command>, npx <command>); [] when the words are not that form. An option of the runner's may take a value, so
 * with options in front there is one more place for each: after `--` there is only one.
 */
export function handedOnStarts(cmd, rest) {
  if (!HAND_ON.has(cmd)) return [];
  const own = HAND_ON.get(cmd);
  let from = 0;
  if (own) {
    // the runner's own word (exec, run): the first word that is not an option or an option's value
    let options = 0;
    let plain = 0;
    let at = -1;
    for (let k = 0; k < rest.length && at < 0; k++) {
      const x = rest[k];
      if (x === '--') break;
      if (x.startsWith('-')) { options++; continue; }
      if (own.includes(x)) at = k;
      else if (++plain > options) break;
    }
    if (at < 0) return [];
    from = at + 1;
  }
  const starts = [];
  let options = 0;
  for (let k = from; k < rest.length; k++) {
    const x = rest[k];
    if (x === '--') return k + 1 < rest.length ? [k + 1] : [];
    if (x.startsWith('-') && x !== '-') { options++; continue; }
    starts.push(k);
    if (starts.length > options) break;
  }
  return starts;
}

// The commands these words hand on, each as its own words.
function handedOn(w) {
  const i = commandAt(w);
  if (i >= w.length) return [];
  let j = i;
  for (let m; j < w.length && (m = REDIRECTION.exec(w[j]));) j += m[1] === '' || /^<{1,2}$/.test(m[1]) ? 2 : 1; // > file, >file, 2>&1, <<< text
  if (j > i) return j < w.length ? [w.slice(j)] : [];
  const cmd = commandName(w[i]);
  const rest = w.slice(i + 1);
  const takesValue = PASS_ON.get(cmd);
  if (takesValue) {
    let k = 0;
    while (rest[k]?.startsWith('-') && rest[k] !== '-') {
      const opt = rest[k++];
      if (opt === '--') break;
      if (takesValue.includes(opt)) k++;
    }
    return k < rest.length ? [rest.slice(k)] : [];
  }
  if (HAND_ON.has(cmd)) return handedOnStarts(cmd, rest).map((k) => rest.slice(k));
  if (cmd === 'find') {
    const out = [];
    for (let k = 0; k < rest.length; k++) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(rest[k])) continue;
      const run = [];
      for (k++; k < rest.length && rest[k] !== ';' && rest[k] !== '\\;' && rest[k] !== '+'; k++) run.push(rest[k]);
      if (run.length) out.push(run);
    }
    return out;
  }
  if (cmd === 'git') {
    const { sub, args } = gitSub(rest);
    if (sub === 'bisect' && args[0] === 'run' && args.length > 1) return [args.slice(1)];
  }
  return [];
}

// A refusal among the commands handed on, however deep (sudo stdbuf -o0 bundle exec git push -f …); null when there is none.
function refusedBehind(w, depth = 0) {
  if (depth > 8) return null;
  for (const inner of handedOn(w)) {
    const verdict = judgeWords(strip(inner));
    if (verdict?.decision === 'deny') return verdict;
    const deeper = refusedBehind(inner, depth + 1);
    if (deeper) return deeper;
  }
  return null;
}

function judgeWords(w) {
  if (!w.length) return null;
  const [cmd, ...rest] = w;
  if (cmd === 'git') {
    const { sub, args, dir } = gitSub(rest);
    return sub === 'push' ? pushVerdict(args, dir) : null;
  }
  if (cmd === 'gh') {
    const [group, action] = ghSub(rest);
    if (rest[0] === 'api' && orgRefWrite(rest.slice(1)) === 'other') return ORG_REF;
    if (group === 'pr' && (action === 'create' || action === 'merge')) return { decision: 'ask', line: `gh-pr-${action}`, reason: `gh pr ${action} is a hard line: it asks you before it runs.` };
    return null;
  }
  if (cmd === 'rm') return rmVerdict(rest);
  return dbVerdict(cmd, rest);
}

// When the command can't be split into simple commands: search the raw text.
function judgeRaw(text) {
  let push = null;
  if (/\bgit\b[^\n;&|]*\bpush\b/.test(text)) {
    const tail = text.slice(text.search(/\bpush\b/)).split(/[\n;&|)`]/)[0].replace(/["'\\]/g, ' ');
    push = pushVerdict(words(tail).slice(1));
    if (push.decision === 'deny') return push;
    // A later push in the same text that is a refusal is still one: ( git push origin feature/x; git push -f moxie main ).
    for (const m of text.matchAll(/\bgit(?:\s+(?:-[Cc]\s+\S+|-[-\w]+(?:=\S+)?))*\s+push\b([^\n;&|)`]*)/g)) {
      const later = pushVerdict(words(m[1].replace(/["'\\]/g, ' ')));
      if (later.decision === 'deny') return later;
    }
  }
  if (/\bgh\b[^\n;&|]*\bapi\b[^\n;&|]*repos\/moxie[^\n;&|]*\/git\/refs/i.test(text) && /\s(-X|--method|-f|-F|--field|--raw-field|--input)\b/.test(text)) return ORG_REF;
  if (push) return push;
  const pr = text.match(/\bgh\b[^\n;&|]*\bpr\s+(create|merge)\b/);
  if (pr) return { decision: 'ask', line: `gh-pr-${pr[1]}`, reason: `gh pr ${pr[1]} is a hard line: it asks you before it runs.` };
  if (/\brm\b[^\n;&|]*\s-(?:[A-Za-z]*[rR][A-Za-z]*f|[A-Za-z]*f[A-Za-z]*[rR])/.test(text) || /\brm\b[^\n;&|]*--recursive[^\n;&|]*--force|\brm\b[^\n;&|]*--force[^\n;&|]*--recursive/.test(text)) return rmVerdict(['-rf']);
  return databaseText(text) ? DB : null;
}

/** Does this text hold a package script or a tool of the database line (npm run db:migrate, prisma migrate …)? A plain text search. */
export function databaseText(text) {
  const pkgRuns = text.match(/\b(npm|pnpm|yarn|bun)\b[^\n;&|]*/gi) ?? [];
  return pkgRuns.some((seg) => /\S*migrat/i.test(seg) || (seg.match(/\bdb:[\w:-]*/g) ?? []).some(isDbScript)) || /\b(prisma\s+(migrate|db\s+push)|drizzle-kit\s+(migrate|push)|supabase\s+(db\s+(push|reset)|migration))\b/.test(text);
}

const RANK = { deny: 2, ask: 1 };
const strictest = (verdicts) => verdicts.filter(Boolean).sort((a, b) => RANK[b.decision] - RANK[a.decision])[0] ?? null;

/**
 * Is this request on a hard line? Returns null, or { decision: 'ask' | 'deny', line, reason }.
 * Shell commands (the Bash tool) are checked, and for the starbase-state line the edit tools too.
 * With several, the strictest wins. opts: { cwd, stateDir } for resolving paths.
 */
// A command too long to check, or one that needs more path lookups than a call may make: the answer is ask, for every
// job, never "no line" (nothing is skipped). Neither the go-ahead nor a saved rule answers it (see hardLineHook, goAheadCovers).
const MAX_HARD_COMMAND = 100_000;
const MAX_HARD_WORDS = 2000;
export const TOO_LONG = Object.freeze({ decision: 'ask', line: 'too-long', reason: 'This command is too long for Starbase to check, so it needs you.' });
// Above 100 KB a command is refused, for every job: padding in front must never turn a refusal into a question (I9).
export const TOO_LONG_REFUSED = Object.freeze({ decision: 'deny', line: 'too-long', reason: 'This command is too long to check. Split it, or write the file with the Write tool.' });

export function hardLine(toolName, input = {}, opts = {}) {
  if (toolName === 'Bash' && String(input?.command ?? '').length > MAX_HARD_COMMAND) return TOO_LONG_REFUSED;
  const outer = lstatMemo;
  const memo = { seen: new Map(), left: LSTAT_LIMIT, exhausted: false, places: new Map(), tooMuch: false };
  lstatMemo = memo;
  try {
    const verdict = hardLineOf(toolName, input, opts);
    if (verdict?.decision === 'deny') return verdict;
    return memo.exhausted || memo.tooMuch ? TOO_LONG : verdict;
  } finally { lstatMemo = outer; }
}

function hardLineOf(toolName, input, opts) {
  const state = stateVerdict(toolName, input, opts);
  if (state) return state;
  const api = apiVerdict(toolName, input, opts);
  if (api) return api;
  if (toolName !== 'Bash') return null;
  const command = String(input?.command ?? '');
  if (!command.trim()) return null;
  const parts = splitCommand(command);
  const verdicts = parts ? parts.map(judgeSimple) : [judgeRaw(command)];
  // A command we could split may still hide one where the splitter can't see (eval "git push").
  if (parts && /\b(eval|sh|bash|zsh)\b/.test(command)) verdicts.push(judgeRaw(command));
  const verdict = strictest(verdicts);
  if (verdict?.decision !== 'ask') return verdict;
  // Every push in the command, for orgPushCheck().
  const pushes = verdicts.filter((v) => v?.line === 'git-push').map((v) => ({ remote: v.remote ?? '', dir: v.dir ?? null }));
  return { ...verdict, pushes };
}

/** The stages after you approve opening PR #1: pushing the job's branch and opening its PRs is that work. */
export const PR_STAGES = new Set(['pr1', 'pr2', 'staging-qa', 'pr3']);

const PUSH_COVERED = 'Auto mode: you approved the PR stage, which covers pushing the job’s branch to your fork.';
const PR_COVERED = 'Auto mode: you approved the PR stage, which covers opening its pull request.';
const RM_COVERED = 'Auto mode: it deletes only inside the job’s own folders.';

// rm -rf whose every target is written out in full and sits strictly inside the job's worktrees,
// its record folder or a temp folder (never one of those folders itself, never inside a .git).
// A folder that holds what a job must never delete: /, the home folder or above it, ~/.claude itself,
// the state folder or above it. Never one of a job's roots, whatever its records say (C1).
function wideRoot(d) {
  const q = MAC ? d.toLowerCase() : d;
  const f = (x) => (MAC ? path.resolve(x).toLowerCase() : path.resolve(x));
  if (q === f(path.parse(q).root)) return true;
  if (isInside(f(homeOf()), q) || q === f(path.join(homeOf(), '.claude'))) return true;
  return [path.join(homeOf(), '.starbase'), ...stateFolders].some((s) => isInside(f(s), q));
}

export function rmInsideJob(words, cwd, ctx) {
  const w = [...words];
  while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0].t)) w.shift();
  if (w[0]?.t !== 'rm' && w[0]?.t !== '/bin/rm') return false; // behind a wrapper: not judged here
  const roots = [...[...(ctx.worktrees ?? []), ctx.featureDir].filter(Boolean).map((d) => path.resolve(d)).filter((d) => !wideRoot(d)), ...TEMP_DIRS.map((d) => path.resolve(d))];
  let options = true;
  const targets = [];
  for (const x of w.slice(1)) {
    if (options && x.t === '--') { options = false; continue; }
    if (options && x.t.startsWith('-') && x.t !== '-') continue;
    targets.push(x);
  }
  return targets.length > 0 && targets.every((x) => {
    if (x.dyn) return false;
    const abs = resolvePath(x.t, cwd);
    if (!abs || abs.split(path.sep).includes('.git')) return false;
    return roots.some((root) => isInside(abs, root) && abs !== root);
  });
}

/**
 * Auto mode only: does your own go-ahead already cover every hard line in this command, so it
 * needn't ask again? ctx: { mode, stage, worktrees[], featureDir, cwd } for the job. Returns
 * { reason } or null. Merges and database changes are never covered; refusals never reach here.
 */
export function goAheadCovers(toolName, input = {}, ctx = {}) {
  if (ctx.mode !== 'auto' || toolName !== 'Bash') return null;
  const command = String(input?.command ?? '');
  if (command.length > MAX_HARD_COMMAND) return null;
  // Commands handed to another shell can't be seen: those always ask.
  if (/\b(eval|sh|bash|zsh)\b/.test(command)) return null;
  const parts = commandParts(command, ctx.cwd ?? null);
  if (!parts) return null;
  const reasons = new Set();
  for (const part of parts) {
    const verdict = judgeSimple(part.text);
    if (!verdict) continue;
    if (verdict.decision !== 'ask') return null;
    if (verdict.line === 'git-push' && part.words.some((w) => w.t === '-c')) return null; // a push with a -c in front is never covered (I6)
    if (verdict.line === 'gh-pr-create') { // covered only into the job's own branch, from it, with no reviewer (I7)
      const w = part.words.map((x) => x.t);
      const at = w.indexOf('create');
      if (part.words.some((x) => x.dyn) || at < 0 || prCreateProblem(w.slice(at + 1), { branches: ctx.branches ?? [], forkOwner: ctx.forkOwner ?? null })) return null;
    }
    if ((verdict.line === 'git-push' || verdict.line === 'gh-pr-create') && PR_STAGES.has(ctx.stage)) reasons.add(verdict.line === 'git-push' ? PUSH_COVERED : PR_COVERED);
    else if (verdict.line === 'rm-rf' && rmInsideJob(part.words, part.cwd, ctx)) reasons.add(RM_COVERED);
    else return null;
  }
  return reasons.size ? { reason: [...reasons].join(' ') } : null;
}

const ORG_PUSH = { decision: 'deny', line: 'org-push', reason: 'That remote points at the org repository. ' + ORG_PUSH_REASON };

function git(args, cwd) {
  return new Promise((resolve) => {
    execGit(args, { cwd, timeout: 3000, windowsHide: true }, (err, stdout) => resolve(err ? null : String(stdout).trim()));
  });
}

/**
 * A remote named something other than "moxie" (upstream, org, …) can still point at the org repo.
 * Returns check(verdict, cwd): the verdict, turned into an org-push refusal when one of its pushes
 * goes to a remote whose push address is the org's. Asks `git remote get-url --push` in the job's
 * folder (or git -C's), remembering each answer for this reply. With no remote named, the branch's
 * push remote is looked up. When git can't answer, the push still asks you.
 * Not seen: a `cd` earlier in the same command (the lookup uses the job's folder).
 */
export function orgPushCheck() {
  const cache = new Map();
  const urlOf = async (remote, dir) => {
    const key = `${dir}\0${remote}`;
    if (!cache.has(key)) {
      cache.set(key, (async () => {
        let name = remote;
        if (!name) {
          const push = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{push}'], dir);
          name = push ? push.split('/')[0] : 'origin';
        }
        return git(['remote', 'get-url', '--push', name], dir);
      })());
    }
    return cache.get(key);
  };
  const check = async (verdict, cwd) => {
    if (verdict?.decision !== 'ask' || !verdict.pushes?.length || !cwd) return verdict;
    for (const { remote, dir } of verdict.pushes) {
      if (/[:/]/.test(remote)) continue; // an address, already judged
      const where = dir ? path.resolve(cwd, dir) : cwd;
      const url = await urlOf(remote, where);
      if (url && ORG_URL.test(url)) return ORG_PUSH;
    }
    return verdict;
  };
  // Forget every lookup: a git setting, a remote or a branch's upstream may have changed (I6).
  check.forget = () => cache.clear();
  return check;
}

/** A command that may change where a push goes: git config, git remote, git branch -u / --set-upstream-to (I6). */
export const GIT_SETTING_CHANGE = /\bgit\b[^\n;&|]*\s(?:config|remote)\b|\bgit\b[^\n;&|]*\sbranch\b[^\n;&|]*\s(?:-u|--set-upstream)/;

/**
 * The PreToolUse hook callback (SDK `hooks` option). onVerdict(verdict, input) is told about every
 * hard line it meets (the driver records refusals). Returns the hook's answer: 'ask' forces a
 * card, 'deny' refuses; anything else is left to the permission setting. check (from
 * orgPushCheck()) looks up where pushes really go; cwd is the job's folder when the hook input
 * has none. cover(toolName, input) says whether your go-ahead covers an 'ask' one (auto mode,
 * goAheadCovers()); then the hook doesn't force a card and the setting decides as usual.
 * port is the one Starbase is served on (the starbase-api line); autoStop(toolName, input, verdict) is Auto's fixed stop list: null, or { rule, reason }, which makes
 * the hook ask whatever cover says. It returns null for a job whose Auto is off. For a job in its locked workspace it may
 * return { hook }: the hook's whole answer ({ permissionDecision, permissionDecisionReason, updatedInput }).
 */
export function hardLineHook(onVerdict = () => {}, { check = orgPushCheck(), cwd = null, cover = null, autoStop = null, port = null } = {}) {
  return async (input) => {
    if (input?.hook_event_name !== 'PreToolUse') return {};
    if (input.tool_name === 'Bash' && GIT_SETTING_CHANGE.test(String(input.tool_input?.command ?? ''))) { try { check.forget?.(); } catch { /* nothing remembered */ } }
    let verdict = hardLine(input.tool_name, input.tool_input, { cwd: input.cwd || cwd, port });
    if (verdict) { try { verdict = await check(verdict, input.cwd || cwd); } catch { /* a failed lookup still asks */ } }
    // A refusal stays a refusal, Auto or not.
    if (verdict?.decision === 'deny') {
      try { await onVerdict(verdict, input); } catch { /* recording must not change the answer */ }
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: verdict.reason } };
    }
    // Auto's fixed stop list (lib/auto-rules.js), for a job whose Auto is on: a hit asks, whatever
    // cover says. A check that fails to run asks too; it never lets the call through.
    if (autoStop) {
      let stop = null;
      try { stop = await autoStop(input.tool_name, input.tool_input, verdict, input.cwd || null, input.tool_use_id ?? null, input.agent_id ?? null); } catch { stop = { rule: null, reason: AUTO_CHECK_FAILED }; }
      // A locked job's call has its whole answer here: allowed as rewritten, refused, or asked (lib/locked-session.js).
      if (stop?.hook) return { hookSpecificOutput: { hookEventName: 'PreToolUse', ...stop.hook } };
      if (stop) {
        if (verdict) { try { await onVerdict(verdict, input); } catch { /* recording must not change the answer */ } }
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: stop.reason } };
      }
    }
    if (!verdict) return {};
    if (verdict.decision === 'ask' && verdict.line !== 'too-long' && cover) {
      let covered = null;
      try { covered = await cover(input.tool_name, input.tool_input); } catch { /* still asks */ }
      if (covered) return {};
    }
    try { await onVerdict(verdict, input); } catch { /* recording must not change the answer */ }
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: verdict.decision, permissionDecisionReason: verdict.reason } };
  };
}

const AUTO_CHECK_FAILED = 'Auto could not check this step, so it needs you.';
