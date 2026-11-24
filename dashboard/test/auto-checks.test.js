// The checks Starbase runs before PR #1 (runner/auto-checks.js): a real git repository in a temp folder, the commands a fake.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { runGit } from '../lib/git.js';
import { createAutoChecks, commandsOf } from '../runner/auto-checks.js';
import { git, places } from './helpers/lock-places.js';

const commit = (wt, name, text, msg = 'c') => { fs.writeFileSync(path.join(wt, name), text); git(wt, 'add', '.'); git(wt, 'commit', '-qm', msg); return git(wt, 'rev-parse', 'HEAD').trim(); };

/** answers: name -> [results in order] or a function(call, at) ; a call's name is its argv joined; at: 'job' or 'base'. */
function world({ answers = {}, checks = null } = {}) {
  const p = places({ name: 'checks-' });
  const main = p.main ?? p.mainCheckout;
  const [one, two] = p.jobs ?? [p.one, p.two];
  const gitCommonDir = path.join(main, '.git');
  const scripts = { scripts: { check: 'vitest', build: 'next build' } };
  const base = commit(main, 'package.json', JSON.stringify(scripts), 'base');
  for (const j of [one, two]) git(j.worktree, 'reset', '-q', '--keep', base);
  const jobOf = (j) => ({ dir: j.featureDir, slug: j.slug, auto: { on: true, locked: true, worktree: j.worktree, branch: j.branch, base, gitDir: path.join(gitCommonDir, 'worktrees', path.basename(j.worktree)), gitCommonDir } });
  const calls = [];
  const counts = new Map();
  const run = async (call) => {
    const name = call.argv.join(' ');
    const at = call.dir === null ? 'base' : 'job';
    calls.push([at, name, path.relative(call.worktree, call.cwd) || '.']);
    const a = answers[`${at} ${name}`] ?? answers[name];
    if (typeof a === 'function') return a(call);
    const k = counts.get(`${at} ${name}`) ?? 0;
    counts.set(`${at} ${name}`, k + 1);
    return { code: 0, output: '', timedOut: false, ...(Array.isArray(a) ? a[Math.min(k, a.length - 1)] : {}) };
  };
  const ended = [];
  const make = () => createAutoChecks({ run, git: runGit, stateDir: p.stateDir, now: () => new Date('2026-11-24T10:00:00Z'), profileOf: async () => ({ checks: checks ?? [], app: null }), changed: (d) => ended.push(d) });
  const c = make();
  const A = jobOf(one);
  const B = jobOf(two);
  const settle = async (x = c, job = A) => { const s = await x.look(job); if (s.state !== 'queued') return s; await x.idle(); return x.look(job); };
  return { p, c, make, A, B, one, two, main, base, calls, settle, ended };
}
const FAIL = (...names) => ({ code: 1, output: names.map((n) => ` FAIL  ${n}`).join('\n') });

test('not a locked job: off, nothing is run', async () => {
  const w = world();
  for (const auto of [null, { on: true }, { ...w.A.auto, on: false }]) assert.deepEqual(await w.c.look({ dir: w.A.dir, auto }), { state: 'off' });
  await assert.rejects(w.c.look({ dir: w.A.dir, auto: { on: true, locked: true } }), /not whole/);
  assert.deepEqual(w.calls, []);
});

test('green: queued, run on the worktree\'s commit, kept per commit and over a restart; a new commit runs again', async () => {
  const w = world();
  const sha = commit(w.one.worktree, 'x.txt', '1');
  const first = await w.c.look(w.A);
  assert.deepEqual(first, { state: 'queued', sha });
  assert.equal((await w.c.look(w.A)).state === 'queued' || (await w.c.look(w.A)).state === 'running' || (await w.c.look(w.A)).state === 'green', true);
  await w.c.idle();
  assert.deepEqual(await w.c.look(w.A), { state: 'green', sha });
  assert.deepEqual(w.calls, [['job', 'npm run check', '.'], ['job', 'npm run build', '.']]);
  assert.deepEqual(w.make().statusFor(w.A.dir, sha), { state: 'green' });
  assert.deepEqual(w.make().statusFor(w.B.dir, sha), { state: 'none' });
  const log = fs.readFileSync(path.join(w.A.dir, 'checks', `${sha.slice(0, 7)}.log`), 'utf8');
  assert.match(log, /\$ npm run check\n/);
  // A green commit with changes beside it (Starbase's own decisions file) is green; a new commit is not known.
  fs.writeFileSync(path.join(w.one.worktree, 'y.txt'), '1');
  assert.equal((await w.c.look(w.A)).state, 'green');
  const next = commit(w.one.worktree, 'y.txt', '2');
  assert.deepEqual(w.c.statusFor(w.A.dir, next), { state: 'none' });
});

test('uncommitted changes: dirty, nothing is run', async () => {
  const w = world();
  fs.writeFileSync(path.join(w.one.worktree, 'new.txt'), '1');
  assert.equal((await w.c.look(w.A)).state, 'dirty');
  assert.deepEqual(w.calls, []);
});

test('red: only what failed both times is named, and a failure the starting commit has too is left out', async () => {
  const w = world({ answers: { 'job npm run check': [FAIL('a.test.ts', 'slow.test.ts', 'old.test.ts'), FAIL('a.test.ts', 'old.test.ts', 'other.test.ts')], 'base npm run check': [FAIL('old.test.ts')] } });
  commit(w.one.worktree, 'x.txt', '1');
  const s = await w.settle();
  assert.deepEqual([s.state, s.failed], ['red', ['a.test.ts']]);
  assert.deepEqual(w.calls.map((c) => c.slice(0, 2).join(' ')), ['job npm run check', 'job npm run check', 'base npm run check', 'job npm run build']);
  // Acted on: it runs again.
  w.c.again(w.A.dir, s.sha);
  assert.equal(w.c.statusFor(w.A.dir, s.sha).state, 'none');
  assert.equal(w.make().statusFor(w.A.dir, s.sha).state, 'none', 'red is not kept over a restart');
});

test('failed once, passed again: green; everything failing at the starting commit too: green', async () => {
  const flaky = world({ answers: { 'job npm run check': [FAIL('a.test.ts'), {}] } });
  commit(flaky.one.worktree, 'x.txt', '1');
  assert.equal((await flaky.settle()).state, 'green');
  assert.equal(flaky.calls.some((c) => c[0] === 'base'), false);
  const old = world({ answers: { 'job npm run check': [FAIL('a.test.ts')], 'base npm run check': [FAIL('a.test.ts')] } });
  commit(old.one.worktree, 'x.txt', '1');
  assert.equal((await old.settle()).state, 'green');
});

test('what can\'t be told at the starting commit leaves nothing out', async () => {
  for (const at of [{ code: 2, output: ' FAIL  a.test.ts', refused: 'no lock' }, { ...FAIL('a.test.ts'), timedOut: true }, { code: 0, output: ' FAIL  a.test.ts' }]) {
    const w = world({ answers: { 'job npm run check': [FAIL('a.test.ts')], 'base npm run check': [at] } });
    commit(w.one.worktree, 'x.txt', '1');
    assert.deepEqual((await w.settle()).failed, ['a.test.ts']);
  }
  // No name of its own, at both: the same failure can't be told, so it counts. One that did not end by itself counts too.
  const w = world({ answers: { 'npm run check': [{ code: 1, output: 'killed' }], 'job npm run build': [{ ...FAIL('b.test.ts'), timedOut: true }], 'base npm run build': [FAIL('b.test.ts')] } });
  commit(w.one.worktree, 'x.txt', '1');
  assert.deepEqual((await w.settle()).failed, ['npm run check', 'npm run build (it took too long)']);
  // The base's worktree is another thing.
  const b = world({ answers: { 'job npm run check': [FAIL('a.test.ts')], 'base npm run check': [FAIL('a.test.ts')] } });
  fs.writeFileSync(`${b.p.stateDir}-checks-base`, 'a file');
  commit(b.one.worktree, 'x.txt', '1');
  assert.deepEqual((await b.settle()).failed, ['a.test.ts']);
});

test('the starting commit\'s worktree is Starbase\'s own, used again at another commit', async () => {
  const seen = [];
  const w = world({ answers: { 'job npm run check': [FAIL('a.test.ts')], 'base npm run check': (call) => { seen.push([call.worktree, git(call.worktree, 'rev-parse', 'HEAD').trim()]); return { code: 0, output: '', timedOut: false }; } } });
  commit(w.one.worktree, 'x.txt', '1');
  await w.settle();
  const later = commit(w.main, 'm.txt', '1');
  git(w.two.worktree, 'reset', '-q', '--keep', later);
  w.B.auto.base = later;
  commit(w.two.worktree, 'z.txt', '1');
  await w.settle(w.c, w.B);
  assert.deepEqual(seen.map((x) => x[1]), [w.base, later]);
  assert.equal(seen[0][0], seen[1][0]);
  assert.ok(seen[0][0].startsWith(`${fs.realpathSync(w.p.stateDir)}-checks-base/`));
});

test('one job at a time; a run whose commit moved counts for nothing; a lock that can\'t start is red and says so', async () => {
  let going = 0;
  let most = 0;
  const slow = async () => { going += 1; most = Math.max(most, going); await new Promise((r) => setTimeout(r, 30)); going -= 1; return { code: 0, output: '', timedOut: false }; };
  const w = world({ answers: { 'npm run check': slow, 'npm run build': slow } });
  const sha = commit(w.one.worktree, 'x.txt', '1');
  commit(w.two.worktree, 'x.txt', '2');
  await w.c.look(w.A);
  await w.c.look(w.B);
  await w.c.idle();
  assert.equal(most, 1);
  assert.equal((await w.c.look(w.B)).state, 'green');
  const m = world({ answers: { 'npm run check': () => { commit(m.one.worktree, 'later.txt', '1'); return { code: 0, output: '', timedOut: false }; } } });
  const old = commit(m.one.worktree, 'x.txt', '1');
  await m.c.look(m.A);
  await m.c.idle();
  assert.equal(m.c.statusFor(m.A.dir, old).state, 'none');
  assert.notEqual(sha, null);
  const r = world({ answers: { 'npm run check': [{ code: 2, output: 'Starbase did not run this', refused: 'it has no lock' }] } });
  commit(r.one.worktree, 'x.txt', '1');
  assert.deepEqual((await r.settle()).failed, ['npm run check (Starbase could not run it: it has no lock)']);
  const t = world({ answers: { 'npm run check': () => { throw new Error('no temp folder'); } } });
  commit(t.one.worktree, 'x.txt', '1');
  assert.deepEqual((await t.settle()).failed, ['the checks could not be run (no temp folder)']);
});

test('npm ci comes first when node_modules is missing, and nothing after it when it fails', async () => {
  const w = world({ answers: { 'npm ci': [{}] } });
  commit(w.one.worktree, 'package-lock.json', '{}');
  await w.settle();
  assert.deepEqual(w.calls.map((c) => c[1]), ['npm ci', 'npm run check', 'npm run build']);
  const bad = world({ answers: { 'npm ci': [{ code: 1, output: 'E404' }] } });
  commit(bad.one.worktree, 'package-lock.json', '{}');
  assert.deepEqual((await bad.settle()).failed, ['npm ci']);
  assert.deepEqual(bad.calls.map((c) => c[1]), ['npm ci', 'npm ci']);
});

test('the commands: the profile\'s own, else the scripts of the commit or of where the branch started', async () => {
  const scriptsAt = async (sha) => (sha === 'base' ? { check: 'x' } : { build: 'y' });
  assert.deepEqual((await commandsOf({ app: 'app', sha: 'sha', base: 'base', scriptsAt })).map((c) => [c.name, c.rel, c.build]), [['npm run check', 'app', false], ['npm run build', 'app', true]]);
  assert.deepEqual(await commandsOf({ sha: 'sha', base: 'sha', scriptsAt: async () => ({}) }), []);
  const own = await commandsOf({ checks: ['cd app && npm run check', 'cd app && npm run build'], scriptsAt });
  assert.deepEqual(own.map((c) => [c.name, c.rel, c.argv, c.build]), [['cd app && npm run check', '.', ['/bin/sh', '-c', 'cd app && npm run check'], false], ['cd app && npm run build', 'app', ['npm', 'run', 'build'], true]]);
  const w = world({ checks: ['sh check.sh'] });
  commit(w.one.worktree, 'x.txt', '1');
  assert.equal((await w.settle()).state, 'green');
  assert.deepEqual(w.calls, [['job', '/bin/sh -c sh check.sh', '.']]);
});

test('the log is never written through a link', async () => {
  const w = world();
  const out = path.join(w.p.home ?? path.dirname(w.A.dir), 'elsewhere');
  fs.mkdirSync(out);
  fs.symlinkSync(out, path.join(w.A.dir, 'checks'));
  const sha = commit(w.one.worktree, 'x.txt', '1');
  assert.equal((await w.settle()).state, 'green');
  assert.deepEqual(fs.readdirSync(out), []);
  const l = world();
  const s = commit(l.one.worktree, 'x.txt', '1');
  const target = path.join(path.dirname(l.A.dir), 'target');
  fs.writeFileSync(target, 'kept');
  fs.mkdirSync(path.join(l.A.dir, 'checks'));
  fs.symlinkSync(target, path.join(l.A.dir, 'checks', `${s.slice(0, 7)}.log`));
  await l.settle();
  assert.equal(fs.readFileSync(target, 'utf8'), 'kept');
  assert.notEqual(sha, null);
});
