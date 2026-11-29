// The locked workspace's settings: the `sandbox` option an unattended (Auto) job's session gets, and its environment.
// Inside the lock macOS limits what a command can write, read and reach; nothing is judged. Nothing leaves it: network git
// and gh are run by Starbase itself (auto-outside.js). So the rule of this file: code inside the lock is hostile (a
// package's install script, a test the job wrote), and whatever it leaves behind must do nothing outside the lock either.
// When something can't be told, it throws: a job whose lock can't be made does not run.
//
//   lockFor(places)                   the sandbox option (dashboard/test/helpers/lock-profile.js: what Claude Code makes of it)
//   makeLockTemp({ featureDir })      makes the job's temp folder and gives its path: Claude Code's temp files for locked
//                                     commands and the job's own package caches (scratch) are in it
//   lockedEnv(env, { temp })          the environment the session starts with: no tokens, its temp files in temp
//   insidePrefix({ temp })            what is put in front of every locked command: its package caches
//   seedScratch({ home, temp })       copies Prisma's engines into the job's own cache, before any session of the job runs
//
// Reading: the whole home folder and the person's temp files are closed but a short list (what git, node and npm need, the
// skills). Writing: closed but a
// short list. What is refused by name is what Claude Code opens by itself, and what must not change inside the open folders.
//
// The ways out that were considered, and what closes each:
//   - Claude Code lets a session whose folder is a git worktree write the repository's WHOLE .git folder, whatever
//     allowWrite says. So denyWrite names everything in .git but the job's own: "every branch but feature/x" is a set of
//     globs (allBut), since a denied place always wins over an allowed one.
//   - The worktree's .git file, its record's commondir and gitdir (git reads its settings, and so its programs, where they
//     point): never writable.
//   - A repository inside a folder the job writes (git goes into it, as a submodule, and runs its settings' programs): no
//     .git can be made in any of them, so none can be moved in either. Starbase's own git runs no hooks (lib/git.js).
//   - Git's settings, hooks, info/attributes, modules, remotes, refs/replace, packed-refs, every other branch, every other
//     worktree's record, other reflogs and FETCH_HEAD (an unlocked git writes through a link put there).
//   - objects/pack and objects/info (alternates, commit-graph): a commit needs neither. Loose objects must be writable:
//     locked code can spoil one of another job's. Accepted (ruling 11); what Starbase fetches is kept in packs.
//   - Renaming a folder to change what is in it: Claude Code refuses to move or remove a denied path and every folder
//     above it; `pin` adds that to a folder whose denials are globs that start higher up.
//   - A folder that has to be made inside .git (refs/heads/feature): refused by the same rule, so lockFor makes it.
//   - The worktree's .claude and .mcp.json (hooks, servers); skills and agents.
//   - The job's evidence folder, but its specs: Starbase removes, makes and copies there, through a link put in its way.
//   - Shared caches (code left in ~/.npm/_npx or ~/.cache/prisma is run later, outside the lock): not writable. The job's own
//     are named to its locked commands only (insidePrefix), never in the session's environment: a server or a hook Claude
//     Code starts outside the lock would run what locked code left there.
//   - The shared temp folder (other sessions' files; Claude Code's own writes through links left in it): the job has its
//     own, of which it may write only the part Claude Code uses for locked commands, and its caches.
//   - Links: a link is judged where it lands; hard links are refused. Letter case and letters that look the same to the
//     disk: the sandbox compares as the disk does. /private: a path that is written one way and is another is given twice.
//   - Settings files (.env, .env.local: Starbase puts one in the worktree for a recording), wherever they are, since a folder
//     holding one may be moved to the job's folder or temp folder: not read, nor moved to a name that is, nor made. A tracked .env.example, .sample or .test is.
//   - A path that isn't there yet: denied as a name, or by a glob.
// What stays open, accepted: a locked command can read the arguments and environment of the person's other processes (sysctl
// kern.procargs2, what `ps eww` reads): neither Claude Code's profile nor an option of it stops that. So nothing Starbase
// starts for a job should hold a token in its environment. (build-lock.js closes it: its profiles are Starbase's own.)

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SIGN_IN_NAMES } from './approver.js';
import { NEVER_JOB_BRANCH } from './auto-context.js';
import { SECRET_DIRS, tooWideRoot } from './auto-rules.js';
import { execGitSync } from './git.js';

const fail = (why) => { throw new Error(`The locked workspace can't be made: ${why}.`); };
const fold = (x) => (process.platform === 'darwin' ? String(x).toLowerCase() : String(x));
export const inside = (p, dir) => { const rel = path.relative(fold(dir), fold(p)); return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };
const unique = (list) => [...new Set(list)];

// ---------- paths ----------

/** An absolute path the sandbox's rules can be written for: no glob signs, no control characters. Its trailing slash is dropped. */
export function usable(p, what) {
  // eslint-disable-next-line no-control-regex
  if (typeof p !== 'string' || !path.isAbsolute(p) || p.length > 1024 || /[\u0000-\u001f\u007f*?[\]]/.test(p) || p.split('/').includes('..')) fail(`${what} is not a path it can be written for`);
  return path.resolve(p);
}
/** Where a path really is: the real path of its deepest folder that exists, with the rest added. */
export function realOf(p) {
  const rest = [];
  for (let cur = p; ; cur = path.dirname(cur)) {
    try { return path.join(fs.realpathSync.native(cur), ...rest); } catch (err) {
      if (cur === path.dirname(cur) || (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR')) return fail(`${p} can't be read`);
      rest.unshift(path.basename(cur));
    }
  }
}
/** A path as written and as it really is. */
export const both = (p) => unique([p, realOf(p)]);
/** A folder that is there and is no link: its path. */
export function folder(p, what) {
  const at = usable(p, what);
  let stat = null;
  try { stat = fs.lstatSync(at); } catch { fail(`${what} is not there`); }
  if (!stat.isDirectory()) fail(`${what} is not a folder`);
  return at;
}
/** The names in a folder; none when it isn't there. Anything else that goes wrong stops the lock. */
function namesIn(dir) {
  try { return fs.readdirSync(dir); } catch (err) { if (err?.code === 'ENOENT') return []; return fail(`${dir} can't be read`); }
}

// ---------- "everything here but these", as globs ----------

const PLAIN_NAME = /^[A-Za-z0-9._-]+$/;
const BEYOND_ASCII = '[\u00a0-\u{100000}]';
// One character that is none of `chars` (lower case: the sandbox compares without case). The sandbox's globs have no "not",
// so it is the ranges left over, of plain letters; a - of its own only in front, where it is read as itself. slash: may it be a /.
function notOneOf(chars, { slash = false } = {}) {
  const skip = new Set(slash ? chars : [...chars, '/']);
  const ranges = [];
  let from = null;
  for (let c = 0x20; c <= 0x7f; c++) {
    const out = c === 0x7f || skip.has(String.fromCharCode(c));
    if (!out && from === null) from = c;
    if (out && from !== null) { ranges.push([from, c - 1]); from = null; }
  }
  let dash = '';
  const text = ranges.map(([a, b]) => {
    let end = b;
    if (b === 0x2d) { dash = '-'; end = 0x2c; } // a range ending in - would not be read as one
    return end < a ? '' : end === a ? String.fromCharCode(a) : `${String.fromCharCode(a)}-${String.fromCharCode(end)}`;
  }).join('');
  return `[${dash}${text}]`;
}
/**
 * Globs that match every name right after `start` (a path's text, ending in /) but these names. A name is told apart at
 * each of its characters; a shorter one by its last; one with any letter beyond plain ones by that.
 */
export function allBut(start, names) {
  for (const n of names) if (!PLAIN_NAME.test(n)) fail(`${n} has a character its rules can't be written for`);
  const keep = unique(names.map((n) => n.toLowerCase()));
  const out = new Set();
  const lasts = unique(keep.map((n) => n.at(-1)));
  out.add(`${start}*${notOneOf(lasts)}`);
  out.add(`${start}*${BEYOND_ASCII}*`);
  for (const p of unique(keep.flatMap((n) => [...n].map((_, i) => n.slice(0, i)).concat(n)))) {
    const next = unique(keep.filter((n) => n.startsWith(p) && n.length > p.length).map((n) => n[p.length]));
    out.add(`${start}${p}${notOneOf(next, { slash: !keep.includes(p) })}*`);
    if (p && !keep.includes(p) && lasts.includes(p.at(-1))) out.add(`${start}${p}`);
  }
  return [...out];
}
/** Keeps a folder (and every folder above it) from being moved or removed: a denied name in it that nothing uses. */
const pin = (dir) => `${dir}/[~]*`;

/**
 * The settings files with no secret in them that the repository tracks, by what follows `.env.`: of example, sample and test,
 * those in the commit its own checkout is at (never the job's index or branch, which the job writes).
 */
export function trackedSamples(gitCommonDir) {
  let list = '';
  try { list = execGitSync([`--git-dir=${gitCommonDir}`, 'ls-tree', '-r', '-z', '--name-only', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }); } catch { return []; }
  const names = new Set(list.split('\0').map((f) => path.posix.basename(f)));
  return ['example', 'sample', 'test'].filter((n) => names.has(`.env.${n}`));
}
/**
 * Globs for every .env and .env.<name> under a folder but .env.<kept>: told apart by their first two letters, to be short
 * (a name that starts like a kept one, with no dot in it, stays open).
 */
function settingsFiles(dir, kept) {
  const at = `${dir}/**/.env`;
  if (!kept.length) return [at, `${at}.*`];
  const not = (letters) => `${notOneOf(letters).slice(0, -1)}${BEYOND_ASCII.slice(1)}`;
  const firsts = unique(kept.map((n) => n[0]));
  return [at, `${at}.*.*`, `${at}.${not(firsts)}*`, ...firsts.map((f) => `${at}.${f}${not(unique(kept.filter((n) => n[0] === f).map((n) => n[1])))}*`)];
}

// ---------- git's pointers ----------

/**
 * The text of a plain file (no link, one name, at most max bytes), or null. What is looked at is what was opened, and the
 * opening never waits: a file locked code swaps for a pipe would hold Starbase up for good.
 */
export function plainText(file, max) {
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) return null;
    const buf = Buffer.alloc(stat.size + 1);
    let n = 0;
    for (let got = -1; got !== 0 && n < buf.length; n += got) got = fs.readSync(fd, buf, n, buf.length - n, null);
    return n > stat.size ? null : buf.toString('utf8', 0, n); // longer by now: it is being written
  } catch { return null; } finally { if (fd !== null) fs.closeSync(fd); }
}
/** One line of a small plain file, or null. */
export function lineOf(file) {
  const text = plainText(file, 4096)?.replace(/\r?\n$/, '') ?? null;
  return text === null || text.includes('\n') || text.includes('\0') ? null : text;
}
const sameReal = (a, b) => { try { return fold(fs.realpathSync.native(a)) === fold(fs.realpathSync.native(b)); } catch { return false; } };

/** Are the worktree, its record and the repository what git made, with nothing in them an outside git would follow? null, or why not. */
function pointersProblem({ worktree, gitDir, gitCommonDir }) {
  if (!sameReal(path.dirname(gitDir), path.join(gitCommonDir, 'worktrees'))) return 'the worktree\'s record is not the repository\'s own';
  const pointer = lineOf(path.join(worktree, '.git'));
  if (!pointer?.startsWith('gitdir: ') || !sameReal(path.resolve(worktree, pointer.slice(8)), gitDir)) return 'the worktree\'s .git file does not point at its record';
  const common = lineOf(path.join(gitDir, 'commondir'));
  if (!common || !sameReal(path.resolve(gitDir, common), gitCommonDir)) return 'the worktree\'s commondir does not point at the repository';
  const back = lineOf(path.join(gitDir, 'gitdir'));
  if (!back || !sameReal(path.dirname(path.resolve(gitDir, back)), worktree) || path.basename(back) !== '.git') return 'the repository does not know this worktree';
  if (lineOf(path.join(gitDir, 'HEAD')) === null) return 'the worktree\'s HEAD is not a plain file';
  for (const n of ['FETCH_HEAD', 'ORIG_HEAD', 'index', 'config.worktree', 'logs', 'logs/HEAD']) {
    let stat = null;
    try { stat = fs.lstatSync(path.join(gitDir, n)); } catch (err) { if (err?.code !== 'ENOENT') return `the worktree's ${n} can't be read`; }
    if (stat && (n === 'logs' ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) return `the worktree's ${n} is not a plain file`;
  }
  return null;
}

// ---------- the session's environment ----------

/** Variables a locked session never has, beside every name that ends like a secret's, and git's and gh's own. */
export const HIDDEN_ENV = Object.freeze([
  'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GITHUB_PAT', 'GH_PAT', 'GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_AUTH_SOCK',
  'NPM_TOKEN', 'NODE_AUTH_TOKEN', 'NPM_CONFIG__AUTH', 'VERCEL_TOKEN', 'CLICKUP_TOKEN', 'ORBIT_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE', 'AWS_SHARED_CREDENTIALS_FILE', 'GOOGLE_APPLICATION_CREDENTIALS', 'AZURE_CREDENTIALS',
  'DATABASE_URL', 'DIRECT_URL', 'SHADOW_DATABASE_URL', 'POSTGRES_URL', 'REDIS_URL', 'MONGODB_URI', 'PGPASSWORD', 'PGPASSFILE', 'PGSERVICEFILE', 'PGUSER', 'PGHOST', 'PGHOSTADDR', 'MYSQL_PWD',
  'DOCKER_AUTH_CONFIG', 'KUBECONFIG', 'SENTRY_DSN', 'SLACK_WEBHOOK_URL',
]);
const SECRET_ENV = /(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_KEY|_KEY|_PAT|_AUTH|_COOKIE|_CREDENTIALS?|_DSN)$/i;
const GIT_ENV = /^(GIT|GH|GITHUB)_/i;
const SIGN_IN_IN_URL = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]*:[^/\s@]+@/i;

/**
 * The environment a locked session starts with: no token, password or key but Claude Code's own sign-in (which its Bash
 * commands don't see: lockFor's credentials), no GIT_ or GH_ setting, nor anything whose value is an address with a
 * password in it. temp: the job's temp folder (makeLockTemp, the same one lockFor was given), where Claude Code keeps what
 * locked commands write. TMPDIR itself stays the person's: programs outside the lock use it.
 */
export function lockedEnv(env = process.env, { temp = null } = {}) {
  const hidden = new Set(HIDDEN_ENV);
  const out = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    if (typeof value !== 'string') continue;
    const upper = name.toUpperCase();
    if (!SIGN_IN_NAMES.includes(name)) {
      if (hidden.has(upper) || SECRET_ENV.test(name) || GIT_ENV.test(name)) continue;
      if (SIGN_IN_IN_URL.test(value) && !upper.endsWith('_PROXY')) continue;
    }
    out[name] = value;
  }
  if (temp === null) return out;
  for (const name of Object.keys(out)) if (/^(CLAUDE_TMPDIR|CLAUDE_CODE_TMPDIR)$/i.test(name)) delete out[name];
  return { ...out, CLAUDE_CODE_TMPDIR: usable(temp, 'the temp folder') };
}

const quoted = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
/**
 * What is put in front of every locked Bash command: its package caches in the job's scratch folder, git told not to clean
 * up by itself (the lock has no place for it), and husky told to stay away (its install would stop half way: git's settings
 * are locked; Starbase's check runs what its hooks would). Not in the session's environment: what Claude Code starts outside the
 * lock (a server, a hook) would take programs from a cache locked code can write. Ends in '; '.
 */
export function insidePrefix({ temp } = {}) {
  const at = scratchOf(usable(temp, 'the temp folder'));
  const set = [`npm_config_cache=${quoted(`${at}/npm`)}`, `XDG_CACHE_HOME=${quoted(`${at}/cache`)}`, 'GIT_CONFIG_COUNT=2', 'GIT_CONFIG_KEY_0=gc.auto', 'GIT_CONFIG_VALUE_0=0', 'GIT_CONFIG_KEY_1=maintenance.auto', 'GIT_CONFIG_VALUE_1=false', 'HUSKY=0'];
  return `export ${set.join(' ')}; `;
}

const shortHash = (p) => crypto.createHash('sha256').update(fold(p)).digest('hex').slice(0, 8);

/** A folder that is this person's alone: there, no link, theirs, closed to others. Made when it is not there. */
function ownFolder(p, what) {
  try { fs.mkdirSync(p, { mode: 0o700 }); } catch (err) { if (err?.code !== 'EEXIST') fail(`${what} can't be made`); }
  const stat = fs.lstatSync(p);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0) fail(`${what} is not this person's own folder`);
  return p;
}
/** The part of the temp folder locked commands use: Claude Code names it so, and only when its path is at most 44 bytes. */
const lockedPart = (temp) => path.join(temp, `claude-${process.getuid?.() ?? 0}`);
/** The job's scratch folder: its own package caches. macOS clears it with the other temp files; npm fills it again. */
export const scratchOf = (temp) => path.join(temp, 'scratch');
/**
 * Makes the job's temp folder and gives its path, always the same one for a job: short (Claude Code goes back to its shared
 * one for a longer path), this person's alone, no link. Locked code writes only the part of it Claude Code gives locked
 * commands as TMPDIR, and the scratch folder; the rest is Starbase's, and the job may read it (what runOutside's output is
 * saved as goes there).
 */
export function makeLockTemp({ featureDir, base = '/private/tmp' }) {
  const temp = ownFolder(path.join(usable(base, 'the folder of temp folders'), `sb-${shortHash(realOf(usable(featureDir, 'the job\'s folder')))}`), 'the temp folder');
  if (Buffer.byteLength(lockedPart(temp)) > 44) fail('the temp folder\'s path is too long for Claude Code');
  for (const d of [lockedPart(temp), scratchOf(temp)]) ownFolder(d, 'the temp folder');
  return temp;
}

/**
 * Copies Prisma's engines (~/.cache/prisma) into the job's own cache when none are there, so a locked `prisma generate` has
 * them: a clone, which takes no time and no room. Called before any session of the job runs. true when it copied them; when
 * anything on the way is not a plain folder (a link is never followed) or the copy fails, nothing is done and it is false.
 */
export function seedScratch({ home, temp } = {}) {
  try {
    const plain = (p) => fs.lstatSync(p).isDirectory() && realOf(p) === p;
    const from = path.join(realOf(usable(home, 'the home folder')), '.cache', 'prisma');
    const at = usable(temp, 'the temp folder');
    if (!plain(from) || !plain(at) || !plain(scratchOf(at))) return false;
    const cache = ownFolder(path.join(scratchOf(at), 'cache'), 'the cache');
    const to = path.join(cache, 'prisma');
    if (fs.lstatSync(to, { throwIfNoEntry: false })) return false;
    const half = path.join(cache, `seed-${crypto.randomBytes(6).toString('hex')}`); // whole or not at all
    execFileSync('/bin/cp', ['-Rc', from, half], { stdio: 'ignore', timeout: 60_000 });
    fs.renameSync(half, to);
    return true;
  } catch { return false; }
}

// ---------- the lock ----------

/** The sites a locked command reaches: npm's registry, Prisma's engines, Google's fonts. */
export const LOCK_DOMAINS = Object.freeze(['registry.npmjs.org', '*.npmjs.org', 'binaries.prisma.sh', 'fonts.googleapis.com', 'fonts.gstatic.com']);

// Closed for reading beside the home folder: other people's, other disks, temp files (the shared ones, and each person's own
// temp and cache folders, which are in /private/var/folders), this computer's databases.
export const CLOSED = ['/Users', '/Volumes', '/private/tmp', '/private/var/folders', '/private/var/tmp', '/opt/homebrew/var', '/usr/local/var', '/Library/PostgreSQL'];
// What of ~/.claude a command may read: the shell's own start (Claude Code reads it in each command), and the workflow.
const CLAUDE_READ = ['shell-snapshots', 'skills', 'agents', 'plugins'];
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

/** The one temp file of the person's a locked command may read: /usr/bin/git only starts the real git, and keeps where that is in it. None: git says so each time, and works. */
export function whereGitIs() {
  try {
    const dir = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim();
    return path.isAbsolute(dir) ? [realOf(usable(path.join(dir, 'xcrun_db'), 'a temp file'))] : [];
  } catch { return []; }
}

/** git's own settings files in the home folder (and what they include or name), for a locked git to read; throws when one holds a token. */
function gitSettings(house, git) {
  const held = /:\/\/[^/\s@:]*:[^/\s@]+@|https?:\/\/[^/\s@]+@|extraheader/i;
  const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch (err) { if (err?.code === 'ENOENT') return null; return fail(`git's settings ${file} can't be read`); } };
  const main = [path.join(house, '.gitconfig'), path.join(house, '.config', 'git', 'config')].filter((f) => read(f) !== null);
  const more = [];
  if (main.length) {
    let list = '';
    try { list = execGitSync(['config', '--global', '--includes', '--show-origin', '-z', '--list'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH, HOME: house, GIT_CONFIG_NOSYSTEM: '1' } }); } catch { fail('git\'s settings can\'t be read'); }
    const parts = list.split('\0');
    for (let k = 0; k + 1 < parts.length; k += 2) {
      if (parts[k].startsWith('file:')) more.push(path.resolve(house, parts[k].slice(5)));
      const m = /^core\.(?:excludesfile|attributesfile)\n(.+)$/s.exec(parts[k + 1]);
      if (m) more.push(m[1].startsWith('~/') ? path.join(house, m[1].slice(2)) : m[1]);
    }
  }
  for (const f of unique([path.join(git, 'config'), ...main, ...more])) if (held.test(read(f) ?? '')) fail('git\'s settings hold a password or a token, which the job could read');
  return unique([path.join(house, '.gitconfig'), path.join(house, '.config', 'git'), ...more.filter((f) => path.isAbsolute(f) && inside(f, house))]);
}

/** The folders under home that hold node, npm and the other programs on the path: each bin, with the lib beside it. */
export function programFolders(house, { execPath, searchPath, closed }) {
  const out = [];
  for (const d of unique([path.dirname(execPath), path.dirname(realOf(execPath)), ...String(searchPath ?? '').split(':')])) {
    if (!path.isAbsolute(d) || !inside(d, house)) continue;
    const at = usable(d, 'a folder on the path');
    if (fold(at) === fold(house) || inside(house, at) || closed.some((c) => inside(at, c) || inside(c, at)) || !fs.existsSync(at)) continue;
    out.push(at);
    const lib = path.join(path.dirname(at), 'lib');
    if (path.basename(at) === 'bin' && path.dirname(at) !== house && fs.existsSync(lib)) out.push(lib);
  }
  return unique(out);
}

/** Where the links in the skills and agents folders land: each folder that holds them, so a locked command can run a skill's script. */
function landingsOf(roots, house, closed) {
  const lands = [];
  for (const r of roots) {
    for (const n of namesIn(r)) {
      const at = path.join(r, n);
      if (!fs.lstatSync(at).isSymbolicLink()) continue;
      let to = null;
      try { to = fs.realpathSync.native(at); } catch { continue; } // a link that goes nowhere
      if (inside(to, house) && !closed.some((c) => inside(to, c) || inside(c, to))) lands.push(to);
    }
  }
  // Many links land in one folder: that folder, when it is not a whole checkout or the home folder's own child.
  return unique(lands.map((to) => {
    const up = path.dirname(to);
    const many = lands.filter((x) => path.dirname(x) === up).length > 1;
    return many && !fs.existsSync(path.join(up, '.git')) && path.relative(house, up).split(path.sep).length > 2 && !closed.some((c) => inside(c, up)) ? up : to;
  })).filter((p) => !/[*?[\]]/.test(p));
}

/**
 * The `sandbox` option for a locked job's session. Throws in plain words when a folder is missing, is not a real folder, or
 * the folders are not what a job's are (the worktree is not git's own, one holds another).
 *   worktree, featureDir      the job's worktree and private folder: the two places it may change
 *   mainCheckout, gitCommonDir, gitDir   the repository: its own checkout, its .git, this worktree's record in it
 *   branch                    the job's branch, the only one it may move
 *   stateDir, home            Starbase's own folder, the person's home folder
 *   otherCheckouts, otherJobs, secretPaths   more places never read or written. Those in the home folder are closed already;
 *                             only one that is elsewhere, or inside a folder the job may read, adds a rule.
 *   temp                      the job's temp folder, makeLockTemp's when left out. lockedEnv and insidePrefix must be given
 *                             the same one.
 *   readRoots                 the skills and agents folders (~/.claude/skills and ~/.claude/agents when left out)
 *   sessionId                 the session the reply resumes: only its own tool-results folder in ~/.claude/projects is read
 *                             (none for a new session: its id is not known yet). The person's own Claude Code hook scripts
 *                             are left as they are (written down: they run outside the lock as Claude Code starts them).
 * It makes the temp folder and the branch's folders in .git (the sandbox refuses to make a folder above a
 * denied path).
 */
export function lockFor({ worktree, featureDir, mainCheckout, gitCommonDir, gitDir, branch, stateDir, home, otherCheckouts = [], otherJobs = [], secretPaths = [], temp = null, readRoots = null, sessionId = null, execPath = process.execPath, searchPath = process.env.PATH } = {}) {
  const wt = folder(worktree, 'the worktree');
  const job = folder(featureDir, 'the job\'s folder');
  const main = folder(mainCheckout, 'the repository\'s checkout');
  const git = folder(gitCommonDir, 'the repository\'s git folder');
  const record = folder(gitDir, 'the worktree\'s record');
  const state = folder(stateDir, 'Starbase\'s folder');
  const house = folder(home, 'the home folder');
  if (house === '/') fail('the home folder is too wide');
  if (typeof branch !== 'string' || branch.length > 200 || !BRANCH.test(branch) || /\.\.|\.lock(\/|$)|\.(\/|$)/i.test(branch) || NEVER_JOB_BRANCH.test(branch)) fail('the branch is not a job\'s own');
  const pointers = pointersProblem({ worktree: wt, gitDir: record, gitCommonDir: git });
  if (pointers) fail(pointers);
  if (fs.existsSync(path.join(git, 'reftable'))) fail('the repository keeps its branches in a form the lock has no rules for');
  const id = path.basename(record);
  const gitName = path.basename(git);
  if (!PLAIN_NAME.test(gitName) || !gitName.endsWith('.git')) fail('the repository\'s git folder has a name its rules can\'t be written for');

  const tmp = temp === null ? makeLockTemp({ featureDir: job }) : folder(temp, 'the temp folder');
  if (Buffer.byteLength(lockedPart(tmp)) > 44) fail('the temp folder\'s path is too long for Claude Code');

  // The folders a job may write must be its alone: none holds another, nor a place that is never the job's.
  const real = Object.fromEntries(Object.entries({ wt, job, main, git, record, state, house, tmp }).map(([k, p]) => [k, realOf(p)]));
  if (real.tmp !== tmp) fail('the temp folder is not where it says');
  for (const k of ['wt', 'job', 'tmp']) {
    if (tooWideRoot(real[k], { stateDir: state }) || inside(real.house, real[k])) fail('a folder of the job\'s is too wide');
    for (const other of ['wt', 'job', 'tmp', 'main', 'git', 'state']) if (k !== other && inside(real[other], real[k])) fail('a folder of the job\'s holds another place');
    if (inside(real[k], real.state) || inside(real[k], real.git)) fail('a folder of the job\'s is inside a place it must not change');
  }
  for (const k of ['job', 'tmp']) if (inside(real[k], real.main)) fail('a folder of the job\'s is inside the repository\'s checkout');
  ownFolder(tmp, 'the temp folder');
  const inTemp = [lockedPart(tmp), scratchOf(tmp)].map((d) => ownFolder(d, 'the temp folder'));

  const parts = branch.split('/');
  const leaf = parts.at(-1);
  const heads = parts.slice(0, -1);
  for (const top of ['refs/heads', 'logs/refs/heads']) {
    let at = path.join(git, top);
    for (const p of [null, ...heads]) {
      if (p !== null) at = path.join(at, p);
      fs.mkdirSync(at, { recursive: true });
      folder(at, 'a branch folder in the repository');
    }
  }

  // Starbase makes, removes and copies in <job>/evidence while it records: the job writes its specs there and nothing else.
  const evidence = path.join(job, 'evidence');
  fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
  folder(evidence, 'the job\'s evidence folder');
  fs.mkdirSync(path.join(evidence, 'specs'), { recursive: true, mode: 0o700 });
  folder(path.join(evidence, 'specs'), 'the job\'s specs folder');

  // Starbase writes what its own checks said there (runner/auto-checks.js): there before any session, and never the job's.
  const checks = path.join(job, 'checks');
  fs.mkdirSync(checks, { recursive: true, mode: 0o700 });
  folder(checks, 'the job\'s checks folder');

  const writable = [wt, job, record, ...inTemp];
  const allowWrite = unique([...writable, `${git}/objects`, `${git}/logs/refs/heads/${branch}`, `${git}/refs/heads/${branch}`, `${git}/refs/heads/${branch}.lock`, `${git}/packed-refs.lock`].flatMap(both));

  // ---- never written ----
  const denyWrite = ['/tmp/claude', '/private/tmp/claude']; // Claude Code opens these for every session
  for (const w of both(wt)) denyWrite.push(...['.git', '.claude', '.mcp.json'].map((n) => `${w}/${n}`));
  for (const d of unique([wt, job, ...inTemp].flatMap(both))) denyWrite.push(`${d}/**/.git`);
  for (const j of both(job)) denyWrite.push(`${j}/options.json`, `${j}/auto-log.md`, `${j}/checks`);
  // By the first letter, to be short: no name Starbase uses there (a commit, evidence.json, playwright.config.mjs) shares it with specs.
  for (const j of both(job)) denyWrite.push(`${j}/evidence/${notOneOf(['s']).slice(0, -1)}${BEYOND_ASCII.slice(1)}*`); // the folder itself is pinned by it
  for (const r of both(record)) denyWrite.push(`${r}/commondir`);
  for (const g of both(git)) {
    denyWrite.push(`${g}/**/.git`, `${g}/objects/pack`, `${g}/objects/info`);
    for (const top of ['refs/heads', 'logs/refs/heads']) denyWrite.push(pin([g, top, ...heads].join('/')));
  }
  // Short for the prompt they are put in: in any folder of the repository's name, wherever it is (it is the only one the lock opens).
  const g = `/**/${gitName}/`;
  denyWrite.push(...['gitdir', 'config.*', 'hooks', 'FETCH_HEAD', 'modules'].map((n) => `${g}worktrees/*/${n}`));
  denyWrite.push(...allBut(g, ['objects', 'logs', 'refs', 'worktrees', 'packed-refs.lock']), ...allBut(`${g}refs/`, ['heads']));
  // Reflogs by their first letter: HEAD's, and those of remotes, tags and the stash (no name git uses shares it).
  for (const [dir, name] of [['logs/', 'refs'], ['logs/refs/', 'heads']]) denyWrite.push(`${g}${dir}${notOneOf([name[0]])}*`, `${g}${dir}${BEYOND_ASCII}*`);
  // Every branch but the job's, and their reflogs (refs/heads and logs/refs/heads at once), then every other worktree's record.
  let start = `${g}**/heads/`;
  for (const h of heads) { denyWrite.push(...allBut(start, [h])); start += `${h}/`; }
  denyWrite.push(...allBut(start, [leaf, `${leaf}.lock`]), ...allBut(`${g}worktrees/`, [id]));

  // ---- read: closed, but for these ----
  const claude = path.join(house, '.claude');
  const skills = (readRoots ?? [path.join(claude, 'skills'), path.join(claude, 'agents')]).map((r) => usable(r, 'a skills folder'));
  for (const r of unique(skills.flatMap(both))) if (inside(r, house)) denyWrite.push(r); // additional folders of a session are opened for writing
  const secret = [state, ...SECRET_DIRS.map((n) => path.join(house, n)), claude, path.join(house, 'Library'), main];
  const allowRead = unique([
    ...[wt, job, git, tmp].flatMap(both),
    ...gitSettings(house, git).flatMap(both),
    ...programFolders(house, { execPath, searchPath, closed: secret }),
    // Of the transcripts, only this session's own tool-results (final fix wave, item 6): never another session's in the same folder.
    ...CLAUDE_READ.map((n) => `${claude}/${n}`), ...skills, ...(typeof sessionId === 'string' && /^[\w-]{1,100}$/.test(sessionId) ? [`${claude}/projects/${wt.replace(/[^A-Za-z0-9]/g, '-')}/${sessionId}/tool-results`] : []),
    ...landingsOf(skills, house, secret), ...whereGitIs(),
  ]);
  const denyRead = unique([...both(house), ...CLOSED, `${house}/.config/git/credentials`, ...[wt, job, tmp].flatMap((d) => settingsFiles(d, trackedSamples(git)))]); // every folder the job writes: a folder holding one may be moved to another
  const held = [wt, job, git, tmp].flatMap(both);
  const jobs = otherJobs.map((j) => usable(j, 'another job\'s folder')).filter((j) => !sameReal(j, job));
  if (jobs.flatMap(both).some((j) => held.some((h) => inside(h, j)))) fail('another job\'s folder holds this one\'s');
  const never = [state, main, ...jobs, ...otherCheckouts.map((c) => usable(c, 'another checkout')).filter((c) => !sameReal(c, wt)), ...secretPaths.map((s) => usable(s, 'a secret place'))];
  for (const p of unique(never.flatMap(both))) {
    if (held.some((h) => inside(h, p)) && !sameReal(p, main)) fail('a folder of the job\'s is inside a place it must not read');
    const open = [...allowRead, ...allowWrite].some((a) => inside(p, a));
    if (open || !denyRead.some((d) => inside(p, d))) denyRead.push(p);
    if (open) denyWrite.push(p);
  }

  return {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false, // nothing leaves the lock (ruling 8)
    excludedCommands: [],
    enableWeakerNestedSandbox: false,
    enableWeakerNetworkIsolation: false,
    allowAppleEvents: false,
    network: {
      allowedDomains: [...LOCK_DOMAINS],
      strictAllowlist: true,
      allowLocalBinding: false, // true would open Postgres
      allowUnixSockets: [],
      allowAllUnixSockets: false,
      allowMachLookup: ['com.apple.trustd.agent'],
    },
    filesystem: { disabled: false, allowWrite, denyWrite: unique(denyWrite), denyRead, allowRead },
    credentials: { envVars: unique([...HIDDEN_ENV, ...SIGN_IN_NAMES]).map((name) => ({ name, mode: 'deny' })) },
  };
}
