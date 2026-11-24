// The locked workspace's settings: the `sandbox` option an unattended (Auto) job's session gets, and the helpers for the
// few commands that leave it. Inside the lock macOS limits what a command can write, read and reach; nothing is judged.
// So the rule of this file: code inside the lock is hostile (a package's install script, a test the job wrote), and
// whatever it leaves behind must do nothing outside the lock either. When something can't be told, it throws: a job
// whose lock can't be made does not run.
//
//   lockFor(places)            the sandbox option (dashboard/test/helpers/lock-profile.js shows what Claude Code makes of it)
//   outsideLine(command)       a line made only of cd, git fetch|push|ls-remote and gh, which may leave the lock; else null
//   outsideEnvPrefix(places)   what is put in front of such a line: git pinned to the job's repository, hooks and helpers off
//   checkGitPointers(places)   the worktree's own pointers into the repository still say what they said; null or why not
//   lockedEnv(env, { scratch }) the session's environment without tokens, with its caches and temp files in scratch
//   scratchFor({ home, featureDir })  the job's scratch folder: its temp files and package caches
//
// The ways out that were considered, and what closes each:
//   - Claude Code lets a session whose folder is a git worktree write the repository's WHOLE .git folder, whatever
//     allowWrite says. So the write list is not the limit; denyWrite is. It names everything in .git but the job's own:
//     "every branch but feature/x" is a set of globs (allBut), since a denied place always wins over an allowed one.
//   - The worktree's .git file, its record's commondir and gitdir (git reads its settings, and so its programs, where they
//     point): never writable, checked before each outside line, and that line's git is told the real folders.
//   - A .git anywhere below the worktree (a nested repository, a submodule): git, Starbase's and the person's, goes into it
//     and runs its settings' programs, so none can be made. .gitmodules can't be written either (Claude Code's own rule).
//   - Git's settings, hooks, info/attributes, modules, refs/replace, packed-refs, every other branch, every other
//     worktree's record, and the reflogs: an unlocked git writes a reflog through a link, so only the branch's own is open.
//     FETCH_HEAD for the same reason: an outside fetch would write through a link put there.
//   - objects/pack and objects/info (alternates, commit-graph): a commit needs neither. Loose objects must be writable;
//     fetch.unpackLimit=1 keeps what an outside line fetches in packs. Left open: locked code can spoil a
//     loose object of another job's, and git does not check a blob it checks out.
//   - Renaming a folder to change what is in it: Claude Code refuses to move or remove a denied path and every folder
//     above it; `pin` adds that to a folder whose denials are globs starting higher up.
//   - A folder that has to be made inside .git (refs/heads/feature): refused by the same rule, so lockFor makes it.
//   - The worktree's .claude and .mcp.json (hooks, servers), skills, agents and everything else in ~/.claude.
//   - Shared caches: code left in ~/.npm/_npx or ~/.cache/prisma is run later, outside the lock. They are not writable;
//     each job has its own in its scratch folder, and its own temp folder there, since Claude Code's shared one holds
//     other sessions' files.
//   - Links: a link is judged where it lands; hard links are refused. Letter case: the sandbox compares paths without
//     case, so .CLAUDE is .claude. /private: every path is given as written and as it really is.
//   - A path that isn't there yet: denied as a name, or by a glob.
//   - An outside line that names another program (git -c, --upload-pack, a pipe, $(...)), a remote that is a path (its
//     hooks would run), a file to write, or a submodule to go into: not an outside line, or turned off by the prefix.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SIGN_IN_NAMES } from './approver.js';
import { NEVER_JOB_BRANCH } from './auto-context.js';
import { SECRET_DIRS, SECRET_FILES, tooWideRoot } from './auto-rules.js';
import { GC_STATE_FOLDER, OLD_STATE_FOLDER } from './state-folder.js';

const fail = (why) => { throw new Error(`The locked workspace can't be made: ${why}.`); };
const fold = (x) => (process.platform === 'darwin' ? String(x).toLowerCase() : String(x));
const inside = (p, dir) => { const rel = path.relative(fold(dir), fold(p)); return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };
const unique = (list) => [...new Set(list)];

// ---------- paths ----------

/** An absolute path the sandbox's rules can be written for: no glob signs, no control characters. Its trailing slash is dropped. */
function usable(p, what) {
  // eslint-disable-next-line no-control-regex
  if (typeof p !== 'string' || !path.isAbsolute(p) || p.length > 1024 || /[\u0000-\u001f\u007f*?[\]]/.test(p) || p.split('/').includes('..')) fail(`${what} is not a path it can be written for`);
  return path.resolve(p);
}
/** Where a path really is: the real path of its deepest folder that exists, with the rest added. */
function realOf(p) {
  const rest = [];
  for (let cur = p; ; cur = path.dirname(cur)) {
    try { return path.join(fs.realpathSync.native(cur), ...rest); } catch (err) {
      if (cur === path.dirname(cur) || (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR')) return fail(`${p} can't be read`);
      rest.unshift(path.basename(cur));
    }
  }
}
/** A path as written and as it really is. */
const both = (p) => unique([p, realOf(p)]);
/** A folder that is there and is no link: its path. */
function folder(p, what) {
  const at = usable(p, what);
  let stat = null;
  try { stat = fs.lstatSync(at); } catch { fail(`${what} is not there`); }
  if (!stat.isDirectory()) fail(`${what} is not a folder`);
  return at;
}
const namesIn = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };

// ---------- "everything here but these", as globs ----------

const PLAIN_NAME = /^[A-Za-z0-9._-]+$/;
// One character that is none of `chars` (lower case: the sandbox compares without case). The sandbox's globs have no "not",
// so it is the ranges left over; never a range ending in - (it would not be read as one).
function notOneOf(chars) {
  const skip = new Set(chars);
  const ranges = [];
  let from = null;
  for (let c = 0x20; c <= 0x7f; c++) {
    const out = c === 0x7f || skip.has(String.fromCharCode(c)) || c === 0x2d || c === 0x2f;
    if (!out && from === null) from = c;
    if (out && from !== null) { ranges.push([from, c - 1]); from = null; }
  }
  const text = ranges.map(([a, b]) => (a === b ? String.fromCharCode(a) : `${String.fromCharCode(a)}-${String.fromCharCode(b)}`)).join('');
  return `[${skip.has('-') ? '' : '-'}${text}\u00a0-\u{100000}]`;
}
/**
 * Globs that match every name right after `start` (a path's text, ending in /) but these names. A name is told apart at
 * each of its characters; a shorter one by its last.
 */
export function allBut(start, names) {
  for (const n of names) if (!PLAIN_NAME.test(n)) fail(`${n} has a character its rules can't be written for`);
  const keep = unique(names.map((n) => n.toLowerCase()));
  const out = new Set();
  const lasts = unique(keep.map((n) => n.at(-1)));
  out.add(`${start}*${notOneOf(lasts)}`);
  const prefixes = unique(keep.flatMap((n) => [...n].map((_, i) => n.slice(0, i)).concat(n)));
  for (const p of prefixes) {
    const next = unique(keep.filter((n) => n.startsWith(p) && n.length > p.length).map((n) => n[p.length]));
    out.add(`${start}${p}${notOneOf(next)}*`);
    if (p && !keep.includes(p) && lasts.includes(p.at(-1))) out.add(`${start}${p}`);
  }
  return [...out];
}
/** The same, coarser and shorter: by the first letter, and the names there now that share it. */
function allButRoughly(dir, names, known = []) {
  const firsts = unique(names.map((n) => n[0].toLowerCase()));
  const kept = new Set(names.map((n) => n.toLowerCase()));
  const near = unique([...known, ...namesIn(dir)]).filter((n) => firsts.includes(n[0]?.toLowerCase()) && !kept.has(n.toLowerCase()) && !/[*?[\]]/.test(n));
  return [`${dir}/${notOneOf(firsts)}*`, ...near.map((n) => `${dir}/${n}`)];
}
/** Keeps a folder (and every folder above it) from being moved or removed: a denied name in it that nothing uses. */
const pin = (dir) => `${dir}/[~]*`;

// ---------- git's pointers ----------

/** One line of a small plain file (no link), or null. */
function lineOf(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) return null;
    const text = fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '');
    return text.includes('\n') || text.includes('\0') ? null : text;
  } catch { return null; }
}
const sameReal = (a, b) => { try { return fold(fs.realpathSync.native(a)) === fold(fs.realpathSync.native(b)); } catch { return false; } };

/**
 * Do the worktree's .git file and its record in the repository still say what they said? null, or why not. An outside line
 * runs only when they do.
 */
export function checkGitPointers({ worktree, gitDir, gitCommonDir } = {}) {
  try {
    for (const p of [worktree, gitDir, gitCommonDir]) if (typeof p !== 'string' || !path.isAbsolute(p)) return 'the job\'s git folders are not known';
    for (const [p, what] of [[worktree, 'the worktree'], [gitDir, 'the worktree\'s record'], [gitCommonDir, 'the repository\'s git folder']]) {
      if (!fs.lstatSync(p).isDirectory()) return `${what} is not a folder any more`;
    }
    if (!sameReal(path.dirname(gitDir), path.join(gitCommonDir, 'worktrees'))) return 'the worktree\'s record is not the repository\'s own';
    const pointer = lineOf(path.join(worktree, '.git'));
    if (!pointer?.startsWith('gitdir: ') || !sameReal(path.resolve(worktree, pointer.slice(8)), gitDir)) return 'the worktree\'s .git file does not point where it did';
    const common = lineOf(path.join(gitDir, 'commondir'));
    if (!common || !sameReal(path.resolve(gitDir, common), gitCommonDir)) return 'the worktree\'s commondir does not point where it did';
    const back = lineOf(path.join(gitDir, 'gitdir'));
    if (!back || !sameReal(path.dirname(path.resolve(gitDir, back)), worktree) || path.basename(back) !== '.git') return 'the repository does not know this worktree any more';
    if (lineOf(path.join(gitDir, 'HEAD')) === null) return 'the worktree\'s HEAD is not a plain file';
    // Files an outside git writes: never through a link.
    for (const n of ['FETCH_HEAD', 'config.worktree', 'logs', 'logs/HEAD']) {
      let stat = null;
      try { stat = fs.lstatSync(path.join(gitDir, n)); } catch (err) { if (err?.code !== 'ENOENT') return `the worktree's ${n} can't be read`; }
      if (stat && (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1) || (!stat.isFile() && n !== 'logs'))) return `the worktree's ${n} is not a plain file`;
    }
    return null;
  } catch { return 'the job\'s git folders can\'t be read'; }
}

// ---------- the session's environment ----------

/** Variables a locked session never has, beside every name that ends like a secret's. */
export const HIDDEN_ENV = Object.freeze([
  'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GITHUB_PAT', 'GH_PAT', 'GIT_ASKPASS', 'SSH_ASKPASS',
  'NPM_TOKEN', 'NODE_AUTH_TOKEN', 'NPM_CONFIG__AUTH', 'VERCEL_TOKEN', 'CLICKUP_TOKEN', 'ORBIT_TOKEN', 'OPENAI_API_KEY',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE', 'AWS_SHARED_CREDENTIALS_FILE', 'GOOGLE_APPLICATION_CREDENTIALS', 'AZURE_CREDENTIALS',
  'DATABASE_URL', 'DIRECT_URL', 'SHADOW_DATABASE_URL', 'POSTGRES_URL', 'REDIS_URL', 'MONGODB_URI', 'PGPASSWORD', 'PGPASSFILE', 'PGSERVICEFILE', 'PGUSER', 'PGHOST', 'PGHOSTADDR', 'MYSQL_PWD',
  'DOCKER_AUTH_CONFIG', 'KUBECONFIG', 'SENTRY_DSN', 'SLACK_WEBHOOK_URL',
]);
const SECRET_ENV = /(TOKEN|SECRET|PASSWORD|API_KEY|_KEY)$/i;
const SIGN_IN_IN_URL = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]*:[^/\s@]+@/i;

/**
 * The environment a locked session starts with: no token, password or key but Claude Code's own sign-in (which its Bash
 * commands don't see: lockFor's credentials). Nor anything whose value is an address with a password in it.
 * scratch: the job's scratch folder (scratchFor); the session's temp files and package caches are put there, and git is
 * told not to clean up by itself (the lock has no place for it).
 */
export function lockedEnv(env = process.env, { scratch = null } = {}) {
  const hidden = new Set(HIDDEN_ENV);
  const out = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    if (typeof value !== 'string') continue;
    const upper = name.toUpperCase();
    if (!SIGN_IN_NAMES.includes(name)) {
      if (hidden.has(upper) || SECRET_ENV.test(name)) continue;
      if (SIGN_IN_IN_URL.test(value) && !upper.endsWith('_PROXY')) continue;
    }
    out[name] = value;
  }
  if (scratch === null) return out;
  const at = usable(scratch, 'the scratch folder');
  for (const name of Object.keys(out)) if (/^(npm_config_cache|claude_tmpdir)$/i.test(name)) delete out[name];
  Object.assign(out, { CLAUDE_CODE_TMPDIR: path.join(at, 'tmp'), TMPDIR: path.join(at, 'tmp'), npm_config_cache: path.join(at, 'npm'), XDG_CACHE_HOME: path.join(at, 'cache') });
  return withGitSettings(out, [['gc.auto', '0'], ['maintenance.auto', 'false']]);
}
function withGitSettings(env, pairs) {
  const had = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10);
  const n = Number.isInteger(had) && had > 0 ? had : 0;
  pairs.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${n + i}`] = k; env[`GIT_CONFIG_VALUE_${n + i}`] = v; });
  env.GIT_CONFIG_COUNT = String(n + pairs.length);
  return env;
}

/** The job's scratch folder: its own temp files and package caches, outside every folder another job or the person uses. */
export function scratchFor({ home = os.homedir(), featureDir }) {
  const at = usable(featureDir, 'the job\'s folder');
  const name = path.basename(at).replace(/[^A-Za-z0-9-]/g, '-').slice(0, 24);
  return path.join(usable(home, 'the home folder'), 'Library', 'Caches', 'starbase-lock', `${name}-${crypto.createHash('sha256').update(fold(realOf(at))).digest('hex').slice(0, 8)}`);
}

// ---------- the lock ----------

/** The sites a locked command reaches: npm's registry, Prisma's engines, Google's fonts. */
export const LOCK_DOMAINS = Object.freeze(['registry.npmjs.org', '*.npmjs.org', 'binaries.prisma.sh', 'fonts.googleapis.com', 'fonts.gstatic.com']);

// Under the home folder, never read: beside what auto-rules.js calls secret, other programs' sign-ins.
const MORE_SECRET = [
  '.config/git/credentials', '.config/op', '.password-store', '.codex', '.copilot', '.airlock', OLD_STATE_FOLDER, GC_STATE_FOLDER,
  '.zshrc', '.zshrc.backup*', '.bashrc', '.env*', // a shell's start file often sets tokens; a command's own shell reads neither '.psql_history', '.pgpass', '.pg_service.conf', '.node_repl_history', '.viminfo', '.zsh_sessions',
  'Library/Cookies', 'Library/Safari', 'Library/Mail', 'Library/Messages', 'Library/Containers/com.apple.Safari', 'Library/Group Containers',
  ...['Google', 'Firefox', 'BraveSoftware', 'Microsoft Edge', 'Arc', 'Chromium', 'Vivaldi', 'com.operasoftware.Opera', 'Slack', 'Claude', 'Code', 'Cursor', '1Password', 'Bitwarden', 'com.apple.TCC', 'Postgres', 'gcloud'].map((n) => `Library/Application Support/${n}`),
];
// Under the home folder, never written: what a shell, git, npm, an editor or the login runs or reads for its settings.
const HOME_RUNS = ['.zshrc', '.zshenv', '.zprofile', '.zlogin', '.zlogout', '.bashrc', '.bash_profile', '.bash_login', '.profile', '.gitconfig', '.config', '.local', '.nvm', '.npm', '.cache', '.vscode', '.agents', 'bin', 'Library/LaunchAgents', 'Library/Preferences', 'Applications'];
// The files in a checkout that hold secrets, as globs: each covers names auto-rules.js calls secret (isSecretFileName), as few as can be.
export const SECRET_FILE_GLOBS = Object.freeze(['.env*', 'id_[re][sd]*', '*.[pk][e1][ym2]']);
// What of ~/.claude a command may read: the shell's own start (Claude Code reads it in each command), and the workflow.
const CLAUDE_READ = ['shell-snapshots', 'session-env', 'skills', 'agents', 'commands', 'plugins', 'rules'];

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

/** The checkouts git lists for this repository (its other worktrees), as they say themselves. */
function worktreesOf(gitCommonDir, own) {
  const out = [];
  for (const id of namesIn(path.join(gitCommonDir, 'worktrees'))) {
    if (fold(id) === fold(own)) continue;
    const back = lineOf(path.join(gitCommonDir, 'worktrees', id, 'gitdir'));
    if (back) out.push(path.dirname(path.resolve(gitCommonDir, 'worktrees', id, back)));
  }
  return out;
}

/**
 * The `sandbox` option for a locked job's session. Throws in plain words when a folder is missing, is not a real folder, or
 * the folders are not what a job's are (the worktree is not git's own, one holds another).
 *   worktree, featureDir      the job's worktree and private folder: the two places it may change
 *   mainCheckout, gitCommonDir, gitDir   the repository: its own checkout, its .git, this worktree's record in it
 *   branch                    the job's branch, the only one it may move
 *   stateDir, home            Starbase's own folder, the person's home folder
 *   otherCheckouts, otherJobs other checkouts (of this or another repository) and other jobs' private folders
 *   secretPaths               more places never read or written
 *   scratch                   the job's scratch folder, scratchFor's when left out. lockedEnv must be given the same one.
 * It makes the scratch folder and the branch's folders in .git: the sandbox refuses to make a folder above a denied path.
 */
export function lockFor({ worktree, featureDir, mainCheckout, gitCommonDir, gitDir, branch, stateDir, home, otherCheckouts = [], otherJobs = [], secretPaths = [], scratch = null } = {}) {
  const wt = folder(worktree, 'the worktree');
  const job = folder(featureDir, 'the job\'s folder');
  const main = folder(mainCheckout, 'the repository\'s checkout');
  const git = folder(gitCommonDir, 'the repository\'s git folder');
  const record = folder(gitDir, 'the worktree\'s record');
  const state = folder(stateDir, 'Starbase\'s folder');
  const house = folder(home, 'the home folder');
  if (house === '/') fail('the home folder is too wide');
  if (typeof branch !== 'string' || branch.length > 200 || !BRANCH.test(branch) || /\.\.|\.lock(\/|$)|\.(\/|$)/i.test(branch) || NEVER_JOB_BRANCH.test(branch)) fail('the branch is not a job\'s own');
  const pointers = checkGitPointers({ worktree: wt, gitDir: record, gitCommonDir: git });
  if (pointers) fail(pointers);
  if (fs.existsSync(path.join(git, 'reftable'))) fail('the repository keeps its branches in a form the lock has no rules for');

  const own = scratch === null ? scratchFor({ home: house, featureDir: job }) : usable(scratch, 'the scratch folder');

  // The folders a job may write must be its alone: none holds another, nor a place that is never the job's.
  const real = Object.fromEntries(Object.entries({ wt, job, main, git, record, state, house, own }).map(([k, p]) => [k, realOf(p)]));
  for (const k of ['wt', 'job', 'own']) {
    if (tooWideRoot(real[k], { stateDir: state }) || inside(real.house, real[k])) fail('a folder of the job\'s is too wide');
    for (const other of ['wt', 'job', 'own', 'main', 'git', 'state']) if (k !== other && inside(real[other], real[k])) fail('a folder of the job\'s holds another place');
    if (inside(real[k], real.state) || inside(real[k], real.git)) fail('a folder of the job\'s is inside a place it must not change');
  }
  for (const k of ['job', 'own']) if (inside(real[k], real.main)) fail('a folder of the job\'s is inside the repository\'s checkout');
  for (const d of [own, ...['tmp', 'npm', 'cache'].map((n) => path.join(own, n))]) { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); folder(d, 'the scratch folder'); }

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
  const id = path.basename(record);

  const allowWrite = [wt, job, record, own, `${git}/objects`, `${git}/logs/refs/heads/${branch}`, `${git}/refs/heads/${branch}`, `${git}/refs/heads/${branch}.lock`, `${git}/packed-refs.lock`];

  // ---- never written ----
  const denyWrite = [];
  for (const w of both(wt)) denyWrite.push(`${w}/.git`, `${w}/**/.git`, `${w}/.claude`, `${w}/.mcp.json`);
  for (const r of both(record)) denyWrite.push(...['commondir', 'gitdir', 'config.worktree', 'config.worktree.lock', 'hooks', 'FETCH_HEAD', 'modules'].map((n) => `${r}/${n}`));
  for (const g of both(git)) {
    denyWrite.push(...['config', 'hooks', 'info', 'modules', 'packed-refs', 'packed-refs.new', 'objects/pack', 'objects/info'].map((n) => `${g}/${n}`));
    denyWrite.push(...allButRoughly(g, ['objects', 'logs', 'refs', 'worktrees', 'packed-refs.lock'], ['ORIG_HEAD', 'lfs', 'logs.lock', 'rebase-merge', 'rebase-apply', 'rr-cache', 'reftable', 'REVERT_HEAD', 'REBASE_HEAD', 'packed-refs', 'packed-refs.new']));
    denyWrite.push(...allButRoughly(`${g}/refs`, ['heads']), ...allButRoughly(`${g}/logs`, ['refs']), ...allButRoughly(`${g}/logs/refs`, ['heads']));
    // Every branch but the job's, and their reflogs (refs/heads and logs/refs/heads at once), then every other worktree's record.
    let start = `${g}/**refs/heads/`;
    for (const h of heads) { denyWrite.push(...allBut(start, [h])); start += `${h}/`; }
    denyWrite.push(...allBut(start, [leaf, `${leaf}.lock`]));
    for (const top of ['refs/heads', 'logs/refs/heads']) denyWrite.push(pin([g, top, ...heads].join('/')));
    denyWrite.push(...allBut(`${g}/worktrees/`, [id]));
  }
  for (const j of both(job)) denyWrite.push(`${j}/options.json`, `${j}/auto-log.md`);
  denyWrite.push(...both(state));
  for (const h of both(house)) denyWrite.push(...[...HOME_RUNS, ...SECRET_DIRS, ...SECRET_FILES].map((n) => `${h}/${n}`));
  // ~/.claude but the way to the job's folder; other checkouts and other jobs' folders.
  const claude = path.join(house, '.claude');
  for (const c of both(claude)) {
    const way = [job, real.job].map((j) => path.relative(c, j).split(path.sep)).filter((x) => x[0] !== '..' && x[0] !== '');
    denyWrite.push(...(way.length && !way.some((x) => x.length < 2) ? allButRoughly(c, unique(way.map((x) => x[0])), ['file-history']) : [c]));
  }
  const checkouts = unique([main, ...otherCheckouts.map((c) => usable(c, 'another checkout')), ...worktreesOf(git, id).filter((c) => path.isAbsolute(c) && !/[*?[\]]/.test(c))]).filter((c) => !sameReal(c, wt));
  const held = [wt, real.wt, job, real.job, git, real.git, own, real.own];
  for (const c of unique(checkouts.flatMap(both))) {
    const way = held.filter((h) => inside(h, c)).map((h) => path.relative(c, h).split(path.sep)[0]);
    denyWrite.push(...(way.length ? allButRoughly(c, unique(way), []) : [c]));
  }
  const others = unique(otherJobs.map((j) => usable(j, 'another job\'s folder')).filter((j) => !sameReal(j, job)).flatMap(both));
  if (others.some((j) => held.some((h) => inside(h, j)))) fail('another job\'s folder holds this one\'s');
  const extra = unique(secretPaths.flatMap((s) => both(usable(s, 'a secret place'))));
  denyWrite.push(...others, ...extra);

  // ---- never read ----
  const houses = both(house);
  const homeSecrets = houses.flatMap((h) => [...SECRET_DIRS, ...SECRET_FILES].map((n) => `${h}/${n}`));
  const denyRead = [...homeSecrets, ...houses.flatMap((h) => MORE_SECRET.map((n) => `${h}/${n}`)), ...both(claude), ...both(state), ...others, ...extra];
  for (const c of unique(checkouts.flatMap(both))) denyRead.push(...SECRET_FILE_GLOBS.map((n) => `${c}/**/${n}`));
  // The folder the jobs' folders are in, when it is not in ~/.claude and holds nothing else of this job's.
  for (const d of both(path.dirname(job))) if (!both(claude).some((c) => inside(d, c)) && !houses.some((h) => inside(h, d)) && !held.some((h) => inside(h, d) && !inside(h, job) && !inside(h, real.job))) denyRead.push(d);
  // Claude Code's shared temp folders: other sessions' files. This job's are in its scratch folder.
  const uid = process.getuid?.();
  for (const t of unique(['/tmp/claude', ...(uid === undefined ? [] : [`/tmp/claude-${uid}`])].flatMap((x) => [x, `/private${x}`]))) {
    if (held.some((h) => inside(h, t))) continue;
    denyRead.push(t);
    denyWrite.push(t);
  }
  const places = path.join(claude, 'projects', wt.replace(/[^A-Za-z0-9]/g, '-'));
  const allowRead = unique([...both(job), ...both(claude).flatMap((c) => CLAUDE_READ.map((n) => `${c}/${n}`)), ...both(places)]);
  if (denyRead.some((d) => !/[*?[\]]/.test(d) && [wt, real.wt, git, real.git, own, real.own].some((h) => inside(h, d)))) fail('a folder of the job\'s is inside a place it must not read');

  return {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: true, // the lines outsideLine knows; the driver refuses every other (ruling 1)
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
    filesystem: { disabled: false, allowWrite: unique(allowWrite.flatMap(both)), denyWrite: unique(denyWrite), denyRead: unique(denyRead), allowRead },
    credentials: {
      files: unique(homeSecrets).map((p) => ({ path: p, mode: 'deny' })),
      envVars: unique([...HIDDEN_ENV, ...SIGN_IN_NAMES]).map((name) => ({ name, mode: 'deny' })),
    },
  };
}

// ---------- the lines that may leave the lock ----------

const MAX_LINE = 20_000;
/** "$(cat <<'EOF' … EOF)": a quoted delimiter, so the text is taken as it is. Only where a double quote opens. */
const HEREDOC = /"\$\(cat <<'(\w+)'\n([\s\S]*?)\n\1\n\)"/y;

/** The line's simple commands, each a list of words, or null when anything but plain words, quotes, && ; and newlines is in it. */
function wordsOf(line) {
  const commands = [[]];
  let word = null;
  let sep = null; // the separator in front of the command being read
  const endWord = () => { if (word !== null) { commands.at(-1).push(word); word = null; } };
  const endCommand = (by) => {
    endWord();
    if (!commands.at(-1).length) return by === '\n'; // an empty one: only a blank line may be
    commands.push([]);
    sep = by;
    return true;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return null;
      word = (word ?? '') + line.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      HEREDOC.lastIndex = i;
      const lifted = HEREDOC.exec(line);
      if (lifted) {
        if (lifted[2].split('\n').includes(lifted[1])) return null;
        word = (word ?? '') + lifted[2];
        i = HEREDOC.lastIndex - 1;
        continue;
      }
      word = word ?? '';
      for (i += 1; line[i] !== '"'; i++) {
        if (i >= line.length || line[i] === '$' || line[i] === '`') return null;
        if (line[i] === '\\') {
          if (!['"', '\\', '$', '`'].includes(line[i + 1])) return null;
          i += 1;
        }
        word += line[i];
      }
    } else if (c === ' ' || c === '\t') endWord();
    else if (c === '\\' && line[i + 1] === '\n') i += 1; // the line goes on, in the same word
    else if (c === '\n' || c === ';') {
      if (c === ';' && line[i + 1] === ';') return null;
      if (c === '\n' && !commands.at(-1).length && word === null) continue;
      if (!endCommand(c)) return null;
    } else if (c === '&' && line[i + 1] === '&') {
      if (!endCommand('&&')) return null;
      i += 1;
    } else if (/[0-9&]/.test(c) && word === null && (/^(2>&1|[12&]?>\/dev\/null)(?=[\s;&]|$)/.test(line.slice(i)))) {
      i += /^(2>&1|[12&]?>\/dev\/null)/.exec(line.slice(i))[0].length - 1;
    } else if (c === '>' && word === null && /^>\/dev\/null(?=[\s;&]|$)/.test(line.slice(i))) i += '>/dev/null'.length - 1;
    // Letters that mean nothing to a shell. Everything else (| & $ ` ( ) < > * ? [ ] { } ~ # ! ^ \ and control characters) is not plain.
    else if (/[A-Za-z0-9_./:@%+,=-]/.test(c) && !(c === '=' && word === null)) word = (word ?? '') + c;
    else return null;
  }
  endWord();
  if (!commands.at(-1).length) {
    commands.pop();
    if (sep === '&&') return null;
  }
  return commands;
}

const REMOTE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const REF = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_./-]*$/;
const GIT_FLAGS = {
  fetch: ['-p', '--prune', '-t', '--tags', '-n', '--no-tags', '-q', '--quiet', '-v', '--verbose', '--dry-run', '--progress', '--no-progress', '--no-recurse-submodules'],
  push: ['-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose', '-n', '--dry-run', '--porcelain', '--progress', '--no-progress', '--no-verify', '--no-recurse-submodules'],
  'ls-remote': ['--heads', '--branches', '-t', '--tags', '--refs', '-q', '--quiet', '--exit-code', '--symref'],
};
// Only flags on these lists (git takes a flag cut short, and some name a program to run), a remote by its name, and refs.
// A fetch may write only remote-tracking branches: one that names a local branch would move it outside the lock.
function gitLine(args) {
  let k = 0;
  while (k < args.length) {
    if (args[k] === '-C' && typeof args[k + 1] === 'string' && args[k + 1].startsWith('/')) k += 2;
    else if (args[k] === '--no-pager') k += 1;
    else break;
  }
  const sub = args[k];
  if (!Object.hasOwn(GIT_FLAGS, sub ?? '')) return null;
  const rest = args.slice(k + 1);
  const named = rest.filter((x) => !x.startsWith('-'));
  if (!rest.filter((x) => x.startsWith('-')).every((x) => GIT_FLAGS[sub].includes(x))) return null;
  const [remote, ...refs] = named;
  if (remote !== undefined && !REMOTE.test(remote)) return null;
  const ok = {
    fetch: (r) => { const [from, to, more] = r.replace(/^\+/, '').split(':'); return more === undefined && REF.test(from) && (to === undefined || (REF.test(to) && to.startsWith('refs/remotes/'))); },
    push: (r) => { const [from, to, more] = r.split(':'); return more === undefined && REF.test(from) && (to === undefined || REF.test(to)); },
    'ls-remote': (r) => /^[A-Za-z0-9*][A-Za-z0-9_./*-]*$/.test(r),
  }[sub];
  return refs.every(ok) ? `git-${sub}` : null;
}

const GH_LINES = {
  pr: ['create', 'view', 'list', 'status', 'checks', 'diff', 'edit', 'comment', 'ready'], issue: ['view', 'list', 'status'], repo: ['view'],
  run: ['view', 'list', 'watch'], workflow: ['view', 'list'], release: ['view', 'list'], label: ['list'], search: null, status: null, api: null, auth: ['status'],
};
const GH_TEXT = new Set(['--body', '-b', '--title', '-t', '--search', '-S', '--jq', '-q', '--template']);
// What to do is today's rules' to judge. Here: no gh command that starts a program, writes files, changes gh's own settings
// or signs in; no browser or editor; no other host; no file sent by gh api.
function ghLine(args) {
  const [group, action] = args;
  if (!Object.hasOwn(GH_LINES, group ?? '')) return null;
  if (GH_LINES[group] && !GH_LINES[group].includes(action)) return null;
  for (let k = 1; k < args.length; k++) {
    const x = args[k];
    if (group === 'auth' && k > 1) return null; // gh auth status, with nothing: some of its flags print the token
    if (group !== 'api') { // text: the next word, whatever it is, or the rest of this one
      if (GH_TEXT.has(x)) { k += 1; continue; }
      if (/^--(body|title|search|jq|template)=/.test(x)) continue;
    }
    if (/^--(web|editor|hostname|show-token|input|recover)(=|$)/.test(x)) return null;
    if (group !== 'api' && /^-[A-Za-z]*[we]/.test(x)) return null;
    const value = x.replace(/^--?[\w-]+=/, '');
    if (value.startsWith('//') || (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/^https:\/\/github\.com\//i.test(value))) return null;
    const repo = ['-R', '--repo'].includes(x) ? args[k + 1] ?? '' : /^(?:-R|--repo=)(.+)$/.exec(x)?.[1];
    if (repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(repo)) return null;
    const field = /^(-[A-Za-z]*F|--field)$/.test(x) ? args[k + 1] ?? '' : /^(?:-[A-Za-z]*F|--field=)(.+)$/.exec(x)?.[1];
    if (group === 'api' && field?.includes('=@')) return null;
  }
  return 'gh';
}

/**
 * Is this whole line made only of cd, git fetch, git push, git ls-remote and gh (ruling 1)? { programs: ['cd', 'gh', …] }
 * in the order first met, or null: then it is not an outside line and runs inside the lock. A line of cd alone is null.
 * Whether an outside line may run is today's rules' to say; this says only that nothing else is in it.
 */
export function outsideLine(command) {
  if (typeof command !== 'string' || command.length > MAX_LINE || command.includes('\0') || command.includes('\r')) return null;
  const commands = wordsOf(command);
  if (!commands || !commands.length || commands.length > 20) return null;
  const programs = [];
  for (const [name, ...args] of commands) {
    const p = name === 'cd' ? (args.length === 1 && args[0] && !args[0].startsWith('-') ? 'cd' : null)
      : name === 'git' ? gitLine(args)
        : name === 'gh' ? ghLine(args)
          : null;
    if (p === null) return null;
    if (!programs.includes(p)) programs.push(p);
  }
  return programs.some((p) => p !== 'cd') ? { programs } : null;
}

// What an outside line's git is told, over any settings file: no hook or helper program, no transport but https and ssh (a
// remote that is a path would run that repository's hooks), no submodule entered, nothing cleaned up, and what is
// fetched is kept in packs, which the lock can't write.
const OUTSIDE_GIT = [
  ['core.hooksPath', '/dev/null'], ['core.fsmonitor', 'false'],
  ['protocol.allow', 'never'], ['protocol.https.allow', 'always'], ['protocol.ssh.allow', 'always'], ['protocol.ext.allow', 'never'], ['protocol.file.allow', 'never'],
  ['fetch.recurseSubmodules', 'false'], ['push.recurseSubmodules', 'no'], ['submodule.recurse', 'false'], ['diff.ignoreSubmodules', 'all'],
  ['gc.auto', '0'], ['maintenance.auto', 'false'], ['fetch.unpackLimit', '1'], ['transfer.unpackLimit', '1'],
];
const quoted = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/**
 * What Starbase puts in front of an outside line (ruling 3): git, and the git gh starts, use the job's real repository and
 * folder whatever the worktree's .git file or the folder they run in says. Ends in '; '.
 */
export function outsideEnvPrefix({ gitDir, gitCommonDir, worktree } = {}) {
  const at = (p, what) => {
    // eslint-disable-next-line no-control-regex
    if (typeof p !== 'string' || !path.isAbsolute(p) || /[\u0000-\u001f\u007f]/.test(p)) throw new Error(`${what} is not a path.`);
    return quoted(path.resolve(p));
  };
  const set = [
    `GIT_DIR=${at(gitDir, 'The worktree\'s record')}`, `GIT_COMMON_DIR=${at(gitCommonDir, 'The repository\'s git folder')}`, `GIT_WORK_TREE=${at(worktree, 'The worktree')}`,
    `GIT_CONFIG_COUNT=${OUTSIDE_GIT.length}`, ...OUTSIDE_GIT.flatMap(([k, v], i) => [`GIT_CONFIG_KEY_${i}=${quoted(k)}`, `GIT_CONFIG_VALUE_${i}=${quoted(v)}`]),
    'GIT_TERMINAL_PROMPT=0', 'GIT_EDITOR=false', 'GIT_PAGER=cat', 'GH_PAGER=cat', 'GH_PROMPT_DISABLED=1', 'GH_NO_UPDATE_NOTIFIER=1',
  ];
  return `${set.map((x) => `export ${x}; `).join('')}unset GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_PARAMETERS GIT_NAMESPACE GIT_EXEC_PATH GIT_SSH GIT_SSH_COMMAND GIT_PROXY_COMMAND GIT_EXTERNAL_DIFF CDPATH; `;
}
