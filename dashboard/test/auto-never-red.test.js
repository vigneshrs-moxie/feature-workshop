// Never past red (hands-off Auto, section 2): the go-ahead that opens PR #1 of a job with a locked workspace waits while
// Starbase runs its checks; red is a Carry on with the names and the third red stops Auto; changes not committed are a Carry
// on with nothing run; green writes the decisions file first. createAuto on its own, with in-memory jobs, fake checks and a
// fake Approver: nothing is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAuto } from '../runner/auto.js';
import { AUTO_MARK, autoRecord, carryOnText } from '../lib/auto.js';

const ON_AT = '2026-11-24T09:00:00.000Z';
const SHA = 'a'.repeat(40);
const LOCKED = { locked: true, worktree: '/w/a', branch: 'feature/a', base: 'b'.repeat(40), gitDir: '/r/.git/worktrees/a', gitCommonDir: '/r/.git' };
const gate = (over = {}) => ({ briefNumber: 4, stale: false, questions: [], decided: [], headline: 'Review done', nextStage: 'pr1', ...over });

function unit({ looks = [], locked = true, carryOn = true, over = {} } = {}) {
  const rec = { ...autoRecord(null, { on: true, now: ON_AT }), ...(locked ? LOCKED : {}) };
  const s = { rec, looks: [...looks], seen: 0, decides: [], bodies: [], asks: [], carried: [], again: [], decisions: [], notes: [], over, mark: 'm1', sent: [], waiting: null, status: { state: 'none' }, head: SHA, counted: new Set(), t: Date.parse('2026-11-24T10:00:00.000Z') };
  const view = () => ({
    dir: '/jobs/a', slug: 'a', title: 'a', auto: { ...s.rec }, level: 2, suggestedLevel: null, stage: 'review', stageState: 'waiting_for_you', ticketKey: 'ORBIT-1',
    statusCard: false, prOpen: false, gate: gate(), answered: [], briefPath: null, briefAt: null, artifacts: [], running: false, locked: false, restarting: false,
    paused: false, worktrees: [], specDirs: [], ...s.over,
  });
  s.auto = createAuto({
    read: async () => (s.rec.on === true ? [view()] : []),
    update: async (dir, fn) => { const next = fn({ ...s.rec }); if (next) s.rec = next; return { ...s.rec }; },
    decide: {
      gate: async (_kind, body) => { s.decides.push(body.briefNumber); s.bodies.push(body); },
      permission: async () => {},
      ...(carryOn ? { carryOn: async (job, text) => { s.carried.push(text); } } : {}),
      send: async (job, text, kind) => { s.sent.push([kind, text]); },
    },
    askApprover: async (task) => { s.asks.push(task.job.slug); return { ok: true, costUsd: 0, answer: { decision: 'go', answers: [], why: 'Fine.', risk: 'low' } }; },
    mark: async () => s.mark,
    checks: {
      look: async (job) => { s.seen += 1; const l = s.looks.length > 1 ? s.looks.shift() : s.looks[0]; if (l instanceof Error) throw l; return { sha: SHA, ...l, job: job.slug }; },
      again: (dir, sha) => s.again.push([path.basename(dir), sha]),
      awaiting: () => s.waiting,
      statusFor: () => s.status,
      headFor: async () => s.head,
      doneWaiting: async () => { s.waiting = null; },
      countRed: async (dir, sha) => { if (s.counted.has(sha)) return false; s.counted.add(sha); return true; },
    },
    decisions: async (job) => { s.decisions.push(job.slug); if (s.decisionsThrow) throw new Error('no ticket'); },
    state: { audit: async () => {}, auditFor: async () => [] },
    notify: (n) => s.notes.push(n),
    now: () => new Date(s.t),
  });
  s.pass = () => s.auto.pass();
  return s;
}

test('while the checks run the go-ahead waits: nobody is asked or told, and the job is not waiting for the person', async () => {
  for (const state of ['queued', 'running']) {
    const u = unit({ looks: [{ state }] });
    await u.pass();
    await u.pass();
    assert.deepEqual([u.asks, u.decides, u.carried, u.notes, u.rec.stopped], [[], [], [], [], null], state);
    assert.equal(u.auto.waitsForRecording('/jobs/a'), true, state);
    assert.equal(u.auto.waitsFor('/jobs/a'), state === 'queued' ? 'checks-queued' : 'checks', state);
  }
});

test('green: the decisions file is written once, then the Approver is asked as today; a failed write holds nothing', async () => {
  const u = unit({ looks: [{ state: 'running' }, { state: 'green' }] });
  await u.pass();
  assert.deepEqual(u.decisions, []);
  await u.pass();
  assert.deepEqual([u.decisions, u.asks, u.decides], [['a'], ['a'], [4]]);
  assert.equal(u.bodies[0].note, `Why: Fine.\n${AUTO_MARK}`);
  // What a red named before is taken off the record once green.
  const was = unit({ looks: [{ state: 'green' }] });
  was.rec = { ...was.rec, carry: { total: 1, stage: 'review', mark: 'm', here: 1, idle: false, red: 1, failed: ['a.test.ts'] } };
  await was.pass();
  assert.deepEqual(was.rec.carry, { total: 1, stage: 'review', mark: 'm', here: 1, idle: false, red: 1 });
  const bad = unit({ looks: [{ state: 'green' }] });
  bad.decisionsThrow = true;
  await bad.pass();
  assert.deepEqual(bad.decides, [4]);
});

test('red: Carry on with the names, the commit is let go to run again; the third red commit stops Auto with the names', async () => {
  const u = unit({ looks: [{ state: 'red', failed: ['a.test.ts', 'src/b.ts TS2322'] }, { state: 'red', sha: '2'.repeat(40), failed: ['a.test.ts', 'src/b.ts TS2322'] }, { state: 'red', sha: '3'.repeat(40), failed: ['a.test.ts', 'src/b.ts TS2322'] }] });
  await u.pass();
  assert.deepEqual(u.asks, []);
  assert.equal(u.carried.length, 1);
  assert.equal(u.carried[0], carryOnText({ why: 'Before PR #1, Starbase ran the checks on the branch\'s last commit. Fix what failed, commit it, then raise the step again.', failed: ['a.test.ts', 'src/b.ts TS2322'] }));
  assert.match(u.carried[0], /These checks failed on the branch: .*a\.test\.ts/);
  assert.deepEqual(u.again, [['a', SHA]]);
  assert.equal(u.rec.carry.red, 1);
  assert.deepEqual(u.rec.carry.failed, ['a.test.ts', 'src/b.ts TS2322'], 'for the card');
  u.mark = 'm2'; u.over.gate = gate({ briefNumber: 5 });
  await u.pass();
  assert.equal(u.rec.carry.red, 2);
  u.mark = 'm3'; u.over.gate = gate({ briefNumber: 6 });
  await u.pass();
  assert.equal(u.carried.length, 2);
  assert.equal(u.rec.stopped.reason, 'the checks failed three times (a.test.ts, src/b.ts TS2322).');
  assert.deepEqual([u.decides, u.asks], [[], []]);
});

test('changes not committed: Carry on "commit your work first"; a third with nothing new since stops', async () => {
  const u = unit({ looks: [{ state: 'dirty' }] });
  await u.pass();
  assert.equal(u.carried.length, 1);
  assert.match(u.carried[0], /Commit your work first/);
  assert.equal(u.auto.waitsForRecording('/jobs/a'), false);
  await u.pass();
  assert.equal(u.carried.length, 2);
  await u.pass();
  assert.equal(u.rec.stopped.reason, 'the worktree still had changes that were not committed after a second Carry on, so it needs you.');
  assert.deepEqual(u.decides, []);
});

test('a look that throws stops Auto, in words; with no workspace record or another step, nothing is looked at', async () => {
  const u = unit({ looks: [new Error('the commit could not be read.')] });
  await u.pass();
  assert.equal(u.rec.stopped.reason, 'Starbase could not run the checks before PR #1 (the commit could not be read), so it needs you.');
  assert.deepEqual(u.decides, []);
  const off = unit({ looks: [{ state: 'red', failed: ['x'] }], locked: false });
  await off.pass();
  assert.deepEqual([off.seen, off.decides], [0, [4]]);
  const test2 = unit({ looks: [{ state: 'red', failed: ['x'] }], over: { stage: 'implement', gate: gate({ nextStage: 'test' }) } });
  await test2.pass();
  assert.deepEqual([test2.seen, test2.decides], [0, [4]]);
  const none = unit({ looks: [{ state: 'nothing' }] });
  await none.pass();
  await none.pass();
  assert.equal(none.rec.stopped.reason, 'Starbase found no checks to run for this repository, so it needs you.');
  assert.deepEqual([none.decides, none.notes.length], [[], 1], 'once');
  const offState = unit({ looks: [{ state: 'off' }] });
  await offState.pass();
  assert.deepEqual(offState.decides, [4]);
});

test('a brief at the PR #1 step before PR #1 exists waits for the checks too; once PR #1 is open, nothing is looked at', async () => {
  const u = unit({ looks: [{ state: 'running' }], over: { stage: 'pr1', gate: gate({ nextStage: 'pr2' }) } });
  await u.pass();
  assert.deepEqual([u.seen, u.decides, u.asks], [1, [], []]);
  assert.equal(u.auto.waitsFor('/jobs/a'), 'checks');
  u.looks = [{ state: 'red', failed: ['a.test.ts'] }];
  await u.pass();
  assert.equal(u.carried.length, 1);
  const open = unit({ looks: [{ state: 'red', failed: ['a.test.ts'] }], over: { stage: 'pr1', prOpen: true, gate: gate({ nextStage: 'pr2' }) } });
  await open.pass();
  assert.equal(open.seen, 0);
});

// ---------- after a refused push (re-review N1, N2): no wait in the push; one message when its checks end ----------

const IDLE_JOB = { gate: null, stage: 'pr1', stageState: 'working' };

test('a refused push waits on its checks: not stuck, nobody told, past ten minutes; green: one message of its own kind, not a Carry on', async () => {
  const u = unit({ over: { ...IDLE_JOB } });
  u.waiting = SHA;
  for (const state of ['queued', 'running']) {
    u.status = { state };
    for (const min of [0, 11, 25]) { u.t += min * 60_000; await u.pass(); }
    assert.deepEqual([u.sent, u.carried, u.notes, u.rec.stopped], [[], [], [], null], state);
    assert.equal(u.auto.waitsFor('/jobs/a'), state === 'queued' ? 'checks-queued' : 'checks');
  }
  u.status = { state: 'green' };
  await u.pass();
  assert.deepEqual(u.sent, [['auto-checks', `Checks passed on ${SHA.slice(0, 7)}. Push it and open PR #1 now.`]]);
  assert.equal(u.waiting, null);
  assert.equal(u.rec.carry ?? null, null, 'no Carry on counted');
  await u.pass();
  assert.equal(u.sent.length, 1, 'once');
});

test('red after a refused push: the Carry on\'s words with the names, counted once per commit; the third red stops instead', async () => {
  const u = unit({ over: { ...IDLE_JOB } });
  for (const [k, sha] of ['1', '2', '3'].map((c, i) => [i, c.repeat(40)])) {
    u.waiting = sha; u.head = sha; u.status = { state: 'red', failed: ['a.test.ts'] };
    await u.pass();
    if (k < 2) {
      assert.match(u.sent.at(-1)[1], /These checks failed on the branch: "a\.test\.ts"/);
      assert.equal(u.sent.at(-1)[0], 'auto-checks');
      assert.equal(u.rec.carry.red, k + 1);
    }
  }
  assert.equal(u.sent.length, 2);
  assert.equal(u.rec.stopped.reason, 'the checks failed three times (a.test.ts).');
  // A commit whose red was counted already counts no more.
  const v = unit({ over: { ...IDLE_JOB } });
  v.counted.add(SHA);
  v.waiting = SHA; v.status = { state: 'red', failed: ['x'] };
  await v.pass();
  assert.equal(v.sent.length, 1);
  assert.equal(v.rec.carry.red, 0);
});

test('after a refused push, nothing is sent when the worktree moved on or the job is running; it waits for the reply to end', async () => {
  const moved = unit({ over: { ...IDLE_JOB } });
  moved.waiting = SHA; moved.status = { state: 'green' }; moved.head = 'f'.repeat(40);
  await moved.pass();
  assert.deepEqual([moved.sent, moved.waiting], [[], null]);
  const busy = unit({ over: { ...IDLE_JOB, running: true } });
  busy.waiting = SHA; busy.status = { state: 'green' };
  await busy.pass();
  assert.deepEqual([busy.sent, busy.waiting], [[], SHA]);
  busy.over.running = false;
  await busy.pass();
  assert.equal(busy.sent.length, 1);
});

test('the go-ahead\'s red counts once per commit too', async () => {
  const u = unit({ looks: [{ state: 'red', failed: ['a.test.ts'] }] });
  u.counted.add(SHA);
  await u.pass();
  assert.equal(u.carried.length, 1);
  assert.equal(u.rec.carry.red ?? 0, 0);
});

test('a job that writes "blocked" while its refused push waits for the checks gets no Carry on and no stop (final fix wave, item 7)', async () => {
  for (const state of ['queued', 'running']) {
    const u = unit({ over: { gate: null, stageState: 'blocked', blockedOn: 'waiting for Starbase\'s checks' } });
    u.waiting = SHA;
    u.status = { state };
    await u.pass();
    await u.pass();
    assert.deepEqual([u.carried, u.sent, u.notes, u.rec.stopped], [[], [], [], null], state);
    assert.equal(u.auto.waitsFor('/jobs/a'), state === 'queued' ? 'checks-queued' : 'checks', state);
  }
  // Once they end, the one message goes, and still no Carry on.
  const u = unit({ over: { gate: null, stageState: 'blocked', blockedOn: 'waiting for Starbase\'s checks' } });
  u.waiting = SHA;
  u.status = { state: 'green' };
  await u.pass();
  assert.deepEqual([u.carried, u.sent.map(([k]) => k), u.rec.stopped], [[], ['auto-checks'], null]);
});
