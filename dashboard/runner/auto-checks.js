// Never past red (hands-off Auto, section 2): before the go-ahead that opens PR #1, Starbase runs a locked job's checks and its
// build itself, on the branch's commit, under the job's own build profile (lib/build-lock.js). runner/auto.js asks `look` and
// waits, carries the job on or lets the go-ahead through; this file runs nothing but what `run` runs for it.
//
// - One job at a time, in the order asked. The commit must be the worktree's, with nothing uncommitted, when its run begins, and
//   still its commit when the run ends; else the run counts for nothing and the next look asks afresh.
// - A command that fails is run once more on the same commit, and only what fails both times is named. A failure that the
//   branch's starting commit has too is left out: the same command is run there, in a worktree of Starbase's own, only then.
//   What can't be run there leaves nothing out, nor does a run that did not end by itself, nor a failure with no name of its own.
// - A green commit is kept in <stateDir>/auto-checks.json, so a restart asks for nothing again. A red one is kept until it is
//   acted on (again). A run that a restart ended is not kept: it runs again.
// - The output is written to <featureDir>/checks/<sha7>.log by Starbase, never through a link. The folder is made by Starbase
//   and closed to the job (lib/auto-lock.js).
//
// The starting commit's worktree is beside Starbase's own folder (<stateDir>-checks-base/<repository>), not in it: the build
// profile opens nothing inside that folder.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { lockedNow, workspaceOf } from '../lib/auto.js';
import { tmpNameFor, writeFileAtomic } from '../lib/atomic-write.js';
import { buildLine } from '../lib/build-lock.js';
import { failuresOf } from '../lib/check-output.js';

/** The most one command may take, and the most names a red run keeps. */
export const CHECK_TIMEOUT = 30 * 60_000;
export const FAILED_MAX = 20;
export const CHECKS_FOLDER = 'checks';
const NPM_CI = 'npm ci';
const SHA = /^[0-9a-f]{40}$/;
const inside = (p, dir) => p === dir || p.startsWith(`${dir}${path.sep}`);

/**
 * The commands of a commit: the profile's checks when it has some, else in the app folder `npm run check` and `npm run build`,
 * each when the commit, or the one the branch started from, has that script (a branch that takes one out is red, not done).
 *   checks, app      the profile's (null: none)        scriptsAt(sha, rel)   the scripts of that commit's package.json, {} for none
 * out: [{ name, rel (the folder, '.' the repository's root), argv, build }]
 */
export async function commandsOf({ checks = [], app = null, sha, base, scriptsAt }) {
  if (checks?.length) {
    return checks.map((line) => {
      // Read as in a worktree at /, to know the build and where it runs; anything else is a shell's, all of it in the lock.
      const b = buildLine(line, { cwd: '/w', worktree: '/w' });
      return b && !b.refused && !b.outFile ? { name: line, rel: path.relative('/w', b.cwd) || '.', argv: b.argv, env: b.env, build: true } : { name: line, rel: '.', argv: ['/bin/sh', '-c', line], build: false };
    });
  }
  const rel = app ?? '.';
  const has = { ...await scriptsAt(base, rel), ...await scriptsAt(sha, rel) };
  return ['check', 'build'].filter((n) => typeof has[n] === 'string').map((n) => ({ name: `npm run ${n}`, rel, argv: ['npm', 'run', n], build: n === 'build' }));
}

/**
 *   run(call)        one command in its lock: { code, output, timedOut, refused }. call: { dir (the job's folder; null at the
 *                    starting commit), worktree, gitCommonDir, cwd, argv, env, build, timeout }
 *   git(args)        lib/git.js runGit's: { stdout }
 *   profileOf(job)   { checks, app } of the repository's profile
 *   baseOf(job, workspace, sha)   the commit the branch started from; null or a throw: the record's own
 *   changed(dir)     a job's checks began or ended
 */
export function createAutoChecks({ run, git, stateDir, now = () => new Date(), profileOf = async () => ({}), baseOf = async () => null, changed = () => {} }) {
  const file = path.join(stateDir, 'auto-checks.json');
  let saved = { green: {}, installed: {} };
  try { const s = JSON.parse(fs.readFileSync(file, 'utf8')); saved = { green: { ...s?.green }, installed: { ...s?.installed } }; } catch { /* nothing kept */ }
  let saving = Promise.resolve();
  const keep = () => { saving = saving.then(() => writeFileAtomic(file, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 })).catch((err) => console.error('auto checks:', err.message)); return saving; };
  const reds = new Map(); // dir -> { sha, failed }
  const asked = new Map(); // `${dir}@${sha}` -> 'queued' | 'running'
  let queue = Promise.resolve();

  const said = async (args) => String((await git(args)).stdout ?? '').trim();
  const here = (w, args) => said(['-C', w.worktree, '--git-dir', w.gitDir, '--work-tree', w.worktree, ...args]);
  const headOf = async (w) => { const sha = await here(w, ['rev-parse', '--verify', 'HEAD^{commit}']); if (!SHA.test(sha)) throw new Error('the commit could not be read'); return sha; };
  const dirty = async (w) => (await here(w, ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=all'])) !== '';

  function statusFor(dir, sha) {
    const state = asked.get(`${dir}@${sha}`);
    if (state) return { state };
    if (saved.green[dir] === sha) return { state: 'green' };
    const red = reds.get(dir);
    return red?.sha === sha ? { state: 'red', failed: [...red.failed] } : { state: 'none' };
  }

  /** Queue a commit's checks, once. */
  function start({ dir, worktree, base, commands, sha, gitDir, gitCommonDir }) {
    const key = `${dir}@${sha}`;
    if (asked.has(key)) return;
    asked.set(key, 'queued');
    reds.delete(dir);
    queue = queue.then(async () => {
      asked.set(key, 'running');
      changed(dir);
      let out = null;
      try { out = await check({ dir, worktree, base, commands, sha, gitDir, gitCommonDir }); } catch (err) { console.error(`auto checks (${path.basename(dir)}):`, err.message); out = [`the checks could not be run (${String(err.message).replace(/\s+/g, ' ').slice(0, 160)})`]; }
      if (out?.length === 0) { saved.green[dir] = sha; await keep(); } else if (out) reds.set(dir, { sha, failed: out.slice(0, FAILED_MAX) });
      asked.delete(key);
      changed(dir);
    });
  }

  /** The names that failed, [] for none, or null when the worktree is not at this commit (any more). */
  async function check(job) {
    const { dir, worktree, sha, commands } = job;
    const w = { worktree, gitDir: job.gitDir };
    if (await headOf(w) !== sha || await dirty(w)) return null;
    const failed = [];
    const log = [`Checks of ${sha}, ${now().toISOString()}`];
    const list = commands;
    const installs = needsInstall(worktree, list);
    for (const c of [...installs, ...list]) {
      const red = await twice(job, c, log);
      writeLog(dir, sha, `${log.join('\n')}\n`);
      if (!red) continue;
      const left = await withoutBases(job, c, red, log);
      writeLog(dir, sha, `${log.join('\n')}\n`);
      failed.push(...left);
      if (installs.includes(c)) { if (!left.length) failed.push(c.name); break; } // nothing after it can be told
    }
    if (await headOf(w) !== sha) return null;
    return [...new Set(failed)];
  }

  /** npm ci first, in each npm command's folder with no node_modules. */
  function needsInstall(root, list) {
    const rels = [...new Set(list.map((c) => c.rel))].filter((rel) => {
      const at = path.join(root, rel);
      return fs.existsSync(path.join(at, 'package-lock.json')) && !fs.existsSync(path.join(at, 'node_modules'));
    });
    return rels.map((rel) => ({ name: NPM_CI, rel, argv: ['npm', 'ci'], build: false }));
  }

  async function once({ dir, worktree, gitCommonDir }, c, log, where) {
    const cwd = path.resolve(worktree, c.rel);
    if (!inside(cwd, worktree)) return { code: 2, output: '', refused: 'its folder is not in the worktree' };
    const r = await run({ dir, worktree, gitCommonDir, cwd, argv: c.argv, env: c.env ?? {}, build: c.build === true, timeout: CHECK_TIMEOUT });
    log.push('', `$ ${c.name}${c.rel === '.' ? '' : ` (in ${c.rel})`}${where}`, String(r.output ?? '').trimEnd(), `exit ${r.code}`);
    return { ...r, names: failuresOf(c.name, r.output, { root: cwd }) };
  }

  /** null: it passed, at once or again. Else { names, sure }: what failed both times, and what no starting commit can excuse. */
  async function twice(job, c, log) {
    const first = await once(job, c, log, '');
    if (first.code === 0 && !first.refused) return null;
    const second = await once(job, c, log, ', once more');
    if (second.code === 0 && !second.refused) return null;
    if (second.refused) return { names: [], sure: [`${c.name} (Starbase could not run it: ${second.refused})`] };
    const names = first.names.filter((n) => second.names.includes(n) && n !== c.name);
    const sure = first.timedOut || second.timedOut ? [`${c.name} (it took too long)`] : names.length ? [] : [c.name];
    return { names, sure };
  }

  /** Its names without those the branch's starting commit has too. */
  async function withoutBases(job, c, { names, sure }, log) {
    if (!names.length) return sure;
    let there = [];
    try { there = await atBase(job, c, log); } catch (err) { log.push('', `The starting commit could not be checked: ${err.message}`); }
    return [...names.filter((n) => !there.includes(n)), ...sure];
  }

  async function atBase({ base, gitCommonDir, sha }, c, log) {
    if (!SHA.test(base ?? '') || base === sha) return [];
    const place = await baseWorktree({ base, gitCommonDir });
    const job = { dir: null, worktree: place, gitCommonDir };
    const where = `, at the starting commit ${base.slice(0, 7)}`;
    const locked = path.join(place, c.rel, 'package-lock.json');
    if (c.name !== NPM_CI && fs.existsSync(locked)) {
      const want = await said(['-C', path.dirname(gitCommonDir), 'rev-parse', '--verify', `${base}:${path.posix.join(c.rel, 'package-lock.json')}`]);
      const key = path.join(place, c.rel);
      if (saved.installed[key] !== want || !fs.existsSync(path.join(key, 'node_modules'))) {
        const r = await once(job, { name: NPM_CI, rel: c.rel, argv: ['npm', 'ci'] }, log, where);
        if (r.code !== 0 || r.refused) throw new Error('npm ci failed there');
        saved.installed[key] = want;
        await keep();
      }
    }
    const r = await once(job, c, log, where);
    if (r.code === 0 || r.refused || r.timedOut) return [];
    return r.names;
  }

  /** Starbase's own worktree of the repository, detached at the starting commit. No job can write it. */
  async function baseWorktree({ base, gitCommonDir }) {
    const main = path.dirname(gitCommonDir);
    const top = `${fs.realpathSync(stateDir)}-checks-base`;
    fs.mkdirSync(top, { recursive: true, mode: 0o700 });
    const place = path.join(top, `${path.basename(main).replace(/[^\w.-]/g, '-')}-${crypto.createHash('sha256').update(gitCommonDir).digest('hex').slice(0, 8)}`);
    if (fs.realpathSync(top) !== top) throw new Error('its folder is a link');
    const stat = fs.lstatSync(place, { throwIfNoEntry: false });
    if (!stat) {
      await git(['-C', main, 'worktree', 'add', '--force', '--detach', place, base]);
      return place;
    }
    if (!stat.isDirectory()) throw new Error('its folder is not a folder');
    const common = fs.realpathSync(path.resolve(place, await said(['-C', place, 'rev-parse', '--git-common-dir'])));
    if (common !== fs.realpathSync(gitCommonDir)) throw new Error('its folder is another repository\'s');
    await git(['-C', place, '-c', 'core.hooksPath=/dev/null', 'checkout', '--quiet', '--force', '--detach', base]);
    return place;
  }

  /** The log, never through a link: a new file beside it, then its name moved onto it. A log that can't be written holds nothing up. */
  function writeLog(dir, sha, text) {
    try {
      const folder = path.join(fs.realpathSync(dir), CHECKS_FOLDER);
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(folder).isDirectory()) throw new Error('the checks folder is not a plain folder');
      const to = path.join(folder, `${sha.slice(0, 7)}.log`);
      const tmp = tmpNameFor(to);
      fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, to);
    } catch (err) { console.error(`auto checks (${path.basename(dir)}): the log was not written: ${err.message}`); }
  }

  async function scriptsAt(main, sha, rel) {
    try {
      const s = JSON.parse(await said(['-C', main, 'show', `${sha}:${path.posix.join(rel, 'package.json')}`]))?.scripts;
      return s && typeof s === 'object' ? s : {};
    } catch (err) {
      if (/does not exist|exists on disk, but not in/.test(`${err?.stderr ?? ''}${err?.message ?? ''}`)) return {};
      throw err;
    }
  }

  /**
   * How a job's checks stand, for the go-ahead to PR #1, and the start of them when nothing is known: { state: 'off' (not a
   * locked job) | 'dirty' (uncommitted changes) | 'queued' | 'running' | 'green' | 'red', sha, failed }. Throws what it can't tell.
   */
  async function look(job) {
    if (!lockedNow(job.auto)) return { state: 'off' };
    const w = workspaceOf(job.auto);
    const sha = await headOf(w);
    const st = statusFor(job.dir, sha);
    if (st.state !== 'none') return { ...st, sha };
    if (await dirty(w)) return { state: 'dirty', sha };
    const main = path.dirname(w.gitCommonDir);
    const from = await baseOf(job, w, sha).catch(() => null);
    const base = SHA.test(from ?? '') ? from : w.base;
    const { checks = [], app = null } = await profileOf(job) ?? {};
    const commands = await commandsOf({ checks, app, sha, base, scriptsAt: (at, rel) => scriptsAt(main, at, rel) });
    start({ dir: job.dir, worktree: w.worktree, gitDir: w.gitDir, gitCommonDir: w.gitCommonDir, base, commands, sha });
    return { state: 'queued', sha };
  }

  /** A red commit has been acted on: the next look runs its checks again. */
  function again(dir, sha) { if (reds.get(dir)?.sha === sha) reds.delete(dir); }

  return { statusFor, start, look, again, idle: () => queue };
}
