// Never past red (hands-off Auto, section 2): Starbase runs a locked job's checks and its build itself, on one commit, under
// the job's own build profile (lib/build-lock.js), before the go-ahead that opens PR #1 (runner/auto.js) and before it pushes
// that commit (forPush, through the locked session's push step). This file runs nothing but what `run` runs for it.
//
// - One job at a time, in the order asked. A commit's checks run in a checkout Starbase owns, one per repository and reused by
//   every job (<stateDir>-checks/job-<repository>-<hash>), detached at that commit, never in the job's worktree: what the job's own background commands do there, or what the
//   checks change, touches neither. `npm ci` runs there first in each folder a command works in, only when that folder's
//   package-lock.json changed since it last ran there or node_modules is missing. In the lock npm runs no install scripts
//   (npm 11 asks for each, and the answers are in the person's own npm settings), so the profile's own `setup` lines run
//   next, every time (a changed schema needs its client made again); with none, `npx --no-install prisma generate` in each
//   such folder whose package.json depends on prisma. One that fails is red, named "setup", and nothing after it runs.
// - A command that fails is run once more on the same commit, and only what fails both times is named, as many times as it
//   failed both times. A failure that the branch's starting commit has too is left out, name by name and count by count: the
//   same command is run there, in another checkout of Starbase's own, only then. What can't be run there leaves nothing out,
//   nor does a run that did not end by itself, nor a failure with no name of its own; and a command whose own totals (tests
//   failed, errors found) are higher than there is never excused.
// - No command to run at all is not green: Auto stops and says so (state 'nothing').
// - A green commit is kept in <stateDir>/auto-checks.json (the last 200), so a restart asks for nothing again, and so is the
//   commit Starbase last pushed for a job (pushed), the reds counted (counted) and what a refused push waits on (waiting). A red one is kept until it is acted on (again). A run that a restart
//   ended is not kept: it runs again.
// - The output is written to <featureDir>/checks/<sha7>.log by Starbase, never through a link. The folder is made by Starbase
//   and closed to the job (lib/auto-lock.js).
//
// Starbase's checkouts are beside its own folder (<stateDir>-checks), not in it: the build profile opens nothing inside it.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { lockedNow, workspaceOf } from '../lib/auto.js';
import { tmpNameFor, writeFileAtomic } from '../lib/atomic-write.js';
import { buildLine } from '../lib/build-lock.js';
import { countsOf, totalsOf } from '../lib/check-output.js';
import { inPlace } from '../lib/plain-read.js';

/** The most one command may take, and the most names a red run keeps. */
export const CHECK_TIMEOUT = 30 * 60_000;
export const FAILED_MAX = 20;
export const CHECKS_FOLDER = 'checks';
/** How many entries the saved file keeps of each kind. */
const KEPT = 200;
/** git's own time limits: a read, and making or moving a checkout. */
const GIT_READ = { timeout: 60_000 };
const GIT_CHECKOUT = { timeout: 10 * 60_000 };
const NPM_CI = 'npm ci';
const SETUP = 'setup';
const SHA = /^[0-9a-f]{40}$/;
const inside = (p, dir) => p === dir || p.startsWith(`${dir}${path.sep}`);

/** The folder a shell line works in after its leading `cd x &&` steps (a relative one only), for npm ci: '.' for none. */
export function cdOf(line) {
  let dir = '.';
  for (let rest = String(line); ;) {
    const m = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|'"$`\\]+))\s*&&/.exec(rest);
    if (!m) return dir;
    const to = m[1] ?? m[2] ?? m[3];
    if (path.isAbsolute(to)) return '.';
    dir = path.posix.normalize(path.posix.join(dir, to));
    if (dir === '..' || dir.startsWith('../')) return '.';
    rest = rest.slice(m[0].length);
  }
}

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
      if (b && !b.refused && !b.outFile) return { name: line, rel: path.relative('/w', b.cwd) || '.', argv: b.argv, env: b.env, build: true };
      return { name: line, rel: '.', installIn: cdOf(line), argv: ['/bin/sh', '-c', line], build: false };
    });
  }
  const rel = app ?? '.';
  const has = { ...await scriptsAt(base, rel), ...await scriptsAt(sha, rel) };
  return ['check', 'build'].filter((n) => typeof has[n] === 'string').map((n) => ({ name: `npm run ${n}`, rel, argv: ['npm', 'run', n], build: n === 'build' }));
}

/**
 *   run(call)        one command in its lock: { code, output, timedOut, refused }. call: { dir (the job's folder; null at the
 *                    starting commit), worktree (Starbase's checkout), gitCommonDir, cwd, argv, env, build, timeout }
 *   git(args, opts)  lib/git.js runGit's: { stdout }
 *   profileOf(job)   { checks, app, setup } of the repository's profile; a throw: it can't be read
 *   baseOf(job, workspace, sha)   the commit the branch started from; null or a throw: the record's own
 *   changed(dir)     a job's checks began or ended
 *   beforeRun(place) before each run in a checkout of Starbase's: ends what an earlier run left running there (the runner's
 *                    endLeftovers for that checkout and its temp folder, third look H); a throw is logged and holds nothing up
 */
export function createAutoChecks({ run, git, stateDir, now = () => new Date(), profileOf = async () => ({}), baseOf = async () => null, changed = () => {}, beforeRun = async () => {} }) {
  const file = path.join(stateDir, 'auto-checks.json');
  // green: `${dir}@${sha}` -> when; installed: a checkout's folder -> its lock file's blob; pushed: dir -> the commit Starbase
  // last pushed; counted: `${dir}@${sha}` -> a red of that commit was counted toward the three; waiting: dir -> the commit a
  // refused push waits on (runner/auto.js sends the message once its checks end); wrote: dir -> [{ rel, hash }], the files
  // Starbase itself wrote into the worktree (the decisions copy), which are no uncommitted work of the crew's.
  // owner: a checks checkout's folder -> the job whose checks ran there last (a new job's run cleans it first).
  const KINDS = ['green', 'installed', 'pushed', 'counted', 'waiting', 'wrote', 'owner'];
  let saved = Object.fromEntries(KINDS.map((k) => [k, {}]));
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
    saved = Object.fromEntries(KINDS.map((k) => [k, { ...obj(s?.[k]) }]));
  } catch { /* nothing kept */ }
  let saving = Promise.resolve();
  /** One entry set anew (it goes last), and each kind trimmed to the last KEPT. */
  const put = (kind, key, value) => {
    delete saved[kind][key];
    saved[kind][key] = value;
    const keys = Object.keys(saved[kind]);
    for (const k of keys.slice(0, Math.max(0, keys.length - KEPT))) delete saved[kind][k];
  };
  const keep = () => { saving = saving.then(() => writeFileAtomic(file, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 })).catch((err) => console.error('auto checks:', err.message)); return saving; };
  const reds = new Map(); // dir -> { sha, failed }
  const asked = new Map(); // `${dir}@${sha}` -> 'queued' | 'running'
  const ends = new Map(); // `${dir}@${sha}` -> the promise of its end
  let queue = Promise.resolve();

  const said = async (args, opts = GIT_READ) => String((await git(args, opts)).stdout ?? '').trim();
  const here = (w, args) => said(['-C', w.worktree, '--git-dir', w.gitDir, '--work-tree', w.worktree, ...args]);
  const headOf = async (w) => { const sha = await here(w, ['rev-parse', '--verify', 'HEAD^{commit}']); if (!SHA.test(sha)) throw new Error('the commit could not be read'); return sha; };
  const textHash = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');
  /** Uncommitted changes, but for the files Starbase itself wrote there, as long as they hold what it wrote. */
  async function dirty(w, dir = null) {
    const lines = (await here(w, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=all'])).split('\n').filter(Boolean);
    const own = new Map((Array.isArray(saved.wrote[dir]) ? saved.wrote[dir] : []).map((f) => [f.rel, f.hash]));
    return lines.some((l) => {
      const rel = l.slice(3);
      if (!/^(\?\?| M|M |A |AM) $/.test(l.slice(0, 3)) || !own.has(rel)) return true;
      try { return textHash(inPlace(w.worktree, path.join(w.worktree, rel)) ?? '') !== own.get(rel); } catch { return true; }
    });
  }
  const top = () => { const t = `${fs.realpathSync(stateDir)}-checks`; fs.mkdirSync(t, { recursive: true, mode: 0o700 }); if (fs.realpathSync(t) !== t) throw new Error('Starbase\'s checks folder is a link'); return t; };
  const hash = (x) => crypto.createHash('sha256').update(String(x)).digest('hex').slice(0, 8);
  const plainName = (x) => path.basename(String(x)).replace(/[^\w.-]/g, '-').slice(0, 60);

  function statusFor(dir, sha) {
    const state = asked.get(`${dir}@${sha}`);
    if (state) return { state };
    if (saved.green[`${dir}@${sha}`]) return { state: 'green' };
    const red = reds.get(dir);
    return red?.sha === sha ? { state: 'red', failed: [...red.failed] } : { state: 'none' };
  }

  /** Queue a commit's checks, once. Resolves when they have ended. */
  function start({ dir, base, commands, setup = [], sha, gitCommonDir }) {
    const key = `${dir}@${sha}`;
    if (ends.has(key)) return ends.get(key);
    asked.set(key, 'queued');
    if (reds.get(dir)?.sha === sha) reds.delete(dir);
    const end = queue.then(async () => {
      asked.set(key, 'running');
      changed(dir);
      let out = null;
      try { out = await check({ dir, base, commands, setup, sha, gitCommonDir }); } catch (err) { console.error(`auto checks (${path.basename(dir)}):`, err.message); out = [`the checks could not be run (${String(err.message).replace(/\s+/g, ' ').slice(0, 160)})`]; }
      if (out.length === 0) { put('green', key, now().toISOString()); await keep(); } else reds.set(dir, { sha, failed: out.slice(0, FAILED_MAX) });
      asked.delete(key);
      ends.delete(key);
      changed(dir);
    });
    ends.set(key, end);
    queue = end;
    return end;
  }

  /** What an earlier run left running in this checkout is ended first: a child that left its group could forge this run's result. */
  async function ending(place) {
    try { await beforeRun(place); } catch (err) { console.error(`auto checks: what ran before in ${path.basename(place)} could not be ended: ${err.message}`); }
  }

  /** The names that failed, [] for none. In Starbase's own checkout of the commit. */
  async function check(job) {
    const { dir, sha, commands, gitCommonDir } = job;
    // One checkout per repository, reused by every job (the checks run one at a time); per-job ones are not made any more.
    const place = await checkout({ name: `job-${plainName(path.dirname(gitCommonDir))}-${hash(gitCommonDir)}`, sha, gitCommonDir });
    await ending(place);
    await cleanFor(place, dir);
    const at = { ...job, worktree: place };
    const failed = [];
    const log = [`Checks of ${sha}, ${now().toISOString()}`];
    for (const install of await installs(at, commands, log)) {
      if (install.failed.length) { failed.push(...install.failed); writeLog(dir, sha, `${log.join('\n')}\n`); return [...new Set(failed)]; } // nothing after it can be told
    }
    for (const c of job.setup ?? []) {
      if (await twice(at, c, log)) { writeLog(dir, sha, `${log.join('\n')}\n`); return [SETUP]; }
    }
    for (const c of commands) {
      const red = await twice(at, c, log);
      writeLog(dir, sha, `${log.join('\n')}\n`);
      if (!red) continue;
      failed.push(...await withoutBases(job, c, red, log));
      writeLog(dir, sha, `${log.join('\n')}\n`);
    }
    return [...new Set(failed)];
  }

  /** npm ci in each folder a command works in whose lock file changed since it last ran there, or with no node_modules. */
  async function installs(at, commands, log, where = '') {
    const out = [];
    const main = path.dirname(at.gitCommonDir);
    for (const rel of [...new Set(commands.map((c) => c.installIn ?? c.rel))]) {
      const folder = path.resolve(at.worktree, rel);
      if (!inside(folder, at.worktree)) continue;
      let want = '';
      try { want = await said(['-C', main, 'rev-parse', '--verify', '--quiet', `${at.sha}:${path.posix.join(rel === '.' ? '' : rel, 'package-lock.json').replace(/^\//, '')}`]); } catch { want = ''; }
      if (!want) continue;
      const key = path.join(at.worktree, rel);
      if (saved.installed[key] === want && fs.existsSync(path.join(folder, 'node_modules'))) continue;
      const c = { name: NPM_CI, rel, argv: ['npm', 'ci'], build: false };
      const red = await twice(at, c, log, where);
      if (!red) { put('installed', key, want); await keep(); out.push({ failed: [] }); continue; }
      out.push({ failed: [rel === '.' ? NPM_CI : `${NPM_CI} (in ${rel})`] });
    }
    return out;
  }

  async function once(at, c, log, where) {
    const cwd = path.resolve(at.worktree, c.rel);
    if (!inside(cwd, at.worktree)) return { code: 2, output: '', refused: 'its folder is not in the checkout', counts: new Map(), totals: {} };
    const r = await run({ dir: at.dir, worktree: at.worktree, gitCommonDir: at.gitCommonDir, cwd, argv: c.argv, env: c.env ?? {}, build: c.build === true, timeout: CHECK_TIMEOUT });
    log.push('', `$ ${c.name}${c.rel === '.' ? '' : ` (in ${c.rel})`}${where}`, String(r.output ?? '').trimEnd(), `exit ${r.code}`);
    return { ...r, counts: countsOf(c.name, r.output, { root: cwd }), totals: totalsOf(r.output) };
  }

  /**
   * null: it passed, at once or again. Else { names: [[name, count]], sure, totals }: what failed both times (as many times as
   * in both), what no starting commit can excuse, and the second run's own totals.
   */
  async function twice(at, c, log, where = '') {
    const first = await once(at, c, log, where);
    if (first.code === 0 && !first.refused) return null;
    const second = await once(at, c, log, `${where}, once more`);
    if (second.code === 0 && !second.refused) return null;
    if (second.refused || first.refused) return { names: [], sure: [`${c.name} (Starbase could not run it: ${second.refused ?? first.refused})`], totals: {} };
    const names = [...first.counts].filter(([n]) => n !== c.name && second.counts.has(n)).map(([n, k]) => [n, Math.min(k, second.counts.get(n))]);
    const sure = first.timedOut || second.timedOut ? [`${c.name} (it took too long)`] : names.length ? [] : [c.name];
    return { names, sure, totals: second.totals };
  }

  /** Its names without those the branch's starting commit has too, count by count; excused whole only if no total is higher. */
  async function withoutBases(job, c, { names, sure, totals }, log) {
    const all = names.map(([n]) => n);
    if (!names.length) return sure;
    let there = null;
    try { there = await atBase(job, c, log); } catch (err) { log.push('', `The starting commit could not be checked: ${err.message}`); }
    if (!there) return [...all, ...sure];
    const left = names.filter(([n, k]) => k > (there.counts.get(n) ?? 0)).map(([n]) => n);
    if (!left.length && !sure.length && Object.entries(totals).some(([k, v]) => v > (there.totals[k] ?? 0))) return [`${c.name} (more failed than at the branch's starting commit)`];
    return [...left, ...sure];
  }

  /** The command's counts and totals at the starting commit, or null when they can't be told. */
  async function atBase({ base, gitCommonDir, sha, setup: setupFor = [] }, c, log) {
    if (!SHA.test(base ?? '') || base === sha) return null;
    const place = await checkout({ name: `base-${plainName(path.dirname(gitCommonDir))}-${hash(gitCommonDir)}`, sha: base, gitCommonDir });
    await ending(place);
    const at = { dir: null, worktree: place, gitCommonDir, sha: base };
    const where = `, at the starting commit ${base.slice(0, 7)}`;
    for (const i of await installs(at, [c], log, where)) if (i.failed.length) throw new Error('npm ci failed there');
    for (const s of setupFor) if ((await once(at, s, log, where)).code !== 0) throw new Error('its setup failed there');
    const r = await once(at, c, log, where);
    if (r.code === 0 || r.refused || r.timedOut) return null;
    return r;
  }

  /**
   * The shared checks checkout, when another job's checks ran there last (second fix wave, E): every untracked and ignored
   * file goes (git clean -ffdx, hooks and fsmonitor off; a link is removed, never followed), and npm ci runs again for this
   * job. What a job's checks left (node_modules, a config, a planted program) never reaches another job's checks.
   */
  async function cleanFor(place, dir) {
    if (saved.owner[place] === dir) return;
    await git(['-C', place, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'clean', '-ffdxq'], GIT_CHECKOUT);
    for (const k of Object.keys(saved.installed)) if (inside(k, place)) delete saved.installed[k];
    put('owner', place, dir);
    await keep();
  }

  /** A checkout of Starbase's own, detached at the commit, with no hooks. No job can write it. Reused under the same name. */
  async function checkout({ name, sha, gitCommonDir }) {
    const main = path.dirname(gitCommonDir);
    const place = path.join(top(), name);
    const stat = fs.lstatSync(place, { throwIfNoEntry: false });
    if (!stat) {
      await git(['-C', main, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--force', '--detach', place, sha], GIT_CHECKOUT);
      return place;
    }
    if (!stat.isDirectory()) throw new Error('its checkout is not a folder');
    const common = fs.realpathSync(path.resolve(place, await said(['-C', place, 'rev-parse', '--git-common-dir'])));
    if (common !== fs.realpathSync(gitCommonDir)) throw new Error('its checkout is another repository\'s');
    await git(['-C', place, '-c', 'core.hooksPath=/dev/null', 'checkout', '--quiet', '--force', '--detach', sha], GIT_CHECKOUT);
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

  /** One part of a commit's package.json ('scripts', 'dependencies', …): {} for none. */
  async function packageAt(main, sha, rel, part) {
    try {
      const s = JSON.parse(await said(['-C', main, 'show', `${sha}:${path.posix.join(rel, 'package.json')}`]))?.[part];
      return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
    } catch (err) {
      if (/does not exist|exists on disk, but not in/.test(`${err?.stderr ?? ''}${err?.message ?? ''}`)) return {};
      throw err;
    }
  }
  const scriptsAt = (main, sha, rel) => packageAt(main, sha, rel, 'scripts');

  /** What makes a fresh install usable, run after npm ci: the profile's setup lines, else prisma's client where it is used. */
  async function setupOf({ setup = [], commands, main, sha }) {
    if (setup?.length) return setup.map((line) => ({ name: SETUP, rel: '.', installIn: cdOf(line), argv: ['/bin/sh', '-c', line], build: false }));
    const out = [];
    for (const rel of [...new Set(commands.map((c) => c.installIn ?? c.rel))]) {
      const deps = { ...await packageAt(main, sha, rel, 'dependencies'), ...await packageAt(main, sha, rel, 'devDependencies') };
      if (typeof deps.prisma === 'string' || typeof deps['@prisma/client'] === 'string') out.push({ name: SETUP, rel, argv: ['npx', '--no-install', 'prisma', 'generate'], build: false });
    }
    return out;
  }

  /** What one commit of a locked job needs: its workspace, the base, the commands. Throws what can't be told. */
  async function plan(job, sha) {
    const w = workspaceOf(job.auto);
    const from = await baseOf(job, w, sha).catch(() => null);
    const base = SHA.test(from ?? '') ? from : w.base;
    const { checks = [], app = null, setup = [] } = await profileOf(job) ?? {};
    const main = path.dirname(w.gitCommonDir);
    const commands = await commandsOf({ checks, app, sha, base, scriptsAt: (at, rel) => scriptsAt(main, at, rel) });
    return { dir: job.dir, gitCommonDir: w.gitCommonDir, base, commands, setup: await setupOf({ setup, commands, main, sha }), sha };
  }

  /**
   * Is this commit as good as a green one of the job's: one in its past, from which it differs only in files Starbase itself
   * wrote into the worktree (the decisions copy), each holding exactly what Starbase wrote? Then it is put down as green, and
   * nothing runs again for it (the crew commits the decisions file after the checks went green). A rebase onto a newer main
   * changes code, so it runs as any commit. What git can't say is no.
   */
  async function greenByOwnFiles(job, sha) {
    const own = new Map((Array.isArray(saved.wrote[job.dir]) ? saved.wrote[job.dir] : []).map((f) => [f.rel, f.hash]));
    if (!own.size) return false;
    const main = path.dirname(workspaceOf(job.auto).gitCommonDir);
    const greens = Object.keys(saved.green).filter((k) => k.startsWith(`${job.dir}@`)).map((k) => k.slice(job.dir.length + 1)).filter((g) => SHA.test(g) && g !== sha).reverse();
    for (const g of greens.slice(0, 20)) {
      try {
        await git(['-C', main, 'merge-base', '--is-ancestor', g, sha], GIT_READ);
        const names = (await said(['-C', main, 'diff', '--name-only', '--no-renames', '-z', g, sha])).split('\0').filter(Boolean);
        if (!names.length || names.some((n) => !own.has(n))) continue;
        let same = true;
        for (const n of names) {
          const blob = String((await git(['-C', main, 'cat-file', 'blob', `${sha}:${n}`], GIT_READ)).stdout ?? '');
          if (textHash(blob) !== own.get(n)) { same = false; break; }
        }
        if (!same) continue;
        put('green', `${job.dir}@${sha}`, now().toISOString());
        await keep();
        return true;
      } catch { /* not this one */ }
    }
    return false;
  }

  /**
   * How a job's checks stand, for the go-ahead to PR #1, and the start of them when nothing is known: { state: 'off' (not a
   * locked job) | 'dirty' (uncommitted changes) | 'nothing' (no command to run) | 'queued' | 'running' | 'green' | 'red', sha,
   * failed }. Uncommitted changes come first, whatever is known of the commit. Throws what it can't tell.
   */
  async function look(job) {
    if (!lockedNow(job.auto) || job.auto.on !== true) return { state: 'off' }; // Never past red is Auto's promise: a locked job with Auto off has none
    const w = workspaceOf(job.auto);
    const sha = await headOf(w);
    if (await dirty(w, job.dir)) return { state: 'dirty', sha };
    const st = statusFor(job.dir, sha);
    if (st.state !== 'none') return { ...st, sha };
    if (await greenByOwnFiles(job, sha)) return { state: 'green', sha };
    const p = await plan(job, sha);
    if (!p.commands.length) return { state: 'nothing', sha };
    start(p);
    return { state: 'queued', sha };
  }

  /**
   * Before Starbase pushes a locked job's commit: how its checks stand, never waited for. Nothing known: they start now.
   * { state: 'green' | 'red' | 'nothing' | 'queued' | 'running', failed }. Throws what it can't tell.
   */
  async function forPush(job, sha) {
    if (!SHA.test(String(sha ?? ''))) throw new Error('the commit is not known');
    const st = statusFor(job.dir, sha);
    if (st.state !== 'none') return st;
    if (await greenByOwnFiles(job, sha)) return { state: 'green' };
    const p = await plan(job, sha);
    if (!p.commands.length) return { state: 'nothing' };
    start(p);
    return statusFor(job.dir, sha);
  }

  /** A refused push of this job's waits on this commit's checks: Auto sends the message when they end (runner/auto.js). */
  async function awaitFor(dir, sha) { put('waiting', dir, sha); await keep(); }
  /** The commit a refused push waits on, or null. */
  const awaiting = (dir) => (SHA.test(String(saved.waiting[dir] ?? '')) ? saved.waiting[dir] : null);
  async function doneWaiting(dir) { if (dir in saved.waiting) { delete saved.waiting[dir]; await keep(); } }
  /** Count a red of this commit toward the three, once ever: true when it was not counted before. */
  async function countRed(dir, sha) {
    const key = `${dir}@${sha}`;
    if (saved.counted[key]) return false;
    put('counted', key, now().toISOString());
    await keep();
    return true;
  }
  /** Starbase wrote these files into the job's worktree (the decisions copy): [{ rel, text }]. */
  async function wrote(dir, files) { put('wrote', dir, files.map((f) => ({ rel: f.rel, hash: textHash(f.text) }))); await keep(); }
  /** The job's worktree's commit. */
  const headFor = (job) => headOf(workspaceOf(job.auto));

  /** Starbase pushed this commit of the job's: PR #1 may be opened from it once it is green (pushedGreen). */
  async function pushed(dir, sha) { if (SHA.test(String(sha ?? ''))) { put('pushed', dir, sha); await keep(); } }
  /** The commit Starbase last pushed for a job, when its checks are green; else null. */
  function pushedGreen(dir) { const sha = saved.pushed[dir]; return sha && saved.green[`${dir}@${sha}`] ? sha : null; }

  /** A red commit has been acted on: the next look runs its checks again. */
  function again(dir, sha) { if (reds.get(dir)?.sha === sha) reds.delete(dir); }

  return { statusFor, start, look, forPush, pushed, pushedGreen, again, awaitFor, awaiting, doneWaiting, countRed, wrote, headFor, idle: () => queue };
}
