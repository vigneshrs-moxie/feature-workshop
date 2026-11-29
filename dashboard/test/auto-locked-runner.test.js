// A locked job's lock as the runner makes it (runner/index.js workspaceLock): what a session starts with, and what happens when
// it can't be made. A real runner on temp folders with a local git repository; the Foreman is a stub, gh a fake.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createRunner } from '../runner/index.js';
import { saysLocked } from '../lib/auto.js';

const DASH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const only = { skip: process.platform !== 'darwin' && 'the lock is macOS\'s', timeout: 60_000 };
const SLUG = 'orbit-526-status-filter';

async function world(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sb-locked-runner-')));
  const dirs = Object.fromEntries(['claude', 'features', 'projects', 'agents', 'skills', 'state'].map((n) => [n, path.join(root, n)]));
  for (const d of Object.values(dirs)) await fs.mkdir(d, { recursive: true });
  // The installed skills know the locked workspace (lib/skill-check.js hasLockRule): without it no job is locked.
  await fs.mkdir(path.join(dirs.skills, 'feature'), { recursive: true });
  await fs.writeFile(path.join(dirs.skills, 'feature', 'job-options.md'), '## Levels\n\n| Level | Stages |\n|---|---|\n\n## Auto (`auto`)\n\n8. When options.json also says "locked": true, the job runs in a locked workspace.\n');
  const org = path.join(root, 'org.git');
  const repo = path.join(root, 'orbit');
  const g = (dir, ...a) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-C', dir, ...a], { stdio: 'pipe' }).toString().trim();
  g(root, 'init', '-q', '--bare', '-b', 'main', org);
  g(root, 'init', '-q', '-b', 'main', repo);
  await fs.writeFile(path.join(repo, 'README.md'), 'hi\n');
  g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'base');
  g(repo, 'remote', 'add', 'moxie', org);
  g(repo, 'push', '-q', 'moxie', 'main');
  g(repo, 'remote', 'set-url', '--push', 'moxie', 'git@github.com:acme-org/orbit.git'); // nothing pushes
  g(repo, 'remote', 'add', 'origin', 'git@github.com:me/orbit.git');
  const claudeFile = path.join(root, 'claude.json');
  await fs.writeFile(claudeFile, JSON.stringify({ mcpServers: { 'orbit-feedback': { type: 'http', url: 'https://orbit.example/mcp', headers: { Authorization: 'Bearer ${ORBIT_FEEDBACK_TOKEN}' } }, other: { command: 'npx', args: ['x'] } } }));
  const seen = [];
  const notes = [];
  let hooks = {};
  const boot = async () => {
    const r = await createRunner({
      testHooks: (hooks = {}),
      host: '127.0.0.1', port: 1, token: 't', dashboardDir: DASH, claudeDir: dirs.claude, featuresDir: dirs.features, projectsDir: dirs.projects,
      agentsDir: dirs.agents, skillsDir: dirs.skills, stateDir: dirs.state, demo: true, claudePath: null,
      claudeSettingsFile: claudeFile, legacySettingsFile: null, planUsage: false, orbitStore: 'file',
      integrateDir: dirs.state, integrateRoot: path.join(DASH, '..'), siteLink: false, env: {},
      queryFn: ({ prompt, options }) => {
        const sid = options.resume ?? crypto.randomUUID();
        seen.push(options);
        const gen = (async function* () {
          yield { type: 'system', subtype: 'init', session_id: sid, model: 'm', apiKeySource: 'none', cwd: options.cwd, permissionMode: options.permissionMode };
          const it = prompt[Symbol.asyncIterator]();
          await it.next();
          await world.during?.(options);
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, session_id: sid, permission_denials: [] };
          yield { type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: sid };
          while (!(await it.next()).done) { /* until closed */ }
        })();
        gen.interrupt = async () => {};
        gen.setPermissionMode = async () => {};
        return gen;
      },
      askApprover: async () => ({ ok: false, problem: 'not here', costUsd: 0 }),
      lockedStarts: { platform: 'darwin', gh: async (args) => { g(org, 'update-ref', args.find((a) => a.startsWith('ref=')).slice(4), args.find((a) => a.startsWith('sha=')).slice(4), ''); return { ok: true, out: '{}', err: null }; } },
    });
    r.on('notification', (_job, entry) => notes.push(entry));
    return r;
  };
  let runner = await boot();
  const until = async (fn, what) => { for (let i = 0; i < 300; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } throw new Error(`Timed out waiting for ${what}`); };
  const runs = async () => (await runner.read.runs()).runs;
  const idle = () => until(async () => { const l = await runs(); return l.length > 0 && l.every((r) => !['starting', 'running', 'waiting_permission', 'stopping'].includes(r.status)); }, 'the reply to end');
  t.after(async () => { await idle().catch(() => {}); runner.stop(); });
  const dir = path.join(dirs.features, SLUG);
  return {
    root, dirs, repo, seen, notes, until, runs, idle, dir, g,
    get driver() { return hooks.driver; },
    record: () => JSON.parse(fsSync.readFileSync(path.join(dirs.state, 'sessions.json'), 'utf8'))[dir]?.auto ?? null,
    start: () => hooks.startJob({ description: 'ORBIT-526: Status filter', ticket: { key: 'ORBIT-526', title: 'Status filter', url: 'https://orbit.example/526' }, kind: 'feature', repoPath: repo, options: { auto: true, level: 1 } }, {}),
    handle: (cmd) => runner.handle(cmd, { from: 'local' }),
    settings: (o) => fsSync.writeFileSync(path.join(dirs.claude, 'settings.json'), typeof o === 'string' ? o : JSON.stringify(o)),
    async restart() { runner.stop(); runner = await boot(); },
  };
}

test('a locked job\'s session starts in its lock, at every reply, whatever Settings say by then', only, async (t) => {
  const w = await world(t);
  w.settings({ enabledPlugins: { 'figma@x': true } });
  process.env.SB_TEST_SECRET_TOKEN = 'made-up';
  t.after(() => { delete process.env.SB_TEST_SECRET_TOKEN; });
  await w.start();
  await w.idle();
  const place = path.join(w.root, SLUG);
  const check = (o) => {
    assert.equal(o.cwd, place);
    assert.deepEqual(o.additionalDirectories, [place, w.dir, w.dirs.skills, w.dirs.agents]);
    assert.deepEqual([o.permissionMode, o.settingSources, o.strictMcpConfig], ['default', ['user'], true]);
    assert.deepEqual([o.sandbox.enabled, o.sandbox.allowUnsandboxedCommands, o.sandbox.network.strictAllowlist], [true, false, true]);
    assert.ok(o.sandbox.filesystem.allowWrite.includes(place) && o.sandbox.filesystem.allowWrite.includes(w.dir));
    assert.ok(o.sandbox.filesystem.denyRead.length > 0 && o.sandbox.filesystem.denyWrite.some((p) => p.endsWith('/options.json')));
    assert.deepEqual(Object.keys(o.mcpServers), ['orbit-feedback']);
    assert.deepEqual([o.settings.enabledPlugins, o.settings.syncClaudeAiPlugins], [{ 'figma@x': false }, false]);
    assert.equal(o.env.SB_TEST_SECRET_TOKEN, undefined);
    assert.match(o.env.CLAUDE_CODE_TMPDIR, /^\/private\/tmp\/sb-[0-9a-f]{8}$/);
    assert.ok(o.sandbox.credentials.envVars.some((v) => v.name === 'ORBIT_FEEDBACK_TOKEN' && v.mode === 'deny'));
    assert.equal(o.hooks.PreToolUse.length, 2);
  };
  check(w.seen[0]);
  await w.handle({ type: 'settings', workflow: { autoLock: false } });
  await w.restart();
  await w.handle({ type: 'reply', slug: SLUG, text: 'Carry on.' });
  await w.until(() => w.seen.length === 2, 'the second reply');
  await w.idle();
  check(w.seen[1]);
  assert.ok(w.seen[1].resume);
  // A push of Starbase's own from its worktree runs no hooks: the record says the worktree is Starbase's (lib/review-round.js).
  assert.equal(saysLocked(w.record()), true);
  // Auto off: still locked, until the job is closed (second fix wave, A/B/D; it said "not locked" before).
  await w.handle({ type: 'auto', slug: SLUG, on: false });
  await w.handle({ type: 'reply', slug: SLUG, text: 'Yours now.' });
  await w.until(() => w.seen.length === 3, 'the third reply');
  await w.idle();
  check(w.seen[2]);
  assert.equal(saysLocked(w.record()), true, 'and a push from it still runs none');
  // Closed (marked done) and reopened: unlocked while closed, locked again once reopened.
  await w.handle({ type: 'close', slug: SLUG, as: 'done' });
  await w.handle({ type: 'reply', slug: SLUG, text: 'Closed.' });
  await w.until(() => w.seen.length === 4, 'the reply on the closed job');
  await w.idle();
  for (const k of ['sandbox', 'settingSources', 'strictMcpConfig', 'mcpServers']) assert.equal(k in w.seen[3], false, k);
  await w.handle({ type: 'reopen', slug: SLUG });
  await w.handle({ type: 'reply', slug: SLUG, text: 'Reopened.' });
  await w.until(() => w.seen.length === 5, 'the reply once reopened');
  await w.idle();
  check(w.seen[4]);
});

test('a lock that can\'t start: no session, the job\'s lock given back, Auto stops once and says why, one notice', only, async (t) => {
  const w = await world(t);
  w.settings({ permissions: { allow: ['Edit(~/**)'] } });
  await w.start();
  await w.idle();
  assert.equal(w.seen.length, 0);
  const [run] = await w.runs();
  assert.equal(run.status, 'error');
  assert.match(run.error, /permissions\.allow: Edit\(~\/\*\*\)/);
  assert.equal(fsSync.existsSync(path.join(w.dir, 'lock.json')), false);
  await w.until(() => w.record()?.stopped, 'Auto\'s stop');
  const words = 'The locked workspace could not start (your Claude Code settings (~/.claude/settings.json) hold permissions.allow: Edit(~/**), which would open it. Take that out of the file), so it needs you.';
  assert.equal(w.record().stopped.reason, words);
  await w.until(() => w.notes.length, 'the notice');
  await new Promise((r) => setTimeout(r, 1800)); // Auto's pass after the reply ended
  assert.deepEqual(w.notes.map((n) => n.body), [`Auto stopped: ${words}`]);
  // His next message tries again: still no session, and the stop is not written twice.
  const { at } = w.record().stopped;
  await w.handle({ type: 'reply', slug: SLUG, text: 'Again.' }).catch(() => {});
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(w.seen.length, 0);
  assert.equal(w.record().stopped?.at, at);
});

test('a file that may have landed outside stops Auto, once, with one notice', only, async (t) => {
  const w = await world(t);
  await w.start();
  await w.idle();
  for (let k = 0; k < 2; k++) w.driver.emit('landed-outside', { featureDir: w.dir, slug: SLUG, title: 'x', reason: 'A file this job wrote may have landed outside its folder, so it needs you.' });
  await w.until(() => w.record()?.stopped, 'the stop');
  assert.equal(w.record().stopped.reason, 'A file this job wrote may have landed outside its folder, so it needs you.');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(w.notes.filter((n) => /landed outside/.test(n.body)).length, 1);
});

test('records that could not be read are not taken for "not locked"', only, async (t) => {
  const w = await world(t);
  await w.start();
  await w.idle();
  assert.equal(w.seen.length, 1);
  const file = path.join(w.dirs.state, 'sessions.json');
  fsSync.writeFileSync(file, '{ half');
  await w.restart();
  const go = async (slug) => {
    const featureDir = path.join(w.dirs.features, slug);
    await fs.mkdir(featureDir, { recursive: true });
    const { id } = await w.driver.start({ featureDir, slug, title: slug, cwd: w.repo, text: 'Go on.' });
    return w.until(() => w.driver.list().find((r) => r.id === id && ['done', 'error'].includes(r.status)), 'the reply to end');
  };
  const again = await go(SLUG);
  assert.equal(again.status, 'error');
  assert.match(again.error, /record of this job was lost/);
  assert.ok(fsSync.readdirSync(w.dirs.state).some((n) => n.startsWith('sessions.json.damaged-')), 'the damaged file is kept');
  assert.equal(w.seen.length, 1, 'no session');
  assert.equal((await go('another-job')).status, 'done', 'a job that never had a workspace: as ever');
  assert.equal('sandbox' in w.seen[1], false);
  // After another start the file reads well again, with rows but not this job's workspace; nor does Auto on make it one that never had it.
  await w.restart();
  assert.equal((await go(SLUG)).status, 'error');
  await w.driver.state.setSession(w.dir, { auto: { on: true } });
  assert.equal((await go(SLUG)).status, 'error');
  assert.equal(w.seen.length, 2);
});

test('a record that says anything of a locked workspace counts, whole or not', () => {
  for (const r of [{ locked: true }, { worktree: '/x' }, { locked: 'yes' }, { base: 'x' }]) assert.equal(saysLocked(r), true, JSON.stringify(r));
  for (const r of [null, undefined, {}, { on: true }, { locked: false }]) assert.equal(saysLocked(r), false, JSON.stringify(r));
});

// ---------- the build (Task 10: lib/build-lock.js, wired here) ----------

test('a locked job\'s build is run by Starbase, under its own profile, and its output printed inside; in a longer line it is refused', only, async (t) => {
  const w = await world(t);
  const got = {};
  const call = async (options, command) => {
    const id = crypto.randomUUID();
    let answer = null;
    for (const h of options.hooks.PreToolUse.filter((m) => new RegExp(m.matcher).test('Bash')).flatMap((m) => m.hooks)) {
      const out = (await h({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: id, cwd: options.cwd }))?.hookSpecificOutput;
      if (out?.permissionDecision) answer = out;
    }
    if (answer?.permissionDecision !== 'ask') return answer;
    const r = await options.canUseTool('Bash', { command }, { toolUseID: id, signal: new AbortController().signal });
    return { permissionDecision: r.behavior, updatedInput: r.updatedInput, permissionDecisionReason: r.message };
  };
  world.during = async (options) => {
    const app = path.join(options.cwd, 'app');
    fsSync.mkdirSync(path.join(app, '.next'), { recursive: true });
    fsSync.writeFileSync(path.join(app, '.next', 'old'), 'x');
    fsSync.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'app', scripts: { build: 'node b.mjs' } }));
    fsSync.writeFileSync(path.join(app, 'b.mjs'), `import fs from 'node:fs';
console.log('built in', process.cwd().split('/').pop(), 'old:', fs.existsSync('.next/old'));
try { fs.writeFileSync(${JSON.stringify(path.join(w.root, 'outside'))}, 'x'); console.log('wrote outside'); } catch (e) { console.log('refused', e.code); }
process.exit(4);
`);
    got.build = await call(options, 'cd app && npm run build');
    got.long = await call(options, 'cd app && npm run build && npm test');
    got.test = await call(options, 'cd app && npm test');
  };
  t.after(() => { world.during = null; });
  await w.start();
  await w.idle();
  assert.equal(got.build?.permissionDecision, 'allow', JSON.stringify(got.build));
  const { command } = got.build.updatedInput;
  assert.match(command, /out-[0-9a-f]+\.txt'; \(exit 4\)$/);
  const said = fsSync.readFileSync(/'([^']*out-[^']*)'/.exec(command)[1], 'utf8');
  assert.match(said, /built in app old: false/);
  assert.match(said, /refused E(PERM|ACCES)/);
  assert.equal(fsSync.existsSync(path.join(w.root, 'outside')), false);
  assert.equal(got.long.permissionDecision, 'deny');
  assert.match(got.long.permissionDecisionReason, /Run the build on its own line: cd app && npm run build\./);
  assert.match(got.test.updatedInput.command, /cd app && npm test$/);
  assert.equal(got.test.updatedInput.command.includes('out-'), false);
});

test('sessions.json: damaged, it is kept aside; not readable now, it stays where it is and the call throws', async () => {
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'sb-sessions-'));
  const file = path.join(dir, 'sessions.json');
  const { State } = await import('../lib/state.js');
  fsSync.writeFileSync(file, '{ half');
  assert.deepEqual(await new State(dir).allSessions(), {});
  assert.equal(fsSync.existsSync(file), false);
  assert.equal(fsSync.readdirSync(dir).filter((n) => n.startsWith('sessions.json.damaged-')).length, 1);
  fsSync.writeFileSync(file, JSON.stringify({ '/f': { auto: { locked: true } } }));
  fsSync.chmodSync(file, 0o000);
  const s = new State(dir);
  try {
    await assert.rejects(s.allSessions(), (err) => err?.code === 'EACCES');
    assert.ok(fsSync.existsSync(file), 'left where it is');
    assert.equal(fsSync.readdirSync(dir).filter((n) => n.startsWith('sessions.json.damaged-')).length, 1);
  } finally { fsSync.chmodSync(file, 0o600); }
  assert.deepEqual(await s.allSessions(), { '/f': { auto: { locked: true } } }, 'the next call reads again');
  assert.deepEqual(await new State(path.join(dir, 'nowhere')).allSessions(), {});
});

// ---------- never past red: the push gate, with one real check under the lock (Task 10, review C1) ----------

test('a locked job\'s push waits for its commit\'s checks, run under the lock in Starbase\'s own checkout: red refuses and counts, green pushes; PR #1 only from a green pushed commit', only, async (t) => {
  const w = await world(t);
  await w.start();
  await w.idle();
  const place = path.join(w.root, SLUG);
  const gate = (what) => w.driver.pushGate({ run: { featureDir: w.dir }, ...what });
  // The push never waits: refused at once while the checks run, then asked again until they have ended.
  const CHECKING = /^Starbase is checking this commit \([0-9a-f]{7}\)\. End your reply now; Starbase will send you a message when the checks are done, then push again$/;
  const settled = async (commit) => { const first = await gate({ kind: 'push', commit }); if (!CHECKING.test(first ?? '')) return first; return w.until(async () => { const x = await gate({ kind: 'push', commit }); return CHECKING.test(x ?? '') ? false : { x }; }, 'the checks').then((r) => r.x); };
  const commit = (file, text) => { fsSync.writeFileSync(path.join(place, file), text); w.g(place, 'add', '.'); w.g(place, 'commit', '-qm', file); return w.g(place, 'rev-parse', 'HEAD'); };
  assert.match(await gate({ kind: 'pr' }), /PR #1 is opened only from a commit whose checks passed/);
  // Red: named, counted toward the three, and the job's worktree untouched by the run.
  const red = commit('package.json', JSON.stringify({ scripts: { check: 'node -e "console.log(\' FAIL  a.test.ts\'); require(\'fs\').writeFileSync(\'made.txt\', \'x\'); process.exit(1)"' } }));
  assert.match(await gate({ kind: 'push', commit: red }), CHECKING, 'refused at once');
  assert.equal(await settled(red), `the checks Starbase ran on ${red.slice(0, 7)} failed: a.test.ts. Fix them, commit, and push again`);
  assert.equal(w.record().carry.red, 1);
  assert.deepEqual(w.record().carry.failed, ['a.test.ts']);
  await gate({ kind: 'push', commit: red });
  assert.equal(w.record().carry.red, 1, 'the same red commit counts once');
  assert.equal(fsSync.existsSync(path.join(place, 'made.txt')), false, 'run in Starbase\'s checkout, not the worktree');
  assert.match(fsSync.readFileSync(path.join(w.dir, 'checks', `${red.slice(0, 7)}.log`), 'utf8'), /FAIL {2}a\.test\.ts/);
  // Green: pushed; then PR #1 may be opened.
  const green = commit('package.json', JSON.stringify({ scripts: { check: 'node -e "process.exit(0)"' } }));
  assert.equal(await settled(green), null);
  assert.match(await gate({ kind: 'pr' }), /PR #1 is opened only/, 'not pushed yet');
  await gate({ kind: 'pushed', commit: green });
  assert.equal(await gate({ kind: 'pr' }), null);
  // No checks at all: not green, and Auto stops once.
  const none = commit('package.json', '{}');
  assert.equal(await gate({ kind: 'push', commit: none }), 'Starbase found no checks to run for this repository');
  assert.equal(w.record().stopped?.reason, 'Starbase found no checks to run for this repository, so it needs you.');
});

test('a push gate that throws refuses and counts as one of Auto\'s failures', only, async (t) => {
  const w = await world(t);
  await w.start();
  await w.idle();
  assert.equal(await w.driver.pushGate({ run: { featureDir: w.dir }, kind: 'push', commit: 'HEAD' }), 'the checks before it could not be looked at');
  assert.equal(w.record().failures, 1);
  assert.match(w.record().problem, /Starbase could not look at the checks before a push \(the commit is not known\)/);
});

test('Try it\'s Set up on a locked job while Auto is on: refused unless "Record evidence in locked Auto jobs" is on; once Auto is off, as for any job', only, async (t) => {
  const w = await world(t);
  await w.start();
  await w.idle();
  await assert.rejects(w.handle({ type: 'try-it', slug: SLUG, action: 'env' }), /This job runs in a locked workspace, so Starbase copies nothing of yours into it/);
  await w.handle({ type: 'auto', slug: SLUG, on: false });
  await assert.doesNotReject(w.handle({ type: 'try-it', slug: SLUG, action: 'env' }).catch((err) => { if (/copies nothing of yours/.test(err.message)) throw err; }));
});

test('when Auto ends, the worktree is swapped for a fresh one on the branch: what was planted goes aside, never deleted, and the job stays locked', only, async (t) => {
  const w = await world(t);
  await w.start();
  await w.idle();
  const place = path.join(w.root, SLUG);
  const rec = w.record();
  // What locked code could leave: an ignored hook, a planted program, a rebase with an exec line, HEAD at main, and work.
  await fs.writeFile(path.join(place, 'work.txt'), 'committed\n');
  w.g(place, 'add', 'work.txt'); w.g(place, 'commit', '-qm', 'the work');
  const tip = w.g(place, 'rev-parse', 'HEAD');
  await fs.mkdir(path.join(place, '.husky', '_'), { recursive: true });
  await fs.writeFile(path.join(place, '.husky', '_', 'pre-commit'), '#!/bin/sh\necho planted\n', { mode: 0o755 });
  await fs.mkdir(path.join(place, 'node_modules', '.bin'), { recursive: true });
  await fs.writeFile(path.join(place, 'node_modules', '.bin', 'next'), '#!/bin/sh\necho planted\n', { mode: 0o755 });
  await fs.mkdir(path.join(rec.gitDir, 'rebase-merge'));
  await fs.writeFile(path.join(rec.gitDir, 'rebase-merge', 'git-rebase-todo'), 'exec touch /tmp/never\n');
  await fs.writeFile(path.join(rec.gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  // A process the lock left running, out of the reply's group (second fix wave, A): ended before the swap.
  const { spawn } = await import('node:child_process');
  const left = spawn('/bin/sh', ['-c', 'sleep 300'], { cwd: place, detached: true, stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
  t.after(() => { try { process.kill(left.pid, 'SIGKILL'); } catch { /* gone */ } });
  await new Promise((r) => setTimeout(r, 200));
  await w.handle({ type: 'auto', slug: SLUG, on: false });
  await w.until(() => { try { process.kill(left.pid, 0); return false; } catch { return true; } }, 'the leftover process to end');
  const line = JSON.parse(`[${fsSync.readFileSync(path.join(w.dirs.state, 'audit.jsonl'), 'utf8').trim().split('\n').join(',')}]`).findLast((l) => l.action === 'auto-unlocked');
  assert.ok(line.ended.some((p) => p.pid === left.pid), 'listed in the audit line');
  const after = w.record();
  assert.match(after.cleaned, /^\d{4}-/);
  assert.equal(path.dirname(after.leftovers), path.join(w.dirs.state, 'locked-leftovers'));
  assert.deepEqual((await fs.readdir(place)).sort(), ['.git', 'README.md', 'work.txt']);
  assert.equal(w.g(place, 'symbolic-ref', 'HEAD'), `refs/heads/${rec.branch}`);
  assert.equal(w.g(place, 'rev-parse', 'HEAD'), tip, 'committed work is there');
  assert.ok(fsSync.existsSync(path.join(after.leftovers, 'folder', 'node_modules', '.bin', 'next')));
  assert.ok(fsSync.existsSync(path.join(after.leftovers, 'git-record', 'rebase-merge', 'git-rebase-todo')));
  assert.equal(fsSync.existsSync(path.join(after.gitDir, 'rebase-merge')), false);
  // The next reply resumes in the same path, unlocked and clean.
  await w.handle({ type: 'reply', slug: SLUG, text: 'Yours now.' });
  await w.until(() => w.seen.length === 2, 'the second reply');
  await w.idle();
  assert.equal(w.seen[1].cwd, place);
  assert.ok(w.seen[1].resume);
  assert.equal(w.seen[1].sandbox?.enabled, true, 'still locked until the job is closed (second fix wave)');
  // On again: locked again, and the next off swaps again.
  await w.handle({ type: 'auto', slug: SLUG, on: true });
  assert.equal(w.record().cleaned, undefined);
  await w.handle({ type: 'auto', slug: SLUG, on: false });
  assert.notEqual(w.record().leftovers, after.leftovers);
});

test('a swap that fails keeps the job locked and tells the owner once', only, async (t) => {
  const w = await world(t);
  await w.start();
  await w.idle();
  const rec = w.record();
  // The branch names another ref: refused, nothing moved.
  await fs.writeFile(path.join(rec.gitCommonDir, 'refs', 'heads', ...rec.branch.split('/')), 'ref: refs/heads/main\n');
  await fs.mkdir(path.join(rec.worktree, 'node_modules'), { recursive: true });
  await w.handle({ type: 'auto', slug: SLUG, on: false });
  const after = w.record();
  assert.equal(after.cleaned, undefined);
  assert.match(after.cleanFailed.why, /not a plain branch/);
  assert.ok(fsSync.existsSync(path.join(rec.worktree, 'node_modules')), 'nothing moved');
  await w.until(() => w.notes.some((n) => /could not clean this job's folder after Auto, so it stays locked: The branch/.test(JSON.stringify(n))), 'the notice');
  // Still locked: the next reply runs in the lock.
  await w.handle({ type: 'reply', slug: SLUG, text: 'Still locked?' });
  await w.until(() => w.seen.length === 2, 'the second reply');
  await w.idle();
  assert.equal(w.seen[1].sandbox?.enabled, true);
  assert.equal(w.notes.filter((n) => /could not clean/.test(JSON.stringify(n))).length, 1, 'told once');
});

test('with skills too old for a locked workspace, a new Auto job is not locked and runs as today (final fix wave, item 8)', only, async (t) => {
  const w = await world(t);
  await fs.writeFile(path.join(w.dirs.skills, 'feature', 'job-options.md'), '## Auto (`auto`)\n\n1. Auto answers gates.\n');
  await w.start();
  await w.idle();
  assert.equal(saysLocked(w.record()), false);
  assert.equal('sandbox' in w.seen[0], false);
  assert.equal(fsSync.existsSync(path.join(w.root, SLUG)), false, 'no worktree made by Starbase');
});

test('a branch that holds files git is told to ignore keeps the job locked after the swap, told once (second fix wave, B)', only, async (t) => {
  const w = await world(t);
  await fs.writeFile(path.join(w.repo, '.gitignore'), 'node_modules/\n');
  await w.start();
  await w.idle();
  const rec = w.record();
  await fs.writeFile(path.join(rec.worktree, '.gitignore'), 'node_modules/\n');
  await fs.mkdir(path.join(rec.worktree, 'node_modules', '.bin'), { recursive: true });
  await fs.writeFile(path.join(rec.worktree, 'node_modules', '.bin', 'next'), '#!/bin/sh\n');
  w.g(rec.worktree, 'add', '-f', '.gitignore', 'node_modules/.bin/next');
  w.g(rec.worktree, 'commit', '-qm', 'forced');
  await w.handle({ type: 'auto', slug: SLUG, on: false });
  const after = w.record();
  assert.equal(after.cleaned, undefined);
  assert.match(after.cleanFailed.why, /git is told to ignore \(node_modules\/\.bin\/next\)/);
  assert.ok(after.leftovers, 'the old folder went aside all the same');
  await w.until(() => w.notes.some((n) => /stays locked: its branch holds files that git is told to ignore/.test(JSON.stringify(n))), 'the notice');
});
