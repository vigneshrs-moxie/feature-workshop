// Read-only git: the commits on a job's branch and one commit's diff. And read-only GitHub (gh,
// at the end): a pull request's checks, its review comments and a failed check's log.
// Commands run through execFile (no shell) with validated arguments and a time limit.

import { execFile, execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';

// Every git command Starbase itself starts goes through execGit, execGitSync or runGit
// (dashboard/test/git-fsmonitor.test.js fails on any other). They turn off core.fsmonitor: that
// setting names a program git runs on a status, diff or commit, and a job folder's git settings are
// not trusted code. The git the Foreman and its crew run themselves is theirs, not this.
const NO_FSMONITOR = ['-c', 'core.fsmonitor=false'];

// A repository's hooks can be files of a job's worktree (Orbit's core.hooksPath is app/.husky/_), so a git Starbase starts
// to read or to fetch runs none: they are off for every command but the ones that write the person's or the job's work
// (a commit, a merge, a push and their like), whose hooks run as they always did. A fetch also goes into no submodule, and
// keeps what it brings in packs, which a locked job (lib/auto-lock.js) can't write.
const WITH_HOOKS = new Set(['push', 'commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'am', 'pull', 'checkout', 'switch', 'clone']);
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];
const FETCH_ONLY = ['-c', 'fetch.unpackLimit=1', '-c', 'fetch.recurseSubmodules=false'];

// A diff can start programs too: a textconv driver or an external diff named in the repository's settings and picked by a
// .gitattributes line, both of which a job's folder can hold (a bare repository made in its private folder, say). So every
// show, diff and log Starbase runs gets --no-textconv --no-ext-diff, put straight after the command's name.
const DIFFS = new Set(['show', 'diff', 'log', 'whatchanged', 'format-patch']);
const NO_DIFF_PROGRAMS = ['--no-textconv', '--no-ext-diff'];

/** Where the git command is in these arguments: the first word that is no option of git's own (-1 for none). */
function commandAt(args) {
  for (let k = 0; k < args.length; k++) {
    const x = String(args[k]);
    if (x === '-C' || x === '-c' || x === '--git-dir' || x === '--work-tree' || x === '--namespace') k += 1;
    else if (!x.startsWith('-')) return k;
  }
  return -1;
}
/** The git command in these arguments, or ''. */
const commandOf = (args) => { const k = commandAt(args); return k < 0 ? '' : String(args[k]); };
const settingsFor = (args) => {
  const command = commandOf(args);
  return [...NO_FSMONITOR, ...(WITH_HOOKS.has(command) ? [] : NO_HOOKS), ...(command === 'fetch' ? FETCH_ONLY : [])];
};
/** The arguments with the settings first, and a show, diff or log told to start no diff program. */
const argsFor = (args) => {
  const k = commandAt(args);
  const out = [...args];
  if (k >= 0 && DIFFS.has(String(args[k]))) out.splice(k + 1, 0, ...NO_DIFF_PROGRAMS);
  return [...settingsFor(args), ...out];
};

/** git through execFile (args, options, callback as execFile takes them), with core.fsmonitor off, and the hooks too unless the command is one of WITH_HOOKS. */
export function execGit(args, options, callback) {
  return execFile('git', argsFor(args), options, callback);
}

/** git through execFileSync (args, options), as execGit: its stdout. */
export function execGitSync(args, options) {
  return execFileSync('git', argsFor(args), options);
}

/**
 * The environment for gh, which can start git itself: core.fsmonitor off for every git it starts,
 * added after any GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n already there (none is overwritten).
 */
export function noFsmonitorEnv(base = process.env) {
  const count = Number.parseInt(base.GIT_CONFIG_COUNT ?? '', 10);
  const n = Number.isInteger(count) && count > 0 ? count : 0;
  return { ...base, GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: 'core.fsmonitor', [`GIT_CONFIG_VALUE_${n}`]: 'false' };
}

/** git as promisify(execFile) runs it, with core.fsmonitor off: { stdout, stderr }, or rejects with the error carrying both. */
export function runGit(args, options = {}) {
  return new Promise((resolve, reject) => {
    execGit(args, options, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stdout, stderr })) : resolve({ stdout, stderr })));
  });
}

const REF = /^(?!-)[\w./@{}^~-]{1,200}$/;
const SHA = /^[0-9a-f]{4,40}$/i;

function git(dir, args, { maxBuffer = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execGit(['-C', dir, ...args], { timeout: 15000, maxBuffer, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } }, (err, stdout) => {
      if (err) reject(err); else resolve(stdout);
    });
  });
}

// git prints C:/Users/... on Windows; path.resolve gives the C:\Users\... every other path here uses.
export async function isGitRepo(dir) {
  try {
    const top = (await git(dir, ['rev-parse', '--show-toplevel'])).trim();
    return top ? path.resolve(top) : null;
  } catch { return null; }
}

// The commit a branch or ref points at (full sha), or null when it can't be read.
export async function headOf(dir, ref) {
  if (!REF.test(ref)) return null;
  try { return (await git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim() || null; } catch { return null; }
}

// The newest commit that a and b both have (full sha): where a branch left main, say. null when git can't
// say (no such ref, nothing shared, an unexpected name), so a caller keeps the base it already had.
export async function mergeBase(dir, a, b) {
  if (!REF.test(a) || !REF.test(b)) return null;
  try { return (await git(dir, ['merge-base', a, b])).trim() || null; } catch { return null; }
}

// Where git keeps a repository's refs (a worktree shares its main checkout's), or null.
export async function commonDirOf(dir) {
  try {
    const out = (await git(dir, ['rev-parse', '--git-common-dir'])).trim();
    return out ? path.resolve(dir, out) : null;
  } catch { return null; }
}

// A stamp of the files that change when a branch moves (its reflog, its loose ref, packed-refs), read
// with three stats and no git: equal stamps, the same head. commonDir: commonDirOf's answer.
export async function refStamp(commonDir, branch) {
  if (!commonDir || !REF.test(branch)) return null;
  const parts = branch.split('/');
  const files = [path.join(commonDir, 'logs', 'refs', 'heads', ...parts), path.join(commonDir, 'refs', 'heads', ...parts), path.join(commonDir, 'packed-refs')];
  const stamps = await Promise.all(files.map((f) => fsp.stat(f).then((s) => `${s.mtimeMs}:${s.size}`, () => '-')));
  // None of them there (git's reftable format keeps refs elsewhere): no stamp, so nothing is kept on it.
  if (stamps.every((x) => x === '-')) return null;
  return stamps.join('|');
}

// Commits in base..head, newest first.
export async function commits(dir, { base, head = 'HEAD', limit = 100 }) {
  if (!REF.test(head) || (base && !REF.test(base))) throw new Error('Unexpected branch or commit name');
  const range = base ? `${base}..${head}` : head;
  const out = await git(dir, ['log', '--no-color', `--max-count=${limit}`, '--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e', range, '--']);
  return parseLog(out);
}

export function parseLog(out) {
  return out.split('\x1e').map((r) => r.trim()).filter(Boolean).map((r) => {
    const [sha, short, author, date, subject] = r.split('\x1f');
    return { sha, short, author, date, subject, step: /\[(S\d+[a-z]?)\]|^(S\d+[a-z]?)[:\s]/.exec(subject)?.slice(1).find(Boolean) ?? null };
  });
}

// One commit: message, changed files and the patch (trimmed for very large changes).
export async function show(dir, sha, { maxLines = 4000 } = {}) {
  if (!SHA.test(sha)) throw new Error('Unexpected commit id');
  const meta = await git(dir, ['show', '--no-color', '--no-patch', '--format=%H%x1f%an%x1f%aI%x1f%B', sha]);
  const [full, author, date, message] = meta.split('\x1f');
  const stat = await git(dir, ['show', '--no-color', '--format=', '--numstat', '--find-renames', sha]);
  const patch = await git(dir, ['show', '--no-color', '--format=', '--patch', '--find-renames', sha]);
  return { sha: full.trim(), author, date, message: (message ?? '').trim(), files: parseNumstat(stat), ...splitPatch(patch, maxLines) };
}

export function parseNumstat(out) {
  return out.split('\n').filter(Boolean).map((l) => {
    const [add, del, ...rest] = l.split('\t');
    return { path: rest.join('\t'), added: add === '-' ? null : Number(add), removed: del === '-' ? null : Number(del) };
  });
}

// Split a patch into per-file sections for display.
export function splitPatch(patch, maxLines = 4000) {
  const lines = patch.split('\n');
  const truncated = lines.length > maxLines;
  const files = [];
  let cur = null;
  for (const l of lines.slice(0, maxLines)) {
    const m = /^diff --git a\/(.+) b\/(.+)$/.exec(l);
    if (m) { cur = { path: m[2], lines: [] }; files.push(cur); continue; }
    if (!cur) continue;
    if (/^(index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename (from|to))/.test(l)) continue;
    cur.lines.push(l);
  }
  return { patchFiles: files, truncated, totalLines: lines.length };
}

// ---------- Read-only GitHub (gh) ----------
//
// What a job's pull request says: its checks, its review comments and the log of a failed check
// (lib/pr-feedback.js). Each helper takes a `gh` runner, gh(args) -> { ok, out, err }, the same
// shape lib/flow.js gatherRepo uses (tests pass a fake). Only reads: `gh pr view`, `gh run view`
// and `gh api` with --method GET; nothing here can post, edit or merge.

const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const RUN_ID = /^\d{1,20}$/;

/** A gh runner for this executable (default: gh on PATH): gh(args) -> { ok, out, err }. Never rejects. */
export function ghRunner(bin = 'gh', { timeout = 30000 } = {}) {
  // A .js stand-in (STARBASE_GH in tests) runs through node: Windows can't start a script directly.
  const viaNode = /\.[cm]?js$/i.test(bin);
  return (args) => new Promise((resolve) => {
    execFile(viaNode ? process.execPath : bin, viaNode ? [bin, ...args] : args, { timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: noFsmonitorEnv({ ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }) },
      (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout ?? ''), err: err ? String(stderr || err.message).split('\n')[0] : null }));
  });
}

const defaultGh = ghRunner();

function checkRepo(repo, number) {
  if (!REPO.test(String(repo ?? ''))) throw new Error('Unexpected GitHub repository name');
  if (number !== undefined && !(Number.isInteger(number) && number > 0)) throw new Error('Unexpected pull request number');
}

function readJson(res, what) {
  if (!res?.ok) throw new Error(`${what}: ${res?.err ?? 'gh failed'}`);
  try { return JSON.parse(res.out); } catch { throw new Error(`${what}: unreadable output`); }
}

const FAIL = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const PASS = new Set(['SUCCESS', 'NEUTRAL']);
const SKIP = new Set(['SKIPPED', 'STALE']);

/** One rollup entry (a CheckRun or a StatusContext) -> { name, state: fail | pass | skipped | pending, link, runId }. */
export function checkOf(c) {
  const word = String(c?.conclusion || c?.state || c?.status || '').toUpperCase();
  const state = FAIL.has(word) ? 'fail' : PASS.has(word) ? 'pass' : SKIP.has(word) ? 'skipped' : 'pending';
  const link = c?.detailsUrl ?? c?.targetUrl ?? null;
  const runId = /\/actions\/runs\/(\d+)/.exec(String(link ?? ''))?.[1] ?? null;
  return { name: String(c?.name ?? c?.context ?? 'a check'), state, link, runId };
}

/**
 * A PR's checks on its newest commit: { head: <sha> | null, checks: [{ name, state, link, runId }] }.
 * From `gh pr view <n> --repo <repo> --json statusCheckRollup,headRefOid`. Throws on a gh failure.
 */
export async function prChecks(repo, number, { gh = defaultGh } = {}) {
  checkRepo(repo, number);
  const data = readJson(await gh(['pr', 'view', String(number), '--repo', repo, '--json', 'statusCheckRollup,headRefOid']), 'gh pr view');
  const rollup = Array.isArray(data?.statusCheckRollup) ? data.statusCheckRollup : [];
  return { head: typeof data?.headRefOid === 'string' ? data.headRefOid : null, checks: rollup.map(checkOf) };
}

const ghGet = (gh, apiPath) => gh(['api', '--method', 'GET', apiPath]);
/** Every page of a list (`--paginate`: gh prints each page's array one after another). */
const ghGetAll = (gh, apiPath) => gh(['api', '--method', 'GET', apiPath, '--paginate']);

/** One JSON value after another (gh api --paginate's output), as an array of the values; a lone array is itself. */
export function jsonPages(text) {
  const out = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[' || ch === '{') { if (depth++ === 0) start = i; }
    else if (ch === ']' || ch === '}') { if (--depth === 0) out.push(JSON.parse(text.slice(start, i + 1))); }
  }
  if (depth !== 0) throw new Error('unfinished JSON');
  return out;
}
/** A paginated list read whole: every page's items in order. Throws on a gh failure or unreadable output. */
function readPages(res, what) {
  if (!res?.ok) throw new Error(`${what}: ${res?.err ?? 'gh failed'}`);
  try { return jsonPages(res.out).flatMap((page) => (Array.isArray(page) ? page : [page])); } catch { throw new Error(`${what}: unreadable output`); }
}

/**
 * A PR's review comments (on a line of a file) and its reviews that have a body, oldest first:
 * [{ id, kind: 'line' | 'review', author, bot, file, line, body, link, at }], a line comment also with
 * replyTo ('c<id>' of its thread's first comment, or null), hunk (GitHub's diff_hunk) and outdated, a review
 * with reviewState (APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED). From
 * `gh api repos/<repo>/pulls/<n>/comments` and `.../reviews`. Throws on a gh failure.
 */
export async function prComments(repo, number, { gh = defaultGh } = {}) {
  checkRepo(repo, number);
  const lineComments = readPages(await ghGetAll(gh, `repos/${repo}/pulls/${number}/comments?per_page=100`), 'gh api comments');
  const reviews = readPages(await ghGetAll(gh, `repos/${repo}/pulls/${number}/reviews?per_page=100`), 'gh api reviews');
  const who = (u) => ({ author: String(u?.login ?? 'someone'), bot: u?.type === 'Bot' || /\[bot\]$/i.test(String(u?.login ?? '')) });
  const out = [];
  for (const c of Array.isArray(lineComments) ? lineComments : []) {
    if (!String(c?.body ?? '').trim()) continue;
    out.push({ id: `c${c.id}`, kind: 'line', ...who(c.user), file: c.path ?? null, line: Number.isInteger(c.line) ? c.line : Number.isInteger(c.original_line) ? c.original_line : null, body: String(c.body), link: c.html_url ?? null, at: c.created_at ?? null,
      replyTo: Number.isInteger(c.in_reply_to_id) ? `c${c.in_reply_to_id}` : null, hunk: typeof c.diff_hunk === 'string' ? c.diff_hunk : null, outdated: !Number.isInteger(c.line) });
  }
  for (const r of Array.isArray(reviews) ? reviews : []) {
    if (!String(r?.body ?? '').trim()) continue;
    out.push({ id: `r${r.id}`, kind: 'review', ...who(r.user), file: null, line: null, body: String(r.body), link: r.html_url ?? null, at: r.submitted_at ?? null, reviewState: typeof r.state === 'string' ? r.state : null });
  }
  return out.sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')));
}

/**
 * A PR's conversation comments (the PR's own thread, not on a line), oldest first:
 * [{ id: 'i<id>', kind: 'conversation', author, bot, file: null, line: null, body, link, at }]. From
 * `gh api repos/<repo>/issues/<n>/comments` (lib/pr-comments.js). Throws on a gh failure.
 */
export async function prConversation(repo, number, { gh = defaultGh } = {}) {
  checkRepo(repo, number);
  const list = readPages(await ghGetAll(gh, `repos/${repo}/issues/${number}/comments?per_page=100`), 'gh api issue comments');
  const who = (u) => ({ author: String(u?.login ?? 'someone'), bot: u?.type === 'Bot' || /\[bot\]$/i.test(String(u?.login ?? '')) });
  return (Array.isArray(list) ? list : []).filter((c) => c?.id && String(c?.body ?? '').trim())
    .map((c) => ({ id: `i${c.id}`, kind: 'conversation', ...who(c.user), file: null, line: null, body: String(c.body), link: c.html_url ?? null, at: c.created_at ?? null }))
    .sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')));
}

/** The last `lines` lines of a run's failed steps (`gh run view <id> --repo <repo> --log-failed`), as one string. Throws on a gh failure. */
export async function failedLog(repo, runId, { lines = 80, gh = defaultGh } = {}) {
  checkRepo(repo);
  if (!RUN_ID.test(String(runId ?? ''))) throw new Error('Unexpected run id');
  const res = await gh(['run', 'view', String(runId), '--repo', repo, '--log-failed']);
  if (!res?.ok) throw new Error(`gh run view: ${res?.err ?? 'gh failed'}`);
  // eslint-disable-next-line no-control-regex
  const all = res.out.replace(/\u001b\[[0-9;]*m/g, '').replace(/\r/g, '').split('\n');
  while (all.length && !all.at(-1).trim()) all.pop();
  return all.slice(-Math.max(1, lines)).join('\n');
}

/** The GitHub login gh is signed in as (`gh api user`), or null. */
export async function ghLogin({ gh = defaultGh } = {}) {
  try { return readJson(await ghGet(gh, 'user'), 'gh api user')?.login ?? null; } catch { return null; }
}

// ---------- A job's commits with their files (Part 3, Task 4) ----------

const LOG_LIMIT_MAX = 1000;

/**
 * Commits in base..head, newest first, as commits() gives them, each with the files it changed:
 * files: [{ path, added, removed, isNew }] (added and removed null for a binary file). One read-only
 * `git log --numstat --summary` (no textconv or external diff drivers), at most `limit` commits;
 * renames read as a new file and a removed one.
 * Throws as commits() does (a bad name, no repository, a ref that isn't there).
 */
/** How many commits a job's list shows (newest first); a branch with more is cut there. */
export const COMMITS_LISTED = 100;

export async function commitsWithFiles(dir, { base, head = 'HEAD', limit = COMMITS_LISTED } = {}) {
  if (!REF.test(head) || (base && !REF.test(base))) throw new Error('Unexpected branch or commit name');
  const max = Number.isInteger(limit) && limit > 0 ? Math.min(limit, LOG_LIMIT_MAX) : 100;
  const range = base ? `${base}..${head}` : head;
  const out = await git(dir, ['-c', 'core.quotePath=false', 'log', '--no-color', '--no-textconv', '--no-ext-diff', '--no-renames', '--numstat', '--summary', `--max-count=${max}`, '--format=%x1e%H%x1f%h%x1f%an%x1f%aI%x1f%s', range, '--']);
  return parseLogWithFiles(out);
}

/** commitsWithFiles' output: each record starts with \x1e, its header line, then numstat and summary lines. */
export function parseLogWithFiles(out) {
  return String(out ?? '').split('\x1e').slice(1).map((record) => {
    const [header, ...lines] = record.split('\n');
    const [commit] = parseLog(`${header}\x1e`);
    const created = new Set();
    const stat = [];
    for (const l of lines) {
      const m = /^ create mode \d+ (.+)$/.exec(l);
      if (m) created.add(m[1]);
      else if (/^(\d+|-)\t(\d+|-)\t/.test(l)) stat.push(l);
    }
    return { ...commit, files: parseNumstat(stat.join('\n')).map((f) => ({ ...f, isNew: created.has(f.path) })) };
  }).filter((c) => c.sha);
}
