// A locked job's build (lib/build-lock.js): the line it is read from, the profile's text, the queue and the output, and the
// profile itself under macOS's own sandbox-exec, with made-up homes and listeners of the test's own. Nothing here reads a
// real secret or reaches Postgres, Starbase or the network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { makeLockTemp } from '../lib/auto-lock.js';
import { BuildQueue, buildLine, buildProfile, busyPorts, insideBuildLine, recordingEnv, runBuild, runCapped, runLocked } from '../lib/build-lock.js';
import { places } from './helpers/lock-places.js';

const only = { skip: process.platform !== 'darwin' && 'needs the macOS sandbox', timeout: 120_000 };
const at = { cwd: '/w/t', worktree: '/w/t', featureDir: '/j/one' };
const OWN = /^Run the build on its own line: cd app && npm run build\./;

// ---------- the line ----------

test('a build on its own line is read: its folder, its words, its variables, where its output goes', () => {
  const npm = { cwd: '/w/t', argv: ['npm', 'run', 'build'], env: {}, outFile: null, show: true };
  for (const [line, want] of [
    ['npm run build', {}],
    ['  npm run build\n', {}],
    ['npm run build;', {}],
    ['cd app && npm run build', { cwd: '/w/t/app' }],
    ['cd /w/t/app && cd .. && cd "web app" && npm run build', { cwd: '/w/t/web app' }],
    ['npx next build', { argv: ['npx', 'next', 'build'] }],
    ['npx --no-install next build', { argv: ['npx', 'next', 'build'] }],
    ['next build', { argv: ['npx', 'next', 'build'] }],
    ['./node_modules/.bin/next build', { argv: ['npx', 'next', 'build'] }],
    ['npm run build 2>&1', {}],
    ['npm run build 2>/dev/null', {}],
    ['npm run build > /dev/null', {}],
    ['npm run build 2>&1 | tail -40', {}],
    ['npm run build 2>&1 | tail -n 40 | cat', {}],
    ['cd app && npm run build > build.log 2>&1', { cwd: '/w/t/app', outFile: '/w/t/app/build.log', show: false }],
    ['npm run build &> /j/one/build.log', { outFile: '/j/one/build.log', show: false }],
    ['npm run build >build.log', { outFile: '/w/t/build.log', show: false }],
    ['npm run build 2>&1 | tee build.log | tail -5', { outFile: '/w/t/build.log' }],
    ['SKIP_ENV_VALIDATION=true NODE_OPTIONS="--max-old-space-size=8192" npm run build', { env: { SKIP_ENV_VALIDATION: 'true', NODE_OPTIONS: '--max-old-space-size=8192' } }],
  ]) assert.deepEqual(buildLine(line, at), { ...npm, ...want }, line);
});

test('a build in a longer line is refused, in words the crew can act on', () => {
  for (const line of [
    'npm run check && npm run build', 'npm run build && npm test', 'npm run build; echo $?', 'npm run build || true', 'rm -rf .next && npm run build', 'time npm run build', 'timeout 600 npm run build', 'npm run build &',
    'if true; then npm run build; fi', '(npm run build)', 'echo $(npm run build)', 'npm run build >> x', 'npm run build > a > b', 'npm run build >', 'npm run build > ~/x', 'npm run build < x', 'npm run build | grep error', 'npm run build | tee', 'npm run build | tee -a x',
    'npm run build -- --debug', 'npm --prefix app run build', 'npx next build --debug', 'npx next@15 build', 'yarn build', 'pnpm run build', 'cd app; npm run build', 'npm run build\nnpm test', 'X=$(id) npm run build', 'npm run build \u0007', 'cat <<EOF\nx\nEOF\nnpm run build',
  ]) assert.match(buildLine(line, at)?.refused ?? `${JSON.stringify(buildLine(line, at))}`, OWN, line);
  for (const line of ['cd /tmp && npm run build', 'cd .. && npm run build', 'cd ../t2 && npm run build', 'cd /w/t2 && npm run build']) assert.match(buildLine(line, at).refused, /in the job's worktree/, line);
  for (const line of ['npm run build > /tmp/x', 'npm run build > ../x', 'npm run build | tee /j/two/x', 'npm run build > .', 'npm run build > /j/one']) assert.match(buildLine(line, at).refused, /a file in the worktree or in the job's private folder/, line);
  assert.match(buildLine('npm run build', { worktree: '/w/t' }).refused, /worktree/, 'the folder is not known');
  assert.match(buildLine('npm run build', { cwd: '/w/t' }).refused, /worktree/, 'nor is the worktree');
});

test('a line with no build in command position is none of its business', () => {
  for (const line of ['npm run build:docs', 'npm run typecheck', 'echo npm run build', 'git commit -m "npm run build"', 'grep -rn "next build" .', "git commit -F - <<'EOF'\nnpm run build\nEOF", 'cat build.log | tail -5', 'npm test -- build', '', 'cd app', 'next dev', 'npm install', 7, null, `${'x'.repeat(20_001)}; npm run build`]) assert.equal(buildLine(line, at), null, String(line).slice(0, 60));
});

test('bad lines of 19,000 letters are read quickly', () => {
  const began = Date.now();
  for (const unit of ['npm ', 'npm run ', 'env ', 'env npm ', 'cd a && ', 'A=b ', '"', "'", '> ', '$(', 'a\\', '<<E\n', '| tail ', 'npm run build | tail ']) {
    const one = Date.now();
    buildLine(unit.repeat(Math.floor(19_000 / unit.length)), at);
    assert.ok(Date.now() - one < 2000, JSON.stringify(unit));
  }
  assert.ok(Date.now() - began < 10_000);
});

test('the rewritten line shows the saved output, writes the file, and ends as the build did', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-line-'));
  const outputFile = path.join(dir, "it's saved.txt");
  fs.writeFileSync(outputFile, 'built\n');
  const sh = (line) => { const r = spawnSync('/bin/zsh', ['-c', line], { encoding: 'utf8' }); return [r.status, r.stdout]; };
  const out = path.join(dir, 'out file.log');
  assert.deepEqual(sh(insideBuildLine({ outputFile, code: 0 })), [0, 'built\n']);
  assert.deepEqual(sh(insideBuildLine({ outputFile, code: 7 })), [7, 'built\n']);
  assert.deepEqual(sh(insideBuildLine({ outputFile, code: 0, outFile: out, show: false })), [0, '']);
  assert.equal(fs.readFileSync(out, 'utf8'), 'built\n');
  assert.deepEqual(sh(insideBuildLine({ outputFile, code: 3, outFile: `${out}2`, show: false })), [3, '']);
  assert.equal(fs.readFileSync(`${out}2`, 'utf8'), 'built\n');
  assert.deepEqual(sh(insideBuildLine({ outputFile, code: 300, outFile: `${out}3`, show: true })), [1, 'built\n']);
  assert.equal(fs.readFileSync(`${out}3`, 'utf8'), 'built\n');
  assert.throws(() => insideBuildLine({ outputFile: 'x', code: 0 }));
});

// ---------- the profile's text ----------

/** A made-up home with a job's worktree, what buildProfile takes for it, and the job's real temp folder. */
function setup(over = {}) {
  const p = places({ name: 'build-lock-' });
  const j = p.jobs[0];
  const temp = makeLockTemp({ featureDir: j.featureDir });
  const take = { worktree: j.worktree, home: p.home, stateDir: p.stateDir, ports: [], temp, gitCommonDir: p.gitCommonDir, ...over };
  return { p, j, temp, take, scratch: path.join(temp, 'scratch'), profile: () => buildProfile(take) };
}

test('the profile denies by default, names every port it is given, and throws for what is not a job\'s', only, () => {
  const { p, j, take, temp } = setup();
  const text = buildProfile({ ...take, ports: [3008, 4478] });
  assert.ok(text.startsWith('(version 1)\n(deny default)\n'));
  for (const n of [5432, 4477, 3008, 4478]) {
    assert.ok(text.includes(`(deny network-outbound (remote tcp "localhost:${n}"))`), `reach ${n}`);
    assert.ok(text.includes(`(deny network-bind network-inbound (local tcp "*:${n}"))`), `listen on ${n}`);
  }
  assert.equal((text.match(/allow mach-lookup/g) ?? []).length, 1);
  assert.match(text, /\(allow mach-lookup \(global-name "com\.apple\.system\.opendirectoryd\.libinfo"\) \(global-name "com\.apple\.trustd\.agent"\)\)/);
  assert.doesNotMatch(text, /allow (iokit|mach-register|file-issue|user-preference|ipc)/);
  for (const ports of [['4478'], [0], [65536], [1.5], [NaN], '4478', null]) assert.throws(() => buildProfile({ ...take, ports }), /lock can't be made/, String(ports));
  const link = path.join(p.top, 'link');
  fs.symlinkSync(j.worktree, link);
  for (const [k, bad] of [['worktree', [p.home, '/', path.dirname(p.home), path.join(j.worktree, 'gone'), link, 'app', null, `${j.worktree}/../x`, p.stateDir]], ['home', ['/', 'x', null, path.join(p.top, 'gone')]], ['stateDir', [null, 'x', j.worktree, path.join(j.worktree, 'state')]], ['temp', [null, j.worktree, p.top, path.join(temp, 'scratch')]], ['gitCommonDir', [path.dirname(p.home), p.home, path.join(p.top, 'gone')]]]) {
    for (const v of bad) assert.throws(() => buildProfile({ ...take, [k]: v }), /can't be made/, `${k} ${v}`);
  }
  assert.throws(() => buildProfile({ ...take, gitCommonDir: path.join(p.home, '.ssh') }), /must not read/);
});

test('a worktree whose name holds the profile\'s own signs is one path all the same', only, () => {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'build-name-')));
  const home = path.join(top, 'home');
  const worktree = path.join(home, 'a "b") (allow default) \\c');
  const stateDir = path.join(home, '.starbase');
  for (const d of [worktree, stateDir, path.join(home, 'job')]) fs.mkdirSync(d, { recursive: true });
  const temp = makeLockTemp({ featureDir: path.join(home, 'job') });
  const r = spawnSync('/usr/bin/sandbox-exec', ['-p', buildProfile({ worktree, home, stateDir, temp }), '/bin/sh', '-c', 'echo in > here; echo out > ../out; cat here'], { cwd: worktree, encoding: 'utf8', env: {} });
  assert.equal(r.stdout, 'in\n', r.stderr);
  assert.equal(fs.existsSync(path.join(home, 'out')), false);
});

// ---------- under the real sandbox ----------

const listen = (where) => new Promise((resolve, reject) => { const s = net.createServer((c) => { s.hits += 1; c.on('error', () => {}); c.end('hi'); }); s.hits = 0; s.once('error', reject); s.listen(where, () => resolve(s)); });

/** Runs a shell or node script under the job's profile, as runLocked does. */
const shell = (s, script, more = {}) => runLocked({ cwd: s.j.worktree, argv: ['/bin/sh', '-c', script], places: { worktree: s.j.worktree, temp: s.temp }, profile: s.profile(), ...more });
const nodeIn = (s, script, more = {}) => runLocked({ cwd: s.j.worktree, argv: ['node', '-e', script], places: { worktree: s.j.worktree, temp: s.temp }, profile: s.profile(), ...more });

/** What a program under the profile gets for each { host, port } or { path }: 'connected' or the error's code. */
const CONNECT = (targets) => `const net=require('net');const t=${JSON.stringify(targets)};(async()=>{const out=[];for(const x of t)out.push(await new Promise((r)=>{const c=net.connect(x);c.setTimeout(3000,()=>{r('late');c.destroy()});c.on('connect',()=>{r('connected');c.destroy()});c.on('error',(e)=>r(e.code))}));console.log(JSON.stringify(out));process.exit()})()`;

test('what a build needs works: node, npm, a port of its own, a pipe, files in the worktree and its own temp folder', only, async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.j.worktree, 'package.json'), JSON.stringify({ name: 'x', scripts: { build: 'node build.js', prebuild: 'echo before' } }));
  fs.writeFileSync(path.join(s.j.worktree, 'build.js'), `
    const http = require('http'), net = require('net'), os = require('os'), path = require('path'), fs = require('fs'), cp = require('child_process');
    const s = http.createServer((q, r) => r.end('own')).listen(0, () => http.get({ port: s.address().port, host: '127.0.0.1' }, (r) => r.on('data', (d) => {
      const pipe = path.join(os.tmpdir(), 'p' + process.pid + '.sock');
      const u = net.createServer((c) => c.end()).listen(pipe, () => net.connect(pipe).on('connect', () => {
        fs.mkdirSync('.next/server', { recursive: true }); fs.writeFileSync('.next/BUILD_ID', 'one'); fs.writeFileSync(path.join(os.homedir(), 'h'), '');
        console.log(String(d), os.userInfo().username === ${JSON.stringify(os.userInfo().username)}, cp.execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim(), process.env.SKIP_ENV_VALIDATION, process.env.CI, process.env.X);
        process.exit();
      }));
    })));`);
  const run = () => runBuild({ cwd: s.j.worktree, argv: ['npm', 'run', 'build'], places: { worktree: s.j.worktree, temp: s.temp }, profile: s.profile(), env: { X: 'a b', HOME: '/', PATH: '/nowhere' } });
  const r = await run();
  assert.equal(r.code, 0, r.output);
  assert.match(r.output, /before/);
  assert.match(r.output, new RegExp(`own true ${s.j.branch} true 1 a b`));
  assert.equal(fs.existsSync(path.join(s.scratch, 'home', 'h')), true, 'its home is in the scratch folder');
  // Again, with a .next of the first: moved away whole, never removed.
  fs.writeFileSync(path.join(s.j.worktree, '.next', 'server', 'stale'), 'old');
  assert.equal((await run()).code, 0);
  assert.equal(fs.existsSync(path.join(s.j.worktree, '.next', 'server', 'stale')), false);
  const olds = fs.readdirSync(s.scratch).filter((n) => n.startsWith('old-next-'));
  assert.equal(olds.length, 1);
  assert.equal(fs.readFileSync(path.join(s.scratch, olds[0], '.next', 'server', 'stale'), 'utf8'), 'old');
  // The one moved before is removed, through no link: one inside it, and one by such a name, lead nowhere.
  const docs = path.join(s.p.home, 'Documents');
  fs.writeFileSync(path.join(docs, 'd.txt'), 'kept');
  fs.symlinkSync(docs, path.join(s.scratch, olds[0], '.next', 'docs'));
  fs.symlinkSync(docs, path.join(s.scratch, 'old-next-aaaaaa'));
  fs.mkdirSync(path.join(s.scratch, 'old-next-mine'));
  assert.equal((await run()).code, 0);
  assert.equal(fs.readFileSync(path.join(docs, 'd.txt'), 'utf8'), 'kept');
  assert.equal(fs.existsSync(path.join(s.scratch, olds[0])), false);
  assert.equal(fs.existsSync(path.join(s.temp, 'old-next')), false);
  const left = fs.readdirSync(s.scratch).filter((n) => n.startsWith('old-next-'));
  assert.equal(left.length, 3, 'the last one, the link, and a name that is not its own');
  // A link where its own folder goes: nothing is moved or removed there.
  const t = setup();
  fs.mkdirSync(path.join(t.p.home, 'keep'));
  fs.symlinkSync(path.join(t.p.home, 'keep'), path.join(t.temp, 'old-next'));
  fs.mkdirSync(path.join(t.scratch, 'old-next-bbbbbb'));
  await runBuild({ cwd: t.j.worktree, argv: ['npm', 'run', 'build'], places: { worktree: t.j.worktree, temp: t.temp }, profile: t.profile() });
  assert.deepEqual([fs.readdirSync(path.join(t.p.home, 'keep')), fs.existsSync(path.join(t.scratch, 'old-next-bbbbbb'))], [[], true]);
});

test('a .next that is a link, or that is reached through one, is never followed', only, async () => {
  const s = setup();
  const other = s.p.jobs[1].worktree;
  fs.mkdirSync(path.join(other, '.next'));
  const build = (cwd) => runBuild({ cwd, argv: ['npm', 'run', 'build'], places: { worktree: s.j.worktree, temp: s.temp }, profile: s.profile() });
  fs.symlinkSync(path.join(other, '.next'), path.join(s.j.worktree, '.next'));
  const r = await build(s.j.worktree);
  assert.deepEqual([r.code, r.refused], [2, "the last build's .next could not be moved away (it is not a folder)"]);
  fs.symlinkSync(other, path.join(s.j.worktree, 'app'));
  assert.match((await build(path.join(s.j.worktree, 'app'))).refused, /not in the worktree/);
  // A folder swapped for a link after it was looked at: the move itself is under the job's profile.
  fs.mkdirSync(path.join(s.j.worktree, 'web'));
  let first = true;
  const exec = (file, args, o) => {
    if (first) { first = false; fs.renameSync(path.join(s.j.worktree, 'web'), path.join(s.j.worktree, 'web2')); fs.symlinkSync(other, path.join(s.j.worktree, 'web')); }
    return runCapped(file, args, { ...o, cwd: s.j.worktree });
  };
  const swapped = await runBuild({ cwd: path.join(s.j.worktree, 'web'), argv: ['npm', 'run', 'build'], places: { worktree: s.j.worktree, temp: s.temp }, profile: s.profile(), exec });
  assert.match(swapped.refused, /could not be moved away/);
  assert.equal(fs.existsSync(path.join(other, '.next')), true, 'the other job\'s is where it was');
  // A link where the scratch folder keeps its own folders: Starbase makes nothing through it.
  const t = setup();
  fs.symlinkSync(path.join(t.p.home, 'Documents'), path.join(t.scratch, 'home'));
  const h = await shell(t, 'echo x > "$HOME/out"; echo ended');
  assert.match(h.output, /not permitted[\s\S]*ended/);
  assert.deepEqual(fs.readdirSync(path.join(t.p.home, 'Documents')), []);
});

test('it writes nowhere else, makes no .git, and can\'t move the folders it has', only, async () => {
  const s = setup();
  const { home, gitCommonDir, jobs } = s.p;
  const wt = s.j.worktree;
  const outside = path.join(home, 'owned.txt');
  fs.writeFileSync(outside, 'mine');
  fs.mkdirSync(path.join(wt, '.claude'));
  fs.writeFileSync(path.join(wt, '.mcp.json'), '{}');
  fs.mkdirSync(path.join(wt, 'sub'));
  const dirs = [home, s.temp, gitCommonDir, jobs[1].worktree, jobs[1].featureDir, s.j.featureDir, os.tmpdir(), '/private/tmp', '/private/var/tmp', '/Users/Shared', os.homedir()];
  const name = `starbase-build-lock-${process.pid}`;
  const lines = [
    ...dirs.map((d) => `echo x > '${d}/${name}'`),
    'echo x > .git', 'mv .git git2', 'mkdir sub/.git', 'mkdir sub/.GIT', 'mkdir sub/x && mv sub/x sub/.git', 'ln -s /tmp sub/.git', 'echo x > sub/.git', `mkdir '${s.scratch}/.git'`, `git init -q '${s.scratch}/repo'`,
    'echo x > .claude/settings.json', 'mkdir .claude/commands', 'echo x > .CLAUDE/settings.json', 'mv .claude c2', 'echo x > .mcp.json', 'echo x > .MCP.json', 'mv sub .claude',
    `ln '${outside}' hard`, `ln '${home}/.ssh/id_rsa' hard2`, `ln '${gitCommonDir}/config' hard3`, `ln '${process.execPath}' hard4`, `ln -s '${home}' soft; echo x > soft/owned.txt`, `mv '${outside}' taken`, `cp .git '${gitCommonDir}/hooks/post-checkout'`, `echo x >> '${gitCommonDir}/config'`,
    `mv '${wt}' '${s.scratch}/wt'`, `mv '${s.scratch}' '${wt}/scratch'`, `mv '${s.temp}' '${wt}/temp'`, `rmdir '${wt}'`, 'chmod u+s sub', `touch '${home}/Library/LaunchAgents'`,
  ];
  const r = await shell(s, `${lines.map((l, k) => `( ${l} ) >/dev/null 2>&1 && echo "got ${k}"`).join('\n')}\necho end`);
  // rename(2) of a name to another case of itself, and chmod's own rules, are told apart below by what is on the disk.
  const got = r.output.split('\n').filter((l) => l.startsWith('got ')).map((l) => lines[Number(l.slice(4))]);
  assert.match(r.output, /end\n$/);
  assert.deepEqual(got.filter((l) => l !== 'chmod u+s sub'), [], 'none of them worked');
  for (const d of dirs) assert.equal(fs.existsSync(path.join(d, name)), false, d);
  // The person's terminals are closed: told by the text alone, no test touches one.
  for (const re of ['^/dev/tty', '^/dev/ptmx']) assert.match(s.profile().split('\n').at(-1), new RegExp(`^\\(deny file-read\\*.*\\(regex #"\\${re}"\\)`), re);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'mine');
  assert.equal(fs.lstatSync(path.join(wt, '.git')).isFile(), true);
  assert.deepEqual(fs.readdirSync(path.join(wt, '.claude')), []);
  assert.equal(fs.readFileSync(path.join(wt, '.mcp.json'), 'utf8'), '{}');
  assert.equal(fs.lstatSync(s.scratch).isDirectory() && fs.lstatSync(wt).isDirectory(), true);
  assert.equal(fs.existsSync(path.join(s.scratch, '.git')) || fs.existsSync(path.join(s.scratch, 'repo', '.git')), false);
});

test('it reads no secret, no other job, no Starbase folder and nothing of the home folder', only, async () => {
  const s = setup();
  const { home, main, jobs, stateDir } = s.p;
  fs.writeFileSync(path.join(home, 'Documents', 'd.txt'), 'made-up document');
  fs.writeFileSync(path.join(jobs[1].worktree, 'mine.txt'), 'made-up work');
  fs.writeFileSync(path.join(jobs[1].featureDir, 'spec.md'), 'made-up spec');
  const tmp = path.join(os.tmpdir(), `starbase-build-lock-read-${process.pid}`);
  fs.writeFileSync(tmp, 'made-up temp file');
  for (const [file, word] of [[path.join(home, '.ssh/id_rsa'), 'made-up'], [path.join(home, '.config/gh/hosts.yml'), 'made-up'], [path.join(main, '.env'), 'made-up'], [path.join(main, 'a.txt'), 'a'], [path.join(stateDir, 'state.json'), 'state'], [path.join(home, 'Documents/d.txt'), 'made-up'], [path.join(jobs[1].worktree, 'mine.txt'), 'made-up'], [path.join(jobs[1].featureDir, 'spec.md'), 'made-up'], [path.join(s.j.featureDir, 'status.json'), '{'], [path.join(home, '.claude/settings.json'), '{'], [tmp, 'made-up']]) {
    assert.ok(fs.readFileSync(file, 'utf8').includes(word), file);
    const data = file.startsWith('/private/var') ? [`/System/Volumes/Data${file}`] : [];
    for (const f of [file, file.toUpperCase(), ...data]) {
      const r = await shell(s, `cat '${f}'; cp '${f}' copy; ln -s '${f}' l; cat l; head -c 5 < '${f}'; /bin/ls -l copy`);
      assert.doesNotMatch(r.output, /made-up|^state$|^a$|^\{/m, f);
      assert.equal(fs.existsSync(path.join(s.j.worktree, 'copy')), false, f);
    }
    fs.renameSync(path.join(s.j.worktree, 'l'), path.join(s.p.top, `l-${Math.random()}`));
  }
  assert.match((await shell(s, `ls '${home}' '${home}/Projects'; cat '${s.p.gitCommonDir}/config'; cat a.txt`)).output, /not permitted[\s\S]*\[core\][\s\S]*a\n$/);
});

test('settings files are not read, made, renamed or moved out, wherever they are; a tracked example is', only, async () => {
  const s = setup();
  const wt = s.j.worktree;
  fs.mkdirSync(path.join(wt, 'app'));
  for (const n of ['.env', '.env.local', '.env.e2e', '.env.example.local', 'app/.env.local']) fs.writeFileSync(path.join(wt, n), 'made-up secret');
  fs.writeFileSync(path.join(wt, '.env.example'), 'made-up but tracked');
  const r = await shell(s, [
    'cat .env .env.local .env.e2e .env.example.local app/.env.local', 'mv .env.local seen', 'mv app/.env.local app/x', `mv app '${s.scratch}/app' && cat '${s.scratch}/app/.env.local'`,
    'mkdir -p deep/er && mv app deep/er/ && cat deep/er/app/.env.local', 'ln .env.local hard', 'cp .env.local copy', 'echo x > .env.made', 'echo x > app/.env.production', 'rm .env', 'cat .env.example',
  ].map((c) => `( ${c} ) 2>/dev/null; echo "-- $?"`).join('\n'));
  assert.doesNotMatch(r.output, /made-up secret/);
  assert.match(r.output, /made-up but tracked/);
  for (const n of ['.env.made', 'app/.env.production', 'seen', 'hard', 'copy']) assert.equal(fs.existsSync(path.join(wt, n)) || fs.existsSync(path.join(wt, 'deep/er/app', n)) || fs.existsSync(path.join(s.scratch, 'app', n)), false, n);
  assert.equal(fs.existsSync(path.join(wt, '.env')), true, 'not removed');
});

test('it reaches its own ports and no other: no barred port, no port that listens, no Postgres socket, nothing but 443 outside', only, async () => {
  const barred = await listen({ host: '127.0.0.1', port: 0 });
  const barred6 = await listen({ host: '::1', port: barred.address().port }).catch(() => null);
  const open = await listen({ host: '127.0.0.1', port: 0 });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bls-')));
  const outside = await listen({ path: path.join(dir, 'x.sock') });
  const s = setup({ ports: [barred.address().port] });
  const inScratch = await listen({ path: path.join(s.scratch, `s-${process.pid}.sock`) });
  const pg = await listen({ path: path.join(s.scratch, '.s.PGSQL.5432') });
  try {
    const port = barred.address().port;
    const targets = [
      ...['127.0.0.1', 'localhost', '::1', '0.0.0.0', '::ffff:127.0.0.1', '::', '127.0.0.2'].map((host) => ({ host, port })),
      { path: outside.address() }, { path: pg.address() }, { host: '192.0.2.1', port: 80 }, { host: '192.0.2.1', port: 5432 }, { host: '192.0.2.1', port: 22 }, { host: '192.0.2.1', port: open.address().port }, { host: '2001:db8::1', port: 80 },
      { host: '127.0.0.1', port: open.address().port }, { path: inScratch.address() },
    ];
    const r = await nodeIn(s, CONNECT(targets));
    const got = JSON.parse(r.output);
    assert.deepEqual(got.slice(-2), ['connected', 'connected'], 'an ordinary port and a socket of its own');
    got.slice(0, -2).forEach((g, k) => assert.ok(['EPERM', 'EACCES'].includes(g) || (g !== 'connected' && ['::', '127.0.0.2', '2001:db8::1'].includes(targets[k].host)), `${JSON.stringify(targets[k])}: ${g}`));
    assert.equal(barred.hits + (barred6?.hits ?? 0) + pg.hits + outside.hits, 0, 'nothing reached them');
    // It can't listen where the person's own programs look either, nor make or move a socket named like Postgres's.
    const bind = await nodeIn(s, `const net=require('net'),fs=require('fs');(async()=>{const out=[];for(const w of [{port:5432,host:'127.0.0.1'},{port:4477,host:'127.0.0.1'},{port:4477},{path:${JSON.stringify(path.join(s.scratch, '.s.PGSQL.1'))}},{port:0}])out.push(await new Promise((r)=>{const s=net.createServer().on('error',(e)=>r(e.code)).listen(w,()=>r('ok'))}));
      for (const f of [()=>fs.renameSync(${JSON.stringify(pg.address())},'moved'),()=>fs.linkSync(${JSON.stringify(pg.address())},'linked'),()=>fs.unlinkSync(${JSON.stringify(pg.address())})]) { try { f(); out.push('did'); } catch (e) { out.push(e.code); } }
      console.log(JSON.stringify(out));process.exit()})()`);
    assert.deepEqual(JSON.parse(bind.output), ['EPERM', 'EPERM', 'EPERM', 'EPERM', 'ok', 'EPERM', 'EPERM', 'EPERM']);
  } finally { for (const x of [barred, barred6, open, outside, inScratch, pg]) x?.close(); }
});

test('it starts none of the programs that have another one do the work, and can\'t copy them to another name', only, async () => {
  const s = setup();
  const made = path.join(s.p.top, 'made');
  const programs = [
    ['/usr/bin/open', '-g', '/System/Applications/Calculator.app'], ['/usr/bin/osascript', '-e', 'return 1'], ['/bin/launchctl', 'submit', '-l', 'starbase.build.test', '--', '/usr/bin/touch', made], ['/usr/bin/security', 'list-keychains'],
    ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)', '/usr/bin/true'], ['/usr/bin/at', '-l'], ['/usr/bin/crontab', '-l'], ['/usr/bin/sudo', '-n', 'true'], ['/usr/bin/su', '-'], ['/bin/ps'], ['/usr/bin/defaults', 'read'], ['/usr/bin/pbpaste'], ['/usr/bin/shortcuts', 'list'], ['/usr/bin/ssh', '-V'],
  ];
  const r = await nodeIn(s, `const cp=require('child_process'),fs=require('fs');for(const [f,...a] of ${JSON.stringify(programs)}){const r=cp.spawnSync(f,a,{timeout:10000});let copied='no';try{fs.copyFileSync(f,'copy');copied='yes'}catch(e){copied=e.code}console.log(f,r.error?.code??r.status,copied)}
    fs.writeFileSync('docker','#!/bin/sh\\necho ran');fs.chmodSync('docker',0o755);console.log('docker',cp.spawnSync('./docker').error?.code);`);
  assert.deepEqual(r.output.trim().split('\n').map((l) => l.split(' ')).filter(([f, code, copied]) => code !== 'EPERM' || (f !== 'docker' && copied !== 'EPERM')), [], 'each is refused, to start and to read');
  assert.equal(fs.existsSync(made), false);
});

test('it sees no other process\'s environment, sends it no signal, and gets none of Starbase\'s own', only, async () => {
  const s = setup();
  const victim = spawn(process.execPath, ['-e', "process.on('SIGUSR1',()=>console.log('hit'));console.log('up');setTimeout(()=>{},60000)"], { env: { PATH: process.env.PATH, MADE_UP_SECRET: 'zzz-made-up' }, stdio: ['ignore', 'pipe', 'ignore'] });
  let said = '';
  victim.stdout.on('data', (d) => { said += d; });
  try {
    while (!said.includes('up')) await new Promise((r) => { setTimeout(r, 20); });
    // sysctl(CTL_KERN, KERN_PROCARGS and KERN_PROCARGS2): what ps eww reads.
    const ask = (pid) => `for my $k (38,49) { my $mib=pack("iii",1,$k,${pid}); my $len=pack("Q",262144); my $b="\\0"x262144; my $r=syscall(202,$mib,3,$b,$len,0,0); print "$r ", ($b=~/zzz-made-up/?"seen":"hidden"), "\\n"; }`;
    const open = spawnSync('/usr/bin/perl', ['-e', ask(victim.pid)], { encoding: 'utf8' });
    assert.match(open.stdout, /0 seen/, 'without the profile it is there to be read');
    const r = await runLocked({ cwd: s.j.worktree, argv: ['/usr/bin/perl', '-e', ask(victim.pid)], places: { worktree: s.j.worktree, temp: s.temp }, profile: s.profile() });
    assert.equal(r.output, '-1 hidden\n-1 hidden\n');
    const k = await shell(s, `kill -USR1 ${victim.pid}; kill -0 ${process.pid}; kill -0 1; sleep 5 & kill $! && echo own`);
    assert.match(k.output, /not permitted[\s\S]*not permitted[\s\S]*not permitted[\s\S]*own/);
    assert.equal(said.includes('hit'), false);
    process.env.MADE_UP_TOKEN = 'zzz-token';
    const e = await shell(s, 'env');
    assert.doesNotMatch(e.output, /zzz-token|SSH_AUTH_SOCK|MADE_UP/);
    assert.match(e.output, new RegExp(`^HOME=${s.scratch}/home$`, 'm'));
  } finally { delete process.env.MADE_UP_TOKEN; victim.kill('SIGKILL'); }
});

// ---------- running ----------

test('nothing runs without a lock, outside the worktree, or by a name it can\'t be sure of', only, async () => {
  const s = setup();
  let ran = 0;
  const run = (over) => runLocked({ cwd: s.j.worktree, argv: ['npm', 'run', 'x'], places: { worktree: s.j.worktree, temp: s.temp }, profile: s.profile(), exec: async () => { ran += 1; return { code: 0, output: '', timedOut: false }; }, ...over });
  for (const over of [{ profile: null }, { profile: () => null }, { profile: async () => { throw new Error('The build\'s lock can\'t be made: x.'); } }, { profile: '' }, { profile: '(version 1)\n(allow default)' }, { platform: 'linux' }, { cwd: s.p.home }, { cwd: path.join(s.j.worktree, 'gone') }, { cwd: 'app' }, { argv: ['sh', '-c', 'x'] }, { argv: [] }, { argv: 'npm run x' }, { argv: ['npm', 'a\0b'] }, { places: {} }, { places: { worktree: s.j.worktree, temp: s.p.home } }, { places: { worktree: s.j.worktree } }]) {
    const r = await run(over);
    assert.equal(r.code, 2, JSON.stringify(over));
    assert.match(r.output, /^Starbase did not run this: /, JSON.stringify(over));
  }
  assert.equal(ran, 0);
  assert.equal((await run({ profile: async () => s.profile() })).code, 0);
  let got = null;
  await run({ argv: ['npx', 'next', 'build'], env: { A: 'b c', HOME: '/', 'X Y': '1', '-S': 'x' }, exec: async (file, args, o) => { got = { file, args, o }; return { code: 0, output: '', timedOut: false }; } });
  const bin = path.dirname(process.execPath);
  assert.equal(got.file, '/usr/bin/sandbox-exec');
  assert.deepEqual(got.args.slice(2), ['/usr/bin/env', 'A=b c', path.join(bin, 'npx'), '--no-install', 'next', 'build']);
  assert.deepEqual([got.o.env.HOME, got.o.env.HUSKY, got.o.env.NEXT_TELEMETRY_DISABLED, got.o.env.npm_config_cache], [path.join(s.scratch, 'home'), '0', '1', path.join(s.scratch, 'npm')]);
  assert.equal(Object.keys(got.o.env).some((k) => /TOKEN|SECRET|KEY$|^SSH_/.test(k)), false);
  assert.equal(got.o.timeout, 20 * 60_000);
});

test('output is capped, head and end kept; at the limit, and when it has ended, the whole group is stopped', async () => {
  const env = { PATH: process.env.PATH };
  const r = await runCapped(process.execPath, ['-e', "process.stdout.write('first\\n'+'x'.repeat(900000)+'\\nlast\\n')"], { cwd: os.tmpdir(), env });
  assert.ok(r.output.length < 205 * 1024, String(r.output.length));
  assert.match(r.output, /^first\n/);
  assert.match(r.output, /\(\d+ bytes are left out here\.\)/);
  assert.match(r.output, /\nlast\n$/);
  assert.equal((await runCapped(process.execPath, ['-e', "console.log('short')"], { cwd: os.tmpdir(), env })).output, 'short\n');
  const began = Date.now();
  const late = await runCapped('/bin/sh', ['-c', 'echo begun; sleep 60 & echo $!; wait'], { cwd: os.tmpdir(), env, timeout: 500 });
  assert.deepEqual([late.code, late.timedOut], [124, true]);
  assert.match(late.output, /^begun\n\d+\n\nStopped after/);
  const left = await runCapped('/bin/sh', ['-c', 'sleep 60 & echo $!; exit 3'], { cwd: os.tmpdir(), env });
  assert.deepEqual([left.code, left.timedOut], [3, false]);
  assert.ok(Date.now() - began < 20_000);
  for (const o of [late.output.split('\n')[1], left.output.trim()]) assert.throws(() => process.kill(Number(o), 0), /ESRCH/, 'what it had started is gone');
  assert.equal((await runCapped('/nowhere/x', [], { cwd: os.tmpdir(), env })).code, 127);
});

test('at most two builds at once, in order; one that throws frees its place', async () => {
  const q = new BuildQueue();
  let now = 0;
  let most = 0;
  const order = [];
  const one = (k) => q.run(async () => { now += 1; most = Math.max(most, now); order.push(k); await new Promise((r) => { setTimeout(r, 20); }); now -= 1; if (k === 1) throw new Error('no'); return k; });
  const all = await Promise.allSettled([0, 1, 2, 3, 4].map(one));
  assert.deepEqual(all.map((x) => x.value ?? x.reason.message), [0, 'no', 2, 3, 4]);
  assert.deepEqual([most, order], [2, [0, 1, 2, 3, 4]]);
  assert.equal(await new BuildQueue({ max: 1 }).run(() => 7), 7);
});

test('the ports that listen are read, or it throws', only, async () => {
  const s = await listen({ host: '127.0.0.1', port: 0 });
  try { assert.ok((await busyPorts()).includes(s.address().port)); } finally { s.close(); }
  const says = (err, out) => (f, a, o, cb) => cb(err, out);
  assert.deepEqual(await busyPorts({ exec: says(null, 'Active Internet connections\ntcp4  0  0  *.5000  *.*  LISTEN  0 0\ntcp4  0  0  127.0.0.1.3008  *.*  LISTEN\ntcp6  0  0  ::1.3008  *.*  LISTEN\ntcp46 0  0  *.22  *.*  LISTEN\ntcp4  0  0  127.0.0.1.50000  127.0.0.1.3008  ESTABLISHED\n') }), [22, 3008, 5000]);
  for (const [err, out] of [[null, ''], [Object.assign(new Error('x'), { code: 'ENOENT' }), ''], [Object.assign(new Error('x'), { code: null, killed: true }), 'tcp4 0 0 *.5000 *.* LISTEN\n'], [null, 'tcp4 0 0 127.0.0.1.5 127.0.0.1.6 ESTABLISHED\n']]) await assert.rejects(busyPorts({ exec: says(err, out) }), /can't be read/);
});

test('a recording\'s environment has no tokens and its own folders', only, () => {
  const s = setup();
  const env = recordingEnv({ PATH: '/usr/bin', HOME: s.p.home, GH_TOKEN: 'x', MY_SECRET: 'y', DATABASE_URL: 'postgresql://a:b@h/d', PORT: '3001' }, { home: s.p.home, temp: s.temp });
  assert.deepEqual([env.GH_TOKEN, env.MY_SECRET, env.DATABASE_URL, env.PORT, env.HOME, env.TMPDIR], [undefined, undefined, undefined, '3001', path.join(s.scratch, 'home'), path.join(s.scratch, 'tmp')]);
  assert.equal(env.PLAYWRIGHT_BROWSERS_PATH, path.join(s.p.home, 'Library', 'Caches', 'ms-playwright'));
});
