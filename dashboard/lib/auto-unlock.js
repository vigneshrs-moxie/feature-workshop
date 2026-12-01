// A clean worktree when the lock drops (hands-off Auto, final review). What locked code leaves in its worktree must never run
// unlocked: a gitignored hook file, a program planted in node_modules/.bin, a rebase left half done with exec lines in it, a
// HEAD that names main. So when a locked job's Auto ends, Starbase swaps the job's worktree for a fresh one before anything
// runs there unlocked:
//
//   1. the job's branch is read from git's own files: a plain commit (a loose file of one line, or packed-refs), never a link
//      or a ref that names another, and the recorded base must be in its history (a rebase onto a newer main keeps it there);
//   2. the old folder is renamed aside into Starbase's state folder (its .git file renamed to .git-locked, so no git runs there:
//      copy files out of it to recover work that was not committed, never run git in it), <stateDir>/locked-leftovers/<slug>-<time>/folder, and the
//      worktree's git record (.git/worktrees/<id>, with its HEAD, index and any rebase, merge or sequencer state) goes with
//      it, as git-record. Nothing is deleted; no link is followed (a rename moves the name, never what it points at); the
//      state folder is on the same volume, or the rename fails and nothing moved;
//   3. a fresh worktree is made at the same path on the job's branch at its tip, with git's hooks, fsmonitor and submodules
//      off, so it holds only the branch's tracked files. A folder that is gone already (the job was closed with its
//      worktree removed) is not made again: only a record left behind goes aside.
//
// Committed work is never lost: the branch's ref is only read. Work not committed is in the old folder, kept. Where the ruling
// said `git worktree prune`, the record is moved aside instead: prune would delete it (and every other stale record the person
// has), and the record is the only place a commit made on a detached HEAD is still named.
//
// Before the swap, endLeftovers ends what the lock left running (second fix wave, A): a child that left the reply's process
// group (setsid, nohup) keeps the lock's old profile for life, and that profile could write the fresh worktree, its record and
// the private folder. A process of this user is the job's when its working folder is inside the job's lock temp folder, or
// inside its worktree and it has no terminal (a terminal's shell there is the person's, and is left and listed), or its
// environment names the lock temp folder (macOS's procargs2, read through ps -E). SIGTERM, then SIGKILL after five seconds;
// never Starbase's own process or its parents. This is best effort: a process that changed folder and cleared its
// environment is not found, and a list that can't be read ends nothing.
//
// Anything that can't be told is a throw, in words for the person, and the caller keeps the job locked. When the fresh
// worktree can't be made, what was moved is put back if it can be (the old folder, then its record), so the job is as it was.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { isJobBranch } from './auto-worktree.js';
import { runGit } from './git.js';

/** The folder in Starbase's state folder that keeps what a locked job left in its worktree. */
export const LEFTOVERS_DIR = 'locked-leftovers';

const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never', '-c', 'submodule.recurse=false', '-c', 'safe.bareRepository=explicit'];
const SHA = /^[0-9a-f]{40}$/;
const SLOW_MS = 180_000;
const NAME = /^[A-Za-z0-9][\w.-]{0,99}$/;

const fail = (why) => { throw new Error(why); };
const lstat = (p) => { try { return fs.lstatSync(p); } catch (err) { if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null; throw err; } };
const real = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };

/** git's own environment without anything that names another repository, and with no prompt. */
function gitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/.test(k)));
  return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
}

/** A small plain file's one line (no link, no pipe), or null. */
function lineOf(file) {
  const st = lstat(file);
  if (!st?.isFile() || st.size > 4096) return null;
  const text = fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  return text.includes('\n') ? null : text;
}

/**
 * The job's branch, read from git's files with no git: a loose ref that is a plain file of one commit, in plain folders, or
 * a packed-refs line (locked code can't write packed-refs). A link, a ref that names another ref, or anything else: null.
 */
export function plainBranchTip(gitCommonDir, branch) {
  const parts = branch.split('/');
  let at = path.join(gitCommonDir, 'refs', 'heads');
  for (const p of parts.slice(0, -1)) {
    at = path.join(at, p);
    const st = lstat(at);
    if (st === null) { at = null; break; }
    if (!st.isDirectory()) return null;
  }
  const file = path.join(gitCommonDir, 'refs', 'heads', ...parts);
  const st = at === null ? null : lstat(file);
  if (st !== null) {
    const line = lineOf(file);
    return line !== null && SHA.test(line) ? line : null;
  }
  const packed = lstat(path.join(gitCommonDir, 'packed-refs'));
  if (!packed?.isFile() || packed.size > 64 * 1024 * 1024) return null;
  const line = fs.readFileSync(path.join(gitCommonDir, 'packed-refs'), 'utf8').split('\n').find((l) => l.slice(41) === `refs/heads/${branch}`);
  return line && SHA.test(line.slice(0, 40)) ? line.slice(0, 40) : null;
}

/** A name for now that a folder can carry: 2026-11-28T10-15-00-000Z. */
const stamp = (now) => now.toISOString().replace(/[:.]/g, '-');

/** A new folder of Starbase's own under the leftovers folder; never an existing one. */
function newAside(stateDir, slug, now) {
  const top = path.join(stateDir, LEFTOVERS_DIR);
  fs.mkdirSync(top, { recursive: true, mode: 0o700 });
  const st = lstat(top);
  if (!st?.isDirectory() || real(top) !== path.resolve(top)) fail(`${top} is not a plain folder of Starbase's.`);
  for (let i = 0; i < 100; i++) {
    const dir = path.join(top, `${slug}-${stamp(now)}${i ? `-${i}` : ''}`);
    try { fs.mkdirSync(dir, { mode: 0o700 }); return dir; } catch (err) { if (err?.code !== 'EEXIST') throw err; }
  }
  return fail('Starbase could not find a free name for the folder that keeps what was left.');
}

/** What a failed git said, on one line. */
function said(err) {
  if (err?.killed) return 'it took too long';
  const line = String(err?.stderr || err?.message || err || '').split('\n').map((l) => l.trim()).find(Boolean) ?? 'it failed';
  return line.replace(/^(fatal|error):\s*/i, '').slice(0, 300).replace(/[.\s]+$/, '');
}

/**
 * Swaps a locked job's worktree for a fresh one (see the top of this file). in:
 *   workspace   the job's, from its record (lib/auto.js workspaceOf): { worktree, branch, base, gitDir, gitCommonDir }
 *   stateDir    Starbase's state folder (the leftovers go in it)        slug   the job's name, for the folder's name
 *   now         a Date                                                  git    lib/git.js runGit
 * out: { aside (the folder that keeps the old worktree and its record), tip (the branch's commit), gitDir (the new record;
 * null with gone: true when the folder was gone and nothing was made), ignoredTracked (tracked files git is told to ignore:
 * any keeps the job locked) }.
 * Throws an Error whose message is for a person.
 */
export async function freshWorktree({ workspace, stateDir, slug, now = new Date(), git = runGit }) {
  const { worktree, branch, base, gitDir, gitCommonDir } = workspace ?? {};
  for (const p of [worktree, gitDir, gitCommonDir, stateDir]) if (typeof p !== 'string' || !path.isAbsolute(p)) fail('Starbase\'s record of the job\'s worktree is not whole.');
  if (typeof slug !== 'string' || !NAME.test(slug)) fail('The job\'s name can\'t be used for a folder\'s name.');
  // The slug lets a hotfix lane job's own hotfix/<slug> through (lib/lane.js); any other hotfix/ name stays refused.
  if (!isJobBranch(branch, [], { slug }) || !SHA.test(String(base))) fail('Starbase\'s record of the job\'s branch is not whole.');
  if (path.basename(gitCommonDir) !== '.git' || !lstat(gitCommonDir)?.isDirectory() || real(gitCommonDir) !== gitCommonDir) fail('The job\'s repository is not where Starbase recorded it.');
  const main = path.dirname(gitCommonDir);
  const env = gitEnv();
  const run = async (dir, args) => String((await git(['-C', dir, ...SAFE, ...args], { timeout: SLOW_MS, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })).stdout ?? '');

  // 1. The branch: plain, a commit, with the recorded base in its history.
  const tip = plainBranchTip(gitCommonDir, branch);
  if (!tip) fail(`The branch ${branch} is not a plain branch (it is missing, a link, or names another ref).`);
  let kind = '';
  try { kind = (await run(main, ['cat-file', '-t', tip])).trim(); } catch { kind = ''; }
  if (kind !== 'commit') fail(`The branch ${branch} does not point at a commit.`);
  try { await run(main, ['merge-base', '--is-ancestor', base, tip]); } catch { fail(`The branch ${branch} does not start from the commit the job was made from, so it may not be the job's.`); }

  // 2. What is there: the folder (a plain folder, or gone) and the record (a plain folder in the repository's worktrees).
  const folder = lstat(worktree);
  if (folder && !folder.isDirectory()) fail(`What is at ${worktree} is not a plain folder.`);
  if (real(path.dirname(worktree)) !== path.dirname(worktree)) fail(`The folder that holds ${worktree} is not where Starbase recorded it.`);
  if (path.dirname(gitDir) !== path.join(gitCommonDir, 'worktrees')) fail('The worktree\'s git record is not in the repository.');
  const record = lstat(gitDir);
  if (record && !record.isDirectory()) fail('The worktree\'s git record is not a plain folder.');

  // 3. Aside, renames only: the folder, then its record. A rename that fails puts back what moved before it.
  const aside = newAside(stateDir, slug, now);
  const moved = [];
  const putBack = () => { for (const [from, to] of moved.reverse()) { try { if (!lstat(from)) fs.renameSync(to, from); } catch { /* left where it is; the words say so */ } } };
  try {
    if (folder) { fs.renameSync(worktree, path.join(aside, 'folder')); moved.push([worktree, path.join(aside, 'folder')]); }
    if (record) { fs.renameSync(gitDir, path.join(aside, 'git-record')); moved.push([gitDir, path.join(aside, 'git-record')]); }
    // The old folder's .git file still names the record the fresh worktree takes over: renamed, so no git runs there by
    // accident (second fix wave, C). A rename moves the name, never what a link points at.
    const pointer = path.join(aside, 'folder', '.git');
    if (folder && lstat(pointer)) { fs.renameSync(pointer, path.join(aside, 'folder', '.git-locked')); moved.push([pointer, path.join(aside, 'folder', '.git-locked')]); }
  } catch (err) {
    putBack();
    fail(`The job's worktree could not be moved aside (${err?.code === 'EXDEV' ? 'Starbase\'s state folder is on another disk' : said(err)}).`);
  }

  // The folder is gone already (closing the job removed it): nothing is made in its place; its record, if left, goes aside.
  if (!folder) return { aside, tip, gitDir: null, gone: true };

  // 4. A fresh worktree at the same path, on the branch at its tip: the branch's tracked files only.
  try {
    await run(main, ['worktree', 'add', worktree, branch]);
  } catch (err) {
    if (lstat(worktree)) { try { fs.renameSync(worktree, path.join(aside, 'fresh-failed')); } catch { /* the words say what is where */ } }
    for (const n of fs.readdirSync(path.join(gitCommonDir, 'worktrees'))) {
      const back = lineOf(path.join(gitCommonDir, 'worktrees', n, 'gitdir'));
      if (back && path.dirname(path.resolve(gitCommonDir, 'worktrees', n, back)) === worktree && path.join(gitCommonDir, 'worktrees', n) !== gitDir) {
        try { fs.renameSync(path.join(gitCommonDir, 'worktrees', n), path.join(aside, 'fresh-failed-record')); } catch { /* as above */ }
      }
    }
    putBack();
    fail(`A fresh worktree could not be made at ${worktree} (${said(err)}). What was there is ${lstat(worktree) ? 'back in place' : `in ${aside}`}.`);
  }

  // 5. As it is now: a plain folder, this repository's record, on the branch at its tip, with nothing but the checkout.
  const pointer = lineOf(path.join(worktree, '.git'));
  const newGitDir = pointer?.startsWith('gitdir: ') ? real(path.resolve(worktree, pointer.slice(8))) : null;
  if (!newGitDir || path.dirname(newGitDir) !== path.join(gitCommonDir, 'worktrees')) fail(`The fresh worktree at ${worktree} does not point at this repository.`);
  if ((await run(worktree, ['symbolic-ref', 'HEAD']).catch(() => '')).trim() !== `refs/heads/${branch}`) fail(`The fresh worktree at ${worktree} is not on the branch ${branch}.`);
  if ((await run(worktree, ['rev-parse', 'HEAD']).catch(() => '')).trim() !== tip) fail(`The fresh worktree at ${worktree} is not at the branch's commit.`);
  if ((await run(worktree, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=all']).catch(() => 'x')).trim() !== '') fail(`The fresh worktree at ${worktree} has more in it than the checkout.`);
  // Tracked files that git is told to ignore (a hook forced into husky's folder, a program into node_modules): the caller keeps
  // the job locked when there are any (second fix wave, B). A list that can't be read counts as one.
  // Only the ones the job's branch added or changed since its recorded base count: a file the repository's own main already
  // tracks that way, unchanged, came from there and not from the lock (a repository
  // that force-tracks one past its own rule made every job fail here, Nov 30). The base is Starbase's record, not anything the job wrote.
  let ignoredTracked;
  try {
    const listed = (await run(worktree, ['ls-files', '-ci', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
    ignoredTracked = listed.length
      ? (await run(main, ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', base, tip, '--', ...listed.map((f) => `:(literal)${f}`)])).split('\0').filter(Boolean)
      : [];
  } catch { ignoredTracked = ['(git could not list them)']; }
  return { aside, tip, gitDir: newGitDir, ignoredTracked };
}

// ---------- the leftover processes (second fix wave, A) ----------

const LSOF = '/usr/sbin/lsof';
const PS = '/bin/ps';
const run1 = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 20_000, maxBuffer: 32 * 1024 * 1024, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } }, (err, stdout) => {
    if (err && !String(stdout ?? '').trim()) reject(err); else resolve(String(stdout ?? ''));
  });
});
const insideOf = (p, dir) => p === dir || p.startsWith(`${dir}/`);
/** Does this text name the folder (followed by its end, a slash, a space, a colon or a quote)? */
const names = (text, dir) => { for (let i = text.indexOf(dir); i >= 0; i = text.indexOf(dir, i + 1)) { const next = text[i + dir.length]; if (next === undefined || /[/\s:'"]/.test(next)) return true; } return false; };

/**
 * Ends the job's leftover processes (see the top of this file). in: worktree, temp (the job's lock temp folder), wait (ms before
 * SIGKILL), exec(file, args) -> stdout and kill(pid, signal) for tests. out: { ended: [{ pid, command, killed }], left: [{ pid,
 * why }], problem? }.
 */
export async function endLeftovers({ worktree, temp, wait = 5000, exec = run1, kill = (pid, sig) => process.kill(pid, sig), uid = process.getuid?.() ?? null } = {}) {
  const out = { ended: [], left: [] };
  if (typeof worktree !== 'string' || typeof temp !== 'string' || !path.isAbsolute(worktree) || !path.isAbsolute(temp) || uid === null) return { ...out, problem: 'the job\'s folders are not known' };
  const spell = (d) => [...new Set([d, d.replace(/^\/private\//, '/'), d.startsWith('/private/') ? d : `/private${d}`])];
  const temps = spell(temp);
  const trees = spell(worktree);
  let list;
  try { list = await exec(PS, ['-E', '-ww', '-x', '-o', 'pid=,ppid=,tty=,command=', '-U', String(uid)]); } catch { return { ...out, problem: 'the processes could not be listed' }; }
  const procs = new Map();
  for (const line of list.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s?(.*)$/.exec(line);
    if (m) procs.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), tty: m[3], command: m[4] });
  }
  // Starbase's own process and every parent of it: never.
  const mine = new Set([process.pid, process.ppid, 0, 1]);
  for (let p = process.pid, i = 0; i < 64 && procs.has(p); i++) { p = procs.get(p).ppid; mine.add(p); }
  const cwds = new Map();
  try {
    let pid = null;
    for (const line of (await exec(LSOF, ['-a', '-d', 'cwd', '-u', String(uid), '-Fpn'])).split('\n')) {
      if (line.startsWith('p')) pid = Number(line.slice(1));
      else if (line.startsWith('n') && pid !== null) cwds.set(pid, line.slice(1));
    }
  } catch { out.problem = 'the working folders could not be listed'; }
  /** 'job', 'terminal' (in the worktree, with a terminal: the person's) or null, by the same rule each time. */
  const verdict = (p, cwd) => {
    const byTemp = temps.some((t) => insideOf(cwd, t) || names(p.command, t));
    const byTree = trees.some((t) => insideOf(cwd, t));
    return byTemp || (byTree && p.tty === '??') ? 'job' : byTree ? 'terminal' : null;
  };
  const pick = new Map();
  for (const p of procs.values()) {
    if (mine.has(p.pid)) continue;
    const v = verdict(p, cwds.get(p.pid) ?? '');
    if (v === 'job') pick.set(p.pid, p);
    else if (v === 'terminal') out.left.push({ pid: p.pid, why: 'a terminal' });
  }
  // Each one is looked at again on its own (third look, I): a second ps -p and its working folder by lsof, so a line a hostile
  // process forged into the list (a newline in its arguments) never ends someone else's process. One that no longer matches,
  // or is gone, is left alone.
  for (const p of [...pick.values()]) {
    let again = null;
    try {
      const line = (await exec(PS, ['-E', '-ww', '-o', 'pid=,ppid=,tty=,command=', '-p', String(p.pid)])).split('\n')[0] ?? '';
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s?(.*)$/.exec(line);
      if (m && Number(m[1]) === p.pid) again = { pid: p.pid, ppid: Number(m[2]), tty: m[3], command: m[4] };
    } catch { again = null; }
    let cwd = '';
    try { cwd = (await exec(LSOF, ['-a', '-d', 'cwd', '-p', String(p.pid), '-Fpn'])).split('\n').find((l) => l.startsWith('n'))?.slice(1) ?? ''; } catch { cwd = ''; }
    if (!again || verdict(again, cwd) !== 'job') { pick.delete(p.pid); out.left.push({ pid: p.pid, why: 'no longer the job\'s' }); continue; }
    pick.set(p.pid, again);
  }
  // Processes the job's lsof found that ps did not list (gone meanwhile, or another user's) are not touched.
  for (const p of pick.values()) { try { kill(p.pid, 'SIGTERM'); out.ended.push({ pid: p.pid, command: p.command.slice(0, 200), killed: false }); } catch { /* gone */ } }
  const isAlive = (pid) => { try { kill(pid, 0); return true; } catch { return false; } };
  const until = Date.now() + wait;
  while (out.ended.some((p) => isAlive(p.pid)) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  for (const p of out.ended) if (isAlive(p.pid)) { try { kill(p.pid, 'SIGKILL'); p.killed = true; } catch { /* gone */ } }
  return out;
}
