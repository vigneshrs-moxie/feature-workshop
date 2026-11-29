// A new Auto job starts in its locked workspace (Auto hands-off, Task 6): Starbase makes the worktree first, the record
// says locked before the session starts, and every later reply runs in that worktree. A real runner on temp folders with
// local git repositories; the Foreman is a stub, gh is a fake that makes refs in the local org repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createRunner } from '../runner/index.js';
import { locateJob } from '../lib/locate.js';
import { recentRepos } from '../lib/repos.js';
import { FABLE, OPUS } from '../lib/options.js';
import { JobLocked } from '../lib/lock.js';

const DASH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.platform === 'win32';
const TICKET = { key: 'ORBIT-526', title: 'Status filter', url: 'https://orbit.example/526' };
const SLUG = 'orbit-526-status-filter';
const BRANCH = `feature/${SLUG}`;

/** A Foreman that ends each reply at once. seen: each session's options, and Starbase's own record and the job's options.json as they were when it started. */
function stubQuery(seen, look) {
  return ({ prompt, options }) => {
    const sid = options.resume ?? crypto.randomUUID();
    const entry = { options, sid, text: null, ...look() };
    seen.push(entry);
    const gen = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: sid, model: options.model ?? OPUS, apiKeySource: 'none', cwd: options.cwd, permissionMode: 'default' };
      const it = prompt[Symbol.asyncIterator]();
      entry.text = (await it.next()).value?.message?.content ?? '';
      yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, session_id: sid, permission_denials: [] };
      yield { type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: sid };
      while (!(await it.next()).done) { /* until the dashboard closes its input */ }
    })();
    gen.interrupt = async () => {};
    gen.setPermissionMode = async () => {};
    return gen;
  };
}

async function world(t, { platform = 'darwin', lockedStarts = undefined, orgRemote = true } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sb-workspace-')));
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
  const base = g(repo, 'rev-parse', 'HEAD');
  if (orgRemote) {
    g(repo, 'remote', 'add', 'moxie', org);
    g(repo, 'push', '-q', 'moxie', 'main');
    g(repo, 'remote', 'set-url', '--push', 'moxie', 'git@github.com:acme-org/orbit.git'); // what it is called on GitHub; nothing pushes
  }
  const ghCalls = [];
  const gh = { answer: null, before: null };
  const ghRunner = async (args) => {
    ghCalls.push(args);
    await gh.before?.();
    if (gh.answer) return gh.answer;
    g(org, 'update-ref', args.find((a) => a.startsWith('ref=')).slice(4), args.find((a) => a.startsWith('sha=')).slice(4), '');
    return { ok: true, out: '{}', err: null };
  };
  const seen = [];
  const read = (file) => { try { return JSON.parse(fsSync.readFileSync(file, 'utf8')); } catch { return null; } };
  const sessions = () => read(path.join(dirs.state, 'sessions.json')) ?? {};
  const optionsOf = (slug) => read(path.join(dirs.features, slug, 'options.json'));
  let hooks = {};
  const boot = () => createRunner({
    testHooks: (hooks = {}),
    host: '127.0.0.1', port: 1, token: 't', dashboardDir: DASH, claudeDir: dirs.claude, featuresDir: dirs.features, projectsDir: dirs.projects,
    agentsDir: dirs.agents, skillsDir: dirs.skills, stateDir: dirs.state, demo: true, claudePath: null,
    claudeSettingsFile: path.join(root, 'claude.json'), legacySettingsFile: null, planUsage: false, orbitStore: 'file',
    integrateDir: dirs.state, integrateRoot: path.join(DASH, '..'), siteLink: false, env: {},
    queryFn: stubQuery(seen, () => ({ sessions: sessions(), options0: Object.fromEntries(fsSync.readdirSync(dirs.features).map((n) => [n, optionsOf(n)])) })),
    askApprover: async () => ({ ok: false, problem: 'not here', costUsd: 0 }),
    lockedStarts: lockedStarts === undefined ? { platform, gh: ghRunner } : lockedStarts,
  });
  let runner = await boot();
  const until = async (fn, what) => {
    for (let i = 0; i < 300; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error(`Timed out waiting for ${what}`);
  };
  const idle = () => until(async () => (await runner.read.runs()).runs.every((r) => !['starting', 'running', 'waiting_permission', 'stopping'].includes(r.status)), 'the reply to end');
  const lines = async () => (await fs.readFile(path.join(dirs.state, 'audit.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  t.after(async () => { await idle().catch(() => {}); runner.stop(); }); // the temp folder is left behind
  return {
    root, dirs, org, repo, base, g, gh, ghCalls, seen, sessions, optionsOf, until, idle, lines,
    get runner() { return runner; }, get hooks() { return hooks; }, get driver() { return hooks.driver; }, get state() { return hooks.driver.state; },
    recordOf: (slug) => sessions()[path.join(dirs.features, slug)]?.auto ?? null,
    place: (slug) => path.join(root, slug),
    start: (body = {}, internal = {}) => hooks.startJob({ description: 'ORBIT-526: Status filter', ticket: TICKET, kind: 'feature', repoPath: repo, options: { auto: true, level: 1 }, ...body }, internal),
    handle: (cmd) => runner.handle(cmd, { from: 'local' }),
    worktrees: () => g(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9)),
    async restart() { runner.stop(); runner = await boot(); },
  };
}

test('a new Auto job: the worktree first, the record says locked before the session starts, the session runs in it', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const { slug } = await w.start({}, { autoStart: { tag: 'auto' } });
  assert.equal(slug, SLUG);
  await w.idle();
  const place = w.place(SLUG); // the profile's ../orbit-{slug} would say orbit twice
  const dir = path.join(w.dirs.features, SLUG);
  const [first] = w.seen;
  const rec = first.sessions[dir].auto;
  assert.deepEqual([rec.on, rec.by, rec.tag, rec.locked, rec.worktree, rec.branch, rec.base, rec.gitDir, rec.gitCommonDir],
    [true, 'tag', 'auto', true, place, BRANCH, w.base, path.join(w.repo, '.git', 'worktrees', SLUG), path.join(w.repo, '.git')], 'before the session');
  assert.deepEqual([first.options0[SLUG].auto, first.options0[SLUG].auto_since, first.options0[SLUG].locked, first.options0[SLUG].branch], [true, rec.since, true, BRANCH]);
  assert.equal(first.options.cwd, place);
  assert.deepEqual(first.options.additionalDirectories, [place, dir, w.dirs.skills, w.dirs.agents]);
  assert.ok(first.text.startsWith('/feature ORBIT-526: Status filter Private folder:'));
  assert.ok(first.text.includes(`- Worktree: ${place}\n- Branch: ${BRANCH}, from moxie/main at ${w.base} (the base). The branch of the same name is on acme-org/orbit too.`));
  assert.match(first.text, /Don't make another worktree or branch/);
  assert.deepEqual(w.ghCalls, [['api', '-X', 'POST', 'repos/acme-org/orbit/git/refs', '-f', `ref=refs/heads/${BRANCH}`, '-f', `sha=${w.base}`]]);
  assert.equal(w.g(w.org, 'rev-parse', `refs/heads/${BRANCH}`), w.base);
  assert.deepEqual(w.worktrees(), [w.repo, place]);
  assert.equal(w.sessions()[dir].cwd, place);
  const lines = await w.lines();
  assert.deepEqual(lines.filter((l) => l.action === 'auto-worktree').map((l) => [l.worktree, l.branch, l.base]), [[place, BRANCH, w.base]]);
  assert.ok(lines.findIndex((l) => l.action === 'auto-worktree') < lines.findIndex((l) => l.action === 'send'));
});

test('a job with no ticket is on feature/<slug>, a bug on fix/<slug>', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const one = await w.start({ description: 'Visit export button', ticket: undefined });
  const two = await w.start({ description: 'Rating freezes', ticket: undefined, kind: 'bug' });
  assert.deepEqual([w.recordOf(one.slug).branch, w.recordOf(two.slug).branch], [`feature/${one.slug}`, `fix/${two.slug}`]);
  assert.equal(w.recordOf(one.slug).worktree, path.join(w.root, `orbit-${one.slug}`), 'the general place');
  assert.equal(w.optionsOf(one.slug).branch, `feature/${one.slug}`);
});

test('every later reply runs in the worktree: a message, after a restart of Starbase, with Auto off and on again, and whatever the caller says', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.start();
  await w.idle();
  const place = w.place(SLUG);
  const dir = path.join(w.dirs.features, SLUG);
  const locked = [place, dir, w.dirs.skills, w.dirs.agents];
  const open = [w.dirs.skills, w.dirs.agents, w.dirs.features];
  const last = () => { const e = w.seen.at(-1); return [e.options.resume ?? null, e.options.cwd, e.options.additionalDirectories]; };
  const sid = w.seen[0].sid;
  await w.handle({ type: 'reply', slug: SLUG, text: 'Carry on.' });
  await w.idle();
  assert.deepEqual(last(), [sid, place, locked]);
  // The off switch doesn't reach a job that is locked.
  await w.handle({ type: 'settings', workflow: { autoLock: false } });
  await w.restart();
  await w.handle({ type: 'reply', slug: SLUG, text: 'And again.' });
  await w.idle();
  assert.deepEqual(last(), [sid, place, locked], 'after a restart');
  // Auto off: the conversation is still where it was kept, and still in the lock until the job is closed (second fix wave,
  // A/B/D; it was the folders any job gets before).
  await w.handle({ type: 'auto', slug: SLUG, on: false });
  assert.deepEqual([w.recordOf(SLUG).on, w.recordOf(SLUG).locked, w.optionsOf(SLUG).auto, w.optionsOf(SLUG).locked], [false, true, undefined, true]);
  await w.handle({ type: 'reply', slug: SLUG, text: 'Yours now.' });
  await w.idle();
  assert.deepEqual(last(), [sid, place, locked]);
  await w.handle({ type: 'auto', slug: SLUG, on: true });
  assert.deepEqual([w.recordOf(SLUG).locked, w.recordOf(SLUG).worktree, w.optionsOf(SLUG).locked], [true, place, true]);
  // A log that says another folder (the person opened the conversation from the main checkout): the worktree all the same.
  await fs.mkdir(path.join(w.dirs.projects, 'p'), { recursive: true });
  await fs.writeFile(path.join(w.dirs.projects, 'p', `${sid}.jsonl`), `${JSON.stringify({ type: 'user', sessionId: sid, cwd: w.repo, timestamp: new Date().toISOString(), entrypoint: 'sdk-ts', message: { role: 'user', content: `/feature x Private folder: ${dir}` } })}\n`);
  await new Promise((r) => setTimeout(r, 1600));
  const { drive } = await w.runner.read.job(SLUG);
  assert.deepEqual([drive.sessionId, drive.cwd], [sid, place]);
  // A start that carries the main checkout (a held reply saved before, a carry-on): the worktree all the same.
  await w.driver.start({ featureDir: dir, slug: SLUG, title: 'x', cwd: w.repo, sessionId: sid, model: OPUS, text: 'Go on.', kind: 'resume', additionalDirectories: open });
  await w.idle();
  assert.deepEqual(last(), [sid, place, locked]);
});

test('not locked, as today: the switch off, another system, Auto off, switched to Auto later, no way to GitHub handed in (the demo)', { skip, timeout: 120_000 }, async (t) => {
  const today = async (w, body, name) => {
    await w.start(body);
    await w.idle();
    const dir = path.join(w.dirs.features, SLUG);
    const [first] = w.seen;
    assert.equal(first.options.cwd, w.repo, name);
    assert.deepEqual(first.options.additionalDirectories, [w.dirs.skills, w.dirs.agents, w.dirs.features], name);
    assert.equal('locked' in (first.sessions[dir]?.auto ?? {}), false, name);
    assert.equal('locked' in first.options0[SLUG], false, name);
    assert.doesNotMatch(first.text, /Locked workspace/, name);
    assert.deepEqual([w.ghCalls.length, w.worktrees().length], [0, 1], name);
    return w;
  };
  const off = await world(t);
  await off.handle({ type: 'settings', workflow: { autoLock: false } });
  await today(off, {}, 'the switch off');
  await today(await world(t, { platform: 'linux' }), {}, 'another system');
  await today(await world(t, { lockedStarts: null }), {}, 'the demo');
  const later = await today(await world(t), { options: { level: 1 } }, 'Auto off');
  await later.handle({ type: 'auto', slug: SLUG, on: true });
  assert.deepEqual([later.recordOf(SLUG).on, 'locked' in later.recordOf(SLUG)], [true, false]);
  await later.handle({ type: 'reply', slug: SLUG, text: 'Carry on.' });
  await later.idle();
  assert.equal(later.seen.at(-1).options.cwd, later.repo, 'switched to Auto midway: today\'s rules');
  // A locked the Foreman writes is taken out again and audited, as a stray auto is.
  const file = path.join(later.dirs.features, SLUG, 'options.json');
  await fs.writeFile(file, JSON.stringify({ ...later.optionsOf(SLUG), locked: true }, null, 2));
  await new Promise((r) => setTimeout(r, 1600));
  await later.runner.read.features();
  assert.deepEqual([later.optionsOf(SLUG).auto, 'locked' in later.optionsOf(SLUG)], [true, false]);
  assert.equal((await later.lines()).filter((l) => l.what === 'stray-option').length, 1);
});

test('the setting: on unless turned off, only true or false', { skip, timeout: 30_000 }, async (t) => {
  const w = await world(t);
  assert.equal((await w.runner.read.meta({})).settings.workflow.autoLock, true);
  await assert.rejects(w.handle({ type: 'settings', workflow: { autoLock: 'no' } }), /locked workspace: on or off/);
  await w.handle({ type: 'settings', workflow: { autoLock: false } });
  assert.equal((await w.runner.read.meta({})).settings.workflow.autoLock, false);
  // Recording in a locked job: off unless turned on.
  assert.equal((await w.runner.read.meta({})).settings.workflow.autoLockRecord, false);
  await assert.rejects(w.handle({ type: 'settings', workflow: { autoLockRecord: 'yes' } }), /Record evidence in locked Auto jobs: on or off/);
  await w.handle({ type: 'settings', workflow: { autoLockRecord: true } });
  assert.equal((await w.runner.read.meta({})).settings.workflow.autoLockRecord, true);
});

test('a failure to make it fails the start in words and leaves nothing recorded; the next try takes up what is there', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  w.gh.answer = { ok: false, out: '', err: 'gh: Bad credentials (HTTP 401)' };
  await assert.rejects(w.start({}, { autoStart: { tag: 'auto' } }), (err) => err.status === 409 && /^The locked workspace could not be made, so the job did not start\. The org branch .* could not be made: gh: Bad credentials \(HTTP 401\)\.$/.test(err.message));
  assert.deepEqual(w.sessions(), {});
  assert.deepEqual(await fs.readdir(w.dirs.features), []);
  assert.equal(w.seen.length, 0, 'no session');
  assert.equal((await w.lines()).some((l) => l.action === 'auto' || l.action === 'new-job' || l.action === 'send'), false);
  w.gh.answer = null;
  assert.equal((await w.start({}, { autoStart: { tag: 'auto' } })).slug, SLUG, 'the same name again');
  await w.idle();
  assert.equal(w.seen[0].options.cwd, w.place(SLUG));
  const none = await world(t, { orgRemote: false });
  await assert.rejects(none.start(), /orbit has no org remote on GitHub that Starbase knows\. To start it without one, turn off "Run Auto jobs in a locked workspace" in Settings, Workflow\./);
});

test('a start that fails once its folder is there is taken back: the record, and the folder moved to where a restart puts the old one; the next try starts in the same folder and worktree', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const dir = path.join(w.dirs.features, SLUG);
  const start = w.driver.start;
  const failing = (what) => { w.driver.start = async () => { w.driver.start = start; throw new Error(what); }; };
  const archive = () => fs.readdir(path.join(w.dirs.features, '.restarted')).catch(() => []);
  const gone = async () => { assert.equal(w.sessions()[dir], undefined); assert.equal(fsSync.existsSync(dir), false); };
  failing('The Foreman could not be started.');
  await assert.rejects(w.start({}, { autoStart: { tag: 'auto' } }), /^Error: The Foreman could not be started\.$/);
  await gone();
  const [first] = await archive();
  assert.match(first, new RegExp(`^${SLUG}-\\d{4}-\\d\\d-\\d\\d$`));
  assert.equal(JSON.parse(await fs.readFile(path.join(w.dirs.features, '.restarted', first, 'options.json'), 'utf8')).title, 'ORBIT-526: Status filter', 'nothing is deleted');
  // The reply's own audit line can't be written: the driver never starts it.
  const audit = w.state.audit;
  w.state.audit = async (line) => { if (line.action === 'send') { w.state.audit = audit; throw new Error('The disk is full.'); } return audit.call(w.state, line); };
  await assert.rejects(w.start({}, { autoStart: { tag: 'auto' } }), /The disk is full/);
  await gone();
  assert.equal((await archive()).length, 2);
  assert.equal((await w.lines()).filter((l) => l.action === 'start-taken-back').length, 2);
  assert.equal(w.seen.length, 0);
  // Then it works: the same slug, folder and worktree, and one org branch.
  const { slug } = await w.start({}, { autoStart: { tag: 'auto' } });
  await w.idle();
  assert.equal(slug, SLUG);
  assert.deepEqual([w.recordOf(SLUG).locked, w.seen[0].options.cwd], [true, w.place(SLUG)]);
  assert.deepEqual([w.worktrees(), w.ghCalls.length], [[w.repo, w.place(SLUG)], 1]);
});

test('his own start, with Auto off, is taken back the same way; a record that was there before is put back', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const dir = path.join(w.dirs.features, 'visit-export-button');
  await w.state.setSession(dir, { sentNudges: ['x'] });
  const start = w.driver.start;
  w.driver.start = async () => { w.driver.start = start; throw new Error('No.'); };
  const body = { description: 'Visit export button', ticket: undefined, options: { level: 1, auto: true } };
  await assert.rejects(w.start(body), /No\./);
  assert.equal(fsSync.existsSync(dir), false);
  const { updatedAt: _at, ...kept } = w.sessions()[dir];
  assert.deepEqual(kept, { sentNudges: ['x'] });
  w.driver.start = async () => { w.driver.start = start; throw new Error('No.'); };
  await assert.rejects(w.start({ ...body, options: { level: 1 } }), /No\./);
  assert.equal(fsSync.existsSync(dir), false);
  assert.equal((await w.start({ ...body, options: { level: 1 } })).slug, 'visit-export-button');
});

/** The folder as text, for "left as it was". */
const picture = (dir) => fsSync.readdirSync(dir).sort().map((n) => [n, fsSync.readFileSync(path.join(dir, n), 'utf8')]);
/** A process of its own that lives until the test ends: another copy of Starbase, or a terminal. */
function someoneElse(t) {
  const p = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => p.kill('SIGKILL'));
  return JSON.stringify({ owner: 'terminal', pid: p.pid, branch: null, acquiredAt: new Date().toISOString() });
}

test('a folder someone else made while the workspace was made is theirs: the start fails in words and touches nothing in it', { skip, timeout: 60_000 }, async (t) => {
  for (const ghSays of [null, { ok: false, out: '', err: 'gh: Bad credentials (HTTP 401)' }]) {
    const w = await world(t);
    const dir = path.join(w.dirs.features, SLUG);
    const lock = someoneElse(t);
    w.gh.answer = ghSays;
    w.gh.before = async () => {
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, 'lock.json'), lock);
      await fs.writeFile(path.join(dir, 'options.json'), '{"title":"theirs"}');
    };
    await assert.rejects(w.start({}, { autoStart: { tag: 'auto' } }), ghSays ? /Bad credentials/ : (err) => err.status === 409 && err.message === `Another job made the folder ${SLUG} at the same moment, so this one did not start. Start it again.`);
    assert.deepEqual(picture(dir), [['lock.json', lock], ['options.json', '{"title":"theirs"}']]);
    assert.equal(w.recordOf(SLUG), null);
    assert.equal(fsSync.existsSync(path.join(w.dirs.features, '.restarted')), false);
    assert.equal((await w.lines()).some((l) => l.action === 'start-taken-back'), false);
  }
});

test('a folder another process holds, or with anything in it this start did not write, is never moved: today\'s road', { skip, timeout: 60_000 }, async (t) => {
  for (const [what, words] of [['a lock, and the driver refuses', /open in a terminal/], ['a lock, and something else fails', /No\./], ['a file of someone\'s', /No\./]]) {
    const w = await world(t);
    const dir = path.join(w.dirs.features, SLUG);
    const lock = someoneElse(t);
    const start = w.driver.start;
    w.driver.start = async (...a) => {
      await fs.writeFile(path.join(dir, what.startsWith('a lock') ? 'lock.json' : 'notes.md'), lock);
      if (what.includes('refuses')) return start.apply(w.driver, a);
      throw new Error('No.');
    };
    await assert.rejects(w.start({}, { autoStart: { tag: 'auto' } }), (err) => words.test(err.message) && (!what.includes('refuses') || err instanceof JobLocked), what);
    assert.equal(picture(dir).some(([n]) => n === 'options.json'), true, what);
    assert.deepEqual([w.recordOf(SLUG), 'auto' in w.optionsOf(SLUG)], [null, false], `${what}: Auto is taken out, as today`);
    assert.equal(fsSync.existsSync(path.join(w.dirs.features, '.restarted', SLUG)), false, what);
    assert.equal((await w.lines()).some((l) => l.action === 'start-taken-back'), false, what);
  }
});

test('a start whose card already holds a reply of his for the usage limit is not taken back', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  const dir = path.join(w.dirs.features, SLUG);
  w.driver.start = async () => {
    w.driver.emit('usage-limit', { run: { featureDir: dir, slug: SLUG, title: 'x', cwd: w.repo, sessionId: null, send: { text: 'His.', kind: 'message', gateBrief: null, at: 'x' } }, info: { resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
    throw new Error('No.');
  };
  await assert.rejects(w.start(), /No\./);
  assert.equal(fsSync.existsSync(dir), true);
});

test('a send to a job whose folder has just gone is refused, and starts no session there', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.start({ options: { level: 1 } });
  await w.idle();
  const dir = path.join(w.dirs.features, SLUG);
  await w.runner.read.features();
  await fs.rename(dir, `${dir}.away`); // the job list is a moment old
  await assert.rejects(w.handle({ type: 'reply', slug: SLUG, text: 'Carry on.' }), (err) => err.status === 409 && /folder is gone/.test(err.message));
  assert.equal(w.seen.length, 1);
});

test('once a reply started nothing is taken back, whatever fails after', { skip, timeout: 60_000 }, async (t) => {
  // The start's own lines can't be written.
  const w = await world(t);
  const audit = w.state.audit;
  w.state.audit = async (line) => { if (line.action === 'new-job') throw new Error('The disk is full.'); return audit.call(w.state, line); };
  await assert.rejects(w.start(), /The disk is full/);
  await w.idle();
  assert.deepEqual([w.recordOf(SLUG).locked, fsSync.existsSync(path.join(w.dirs.features, SLUG)), w.seen.length], [true, true, 1]);
  // The driver started the reply, and then its own answer failed.
  const x = await world(t);
  const start = x.driver.start;
  x.driver.start = async (...a) => { await start.apply(x.driver, a); throw new Error('A listener failed.'); };
  await assert.rejects(x.start(), /A listener failed/);
  x.driver.start = start;
  await x.idle();
  assert.deepEqual([x.recordOf(SLUG).on, x.recordOf(SLUG).locked, fsSync.existsSync(path.join(x.dirs.features, SLUG)), x.seen.length], [true, true, true, 1]);
  const lines = await x.lines();
  assert.deepEqual([lines.find((l) => l.action === 'new-job')?.repo, lines.filter((l) => l.action === 'auto' && l.what === 'on').length], [x.repo, 1], 'it is a job: its lines are written');
  await x.handle({ type: 'reply', slug: SLUG, text: 'Carry on.' });
  await x.idle();
  assert.equal(x.seen.at(-1).options.cwd, x.place(SLUG));
});

test('the page shows the repository, worktree, branch and base from the start, from Starbase\'s own record, not a guess', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.start();
  await w.idle();
  const dir = path.join(w.dirs.features, SLUG);
  const look = async () => { await new Promise((r) => setTimeout(r, 1600)); const j = await w.runner.read.job(SLUG); return j; };
  let j = await look();
  const facts = (x) => [x.repoPath, x.worktree, x.branch, x.baseSha, x.locate?.branchGuessed];
  assert.deepEqual(facts(j), [w.repo, w.place(SLUG), BRANCH, w.base, false]);
  // Whatever the job writes while it is locked.
  await fs.writeFile(path.join(dir, 'status.json'), JSON.stringify({ schema_version: 2, slug: SLUG, title: 'x', stage: 'plan', stage_state: 'working', repo: { path: w.place(SLUG) }, branch: 'feature/other', worktree: w.repo, ticket: { key: 'ORBIT-526' }, updated_at: new Date().toISOString() }));
  j = await look();
  assert.deepEqual(facts(j), [w.repo, w.place(SLUG), BRANCH, w.base, false]);
  // Changed by the final fix wave (item 2): Auto off, it is still Starbase's record, never the folders status.json names
  // (locked code could have written it to point Starbase's own git show at a folder of its making).
  await w.handle({ type: 'auto', slug: SLUG, on: false });
  assert.deepEqual(facts(await look()).slice(0, 3), [w.repo, w.place(SLUG), 'feature/other'], 'its branch name may come from status.json; never a folder');
});

test('a job whose worktree is gone, or whose record is not whole: its replies are refused in words, and never run in the main checkout', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.start();
  await w.idle();
  await fs.rename(w.place(SLUG), `${w.place(SLUG)}.away`);
  await assert.rejects(w.handle({ type: 'reply', slug: SLUG, text: 'Carry on.' }), (err) => err.status === 409 && err.message.includes(`${w.place(SLUG)}, and that folder is not there any more`));
  await fs.symlink(`${w.place(SLUG)}.away`, w.place(SLUG));
  await assert.rejects(w.handle({ type: 'reply', slug: SLUG, text: 'Carry on.' }), /not there any more/, 'a link is not it');
  assert.equal(w.seen.length, 1);
  const x = await world(t);
  await x.start();
  await x.idle();
  const file = path.join(x.dirs.state, 'sessions.json');
  const all = x.sessions();
  delete all[path.join(x.dirs.features, SLUG)].auto.worktree;
  await fs.writeFile(file, JSON.stringify(all));
  await x.restart();
  await assert.rejects(x.handle({ type: 'reply', slug: SLUG, text: 'Carry on.' }), /record of it is not whole/);
  assert.equal(x.seen.length, 1);
});

test('a job started again: its worktree and branch are moved aside as today, the org branch Starbase made is no reason to refuse, and an Auto start of it is locked again', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.start();
  await w.idle();
  await new Promise((r) => setTimeout(r, 1600));
  const res = await w.handle({ type: 'restart', slug: SLUG, model: FABLE });
  await w.idle();
  assert.equal(res.slug, SLUG);
  assert.match(res.worktreeAside, new RegExp(`${SLUG}\\.\\d{4}-`));
  assert.match(res.backupBranch, /^backup\/feature\/orbit-526-status-filter-/);
  // Changed by the third look (G): a restart leaves Auto off, but the job ran locked, so the new one starts locked too, in a
  // fresh worktree at the same place, with nothing of Auto's.
  assert.equal(w.seen.at(-1).options.cwd, w.place(SLUG));
  assert.equal(w.seen.at(-1).options.sandbox?.enabled, true);
  assert.deepEqual([w.recordOf(SLUG).on, w.recordOf(SLUG).locked, w.recordOf(SLUG).worktree, typeof w.recordOf(SLUG).cleaned], [false, true, w.place(SLUG), 'string']);
  assert.equal(w.optionsOf(SLUG).locked, true);
  // The start of a restart with Auto on (its folder moved aside first, as the restart does).
  const dir = path.join(w.dirs.features, SLUG);
  await fs.rename(dir, path.join(w.dirs.features, '.restarted', 'by-hand'));
  const again = await w.start({}, { restartOf: dir });
  await w.idle();
  assert.equal(again.slug, SLUG);
  assert.deepEqual([w.recordOf(SLUG).locked, w.recordOf(SLUG).worktree], [true, w.place(SLUG)]);
  assert.equal(w.seen.at(-1).options.cwd, w.place(SLUG));
  assert.equal(w.ghCalls.length, 1, 'the org branch is the one that was there');
});

test('a restart is still refused once the org branch holds something', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.start();
  await w.idle();
  const tree = w.g(w.org, 'rev-parse', `${w.base}^{tree}`);
  const more = w.g(w.org, 'commit-tree', tree, '-p', w.base, '-m', 'work');
  w.g(w.org, 'update-ref', `refs/heads/${BRANCH}`, more);
  await new Promise((r) => setTimeout(r, 1600));
  await assert.rejects(w.handle({ type: 'restart', slug: SLUG, model: FABLE }), /already on the remote \(moxie\)/);
});

test('a restart of a job on another branch than its workspace\'s: that branch on a remote still refuses', { skip, timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.start();
  await w.idle();
  await w.handle({ type: 'auto', slug: SLUG, on: false });
  w.g(w.repo, 'branch', 'feature/other', w.base);
  w.g(w.org, 'update-ref', 'refs/heads/feature/other', w.base);
  await fs.writeFile(path.join(w.dirs.features, SLUG, 'status.json'), JSON.stringify({ schema_version: 2, slug: SLUG, title: 'x', stage: 'plan', stage_state: 'working', repo: { path: w.repo }, branch: 'feature/other', ticket: { key: 'ORBIT-526' }, updated_at: new Date().toISOString() }));
  await new Promise((r) => setTimeout(r, 1600));
  await assert.rejects(w.handle({ type: 'restart', slug: SLUG, model: FABLE }), /already on the remote \(moxie\)/);
});

test('locateJob: your own choice wins; for a job that was ever locked, only the workspace, on or off: never status.json\'s folders', { skip, timeout: 30_000 }, async (t) => {
  const w = await world(t);
  const workspace = { repoPath: w.repo, worktree: '/w/place', branch: BRANCH, now: true };
  const at = async (clues) => { const l = await locateJob({ slug: SLUG, title: 'x', sessionCwds: [], knownRepos: [], ...clues }); return [l.path, l.branch, l.worktree, l.branchGuessed]; };
  assert.deepEqual(await at({ workspace }), [w.repo, BRANCH, '/w/place', false]);
  assert.deepEqual(await at({ workspace, statusBranch: 'feature/o', statusWorktree: '/o' }), [w.repo, BRANCH, '/w/place', false]);
  assert.deepEqual(await at({ workspace, override: { branch: 'mine' } }), [w.repo, 'mine', '/w/place', false]);
  // Changed by the final fix wave (item 2): once Auto is off, status.json (which the lock could write) still names no folder.
  const off = { ...workspace, now: false };
  assert.deepEqual(await at({ workspace: off, statusBranch: 'feature/o', statusWorktree: '/o', statusRepo: '/o' }), [w.repo, 'feature/o', '/w/place', false], 'a branch name, not a folder');
  assert.deepEqual(await at({ workspace: off }), [w.repo, BRANCH, '/w/place', false]);
  assert.deepEqual(await at({ workspace: off, sessionCwds: ['/o'], wsText: 'worktree /o', specPath: '/o/spec.md', wsRepository: { path: '/o', branch: 'feature/o' } }), [w.repo, BRANCH, '/w/place', false]);
  // A record that is not whole: no folder at all.
  assert.deepEqual(await at({ workspace: { broken: true, now: true }, statusRepo: w.repo, statusWorktree: '/o', statusBranch: 'feature/o' }), [null, null, null, false]);
});

test('recentRepos: a locked job\'s session counts for its main checkout, not as a repository of its own', { skip, timeout: 30_000 }, async (t) => {
  const w = await world(t);
  await w.start();
  await w.idle();
  const index = { allSessions: async () => [{ parsed: { cwd: w.place(SLUG), lastAt: '2026-11-24T09:00:00Z' } }, { parsed: { cwd: w.repo, lastAt: '2026-11-01T09:00:00Z' } }] };
  const list = await recentRepos(index, [], { registry: null, mainOf: (c) => (c === w.place(SLUG) ? w.repo : c) });
  assert.deepEqual(list.map((r) => [r.path, r.lastUsed]), [[w.repo, '2026-11-24T09:00:00Z']]);
});
