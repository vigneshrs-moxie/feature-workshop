// The new UI's routes, wired up in server.js: /api/snapshot, "load older" thread pages
// (?before=<id>) and the v2 live stream. Starts the real dashboard in demo mode (a pretend
// Foreman, nothing real runs) on temp folders, so no real job, ~/.claude or the real state folder
// is touched and no Claude usage is spent.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startDashboard } from './helpers/dashboard.js';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');

let root, featuresDir, dashboard, base, port;
const output = [];

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port: p } = s.address();
  await new Promise((r) => s.close(r));
  return p;
}

async function writeJob(slug, status) {
  const dir = path.join(featuresDir, slug);
  await fs.mkdir(path.join(dir, 'briefs'), { recursive: true });
  await fs.writeFile(path.join(dir, 'status.json'), JSON.stringify({ schema_version: 1, slug, ...status }, null, 2));
  return dir;
}

before(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fw-server-v2-')));
  featuresDir = path.join(root, 'feature-work');
  const dirs = { projects: path.join(root, 'projects'), agents: path.join(root, 'agents'), skills: path.join(root, 'skills'), state: path.join(root, 'state'), home: path.join(root, 'home') };
  for (const d of [featuresDir, ...Object.values(dirs)]) await fs.mkdir(d, { recursive: true });
  // An installed /feature skill from before levels (its job-options.md has no Levels table).
  await fs.mkdir(path.join(dirs.skills, 'feature'), { recursive: true });
  await fs.writeFile(path.join(dirs.skills, 'feature', 'job-options.md'), '# Job options\n\n| Field | Meaning |\n|---|---|\n| `flow` | quick |\n');

  const waiting = await writeJob('widget-export', {
    title: 'Widget Export', route: 'small', stage: 'review', stage_state: 'waiting_for_you', waiting_for: 'answers',
    waiting_since: '2026-10-03T10:00:00Z', questions: [{ id: '1', text: 'Fix R-1 now?', options: [] }], updated_at: '2026-10-03T10:00:00Z',
  });
  const done = await writeJob('report-scheduler', { title: 'Report Scheduler', route: 'large', stage: 'pr3', stage_state: 'done', updated_at: '2026-10-01T10:00:00Z' });
  // A brief, its detail file and a reply that all try to sneak HTML in: the new UI inserts the
  // dashboard's rendered HTML as it is, so it must come out escaped.
  const sneaky = '# Hi\n\n<script>alert(1)</script> <img src=x onerror=alert(2)> [x](javascript:alert(3)) FR-001';
  await fs.writeFile(path.join(done, 'briefs', '1-spec.md'), sneaky);
  await fs.writeFile(path.join(done, 'briefs', '1-detail.md'), sneaky);
  // 70 messages already sent to widget-export: a newest page of 60, then 10 older ones.
  const lines = Array.from({ length: 70 }, (_, i) => JSON.stringify({
    at: new Date(Date.UTC(2026, 9, 3, 9, 0, i)).toISOString(), action: 'send', kind: 'message', featureDir: waiting, slug: 'widget-export', text: `message ${i}`,
  }));
  lines.push(JSON.stringify({ at: '2026-10-01T09:00:00Z', action: 'run-ended', status: 'done', featureDir: done, slug: 'report-scheduler', reply: sneaky }));
  await fs.writeFile(path.join(dirs.state, 'audit.jsonl'), lines.join('\n') + '\n');

  dashboard = await startDashboard({
    env: {
      HOME: dirs.home, STARBASE_DEMO: '1',
      STARBASE_FEATURES_DIR: featuresDir, STARBASE_PROJECTS_DIR: dirs.projects, STARBASE_AGENTS_DIR: dirs.agents,
      STARBASE_SKILLS_DIR: dirs.skills, STARBASE_STATE_DIR: dirs.state,
    },
    output,
  });
  ({ base, port } = dashboard);
});

after(async () => {
  await dashboard?.stop(); // exactly the dashboard this test started, and what it started
  // Windows can hold a just-made folder for a moment after everything that used it has ended (the
  // virus scanner reading the new .git), and the delete is refused (EBUSY, seen on CI after the
  // dashboard's whole tree had ended). fs.rm waits that out itself when asked.
  if (root) await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function getJson(p) {
  const res = await fetch(base + p);
  return { status: res.status, body: await res.json() };
}

test('server: /api/snapshot has meta, grouped jobs and where to carry on from', { timeout: 60_000 }, async () => {
  const { status, body } = await getJson('/api/snapshot');
  assert.equal(status, 200);
  assert.equal(body.v, 2);
  assert.ok(Number.isInteger(body.seq) && body.seq >= 0);
  assert.match(body.epoch, /^[0-9a-f]+$/);
  assert.equal(typeof body.meta.token, 'string');
  assert.ok(Array.isArray(body.meta.stages));
  const group = Object.fromEntries(body.jobs.map((j) => [j.slug, j.group]));
  assert.equal(group['widget-export'], 'needs-you');
  assert.equal(group['report-scheduler'], 'done');
  assert.deepEqual(body.jobs.map((j) => j.slug), ['widget-export', 'report-scheduler'], 'ordered by group');
  assert.equal(body.needsYou, 1);
  assert.deepEqual(body.permissions, []);
  assert.ok(body.usage && typeof body.usage === 'object');
});

test('server: a job page holds the newest 60 thread items, ?before= gives the older ones', { timeout: 60_000 }, async () => {
  const { body: job } = await getJson('/api/job/widget-export');
  assert.equal(job.thread.length, 60);
  assert.equal(job.threadMore, true);
  assert.equal(job.thread.at(-1).text, 'message 69');
  const { status, body: older } = await getJson(`/api/job/widget-export?before=${encodeURIComponent(job.thread[0].id)}`);
  assert.equal(status, 200);
  assert.equal(older.slug, 'widget-export');
  assert.deepEqual(older.thread.map((t) => t.text), Array.from({ length: 10 }, (_, i) => `message ${i}`));
  assert.equal(older.threadMore, false);
  const gone = await getJson('/api/job/widget-export?before=you:000000000000');
  assert.equal(gone.status, 404);
  assert.match(gone.body.error, /Reload the job/);
  assert.equal((await getJson('/api/job/no-such-job?before=x')).status, 404);
});

// The new UI inserts reply, brief and detail HTML from these routes without changing it
// (web/src/panes/Foreman/ServerHtml.tsx), so they must only ever send sanitised HTML.
test('server: thread and doc HTML come out sanitised', { timeout: 60_000 }, async () => {
  const unsafe = (html) => {
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /<img/i);
    assert.doesNotMatch(html, /href="javascript:/i);
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /<a class="id-link" href="#\/job\/report-scheduler\/id\/FR-001"/);
  };
  const { body: job } = await getJson('/api/job/report-scheduler');
  const reply = job.thread.find((t) => t.kind === 'reply');
  assert.ok(reply, 'the reply is in the thread');
  assert.equal(reply.reply, undefined, 'only the rendered HTML is sent');
  unsafe(reply.html);
  // The detail file reaches the page as a brief item of its own; the new UI folds it into brief 1.
  assert.deepEqual(job.thread.filter((t) => t.kind === 'brief').map((t) => t.id).sort(), ['brief:briefs/1-detail.md', 'brief:briefs/1-spec.md']);
  for (const file of ['briefs/1-spec.md', 'briefs/1-detail.md']) {
    const { status, body } = await getJson(`/api/job/report-scheduler/doc?file=${encodeURIComponent(file)}`);
    assert.equal(status, 200);
    unsafe(body.html);
  }
});

// Reads the v2 stream until `match` returns true for an event (or gives up after 5 seconds).
function waitForEvent(query, match, { onOpen = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const seen = [];
    const req = http.get(`${base}/api/events?v=2&${query}`, (res) => {
      assert.equal(res.headers['content-type'], 'text/event-stream');
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = frame.split('\n').find((l) => l.startsWith('data: '));
          if (!data) continue;
          const event = JSON.parse(data.slice(6));
          seen.push(event);
          if (match(event)) { clearTimeout(timer); req.destroy(); resolve({ event, seen }); }
        }
      });
      onOpen();
    });
    req.on('error', () => {});
    const timer = setTimeout(() => { req.destroy(); reject(new Error(`No matching event. Saw: ${JSON.stringify(seen)}`)); }, 5000);
  });
}

test('server: an audit line becomes a v2 thread event for that job', { timeout: 60_000 }, async () => {
  const { body: snap } = await getJson('/api/snapshot');
  const wait = waitForEvent(`since=${snap.seq}&epoch=${snap.epoch}`, (e) => e.type === 'thread' && e.job === 'widget-export', {
    onOpen: () => {
      fetch(`${base}/api/job/widget-export/reopen`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Starbase-Token': snap.meta.token }, body: '{}',
      }).then((r) => assert.equal(r.status, 200));
    },
  });
  const { event } = await wait;
  assert.equal(event.v, 2);
  assert.equal(event.job, 'widget-export');
  assert.equal(event.data.why, 'reopen');
  assert.ok(event.seq > snap.seq);
});

test('server: a stream from an earlier dashboard run is told to resync', { timeout: 60_000 }, async () => {
  const { event } = await waitForEvent('since=3&epoch=00000000', () => true);
  assert.equal(event.type, 'resync');
  assert.equal(event.data.reason, 'restarted');
});

test('server: meta says whether the installed skill knows levels, from STARBASE_SKILLS_DIR, and notices an update', { timeout: 60_000 }, async () => {
  const file = path.join(root, 'skills', 'feature', 'job-options.md');
  const { body: meta } = await getJson('/api/meta');
  assert.deepEqual(meta.skill, { installed: true, levels: false, locked: false, bugfix: false, path: file }); // locked: the final fix wave, item 8
  // The options editor's lists ride along: model choices by role, with names, and the notes cap.
  assert.deepEqual(meta.jobOptions.models.foreman, ['claude-opus-5-5', 'claude-fable-5-2', 'claude-haiku-5-5']);
  assert.ok(meta.jobOptions.models.crew.includes('claude-sonnet-5-5'));
  assert.ok(meta.jobOptions.models.choices.every((c) => c.id && c.label && c.note));
  assert.equal(meta.jobOptions.notesMax, 20000);
  const before = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, `${before}\n## Levels\n\n| Level | Stages |\n|---|---|\n| L0 Tweak | one build |\n`);
  assert.equal((await getJson('/api/meta')).body.skill.levels, true);
});

test('server: meta lists the levels; an L3 job starts an Opus Foreman and writes schema 2 options', { timeout: 60_000 }, async () => {
  const { body: snap } = await getJson('/api/snapshot');
  assert.deepEqual(snap.meta.levels.map((l) => l.label), ['L0 Tweak', 'L1 Small', 'L2 Standard', 'L3 Large']);
  assert.ok(snap.meta.levels.every((l) => l.hint && l.flow));

  const repo = path.join(root, 'level-repo');
  await fs.mkdir(repo);
  execFileSync('git', ['-C', repo, 'init', '-q'], { stdio: 'pipe' });
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Starbase-Token': snap.meta.token }, body: JSON.stringify(body) });

  const bad = await post('/api/jobs', { description: 'Add audit columns to visits', repoPath: repo, options: { level: 9 } });
  assert.equal(bad.status, 400, 'a level outside 0–3 is refused');

  // The pretend Foreman answers in demo mode; nothing real runs.
  const res = await post('/api/jobs', { description: 'Add audit columns to visits', repoPath: repo, options: { level: 3 } });
  assert.equal(res.status, 200);
  const { slug } = await res.json();
  const options = JSON.parse(await fs.readFile(path.join(featuresDir, slug, 'options.json'), 'utf8'));
  assert.equal(options.schema_version, 2);
  assert.equal(options.level, 3);
  assert.equal(options.flow, 'large', 'an old skill still reads a flow');
  const audit = (await fs.readFile(path.join(root, 'state', 'audit.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  const started = audit.find((a) => a.action === 'new-job' && a.slug === slug);
  assert.equal(started.model, 'claude-opus-5-5', 'L3 never starts a Fable Foreman');

  // Changing the options later: the level and review rounds up to 3 are kept.
  const saved = await post(`/api/job/${slug}/options`, { options: { level: 2, review_rounds: 3 } });
  assert.equal(saved.status, 200);
  const back = await saved.json();
  assert.equal(back.options.level, 2);
  assert.equal(back.options.flow, 'small');
  assert.equal(back.options.review_rounds, 3);
  assert.equal(back.summary[0], 'Level: L2 Standard (small flow).');
});

test('server: a job on Fable 5.2 throughout starts its Foreman on Fable, saves it, and its next message defaults to Fable', { timeout: 60_000 }, async () => {
  const { body: snap } = await getJson('/api/snapshot');
  const repo = path.join(root, 'fable-repo');
  await fs.mkdir(repo);
  execFileSync('git', ['-C', repo, 'init', '-q'], { stdio: 'pipe' });
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Starbase-Token': snap.meta.token }, body: JSON.stringify(body) });
  // Opus picked, but the whole job runs on Fable: the Foreman does too.
  const res = await post('/api/jobs', { description: 'Tidy the visit notes', repoPath: repo, model: 'claude-opus-5-5', options: { level: 1, all_fable: true } });
  assert.equal(res.status, 200);
  const { slug } = await res.json();
  const options = JSON.parse(await fs.readFile(path.join(featuresDir, slug, 'options.json'), 'utf8'));
  assert.equal(options.all_fable, true);
  assert.deepEqual(options.models, { foreman: 'claude-fable-5-2', build: 'claude-fable-5-2', checks: 'claude-fable-5-2' });
  const audit = (await fs.readFile(path.join(root, 'state', 'audit.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(audit.find((a) => a.action === 'new-job' && a.slug === slug).model, 'claude-fable-5-2');
  const job = await getJson(`/api/job/${slug}`);
  assert.equal(job.body.drive.model, 'claude-fable-5-2', 'the composer’s Foreman model starts on Fable');
  assert.ok(job.body.optionsSummary.some((l) => l.startsWith('Whole job on Fable 5.2:')));
});

test('POST /api/jobs/name answers with the name, slug and branch, reserves nothing, and falls back to the short title', { timeout: 60_000 }, async () => {
  const { body: snap } = await getJson('/api/snapshot');
  const repo = path.join(root, 'name-repo');
  await fs.mkdir(repo);
  execFileSync('git', ['-C', repo, 'init', '-q'], { stdio: 'pipe' });
  const post = (p, body, token = snap.meta.token) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Starbase-Token': token } : {}) }, body: JSON.stringify(body) });
  const ticket = { key: 'ORBIT-471', title: 'Can we have a filter here for active / inactive employees' };
  const short = 'orbit-471-filter-active-inactive-employees';
  const ask = { ticket, description: `ORBIT-471: ${ticket.title}`, kind: 'bug', repoPath: repo, avoid: ['status-filter'] };
  assert.equal((await post('/api/jobs/name', ask, null)).status, 403, 'token-checked like every POST');
  const before = await fs.readdir(featuresDir);
  // The demo asks no model: today's short title.
  const res = await post('/api/jobs/name', ask);
  assert.equal(res.status, 200);
  const named = await res.json();
  // A bug whose severity the form doesn't know: fix/ or hotfix/ is decided at the start.
  assert.deepEqual(named, { name: 'filter-active-inactive-employees', by: 'title', slug: short, branch: `fix/${short}`, laneOpen: true, hotfixBranch: `hotfix/${short}` });
  assert.deepEqual(await (await post('/api/jobs/name', { ...ask, severity: 'low' })).json(), { name: 'filter-active-inactive-employees', by: 'title', slug: short, branch: `fix/${short}` }, 'known: no question');
  assert.equal((await (await post('/api/jobs/name', { ...ask, severity: 'high' })).json()).branch, `hotfix/${short}`);
  assert.equal((await (await post('/api/jobs/name', { ...ask, lane: 'release' })).json()).laneOpen, undefined, 'chosen: no question');
  assert.equal((await (await post('/api/jobs/name', { ...ask, kind: 'feature' })).json()).laneOpen, undefined, 'a feature is never a hotfix');
  assert.deepEqual(await (await post('/api/jobs/name', ask)).json(), named, 'nothing was held: the same answer again');
  assert.deepEqual(await fs.readdir(featuresDir), before, 'nothing was written');
  assert.equal((await post('/api/jobs/name', { ...ask, avoid: ['a', 'b', 'c', 'd', 'e', 'f'] })).status, 400);
  assert.equal((await post('/api/jobs/name', { ...ask, avoid: ['a'.repeat(41)] })).status, 400);
  assert.equal((await post('/api/jobs/name', { ...ask, ticket: { key: 'nope' } })).status, 400);
  assert.equal((await post('/api/jobs/name', { ...ask, ticket: undefined })).status, 400);
  // POST /api/jobs carries name: a bad one is refused with the rule, his own names the folder and the branch.
  const bad = await post('/api/jobs', { ...ask, avoid: undefined, name: 'status filter', options: { level: 1 } });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'Use short words joined by hyphens, like employee-status-filter (up to five words, 40 characters).');
  assert.equal((await post('/api/jobs', { ...ask, avoid: undefined, name: 'x'.repeat(61), options: { level: 1 } })).status, 400, 'at most 60 characters');
  assert.deepEqual(await fs.readdir(featuresDir), before, 'nothing was created');
  const started = await post('/api/jobs', { ...ask, avoid: undefined, name: 'Status-Filter', options: { level: 1 } });
  assert.equal(started.status, 200);
  const { slug } = await started.json();
  assert.equal(slug, 'orbit-471-status-filter');
  assert.equal(JSON.parse(await fs.readFile(path.join(featuresDir, slug, 'options.json'), 'utf8')).branch, 'fix/orbit-471-status-filter');
  // No name: the laptop names it itself (the demo: today's short title), on the slug the form was shown.
  const plain = await post('/api/jobs', { ...ask, avoid: undefined, options: { level: 1 } });
  assert.equal((await plain.json()).slug, named.slug);
  assert.equal((await (await post('/api/jobs/name', ask)).json()).slug, `${short}-2`, 'taken now: the next one');
});

test('a blank name on POST /api/jobs is no name: the job starts and the laptop names it', { timeout: 60_000 }, async () => {
  const { body: snap } = await getJson('/api/snapshot');
  const repo = path.join(root, 'blank-name-repo');
  await fs.mkdir(repo);
  execFileSync('git', ['-C', repo, 'init', '-q'], { stdio: 'pipe' });
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Starbase-Token': snap.meta.token }, body: JSON.stringify(body) });
  const ticket = { key: 'ORBIT-481', title: 'Rating freezes on save' };
  const slugs = [];
  for (const name of ['', '   ']) {
    const res = await post('/api/jobs', { description: `ORBIT-481: ${ticket.title}`, ticket, repoPath: repo, name, options: { level: 1 } });
    assert.equal(res.status, 200, `${JSON.stringify(name)}: ${res.status}`);
    slugs.push((await res.json()).slug);
  }
  // The demo asks no model: today's short title.
  assert.deepEqual(slugs, ['orbit-481-rating-freezes-save', 'orbit-481-rating-freezes-save-2']);
  const audit = (await fs.readFile(path.join(root, 'state', 'audit.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(audit.filter((a) => a.action === 'name' && slugs.includes(a.slug)).map((a) => a.by), ['title', 'title']);
});
