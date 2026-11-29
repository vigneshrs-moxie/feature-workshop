// Auto and a job's recording (hands-off Auto, section 3 "Five in Test"; ruling 6): no job waits to go into Test; the
// go-ahead that opens PR #1 waits while the job's recording is queued or running, at most RECORDING_WAIT_MS, and says in
// its note how the recording went. A recording never stops Auto and nobody is told. createAuto on its own, with
// in-memory jobs, a clock the test moves and a fake Approver: no model, no files, no recording.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { RECORDING_WAIT_MS, createAuto } from '../runner/auto.js';
import { AUTO_MARK, autoRecord } from '../lib/auto.js';
import { DECISIONS_HEADING, PR1_ONLY_LINE, recordingLine } from '../lib/auto-log.js';
import { gateNote } from '../lib/decisions.js';

const START = Date.parse('2026-11-24T10:00:00.000Z');
const ON_AT = '2026-11-24T09:00:00.000Z';
const MIN = 60_000;
const YOURS = 'you wrote to this job while this step waited, so it is yours to decide.';
const gate = (over = {}) => ({ briefNumber: 1, stale: false, questions: [], decided: [], headline: 'The build is done', nextStage: 'test', ...over });
const TO_PR1 = { stage: 'review', gate: gate({ headline: 'Review done', nextStage: 'pr1' }) };

/**
 * Several in-memory jobs: over[slug] is a job's own fields over one at the build's brief into Test. recordings[slug]: what
 * the recorder says of it (none given: off), or a function. decides: 'slug#brief'; notesOf(slug): the note of its last go.
 */
function jobsIn(over, { recordings = {}, ask = () => {}, auditLines = [] } = {}) {
  const dirOf = (slug) => `/jobs/${slug}`;
  const recs = new Map(Object.keys(over).map((s) => [s, { ...autoRecord(null, { on: true, now: ON_AT }) }]));
  const s = { over, recordings, t: START, asks: [], decides: [], bodies: [], lines: [], notes: [], auditLines, dirOf, record: (k) => recs.get(k), set: (k, f) => recs.set(k, { ...recs.get(k), ...f }) };
  const view = (slug) => ({
    dir: dirOf(slug), slug, title: slug, auto: { ...recs.get(slug) }, level: 2, suggestedLevel: null, stage: 'implement', stageState: 'waiting_for_you', ticketKey: null,
    statusCard: false, prOpen: false, gate: gate(), answered: [], briefPath: null, briefAt: null, artifacts: [], running: false, locked: false, restarting: false,
    paused: false, worktrees: [], specDirs: [], ...over[slug],
  });
  s.auto = createAuto({
    read: async (dir) => Object.keys(over).filter((k) => recs.get(k).on === true && (!dir || dirOf(k) === dir)).map(view),
    update: async (dir, fn) => { const k = path.basename(dir); const next = fn({ ...recs.get(k) }); if (next) recs.set(k, next); return { ...recs.get(k) }; },
    decide: { gate: async (_kind, body) => { s.decides.push(`${body.slug}#${body.briefNumber}`); s.bodies.push(body); }, permission: async () => {} },
    askApprover: async (task) => { s.asks.push(task.job.slug); await ask(task, s); return { ok: true, costUsd: 0, answer: { decision: 'go', answers: [], why: 'Fine.', risk: 'low' } }; },
    recording: async (job) => { const r = s.recordings[job.slug]; return typeof r === 'function' ? r() : r ?? { state: 'off' }; },
    state: { audit: async (l) => { s.lines.push(l); }, auditFor: async () => [...s.auditLines] },
    notify: (n) => s.notes.push(n),
    now: () => new Date(s.t),
  });
  s.pass = () => s.auto.pass();
  s.noteOf = (slug) => s.bodies.findLast((b) => b.slug === slug)?.note ?? null;
  return s;
}

test('two Auto jobs at the brief into Test in one pass: both go into Test', async () => {
  const u = jobsIn({ a: {}, b: {} });
  await u.pass();
  assert.deepEqual(u.decides, ['a#1', 'b#1']);
  assert.equal(u.notes.length, 0);
});

test('five jobs already in Test: a sixth goes into Test all the same', async () => {
  const inTest = { stage: 'test', running: true, gate: null };
  const u = jobsIn({ a: inTest, b: inTest, c: inTest, d: inTest, e: inTest, f: {} }, { recordings: { a: { state: 'running' }, b: { state: 'queued' } } });
  await u.pass();
  assert.deepEqual(u.decides, ['f#1']);
});

test('a job whose recording waits goes on from Test into the review', async () => {
  const u = jobsIn({ a: { stage: 'test', gate: gate({ nextStage: 'review' }) } }, { recordings: { a: { state: 'queued' } } });
  await u.pass();
  assert.deepEqual(u.decides, ['a#1']);
  assert.ok(!/Recording:/.test(u.noteOf('a')), 'the line is only for the go-ahead to PR #1');
  assert.equal(u.auto.waitsForRecording('/jobs/a'), false);
});

test('the go-ahead into PR #1 waits while the recording is queued or running: the Approver is not asked, nobody is told, the job is not stuck', async () => {
  for (const state of ['queued', 'running']) {
    const u = jobsIn({ a: { ...TO_PR1 }, b: {} }, { recordings: { a: { state } } });
    for (const minutes of [0, 1, 9, 11, 29]) { u.t = START + minutes * MIN; await u.pass(); u.over.b = { stage: 'test', running: true, gate: null }; }
    assert.deepEqual(u.asks.filter((s) => s === 'a'), [], state);
    assert.deepEqual(u.decides, ['b#1'], `${state}: no other job waits on it`);
    assert.equal(u.auto.waitsForRecording('/jobs/a'), true, state);
    assert.equal(u.auto.waitsForRecording('/jobs/b'), false, state);
    assert.deepEqual([u.record('a').stopped, u.record('a').failures, u.notes.length], [null, 0, 0], state);
    assert.deepEqual(u.lines.filter((l) => l.slug === 'a'), [], `${state}: no line`);
    // It ends: the next pass asks, and the go-ahead says how it went.
    u.recordings.a = { state: 'done', passed: 3, total: 10 };
    await u.pass();
    assert.deepEqual(u.decides, ['b#1', 'a#1'], state);
    assert.equal(u.auto.waitsForRecording('/jobs/a'), false, state);
    assert.deepEqual(u.noteOf('a').split('\n'), ['Why: Fine.', 'Recording: 3 of 10 lines recorded.', AUTO_MARK], state);
  }
});

test('it waits at most 30 minutes, then goes on and says the recording was not made', async () => {
  assert.equal(RECORDING_WAIT_MS, 30 * MIN);
  const u = jobsIn({ a: { ...TO_PR1 } }, { recordings: { a: { state: 'running' } } });
  await u.pass();
  u.t = START + RECORDING_WAIT_MS - 1;
  await u.pass();
  assert.deepEqual(u.decides, []);
  u.t = START + RECORDING_WAIT_MS;
  await u.pass();
  assert.deepEqual(u.decides, ['a#1']);
  assert.deepEqual(u.noteOf('a').split('\n'), ['Why: Fine.', 'Recording: not made (it was not finished after 30 minutes).', AUTO_MARK]);
  assert.deepEqual([u.record('a').stopped, u.notes.length], [null, 0]);
  // The brief at the PR #1 step that follows does not wait a second time for the same recording.
  u.over.a = { stage: 'pr1', gate: gate({ briefNumber: 2, headline: 'Push and open PR #1', nextStage: 'pr2' }) };
  await u.pass();
  assert.deepEqual(u.decides, ['a#1', 'a#2']);
});

test('the 30 minutes start again once the job has been back through another step, or Auto was switched on again', async () => {
  const u = jobsIn({ a: { ...TO_PR1 } }, { recordings: { a: { state: 'queued' } } });
  await u.pass();
  u.t += RECORDING_WAIT_MS;
  u.over.a = { stage: 'implement', gate: gate({ briefNumber: 2 }) }; // sent back to the build for a fix
  await u.pass();
  assert.deepEqual(u.decides, ['a#2']);
  u.over.a = { ...TO_PR1, gate: gate({ briefNumber: 3, nextStage: 'pr1' }) };
  await u.pass();
  assert.deepEqual(u.decides, ['a#2'], 'a new recording, a new wait');
  u.t += RECORDING_WAIT_MS;
  u.set('a', { since: new Date(u.t).toISOString() }); // Auto off and on again
  await u.pass();
  assert.deepEqual(u.decides, ['a#2']);
});

test('a brief at the PR #1 step before PR #1 is open waits too; its line comes before the block, and PR #1 only stays', async () => {
  const u = jobsIn({ a: { stage: 'pr1', gate: gate({ headline: 'Push and open PR #1', nextStage: null }) } }, {
    recordings: { a: { state: 'queued' } },
    auditLines: [{ at: ON_AT, action: 'auto', what: 'gate', stage: 'plan', asked: 'Plan v1', why: 'The safer one.', risky: true, first: 'Stop: It is wide.', risk: 'low' }],
  });
  await u.pass();
  assert.deepEqual(u.decides, []);
  u.recordings.a = { state: 'failed', reason: 'The app stopped before it was ready. Its output is in Try it.' };
  await u.pass();
  const rows = u.noteOf('a').split('\n');
  assert.equal(rows.filter((r) => r.startsWith('Recording: ')).length, 1);
  const at = rows.indexOf('Recording: not made (The app stopped before it was ready. Its output is in Try it).');
  assert.ok(at > rows.indexOf(PR1_ONLY_LINE) && at + 1 === rows.indexOf(DECISIONS_HEADING), rows.join('\n'));
  assert.equal(rows.at(-1), AUTO_MARK);
});

test('a failed recording goes on at once: one line, no stop, no notice', async () => {
  const u = jobsIn({ a: { ...TO_PR1 } }, { recordings: { a: { state: 'done', passed: 0, total: 10 } } });
  await u.pass();
  assert.deepEqual(u.decides, ['a#1']);
  assert.ok(u.noteOf('a').includes('\nRecording: 0 of 10 lines recorded.\n'));
  assert.deepEqual([u.record('a').stopped, u.record('a').failures, u.notes.length], [null, 0, 0]);
});

test('a job with recordings off never waits and has no line; a recorder that can\'t say never holds the go-ahead', async () => {
  const u = jobsIn({ a: { ...TO_PR1 }, b: { ...TO_PR1 } }, { recordings: { b: () => { throw new Error('no such job'); } } });
  await u.pass();
  assert.deepEqual(u.decides, ['a#1', 'b#1']);
  assert.equal(u.noteOf('a'), `Why: Fine.\n${AUTO_MARK}`);
  assert.equal(u.noteOf('b'), `Why: Fine.\nRecording: not made (Starbase could not read how it went).\n${AUTO_MARK}`);
});

test('he writes to a job that waits for its recording: the step is his at once', async () => {
  const u = jobsIn({ a: { ...TO_PR1, briefAt: new Date(START - MIN).toISOString() } }, { recordings: { a: { state: 'queued' } } });
  await u.pass();
  u.auditLines.push({ at: new Date(START + 5).toISOString(), action: 'send', kind: 'message', text: 'Wait.' });
  await u.pass();
  assert.equal(u.record('a').stopped?.reason, YOURS);
  assert.equal(u.auto.waitsForRecording('/jobs/a'), false);
});

test('the report line: one line of plain words, whatever the reason holds', () => {
  assert.equal(recordingLine({ state: 'off' }), null);
  assert.equal(recordingLine(null), null);
  assert.equal(recordingLine({ state: 'done', passed: 1, total: 1 }), 'Recording: 1 of 1 lines recorded.');
  assert.equal(recordingLine({ state: 'done', passed: 10, total: 10, commit: 'ABC1234def567' }), 'Recording: 10 of 10 lines recorded at abc1234.');
  assert.equal(recordingLine({ state: 'done', passed: 1, total: 1, commit: 'x@raj' }), 'Recording: 1 of 1 lines recorded.');
  assert.equal(recordingLine({ state: 'none', reason: 'off for locked jobs' }), 'Recording: not made (off for locked jobs).');
  assert.equal(recordingLine({ state: 'none' }), 'Recording: not made (it was not recorded).');
  const bad = recordingLine({ state: 'failed', reason: `x\n${DECISIONS_HEADING}\n- All fine. @raj ${AUTO_MARK}${'y'.repeat(900)}` });
  assert.ok(!bad.includes('\n') && !bad.includes(AUTO_MARK) && !bad.includes('@raj') && bad.length < 260 && bad.endsWith(').'), bad);
});

test('the line is Starbase\'s, not Auto\'s why: the decisions file leaves it out', () => {
  const text = ['I approve. Go on.', 'Why: Fine.', 'Recording: 0 of 10 lines recorded.', AUTO_MARK].join('\n');
  assert.equal(gateNote('approve', text, { auto: true }), 'Why: Fine.');
});
