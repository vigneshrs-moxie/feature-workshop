// How hard an Auto job thinks (lib/auto-effort.js): the level an Auto job's replies run at, the crew's
// definitions passed with it, and the two places they reach Claude Code (the Driver's sessionFor and
// the runner's own). Temp folders, a fake query, invented agent files: no model is called.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EFFORT_AGENTS, crewAgents, effortOf } from '../lib/auto-effort.js';
import { autoRecord } from '../lib/auto.js';
import { Driver } from '../lib/driver.js';
import { AUTO_EFFORTS, DEFAULT_AUTO_EFFORT, OPUS } from '../lib/options.js';
import { State } from '../lib/state.js';
import { createRunner } from '../runner/index.js';

const DASH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const roots = [];
after(async () => { for (const r of roots) await fs.rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
const tmp = async (name) => { const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), name))); roots.push(d); return d; };

const agentFile = (name, extra = '', body = `You are ${name}.`) => `---\nname: ${name}\ndescription: "Worker: ${name}, \\"quoted\\"."\nmodel: claude-opus-5-5\neffort: high\ntools: Read, Grep, Glob, Bash, Write, Edit\ndisallowedTools: Agent\n${extra}---\n\n${body}\n`;
async function agentsFolder(files) {
  const dir = await tmp('sb-effort-agents-');
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(dir, `${name}.md`), text);
  return dir;
}
const WORKERS = ['feature-investigator', 'feature-spec-writer', 'feature-planner', 'feature-implementer', 'feature-wireframer', 'bug-diagnoser', 'bug-reproducer'];

test('effortOf: the job’s own choice, else High at L3, else the setting, else Medium', () => {
  assert.deepEqual(AUTO_EFFORTS, ['low', 'medium', 'high']);
  assert.equal(DEFAULT_AUTO_EFFORT, 'medium');
  for (const [options, level, setting, want] of [
    [{}, 2, 'medium', 'medium'],
    [{}, 2, 'low', 'low'],
    [{}, 0, 'high', 'high'],
    [{}, null, 'low', 'low'],
    [{}, 3, 'low', 'high'],
    [{ effort: 'low' }, 3, 'medium', 'low'],
    [{ effort: 'high' }, 1, 'low', 'high'],
    [{ effort: 'max' }, 1, 'low', 'low'],
    [{ effort: 'max' }, 3, 'low', 'high'],
    [{ effort: ['high'] }, 1, 'low', 'low'],
    [null, 1, undefined, 'medium'],
    [undefined, undefined, 'xhigh', 'medium'],
  ]) assert.equal(effortOf({ options, level, setting }), want, JSON.stringify({ options, level, setting }));
});

test('crewAgents: each worker’s file as a definition, with only its effort replaced', async () => {
  assert.deepEqual(EFFORT_AGENTS, WORKERS);
  const agentsDir = await agentsFolder(Object.fromEntries([...WORKERS, 'feature-tester', 'feature-fable-check', 'feature-reviewer', 'feature-review-ui', 'bug-review-fix', 'mine'].map((n) => [n, agentFile(n)])));
  const agents = await crewAgents({ agentsDir, effort: 'low' });
  assert.deepEqual(Object.keys(agents).sort(), [...WORKERS].sort(), 'never a reviewer, the tester, the Fable check or anyone else');
  assert.deepEqual(agents['feature-implementer'], {
    description: 'Worker: feature-implementer, "quoted".', prompt: 'You are feature-implementer.', model: 'claude-opus-5-5', effort: 'low',
    tools: ['Read', 'Grep', 'Glob', 'Bash', 'Write', 'Edit'], disallowedTools: ['Agent'],
  });
  assert.equal((await crewAgents({ agentsDir, effort: 'high' }))['feature-wireframer'].effort, 'high');
  assert.deepEqual(await crewAgents({ agentsDir, effort: 'max' }), {}, 'an effort that isn’t one passes nobody');
  assert.deepEqual(await crewAgents({ agentsDir: null, effort: 'low' }), {});
});

test('crewAgents: every field a definition has is passed on, lists written either way', async () => {
  const agentsDir = await agentsFolder({
    'feature-planner': `---\r\nname: feature-planner\r\ndescription: 'It''s the planner'\r\n# a note\r\ntools:\r\n  - Read\r\n  - Bash(git log:*)\r\nskills: [feature-plan, "superpowers:writing-plans"]\r\nmcpServers:\r\n  - orbit-feedback\r\nmaxTurns: 40\r\nbackground: false\r\nmemory: user\r\n---\r\nLine one.\r\n\r\n---\r\nLine two.\r\n`,
    'bug-reproducer': `\uFEFF${agentFile('bug-reproducer')}`, // a byte order mark first, as some editors save
    'bug-diagnoser': '---\nname: bug-diagnoser\ndescription: Plain words (no colon)\ntools: Read, Agent(feature-investigator, feature-planner), Bash\nmodel: inherit\n---\nBody.\n',
  });
  const agents = await crewAgents({ agentsDir, effort: 'medium' });
  assert.deepEqual(agents['feature-planner'], {
    description: 'It\'s the planner', prompt: 'Line one.\r\n\r\n---\r\nLine two.', effort: 'medium', tools: ['Read', 'Bash(git log:*)'],
    skills: ['feature-plan', 'superpowers:writing-plans'], mcpServers: ['orbit-feedback'], maxTurns: 40, background: false, memory: 'user',
  });
  assert.deepEqual(agents['bug-diagnoser'].tools, ['Read', 'Agent(feature-investigator, feature-planner)', 'Bash']);
  assert.equal(agents['bug-diagnoser'].model, 'inherit');
  assert.equal(agents['bug-reproducer'].prompt, 'You are bug-reproducer.');
});

test('crewAgents: a file it can’t read, or can’t pass on whole, is left out, so Claude Code reads the file itself', async () => {
  const bad = {
    'no front matter': 'You are a worker.\n',
    'never closed': '---\nname: feature-implementer\ndescription: x\n',
    'no description': '---\nname: feature-implementer\n---\nBody.\n',
    'no name': '---\ndescription: x\n---\nBody.\n',
    'another name': agentFile('someone-else'),
    'no body': agentFile('feature-implementer', '', ''),
    'a field with no place in a definition': agentFile('feature-implementer', 'isolation: worktree\n'),
    hooks: agentFile('feature-implementer', 'hooks:\n  PreToolUse:\n    - matcher: Bash\n'),
    'its own permission mode': agentFile('feature-implementer', 'permissionMode: bypassPermissions\n'),
    'an MCP server written out': agentFile('feature-implementer', 'mcpServers:\n  - mine:\n      command: node\n'),
    'a block of text': '---\nname: feature-implementer\ndescription: |\n  Two\n  lines\n---\nBody.\n',
    'a value YAML would read another way': '---\nname: feature-implementer\ndescription: Builds: it\n---\nBody.\n',
    'a key twice': agentFile('feature-implementer', 'model: claude-haiku-5-5\n'),
    'tools empty': '---\nname: feature-implementer\ndescription: x\ntools:\n---\nBody.\n',
    'every tool': '---\nname: feature-implementer\ndescription: x\ntools: *\n---\nBody.\n',
    'every tool, quoted': '---\nname: feature-implementer\ndescription: x\ntools: "*"\n---\nBody.\n',
    'tools with no commas': '---\nname: feature-implementer\ndescription: x\ntools: Read Grep\n---\nBody.\n',
    'turns that aren’t a number': agentFile('feature-implementer', 'maxTurns: many\n'),
    'a quote never closed': '---\nname: feature-implementer\ndescription: "x\n---\nBody.\n',
  };
  for (const [what, text] of Object.entries(bad)) {
    const agentsDir = await agentsFolder({ 'feature-implementer': text, 'feature-planner': agentFile('feature-planner') });
    assert.deepEqual(Object.keys(await crewAgents({ agentsDir, effort: 'low' })), ['feature-planner'], what);
  }
  const folder = await agentsFolder({ 'feature-planner': agentFile('feature-planner') });
  await fs.mkdir(path.join(folder, 'feature-implementer.md')); // not a file
  assert.deepEqual(Object.keys(await crewAgents({ agentsDir: folder, effort: 'low' })), ['feature-planner']);
  assert.deepEqual(await crewAgents({ agentsDir: path.join(folder, 'nowhere'), effort: 'low' }), {});
});

// ---------- The driver ----------

/** A Foreman that ends each reply at once; `seen` collects the options each session started with. */
function stubQuery(seen) {
  return ({ prompt, options }) => {
    seen.push(options);
    const sid = options.resume ?? crypto.randomUUID();
    const gen = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: sid, model: options.model ?? OPUS, apiKeySource: 'none', cwd: options.cwd, permissionMode: 'default' };
      const it = prompt[Symbol.asyncIterator]();
      await it.next();
      yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, session_id: sid, permission_denials: [] };
      yield { type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: sid };
      while (!(await it.next()).done) { /* until the dashboard closes its input */ }
    })();
    gen.interrupt = async () => {};
    gen.setPermissionMode = async () => {};
    return gen;
  };
}

/** One reply to its end: resolves with the run as it ended. */
function reply(driver, args) {
  const done = new Promise((resolve) => {
    const on = (r) => { if (r.featureDir === args.featureDir && ['done', 'error', 'stopped'].includes(r.status)) { driver.off('run', on); resolve(r); } };
    driver.on('run', on);
  });
  return driver.start(args).then(() => done);
}

async function driverWorld(sessionFor) {
  const root = await tmp('sb-effort-driver-');
  const seen = [];
  const driver = new Driver({ queryFn: stubQuery(seen), state: new State(path.join(root, 'state')), projectsDir: '/nonexistent', locks: null, statusWatch: null, ...(sessionFor === undefined ? {} : { sessionFor }) });
  driver.idleGraceMs = 30;
  const job = path.join(root, 'jobs', 'plain');
  await fs.mkdir(job, { recursive: true });
  return { root, seen, driver, args: { featureDir: job, slug: 'plain', title: 'Plain', cwd: root, text: 'go' } };
}

test('driver: what sessionFor says goes into the session’s options, asked at each reply; null adds nothing', async () => {
  let now = { effort: 'low', agents: { 'feature-implementer': { description: 'x', prompt: 'y', effort: 'low' } } };
  const asked = [];
  const w = await driverWorld(async (run) => { asked.push(run.slug); return now; });
  assert.equal((await reply(w.driver, w.args)).status, 'done');
  assert.equal(w.seen[0].effort, 'low');
  assert.deepEqual(w.seen[0].agents, now.agents);
  now = { effort: 'high' };
  await reply(w.driver, w.args);
  assert.equal(w.seen[1].effort, 'high', 'a change applies from the next reply');
  assert.equal('agents' in w.seen[1], false);
  now = null;
  await reply(w.driver, w.args);
  assert.equal('effort' in w.seen[2], false);
  assert.equal('agents' in w.seen[2], false);
  assert.deepEqual(asked, ['plain', 'plain', 'plain']);
  const without = await driverWorld(undefined);
  await reply(without.driver, without.args);
  assert.equal('effort' in without.seen[0] || 'agents' in without.seen[0], false);
});

test('driver: a section keeps its own effort, whatever sessionFor says', async () => {
  const w = await driverWorld(async () => ({ effort: 'low' }));
  const done = new Promise((resolve) => w.driver.on('run', (r) => { if (r.status === 'done') resolve(r); }));
  await w.driver.startSection({ ...w.args, effort: 'xhigh', owned: { section: 'api', owns: ['app/**'], worktree: w.root, jobDir: w.args.featureDir } });
  await done;
  assert.equal(w.seen[0].effort, 'xhigh');
});

test('driver: when sessionFor fails, or the reply is stopped while it is asked, no session starts', async () => {
  const w = await driverWorld(async () => { throw new Error('No such folder.'); });
  const r = await reply(w.driver, w.args);
  assert.equal(r.status, 'error');
  assert.match(r.error, /No such folder\./);
  assert.equal(w.seen.length, 0);
  let go;
  const stopped = await driverWorld(async (run) => { await new Promise((r2) => { go = () => r2(); stopped.driver.stop(run.id).catch(() => {}); setTimeout(go, 50); }); return { effort: 'low' }; });
  assert.equal((await reply(stopped.driver, stopped.args)).status, 'stopped');
  assert.equal(stopped.seen.length, 0);
});

// ---------- The runner ----------

async function runnerWorld({ auto = true, options = { level: 2 }, settings = {}, agents = ['feature-implementer', 'feature-tester', 'feature-reviewer'], status = {} } = {}) {
  const root = await tmp('sb-effort-runner-');
  const dirs = Object.fromEntries(['claude', 'features', 'projects', 'agents', 'skills', 'state', 'repo'].map((n) => [n, path.join(root, n)]));
  for (const d of Object.values(dirs)) await fs.mkdir(d, { recursive: true });
  const git = (...a) => execFileSync('git', ['-C', dirs.repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  await fs.writeFile(path.join(dirs.repo, 'README.md'), 'hi\n');
  git('add', '.'); git('commit', '-q', '-m', 'base');
  for (const a of agents) await fs.writeFile(path.join(dirs.agents, `${a}.md`), agentFile(a));
  const dir = path.join(dirs.features, 'visit-audit');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'status.json'), JSON.stringify({ schema_version: 1, slug: 'visit-audit', title: 'Visit audit', stage: 'plan', stage_state: 'working', waiting_for: null, updated_at: '2026-10-01T10:00:00Z', ...status }));
  const writeOptions = (o) => fs.writeFile(path.join(dir, 'options.json'), JSON.stringify({ schema_version: 2, title: 'Visit audit', ...o }));
  await writeOptions(options);
  await fs.writeFile(path.join(dirs.state, 'sessions.json'), JSON.stringify({ [dir]: { sessionId: crypto.randomUUID(), cwd: dirs.repo, repoPath: dirs.repo, model: OPUS, ...(auto ? { auto: autoRecord(null, { on: auto === true, now: '2026-10-01T10:00:00Z' }) } : {}) } }));
  if (Object.keys(settings).length) await fs.writeFile(path.join(dirs.state, 'settings.json'), JSON.stringify({ workflow: settings }));
  const seen = [];
  let hooks = {};
  const runner = await createRunner({
    testHooks: (hooks = {}),
    host: '127.0.0.1', port: 1, token: 't', dashboardDir: DASH, claudeDir: dirs.claude, featuresDir: dirs.features, projectsDir: dirs.projects,
    agentsDir: dirs.agents, skillsDir: dirs.skills, stateDir: dirs.state, demo: true, claudePath: null,
    claudeSettingsFile: path.join(root, 'claude.json'), legacySettingsFile: null, planUsage: false, orbitStore: 'file',
    integrateDir: dirs.state, integrateRoot: path.join(DASH, '..'), siteLink: false, env: {},
    queryFn: stubQuery(seen), askApprover: async () => ({ ok: false, problem: 'not asked here', costUsd: 0 }),
  });
  hooks.driver.idleGraceMs = 30;
  const send = (extra = {}) => reply(hooks.driver, { featureDir: dir, slug: 'visit-audit', title: 'Visit audit', cwd: dirs.repo, text: 'go', ...extra });
  return { root, dirs, dir, seen, runner, hooks, writeOptions, send, stop: async () => { await new Promise((r) => setTimeout(r, 150)); runner.stop(); } };
}

test('an Auto job’s replies run at its effort, with the workers’ definitions at it; a change applies from the next reply', { timeout: 30_000 }, async () => {
  const w = await runnerWorld();
  try {
    assert.equal((await w.send()).status, 'done');
    assert.equal(w.seen[0].effort, 'medium', 'the default');
    assert.deepEqual(Object.keys(w.seen[0].agents), ['feature-implementer'], 'the tester and the reviewers keep their own');
    assert.equal(w.seen[0].agents['feature-implementer'].effort, 'medium');
    await w.writeOptions({ level: 2, effort: 'low' });
    await w.send();
    assert.equal(w.seen[1].effort, 'low');
    assert.equal(w.seen[1].agents['feature-implementer'].effort, 'low');
    await w.writeOptions({ level: 3 });
    await w.send();
    assert.equal(w.seen[2].effort, 'high', 'L3 runs at High');
    await w.writeOptions({ level: 3, effort: 'max' });
    await w.send();
    assert.equal(w.seen[3].effort, 'high', 'only Low, Medium and High count');
  } finally { await w.stop(); }
});

test('the Auto effort setting is what an Auto job without its own choice runs at', { timeout: 30_000 }, async () => {
  const w = await runnerWorld({ settings: { autoEffort: 'low' } });
  try {
    await w.send();
    assert.equal(w.seen[0].effort, 'low');
  } finally { await w.stop(); }
});

test('a job with Auto off gets neither, whatever its options say (options.json can’t switch it on)', { timeout: 30_000 }, async () => {
  for (const auto of [false, 'off']) {
    const w = await runnerWorld({ auto, options: { level: 3, effort: 'high', auto: true, auto_since: '2026-10-01T10:00:00Z' } });
    try {
      await w.send();
      assert.equal('effort' in w.seen[0], false);
      assert.equal('agents' in w.seen[0], false);
    } finally { await w.stop(); }
  }
});

test('a stack’s section gets neither, at its first reply or a later one', { timeout: 30_000 }, async () => {
  const w = await runnerWorld({ status: { stack: 'big-one', section: 'api' } });
  try {
    const parent = path.join(w.dirs.features, 'big-one');
    await fs.mkdir(parent, { recursive: true });
    await fs.writeFile(path.join(parent, 'stack.json'), JSON.stringify({ version: 1, parent: 'big-one', sections: [{ name: 'api', state: 'running', owns: [], worktree: w.dirs.repo }] }));
    await w.send();
    assert.equal('effort' in w.seen[0] || 'agents' in w.seen[0], false);
    await w.send({ kind: 'stack-section', effort: 'xhigh' });
    assert.equal(w.seen[1].effort, 'xhigh');
    assert.equal('agents' in w.seen[1], false);
  } finally { await w.stop(); }
});

test('no agent file Starbase can pass on: the effort alone, and Claude Code reads the crew itself', { timeout: 30_000 }, async () => {
  const w = await runnerWorld({ agents: [] });
  try {
    await w.send();
    assert.equal(w.seen[0].effort, 'medium');
    assert.equal('agents' in w.seen[0], false);
  } finally { await w.stop(); }
});

test('a job started in Auto with its own effort: the first reply runs at it, and options.json keeps it', { timeout: 30_000 }, async () => {
  const w = await runnerWorld();
  try {
    const { slug } = await w.hooks.startJob({ description: 'Tidy the visit notes', repoPath: w.dirs.repo, options: { level: 1, auto: true, effort: 'high' } });
    for (let i = 0; i < 100 && !w.seen.length; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(w.seen[0].effort, 'high');
    assert.equal(JSON.parse(await fs.readFile(path.join(w.dirs.features, slug, 'options.json'), 'utf8')).effort, 'high');
  } finally { await w.stop(); }
});
