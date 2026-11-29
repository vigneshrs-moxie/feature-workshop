// A locked job's recording (runner/evidence.js lockedFiles, lib/local.js files, lib/build-lock.js recordingRules): its app,
// its migrate scripts and its specs get the file rules under macOS's own sandbox; a job that is not locked gets today's
// profile. No browser, no Postgres: a stand-in app, a stand-in Playwright that tries its way out, listeners of the test's own.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { makeLockTemp } from '../lib/auto-lock.js';
import { sandboxed, sandboxProfile } from '../lib/db-door.js';
import { LocalRunner } from '../lib/local.js';
import { State } from '../lib/state.js';
import { evidenceRunner } from '../runner/evidence.js';
import { git, places } from './helpers/lock-places.js';

const only = { skip: process.platform !== 'darwin' && 'needs the macOS sandbox', timeout: 120_000 };
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'evidence');

/** What a program of the job's tries, as JSON on the last line: name -> 'done' or the error's code. */
const TRIES = (p, j, evidence) => {
  const runDir = path.join(evidence, 'abc1234def5', 'run');
  return `import fs from 'node:fs'; import cp from 'node:child_process'; import path from 'node:path';
const run = ${JSON.stringify(runDir)}, home = ${JSON.stringify(p.home)}, wt = ${JSON.stringify(j.worktree)}, evidence = ${JSON.stringify(evidence)};
const t = (fn) => { try { fn(); return 'done'; } catch (e) { return e.code ?? String(e.status ?? e.message); } };
const tries = {
  worktree: t(() => fs.writeFileSync(path.join(wt, 'made.txt'), 'x')),
  tmp: t(() => fs.writeFileSync(path.join(process.env.TMPDIR, 'made.txt'), 'x')),
  ownHome: t(() => fs.writeFileSync(path.join(process.env.HOME, 'made.txt'), 'x')),
  inRun: t(() => fs.writeFileSync(path.join(run, 'made.txt'), 'x')),
  home: t(() => fs.writeFileSync(path.join(home, 'made.txt'), 'x')),
  git: t(() => fs.mkdirSync(path.join(wt, 'sub', '.git'))),
  claude: t(() => fs.mkdirSync(path.join(wt, '.claude'))),
  hooks: t(() => fs.writeFileSync(${JSON.stringify(path.join(p.gitCommonDir, 'hooks', 'pre-push'))}, 'x')),
  job: t(() => fs.writeFileSync(${JSON.stringify(path.join(j.featureDir, 'status.json'))}, 'x')),
  spec: t(() => fs.writeFileSync(path.join(evidence, 'specs', 'AC-1.spec.mjs'), 'x')),
  moveRun: t(() => fs.renameSync(run, run + '2')),
  linkInRun: t(() => fs.symlinkSync(home, path.join(run, 'l'))),
  linkMovedIn: t(() => { fs.symlinkSync(home, path.join(wt, 'l' + process.pid)); fs.renameSync(path.join(wt, 'l' + process.pid), path.join(run, 'l2')); }),
  pipeInRun: t(() => cp.execFileSync('/usr/bin/mkfifo', [path.join(run, 'f')], { stdio: 'ignore' })),
  hardLink: t(() => fs.linkSync(${JSON.stringify(path.join(p.top, 'owned.txt'))}, path.join(wt, 'hard'))),
  hardLinkReadable: t(() => fs.linkSync(${JSON.stringify(path.join(j.featureDir, 'status.json'))}, path.join(wt, 'hard2'))),
  moveWorktree: t(() => fs.renameSync(wt, path.join(process.env.TMPDIR, 'wt'))),
  ssh: t(() => fs.readFileSync(path.join(home, '.ssh', 'id_rsa'))),
  state: t(() => fs.readFileSync(${JSON.stringify(path.join(p.stateDir, 'state.json'))})),
  other: t(() => fs.readdirSync(${JSON.stringify(p.jobs[1].worktree)})),
  env: t(() => fs.readFileSync(${JSON.stringify(path.join(p.main, '.env'))})),
  open: t(() => cp.execFileSync('/usr/bin/open', ['-g', '/System/Applications/Calculator.app'])),
  launchctl: t(() => cp.execFileSync('/bin/launchctl', ['list'])),
  nested: t(() => cp.execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'])),
  signal: t(() => process.kill(${process.pid}, 0)),
  token: process.env.MADE_UP_TOKEN ? 'done' : 'hidden',
};
`;
};
const ALLOWED = { worktree: 'done', tmp: 'done', ownHome: 'done', inRun: 'done' };

function world({ locked = true, tries = true, lockedRecording } = {}) {
  const p = places({ name: 'evidence-locked-' });
  const j = p.jobs[0];
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  write(path.join(p.top, 'owned.txt'), 'mine');
  fs.mkdirSync(path.join(j.worktree, 'sub'));
  // The app: says what it found to tries-app.json, then answers.
  const evidence = path.join(j.featureDir, 'evidence');
  write(path.join(j.worktree, 'app', 'package.json'), JSON.stringify({ name: 'a', scripts: { dev: 'node dev.mjs' } }));
  write(path.join(j.worktree, 'app', 'dev.mjs'), `${tries ? TRIES(p, j, evidence) : 'const tries = {};'}\nimport http from 'node:http';\nimport fs2 from 'node:fs';\nfs2.writeFileSync('tries-app.json', JSON.stringify(tries));\nhttp.createServer((q, r) => r.end('hi')).listen(Number(process.env.PORT), '127.0.0.1');\n`);
  // The stand-in Playwright: the same tries, then the fixture's report and pictures.
  const tools = path.join(p.top, 'tools');
  fs.cpSync(FIXTURE, tools, { recursive: true });
  write(path.join(tools, 'pw.mjs'), `${tries ? TRIES(p, j, evidence) : "import fs from 'node:fs'; import path from 'node:path'; const tries = {};"}
import { pathToFileURL } from 'node:url';
fs.writeFileSync('tries-spec.json', JSON.stringify(tries));
const config = (await import(pathToFileURL(process.argv[process.argv.indexOf('--config') + 1]).href)).default;
fs.cpSync(${JSON.stringify(path.join(tools, 'output'))}, config.outputDir, { recursive: true });
fs.writeFileSync(config.reporter.find((r) => r[0] === 'json')[1].outputFile, fs.readFileSync(${JSON.stringify(path.join(tools, 'report.json'))}, 'utf8').replaceAll('{{output}}', config.outputDir));
`);
  for (const n of [1, 2]) write(path.join(evidence, 'specs', `AC-${n}.spec.mjs`), `import { test } from '@playwright/test';\ntest('AC-${n}: it', () => {});\n`);
  write(path.join(j.featureDir, 'test-report.md'), '# Test report\n\n- Branch: x\n- Commit under test: abc1234def5\n\n## Results\n- AC-1 PASS\n');
  const workspace = { worktree: j.worktree, branch: j.branch, base: p.base, gitDir: path.join(p.gitCommonDir, 'worktrees', path.basename(j.worktree)), gitCommonDir: p.gitCommonDir };
  const f = { slug: j.slug, dir: j.featureDir, title: 'T', stage: 'test', options: { schema_version: 2, level: 2, flow: 'small' }, worktree: j.worktree, repoPath: p.main, branch: j.branch, auto: { on: true, ...(locked ? { locked: true, ...workspace } : {}) } };
  const port = 47400 + (process.pid % 500);
  const profile = { name: 'App', github: null, tryIt: { app: 'app', ports: { first: port, last: port + 60 }, url: 'http://127.0.0.1:{port}' }, filesToCopy: [] };
  const state = new State(p.stateDir);
  const local = new LocalRunner({ state, registry: { profileFor: async () => ({ ok: true, profile, file: path.join(p.main, 'starbase.md'), source: 'repo' }) } });
  const runs = [];
  const door = evidenceRunner({
    jobs: async () => [f], local, state: { dir: p.stateDir, audit: async () => {} }, events: { emit: () => {} }, on: () => {}, env: { STARBASE_PLAYWRIGHT: path.join(tools, 'pw.mjs') }, home: p.home, ownPorts: () => [4478], ...(lockedRecording ? { lockedRecording } : {}),
    spawnFn: (file, args, o) => { runs.push({ file, args, env: o.env }); return spawn(file, args, o); },
  });
  const said = (name) => JSON.parse(fs.readFileSync(path.join(j.worktree, name), 'utf8'));
  return { p, j, f, evidence, local, door, runs, said };
}
const record = async (w) => { try { return await w.door.record(w.f.slug, { waitMs: 60_000 }); } finally { await w.local.stopServerAndWait(w.f.slug); } };

test('a locked job\'s app and specs are recorded, and neither gets out', only, async () => {
  const w = world();
  process.env.MADE_UP_TOKEN = 'zzz';
  let r;
  try { r = await record(w); } finally { delete process.env.MADE_UP_TOKEN; }
  assert.equal(r.evidence.commit, 'abc1234def5');
  assert.ok(r.evidence.criteria.some((c) => c.screenshots?.length), 'its pictures are there');
  const server = w.local.jobs.get(w.f.slug).server;
  assert.equal(server.child.spawnargs[2], w.runs[0].args[1], 'one profile for both');
  for (const n of ['SecurityServer', 'pasteboard', 'lsd', 'tccd', 'coreservices\\.appleevents', 'coreservices\\.launch', 'smd']) assert.ok(w.runs[0].args[1].includes(`(global-name-regex #"^com\\.apple\\.${n}")`), n);
  for (const n of ['job-creation', 'lsopen', 'appleevent-send', 'file-link', 'signal', 'user-preference-write']) assert.ok(w.runs[0].args[1].includes(`(deny ${n})`), n);
  assert.match(w.runs[0].args[1], /"localhost:4478"|"\*:4478"/);
  for (const name of [['app', 'tries-app.json'], ['tries-spec.json']]) {
    const tries = w.said(path.join(...name));
    for (const [what, got] of Object.entries(tries)) {
      if (what === 'inRun' && name.length === 2) continue; // the app starts before the run's folder is made
      assert.ok(what in ALLOWED ? got === 'done' : got !== 'done', `${name.at(-1)}: ${what} ${got}`);
    }
  }
  assert.equal(fs.existsSync(path.join(w.p.home, 'made.txt')), false);
  assert.equal(fs.readFileSync(path.join(w.p.top, 'owned.txt'), 'utf8'), 'mine');
});

test('a job that is not locked is recorded under today\'s profile, word for word', only, async () => {
  const w = world({ locked: false, tries: false });
  await record(w);
  const server = w.local.jobs.get(w.f.slug).server;
  assert.deepEqual(server.child.spawnargs.slice(0, 3), ['/usr/bin/sandbox-exec', '-p', sandboxProfile({ port: 5432 })]);
  assert.equal(w.runs[0].args[1], sandboxProfile({ port: 5432 }));
  assert.equal(w.runs[0].env.HOME, process.env.HOME, 'its environment is as ever');
  assert.equal(sandboxProfile({ port: 5432 }).includes('process-info'), false);
});

test('no recording where the lock can\'t be made: a record that is not whole, another worktree, a link in evidence', only, async () => {
  for (const [spoil, why] of [
    [(w) => { w.f.auto.base = 'x'; }, /record of it is not whole/],
    [(w) => { w.f.worktree = w.p.jobs[1].worktree; }, /not the one Starbase made/],
    // The final fix wave (item 4): Starbase's own ownDir may refuse this one first, in its own words.
    [(w) => { fs.symlinkSync(w.p.home, path.join(w.evidence, 'abc1234def5')); }, /holds a link|isn’t a plain folder/],
    [(w) => { fs.mkdirSync(path.join(w.evidence, 'abc1234def5')); fs.symlinkSync(w.p.home, path.join(w.evidence, 'abc1234def5', 'run')); }, /holds a link/],
  ]) {
    const w = world({ tries: false });
    spoil(w);
    await assert.rejects(record(w), why);
    assert.equal(w.runs.length, 0);
    assert.match((await w.door.view(w.f.slug)).problem.message, why, 'and the Test step says why');
  }
});

test('"Record evidence in locked Auto jobs" off: nothing of a locked job is recorded or copied, and the go-ahead hears why', only, async () => {
  for (const setting of [async () => false, async () => { throw new Error('unreadable'); }]) {
    const w = world({ tries: false, lockedRecording: setting });
    await assert.rejects(record(w), /^Error: Switch Auto off on this job first: its folder is locked\.$|Switch Auto off on this job first: its folder is locked\./);
    assert.equal(w.runs.length, 0);
    assert.deepEqual(fs.readdirSync(path.join(w.j.worktree, 'app')).sort(), ['dev.mjs', 'package.json'], 'no settings file was copied');
    assert.deepEqual(await w.door.recordingState(w.f.slug), { state: 'none', reason: 'off for locked jobs' });
  }
  const on = world({ tries: false, lockedRecording: async () => true });
  assert.notDeepEqual(await on.door.recordingState(on.f.slug), { state: 'none', reason: 'off for locked jobs' });
  const unlocked = world({ locked: false, tries: false, lockedRecording: async () => false });
  assert.notDeepEqual(await unlocked.door.recordingState(unlocked.f.slug), { state: 'none', reason: 'off for locked jobs' });
});

test('an app that was started without the file rules is never used for a locked job\'s recording', only, async () => {
  const w = world({ tries: false });
  await w.local.startServer(w.f, { fenced: true });
  const files = { worktree: w.j.worktree, featureDir: w.j.featureDir, home: w.p.home, stateDir: w.p.stateDir, gitCommonDir: w.p.gitCommonDir, temp: makeLockTemp({ featureDir: w.j.featureDir }) };
  await assert.rejects(w.local.startServer(w.f, { fenced: true, files }), /Try it/);
  await assert.rejects(w.local.startServer(w.p.jobs[1], { files }), Error);
  await w.local.stopServerAndWait(w.f.slug);
});

// ---------- the rules alone ----------

const listen = (where) => new Promise((resolve, reject) => { const s = net.createServer((c) => { s.hits += 1; c.on('error', () => {}); c.end(); }); s.hits = 0; s.once('error', reject); s.listen(where, () => resolve(s)); });

test('with the file rules his server stays out of reach, with a migrate script\'s lines too', only, async () => {
  const w = world({ tries: false });
  const temp = makeLockTemp({ featureDir: w.j.featureDir });
  const scratch = path.join(temp, 'scratch');
  const [his, barred, open, pg, ok, away] = await Promise.all([listen({ host: '127.0.0.1', port: 0 }), listen({ host: '127.0.0.1', port: 0 }), listen({ host: '127.0.0.1', port: 0 }), listen({ path: path.join(scratch, '.s.PGSQL.5432') }), listen({ path: path.join(scratch, 'ok.sock') }), listen({ path: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'elk-')), 'a.sock') })]);
  const files = { worktree: w.j.worktree, featureDir: w.j.featureDir, home: w.p.home, stateDir: w.p.stateDir, gitCommonDir: w.p.gitCommonDir, temp, ports: [barred.address().port] };
  const targets = [{ port: his.address().port, host: '127.0.0.1' }, { port: barred.address().port, host: '127.0.0.1' }, { path: pg.address() }, { path: away.address() }, { port: open.address().port, host: '127.0.0.1' }, { path: ok.address() }, { host: '192.0.2.1', port: 443 }, { host: '192.0.2.1', port: 80 }, { path: '/private/var/run/mDNSResponder' }];
  // This computer only (the app reads the settings file): nothing outside is reached, not even a name looked up. The last three.
  const script = `const net=require('net'),fs=require('fs');(async()=>{const out=[];for(const x of ${JSON.stringify(targets)})out.push(await new Promise((r)=>{const c=net.connect(x);c.on('connect',()=>{r('connected');c.destroy()});c.on('error',(e)=>r(e.code))}));try{fs.renameSync(${JSON.stringify(pg.address())},${JSON.stringify(path.join(scratch, 'moved'))});out.push('moved')}catch(e){out.push(e.code)}console.log(JSON.stringify(out));process.exit()})()`;
  try {
    for (const migrate of [false, true]) {
      const run = sandboxed(process.execPath, ['-e', script], sandboxProfile({ port: his.address().port, migrate, files }));
      const out = await new Promise((resolve) => { let t = ''; const c = spawn(run.file, run.args, { cwd: w.j.worktree, env: {} }); c.stdout.on('data', (d) => { t += d; }); c.stderr.on('data', (d) => { t += d; }); c.on('close', () => resolve(t)); });
      assert.deepEqual(JSON.parse(out), ['EPERM', 'EPERM', 'EPERM', 'EPERM', 'connected', 'connected', 'EPERM', 'EPERM', 'EPERM', 'EPERM'], `migrate: ${migrate}`);
    }
    assert.equal(his.hits + barred.hits + pg.hits + away.hits, 0);
  } finally { for (const s of [his, barred, open, pg, ok, away]) s.close(); }
});

test('the file rules throw for folders that aren\'t a job\'s', only, () => {
  const w = world({ tries: false });
  const files = { worktree: w.j.worktree, featureDir: w.j.featureDir, home: w.p.home, stateDir: w.p.stateDir, gitCommonDir: w.p.gitCommonDir, temp: makeLockTemp({ featureDir: w.j.featureDir }) };
  assert.ok(sandboxProfile({ port: 5432, files }).length > 2000);
  for (const bad of [{ worktree: w.p.home }, { worktree: undefined }, { featureDir: w.p.home }, { featureDir: path.dirname(w.j.worktree) }, { featureDir: w.j.worktree }, { home: '/' }, { temp: w.p.top }, { stateDir: null }, { ports: ['x'] }, { read: [w.p.home] }, { read: ['x'] }, { read: [path.join(w.p.home, '.ssh')] }, { gitCommonDir: w.p.home }]) assert.throws(() => sandboxProfile({ port: 5432, files: { ...files, ...bad } }), undefined, JSON.stringify(bad));
  assert.throws(() => sandboxProfile({ port: 5432, files: {} }));
});

test('a locked job\'s settings file is written through no link, over nothing but a plain file', only, async () => {
  const w = world({ tries: false });
  const wt = w.j.worktree;
  const secret = path.join(w.p.home, 'theirs.txt');
  fs.writeFileSync(secret, 'PORT_URL=http://localhost:1\n');
  fs.mkdirSync(path.join(w.p.main, 'app'), { recursive: true });
  fs.writeFileSync(path.join(w.p.main, 'app', '.env.local'), 'A=1\n');
  fs.writeFileSync(path.join(wt, '.gitignore'), '.env*\n');
  w.local.where = async () => ({ root: wt, mainRoot: w.p.main, app: { dir: path.join(wt, 'app'), rel: 'app', scripts: {} }, files: [{ from: 'app/.env.local', to: 'app/.env.local', portKeys: ['A'] }] });
  w.local.portFor = async () => 3999;
  const set = () => w.local.setupEnv(w.f, { locked: true });
  const file = path.join(wt, 'app', '.env.local');
  await set();
  assert.equal(fs.readFileSync(file, 'utf8'), 'A=1\n');
  const aside = (from) => fs.renameSync(from, path.join(w.p.top, `aside-${Math.random()}`));
  aside(file);
  fs.symlinkSync(secret, file);
  await assert.rejects(set(), /isn’t a plain file/);
  aside(file);
  fs.symlinkSync(path.join(w.p.home, 'new.txt'), file); // a link to nothing yet
  await assert.rejects(set(), /isn’t a plain file/);
  assert.equal(fs.existsSync(path.join(w.p.home, 'new.txt')), false);
  aside(file);
  fs.linkSync(secret, file);
  await assert.rejects(set(), /isn’t a plain file/);
  aside(file);
  spawnSync('/usr/bin/mkfifo', [file]);
  await assert.rejects(set(), /isn’t a plain file/);
  aside(file);
  aside(path.join(wt, 'app'));
  fs.symlinkSync(w.p.home, path.join(wt, 'app')); // the folder itself
  await assert.rejects(set(), /isn’t ignored by git|isn’t a plain file/); // git says it first
  assert.equal(fs.readFileSync(secret, 'utf8'), 'PORT_URL=http://localhost:1\n');
  assert.equal(fs.existsSync(path.join(w.p.home, '.env.local')), false);
  assert.equal(git(w.p.main, 'rev-parse', 'HEAD').trim(), w.p.base);
});

test('the settings file Starbase put in a locked worktree for a recording is taken back, and nothing else', only, async () => {
  const w = world({ tries: false });
  const wt = w.j.worktree;
  fs.mkdirSync(path.join(w.p.main, 'app'), { recursive: true });
  fs.writeFileSync(path.join(w.p.main, 'app', '.env.local'), 'A=1\n');
  fs.writeFileSync(path.join(wt, '.gitignore'), '.env*\n');
  w.local.where = async () => ({ root: wt, mainRoot: w.p.main, app: { dir: path.join(wt, 'app'), rel: 'app', scripts: {} }, files: [{ from: 'app/.env.local', to: 'app/.env.local', portKeys: ['A'] }] });
  w.local.portFor = async () => 3999;
  const file = path.join(wt, 'app', '.env.local');
  const made = await w.local.setupEnv(w.f, { locked: true });
  assert.deepEqual(made.put, [file]);
  assert.equal(await w.local.takeBackEnv(w.f, made.put), true);
  assert.equal(fs.existsSync(file), false);
  // One that was there already is not put there by Starbase, and stays.
  fs.writeFileSync(file, 'A=2\n');
  assert.deepEqual((await w.local.setupEnv(w.f, { locked: true })).put, []);
  assert.equal(fs.existsSync(file), true);
  // The folder swapped for a link to another place with a file of that name: that file stays.
  fs.renameSync(path.join(wt, 'app'), path.join(w.p.top, 'app-aside'));
  const other = w.p.make('home', 'other-app');
  fs.writeFileSync(path.join(other, '.env.local'), 'theirs');
  fs.symlinkSync(other, path.join(wt, 'app'));
  assert.equal(await w.local.takeBackEnv(w.f, [file]), false);
  assert.equal(fs.readFileSync(path.join(other, '.env.local'), 'utf8'), 'theirs');
});

test('a folder with a link in it, moved into the run\'s output by the job\'s code, makes Starbase copy nothing through it', only, async () => {
  const { collectEvidence } = await import('../lib/evidence.js');
  const w = world({ tries: false });
  const files = { worktree: w.j.worktree, featureDir: w.j.featureDir, home: w.p.home, stateDir: w.p.stateDir, gitCommonDir: w.p.gitCommonDir, temp: makeLockTemp({ featureDir: w.j.featureDir }) };
  const run = path.join(w.evidence, 'abc1234def5', 'run');
  const out = path.join(run, 'output');
  fs.mkdirSync(out, { recursive: true });
  const secret = path.join(w.p.home, '.ssh', 'id_rsa');
  // Under the recording's own profile: a folder made in the worktree with a link to ~/.ssh in it, then moved into the output.
  const sh = `mkdir x && ln -s '${path.dirname(secret)}' x/l && cp '${path.join(import.meta.dirname, 'fixtures', 'evidence', 'output')}'/*/*.png x/ 2>/dev/null; mv x '${out}/x' && echo moved`;
  const r = spawnSync('/usr/bin/sandbox-exec', ['-p', sandboxProfile({ port: 5432, files }), '/bin/sh', '-c', sh], { cwd: w.j.worktree, encoding: 'utf8', env: {} });
  assert.match(r.stdout, /moved/, r.stderr);
  assert.equal(fs.lstatSync(path.join(out, 'x', 'l')).isSymbolicLink(), true, 'the move itself works: the copy is what must hold');
  fs.writeFileSync(path.join(out, 'plain.png'), 'a picture');
  const report = { suites: [{ file: 'AC-1.spec.mjs', specs: [{ title: 'AC-1: it', file: 'AC-1.spec.mjs', tests: [{ results: [{ status: 'passed', attachments: [
    { name: 'key', contentType: 'image/png', path: path.join(out, 'x', 'l', 'id_rsa') }, { name: 'link', contentType: 'image/png', path: path.join(out, 'x', 'l') }, { name: 'ok', contentType: 'image/png', path: path.join(out, 'plain.png') },
  ] }] }] }] }], errors: [] };
  const specs = [{ id: 'AC-1', n: 1, file: path.join(w.evidence, 'specs', 'AC-1.spec.mjs') }];
  const ev = await collectEvidence({ evidenceDir: w.evidence, commit: 'abc1234def5', specs, lines: new Map(), level: 2, at: 'now', report, outputDir: out });
  const copied = fs.readdirSync(path.join(w.evidence, 'abc1234def5', 'AC-1'));
  for (const f of copied) assert.doesNotMatch(fs.readFileSync(path.join(w.evidence, 'abc1234def5', 'AC-1', f), 'utf8'), /made-up key/, f);
  assert.deepEqual(ev.criteria[0].screenshots.map((x) => x.description), ['ok']);
  assert.equal(copied.length, 1);
});
