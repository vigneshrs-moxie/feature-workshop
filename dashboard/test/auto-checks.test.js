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
function world({ answers = {}, checks = null, setup = [] } = {}) {
  const p = places({ name: 'checks-' });
  const main = p.main ?? p.mainCheckout;
  const [one, two] = p.jobs ?? [p.one, p.two];
  const gitCommonDir = path.join(main, '.git');
  const scripts = { scripts: { check: 'vitest', build: 'next build' } };
  const base = commit(main, 'package.json', JSON.stringify(scripts), 'base');
  for (const j of [one, two]) git(j.worktree, 'reset', '-q', '--keep', base);
  const jobOf = (j) => ({ dir: j.featureDir, slug: j.slug, auto: { on: true, locked: true, worktree: j.worktree, branch: j.branch, base, gitDir: path.join(gitCommonDir, 'worktrees', path.basename(j.worktree)), gitCommonDir } });
  const calls = [];
  const seenAt = [];
  const counts = new Map();
  const run = async (call) => {
    const name = call.argv.join(' ');
    const at = call.dir === null ? 'base' : 'job';
    seenAt.push(call.worktree);
    calls.push([at, name, path.relative(call.worktree, call.cwd) || '.']);
    const a = answers[`${at} ${name}`] ?? answers[name];
    if (typeof a === 'function') return a(call);
    const k = counts.get(`${at} ${name}`) ?? 0;
    counts.set(`${at} ${name}`, k + 1);
    return { code: 0, output: '', timedOut: false, ...(Array.isArray(a) ? a[Math.min(k, a.length - 1)] : {}) };
  };
  const ended = [];
  const make = () => createAutoChecks({ run, git: runGit, stateDir: p.stateDir, now: () => new Date('2026-11-24T10:00:00Z'), profileOf: async () => ({ checks: checks ?? [], app: null, setup }), changed: (d) => ended.push(d) });
  const c = make();
  const A = jobOf(one);
  const B = jobOf(two);
  const settle = async (x = c, job = A) => { const s = await x.look(job); if (s.state !== 'queued') return s; await x.idle(); return x.look(job); };
  return { p, c, make, A, B, one, two, main, base, calls, places: seenAt, settle, ended };
}
const FAIL = (...names) => ({ code: 1, output: names.map((n) => ` FAIL  ${n}`).join('\n') });

test('not a locked job: off, nothing is run', async () => {
  const w = world();
  // A locked job whose Auto is off is off here (it stays locked, second fix wave, but the checks before PR #1 are Auto's).
  for (const auto of [null, { on: true }, { ...w.A.auto, on: false }, { ...w.A.auto, on: false, cleaned: '2026-11-28T10:00:00.000Z' }]) assert.deepEqual(await w.c.look({ dir: w.A.dir, auto }), { state: 'off' });
  await assert.rejects(w.c.look({ dir: w.A.dir, auto: { on: true, locked: true } }), /not whole/);
  assert.deepEqual(w.calls, []);
});

test('green: queued, run on the worktree\'s commit, kept per commit and over a restart; a new commit runs again', async () => {
  const w = world();
  const sha = commit(w.one.worktree, 'x.txt', '1');
  const first = await w.c.look(w.A);
  assert.deepEqual(first, { state: 'queued', sha });
  assert.ok(['queued', 'running'].includes((await w.c.look(w.A)).state));
  await w.c.idle();
  assert.deepEqual(await w.c.look(w.A), { state: 'green', sha });
  assert.deepEqual(w.calls, [['job', 'npm run check', '.'], ['job', 'npm run build', '.']]);
  // In Starbase's own checkout of the commit, never the job's worktree.
  assert.ok(w.places.every((p) => p.startsWith(`${fs.realpathSync(w.p.stateDir)}-checks/job-`) && p !== w.one.worktree));
  assert.deepEqual(w.make().statusFor(w.A.dir, sha), { state: 'green' });
  assert.deepEqual(w.make().statusFor(w.B.dir, sha), { state: 'none' });
  const log = fs.readFileSync(path.join(w.A.dir, 'checks', `${sha.slice(0, 7)}.log`), 'utf8');
  assert.match(log, /\$ npm run check\n/);
  // A green commit with changes beside it: commit them first.
  fs.writeFileSync(path.join(w.one.worktree, 'y.txt'), '1');
  assert.equal((await w.c.look(w.A)).state, 'dirty');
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
  fs.mkdirSync(`${b.p.stateDir}-checks`, { recursive: true });
  fs.writeFileSync(`${b.p.stateDir}-checks/base-orbit-${(await import('node:crypto')).createHash('sha256').update(path.join(b.main, '.git')).digest('hex').slice(0, 8)}`, 'a file');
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
  assert.ok(seen[0][0].startsWith(`${fs.realpathSync(w.p.stateDir)}-checks/base-`));
});

test('one job at a time; a lock that can\'t start is red and says so', async () => {
  let going = 0;
  let most = 0;
  const slow = async () => { going += 1; most = Math.max(most, going); await new Promise((r) => setTimeout(r, 30)); going -= 1; return { code: 0, output: '', timedOut: false }; };
  const w = world({ answers: { 'npm run check': slow, 'npm run build': slow } });
  commit(w.one.worktree, 'x.txt', '1');
  commit(w.two.worktree, 'x.txt', '2');
  await w.c.look(w.A);
  await w.c.look(w.B);
  await w.c.idle();
  assert.equal(most, 1);
  assert.equal((await w.c.look(w.B)).state, 'green');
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
  commit(w.one.worktree, 'x.txt', '1');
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
});

test('no command to run is not green: nothing', async () => {
  const w = world();
  commit(w.one.worktree, 'package.json', '{}'); // the base has scripts, the branch does not: still run (red, not done)
  assert.equal((await w.c.look(w.A)).state, 'queued');
  const none = world();
  fs.writeFileSync(path.join(none.main, 'package.json'), '{}');
  git(none.main, 'commit', '-qam', 'no scripts');
  none.A.auto.base = git(none.main, 'rev-parse', 'HEAD').trim();
  git(none.one.worktree, 'reset', '-q', '--keep', none.A.auto.base);
  commit(none.one.worktree, 'x.txt', '1');
  assert.equal((await none.c.look(none.A)).state, 'nothing');
  assert.deepEqual(none.calls, []);
});

test('the starting commit excuses count by count, never a higher total, never a failure with no name', async () => {
  const ts = (n) => ({ code: 1, output: Array.from({ length: n }, (_, k) => `a.ts(${k + 1},1): error TS2322: x`).join('\n') });
  const more = world({ answers: { 'job npm run check': [ts(2)], 'base npm run check': [ts(1)] } });
  commit(more.one.worktree, 'x.txt', '1');
  assert.deepEqual((await more.settle()).failed, ['a.ts TS2322']);
  const same = world({ answers: { 'job npm run check': [ts(2)], 'base npm run check': [ts(2)] } });
  commit(same.one.worktree, 'x.txt', '1');
  assert.equal((await same.settle()).state, 'green');
  const hidden = world({ answers: { 'job npm run check': [{ code: 1, output: ' FAIL  a.test.ts\n⎯⎯ Unhandled Errors ⎯⎯' }], 'base npm run check': [{ code: 1, output: ' FAIL  a.test.ts' }] } });
  commit(hidden.one.worktree, 'x.txt', '1');
  assert.deepEqual((await hidden.settle()).failed, ['npm run check (more failed than at the branch\'s starting commit)']);
});

test('npm ci runs in each folder a command works in, again only when its lock file changed', async () => {
  const w = world({ checks: ['cd app && npm run check', 'cd app && npm run build'] });
  fs.mkdirSync(path.join(w.one.worktree, 'app'));
  commit(w.one.worktree, 'app/package-lock.json', '{}');
  await w.settle();
  assert.deepEqual(w.calls.map((c) => [c[1], c[2]]), [['npm ci', 'app'], ['/bin/sh -c cd app && npm run check', '.'], ['npm run build', 'app']]);
  // Its node_modules there now (the fake made none): the next commit with the same lock file installs nothing.
  fs.mkdirSync(path.join(w.places[0], 'app', 'node_modules'), { recursive: true });
  w.calls.length = 0;
  commit(w.one.worktree, 'y.txt', '1');
  await w.settle();
  assert.deepEqual(w.calls.map((c) => c[1]), ['/bin/sh -c cd app && npm run check', 'npm run build']);
  w.calls.length = 0;
  commit(w.one.worktree, 'app/package-lock.json', '{"v":2}');
  await w.settle();
  assert.equal(w.calls[0][1], 'npm ci');
});

test('before a push: never waited for, started when nothing is known; PR #1 only from a green pushed commit; a restart mid-run runs again', async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  const w = world({ answers: { 'npm run check': async () => { await held; return { code: 0, output: '', timedOut: false }; } } });
  const sha = commit(w.one.worktree, 'x.txt', '1');
  assert.ok(['queued', 'running'].includes((await w.c.forPush(w.A, sha)).state), 'answered at once');
  assert.equal(w.make().statusFor(w.A.dir, sha).state, 'none', 'a restart now runs it again');
  release();
  await w.c.idle();
  assert.equal((await w.c.forPush(w.A, sha)).state, 'green');
  assert.equal(w.c.pushedGreen(w.A.dir), null, 'nothing pushed yet');
  await w.c.pushed(w.A.dir, sha);
  assert.equal(w.make().pushedGreen(w.A.dir), sha);
  await assert.rejects(w.c.forPush(w.A, 'HEAD'), /not known/);
  const r = world({ answers: { 'job npm run check': [FAIL('a.test.ts')] } });
  const red = commit(r.one.worktree, 'x.txt', '1');
  await r.c.forPush(r.A, red);
  await r.c.idle();
  assert.deepEqual(await r.c.forPush(r.A, red), { state: 'red', failed: ['a.test.ts'] });
});

test('kept on disk: what a refused push waits on, and which commits\' reds were counted (once each)', async () => {
  const w = world();
  const sha = commit(w.one.worktree, 'x.txt', '1');
  assert.equal(w.c.awaiting(w.A.dir), null);
  await w.c.awaitFor(w.A.dir, sha);
  assert.equal(w.make().awaiting(w.A.dir), sha);
  await w.c.doneWaiting(w.A.dir);
  assert.equal(w.make().awaiting(w.A.dir), null);
  assert.equal(await w.c.countRed(w.A.dir, sha), true);
  assert.equal(await w.c.countRed(w.A.dir, sha), false);
  assert.equal(await w.make().countRed(w.A.dir, sha), false, 'after a restart too');
  assert.equal(await w.c.countRed(w.B.dir, sha), true, 'per job');
  assert.equal(await w.c.headFor(w.A), sha);
});

test('the dirty look leaves out the files Starbase itself wrote, while they hold what it wrote', async () => {
  const w = world();
  commit(w.one.worktree, 'x.txt', '1');
  fs.mkdirSync(path.join(w.one.worktree, 'docs', 'decisions'), { recursive: true });
  const rel = 'docs/decisions/ORBIT-0001-x.md';
  fs.writeFileSync(path.join(w.one.worktree, rel), 'decided\n');
  assert.equal((await w.c.look(w.A)).state, 'dirty');
  await w.c.wrote(w.A.dir, [{ rel, text: 'decided\n' }]);
  assert.equal((await w.c.look(w.A)).state, 'queued');
  await w.c.idle();
  fs.writeFileSync(path.join(w.one.worktree, rel), 'changed by the crew\n');
  assert.equal((await w.c.look(w.A)).state, 'dirty');
  fs.writeFileSync(path.join(w.one.worktree, rel), 'decided\n');
  fs.writeFileSync(path.join(w.one.worktree, 'other.txt'), 'x');
  assert.equal((await w.c.look(w.A)).state, 'dirty');
});

test('the saved file keeps the last 200 of each kind', async () => {
  const w = world();
  const sha = commit(w.one.worktree, 'x.txt', '1');
  for (let k = 0; k < 205; k++) await w.c.pushed(`/jobs/j${k}`, sha);
  const kept = JSON.parse(fs.readFileSync(path.join(w.p.stateDir, 'auto-checks.json'), 'utf8')).pushed;
  assert.equal(Object.keys(kept).length, 200);
  assert.equal(kept['/jobs/j0'], undefined);
  assert.equal(kept['/jobs/j204'], sha);
});

test('after npm ci: the profile\'s setup lines, every time; with none, prisma\'s client where it is used; a failed one is "setup"', async () => {
  const w = world({ checks: ['cd app && npm run check'], setup: ['cd app && npm install', 'cd app && npx prisma generate'] });
  fs.mkdirSync(path.join(w.one.worktree, 'app'));
  commit(w.one.worktree, 'app/package-lock.json', '{}');
  assert.equal((await w.settle()).state, 'green');
  assert.deepEqual(w.calls.map((c) => c[1]), ['npm ci', '/bin/sh -c cd app && npm install', '/bin/sh -c cd app && npx prisma generate', '/bin/sh -c cd app && npm run check']);
  const p = world();
  commit(p.one.worktree, 'package.json', JSON.stringify({ scripts: { check: 'x' }, devDependencies: { prisma: '6' } }));
  await p.settle();
  assert.deepEqual(p.calls.map((c) => c[1]), ['npx --no-install prisma generate', 'npm run check', 'npm run build'], 'the build: the starting commit has it');
  const bad = world({ setup: ['npx prisma generate'], answers: { '/bin/sh -c npx prisma generate': [{ code: 1, output: 'no engine' }] } });
  commit(bad.one.worktree, 'x.txt', '1');
  assert.deepEqual((await bad.settle()).failed, ['setup']);
  assert.equal(bad.calls.some((c) => c[1] === 'npm run check'), false);
});

test('one checks checkout per repository, reused by every job (final fix wave, item 9)', async () => {
  const w = world();
  commit(w.one.worktree, 'x.txt', '1');
  commit(w.two.worktree, 'z.txt', '2');
  await w.settle(w.c, w.A);
  await w.settle(w.c, w.B);
  const used = [...new Set(w.places)];
  assert.equal(used.length, 1, used.join(', '));
  assert.ok(used[0].startsWith(`${fs.realpathSync(w.p.stateDir)}-checks/job-`));
  assert.ok(!used[0].includes(path.basename(w.A.dir)) && !used[0].includes(path.basename(w.B.dir)), 'named by the repository, not a job');
  assert.deepEqual(fs.readdirSync(`${fs.realpathSync(w.p.stateDir)}-checks`).filter((n) => n.startsWith('job-')), [path.basename(used[0])]);
});

test('a commit that differs from a green one of its past only in the decisions file Starbase wrote, as written, is green with nothing run (final fix wave, item 10)', async () => {
  const w = world();
  const green = commit(w.one.worktree, 'x.txt', '1');
  assert.equal((await w.settle(w.c, w.A)).state, 'green');
  const ran = w.calls.length;
  const text = '# Decisions\n\n- one\n';
  fs.mkdirSync(path.join(w.one.worktree, 'docs', 'decisions'), { recursive: true });
  await w.c.wrote(w.A.dir, [{ rel: 'docs/decisions/orbit-1.md', text }]);
  const next = commit(w.one.worktree, 'docs/decisions/orbit-1.md', text, 'decisions');
  assert.deepEqual(await w.c.forPush(w.A, next), { state: 'green' });
  assert.equal(w.calls.length, ran, 'nothing run');
  assert.equal(w.c.statusFor(w.A.dir, next).state, 'green');
  await w.c.pushed(w.A.dir, next);
  assert.equal(w.c.pushedGreen(w.A.dir), next, 'PR #1 may open from it');
  assert.equal((await w.c.look(w.A)).state, 'green');
  // The file changed after Starbase wrote it, or code changed too, or the green one is not in its past: run as any commit.
  const edited = commit(w.one.worktree, 'docs/decisions/orbit-1.md', `${text}- added by the crew\n`, 'edit');
  assert.notEqual((await w.c.forPush(w.A, edited)).state, 'green');
  await w.c.idle();
  const w2 = world();
  commit(w2.one.worktree, 'x.txt', '1');
  assert.equal((await w2.settle(w2.c, w2.A)).state, 'green');
  await w2.c.wrote(w2.A.dir, [{ rel: 'docs/decisions/orbit-1.md', text }]);
  fs.mkdirSync(path.join(w2.one.worktree, 'docs', 'decisions'), { recursive: true });
  fs.writeFileSync(path.join(w2.one.worktree, 'docs', 'decisions', 'orbit-1.md'), text);
  const both = commit(w2.one.worktree, 'src.ts', 'code', 'code and decisions');
  assert.notEqual((await w2.c.forPush(w2.A, both)).state, 'green');
  await w2.c.idle();
  void green;
});

test('the shared checks checkout is cleaned when the job changes: nothing job A left is there for job B, and npm ci runs again (second fix wave, E)', async () => {
  const seen = [];
  const w = world({ answers: { 'npm run check': (call) => {
    const job = call.dir;
    seen.push([job, fs.existsSync(path.join(call.worktree, 'left-by-a.txt')), fs.existsSync(path.join(call.worktree, 'node_modules', 'x.js'))]);
    if (job === w.A.dir) { fs.writeFileSync(path.join(call.worktree, 'left-by-a.txt'), 'x'); fs.mkdirSync(path.join(call.worktree, 'node_modules'), { recursive: true }); fs.writeFileSync(path.join(call.worktree, 'node_modules', 'x.js'), 'x'); }
    return { code: 0, output: '', timedOut: false };
  } } });
  fs.writeFileSync(path.join(w.main, '.gitignore'), 'node_modules/\n');
  commit(w.one.worktree, 'x.txt', '1');
  commit(w.two.worktree, 'z.txt', '2');
  await w.settle(w.c, w.A);
  const a2 = commit(w.one.worktree, 'x2.txt', '1');
  await w.settle(w.c, w.A);
  await w.settle(w.c, w.B);
  assert.deepEqual(seen.map(([d, f, n]) => [d === w.A.dir ? 'A' : 'B', f, n]), [['A', false, false], ['A', true, true], ['B', false, false]], 'A\'s second run keeps its own; B finds none of it');
  void a2;
});

test('before each run, what an earlier run left in that checkout is ended: the job\'s checkout and the base\'s (third look, H)', async () => {
  const ends = [];
  const w = world();
  const c = createAutoChecks({ run: async () => ({ code: 0, output: '' }), git: runGit, stateDir: w.p.stateDir, beforeRun: async (place) => { ends.push(place); } });
  commit(w.one.worktree, 'x.txt', '1');
  await c.look(w.A); await c.idle();
  assert.ok(ends.length >= 1 && ends.every((x) => x.startsWith(`${fs.realpathSync(w.p.stateDir)}-checks/`)), ends.join(', '));
  // A failing first look runs at the base too: its checkout is ended first as well.
  const ends2 = [];
  const failing = createAutoChecks({ run: async (call) => (call.argv.join(' ') === 'npm run check' ? FAIL('a.test.ts') : { code: 0, output: '' }), git: runGit, stateDir: w.p.stateDir, beforeRun: async (place) => { ends2.push(path.basename(place)); }, now: () => new Date() });
  commit(w.one.worktree, 'y.txt', '2');
  await failing.look(w.A); await failing.idle();
  assert.ok(ends2.some((n) => n.startsWith('job-')) && ends2.some((n) => n.startsWith('base-')), ends2.join(', '));
  // One that throws holds nothing up.
  const throwing = createAutoChecks({ run: async () => ({ code: 0, output: '' }), git: runGit, stateDir: w.p.stateDir, beforeRun: async () => { throw new Error('no ps'); } });
  commit(w.one.worktree, 'z.txt', '3');
  await throwing.look(w.A); await throwing.idle();
  assert.equal((await throwing.look(w.A)).state, 'green');
});
