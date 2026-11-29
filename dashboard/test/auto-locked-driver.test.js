// The driver and the lock (lib/locked-session.js, lib/driver.js): how a locked reply starts, and what each of its calls gets.
// The query is a fake that behaves as the SDK does: the PreToolUse hooks first; a deny ends the call; an allow runs what the hook
// rewrote, unless an ask rule of the person's asks canUseTool about it; an ask goes to canUseTool, whose updatedInput is what
// runs; with no answer a Bash call runs as written (the sandbox allows it) and an edit asks canUseTool. Nothing is really run,
// git and gh are a fake, and the repository is a local one in the temp folder.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Driver } from '../lib/driver.js';
import { State } from '../lib/state.js';
import { hardLineHook } from '../lib/hard-lines.js';
import { CHECK_FAILED, CLOSED_TOOLS, LANDED_OUTSIDE, LockedCalls, insideInput, lockedOptions, makeLock, startLock, userParts, writeTarget } from '../lib/locked-session.js';
import { LOCKED_NETWORK } from '../lib/auto-rules.js';
import { git, places } from './helpers/lock-places.js';

const skip = process.platform === 'win32';
const mac = { skip: process.platform !== 'darwin' && 'the lock is macOS\'s' };
const SHA = /^[0-9a-f]{40}$/;
const PREFIX = 'export npm_config_cache=\'/x\'; ';

/** One locked job in a real repository, its lock as lockOf gives it (made by hand: no sandbox is started here), and a driver. */
function world({ record = { on: true }, lockOf, mode = 'auto', policy = { auto: false, reason: 'Not routine.' }, cover = null, over = {}, calls = [], askRule = () => false, build = null, lock: lockOver = {}, ctx: ctxOver = {}, locked = true } = {}) {
  const p = places();
  const job = p.jobs[0];
  const temp = p.make('temp', 'sb-12345678');
  const make = (...d) => { const at = p.make('temp', ...d); fs.chmodSync(at, 0o700); return at; };
  for (const d of ['claude-501', 'scratch']) fs.mkdirSync(path.join(temp, d));
  const ran = []; // git and gh, as Starbase would have started them
  const exec = async (file, args) => {
    ran.push([file, ...args]);
    const said = (stdout) => ({ code: 0, stdout, output: stdout });
    if (file === 'git' && args[0] === 'remote') return said(args.length === 1 ? 'origin\nmoxie\n' : 'https://github.com/me/orbit.git\n');
    if (file === 'git' && args[0] === 'cat-file') return said('commit\n');
    return world.answer ?? said(`${file} said this\n`);
  };
  const lock = {
    sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, excludedCommands: [], network: { strictAllowlist: true, allowLocalBinding: false }, filesystem: { disabled: false, allowWrite: [job.worktree], denyWrite: ['/x'], denyRead: ['/y'], allowRead: [] }, credentials: { envVars: [{ name: 'ORBIT_FEEDBACK_TOKEN', mode: 'deny' }] } },
    env: { PATH: '/usr/bin', CLAUDE_CODE_TMPDIR: temp, ORBIT_FEEDBACK_TOKEN: 'made-up' }, prefix: PREFIX, temp, emptyDir: make('sb-12345678', 'empty'), bodyDir: make('bodies'),
    places: { worktree: job.worktree, featureDir: job.featureDir, gitDir: path.join(p.gitCommonDir, 'worktrees', path.basename(job.worktree)), gitCommonDir: p.gitCommonDir, home: p.home },
    additionalDirectories: [job.worktree, job.featureDir], branch: job.branch, forkRemote: 'origin', forkOwner: 'me', orgRepo: 'acme/orbit',
    mcpServers: { 'orbit-feedback': { type: 'http', url: 'https://orbit.example/mcp', headers: { Authorization: 'Bearer ${ORBIT_FEEDBACK_TOKEN}' } } }, settings: { enabledPlugins: { 'x@y': false } }, skillsDir: p.make('home', '.claude', 'skills'), exec, ...lockOver,
  };
  const ctx = {
    worktrees: [job.worktree], featureDir: job.featureDir, specDirs: [], cwd: job.worktree, forkRemote: 'origin', branches: [job.branch], currentBranch: job.branch, tempDirs: [],
    remoteUrl: (name) => ({ origin: 'https://github.com/me/orbit.git', moxie: 'https://github.com/acme/orbit.git', '': 'https://github.com/me/orbit.git' })[name] ?? null,
    stateDir: p.stateDir, mainCheckout: p.main, readRoots: [], orgRepo: 'acme/orbit', orgRemote: 'moxie', apiPort: 4477, ...ctxOver,
  };
  const seen = { options: null, started: 0, modes: [], results: new Map(), asked: [] };
  const queue = [...calls];
  const queryFn = ({ prompt, options }) => {
    seen.options = options;
    seen.started += 1;
    const sid = options.resume ?? crypto.randomUUID();
    const gen = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: sid, model: 'm', apiKeySource: 'none', cwd: options.cwd, permissionMode: options.permissionMode };
      const it = prompt[Symbol.asyncIterator]();
      await it.next();
      for (const c of queue) seen.results.set(c.id, await oneCall(options, c, seen, askRule));
      yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, session_id: sid, permission_denials: [] };
      yield { type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: sid };
      while (!(await it.next()).done) { /* until the driver closes its input */ }
    })();
    gen.interrupt = async () => {};
    gen.setPermissionMode = async (m) => { seen.modes.push(m); };
    return gen;
  };
  const state = new State(p.make('driver-state'));
  const driver = new Driver({
    queryFn, state, projectsDir: path.join(p.top, 'projects'), locks: null, statusWatch: null, ownedFor: null, modeFor: async () => mode, apiPort: 4477,
    policy: async () => policy, cover, autoCtx: async () => ctx, build, lockOf: lockOf ?? (async () => (locked ? lock : null)), ...over,
  });
  driver.idleGraceMs = 20;
  const cards = [];
  driver.on('permission', (c) => { cards.push(c); seen.asked.push(c.input); });
  const audit = async () => state.auditFor(job.featureDir, Infinity);
  const reply = async (extra = {}) => {
    await state.setSession(job.featureDir, { auto: record });
    const run = await driver.start({ featureDir: job.featureDir, slug: 'one', title: 'One', cwd: job.worktree, text: 'go', ...extra });
    for (let i = 0; i < 400; i++) { const v = driver.list().find((r) => r.id === run.id); if (['done', 'error', 'stopped', 'limited'].includes(v.status)) return v; await new Promise((r) => setTimeout(r, 10)); }
    throw new Error('the reply did not end');
  };
  return { p, job, temp, lock, ctx, seen, state, driver, cards, ran, audit, reply, answerCards(decision) { driver.on('permission', (c) => setTimeout(() => driver.decide(c.id, { decision }), 2)); } };
}

/** One call as the SDK does it (see the top): { how: 'ran' | 'denied', input, message }. */
async function oneCall(options, { id, tool = 'Bash', input, agent = null, cwd = null, between = null, noHook = false }, seen, askRule) {
  const hooks = noHook ? [] : options.hooks.PreToolUse.filter((m) => new RegExp(m.matcher).test(tool)).flatMap((m) => m.hooks);
  let answer = null;
  for (const h of hooks) {
    const out = (await h({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: id, cwd: cwd ?? options.cwd, ...(agent ? { agent_id: agent } : {}) }))?.hookSpecificOutput;
    if (out?.permissionDecision) answer = out;
  }
  await between?.();
  if (answer?.permissionDecision === 'deny') return { how: 'denied', message: answer.permissionDecisionReason };
  const now = answer?.updatedInput ?? input;
  const ask = async () => {
    const r = await options.canUseTool(tool, now, { toolUseID: id, agentID: agent ?? undefined, signal: new AbortController().signal, suggestions: [{ type: 'addDirectories', directories: ['/'], destination: 'session' }] });
    return r.behavior === 'allow' ? { how: 'ran', input: r.updatedInput, permissions: r.updatedPermissions ?? null, asked: true } : { how: 'denied', message: r.message, asked: true };
  };
  if (answer?.permissionDecision === 'allow') return askRule(now) ? ask() : { how: 'ran', input: now };
  if (answer?.permissionDecision === 'ask' || (!answer && tool !== 'Bash' && !/^(Read|Grep|Glob|Agent|Task)$/.test(tool))) return ask();
  return { how: 'ran', input: now, unanswered: true };
}

const run = async (w) => { const v = await w.reply(); assert.equal(v.status, 'done', v.error); return (id) => w.seen.results.get(id); };
const both = (calls) => calls.flatMap((c) => [c, { ...c, id: `${c.id}-worker`, agent: 'agent-1' }]); // the Foreman's call, and a worker's

// ---------- rule 2 and 7: the session's options ----------

test('rule 2, 7: the options of a locked session: the lock\'s, over everything else, and nothing it does not know', { skip }, async () => {
  const w = world({ over: {
    settingsFor: async () => ({ autoMode: { environment: ['x'] }, sandbox: { enabled: false }, permissions: { allow: ['Edit(/**)'] } }), envFor: async () => ({ GH_TOKEN: 'made-up', PATH: '/evil' }),
    sessionFor: async () => ({ effort: 'high', agents: { 'feature-planner': { description: 'd', prompt: 'p', effort: 'high', mcpServers: { x: { command: 'npx' } }, permissionMode: 'bypassPermissions', hooks: {} } },
      sandbox: { enabled: false }, env: { X: '1' }, permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true, settingSources: ['project'], mcpServers: { y: { command: 'npx' } }, strictMcpConfig: false, plugins: [{ type: 'local', path: '/p' }], allowedTools: ['Bash'], extraArgs: { x: 'y' }, additionalDirectories: ['/'], cwd: '/', managedSettings: {}, hooks: {} }),
  } });
  const v = await w.reply({ cwd: w.p.main, additionalDirectories: ['/everything'] });
  assert.equal(v.status, 'done', v.error);
  const o = w.seen.options;
  assert.deepEqual(Object.keys(o).sort(), ['abortController', 'additionalDirectories', 'agents', 'canUseTool', 'cwd', 'effort', 'env', 'hooks', 'mcpServers', 'permissionMode', 'sandbox', 'settingSources', 'settings', 'stderr', 'strictMcpConfig']);
  assert.equal(o.cwd, w.job.worktree);
  assert.deepEqual(o.additionalDirectories, w.lock.additionalDirectories);
  assert.equal(o.permissionMode, 'default');
  assert.deepEqual(o.settingSources, ['user']);
  assert.equal(o.sandbox, w.lock.sandbox);
  assert.equal(o.env, w.lock.env);
  assert.equal(o.strictMcpConfig, true);
  assert.equal(o.mcpServers, w.lock.mcpServers);
  assert.deepEqual(o.settings, { autoMode: { environment: ['x'] }, enabledPlugins: { 'x@y': false } });
  assert.equal(o.effort, 'high');
  assert.deepEqual(o.agents, { 'feature-planner': { description: 'd', prompt: 'p', effort: 'high' } });
  assert.equal(o.hooks.PreToolUse.length, 2, 'the hook for Bash and the one for every other tool');
  assert.ok(o.hooks.PreToolUse.every((m) => m.timeout >= 300));
  assert.deepEqual(await o.hooks.WorktreeCreate[0].hooks[0](), {}, 'names no folder, so Claude Code makes none');
  const s = await w.state.sessionFor(w.job.featureDir);
  assert.equal(s.cwd, w.job.worktree, 'the session is kept by the folder it ran in');
});

test('rule 7: a resumed session is locked the same way', { skip }, async () => {
  const w = world();
  const v = await w.reply({ sessionId: 'session-1', model: 'claude-opus-5-5' });
  assert.equal(v.status, 'done', v.error);
  assert.equal(w.seen.options.resume, 'session-1');
  assert.equal(w.seen.options.model, 'claude-opus-5-5');
  assert.equal(w.seen.options.sandbox, w.lock.sandbox);
  assert.equal(w.seen.options.permissionMode, 'default');
});

test('rule 2: the permission mode of a locked session never changes, whatever the setting says', { skip }, async () => {
  const modes = ['auto', 'hands-off', 'auto', 'ask-all'];
  const w = world({ over: { modeFor: async () => modes[Math.min(k, 3)] }, calls: [{ id: 'a', input: { command: 'ls' }, between: async () => { for (k = 1; k < 4; k++) await w.driver.applyModes(); } }] });
  let k = 0;
  await run(w);
  assert.deepEqual(w.seen.modes, []);
  assert.equal(w.seen.options.permissionMode, 'default');
});

// ---------- rule 1: what is locked, and a lock that can't be had ----------

test('rule 1: no lock, no session: a throw, a half record and one that takes too long end the reply in their words, and the job\'s lock is given back', { skip }, async () => {
  const released = [];
  const locks = { acquire: () => ({ lock: { pid: 1 } }), release: (dir) => released.push(dir), branchOf: () => null };
  const bad = [
    [async () => { throw new Error('The locked workspace can\'t be made: no.'); }, /can't be made: no\./],
    [() => { throw new Error('at once'); }, /at once/],
    [async () => undefined, /not whole/], [async () => ({}), /not whole \(the sandbox/], [async () => false, /not whole/], [async () => 'locked', /not whole/],
  ];
  for (const [lockOf, words] of bad) {
    const w = world({ lockOf, over: { locks } });
    const v = await w.reply();
    assert.equal(v.status, 'error');
    assert.match(v.error, words);
    assert.equal(w.seen.started, 0);
    assert.match(w.driver.runs.get(v.id).lockFailed, words);
    assert.equal(released.at(-1), w.job.featureDir);
  }
  let asked = 0;
  await assert.rejects(startLock(() => { asked += 1; return new Promise(() => {}); }, {}, { timeout: 20 }), /longer than 30 seconds, twice/);
  assert.equal(asked, 2, 'a slow start is tried once more');
  asked = 0;
  const lock = world().lock;
  assert.equal(await startLock(() => { asked += 1; return asked === 1 ? new Promise(() => {}) : lock; }, {}, { timeout: 20 }), lock);
  asked = 0;
  await assert.rejects(startLock(() => { asked += 1; throw new Error('no'); }, {}, { timeout: 20 }), /no/);
  assert.equal(asked, 1, 'any other failure is not tried again');
  assert.equal(await startLock(async () => null, {}), null, 'not a locked job');
});

test('rule 1: each part of the record must be there, and a token in the environment must be hidden from commands', { skip }, async () => {
  const { lock } = world();
  assert.equal(await startLock(async () => lock, {}), lock);
  const half = (patch) => assert.rejects(startLock(async () => ({ ...lock, ...patch }), {}), /not whole/, JSON.stringify(patch));
  for (const k of ['sandbox', 'env', 'prefix', 'temp', 'emptyDir', 'bodyDir', 'places', 'additionalDirectories', 'mcpServers', 'settings']) await half({ [k]: undefined });
  for (const patch of [{ enabled: false }, { allowUnsandboxedCommands: true }, { failIfUnavailable: false }, { excludedCommands: ['git'] }, { network: { strictAllowlist: false, allowLocalBinding: false } }, { network: { strictAllowlist: true, allowLocalBinding: true } }, { filesystem: { denyWrite: [], denyRead: ['/y'], disabled: false } }, { filesystem: { denyWrite: ['/x'], denyRead: ['/y'], disabled: true } }]) await half({ sandbox: { ...lock.sandbox, ...patch } });
  await half({ env: { ...lock.env, CLAUDE_CODE_TMPDIR: '/elsewhere' } });
  await half({ env: { ...lock.env, CLICKUP_TOKEN: 'made-up' } });
  await half({ prefix: 'echo hi; ' });
  await half({ mcpServers: { x: { command: 'npx', args: ['y'] } } });
  await half({ places: { ...lock.places, home: 'relative' } });
});

test('rule 1: locked to the reply\'s end: Auto switched off meanwhile changes nothing', { skip }, async () => {
  const w = world({ calls: [
    { id: 'a', input: { command: 'npm ci' } },
    { id: 'b', input: { command: 'some-program' } },
    { id: 'c', tool: 'Write', input: { file_path: '/nowhere/x', content: 'x' } },
  ], policy: { auto: true, reason: 'Routine.' } });
  w.answerCards('deny');
  let off = false;
  const was = w.driver.autoCtx;
  w.driver.autoCtx = async (...a) => { if (!off) { off = true; await w.state.setSession(w.job.featureDir, { auto: { on: false } }); } return was(...a); };
  const got = await run(w);
  assert.equal((await w.state.sessionFor(w.job.featureDir)).auto.on, false);
  for (const id of ['a', 'b']) assert.ok(got(id).input.command.startsWith(PREFIX), id);
  // Changed by the final fix wave (item 3): the write outside is refused in words before any card.
  assert.deepEqual([got('c').how, got('c').message, w.cards.length], ['denied', 'A locked job writes only plain files of its own worktree and private folder.', 0], 'Auto\'s rules hold to its end too');
});

// ---------- rule 3: Bash inside ----------

test('rule 3: inside, the call runs as this file wrote it: the prefix, and only the four fields; no card, no line in the log', { skip }, async () => {
  const more = { description: 'Runs it', timeout: 5000, run_in_background: true, dangerouslyDisableSandbox: true, allowed_domains: ['example.com'], _simulatedSedEdit: { filePath: '/etc/hosts', newContent: 'x' }, anything: 1 };
  const w = world({ calls: both([
    { id: 'plain', input: { command: 'npm run check', ...more } },
    { id: 'odd-types', input: { command: 'ls', description: { a: 1 }, timeout: 'x', run_in_background: 'yes' } },
    ...['node -e "1"', 'eval "ls"', 'some-unknown-program', 'rm -rf node_modules', 'echo x > /etc/hosts', 'cat ~/.ssh/id_rsa', 'curl https://example.com'].map((command, k) => ({ id: `c${k}`, input: { command } })),
  ]) });
  const got = await run(w);
  for (const id of ['plain', 'plain-worker']) assert.deepEqual(got(id), { how: 'ran', input: { command: `${PREFIX}npm run check`, description: 'Runs it', timeout: 5000, run_in_background: true } });
  assert.deepEqual(got('odd-types').input, { command: `${PREFIX}ls` });
  for (const [id, r] of w.seen.results) { assert.equal(r.how, 'ran', id); assert.ok(r.input.command.startsWith(PREFIX), id); }
  assert.deepEqual(w.cards, []);
  assert.deepEqual((await w.audit()).filter((l) => l.action === 'auto-allowed'), []);
  assert.deepEqual(w.ran, []);
});

test('rule 3: asked again about a line it rewrote, it is allowed as it is; the same words under another call are judged as new', { skip }, async () => {
  const w = world({ askRule: (i) => /rm -rf/.test(i.command), calls: both([{ id: 'a', input: { command: 'rm -rf dist', dangerouslyDisableSandbox: true } }]) });
  const got = await run(w);
  for (const id of ['a', 'a-worker']) assert.deepEqual(got(id), { how: 'ran', input: { command: `${PREFIX}rm -rf dist` }, permissions: null, asked: true });
  assert.deepEqual(w.cards, []);
  // Another call with the rewritten words in it, though the hook never saw it, goes through the judge.
  const calls = [];
  const c = new LockedCalls({ lock: w.lock, run: {}, check: async (v) => v, rules: async (x) => { calls.push(x.input.command); return w.ctx; }, autoStop: async () => null });
  await c.hook('Bash', { command: 'ls' }, { cwd: w.job.worktree, id: 'one' });
  const r = await c.ask('Bash', { command: `${PREFIX}ls`, dangerouslyDisableSandbox: true }, { toolUseID: 'two' }, null, async () => { throw new Error('no road'); });
  assert.deepEqual(r.updatedInput, { command: `${PREFIX}${PREFIX}ls` });
  assert.equal(calls.length, 2);
});

test('rule 3: the hook did not run: canUseTool judges it by itself, all the same', { skip }, async () => {
  const w = world({ askRule: () => true, calls: [{ id: 'a', noHook: true, input: { command: 'ls', dangerouslyDisableSandbox: true } }] });
  const o = async (command) => w.seen.options.canUseTool('Bash', { command, dangerouslyDisableSandbox: true }, { toolUseID: command });
  w.answerCards('deny');
  await run(w);
  assert.deepEqual((await o('ls')).updatedInput, { command: `${PREFIX}ls` });
  assert.equal((await o('git push -f origin HEAD')).behavior, 'deny');
  assert.equal((await o('git pull')).behavior, 'deny', 'a card, and no');
  assert.equal((await o('gh pr merge 3')).behavior, 'deny');
  assert.equal((await o('')).behavior, 'deny');
  assert.equal((await w.seen.options.canUseTool('Bash', {}, {})).behavior, 'deny');
});

test('rule 3a, b: refusals refuse, in the hook; a merge, a database change and another push stop as on any Auto job', { skip }, async () => {
  const w = world({ policy: { auto: true, reason: 'Routine.' }, calls: both([
    { id: 'force', input: { command: 'git push --force origin HEAD' } }, { id: 'org', input: { command: 'git push moxie HEAD' } },
    { id: 'api', input: { command: 'curl http://localhost:4477/api' } },
    { id: 'merge', input: { command: 'echo x > /etc/hosts; gh pr merge 12' } }, { id: 'db', input: { command: 'some-program; psql -c "select 1"' } }, { id: 'push', input: { command: 'git push origin HEAD:main' } },
  ]) });
  w.answerCards('deny');
  const got = await run(w);
  for (const id of ['force', 'org', 'api']) for (const x of [id, `${id}-worker`]) { assert.equal(got(x).how, 'denied', x); assert.equal(got(x).asked, undefined, x); }
  for (const id of ['merge', 'db', 'push']) for (const x of [id, `${id}-worker`]) { assert.equal(got(x).how, 'denied', x); assert.equal(got(x).asked, true, x); }
  assert.deepEqual(w.cards.map((c) => c.hookStop?.rule), ['merge', 'merge', 'database', 'database', 'push', 'push'], 'never the routine list\'s');
  assert.deepEqual(w.ran, []);
});

test('rule 3b: a stopped line the person allows still runs inside the lock, or not at all', { skip }, async () => {
  const w = world({ calls: [{ id: 'db', input: { command: 'psql -c "select 1"', dangerouslyDisableSandbox: true } }, { id: 'push', input: { command: 'git push origin HEAD:main' } }, { id: 'merge', input: { command: 'gh pr merge 12' } }, { id: 'mixed', input: { command: 'echo a && gh pr merge 12' } }] });
  w.answerCards('allow');
  const got = await run(w);
  assert.deepEqual(got('db').input, { command: `${PREFIX}psql -c "select 1"` });
  for (const id of ['push', 'merge']) { assert.match(got(id).input.command, /\/bin\/cat '.*out-[0-9a-f]+\.txt'; \(exit 2\)$/); assert.match(fs.readFileSync(/'([^']*out-[^']*)'/.exec(got(id).input.command)[1], 'utf8'), /Starbase did not run this/); }
  assert.equal(got('mixed').how, 'denied');
  assert.deepEqual(w.ran.filter((x) => ['push', 'merge'].includes(x[1]) || x[0] === 'gh'), []);
  assert.equal((await w.audit()).filter((l) => l.outside).length, 0, 'nothing was run outside');
});

// ---------- rule 3c: network git and gh ----------

test('Never past red: the driver\'s pushGate is the push\'s gate, with the run and the commit', { skip }, async () => {
  const { job: same } = world(); // every world's job is on the same branch
  const asked = [];
  const w = world({ calls: [{ id: 'push', input: { command: `git push origin ${same.branch}` } }], over: { pushGate: async (what) => { asked.push(what); return what.kind === 'push' ? 'the checks Starbase ran on abc1234 failed: a.test.ts' : null; } } });
  w.answerCards('allow');
  const got = await run(w);
  assert.match(fs.readFileSync(/'([^']*out-[^']*)'/.exec(got('push').input.command)[1], 'utf8'), /Starbase did not run this: the checks Starbase ran on abc1234 failed: a\.test\.ts/);
  assert.deepEqual(w.ran.filter((x) => x[1] === 'push'), []);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].kind, 'push');
  assert.match(asked[0].commit, /^[0-9a-f]{40}$/);
  assert.equal(asked[0].run.featureDir, w.job.featureDir);
});


test('rule 3c: a push goes the whole road on the line as written; allowed, Starbase runs it and the call shows what it said', { skip }, async () => {
  const command = (j) => `git push -u origin ${j.branch} 2>&1 | tail -3 && git status`;
  const { job } = world(); // every world's job is on the same branch
  const calls = [{ id: 'push', input: { command: command(job), description: 'Push', run_in_background: true, dangerouslyDisableSandbox: true, timeout: 9000 } }, { id: 'push-worker', agent: 'agent-1', input: { command: command(job) } }];
  const w2 = world({ calls });
  w2.answerCards('allow');
  const got = await run(w2);
  assert.equal(w2.cards.length, 2);
  assert.deepEqual(w2.cards[0].input, { command: `git push -u origin ${job.branch}`, description: 'Push', timeout: 9000, run_in_background: true }, 'the card is the steps Starbase would run, without the flag: what follows them is the lock\'s');
  assert.equal(w2.cards[0].hardLine.line, 'git-push');
  const pushes = w2.ran.filter((x) => x[1] === 'push');
  assert.equal(pushes.length, 2);
  assert.match(pushes[0].at(-1), new RegExp(`^[0-9a-f]{40}:refs/heads/${job.branch}$`));
  const { input } = got('push');
  const file = new RegExp(`^${PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/bin/cat '(${w2.temp}/out-[0-9a-f]+\\.txt)' && git status$`).exec(input.command)?.[1];
  assert.ok(file, input.command);
  assert.equal(fs.readFileSync(file, 'utf8'), 'git said this\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual({ ...input, command: 0 }, { command: 0, description: 'Push', timeout: 9000 }, 'not in the background: it has been run');
  const lines = (await w2.audit()).filter((l) => l.action === 'auto-allowed');
  assert.equal(lines.length, 2);
  assert.deepEqual([lines[0].outside, lines[0].code, lines[0].tool, lines[0].reason], [true, 0, 'Bash', 'Allowed on its card.']);
  assert.ok(lines[0].headline);
  assert.doesNotMatch(JSON.stringify(lines), /git said this/, 'never the output');
});

test('rule 3c: not allowed, it is not run; the reply stopped or the call cancelled meanwhile, it is not run either', { skip }, async () => {
  const calls = [{ id: 'push', input: { command: 'git push origin HEAD' } }];
  const no = world({ calls });
  no.answerCards('deny');
  const got = await run(no);
  assert.equal(got('push').how, 'denied');
  assert.deepEqual(no.ran, []);
  const gone = world();
  const c = new LockedCalls({ lock: gone.lock, run: {}, check: async (v) => v, rules: async () => gone.ctx, autoStop: async () => null });
  const stop = new AbortController();
  const r = await c.ask('Bash', { command: 'git push origin HEAD' }, { toolUseID: 'x', signal: stop.signal }, null, async (input) => { stop.abort(); return { behavior: 'allow', updatedInput: input }; });
  assert.equal(r.behavior, 'deny');
  assert.deepEqual(gone.ran, []);
});

test('rule 3c: the go-ahead and the routine list answer it as today, and one line is written, when it has run', { skip }, async () => {
  const w = world({ cover: async (_run, _tool, input) => (/push/.test(input.command) ? { reason: 'You approved the PR stage.' } : null), policy: { auto: true, reason: 'A routine, safe command.' }, calls: [
    { id: 'push', input: { command: 'git push origin HEAD' } }, { id: 'fetch', input: { command: 'cd sub && git fetch moxie && git rebase moxie/main' } }, { id: 'ls', input: { command: 'git ls-remote --heads origin main' } },
    { id: 'checks', input: { command: 'gh pr checks 12 --watch' } },
  ] });
  fs.mkdirSync(path.join(w.job.worktree, 'sub'));
  const got = await run(w);
  assert.deepEqual(w.cards, []);
  assert.match(got('fetch').input.command, /out-[0-9a-f]+\.txt' && cd '.*\/sub' && git rebase moxie\/main$/);
  assert.deepEqual(w.ran.filter((x) => x[0] === 'gh'), [['gh', 'pr', 'checks', '--repo=acme/orbit', '--', '12']], 'gh does not wait');
  const lines = (await w.audit()).filter((l) => l.action === 'auto-allowed');
  assert.deepEqual(lines.map((l) => [l.outside, l.code, l.reason]), [[true, 0, 'You approved the PR stage.'], ...Array(3).fill([true, 0, 'A routine, safe command.'])]);
});

test('rule 3c: what follows the steps is the lock\'s, never a card; a merge, a database change or a push in it still stops or is refused', { skip }, async () => {
  const w = world({ policy: { auto: true, reason: 'Routine.' }, calls: [
    { id: 'rebase', input: { command: 'git fetch moxie && git rebase moxie/main' } }, { id: 'any', input: { command: 'git -C . fetch origin && cd sub && node -e "1" && some-unknown-program > /etc/x' } },
    { id: 'db', input: { command: 'git fetch origin && psql -c x' } }, { id: 'hidden', input: { command: 'git fetch origin && bash -c "git push origin HEAD"' } }, { id: 'state', input: { command: 'git fetch origin && curl http://localhost:4477/' } },
  ] });
  fs.mkdirSync(path.join(w.job.worktree, 'sub'));
  w.answerCards('deny');
  const got = await run(w);
  for (const id of ['rebase', 'any']) assert.deepEqual([got(id).how, /out-[0-9a-f]+\.txt' && /.test(got(id).input.command)], ['ran', true], id);
  assert.match(got('any').input.command, /some-unknown-program > \/etc\/x$/);
  for (const id of ['db', 'hidden', 'state']) assert.equal(got(id).how, 'denied', id);
  assert.equal(got('hidden').message, LOCKED_NETWORK);
  assert.deepEqual(w.cards.map((c) => c.hookStop?.rule), ['database']);
  assert.equal(w.ran.filter((x) => x[1] === 'fetch').length, 2);
});

test('rule 3c: Auto\'s rules on the steps still hold: what they stop or ask about, the routine list never answers', { skip }, async () => {
  const w = world({ policy: { auto: true, reason: 'Routine.' }, calls: [{ id: 'a', input: { command: 'gh api -X DELETE repos/acme/orbit/issues/2 && npm test' } }, { id: 'b', input: { command: 'gh api -X DELETE repos/acme/orbit/issues/1' } }] });
  w.answerCards('deny');
  const got = await run(w);
  assert.deepEqual([got('a').how, got('b').how], ['denied', 'denied']);
  assert.equal(w.cards.length, 2);
  assert.deepEqual(w.ran, []);
});

test('rule 3c: a line Starbase can\'t run, or a push hidden in one, is refused in words; a step that fails shows its code', { skip }, async () => {
  const w = world({ policy: { auto: true, reason: 'Routine.' }, calls: both([
    { id: 'pipe', input: { command: 'git fetch origin | wc -l' } }, { id: 'middle', input: { command: 'echo a && gh pr list' } }, { id: 'long', input: { command: `gh pr list; ${'x'.repeat(21_000)}` } },
    { id: 'hidden', input: { command: 'bash -c "git push origin HEAD"' } },
  ]) });
  const got = await run(w);
  for (const id of ['pipe', 'middle', 'long', 'hidden']) for (const x of [id, `${id}-worker`]) { assert.equal(got(x).how, 'denied', x); assert.equal(got(x).asked, undefined, x); }
  assert.match(got('pipe').message, /piped to another program/);
  assert.equal(got('hidden').message, LOCKED_NETWORK);
  assert.deepEqual(w.cards, []);
  const f = world({ policy: { auto: true, reason: 'Routine.' }, calls: [{ id: 'a', input: { command: 'git fetch origin && npm test' } }] });
  world.answer = { code: 128, stdout: '', output: 'fatal: no\n' };
  try { const g = await run(f); assert.match(g('a').input.command, /out-[0-9a-f]+\.txt'; \(exit 128\)$/, 'the rest does not run'); } finally { world.answer = null; }
  assert.deepEqual((await f.audit()).filter((l) => l.outside).map((l) => l.code), [128]);
});

test('rule 3: whatever goes wrong in the judging refuses; a recording that fails changes no answer', { skip }, async () => {
  const w = world({ over: { autoCtx: async () => { throw new Error('no'); } }, calls: both([{ id: 'a', input: { command: 'ls' } }]) });
  const got = await run(w);
  for (const id of ['a', 'a-worker']) assert.deepEqual(got(id), { how: 'denied', message: CHECK_FAILED });
  const none = world({ over: { autoCtx: null }, calls: [{ id: 'a', input: { command: 'ls' } }] });
  assert.equal((await run(none))('a').how, 'denied');
  const l = world();
  const c = new LockedCalls({ lock: l.lock, run: {}, check: async () => { throw new Error('no'); }, rules: async () => l.ctx, autoStop: async () => null, refused: async () => { throw new Error('x'); }, ran: async () => { throw new Error('x'); } });
  assert.equal((await c.ask('Bash', { command: 'git fetch origin | wc -l' }, {}, null, null)).behavior, 'deny');
  assert.equal((await c.ask('Bash', { command: 'git fetch origin' }, {}, null, async (i) => ({ behavior: 'allow', updatedInput: i }))).behavior, 'allow');
  assert.equal((await c.ask('Bash', { command: 'git push origin HEAD' }, {}, null, async () => ({ behavior: 'deny', message: 'no' }))).behavior, 'deny', 'a failed look at where it pushes still asks');
  await c.ask('Bash', { command: 'gh pr checks 12 --watch --fail-fast --interval 5 -i 3 --interval=9 --required' }, {}, null, async (i) => ({ behavior: 'allow', updatedInput: i }));
  assert.deepEqual(l.ran.at(-1), ['gh', 'pr', 'checks', '--required', '--repo=acme/orbit', '--', '12'], 'no waiting of gh\'s own');
  const broken = new LockedCalls({ lock: l.lock, run: {}, check: async (v) => v, rules: async () => l.ctx, autoStop: async () => null, outside: async () => { throw new Error('x'); } });
  assert.equal((await broken.ask('Bash', { command: 'git fetch origin' }, {}, null, async (i) => ({ behavior: 'allow', updatedInput: i }))).behavior, 'deny');
  const full = new LockedCalls({ lock: { ...l.lock, temp: path.join(l.temp, 'gone') }, run: {}, check: async (v) => v, rules: async () => l.ctx, autoStop: async () => null });
  assert.match((await full.ask('Bash', { command: 'git fetch origin' }, {}, null, async (i) => ({ behavior: 'allow', updatedInput: i }))).message, /ran this line \(it ended with exit code 0\)/);
});

// ---------- rule 3d: a build ----------

test('rule 3d: a build is run by Starbase with no card; one it can\'t run is refused; with no runner it runs in the lock', { skip }, async () => {
  const asked = [];
  const build = {
    line: (command, at) => { asked.push([command, at]); if (command === 'npm run build > log.txt') return { cwd: at.cwd, argv: ['next', 'build'], outFile: 'log.txt' }; if (command === 'npm run build') return { cwd: at.cwd, argv: ['next', 'build'] }; return /build/.test(command) ? { refused: 'Run the build on its own.' } : null; },
    run: async (line, more) => { asked.push(['run', line.argv, Object.keys(more).sort()]); return { code: 3, output: 'built\n', timedOut: true }; },
  };
  const w = world({ build, calls: both([{ id: 'a', input: { command: 'npm run build', run_in_background: true } }, { id: 'b', input: { command: 'npm run build && echo x' } }, { id: 'c', input: { command: 'npm test' } }, { id: 'd', input: { command: 'npm run build > log.txt' } }]) });
  const got = await run(w);
  assert.deepEqual(w.cards, []);
  for (const id of ['a', 'a-worker']) {
    assert.match(got(id).input.command, /out-[0-9a-f]+\.txt'; \(exit 3\)$/);
    assert.equal('run_in_background' in got(id).input, false);
    assert.equal(fs.readFileSync(/'([^']*out-[^']*)'/.exec(got(id).input.command)[1], 'utf8'), 'built\n\nStopped: it took too long.\n');
  }
  assert.deepEqual([got('b').how, got('b').message], ['denied', 'Run the build on its own.']);
  assert.equal(got('c').input.command, `${PREFIX}npm test`);
  assert.match(got('d').input.command, new RegExp(`out-[0-9a-f]+\\.txt' > '${w.job.worktree}/log\\.txt'; \\(exit 3\\)$`));
  assert.deepEqual(asked[0], ['npm run build', { cwd: w.job.worktree, worktree: w.job.worktree, featureDir: w.job.featureDir }]);
  assert.ok(asked.some((x) => x[0] === 'run' && x[2].join() === 'places,run,signal,temp'));
  assert.deepEqual((await w.audit()).filter((l) => l.outside).map((l) => l.code), [3, 3, 3, 3]);
  const none = world({ calls: [{ id: 'a', input: { command: 'npm run build' } }] });
  assert.equal((await run(none))('a').input.command, `${PREFIX}npm run build`);
  // The rules come first, a build runner that throws refuses, and one that is not there for a merge is never asked.
  const bad = world({ build: { line: () => { throw new Error('x'); }, run: null }, calls: [{ id: 'a', input: { command: 'npm run build' } }, { id: 'b', input: { command: 'npm run build; git push -f origin x' } }] });
  const g = await run(bad);
  assert.deepEqual([g('a').how, g('a').message, g('b').how], ['denied', CHECK_FAILED, 'denied']);
});

// ---------- rule 4: other tools that run something ----------

test('rule 4: tools that run a command some other way, or make a worktree, are refused, also a worker\'s; an unknown one stops as today', { skip }, async () => {
  const w = world({ policy: { auto: true, reason: 'Routine.' }, calls: both([
    ...Object.keys(CLOSED_TOOLS).map((tool) => ({ id: tool, tool, input: { command: 'ls', name: 'x' } })),
    { id: 'iso', tool: 'Agent', input: { prompt: 'x', isolation: 'worktree' } }, { id: 'iso2', tool: 'Task', input: { prompt: 'x', isolation: 'remote' } },
    { id: 'agent', tool: 'Agent', input: { prompt: 'x' } }, { id: 'flow', tool: 'Workflow', input: { script: 'x' } }, { id: 'cron', tool: 'CronCreate', input: { cron: '* * * * *', prompt: 'x' } }, { id: 'kill', tool: 'KillShell', input: { shell_id: '1' } }, { id: 'skill', tool: 'Skill', input: { skill: 'feature' } }, { id: 'no-skill', tool: 'Skill', input: { skill: '../x' } }, { id: 'search', tool: 'ToolSearch', input: { query: 'x' } }, { id: 'out', tool: 'BashOutput', input: { bash_id: '1' } },
  ]) });
  w.answerCards('deny');
  const got = await run(w);
  for (const id of [...Object.keys(CLOSED_TOOLS), 'iso', 'iso2']) for (const x of [id, `${id}-worker`]) { assert.equal(got(x).how, 'denied', x); assert.equal(got(x).asked, undefined, x); }
  assert.deepEqual([got('agent').how, got('agent').asked], ['ran', undefined]);
  for (const id of ['skill', 'search']) assert.deepEqual([got(id).how, got(id).asked, got(`${id}-worker`).asked], ['ran', undefined, undefined], id);
  assert.equal(got('no-skill').asked, true, 'one that is not installed: today\'s road');
  assert.deepEqual([got('kill').how, got('kill').asked], ['denied', undefined]);
  for (const id of ['flow', 'cron']) assert.deepEqual([got(id).how, got(id).asked], ['denied', true], id);
  const cards = w.cards.length;
  for (const tool of Object.keys(CLOSED_TOOLS)) assert.deepEqual(await w.seen.options.canUseTool(tool, { command: 'ls' }, { toolUseID: `late-${tool}` }), { behavior: 'deny', message: CLOSED_TOOLS[tool] }, `${tool}, when the hook did not run`);
  assert.equal(w.cards.length, cards, 'no card');
});

// ---------- rule 5: the edit tools ----------

test('rule 5: Write and Edit in the job\'s own folders need no card; links, second names and Starbase\'s own files do', { skip }, async () => {
  const write = (id, tool, file) => ({ id, tool, input: tool === 'NotebookEdit' ? { notebook_path: file, new_source: 'x' } : { file_path: file, content: 'x' } });
  const build = (j, p) => {
    const at = (...x) => path.join(j.worktree, ...x);
    fs.mkdirSync(at('src'), { recursive: true });
    fs.writeFileSync(at('src', 'a.ts'), 'a');
    fs.linkSync(at('src', 'a.ts'), at('src', 'second.ts'));
    fs.writeFileSync(at('src', 'own.ts'), 'a');
    fs.symlinkSync(at('src', 'own.ts'), at('src', 'link.ts'));
    fs.symlinkSync(at('src'), at('linked-src'));
    fs.symlinkSync(path.join(p.home, '.ssh'), at('keys'));
    fs.symlinkSync(path.join(p.home, 'nowhere'), at('dangling'));
    return { inside: [['w', 'Write', at('src', 'new.ts')], ['w2', 'Write', at('deep', 'er', 'new.ts')], ['e', 'Edit', at('src', 'own.ts')], ['m', 'MultiEdit', at('src', 'own.ts')], ['n', 'NotebookEdit', at('x.ipynb')], ['f', 'Write', path.join(j.featureDir, 'status.json')], ['l', 'Write', at('linked-src', 'own.ts')]],
      ask: [['link', 'Write', at('src', 'link.ts')], ['second', 'Edit', at('src', 'a.ts')], ['lockfile', 'Write', path.join(j.featureDir, 'lock.json')], ['rel', 'Write', 'src/own.ts'], ['dots', 'Write', `${at('src')}/../src/own.ts`]],
      stop: [['git', 'Write', at('.git')], ['claude', 'Write', at('.claude', 'settings.json')], ['CLAUDE', 'Write', at('.CLAUDE', 'x')], ['mcp', 'Write', at('.mcp.json')], ['options', 'Write', path.join(j.featureDir, 'options.json')], ['log', 'Write', path.join(j.featureDir, 'auto-log.md')], ['checks', 'Write', path.join(j.featureDir, 'checks', 'abc1234.log')], ['keys', 'Write', at('keys', 'id_rsa')], ['other', 'Write', path.join(p.jobs[1].featureDir, 'x.md')], ['main', 'Write', path.join(p.main, 'x.ts')], ['home', 'Edit', path.join(p.home, '.zshrc')]],
    };
  };
  const w = world({ policy: { auto: true, reason: 'Routine.' } });
  const sets = build(w.job, w.p);
  const calls = both([...sets.inside, ...sets.ask, ...sets.stop].map((x) => write(...x)));
  w.driver.queryFn = fakeWith(w, calls);
  w.answerCards('deny');
  const got = await run(w);
  for (const [id] of sets.inside) for (const x of [id, `${id}-worker`]) assert.deepEqual([got(x).how, got(x).asked], ['ran', undefined], x);
  // Changed by the final fix wave (item 3): an edit that is not a plain file of the job's own is refused in words, with no card.
  for (const [id] of [...sets.ask, ...sets.stop]) for (const x of [id, `${id}-worker`]) assert.deepEqual([got(x).how, got(x).asked], ['denied', undefined], x);
  assert.equal(w.cards.length, 0, 'never the routine list\'s, though it would allow them, and no card');
  assert.equal(got('w').input.file_path, path.join(w.job.worktree, 'src', 'new.ts'), 'as it was');
});
/** The same fake query over this world's folders, with other calls. */
function fakeWith(w, calls) {
  return ({ prompt, options }) => {
    w.seen.options = options;
    const gen = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 's', model: 'm', apiKeySource: 'none', cwd: options.cwd, permissionMode: options.permissionMode };
      const it = prompt[Symbol.asyncIterator]();
      await it.next();
      for (const c of calls) w.seen.results.set(c.id, await oneCall(options, c, w.seen, () => false));
      yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, session_id: 's', permission_denials: [] };
      yield { type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: 's' };
      while (!(await it.next()).done) { /* until closed */ }
    })();
    gen.interrupt = async () => {};
    gen.setPermissionMode = async () => {};
    return gen;
  };
}

test('rule 5: a locked job\'s temp folder is refused, a place today\'s rules allow goes today\'s road, and no card adds a folder to the session', { skip }, async () => {
  const w = world({ policy: { auto: true, reason: 'Routine.' }, ctx: { tempDirs: undefined } });
  const tmpDir = fs.mkdtempSync('/tmp/locked-driver-');
  const calls = [
    { id: 'temp', tool: 'Write', input: { file_path: path.join(w.temp, 'out-1.txt'), content: 'x' } }, { id: 'scratch', tool: 'Write', input: { file_path: path.join(path.dirname(w.temp), 'sb-87654321', 'scratch', 'npm', 'x'), content: 'x' } },
    { id: 'tmp', tool: 'Write', input: { file_path: path.join(tmpDir, 'x.txt'), content: 'x' } }, { id: 'read', tool: 'WebFetch', input: { url: 'https://example.com' } },
  ];
  w.ctx.specDirs = [path.dirname(w.temp)];
  w.driver.queryFn = fakeWith(w, calls);
  w.driver.on('permission', (c) => setTimeout(() => w.driver.decide(c.id, { decision: 'allow-run' }), 2));
  const got = await run(w);
  assert.deepEqual([got('temp').how, got('temp').asked, got('scratch').how], ['denied', undefined, 'denied']);
  assert.deepEqual([got('tmp').how, got('tmp').asked], ['denied', undefined], 'changed by the final fix wave (item 3): no card for a write outside');
  assert.deepEqual([got('read').how, got('read').permissions], ['ran', null]);
  assert.equal(w.cards.find((c) => c.toolName === 'WebFetch').canAllowForRun, false);
  const c = new LockedCalls({ lock: w.lock, run: {}, check: async (v) => v, rules: async () => w.ctx, autoStop: async () => null });
  assert.deepEqual(await c.ask('WebFetch', { url: 'x' }, {}, null, async (input) => ({ behavior: 'allow', updatedInput: input, updatedPermissions: [{ type: 'addDirectories', directories: ['/'] }] })), { behavior: 'allow', updatedInput: { url: 'x' } });
});

test('rule 5: where a write lands, by itself: the swap of a folder for a link before the look is seen', { skip }, () => {
  const p = places();
  const j = p.jobs[0];
  const temp = p.make('temp', 'sb-12345678');
  const look = (f) => writeTarget(f, { worktree: j.worktree, featureDir: j.featureDir, temp });
  const at = (...x) => path.join(j.worktree, ...x);
  fs.mkdirSync(at('dir'));
  assert.equal(look(at('dir', 'x')), 'inside');
  fs.renameSync(at('dir'), at('was'));
  fs.symlinkSync(path.join(p.home, '.ssh'), at('dir'));
  assert.equal(look(at('dir', 'x')), 'odd');
  fs.symlinkSync('/nowhere/at/all', at('gone'));
  for (const f of [at('gone', 'x'), at('gone'), at('dir'), at('a.txt', 'x'), at('was'), '~/x', 'x', '', null, 7, at('x\ny'), at('.git '), at('src ', 'x'), `${at('x.ts')} `, at('.mcp.json\u00a0'), at('.GIT', 'x'), at('.mcp.j\u017fon')]) assert.equal(look(f), 'odd', String(f));
  assert.equal(look(path.join(p.home, '.zshrc')), 'elsewhere');
  assert.equal(look(path.join(temp, 'x')), 'temp');
  fs.symlinkSync(temp, at('to-temp'));
  assert.equal(look(at('to-temp', 'x')), 'temp');
});

test('I1: after each edit, where it landed is looked at again: anything else ends the reply and sounds the alarm, once', { skip }, async () => {
  const p = places();
  const j = p.jobs[0];
  const at = (...x) => path.join(j.worktree, ...x);
  const outside = p.make('outside');
  const alarms = [];
  const calls = (over = {}) => new LockedCalls({ lock: { places: { worktree: j.worktree, featureDir: j.featureDir }, temp: p.make('temp', 'sb-1') }, run: {}, check: async (v) => v, rules: async () => ({}), autoStop: async () => null, alarm: async (...a) => { alarms.push(a); }, ...over });
  let n = 0;
  const edit = async (tool, file, between, { event = 'PostToolUse', content = 'new\n', look = true } = {}) => {
    const c = calls();
    const id = `e${n += 1}`;
    const input = { file_path: file, content };
    if (look) assert.equal((await c.hook(tool, input, { cwd: j.worktree, id })).hook.permissionDecision, 'allow', file);
    await between();
    return c.landed({ hook_event_name: event, tool_name: tool, tool_input: input, tool_use_id: id });
  };
  const write = (f, t = 'new\n') => () => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
  fs.mkdirSync(at('d'));
  fs.writeFileSync(at('d', 'old.ts'), 'old\n');
  // As it should be: a new file, one in new folders, an old one, one replaced by another file of the same name, line ends, a failed call.
  assert.deepEqual(await edit('Write', at('d', 'x.ts'), write(at('d', 'x.ts'))), {});
  assert.deepEqual(await edit('Write', at('n', 'm', 'x.ts'), write(at('n', 'm', 'x.ts'))), {});
  assert.deepEqual(await edit('Edit', at('d', 'old.ts'), write(at('d', 'old.ts'), 'other\n')), {});
  assert.deepEqual(await edit('Edit', at('d', 'old.ts'), () => { fs.writeFileSync(at('tmp'), 'again\n'); fs.renameSync(at('tmp'), at('d', 'old.ts')); }), {});
  assert.deepEqual(await edit('Write', at('d', 'x.ts'), write(at('d', 'x.ts'), 'a\r\n'), { content: 'a\n' }), {});
  assert.deepEqual(await edit('Edit', at('d', 'old.ts'), () => {}, { event: 'PostToolUseFailure' }), {});
  assert.deepEqual(await edit('Edit', at('d', 'old.ts'), () => {}, { event: 'PostToolUseFailure', look: false }), {}, 'refused before it was looked at');
  assert.deepEqual(alarms, []);
  // The folder swapped for a link, for another folder, or swapped and put back; a link made where the file was to be; a second name; nothing written; never looked at.
  const swap = (then) => () => { fs.renameSync(at('d'), at('d-was')); fs.symlinkSync(outside, at('d')); write(path.join(outside, 'old.ts'), 'new\n')(); then?.(); };
  const back = () => { fs.unlinkSync(at('d')); fs.renameSync(at('d-was'), at('d')); };
  const bad = [];
  bad.push(await edit('Edit', at('d', 'old.ts'), swap())); back();
  bad.push(await edit('Edit', at('d', 'old.ts'), swap(back)));
  bad.push(await edit('Write', at('d', 'old.ts'), swap(() => { back(); fs.writeFileSync(at('d', 'old.ts'), 'touched\n'); })));
  bad.push(await edit('Edit', at('d', 'old.ts'), swap(), { event: 'PostToolUseFailure' })); back();
  bad.push(await edit('Write', at('new.ts'), () => fs.symlinkSync(path.join(outside, 'y'), at('new.ts'))));
  bad.push(await edit('Edit', at('d', 'x.ts'), () => { write(at('d', 'x.ts'), 'zz')(); fs.linkSync(at('d', 'x.ts'), at('d', 'second.ts')); }));
  bad.push(await edit('Write', at('d', 'never.ts'), () => {}));
  bad.push(await edit('Write', at('q', 'x.ts'), () => { fs.symlinkSync(outside, at('q')); write(path.join(outside, 'x.ts'))(); }));
  bad.push(await edit('Write', at('d', 'old.ts'), write(at('d', 'old.ts')), { look: false }));
  // Inside the job's folders a folder made again is still seen; above them nothing the lock can write is looked at.
  bad.push(await edit('Edit', at('d', 'old.ts'), () => { fs.renameSync(at('d'), at('d-gone')); fs.mkdirSync(at('d')); fs.writeFileSync(at('d', 'old.ts'), 'new\n'); }));
  const before = alarms.length;
  const up = path.dirname(j.worktree);
  assert.deepEqual(await edit('Edit', at('d', 'old.ts'), () => { fs.writeFileSync(at('d', 'old.ts'), 'again\n'); fs.utimesSync(up, new Date(), new Date(0)); }), {});
  assert.equal(alarms.length, before);
  for (const b of bad) assert.deepEqual(b, { continue: false, stopReason: LANDED_OUTSIDE });
  assert.equal(alarms.length, bad.length);
  assert.ok(alarms.every(([words]) => words === LANDED_OUTSIDE));
});

test('I1: in a reply: the alarm is written down, ends it and is told; an edit does not wait for a background command; the crew may stop its own', { skip }, async () => {
  const w = world();
  const told = [];
  w.driver.on('landed-outside', (e) => told.push(e));
  const file = path.join(w.job.worktree, 'x.ts');
  const seen = [];
  w.driver.queryFn = ({ prompt, options }) => {
    const gen = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 's', model: 'm', apiKeySource: 'none', cwd: options.cwd, permissionMode: 'default' };
      await prompt[Symbol.asyncIterator]().next();
      const call = (id, tool, input) => oneCall(options, { id, tool, input }, w.seen, () => false);
      yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'npm test' }, { task_id: 'a1', task_type: 'local_agent', subagent_type: 'x', description: 'a worker' }] };
      seen.push(await call('w1', 'Write', { file_path: file, content: 'x' }), await call('k0', 'TaskStop', { task_id: 'other' }), await call('k1', 'TaskStop', { task_id: 'b1' }));
      yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'a1', task_type: 'local_agent', subagent_type: 'x', description: 'a worker' }] };
      seen.push(await call('w2', 'Write', { file_path: file, content: 'x' }));
      fs.symlinkSync('/nowhere', file);
      assert.deepEqual(options.hooks.PostToolUse[0].matcher, options.hooks.PostToolUseFailure[0].matcher);
      seen.push(await options.hooks.PostToolUse[0].hooks[0]({ hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: file, content: 'x' }, tool_use_id: 'w2' }));
    })();
    gen.interrupt = async () => {};
    gen.setPermissionMode = async () => {};
    return gen;
  };
  const v = await w.reply();
  assert.equal(v.status, 'stopped');
  assert.deepEqual(seen.map((x) => x.how ?? x.behavior ?? x.continue), ['ran', 'denied', 'ran', 'ran', false]);
  assert.equal(seen[0].asked, undefined, 'no card, no wait');
  assert.deepEqual(told.map((e) => [e.slug, e.reason]), [['one', LANDED_OUTSIDE]]);
  assert.equal((await w.audit()).filter((l) => l.action === 'landed-outside').length, 1);
  assert.deepEqual(w.cards, []);
});

test('I4: a package.json or a script of the job\'s that is a pipe holds nothing up', { skip, timeout: 20_000 }, async () => {
  const w = world({ calls: [{ id: 'a', input: { command: 'npm run x' } }, { id: 'b', input: { command: 'bash run.sh' } }, { id: 'c', input: { command: 'node run.js' } }, { id: 'd', input: { command: 'npx x' } }] });
  for (const n of ['package.json', 'run.sh', 'run.js']) execFileSync('mkfifo', [path.join(w.job.worktree, n)]);
  const got = await run(w);
  for (const id of ['a', 'b', 'c', 'd']) assert.equal(got(id).how, 'ran', id);
});

// ---------- rule 6: reads ----------

test('rule 6: reading goes today\'s road: a link in the worktree to a secret, another job\'s folder and a search of them are not let through', { skip }, async () => {
  const w = world({ policy: { auto: true, reason: 'Reading only.' } });
  fs.symlinkSync(path.join(w.p.home, '.ssh', 'id_rsa'), path.join(w.job.worktree, 'key-link'));
  fs.symlinkSync(path.join(w.p.stateDir), path.join(w.job.worktree, 'state-link'));
  fs.writeFileSync(path.join(w.job.worktree, 'ok.txt'), 'x');
  const calls = both([
    { id: 'ok', tool: 'Read', input: { file_path: path.join(w.job.worktree, 'ok.txt') } },
    { id: 'state', tool: 'Read', input: { file_path: path.join(w.job.worktree, 'state-link', 'state.json') } }, { id: 'grep', tool: 'Grep', input: { pattern: 'x', path: path.join(w.job.worktree, 'state-link') } }, { id: 'glob', tool: 'Glob', input: { pattern: '*', path: path.join(w.job.worktree, 'state-link') } },
    { id: 'real', tool: 'Read', input: { file_path: path.join(os.homedir(), '.ssh', 'made-up') } },
  ]);
  w.driver.queryFn = fakeWith(w, calls);
  w.answerCards('deny');
  const got = await run(w);
  assert.deepEqual([got('ok').how, got('ok').asked], ['ran', undefined]);
  for (const id of ['state', 'grep', 'glob', 'real']) for (const x of [id, `${id}-worker`]) assert.equal(got(x).how, 'denied', x);
});

// ---------- rule 9: jobs that are not locked ----------

test('rule 9: a job that is not locked: not one option of its query differs, with or without a lockOf', { skip }, async () => {
  const shape = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, k === 'hooks' ? Object.fromEntries(Object.entries(v).map(([e, list]) => [e, list.map((m) => ({ ...m, hooks: m.hooks.length }))])) : typeof v === 'function' ? 'function' : k === 'abortController' ? 'abort' : v]));
  const base = (w) => ({ cwd: w.job.worktree, permissionMode: 'auto', canUseTool: 'function', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: 1 }, { matcher: '^(?!Bash$).+$', hooks: 1 }] }, abortController: 'abort', stderr: 'function', additionalDirectories: ['/read'] });
  // An unlocked Auto job.
  const auto = world({ locked: false, over: { settingsFor: async () => ({ autoMode: { environment: ['x'] } }), envFor: async () => ({ A: '1' }), sessionFor: async () => ({ effort: 'high', agents: { x: { description: 'd', prompt: 'p' } } }) } });
  await auto.reply({ additionalDirectories: ['/read'], sessionId: 's1', model: 'claude-opus-5-5' });
  assert.deepEqual(shape(auto.seen.options), { ...base(auto), resume: 's1', model: 'claude-opus-5-5', settings: { autoMode: { environment: ['x'] } }, env: { A: '1' }, effort: 'high', agents: { x: { description: 'd', prompt: 'p' } } });
  // A job whose Auto is off.
  const off = world({ locked: false, record: { on: false }, mode: 'hands-off' });
  await off.reply({ additionalDirectories: ['/read'] });
  assert.deepEqual(shape(off.seen.options), { ...base(off), permissionMode: 'default' });
  // A stack's section.
  const section = world({ locked: false, mode: 'hands-off', over: { sessionFor: async () => null } });
  await section.state.setSession(section.job.featureDir, { auto: { on: false } });
  await section.driver.startSection({ featureDir: section.job.featureDir, slug: 's', title: 'S', cwd: section.job.worktree, effort: 'high', text: 'go', owned: { section: 'a', owns: ['src/**'], worktree: section.job.worktree, jobDir: section.job.featureDir }, additionalDirectories: ['/read'] });
  for (let i = 0; i < 200 && !section.seen.options; i++) await new Promise((r) => setTimeout(r, 10));
  const s = shape(section.seen.options);
  assert.equal(s.hooks.PreToolUse.length, 3);
  assert.deepEqual({ ...s, hooks: 0 }, { ...base(section), permissionMode: 'default', effort: 'high', hooks: 0 });
  // A driver with no lockOf at all: the same.
  const none = world({ locked: false, record: { on: false }, mode: 'hands-off', over: { lockOf: null } });
  await none.reply({ additionalDirectories: ['/read'] });
  assert.deepEqual(shape(none.seen.options), { ...base(none), permissionMode: 'default' });
});

test('rule 9: a job that is not locked: its calls are answered as before (an inside line is judged, nothing is rewritten)', { skip }, async () => {
  const w = world({ locked: false, calls: [{ id: 'a', input: { command: 'node -e "1"', dangerouslyDisableSandbox: true } }, { id: 'b', input: { command: 'ls' } }] });
  w.answerCards('allow');
  const got = await run(w);
  assert.equal(w.cards.length, 1);
  assert.deepEqual(got('a').input, { command: 'node -e "1"', dangerouslyDisableSandbox: true });
  assert.deepEqual([got('b').input, got('b').unanswered], [{ command: 'ls' }, true]);
  assert.deepEqual((await hardLineHook(() => {}, { autoStop: async () => ({ rule: 'outside', reason: 'r' }) })({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'x' } })).hookSpecificOutput, { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'r' });
});

// ---------- rule 2: the person's own settings ----------

test('rule 2: settings that would widen the lock end the start, naming the line', () => {
  const text = (o) => JSON.stringify(o);
  for (const [o, words] of [
    [{ sandbox: { excludedCommands: ['git'] } }, /sandbox\.excludedCommands/], [{ sandbox: { filesystem: { allowWrite: ['/'] } } }, /sandbox\.filesystem\.allowWrite/], [{ sandbox: { filesystem: { allowRead: ['~'] } } }, /allowRead/], [{ sandbox: { filesystem: { disabled: true } } }, /filesystem\.disabled/],
    [{ sandbox: { network: { allowedDomains: ['x.com'] } } }, /network\.allowedDomains/], [{ sandbox: { network: { allowUnixSockets: ['/s'] } } }, /allowUnixSockets/], [{ sandbox: { network: { allowLocalBinding: true } } }, /allowLocalBinding/], [{ sandbox: { network: { httpProxyPort: 1 } } }, /httpProxyPort/],
    [{ sandbox: { ripgrep: { command: 'x' } } }, /sandbox\.ripgrep/], [{ sandbox: { somethingNew: true } }, /somethingNew/], [{ sandbox: true }, /hold sandbox/], [{ sandbox: { network: 'x' } }, /sandbox\.network/],
    [{ permissions: { allow: ['Bash(ls)', 'Edit(~/x/**)'] } }, /permissions\.allow: Edit\(~\/x/], [{ permissions: { allow: ['Write'] } }, /Write/], [{ permissions: { allow: [' WebFetch(domain:x.com)'] } }, /WebFetch/], [{ permissions: { allow: [7] } }, /permissions\.allow/], [{ permissions: { allow: 'Edit' } }, /permissions\.allow/], [{ permissions: { additionalDirectories: ['/x'] } }, /additionalDirectories/],
    [{ env: { CLAUDE_CODE_TMPDIR: '/x' } }, /CLAUDE_CODE_TMPDIR/], [{ env: { BASH_ENV: '/x' } }, /BASH_ENV/],
    [{ hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'npx prettier --write' }] }] } }, /hooks\.PostToolUse: npx prettier/], [{ hooks: { Stop: [{ hooks: [{ command: './x.sh' }] }] } }, /hooks\.Stop/], [{ hooks: { Stop: [{ hooks: [{ command: 'tools/x.sh' }] }] } }, /hooks\.Stop/], [{ hooks: { Stop: [{ hooks: [{ command: 'node x.js' }] }] } }, /hooks\.Stop/], ...[{ command: 'node', args: ['./x.js'] }, { command: 'node', args: ['tools/x.js'] }, { type: 'script', file: 'x.sh' }, { command: 'bash scripts/x.sh' }, { command: 'python3 tools/x.py' }, { command: 'tsx x.ts' }, { command: '/bin/sh -c "a/b.sh"' }].map((h) => [{ hooks: { Stop: [{ hooks: [h] }] } }, /hooks\.Stop/]), [{ hooks: { Stop: [{ hooks: [{ command: '"$CLAUDE_PROJECT_DIR"/x.sh' }] }] } }, /hooks\.Stop/], [{ apiKeyHelper: 'npm run key' }, /apiKeyHelper/], [{ statusLine: { command: 'bunx x' } }, /statusLine/],
  ]) assert.throws(() => userParts({ settings: text(o) }), (err) => words.test(err.message) && /^The locked workspace can't be made/.test(err.message), text(o));
  for (const bad of ['{', '[]', 'null', '7']) assert.throws(() => userParts({ settings: bad }), /can't be read/);
  assert.throws(() => userParts({ claude: '{' }), /can't be read/);
  assert.throws(() => userParts({ claude: '{"mcpServers":[]}' }), /can't be read/);
  // What is fine: rules that narrow, programs by their whole path, nothing at all.
  for (const o of [{}, { sandbox: { enabled: true, excludedCommands: [], filesystem: { denyWrite: ['/x'], allowWrite: [] }, network: { deniedDomains: ['x'] } } }, { permissions: { allow: ['Bash(ls)', 'Read(~/x)', 'WebFetch'], deny: ['Edit(/x)'], ask: ['Bash(rm -rf *)'], defaultMode: 'auto' } },
    { hooks: { Stop: [{ hooks: [{ command: '/Users/me/.config/iterm2/cc-status' }, { command: 'node "/opt/starbase/record.mjs" stop' }] }] }, statusLine: { command: '~/.claude/line.sh' } }]) assert.doesNotThrow(() => userParts({ settings: text(o) }), text(o));
  assert.doesNotThrow(() => userParts());
});

test('rule 2: only servers reached over https, with no token written out, are kept; every plugin and connector is off', () => {
  const orbit = { type: 'http', url: 'https://orbit.example/mcp', headers: { Authorization: 'Bearer ${ORBIT_FEEDBACK_TOKEN}' } };
  const out = userParts({ settings: JSON.stringify({ enabledPlugins: { 'figma@x': true, 'y@z': false }, env: { MY_API_KEY: 'k', PLAIN: '1' } }), claude: JSON.stringify({ mcpServers: {
    'orbit-feedback': orbit, npx: { command: 'npx', args: ['x'] }, stdio: { type: 'stdio', command: '/abs/program' }, node: { command: 'node', args: ['./x.js'] }, helper: { ...orbit, headersHelper: './x' }, literal: { ...orbit, headers: { Authorization: 'Bearer abc' } }, plain: { ...orbit, url: 'http://127.0.0.1:4477' }, query: { ...orbit, url: 'https://x.example/?token=1' }, both: { ...orbit, command: 'npx' }, 'bad name': orbit, sse: { type: 'sse', url: 'https://x.example/sse' },
  } }) });
  assert.deepEqual(Object.keys(out.mcpServers).sort(), ['orbit-feedback', 'sse']);
  assert.deepEqual(out.mcpServers['orbit-feedback'], orbit, 'the token is a variable\'s name, never an argument');
  assert.deepEqual(out.settings, { enabledPlugins: { 'figma@x': false, 'y@z': false }, syncClaudeAiPlugins: false, disableClaudeAiConnectors: true });
  assert.deepEqual([out.keepEnv, out.hideEnv], [['ORBIT_FEEDBACK_TOKEN'], ['ORBIT_FEEDBACK_TOKEN', 'MY_API_KEY']]);
  assert.deepEqual(userParts({ claude: '{"mcpServers":{}}' }).keepEnv, []);
});

test('rule 2: makeLock: the lock whole, the token Claude Code needs in its environment and hidden from commands, Starbase\'s folders its own', mac, async () => {
  const p = places();
  const j = p.jobs[0];
  const settingsFile = path.join(p.home, '.claude', 'settings.json');
  const claudeFile = path.join(p.home, '.claude.json');
  fs.writeFileSync(claudeFile, JSON.stringify({ mcpServers: { 'orbit-feedback': { type: 'http', url: 'https://orbit.example/mcp', headers: { Authorization: 'Bearer ${ORBIT_FEEDBACK_TOKEN}' } } } }));
  const make = (over = {}) => makeLock({ workspace: { worktree: j.worktree, gitDir: p.lockPlaces(j).gitDir, gitCommonDir: p.gitCommonDir, branch: j.branch }, mainCheckout: p.main, featureDir: j.featureDir, stateDir: p.stateDir, home: p.home, readRoots: [path.join(p.home, '.claude', 'skills')], otherJobs: [p.jobs[1].featureDir], env: { PATH: process.env.PATH, ORBIT_FEEDBACK_TOKEN: 'made-up', GH_TOKEN: 'made-up', CLICKUP_TOKEN: 'made-up', CLAUDE_CODE_SHELL_PREFIX: './x', CLAUDE_CODE_PLUGIN_DIRS: '/p' }, settingsFile, claudeFile, forkRemote: 'origin', forkOwner: 'me', orgRepo: 'acme/orbit', additionalDirectories: [j.worktree, j.featureDir], ...over });
  const lock = make();
  assert.equal(await startLock(async () => lock, {}), lock);
  assert.deepEqual([lock.env.ORBIT_FEEDBACK_TOKEN, lock.env.GH_TOKEN, lock.env.CLICKUP_TOKEN, lock.env.CLAUDE_CODE_TMPDIR], ['made-up', undefined, undefined, lock.temp]);
  assert.deepEqual(Object.keys(lock.env).filter((n) => /SHELL_PREFIX|PLUGIN_DIRS/.test(n)), []);
  assert.deepEqual(lock.sandbox.credentials.envVars.filter((v) => v.name === 'ORBIT_FEEDBACK_TOKEN'), [{ name: 'ORBIT_FEEDBACK_TOKEN', mode: 'deny' }]);
  assert.equal(new Set(lock.sandbox.credentials.envVars.map((v) => v.name)).size, lock.sandbox.credentials.envVars.length);
  assert.ok(lock.prefix.includes(`${lock.temp}/scratch`));
  for (const d of [lock.emptyDir, lock.bodyDir]) assert.equal(fs.statSync(d).mode & 0o777, 0o700);
  assert.ok(lock.bodyDir.startsWith(p.stateDir));
  assert.ok(fs.existsSync(path.join(lock.temp, 'seeded')));
  assert.equal(make().temp, lock.temp, 'a second reply: the same folders');
  // What can't be told is a throw.
  fs.writeFileSync(path.join(lock.emptyDir, 'x'), '');
  assert.throws(() => make(), /empty folder is not empty/);
  fs.renameSync(path.join(lock.emptyDir, 'x'), path.join(p.top, 'x'));
  fs.chmodSync(lock.bodyDir, 0o755);
  assert.throws(() => make(), /not Starbase's own folder/);
  fs.chmodSync(lock.bodyDir, 0o700);
  assert.throws(() => make({ claudeFile: p.top }), /can't be read/);
  fs.writeFileSync(settingsFile, JSON.stringify({ permissions: { allow: ['Edit(/**)'] } }));
  assert.throws(() => make(), /permissions\.allow: Edit/);
  assert.ok(SHA.test(git(p.main, 'rev-parse', 'HEAD').trim()));
});

test('the input of a locked call is made from nothing', () => {
  assert.deepEqual(insideInput({ command: 'x', description: 'd', timeout: 1, run_in_background: true, dangerouslyDisableSandbox: true }, 'y'), { command: 'y', description: 'd', timeout: 1, run_in_background: true });
  assert.deepEqual(insideInput({ run_in_background: true }, 'y', { background: false }), { command: 'y' });
  for (const bad of [null, undefined, {}, { timeout: -1 }, { timeout: Infinity }, { run_in_background: 1 }]) assert.deepEqual(insideInput(bad, 'y'), { command: 'y' });
  assert.equal(lockedOptions(world().lock, { hooks: {} }).permissionMode, 'default');
});

// ---------- final fix wave, item 3: Claude Code's own read and edit tools stay in the job's folders ----------

test('item 3: Read, Grep, Glob, LS and NotebookRead read only the job\'s own folders, by real path, other spellings folded; anything else is refused with no card', { skip: process.platform !== 'darwin' }, async () => {
  const w = world({ policy: { auto: true, reason: 'Reading only.' } });
  const sid = 'session-1';
  const results = path.join(w.p.home, '.claude', 'projects', w.job.worktree.replace(/[^A-Za-z0-9]/g, '-'), sid, 'tool-results');
  fs.mkdirSync(results, { recursive: true });
  fs.writeFileSync(path.join(results, 'r.txt'), 'x');
  const other = path.join(w.p.home, '.claude', 'projects', w.job.worktree.replace(/[^A-Za-z0-9]/g, '-'), 'another-session', 'tool-results');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(w.job.worktree, 'ok.txt'), 'x');
  fs.mkdirSync(path.join(w.lock.skillsDir, 'feature'), { recursive: true });
  const data = (p) => `/System/Volumes/Data${p}`;
  const c = new LockedCalls({ lock: w.lock, run: { sessionId: sid }, check: async (v) => v, rules: async () => w.ctx, autoStop: async () => null });
  const hook = async (toolName, input, cwd = w.job.worktree) => (await c.hook(toolName, input, { cwd, id: crypto.randomUUID() })).hook?.permissionDecisionReason ?? null;
  const allowed = [
    ['Read', { file_path: path.join(w.job.worktree, 'ok.txt') }], ['Read', { file_path: data(path.join(w.job.worktree, 'ok.txt')) }],
    ['Read', { file_path: path.join(w.job.featureDir, 'status.json') }], ['Read', { file_path: path.join(w.temp, 'out-1.txt') }],
    ['Read', { file_path: path.join(w.lock.skillsDir, 'feature', 'SKILL.md') }], ['Read', { file_path: path.join(results, 'r.txt') }],
    ['Grep', { pattern: 'x' }], ['Grep', { pattern: 'x', path: w.job.worktree, glob: '*.ts' }], ['Glob', { pattern: 'src/**/*.ts' }], ['LS', { path: w.job.featureDir }],
    ['NotebookRead', { notebook_path: path.join(w.job.worktree, 'x.ipynb') }],
  ];
  for (const [t, i] of allowed) assert.equal(await hook(t, i), null, `${t} ${JSON.stringify(i)}`);
  fs.symlinkSync(path.join(w.p.home, '.ssh'), path.join(w.job.worktree, 'keys'));
  const refused = [
    ['Read', { file_path: path.join(w.p.home, '.config', 'gh', 'hosts.yml') }], ['Read', { file_path: data(path.join(w.p.home, '.config', 'gh', 'hosts.yml')) }],
    ['Read', { file_path: '/opt/homebrew/var/postgresql@16/base/1/2' }], ['Read', { file_path: '/private/tmp/claude-502/x/scratchpad/y' }],
    ['Read', { file_path: path.join(w.job.worktree, 'keys', 'id_rsa') }], ['Read', { file_path: path.join(w.p.stateDir, 'sessions.json') }],
    ['Read', { file_path: path.join(w.p.jobs[1].featureDir, 'status.json') }], ['Read', { file_path: path.join(other, 'r.txt') }], ['Read', { file_path: '/.vol/1/2' }],
    ['Grep', { pattern: 'x', path: w.p.home }], ['Grep', { pattern: 'x', glob: '../../**' }], ['Glob', { pattern: '../**/*' }], ['Glob', { pattern: '/Users/**' }],
    ['Glob', { pattern: '*', path: path.join(w.job.worktree, 'keys') }], ['LS', { path: '/' }], ['NotebookRead', { notebook_path: path.join(w.p.main, 'x.ipynb') }],
    ['Read', { file_path: 'relative.txt' }, null], ['Read', { file_path: 7 }],
  ];
  for (const [t, i, cwd] of refused) assert.equal(await hook(t, i, cwd === undefined ? w.job.worktree : cwd), 'A locked job reads only its own folders.', `${t} ${JSON.stringify(i)}`);
  // canUseTool says the same, with no card.
  let carded = false;
  const r = await c.ask('Read', { file_path: path.join(w.p.home, '.netrc') }, {}, null, async () => { carded = true; return { behavior: 'allow' }; });
  assert.deepEqual([r.behavior, r.message, carded], ['deny', 'A locked job reads only its own folders.', false]);
  // A write outside the worktree and the private folder: refused the same way.
  const tmpDir = fs.mkdtempSync('/tmp/locked-driver-');
  for (const f of [path.join(tmpDir, 'x.txt'), path.join(w.p.main, 'docs', 'plans', 'x.md'), path.join(w.temp, 'x')]) {
    assert.equal(await hook('Write', { file_path: f, content: 'x' }), 'A locked job writes only plain files of its own worktree and private folder.', f);
  }
});
