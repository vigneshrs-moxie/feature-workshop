// Hand-off nudges through the real dashboard (lib/nudges.js, server.js): each card carries its
// `nudges`; POST /api/job/:slug/nudge/:id/dismiss remembers a dismissal for that job; …/yes sends
// the nudge's sentence to the job's Foreman as a message from the box would, audited. Starts the
// dashboard in demo mode (a pretend Foreman, nothing real runs) on temp folders: no real job,
// ~/.claude or the real state folder is touched and no Claude usage is spent.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startDashboard } from './helpers/dashboard.js';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');
const URL1 = 'https://github.com/example/acme-portal/pull/44';
const URL2 = 'https://github.com/example/acme-portal/pull/45';

let root, dashboard, base, token;
const output = [];

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

before(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fw-nudges-')));
  const featuresDir = path.join(root, 'feature-work');
  const repo = path.join(root, 'sample-repo');
  const dirs = { projects: path.join(root, 'projects'), agents: path.join(root, 'agents'), skills: path.join(root, 'skills'), state: path.join(root, 'state'), home: path.join(root, 'home') };
  for (const d of [featuresDir, repo, ...Object.values(dirs)]) await fs.mkdir(d, { recursive: true });
  // The repository's own profile names PR #2's reviewer (an invented one): the nudges ask for that review (lib/nudges.js).
  execFileSync('git', ['-C', repo, 'init', '-q'], { stdio: 'pipe' });
  await fs.writeFile(path.join(repo, 'starbase.md'), '---\nname: Sample\nprRoute:\n  - "PR #1: your fork\'s branch into the same-named org branch (you review and merge it)"\n  - "PR #2: the org branch into staging (Dana @dana-example reviews and merges it)"\n---\n');
  const job = async (slug, extra) => {
    await fs.mkdir(path.join(featuresDir, slug, 'briefs'), { recursive: true });
    await fs.writeFile(path.join(featuresDir, slug, 'status.json'), JSON.stringify({
      schema_version: 1, slug, title: `Job ${slug}`, route: 'small', stage_state: 'blocked', waiting_for: null,
      repo: { path: repo }, branch: `feature/${slug}`, updated_at: '2026-10-20T10:00:00Z', ...extra,
    }, null, 2));
  };
  // PR #1 open from the fork: "Self-review and merge PR #1" (a link). Before the default finish line.
  await job('pr1-job', { stage: 'pr1', prs: [{ number: 1, label: 'fork → org branch', url: URL1, state: 'open' }] });
  // PR #1 merged, PR #2 open: "Ask Dana for a review?" (the profile's route names her; yes asks the Foreman). Past the default line.
  const pr2 = { stage: 'pr2', prs: [{ number: 1, url: URL1, state: 'merged' }, { number: 2, url: URL2, state: 'open' }] };
  await job('pr2-job', pr2);
  await job('pr2-other', pr2);
  await job('plain-job', { stage: 'plan', stage_state: 'working' });
  // For the Busy test: two jobs whose records name the same Foreman session (sessions.json, which
  // the dashboard keeps), so a reply on one makes the driver refuse a start on the other.
  await job('pr2-busy', pr2);
  await job('pr2-busy-other', pr2);
  await fs.writeFile(path.join(dirs.state, 'sessions.json'), JSON.stringify({
    [path.join(featuresDir, 'pr2-busy')]: { sessionId: 'demo-shared-session' },
    [path.join(featuresDir, 'pr2-busy-other')]: { sessionId: 'demo-shared-session' },
  }));
  // For the error test: its folder is made read-only once the dashboard runs, so the reply fails.
  await job('pr2-error', pr2);

  dashboard = await startDashboard({
    env: {
      HOME: dirs.home, STARBASE_DEMO: '1',
      STARBASE_FEATURES_DIR: featuresDir, STARBASE_PROJECTS_DIR: dirs.projects, STARBASE_AGENTS_DIR: dirs.agents,
      STARBASE_SKILLS_DIR: dirs.skills, STARBASE_STATE_DIR: dirs.state,
    },
    output,
  });
  ({ base } = dashboard);
  token = (await (await fetch(`${base}/api/meta`)).json()).token;
});

after(async () => {
  await dashboard?.stop(); // exactly the dashboard this test started, and what it started
  if (root) await fs.rm(root, { recursive: true, force: true });
});

const post = async (p, body = {}, { auth = true } = {}) => {
  const res = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { 'X-Starbase-Token': token } : {}) }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const get = async (p) => (await fetch(base + p)).json();
const cardOf = async (slug) => (await get('/api/snapshot')).jobs.find((j) => j.slug === slug);

async function waitFor(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.\n${output.join('')}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('server: every card carries its nudges, after the finish line or not', { timeout: 60_000 }, async () => {
  const pr1 = await cardOf('pr1-job');
  // The link: the demo flow map's PR once it is read, the record's until then.
  assert.deepEqual(pr1.nudges.map((n) => [n.id, n.kind, /^https:\/\/github\.com\/.+\/pull\/\d+$/.test(n.link), n.action, n.afterLine]), [['pr1-merge', 'link', true, null, false]]);
  assert.equal(pr1.nudges[0].title, 'Self-review and merge PR #1 on GitHub');
  // PR #2's reviewer is read from the repository's profile once, in the background: until then no review is asked for.
  const pr2 = await waitFor(async () => { const c = await cardOf('pr2-job'); return c.nudges.length ? c : null; }, 'the profile\'s PR #2 reviewer');
  assert.deepEqual(pr2.nudges.map((n) => [n.id, n.kind, n.link, n.action, n.afterLine]), [['pr2-review', 'ask', null, { send: 'Please request Dana’s review on PR #2.' }, true]]);
  assert.equal(pr2.group, 'shipping', 'past the default finish line (PR #1 merged)');
  assert.deepEqual((await cardOf('plain-job')).nudges, []);
});

test('server: dismiss remembers the nudge for that job alone, and is audited', { timeout: 60_000 }, async () => {
  assert.equal((await post('/api/job/pr2-job/nudge/pr2-review/dismiss', {}, { auth: false })).status, 403, 'a write needs the page token');
  assert.equal((await post('/api/job/pr2-job/nudge/nonsense/dismiss')).status, 404);
  assert.equal((await post('/api/job/no-such-job/nudge/pr2-review/dismiss')).status, 404);
  const r = await post('/api/job/pr2-job/nudge/pr2-review/dismiss');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, dismissed: ['pr2-review'] });
  assert.deepEqual((await cardOf('pr2-job')).nudges, [], 'gone from the card');
  assert.equal((await cardOf('pr2-other')).nudges.length, 1, 'the other job keeps its own');
  const again = await post('/api/job/pr2-job/nudge/pr2-review/dismiss');
  assert.deepEqual(again.body.dismissed, ['pr2-review'], 'dismissing twice stores it once');
  const detail = await get('/api/job/pr2-job');
  assert.ok(detail.audit.some((e) => e.action === 'nudge-dismissed' && e.nudge === 'pr2-review'), JSON.stringify(detail.audit));
});

test('server: yes sends the nudge’s sentence to the Foreman as a message, audited like a gate reply', { timeout: 60_000 }, async () => {
  assert.equal((await post('/api/job/pr1-job/nudge/pr1-merge/yes')).status, 400, 'a link nudge has nothing to send');
  const stale = await post('/api/job/pr2-other/nudge/pr2-open/yes');
  assert.equal(stale.status, 409, 'PR #2 is already open: that nudge no longer applies');
  assert.equal(stale.body.code, 'stale-nudge');
  const r = await post('/api/job/pr2-other/nudge/pr2-review/yes');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.sent, true);
  assert.equal(r.body.text, 'Please request Dana’s review on PR #2.');
  assert.ok(r.body.run?.id);
  const detail = await waitFor(async () => { const d = await get('/api/job/pr2-other'); return d.thread.some((t) => t.kind === 'you') ? d : null; }, 'the message in the thread');
  const you = detail.thread.find((t) => t.kind === 'you');
  // A job with no Foreman session yet gets the /feature header first, as a message from the box does.
  assert.ok(you.text.endsWith('\n\nPlease request Dana’s review on PR #2.'), you.text);
  assert.equal(you.sendKind, 'nudge');
  const line = detail.audit.find((e) => e.action === 'nudge');
  assert.equal(line.nudge, 'pr2-review');
  assert.equal(line.runId, r.body.run.id);
  assert.ok(detail.audit.some((e) => e.action === 'send' && e.kind === 'nudge' && e.text === you.text), 'the send line, as a gate reply has one');
  // Sent is remembered: the PRs haven't moved yet (the Foreman has the work), but the nudge doesn't
  // come back, and a second yes sends nothing.
  assert.deepEqual((await cardOf('pr2-other')).nudges, [], 'gone from the card as soon as it is sent');
  const again = await post('/api/job/pr2-other/nudge/pr2-review/yes');
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'nudge-sent');
  const after = await get('/api/job/pr2-other');
  assert.equal(after.audit.filter((e) => e.action === 'nudge').length, 1, 'audited once');
  assert.equal(after.audit.filter((e) => e.action === 'send' && e.kind === 'nudge').length, 1, 'sent once');
  const sessions = JSON.parse(await fs.readFile(path.join(root, 'state', 'sessions.json'), 'utf8'));
  const record = Object.entries(sessions).find(([dir]) => dir.endsWith('pr2-other'))?.[1];
  assert.deepEqual(record?.sentNudges, ['pr2-review'], 'kept in the job’s session record, apart from the dismissed ones');
  assert.equal(record?.dismissedNudges, undefined);
});

const ACTIVE = ['starting', 'running', 'waiting_permission', 'stopping'];
const sentNudgesOf = async (slug) => {
  const sessions = JSON.parse(await fs.readFile(path.join(root, 'state', 'sessions.json'), 'utf8'));
  return Object.entries(sessions).find(([dir]) => path.basename(dir) === slug)?.[1]?.sentNudges ?? [];
};

test('server: yes marks the nudge sent only once its message has started: a Busy Foreman leaves it unsent (409, nothing audited, still on the card)', { timeout: 60_000 }, async () => {
  // pr2-busy and pr2-busy-other share a Foreman session (seeded above). A reply on the other job is
  // active in that session, which this job's drive state doesn't see (it looks at the job's own runs),
  // so the send plan passes and the driver refuses to start the run: Busy, as when a reply begins
  // between the check and the start.
  const started = await post('/api/job/pr2-busy-other/send', { text: 'go' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  try {
    const r = await post('/api/job/pr2-busy/nudge/pr2-review/yes');
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, /already working on a reply/);
    assert.deepEqual(await sentNudgesOf('pr2-busy'), [], 'not marked sent');
    assert.equal((await cardOf('pr2-busy')).nudges.length, 1, 'still on the card');
    const detail = await get('/api/job/pr2-busy');
    assert.ok(!detail.audit.some((e) => e.action === 'nudge'), 'nothing audited as sent');
    assert.ok(!detail.audit.some((e) => e.action === 'send'), 'no send line either');
  } finally {
    await post(`/api/runs/${started.body.run.id}/stop`);
  }
});

test('server: a nudge whose reply ends in error comes back: its id leaves sentNudges, the attempt stays in the audit', { timeout: 60_000 }, async () => {
  const dir = path.join(root, 'feature-work', 'pr2-error');
  // Nothing in the job's folder can be written, so the pretend Foreman's first write fails and the reply ends in error.
  await fs.chmod(path.join(dir, 'status.json'), 0o444);
  await fs.chmod(path.join(dir, 'briefs'), 0o555);
  await fs.chmod(dir, 0o555);
  try {
    const r = await post('/api/job/pr2-error/nudge/pr2-review/yes');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(await sentNudgesOf('pr2-error'), ['pr2-review'], 'marked sent once the reply started');
    assert.deepEqual((await cardOf('pr2-error')).nudges, [], 'gone from the card meanwhile');
    // Let the pretend Foreman through its questions; its write then fails.
    const ended = await waitFor(async () => {
      const { runs, permissions } = await get('/api/runs');
      for (const p of permissions.filter((x) => x.slug === 'pr2-error')) await post(`/api/permissions/${p.id}`, { decision: 'allow' });
      const run = runs.find((x) => x.id === r.body.run.id);
      return run && !ACTIVE.includes(run.status) ? run : null;
    }, 'the reply to end', 30000);
    assert.equal(ended.status, 'error', JSON.stringify(ended));
    await waitFor(async () => !(await sentNudgesOf('pr2-error')).includes('pr2-review'), 'the nudge to be unmarked');
    assert.equal((await cardOf('pr2-error')).nudges.length, 1, 'back on the card');
    const detail = await get('/api/job/pr2-error');
    assert.equal(detail.audit.filter((e) => e.action === 'nudge').length, 1, 'the attempt is on record');
  } finally {
    await fs.chmod(dir, 0o755);
    await fs.chmod(path.join(dir, 'briefs'), 0o755);
    await fs.chmod(path.join(dir, 'status.json'), 0o644);
  }
});
