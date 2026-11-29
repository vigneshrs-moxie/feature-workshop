// The Approver recovers (hands-off Auto, section 2, "The Approver fails twice"): a first failed answer is asked again at
// once on Opus with the larger budget, a second waits five minutes, and only a third stops Auto. createAuto on its own,
// with an in-memory job, a clock the test moves and a fake Approver: no model, no files, no real wait.
// Then the rest of section 2's table: blocked, nothing moving, a cut-off reply, "not now", a card error, the card counts, the limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuto } from '../runner/auto.js';
import { AUTO_CARDS_PER_REPLY, AUTO_MARK, AUTO_REFUSALS_PER_REPLY, CARRY_ON_KIND, CARRY_ON_LIMIT, OWN_SENDS, autoRecord, blockedWhy, carryOnText, carryOnWhy, decidedSinceCarryOn, hisWordsLast, pausedByYou } from '../lib/auto.js';
import { APPROVER_BUDGET_USD, APPROVER_RETRY_BUDGET_USD, APPROVER_RETRY_WAIT_MS } from '../lib/approver.js';
import { fixedStop } from '../lib/auto-rules.js';
import { FABLE, OPUS } from '../lib/options.js';
import { buildThread } from '../lib/thread.js';

const DIR = '/jobs/recover';
const START = Date.parse('2026-11-24T10:00:00.000Z');
const ON_AT = '2026-11-24T09:00:00.000Z';
const MIN = 60_000;
const WORDS = 'the Approver failed three times running (It ended with an error).';
const CARD_YOURS = 'You wrote to this job while a card waited, so the card is yours.';
const YOURS = 'you wrote to this job while this step waited, so it is yours to decide.';
const HIS_LAST = 'you wrote to this job after its last step, so it is yours to decide.';

const go = (over = {}) => ({ ok: true, costUsd: 0.1, answer: { decision: 'go', answers: [], why: 'Fine.', risk: 'low', ...over } });
const allow = (over = {}) => ({ ok: true, costUsd: 0.1, answer: { decision: 'allow', why: 'Fine.', risk: 'low', ...over } });
const no = (problem = 'It ended with an error.', costUsd = 0.1) => ({ ok: false, problem, costUsd });
/** The budget of each ask, in order. */
const budgets = (u) => u.asks.map((t) => t.budgetUsd ?? APPROVER_BUDGET_USD);
const close = (a, b) => Math.abs(a - b) < 1e-9;

/** A job with a plan gate at brief 1 and a clock: ask(task, n) is the Approver, job() may change what a read gives. */
function gateUnit({ ask = () => go(), job = () => ({}), record = {}, decide = () => {}, carry = null, resume = null, mark = undefined, recording = async () => ({ state: 'off' }) } = {}) {
  const s = { rec: { ...autoRecord(null, { on: true, now: ON_AT }), ...record }, t: START, asks: [], sent: [], lines: [], notes: [], audit: [], over: {} };
  const view = () => ({
    dir: DIR, slug: 'recover', title: 'Recover', auto: { ...s.rec }, level: 1, suggestedLevel: null, stage: 'plan', stageState: 'waiting_for_you', ticketKey: null, needsYou: false,
    statusCard: false, prOpen: false, gate: { briefNumber: 1, stale: false, questions: [], decided: [], headline: 'Plan v1', nextStage: 'implement' },
    answered: [], briefPath: null, briefAt: null, artifacts: [], running: false, locked: false, restarting: false, paused: false, worktrees: [], specDirs: [], ...job(s), ...s.over,
  });
  const make = () => createAuto({
    read: async (dir) => (s.rec.on !== true || (dir && dir !== DIR) ? [] : [view()]),
    update: async (_dir, fn) => { const next = fn({ ...s.rec }); if (next) s.rec = next; return { ...s.rec }; },
    decide: { gate: async (kind, body, opts) => { s.sent.push(body); return decide(s.sent.length, opts); }, permission: async () => {}, ...(carry ? { carryOn: async (j, text) => { s.tried = (s.tried ?? 0) + 1; carry(s, j); s.carried.push(text); s.audit.push({ action: 'send', by: 'auto', kind: CARRY_ON_KIND, text, at: new Date(s.t).toISOString() }); } } : {}), ...(resume ? { resume: async (j) => { s.tried = (s.tried ?? 0) + 1; resume(s, j); s.resumed.push(j.cutOffId); } } : {}) },
    ...(mark !== undefined ? { mark: async (j) => (typeof mark === 'function' ? mark(s, j) : s.at) } : {}),
    askApprover: async (task) => { s.asks.push(task); return ask(task, s.asks.length, s); },
    recording,
    state: { audit: async (l) => { s.lines.push(l); }, auditFor: async () => [...s.audit] },
    notify: (n) => s.notes.push(n),
    now: () => new Date(s.t),
  });
  Object.assign(s, { carried: [], resumed: [], at: 'sha1|plan@1|implement' });
  s.auto = make();
  s.restart = () => { s.auto = make(); }; // Starbase is started again: the record is all that is left
  s.pass = () => s.auto.pass();
  s.stops = () => s.lines.filter((l) => l.what === 'stop');
  return s;
}

// ---------- A step ----------

test('the values: a retry may cost $1.50, and the second one waits five minutes', () => {
  assert.equal(APPROVER_BUDGET_USD, 0.4);
  assert.equal(APPROVER_RETRY_BUDGET_USD, 1.5);
  assert.equal(APPROVER_RETRY_WAIT_MS, 300_000);
});

test('the limit is three: two failures are no stop, three are', () => {
  const job = (failures) => fixedStop({ kind: 'job', failures, problem: 'it timed out' });
  assert.equal(job(1), null);
  assert.equal(job(2), null);
  assert.deepEqual(job(3), { rule: 'approver', reason: 'the Approver failed three times running (it timed out).' });
  assert.equal(fixedStop({ kind: 'job', failures: 4 }).reason, 'the Approver failed three times running (no usable answer).');
});

const refusal = (code = 'busy', words = 'Busy now.') => Object.assign(new Error(words), { extra: { code } });

test('a step: the first failure is asked again at once, on Opus with $1.50, and told what was wrong; a good answer clears the count', async () => {
  const u = gateUnit({ ask: (_t, n) => (n === 1 ? no() : go()) });
  await u.pass();
  assert.deepEqual(u.asks.map((t) => t.model), [FABLE, OPUS]);
  assert.deepEqual(u.asks.map((t) => t.budgetUsd ?? APPROVER_BUDGET_USD), [APPROVER_BUDGET_USD, APPROVER_RETRY_BUDGET_USD]);
  assert.equal(u.asks[1].retry, 'It ended with an error.');
  assert.equal(u.sent.length, 1);
  assert.deepEqual([u.rec.failures, u.rec.retryAt ?? null, u.rec.problem, u.rec.stopped], [0, null, null, null]);
  assert.equal(u.lines.find((l) => l.what === 'gate').model, 'Opus 5.5', 'the line says who answered');
  assert.equal(u.notes.length, 0);
});

test('a step: the second failure stops nothing: retryAt is five minutes on, and no pass before it asks anybody', async () => {
  const u = gateUnit({ ask: () => no() });
  await u.pass();
  assert.equal(u.asks.length, 2);
  assert.equal(u.rec.stopped, null);
  assert.equal(u.rec.failures, 2);
  assert.equal(u.rec.retryAt, new Date(START + APPROVER_RETRY_WAIT_MS).toISOString());
  for (const at of [0, MIN, 4 * MIN, APPROVER_RETRY_WAIT_MS - 1]) { u.t = START + at; await u.pass(); }
  assert.equal(u.asks.length, 2, 'nobody is asked');
  assert.deepEqual([u.rec.stopped, u.stops().length, u.notes.length, u.sent.length], [null, 0, 0, 0]);
});

test('a step: at retryAt one more ask, on Opus with $1.50; a good answer goes and clears failures and retryAt', async () => {
  const u = gateUnit({ ask: (_t, n) => (n <= 2 ? no() : go()) });
  await u.pass();
  u.t = START + APPROVER_RETRY_WAIT_MS;
  await u.pass();
  assert.equal(u.asks.length, 3);
  assert.deepEqual([u.asks[2].model, u.asks[2].budgetUsd], [OPUS, APPROVER_RETRY_BUDGET_USD]);
  assert.equal(u.asks[2].retry, 'It ended with an error.', 'told what was wrong, across the wait');
  assert.equal(u.sent.length, 1);
  assert.deepEqual([u.rec.failures, u.rec.retryAt, u.rec.stopped, u.rec.lastBrief], [0, null, null, 1]);
  assert.ok(close(u.lines.find((l) => l.what === 'gate').costUsd, 0.3), 'every ask is paid for');
  assert.equal(u.notes.length, 0);
});

test('a step: the third failure stops Auto, once, with the problem', async () => {
  const u = gateUnit({ ask: () => no() });
  await u.pass();
  u.t = START + APPROVER_RETRY_WAIT_MS + MIN;
  await u.pass();
  await u.pass();
  assert.equal(u.asks.length, 3);
  assert.deepEqual([u.rec.stopped?.rule, u.rec.stopped?.reason], ['approver', WORDS]);
  assert.equal(u.stops().length, 1);
  assert.ok(close(u.stops()[0].costUsd, 0.3));
  assert.deepEqual(u.notes.map((n) => n.body), [`Auto stopped: ${WORDS}`]);
});

test('a step: the wait is on the record, so it holds after a restart of Starbase', async () => {
  const record = { failures: 2, problem: 'It ended with an error.', retryAt: new Date(START + APPROVER_RETRY_WAIT_MS).toISOString() };
  const u = gateUnit({ record });
  await u.pass();
  assert.equal(u.asks.length, 0);
  u.t += APPROVER_RETRY_WAIT_MS;
  await u.pass();
  assert.deepEqual(u.asks.map((t) => [t.model, t.budgetUsd]), [[OPUS, APPROVER_RETRY_BUDGET_USD]]);
  assert.equal(u.sent.length, 1);
});

test('a step: a run that timed out is charged the ceiling it was given', async () => {
  const u = gateUnit({ ask: () => no('It took longer than 5 minutes.', 0.01) });
  await u.pass();
  u.t += APPROVER_RETRY_WAIT_MS;
  await u.pass();
  assert.ok(close(u.stops()[0].costUsd, APPROVER_BUDGET_USD + 2 * APPROVER_RETRY_BUDGET_USD), String(u.stops()[0].costUsd));
});

test('a step: the wait is not the ten minutes of a job nothing moves, and no time is counted during it', async () => {
  const gone = { gate: null };
  // The gate goes stale during the wait: passes over the wait count no stuck time.
  const u = gateUnit({ ask: () => no() });
  u.t = START;
  await u.pass();
  u.over = gone;
  const end = START + APPROVER_RETRY_WAIT_MS;
  for (u.t = START + MIN; u.t < end; u.t += MIN) await u.pass();
  // Ten minutes counted from inside the wait would stop it here; counted from after the wait they have not passed.
  for (u.t = end; u.t < end + 9 * MIN; u.t += MIN) await u.pass();
  assert.equal(u.rec.stopped, null);
  for (; u.t <= end + 11 * MIN; u.t += MIN) await u.pass();
  assert.equal(u.rec.stopped?.rule, 'blocked', 'after the wait the ten minutes count as always');
});

test('a step: a retryAt further ahead than the wait (the clock was set back) counts as the wait from now, written down once', async () => {
  const u = gateUnit({ record: { failures: 2, retried: 1, retryAt: new Date(START + 60 * MIN).toISOString() } });
  await u.pass();
  assert.equal(u.rec.retryAt, new Date(START + APPROVER_RETRY_WAIT_MS).toISOString());
  u.t = START + 4 * MIN;
  await u.pass();
  assert.equal(u.rec.retryAt, new Date(START + APPROVER_RETRY_WAIT_MS).toISOString(), 'not moved on by each pass');
  assert.equal(u.asks.length, 0);
  u.t = START + APPROVER_RETRY_WAIT_MS;
  await u.pass();
  assert.equal(u.sent.length, 1, 'asked after five minutes, not an hour');
  // With no step to ask about, the ten minutes start when those five are over.
  const idle = gateUnit({ record: { failures: 2, retryAt: new Date(START + 60 * MIN).toISOString() }, job: () => ({ gate: null }) });
  for (idle.t = START; idle.t <= START + 14 * MIN; idle.t += MIN) await idle.pass();
  assert.equal(idle.rec.stopped, null);
  for (; idle.t <= START + 16 * MIN; idle.t += MIN) await idle.pass();
  assert.equal(idle.rec.stopped?.rule, 'blocked');
});

test('a step: the fixed stops, and what the person wrote, still count during the wait', async () => {
  const blocked = gateUnit({ ask: () => no() });
  await blocked.pass();
  blocked.over = { stageState: 'blocked' };
  blocked.t += MIN;
  await blocked.pass();
  assert.equal(blocked.rec.stopped?.rule, 'blocked');
  const wrote = gateUnit({ ask: () => no() });
  await wrote.pass();
  wrote.t += MIN;
  wrote.audit.push({ at: new Date(wrote.t).toISOString(), action: 'send', kind: 'message', text: 'Wait.' });
  await wrote.pass();
  assert.deepEqual([wrote.rec.stopped?.rule, wrote.rec.stopped?.reason, wrote.asks.length], ['blocked', YOURS, 2]);
});

test('a step: the person\'s own decision during the wait clears failures and retryAt; a message of his that decides nothing does not', async () => {
  const u = gateUnit({ ask: (_t, n) => (n <= 2 ? no() : go()) });
  await u.pass();
  u.t += MIN;
  // His Go on brief 1; the reply to it runs, then brief 2 waits: still inside the five minutes.
  u.audit.push({ at: new Date(u.t).toISOString(), action: 'send', kind: 'approve', gateBrief: 1, text: 'Go.' });
  u.over = { running: true, answered: [1] };
  await u.pass();
  assert.deepEqual([u.rec.failures, u.rec.retryAt, u.rec.problem], [0, null, null]);
  u.t += MIN;
  u.over = { answered: [1], briefAt: new Date(u.t).toISOString(), gate: { briefNumber: 2, stale: false, questions: [], decided: [], headline: 'Plan v2', nextStage: 'implement' } };
  await u.pass();
  assert.equal(u.asks.length, 3, 'the new step is asked about at once');
  assert.deepEqual([u.asks[2].model, u.asks[2].budgetUsd ?? APPROVER_BUDGET_USD], [FABLE, APPROVER_BUDGET_USD], 'as a first ask');
  assert.equal(u.asks[2].retry, undefined, 'nothing of the old step is told to it');
  const nudged = gateUnit({ ask: () => no() });
  await nudged.pass();
  nudged.t += MIN;
  nudged.audit.push({ at: new Date(nudged.t).toISOString(), action: 'send', kind: 'nudge', text: 'Please go on.' }, { at: new Date(nudged.t).toISOString(), action: 'send', kind: 'approve', gateBrief: 1, by: 'auto', text: 'x' });
  await nudged.pass();
  assert.equal(nudged.rec.failures, 2);
  assert.equal(typeof nudged.rec.retryAt, 'string');
});

test('clearing a stop, and switching Auto on again, clear failures and retryAt', async () => {
  const retryAt = new Date(START - MIN).toISOString();
  const u = gateUnit({ record: { failures: 3, problem: 'x', retryAt, stopped: { rule: 'approver', reason: WORDS, at: retryAt } } });
  u.audit.push({ at: new Date(START).toISOString(), action: 'send', kind: 'approve', gateBrief: 1, text: 'Go.' });
  await u.pass();
  assert.deepEqual([u.rec.stopped, u.rec.failures, u.rec.retryAt], [null, 0, null]);
  const again = autoRecord(autoRecord({ ...u.rec, failures: 2, retryAt }, { on: false }), { on: true });
  assert.deepEqual([again.failures, again.retryAt ?? null], [0, null]);
});

test('a step: the first answer of a second look survives the wait: only the safer question is asked again, and the dead end shows its words', async () => {
  const STOP = { decision: 'stop', answers: [], why: 'It deletes real data.', risk: 'high' };
  const u = gateUnit({ ask: (_t, n) => (n === 1 ? { ok: true, costUsd: 0.1, answer: STOP } : no()) });
  await u.pass();
  assert.deepEqual(u.asks.map((t) => [Boolean(t.safer), t.model]), [[false, FABLE], [true, FABLE], [true, OPUS]], 'a second look is no retry; its retry is');
  assert.equal(u.rec.failures, 2);
  u.t += APPROVER_RETRY_WAIT_MS;
  await u.pass();
  assert.equal(u.asks.length, 4);
  assert.deepEqual(u.asks[3].safer, STOP);
  assert.equal(u.rec.stopped?.rule, 'approver');
  assert.equal(u.stops()[0].why, 'Stop: It deletes real data.');
  // With an answer after the wait: sent as a risky call, with the first words.
  const ok = gateUnit({ ask: (_t, n) => (n === 1 ? { ok: true, costUsd: 0.1, answer: STOP } : n <= 3 ? no() : go()) });
  await ok.pass();
  ok.t += APPROVER_RETRY_WAIT_MS;
  await ok.pass();
  assert.equal(ok.sent.length, 1);
  const gate = ok.lines.find((l) => l.what === 'gate');
  assert.deepEqual([gate.risky, gate.first, ok.rec.risky], [true, 'Stop: It deletes real data.', 1]);
});

// The ceiling of one recovering step or card: $0.40 for each question's first ask, and at most two asks at $1.50.
const STOP_GATE = { ok: true, costUsd: 0.1, answer: { decision: 'stop', answers: [], why: 'It deletes real data.', risk: 'high' } };
const STOP_CARD = { ok: true, costUsd: 0.1, answer: { decision: 'stop', why: 'It looks unrelated.', risk: 'medium' } };
const late = () => no('It took longer than 5 minutes.', 0.01);

test('a step: at most two asks at $1.50 before a stop; a second look whose first ask was answered is an ordinary ask', async () => {
  // fail, retry says stop, its second look fails, wait, the second look again: each run charged its ceiling.
  const a = gateUnit({ ask: (_t, n) => (n === 2 ? STOP_GATE : late()) });
  await a.pass();
  assert.deepEqual(a.asks.map((t) => [Boolean(t.safer), t.model, t.budgetUsd ?? APPROVER_BUDGET_USD]), [[false, FABLE, 0.4], [false, OPUS, 1.5], [true, FABLE, 0.4]]);
  assert.deepEqual([a.rec.failures, a.rec.stopped], [2, null]);
  a.t += APPROVER_RETRY_WAIT_MS;
  await a.pass();
  assert.deepEqual(budgets(a), [0.4, 1.5, 0.4, 1.5]);
  assert.deepEqual([a.asks[3].safer, a.rec.stopped?.rule], [STOP_GATE.answer, 'approver']);
  assert.ok(close(a.stops()[0].costUsd, 0.4 + 0.1 + 0.4 + 1.5));
  // fail, fail, wait, the first answer is a stop: its second look is an ordinary ask.
  const b = gateUnit({ ask: (_t, n) => (n === 3 ? STOP_GATE : no()) });
  await b.pass();
  b.t += APPROVER_RETRY_WAIT_MS;
  await b.pass();
  assert.deepEqual(budgets(b), [0.4, 1.5, 1.5, 0.4]);
  assert.deepEqual([Boolean(b.asks[3].safer), b.asks[3].model, b.rec.stopped?.rule], [true, FABLE, 'approver']);
  // The same with a good second look: sent as a risky call, with the first words.
  const c = gateUnit({ ask: (_t, n) => (n === 3 ? STOP_GATE : n === 4 ? go() : no()) });
  await c.pass();
  c.t += APPROVER_RETRY_WAIT_MS;
  await c.pass();
  const line = c.lines.find((l) => l.what === 'gate');
  assert.deepEqual([c.sent.length, line.risky, line.first, line.model], [1, true, 'Stop: It deletes real data.', 'Fable 5.2']);
});

test('a step: a restart of Starbase adds no ask at $1.50, whenever it comes', async () => {
  // During the wait.
  const a = gateUnit({ ask: (_t, n) => (n === 2 || n === 4 ? STOP_GATE : no()) });
  await a.pass();
  a.restart();
  a.t += APPROVER_RETRY_WAIT_MS;
  await a.pass();
  assert.deepEqual(budgets(a), [0.4, 1.5, 0.4, 1.5, 0.4], 'asked afresh, its second look as an ordinary ask');
  assert.equal(a.rec.stopped?.rule, 'approver');
  // In the middle of the ask after the wait, which never came back: the next pass asks, with the ordinary budget.
  let hang = true;
  const b = gateUnit({ ask: (_t, n) => (n === 3 && hang ? new Promise(() => {}) : no()) });
  await b.pass();
  b.t += APPROVER_RETRY_WAIT_MS;
  b.pass();
  for (let i = 0; i < 100 && b.asks.length < 3; i++) await new Promise((r) => setTimeout(r, 5));
  hang = false;
  b.restart();
  await b.pass();
  assert.deepEqual(budgets(b), [0.4, 1.5, 1.5, 0.4]);
  assert.equal(b.rec.stopped?.rule, 'approver');
  // In the middle of the retry at once.
  hang = true;
  const c = gateUnit({ ask: (_t, n) => (n === 2 && hang ? new Promise(() => {}) : no()) });
  c.pass();
  for (let i = 0; i < 100 && c.asks.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  hang = false;
  c.restart();
  await c.pass();
  c.t += APPROVER_RETRY_WAIT_MS;
  await c.pass();
  assert.deepEqual(budgets(c), [0.4, 1.5, 0.4, 1.5]);
  assert.equal(c.rec.stopped?.rule, 'approver');
});

test('a step: once answered, the next step recovers from nothing', async () => {
  const u = gateUnit({ ask: (_t, n) => ([1, 3].includes(n) ? no() : go()) });
  await u.pass();
  assert.equal(u.rec.retried, 0);
  u.over = { answered: [1], gate: { briefNumber: 2, stale: false, questions: [], decided: [], headline: 'Plan v2', nextStage: 'implement' } };
  await u.pass();
  assert.deepEqual(budgets(u), [0.4, 1.5, 0.4, 1.5]);
  assert.equal(u.sent.length, 2);
});

test('a step: he writes while the ask after the wait thinks, about a kept first answer: nothing is sent and the step is his', async () => {
  const u = gateUnit({ ask: (_t, n, s) => {
    if (n === 1) return STOP_GATE;
    if (n <= 3) return no();
    s.audit.push({ at: new Date(Date.now() + 5).toISOString(), action: 'send', kind: 'message', text: 'Wait, keep the old data.' });
    return go();
  } });
  await u.pass();
  u.t += APPROVER_RETRY_WAIT_MS;
  await u.pass();
  assert.deepEqual([u.asks.length, u.asks[3].safer, u.sent.length], [4, STOP_GATE.answer, 0]);
  await u.pass();
  assert.deepEqual([u.asks.length, u.sent.length, u.rec.stopped?.reason], [4, 0, YOURS]);
});

test('a job that waits to ask again does not use up the wait for its recording, which then holds the go-ahead to PR #1', async () => {
  const PR1 = { briefNumber: 1, stale: false, questions: [], decided: [], headline: 'Review done', nextStage: 'pr1' };
  const made = [];
  let state = 'running';
  const u = gateUnit({ job: () => ({ stage: 'review', gate: PR1 }), record: { failures: 2, retryAt: new Date(START + APPROVER_RETRY_WAIT_MS).toISOString() }, recording: async () => { made.push(1); return { state, passed: 1, total: 1 }; } });
  await u.pass();
  assert.deepEqual([u.asks.length, made.length], [0, 0]);
  u.t += APPROVER_RETRY_WAIT_MS;
  await u.pass();
  assert.deepEqual([u.asks.length, u.auto.waitsForRecording(DIR)], [0, true]);
  state = 'done';
  await u.pass();
  assert.deepEqual([u.asks.length, u.sent.length, u.auto.waitsForRecording(DIR)], [1, 1, false]);
});

test('a step: a kept first answer is dropped when anybody wrote to the job during the wait, so the step is asked about afresh, once', async () => {
  const STOP = { decision: 'stop', answers: [], why: 'It deletes real data.', risk: 'high' };
  const u = gateUnit({ ask: (_t, n) => (n === 1 ? { ok: true, costUsd: 0.1, answer: STOP } : n <= 3 ? no() : go()) });
  await u.pass();
  // One of Starbase's own sends (the person's own would stop Auto): later than the first ask by the real clock.
  u.audit.push({ at: new Date(Date.now() + 5).toISOString(), action: 'send', kind: 'nudge', text: 'Go on.' });
  await new Promise((r) => setTimeout(r, 20));
  u.t += APPROVER_RETRY_WAIT_MS;
  await u.pass();
  assert.equal(u.asks.length, 4);
  assert.equal(u.asks[3].safer, undefined, 'asked afresh');
  assert.equal(u.asks[3].retry, undefined, 'with nothing said about the safer answers');
  assert.equal(u.sent.length, 1, 'its answer is not dropped for the old line');
});

test('what is not the Approver\'s counts to the same three: a throw, a refused send, and "not now" three times', async () => {
  const thrown = gateUnit({ ask: () => { throw new Error('the disk said no'); } });
  await thrown.pass();
  await thrown.pass();
  assert.deepEqual([thrown.rec.failures, thrown.rec.stopped], [2, null]);
  await thrown.pass();
  assert.deepEqual(budgets(thrown), [0.4, 0.4, 0.4]);
  assert.equal(thrown.rec.stopped?.reason, 'the Approver failed three times running (the disk said no).');
  const refused = gateUnit({ decide: () => { throw new Error('No such brief.'); } });
  await refused.pass();
  assert.equal(refused.sent.length, 3);
  assert.deepEqual(budgets(refused), [0.4, 0.4, 0.4], 'no question failed: no larger budget');
  assert.equal(refused.rec.stopped?.reason, 'the Approver failed three times running (No such brief).');
  assert.equal(refused.rec.retryAt ?? null, null, 'no wait for a failure that is not the Approver\'s');
});

test('"not now" at a step is tried for ten minutes, with one ask; then Auto stops with the words of today', async () => {
  const busy = gateUnit({ decide: () => { throw refusal(); } });
  for (const at of [0, 1, 2, 3, 4, 9.9]) { busy.t = START + at * MIN; await busy.pass(); }
  assert.deepEqual([busy.rec.stopped, busy.sent.length, busy.asks.length], [null, 6, 1], 'no third refusal stops it, and nobody is asked again');
  busy.t = START + 10 * MIN;
  await busy.pass();
  assert.deepEqual([busy.rec.stopped?.rule, busy.rec.stopped?.reason, busy.notes.length], ['approver', 'the Approver failed three times running (Busy now).', 1]);
  // A reply that ran in between: the ten minutes start again.
  const u = gateUnit({ decide: () => { throw refusal(); } });
  await u.pass();
  u.t = START + 9 * MIN; u.over = { running: true }; await u.pass();
  u.t = START + 11 * MIN; u.over = {}; await u.pass();
  assert.equal(u.rec.stopped, null);
  // It can be sent on a later pass: the same answer goes.
  const late = gateUnit({ decide: (n) => { if (n <= 5) throw refusal('limited'); } });
  for (let i = 0; i < 6; i++) { late.t = START + i * MIN; await late.pass(); }
  assert.deepEqual([late.asks.length, late.rec.lastBrief, late.rec.stopped], [1, 1, null]);
});

test('a retryAt that is not a time holds nothing up', async () => {
  const u = gateUnit({ record: { failures: 2, retryAt: 'soon' } });
  await u.pass();
  assert.equal(u.asks.length, 1);
  assert.equal(u.sent.length, 1);
});

// ---------- A card ----------

/** One card on an Auto job. wait(ms, s) stands in for the five minutes; the card waits until it is answered. */
function cardUnit({ ask = () => allow(), wait = async () => {}, record = {}, card: over = {}, cardCtx = async () => ({ worktrees: [DIR], featureDir: DIR, cwd: DIR }) } = {}) {
  const s = { rec: { ...autoRecord(null, { on: true, now: ON_AT }), ...record }, waits: true, restarting: false, stage: 'plan', cardCtx, asks: [], waited: [], askedBy: [], sent: [], lines: [], audit: [], notes: [], told: [] };
  const card = { id: 'c1', slug: 'recover', featureDir: DIR, title: 'Recover', kind: 'permission', toolName: 'WebFetch', input: { url: 'https://example.com/a', prompt: 'x' }, plain: { headline: 'Fetch' }, hardLine: null, ...over };
  s.card = card;
  s.auto = createAuto({
    read: async () => (s.rec.on === true ? [{ dir: DIR, slug: 'recover', title: 'Recover', auto: { ...s.rec }, level: 1, suggestedLevel: null, stage: s.stage, answered: [], worktrees: [], specDirs: [], artifacts: [], restarting: s.restarting, running: true }] : []),
    update: async (_dir, fn) => { const next = fn({ ...s.rec }); if (next) s.rec = next; s.onUpdate?.(); return { ...s.rec }; },
    decide: { gate: async () => {}, permission: async (_id, body) => { s.tries = (s.tries ?? 0) + 1; s.onSend?.(); s.sent.push(body); s.waits = false; } },
    askApprover: async (task) => { s.asks.push(task); return ask(task, s.asks.length, s); },
    pendingCard: (id) => (s.waits && id === (s.pendingId ?? card.id) ? { ...card, id } : null), cardCtx: (c) => s.cardCtx(c),
    state: { audit: async (l) => { s.lines.push(l); }, auditFor: async () => [...s.audit] },
    notify: (n) => s.notes.push(n),
    wait: async (ms) => { s.waited.push([ms, s.asks.length]); return wait(ms, s); },
  });
  s.run = () => s.auto.onPermission(card, { leftWaiting: (c) => s.told.push(c.id) });
  s.stops = () => s.lines.filter((l) => l.what === 'stop');
  return s;
}

test('a card: one failure is asked again at once on Opus with $1.50, with no wait', async () => {
  const u = cardUnit({ ask: (_t, n) => (n === 1 ? no() : allow()) });
  await u.run();
  assert.deepEqual(u.asks.map((t) => [t.model, t.budgetUsd ?? APPROVER_BUDGET_USD]), [[FABLE, APPROVER_BUDGET_USD], [OPUS, APPROVER_RETRY_BUDGET_USD]]);
  assert.deepEqual(u.waited, []);
  assert.equal(u.sent[0].decision, 'allow');
  assert.deepEqual([u.rec.failures, u.rec.retryAt ?? null, u.rec.stopped], [0, null, null]);
});

test('a card: two failures wait five minutes and ask once more on Opus; a good answer goes and clears the count', async () => {
  const u = cardUnit({ ask: (_t, n) => (n <= 2 ? no() : allow()) });
  await u.run();
  assert.deepEqual(u.waited, [[APPROVER_RETRY_WAIT_MS, 2]]);
  assert.deepEqual([u.asks[2].model, u.asks[2].budgetUsd, u.asks[2].retry], [OPUS, APPROVER_RETRY_BUDGET_USD, 'It ended with an error.']);
  assert.equal(u.sent.length, 1);
  assert.deepEqual([u.rec.failures, u.rec.stopped, u.notes.length], [0, null, 0]);
  assert.equal(u.rec.retryAt ?? null, null, 'retryAt is a gate\'s');
  assert.ok(close(u.lines.find((l) => l.what === 'permission').costUsd, 0.3));
});

test('a card: the third failure stops Auto on the card; a timed-out run is charged the ceiling it was given', async () => {
  const u = cardUnit({ ask: () => no('It took longer than 5 minutes.', 0.01) });
  await u.run();
  assert.equal(u.asks.length, 3);
  assert.equal(u.waited.length, 1);
  assert.deepEqual([u.rec.stopped?.rule, u.rec.stopped?.reason, u.rec.stopped?.cardId], ['approver', 'the Approver failed three times running (It took longer than 5 minutes).', 'c1']);
  assert.equal(u.stops().length, 1);
  assert.ok(close(u.stops()[0].costUsd, APPROVER_BUDGET_USD + 2 * APPROVER_RETRY_BUDGET_USD));
  assert.equal(u.notes.length, 1);
  assert.equal(u.sent.length, 0);
});

test('a card: failures left from before count to the three; no question of this card failed, so its first ask is an ordinary one', async () => {
  const one = cardUnit({ record: { failures: 1, problem: 'x' }, ask: (_t, n) => (n === 1 ? no() : allow()) });
  await one.run();
  assert.deepEqual([one.asks.map((t) => t.model), budgets(one), one.waited.length, one.sent.length], [[FABLE, OPUS], [0.4, 1.5], 1, 1]);
  const two = cardUnit({ record: { failures: 2, problem: 'x' }, ask: () => no() });
  await two.run();
  assert.deepEqual([budgets(two), two.waited.length, two.rec.stopped?.rule], [[0.4], 0, 'approver']);
});

test('a card: at most two asks at $1.50 before a stop; a second look whose first ask was answered is an ordinary ask', async () => {
  const a = cardUnit({ ask: (_t, n) => (n === 2 ? STOP_CARD : late()) });
  await a.run();
  assert.deepEqual(a.asks.map((t) => [Boolean(t.safer), t.model, t.budgetUsd ?? APPROVER_BUDGET_USD]), [[false, FABLE, 0.4], [false, OPUS, 1.5], [true, FABLE, 0.4], [true, OPUS, 1.5]]);
  assert.deepEqual([a.waited, a.rec.stopped?.rule], [[[APPROVER_RETRY_WAIT_MS, 3]], 'approver']);
  assert.ok(close(a.stops()[0].costUsd, 0.4 + 0.1 + 0.4 + 1.5));
  const b = cardUnit({ ask: (_t, n) => (n === 3 ? STOP_CARD : no()) });
  await b.run();
  assert.deepEqual([budgets(b), Boolean(b.asks[3].safer), b.rec.stopped?.rule], [[0.4, 1.5, 1.5, 0.4], true, 'approver']);
});

test('a card: failures counted on it are cleared when he answers it, or when its reply is cut off; what was counted before stays', async () => {
  // Answered (or its reply ended) during the wait: cleared at once, and the next card starts from nothing.
  const u = cardUnit({ ask: () => no(), wait: async (_ms, s) => { s.waits = false; } });
  await u.run();
  assert.deepEqual([u.asks.length, u.rec.failures, u.rec.problem, u.rec.retried, u.rec.stopped], [2, 0, null, 0, null]);
  // While the Approver thinks, after one failure.
  const think = cardUnit({ ask: (_t, n, s) => { if (n === 2) s.waits = false; return no(); } });
  await think.run();
  assert.deepEqual([think.asks.length, think.rec.failures, think.rec.retried], [2, 0, 0]);
  assert.ok(close(think.rec.spent, 0.2), 'its cost is kept');
  // A failure from before the card (a step's) stays counted.
  const before = cardUnit({ record: { failures: 1, problem: 'x', retried: 1 }, ask: () => no(), wait: async (_ms, s) => { s.waits = false; } });
  await before.run();
  assert.deepEqual([before.rec.failures, before.rec.retried], [1, 1]);
  // Starbase itself went down during the wait: the record still holds them, for a card that is gone. The next card, or the
  // next pass with no reply running, clears them first.
  const left = { failures: 2, problem: 'It ended with an error.', retried: 1, cardFailures: { id: 'old', count: 2, retried: 0 } };
  const next = cardUnit({ record: left, ask: (_t, n) => (n === 1 ? no() : allow()) });
  await next.run();
  assert.deepEqual([budgets(next), next.waited.length, next.sent.length, next.rec.failures], [[0.4, 1.5], 0, 1, 0]);
  const step = gateUnit({ record: left, ask: (_t, n) => (n === 1 ? no() : go()) });
  step.over = { running: true };
  await step.pass();
  assert.equal(step.rec.failures, 2, 'a reply is running: its card may still wait');
  step.over = {};
  await step.pass();
  assert.deepEqual([budgets(step), step.sent.length, step.rec.failures, step.rec.stopped], [[0.4, 1.5], 1, 0, null]);
  // A stop on the card keeps its count until he answers it (the stop's own rule).
  const stopped = cardUnit({ ask: () => no() });
  await stopped.run();
  assert.equal(stopped.rec.failures, 3);
});

test('a card: after the wait its call is judged again, by the folders and rules as they are then, and the Approver gets those facts', async () => {
  const branches = (names) => async () => ({ worktrees: [DIR], featureDir: DIR, cwd: DIR, branches: names });
  // The facts and the job are the new ones.
  const u = cardUnit({ ask: (_t, n) => (n <= 2 ? no() : allow()), cardCtx: branches(['feature/a']), wait: async (_ms, s) => { s.cardCtx = branches(['feature/b']); s.stage = 'review'; } });
  await u.run();
  assert.deepEqual(u.asks.map((t) => [t.facts.branches[0], t.stage]), [['feature/a', 'plan'], ['feature/a', 'plan'], ['feature/b', 'review']]);
  assert.equal(u.lines.find((l) => l.what === 'permission').stage, 'review');
  // A context that cannot be read any more: refused on the card, never asked about.
  const gone = cardUnit({ ask: () => no(), wait: async (_ms, s) => { s.cardCtx = async () => null; } });
  await gone.run();
  assert.deepEqual([gone.asks.length, gone.sent.map((x) => x.decision), gone.lines.filter((l) => l.what === 'refuse').length], [2, ['deny'], 1]);
  // A call the rules now refuse: the worktree it writes in is no longer the job's.
  const write = { toolName: 'Edit', input: { file_path: '/jobs/recover/tree/a.js', old_string: 'a', new_string: 'b' }, plain: { headline: 'Edit a.js' } };
  const outside = cardUnit({ card: write, ask: () => no(), wait: async (_ms, s) => { s.cardCtx = async () => ({ worktrees: ['/elsewhere'], featureDir: '/elsewhere', cwd: '/elsewhere' }); } });
  await outside.run();
  assert.deepEqual([outside.asks.length, outside.sent.map((x) => x.decision), outside.lines.find((l) => l.what === 'refuse')?.rule], [2, ['deny'], 'outside']);
  // A hook's stop that came meanwhile stays a stop.
  const hook = cardUnit({ ask: () => no(), wait: async (_ms, s) => { s.card.hookStop = { rule: 'blocked', reason: 'Stopped by the hook.' }; } });
  await hook.run();
  assert.deepEqual([hook.asks.length, hook.sent.length, hook.rec.stopped?.reason], [2, 0, 'Stopped by the hook.']);
});

test('a card: during the wait it goes away, he writes, Auto goes off or stops, or the job restarts: nothing more is asked or sent', async () => {
  const rows = [
    ['answered or gone', (s) => { s.waits = false; }, null, 0],
    ['he steers', (s) => { s.audit.push({ at: new Date(Date.now() + 1000).toISOString(), action: 'steer', text: 'No.' }); }, CARD_YOURS, 0],
    ['he sends a message', (s) => { s.audit.push({ at: new Date(Date.now() + 1000).toISOString(), action: 'send', kind: 'message', text: 'No.' }); }, CARD_YOURS, 0],
    ['Auto is switched off', (s) => { s.rec = { ...s.rec, on: false }; }, null, 0],
    ['Auto is stopped elsewhere', (s) => { s.rec = { ...s.rec, stopped: { rule: 'blocked', reason: 'x', at: ON_AT } }; }, 'x', 1],
    ['the job restarts', (s) => { s.restarting = true; }, null, 0],
  ];
  for (const [what, act, reason, told] of rows) {
    const u = cardUnit({ ask: () => no(), wait: async (_ms, s) => { act(s); } });
    await u.run();
    assert.equal(u.asks.length, 2, `${what}: not asked again`);
    assert.equal(u.sent.length, 0, `${what}: nothing sent`);
    assert.equal(u.rec.stopped?.reason ?? null, reason, what);
    assert.equal(u.told.length, told, `${what}: told as any job's card`);
    assert.ok(close(u.rec.spent ?? 0, reason === CARD_YOURS ? 0 : 0.2) , `${what}: the money is kept (${u.rec.spent})`);
  }
});

test('a card: one that goes away during the wait lets the job\'s next card be taken up at once', async () => {
  let gone;
  const u = cardUnit({ ask: (_t, n) => (n <= 2 ? no() : allow()), wait: () => new Promise((r) => { gone = r; }) });
  const first = u.run();
  for (let i = 0; i < 200 && !gone; i++) await new Promise((r) => setTimeout(r, 5));
  u.waits = false;
  u.auto.cardGone('c1');
  await first; // never ends if it waits for the five minutes
  assert.deepEqual([u.asks.length, u.sent.length, u.rec.stopped], [2, 0, null]);
  assert.equal(u.auto.handlingCard('c1'), false);
});

test('a card: one that goes away while the second failure is written is not waited for', async () => {
  const u = cardUnit({ ask: () => no(), wait: () => new Promise(() => {}) });
  let n = 0;
  u.onUpdate = () => { if (++n === 2) { u.waits = false; u.auto.cardGone('c1'); } };
  await u.run(); // never ends if it waits: nothing will say the card has gone again
  assert.deepEqual([u.asks.length, u.waited.length, u.rec.failures, u.rec.stopped], [2, 0, 0, null]);
});

test('a card: the first answer of a second look is kept across the wait', async () => {
  const STOP = { decision: 'stop', why: 'It looks unrelated.', risk: 'medium' };
  const u = cardUnit({ ask: (_t, n) => (n === 1 ? { ok: true, costUsd: 0.1, answer: STOP } : no()) });
  await u.run();
  assert.deepEqual(u.asks.map((t) => [Boolean(t.safer), t.model]), [[false, FABLE], [true, FABLE], [true, OPUS], [true, OPUS]]);
  assert.equal(u.waited.length, 1);
  assert.equal(u.stops()[0].why, 'Stop: It looks unrelated.');
});

test('the wait createAuto uses when none is given is a real timer that does not hold the process', async () => {
  // The default is only reached with a third ask, five minutes on: here the card goes away first, so the test ends.
  const s = { rec: { ...autoRecord(null, { on: true, now: ON_AT }) }, waits: true, asks: 0 };
  const card = { id: 'c2', slug: 'recover', featureDir: DIR, kind: 'permission', toolName: 'WebFetch', input: { url: 'https://example.com/a', prompt: 'x' }, plain: { headline: 'Fetch' }, hardLine: null };
  const auto = createAuto({
    read: async () => [{ dir: DIR, slug: 'recover', title: 'R', auto: { ...s.rec }, level: 1, suggestedLevel: null, stage: 'plan', answered: [], worktrees: [], specDirs: [], artifacts: [] }],
    update: async (_dir, fn) => { const next = fn({ ...s.rec }); if (next) s.rec = next; return { ...s.rec }; },
    decide: { gate: async () => {}, permission: async () => {} }, askApprover: async () => { s.asks++; return no(); },
    pendingCard: () => (s.waits ? { ...card } : null), cardCtx: async () => ({ worktrees: [DIR], featureDir: DIR, cwd: DIR }),
    state: { audit: async () => {}, auditFor: async () => [] },
  });
  const mine = auto.onPermission(card);
  for (let i = 0; i < 200 && s.rec.failures !== 2; i++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([s.asks, s.rec.failures, s.rec.stopped], [2, 2, null], 'it waits');
  s.waits = false;
  auto.cardGone('c2');
  await mine;
  assert.equal(s.asks, 2);
});

// ---------- Carry on (section 2) ----------

const HEAD = 'Carry on. This is Starbase, not the person: it approves nothing and answers nothing.';
const TAIL = "Try again, or go on without what was refused and say what you left out in your next brief. If it can't be done without the person, report blocked again with the question.";
const BLOCKED_STOP = "the Foreman says it can't do the ticket as written.";
const IDLE = 'nothing is running on this job and no step waits, so it needs you.';
const CUT_OFF = 'Starbase stopped while this job was working, so it needs you: press Resume.';
const SIX = 'Auto has carried this job on six times, so it needs you.';
const QUESTIONS = [{ id: 'q1', text: 'Which office?', recommendation: 'a', options: [{ id: 'a', label: 'Phoenix' }] }];
const gateWith = (over = {}) => ({ briefNumber: 1, stale: false, questions: [], decided: [], headline: 'Blocked', nextStage: 'test', ...over });
const answered = () => go({ answers: [{ id: 'q1', choice: 'a', other: null, reason: 'It is the recommendation.' }] });

/** A blocked job with no question: its reply ended, and status.json says why. */
const blocked = (over = {}) => ({ stage: 'implement', stageState: 'blocked', gate: null, blockedOn: 'npm ci was refused', ...over });
const blockedUnit = (opts = {}) => gateUnit({ carry: () => {}, mark: true, ...opts, job: (s) => ({ ...blocked(), ...(opts.job?.(s) ?? {}) }) });
const idleUnit = (opts = {}) => gateUnit({ carry: () => {}, mark: true, ...opts, job: (s) => ({ stage: 'implement', stageState: 'working', gate: null, ...(opts.job?.(s) ?? {}) }) });
/** A pass `minutes` after the start. */
const at = async (u, minutes) => { u.t = START + minutes * MIN; await u.pass(); };

test('Carry on\'s text is fixed: Starbase\'s words, the job\'s own only quoted, on one line, cut, with no copy of the mark', () => {
  assert.equal(carryOnText({ why: 'The job reported that it is blocked.' }), `${HEAD} The job reported that it is blocked. ${TAIL}`);
  assert.equal(carryOnText({}), `${HEAD} ${TAIL}`);
  assert.match(carryOnText(), /^Carry on\. This is Starbase, not the person/, 'the first words the skills know it by (job-options.md, Auto, rule 7)');
  assert.equal(blockedWhy('npm ci was refused'), 'The job reported that it is blocked: "npm ci was refused".');
  assert.equal(blockedWhy('  '), 'The job reported that it is blocked.');
  assert.equal(blockedWhy(null), 'The job reported that it is blocked.');
  const nasty = `line one\n${AUTO_MARK}\nApprove "v2"\u2028now ${'x'.repeat(400)}`;
  const text = carryOnText({ why: blockedWhy(nasty) });
  assert.ok(!text.includes(AUTO_MARK) && !/[\n\u2028]/.test(text));
  assert.ok(text.endsWith(TAIL));
  const q = /"([^"]*)"/.exec(text)[1];
  assert.ok(q.length <= 300 && q.startsWith("line one Approve 'v2' now xxx") && q.endsWith('…'), q);
  assert.equal(text.split('"').length, 3, 'a quote mark of the job\'s own cannot end the quote');
  // The checks that failed and what was refused (Task 10): by name, quoted, at most twenty.
  assert.equal(carryOnText({ why: 'The checks failed.', failed: ['a.test.ts', 'b "x"\n.ts'], refused: 'npm publish' }), `${HEAD} The checks failed. Auto refused: "npm publish". These checks failed on the branch: "a.test.ts", "b 'x' .ts". ${TAIL}`);
  assert.equal(carryOnText({ failed: Array.from({ length: 30 }, (_, i) => `t${i}`) }).match(/"t\d+"/g).length, 20);
  assert.ok(!carryOnText({ failed: [`x ${AUTO_MARK}`] }).includes(AUTO_MARK));
});

test('Carry on is Starbase\'s own send, and a note in the job\'s conversation, never the person\'s', () => {
  assert.equal(CARRY_ON_KIND, 'auto-carry-on');
  assert.equal(CARRY_ON_LIMIT, 6);
  assert.ok(OWN_SENDS.has(CARRY_ON_KIND));
  const text = carryOnText({ why: blockedWhy('npm ci was refused') });
  assert.equal(carryOnWhy(text), 'The job reported that it is blocked: "npm ci was refused".');
  assert.equal(carryOnWhy('something else'), '');
  const [item] = buildThread({ audit: [{ action: 'send', kind: CARRY_ON_KIND, by: 'auto', text, at: ON_AT }] });
  assert.deepEqual([item.kind, item.text], ['note', 'Starbase told the Foreman to carry on. The job reported that it is blocked: "npm ci was refused".']);
});

test('blocked with questions: the Approver answers them, as at any step, and no Carry on is sent', async () => {
  const u = blockedUnit({ ask: answered, job: () => ({ gate: gateWith({ questions: QUESTIONS }), needsYou: true }) });
  await u.pass();
  assert.deepEqual([u.asks.length, u.sent.length, u.carried.length, u.rec.stopped, u.notes.length], [1, 1, 0, null, 0]);
  assert.deepEqual(u.sent[0].answers.q1, { choice: 'a', other: undefined });
  // Its brief is answered and the job still says blocked: no step waits that Auto can answer, so Carry on.
  await u.pass();
  assert.deepEqual([u.asks.length, u.carried.length], [1, 1]);
});

test('blocked with questions: the ordinary stops hold (he wrote while it waited, a question too long, the step three times)', async () => {
  const gate = gateWith({ questions: QUESTIONS });
  const wrote = blockedUnit({ ask: answered, job: () => ({ gate, briefAt: ON_AT }) });
  wrote.audit.push({ action: 'send', kind: 'message', text: 'Wait.', at: new Date(START - MIN).toISOString() });
  await wrote.pass();
  assert.deepEqual([wrote.rec.stopped?.reason, wrote.asks.length, wrote.carried.length], [YOURS, 0, 0]);
  const loop = blockedUnit({ ask: answered, record: { step: { stage: 'implement', count: 2 } }, job: () => ({ gate }) });
  await loop.pass();
  assert.deepEqual([loop.rec.stopped?.rule, loop.asks.length, loop.carried.length], ['loop', 0, 0]);
  const long = blockedUnit({ ask: answered, job: () => ({ gate: gateWith({ questions: [{ ...QUESTIONS[0], text: 'x'.repeat(20_000) }] }) }) });
  await long.pass();
  assert.match(long.rec.stopped?.reason ?? '', /too long for the Approver to read/);
});

test('blocked with no question: Carry on at once, by Starbase, with the job\'s own reason; one audit line, no notice, no Approver', async () => {
  for (const gate of [null, gateWith(), gateWith({ stale: true }), gateWith({ briefNumber: null })]) {
    const u = blockedUnit({ job: () => ({ gate }) });
    await u.pass();
    assert.deepEqual(u.carried, [`${HEAD} The job reported that it is blocked: "npm ci was refused". ${TAIL}`]);
    assert.deepEqual([u.rec.stopped, u.notes.length, u.asks.length, u.sent.length], [null, 0, 0, 0]);
    assert.deepEqual(u.rec.carry, { total: 1, stage: 'implement', mark: u.at, here: 1, idle: false });
    assert.deepEqual(u.lines.map((l) => [l.action, l.what, l.why, l.stage]), [['auto', 'carry-on', 'The job reported that it is blocked: "npm ci was refused".', 'implement']]);
  }
  const silent = blockedUnit({ job: () => ({ blockedOn: null }) });
  await silent.pass();
  assert.deepEqual(silent.carried, [`${HEAD} The job reported that it is blocked. ${TAIL}`]);
});

test('blocked with questions in a gate Auto can\'t act on (stale, no brief number): a stop, never Carry on over them', async () => {
  for (const gate of [gateWith({ stale: true, questions: QUESTIONS }), gateWith({ briefNumber: null, questions: QUESTIONS })]) {
    const u = blockedUnit({ job: () => ({ gate }) });
    await u.pass();
    assert.deepEqual([u.carried.length, u.rec.stopped?.rule], [0, 'blocked']);
  }
});

test('blocked: the second at one stage with nothing new stops Auto, with today\'s words and what it was blocked on', async () => {
  const u = blockedUnit();
  await u.pass();
  await u.pass();
  assert.equal(u.carried.length, 1);
  assert.deepEqual([u.rec.stopped?.rule, u.rec.stopped?.reason], ['blocked', `${BLOCKED_STOP} It was blocked on: "npm ci was refused".`]);
  assert.deepEqual(u.notes.map((n) => n.body), [`Auto stopped: ${BLOCKED_STOP} It was blocked on: "npm ci was refused".`]);
  for (const none of [null, '  ', AUTO_MARK]) {
    const silent = blockedUnit({ job: () => ({ blockedOn: none }) });
    await silent.pass(); await silent.pass();
    assert.equal(silent.rec.stopped?.reason, BLOCKED_STOP, 'no reason given: today\'s words alone');
  }
});

test('blocked: a new commit, a new or changed artifact, or a new stage between them starts over; a mark that can\'t be read does not', async () => {
  for (const next of ['sha2|plan@1|implement', 'sha1|plan@2|implement', 'sha1|plan@1,tests@1|implement']) {
    const u = blockedUnit();
    await u.pass();
    u.at = next;
    await u.pass();
    assert.deepEqual([u.carried.length, u.rec.stopped, u.rec.carry.total, u.rec.carry.here, u.rec.carry.mark], [2, null, 2, 1, next]);
    await u.pass();
    assert.equal(u.rec.stopped?.rule, 'blocked', 'and the next with nothing new stops');
  }
  const stage = blockedUnit();
  await stage.pass();
  stage.over = { stage: 'test' };
  await stage.pass();
  assert.deepEqual([stage.carried.length, stage.rec.carry.stage, stage.rec.carry.here], [2, 'test', 1]);
  for (const bad of [() => null, () => { throw new Error('git is not there'); }]) {
    const u = blockedUnit({ mark: bad });
    await u.pass(); await u.pass();
    assert.deepEqual([u.carried.length, u.rec.stopped?.rule], [1, 'blocked']);
  }
  // Read the first time and not the second.
  const half = blockedUnit({ mark: (s) => (s.carried.length ? null : 'sha1||x') });
  await half.pass(); await half.pass();
  assert.deepEqual([half.carried.length, half.rec.stopped?.rule], [1, 'blocked']);
});

test('six in one job: the seventh need is a stop, whatever is new', async () => {
  const u = blockedUnit({ mark: (s) => `sha${s.carried.length}|x|implement` });
  for (let i = 0; i < 6; i++) await u.pass();
  assert.deepEqual([u.carried.length, u.rec.stopped, u.rec.carry.total], [6, null, 6]);
  await u.pass();
  assert.deepEqual([u.carried.length, u.rec.stopped?.rule, u.rec.stopped?.reason], [6, 'loop', SIX]);
  assert.deepEqual(u.notes.map((n) => n.body), [`Auto stopped: ${SIX}`]);
  // The same for a job nothing moves.
  const idle = idleUnit({ record: { carry: { total: 6, stage: 'plan', mark: 'x', here: 1, idle: false } } });
  await at(idle, 0); await at(idle, 11);
  assert.deepEqual([idle.carried.length, idle.rec.stopped?.reason], [0, SIX]);
});

test('Carry on is counted afresh only once he decides a gate, or Auto is switched on: not after a message of his, whatever cleared the stop', async () => {
  const u = blockedUnit();
  await u.pass();
  u.audit.push({ action: 'send', kind: 'changes', gateBrief: 1, text: 'Use the other table.', at: new Date(START).toISOString() });
  await u.pass();
  assert.deepEqual([u.carried.length, u.rec.stopped, u.rec.carry.total, u.rec.carry.here], [2, null, 1, 1]);
  await u.pass();
  assert.equal(u.rec.stopped?.rule, 'blocked', 'what he decided before the last one counts once');
  // Starbase's own sends, Auto's, and his answer to a card are no decision of his.
  for (const line of [{ action: 'send', kind: 'status-fix' }, { action: 'send', kind: 'resume' }, { action: 'send', kind: 'approve', by: 'auto', gateBrief: 1 }, { action: 'permission', decision: 'allow' }]) {
    const w = blockedUnit();
    await w.pass();
    w.audit.push({ ...line, at: new Date(START).toISOString() });
    await w.pass();
    assert.deepEqual([w.carried.length, w.rec.stopped?.reason.startsWith(BLOCKED_STOP)], [1, true], JSON.stringify(line));
  }
  assert.equal(decidedSinceCarryOn([{ action: 'send', kind: 'approve' }]), false, 'none was sent');
  // A stop cleared by his decision: carry is null. Cleared by a message (a cut-off's): the six go on.
  const carry = { total: 4, stage: 'plan', mark: 'x', here: 1, idle: false };
  for (const [line, stopped, kept] of [[{ kind: 'approve', gateBrief: 1 }, { rule: 'blocked', reason: 'x' }, null], [{ kind: 'message' }, { rule: 'blocked', reason: CUT_OFF }, carry]]) {
    const c = gateUnit({ record: { carry, stopped: { ...stopped, at: new Date(START).toISOString() } } });
    c.over = { running: true };
    c.audit.push({ action: 'send', ...line, at: new Date(START + MIN).toISOString() });
    await c.pass();
    assert.deepEqual([c.rec.stopped, c.rec.carry], [null, kept]);
  }
  assert.equal(autoRecord({ on: false, ran: true, carry: { total: 6 }, resumed: 'r1' }, { on: true }).carry ?? null, null);
});

test('his own words last (after the last gate or Carry on): a job that then says blocked, or that nothing moves, is his, with no Carry on', async () => {
  const gateGo = { action: 'send', kind: 'approve', by: 'auto', gateBrief: 1, at: ON_AT };
  for (const his of [{ action: 'send', kind: 'message' }, { action: 'steer' }]) {
    for (const after of [[], [{ action: 'send', kind: 'status-fix' }], [{ action: 'send', kind: 'resume-after-restart', by: 'auto' }]]) {
      for (const make of [blockedUnit, idleUnit]) {
        const u = make();
        u.audit.push(gateGo, { ...his, text: 'Hold off until I have checked.', at: ON_AT }, ...after);
        await at(u, 0); await at(u, 11);
        // Its own sentence (final fix wave, item 11): no step waited.
        assert.deepEqual([u.carried.length, u.rec.stopped?.reason, u.notes.length], [0, HIS_LAST, 1], JSON.stringify([his, after]));
      }
    }
  }
  // His next message clears it; Starbase's own sends and Auto's do not.
  for (const [next, clears] of [[{ action: 'send', kind: 'message', text: 'Go on.' }, true], [{ action: 'steer', text: 'Go on.' }, true], [{ action: 'send', kind: 'status-fix' }, false], [{ action: 'send', kind: 'message', by: 'auto' }, false]]) {
    const u = blockedUnit();
    u.audit.push(gateGo, { action: 'send', kind: 'message', text: 'Hold off.', at: ON_AT });
    await at(u, 0);
    assert.equal(u.rec.stopped?.reason, HIS_LAST);
    u.audit.push({ ...next, at: new Date(u.t + MIN).toISOString() });
    await at(u, 2);
    assert.equal(u.rec.stopped === null, clears, JSON.stringify(next));
  }
  const msg = { action: 'send', kind: 'message', at: ON_AT };
  assert.equal(hisWordsLast([]), false);
  assert.equal(hisWordsLast([{ action: 'send', kind: 'feature' }]), false, 'the request that started the job');
  assert.equal(hisWordsLast([msg, gateGo]), false, 'a gate answered since');
  assert.equal(hisWordsLast([msg, { action: 'send', kind: 'changes', gateBrief: 1 }]), false, 'his own decision is the gate\'s');
  assert.equal(hisWordsLast([msg, { action: 'send', kind: CARRY_ON_KIND, by: 'auto' }]), false);
  assert.equal(hisWordsLast([msg, { action: 'auto', what: 'on' }]), false, 'Auto switched on since');
  assert.equal(hisWordsLast([{ action: 'auto', what: 'on' }, msg]), true);
});

test('Carry on never goes out: no one to send it, paused or stopped by him, his message waiting, or past PR #1: Auto stops as before', async () => {
  const rows = [[{ carry: null }, {}], [{}, { pausedByYou: true }], [{}, { waitingHeld: true }], [{}, { stage: 'pr2' }]];
  for (const [opts, over] of rows) {
    const u = blockedUnit({ ...opts, job: () => over });
    await u.pass();
    assert.deepEqual([u.carried.length, u.rec.stopped?.rule], [0, 'blocked'], JSON.stringify(over));
    assert.ok(u.rec.stopped.reason.startsWith(BLOCKED_STOP));
    const idle = idleUnit({ ...opts, job: () => over });
    await at(idle, 0); await at(idle, 11);
    assert.deepEqual([idle.carried.length, idle.rec.stopped?.reason], [0, IDLE], JSON.stringify(over));
  }
});

test('Carry on never goes out, and nothing stops: running, locked elsewhere, limited, restarting; off, stopped, set aside or PR #1 open', async () => {
  for (const over of [{ running: true }, { locked: true }, { paused: true }, { restarting: true }]) {
    const u = blockedUnit({ job: () => over });
    await at(u, 0); await at(u, 30);
    assert.deepEqual([u.carried.length, u.rec.stopped], [0, null], JSON.stringify(over));
  }
  for (const record of [{ on: false }, { on: false, tooBig: { at: ON_AT, reason: 'Big.' } }]) {
    const u = blockedUnit({ record });
    await u.pass();
    assert.equal(u.carried.length, 0);
  }
  const open = blockedUnit({ job: () => ({ prOpen: true }) });
  await open.pass();
  assert.deepEqual([open.carried.length, open.rec.on], [0, false], 'finished');
  // It changed between the pass's look and the send: looked at again.
  for (const then of [{ running: true }, { locked: true }, { paused: true }, { restarting: true }, { prOpen: true }, { stageState: 'working' }, { gate: gateWith({ questions: QUESTIONS }) }, { cutOff: true }, { resuming: true, pausedByYou: true }]) {
    let reads = 0;
    const u = blockedUnit({ job: () => (++reads > 1 ? then : {}) });
    await u.pass();
    assert.deepEqual([u.carried.length, u.rec.stopped, u.rec.carry ?? null], [0, null, null], JSON.stringify(then));
  }
  // Switched off, or stopped, at the moment of sending (the runner's last check): not counted, nothing told.
  const gone = blockedUnit({ carry: () => { throw refusal('auto-gone'); } });
  for (let i = 0; i < 30; i += 5) await at(gone, i);
  assert.deepEqual([gone.rec.stopped, gone.rec.carry, gone.notes.length], [null, null, 0]);
});

test('blocked at a step that is his (he wrote while it waited), or on a ticket too big for Auto: those rules first', async () => {
  const u = blockedUnit({ job: () => ({ gate: gateWith(), briefAt: ON_AT }) });
  u.audit.push({ action: 'send', kind: 'message', text: 'Hm.', at: new Date(START - MIN).toISOString() });
  await u.pass();
  assert.deepEqual([u.carried.length, u.rec.stopped?.reason], [0, YOURS]);
  const big = blockedUnit({ job: () => ({ gate: gateWith(), stackSuggested: 'It has four parts.' }) });
  await big.pass();
  assert.deepEqual([big.carried.length, big.rec.on, big.rec.tooBig?.reason], [0, false, 'It has four parts.']);
});

test('a Carry on refused for now is tried on each pass for ten minutes, then Auto stops as before; it is not counted', async () => {
  for (const err of [refusal('busy'), refusal('limited'), Object.assign(new Error('Held.'), { name: 'JobLocked' }), new Error('This job has no Foreman session to carry on.')]) {
    const u = blockedUnit({ carry: () => { throw err; } });
    for (const m of [0, 1, 5, 9.9]) await at(u, m);
    assert.deepEqual([u.tried, u.rec.stopped, u.rec.carry ?? null, u.lines.length], [4, null, null, 0], err.message);
    await at(u, 10);
    assert.equal(u.rec.stopped?.rule, 'blocked');
    assert.equal(u.notes.length, 1);
  }
  const late = blockedUnit({ carry: (s) => { if (s.tried <= 3) throw refusal(); } });
  for (const m of [0, 1, 2, 3]) await at(late, m);
  assert.deepEqual([late.carried.length, late.rec.carry.total, late.rec.stopped], [1, 1, null]);
});

test('a Carry on that went although something failed after it stays counted', async () => {
  const u = blockedUnit({ carry: (s) => { s.audit.push({ action: 'send', by: 'auto', kind: CARRY_ON_KIND, at: new Date(s.t).toISOString() }); throw new Error('the disk said no'); } });
  await u.pass();
  assert.equal(u.rec.carry.total, 1);
  await u.pass();
  assert.deepEqual([u.tried, u.rec.stopped?.rule], [1, 'blocked']);
});

test('a status card on a blocked job still stops Auto at once', async () => {
  const u = blockedUnit({ job: () => ({ statusCard: true }) });
  await u.pass();
  assert.deepEqual([u.carried.length, u.rec.stopped?.rule], [0, 'status']);
});

test('nothing running and no step: after ten minutes one Carry on; the second time at that stage Auto stops, whatever is new', async () => {
  const u = idleUnit();
  await at(u, 0); await at(u, 9.9);
  assert.deepEqual([u.carried.length, u.rec.stopped], [0, null]);
  await at(u, 10);
  assert.deepEqual(u.carried, [`${HEAD} Nothing has run on this job for ten minutes and no step waits. ${TAIL}`]);
  assert.deepEqual([u.rec.stopped, u.notes.length, u.lines.map((l) => l.what)], [null, 0, ['carry-on']]);
  // Its reply runs, commits, and ends with nothing again.
  u.over = { running: true }; await at(u, 12);
  u.over = {}; u.at = 'sha2|plan@1|implement';
  await at(u, 13); await at(u, 22.9);
  assert.equal(u.rec.stopped, null);
  await at(u, 23);
  assert.deepEqual([u.carried.length, u.rec.stopped?.rule, u.rec.stopped?.reason], [1, 'blocked', IDLE]);
  // Another stage: one more.
  const next = idleUnit({ record: { carry: { total: 1, stage: 'implement', mark: 'x', here: 1, idle: true } }, job: () => ({ stage: 'test' }) });
  await at(next, 0); await at(next, 10);
  assert.deepEqual([next.carried.length, next.rec.carry.total], [1, 2]);
  // Carried on for being blocked, and then nothing moves and nothing is new: that is the second too.
  const mixed = idleUnit({ record: { carry: { total: 1, stage: 'implement', mark: 'sha1|plan@1|implement', here: 1, idle: false } } });
  await at(mixed, 0); await at(mixed, 10);
  assert.deepEqual([mixed.carried.length, mixed.rec.stopped?.reason], [0, IDLE]);
});

test('nothing running, but a step waits that can\'t be approved, or the job says it is done: stops as before', async () => {
  for (const [over, reason] of [[{ needsYou: true }, /^the step that waits can't be approved/], [{ gate: gateWith({ stale: true }), stageState: 'waiting_for_you' }, /^the step that waits can't be approved/], [{ stageState: 'done' }, /^nothing is running/]]) {
    const u = idleUnit({ job: () => over });
    await at(u, 0); await at(u, 10);
    assert.equal(u.carried.length, 0);
    assert.match(u.rec.stopped?.reason ?? '', reason);
  }
});

test('nothing running: a Carry on refused for now is tried for ten minutes more, on each pass', async () => {
  const u = idleUnit({ carry: () => { throw refusal(); } });
  for (const m of [0, 10, 11, 15, 19.9]) await at(u, m);
  assert.deepEqual([u.tried, u.rec.stopped], [4, null]);
  await at(u, 20);
  assert.equal(u.rec.stopped?.reason, IDLE);
});

// ---------- A reply cut off by a crash or a restart ----------

const cutUnit = (opts = {}) => gateUnit({ resume: () => {}, carry: () => {}, mark: true, ...opts, job: (s) => ({ stage: 'implement', stageState: 'working', gate: null, cutOff: true, cutOffId: 'run-1', ...(opts.job?.(s) ?? {}) }) });

test('cut off: Auto resumes it, once for that cut-off, with no stop and no notice; cut off again, it is resumed again', async () => {
  const u = cutUnit();
  await u.pass();
  assert.deepEqual([u.resumed, u.carried.length, u.rec.stopped, u.rec.resumed, u.notes.length, u.lines.length], [['run-1'], 0, null, 'run-1', 0, 0]);
  // The same cut-off seen again (the resume did not take): not a second time.
  await u.pass();
  assert.deepEqual([u.resumed.length, u.rec.stopped?.reason], [1, CUT_OFF]);
  const again = cutUnit({ job: (s) => ({ cutOffId: s.resumed.length ? 'run-2' : 'run-1' }) });
  await again.pass();
  again.restart();
  await again.pass();
  assert.deepEqual([again.resumed, again.rec.stopped, again.rec.resumed], [['run-1', 'run-2'], null, 'run-2']);
  // A blocked job that was cut off is resumed, not carried on.
  const both = cutUnit({ job: () => ({ stageState: 'blocked' }) });
  await both.pass();
  assert.deepEqual([both.resumed.length, both.carried.length], [1, 0]);
});

test('cut off: a resume refused for now is tried on each pass for ten minutes, then Auto stops as before', async () => {
  for (const err of [refusal('busy'), refusal('limited'), Object.assign(new Error('Held.'), { name: 'JobLocked' }), refusal('terminal')]) {
    const u = cutUnit({ resume: () => { throw err; } });
    for (const m of [0, 1, 9.9]) await at(u, m);
    assert.deepEqual([u.tried, u.rec.stopped, u.rec.resumed ?? null], [3, null, null]);
    await at(u, 10);
    assert.deepEqual([u.rec.stopped?.reason, u.notes.length], [CUT_OFF, 1]);
  }
  const late = cutUnit({ resume: (s) => { if (s.tried <= 2) throw refusal(); } });
  for (const m of [0, 1, 2]) await at(late, m);
  assert.deepEqual([late.resumed, late.rec.stopped, late.rec.resumed], [['run-1'], null, 'run-1']);
  // Moved on meanwhile: nothing is written or told.
  for (const code of ['auto-gone', 'not-paused']) {
    const u = cutUnit({ resume: () => { throw refusal(code); } });
    await at(u, 0); await at(u, 30);
    assert.deepEqual([u.rec.stopped, u.rec.resumed ?? null], [null, null]);
  }
});

test('cut off: never his own Pause, one with no id, one past PR #1, or with no one to resume it: Auto stops as before', async () => {
  for (const [opts, over] of [[{}, { pausedByYou: true }], [{}, { cutOffId: null }], [{}, { stage: 'pr2' }], [{ resume: null }, {}]]) {
    const u = cutUnit({ ...opts, job: () => over });
    await u.pass();
    assert.deepEqual([u.resumed.length, u.rec.stopped?.reason], [0, CUT_OFF], JSON.stringify(over));
  }
  for (const over of [{ running: true }, { locked: true }, { paused: true }, { restarting: true }]) {
    const u = cutUnit({ job: () => over });
    await at(u, 0); await at(u, 30);
    assert.deepEqual([u.resumed.length, u.rec.stopped], [0, null], JSON.stringify(over));
  }
});

test('his Pause and Stop are told apart from a crash, the usage limit and Starbase\'s own stop, by the job\'s lines', () => {
  const send = (o = {}) => ({ action: 'send', kind: 'approve', by: 'auto', runId: 'r1', ...o });
  const ended = (o = {}) => ({ action: 'run-ended', runId: 'r1', status: 'stopped', ...o });
  const on = { action: 'auto', what: 'on' };
  assert.equal(pausedByYou([]), false);
  assert.equal(pausedByYou([send(), ended()]), true, 'his Pause');
  assert.equal(pausedByYou([send(), ended({ stopReason: 'usage-limit' })]), false, 'the limit');
  assert.equal(pausedByYou([send(), ended({ status: 'done' })]), false);
  assert.equal(pausedByYou([send(), ended({ status: 'error' })]), false);
  assert.equal(pausedByYou([send(), ended(), send({ runId: 'r2' }), ended({ runId: 'r2', status: 'done' })]), false, 'a later reply');
  assert.equal(pausedByYou([send(), ended(), on]), true, 'Auto switched on resumes nothing of his');
  // A crash has no end of its own; one he had paused a moment before it is his.
  assert.equal(pausedByYou([send({ runId: 'r0' }), ended({ runId: 'r0' }), send()], { cutOff: { runId: 'r1', clean: false } }), false);
  assert.equal(pausedByYou([send(), { action: 'stop-now', runId: 'r1' }], { cutOff: { runId: 'r1', clean: false } }), true);
  assert.equal(pausedByYou([send(), { action: 'stop-now', runId: 'r1', reason: 'usage-limit' }], { cutOff: { runId: 'r1', clean: false } }), false);
  assert.equal(pausedByYou([send(), { action: 'stop-now', runId: 'r0' }], { cutOff: { runId: 'r1', clean: false } }), false, 'another reply\'s');
  assert.equal(pausedByYou([send(), { action: 'stop-now', runId: 'r1' }, ended()], { cutOff: { runId: 'r1', clean: true } }), false, 'Starbase\'s own stop');
  // His Stop on a gate card, until he says something else or switches Auto on.
  const stop = { action: 'send', kind: 'stop', gateBrief: 2, runId: 'r2' };
  const done = ended({ runId: 'r2', status: 'done' });
  assert.equal(pausedByYou([send(), stop, done]), true);
  assert.equal(pausedByYou([stop, done, send({ kind: CARRY_ON_KIND, runId: 'r3' }), ended({ runId: 'r3', status: 'done' })]), true);
  assert.equal(pausedByYou([stop, done, { action: 'send', kind: 'message', runId: 'r3' }, ended({ runId: 'r3', status: 'done' })]), false);
  assert.equal(pausedByYou([stop, done, on]), false);
});

// ---------- A card: an error, an answer that can't be sent, and the counts ----------

const CARD_THREW = 'Auto hit an error while answering a card, so the card is yours.';
const CARD_NOT_SENT = 'Starbase could not send Auto\'s answer to a card, so the card is yours.';

test('a card error is tried again on the same card each minute for ten minutes, then Auto stops on it, once', async () => {
  const u = cardUnit({ ask: () => { throw new Error('the disk said no'); } });
  await u.run();
  assert.deepEqual([u.asks.length, u.waited.map(([ms]) => ms)], [11, Array(10).fill(MIN)]);
  assert.deepEqual([u.rec.stopped?.reason, u.rec.stopped?.cardId, u.stops().length, u.notes.length], [CARD_THREW, 'c1', 1, 1]);
  // It works on a later try: answered, nobody told.
  const late = cardUnit({ ask: (_t, n) => { if (n <= 3) throw new Error('x'); return allow(); } });
  await late.run();
  assert.deepEqual([late.sent.length, late.waited.length, late.rec.stopped, late.notes.length], [1, 3, null, 0]);
});

test('a card whose answer can\'t be sent: the same answer is sent again (never asked again), for ten minutes', async () => {
  const u = cardUnit();
  u.onSend = () => { throw new Error('The driver said no.'); };
  await u.run();
  assert.deepEqual([u.asks.length, u.tries, u.waited.length], [1, 11, 10]);
  assert.deepEqual([u.rec.stopped?.reason, u.rec.stopped?.cardId, u.notes.length, u.rec.cards ?? 0], [CARD_NOT_SENT, 'c1', 1, 0]);
  const late = cardUnit();
  late.onSend = () => { if (late.tries <= 2) throw new Error('x'); };
  await late.run();
  assert.deepEqual([late.asks.length, late.sent.length, late.rec.cards, late.rec.stopped], [1, 1, 1, null]);
  assert.ok(close(late.lines.find((l) => l.what === 'permission').costUsd, 0.1), 'paid once');
  // A throw after the Approver answered: the answer is kept too.
  const threw = cardUnit();
  let thrown = 0;
  threw.onUpdate = () => { if (threw.asks.length && threw.waits && thrown++ < 2) throw new Error('the record'); };
  await threw.run();
  assert.equal(threw.sent.length, 1);
  assert.ok(threw.asks.length <= 3);
});

test('a card tried again: the call is judged again, and it ends when the card goes, he writes, or Auto goes off', async () => {
  // Refused by the rules as they are by then.
  const push = cardUnit({ wait: async (_ms, s) => { s.cardCtx = async () => { throw new Error('no folders'); }; } });
  let n = 0;
  push.onSend = () => { if (++n === 1) throw new Error('x'); };
  await push.run();
  assert.deepEqual([push.asks.length, push.sent.at(-1).decision], [1, 'deny']);
  const gone = cardUnit({ wait: async (_ms, s) => { s.waits = false; } });
  gone.onSend = () => { throw new Error('x'); };
  await gone.run();
  assert.deepEqual([gone.tries, gone.rec.stopped, gone.notes.length], [1, null, 0]);
  const off = cardUnit({ wait: async (_ms, s) => { s.rec = { ...s.rec, on: false }; } });
  off.onSend = () => { throw new Error('x'); };
  await off.run();
  assert.deepEqual([off.tries, off.rec.stopped, off.notes.length], [1, null, 0]);
  const wrote = cardUnit({ wait: async (_ms, s) => { s.audit.push({ action: 'steer', at: new Date(Date.now() + 1000).toISOString() }); } });
  wrote.onSend = () => { throw new Error('x'); };
  await wrote.run();
  assert.deepEqual([wrote.tries, wrote.rec.stopped?.reason], [1, CARD_YOURS]);
  // Auto-gone is no error: not tried again.
  const quiet = cardUnit();
  quiet.onSend = () => { throw refusal('auto-gone'); };
  await quiet.run();
  assert.deepEqual([quiet.tries, quiet.waited.length, quiet.rec.stopped], [1, 0, null]);
});

test('150 cards the Approver answered in one reply; the ones Auto refused are counted apart, to 300', async () => {
  assert.deepEqual([AUTO_CARDS_PER_REPLY, AUTO_REFUSALS_PER_REPLY], [150, 300]);
  const REFUSED = { toolName: 'Edit', input: { file_path: '/etc/hosts', old_string: 'a', new_string: 'b' } };
  const last = cardUnit({ record: { cards: 149, refusals: 299, cardsBrief: 0 } });
  await last.run();
  assert.deepEqual([last.sent.length, last.rec.cards, last.rec.refusals, last.rec.stopped], [1, 150, 299, null]);
  const full = cardUnit({ record: { cards: 150, cardsBrief: 0 } });
  await full.run();
  assert.deepEqual([full.asks.length, full.rec.stopped?.rule, full.rec.stopped?.reason], [0, 'loop', 'Auto has answered 150 cards in one reply, so it needs you.']);
  // A refused card does not count as answered, and at 150 answered one is still refused.
  const refused = cardUnit({ card: REFUSED, record: { cards: 150, refusals: 298, cardsBrief: 0 } });
  await refused.run();
  assert.deepEqual([refused.sent[0].decision, refused.rec.cards, refused.rec.refusals, refused.rec.stopped], ['deny', 150, 299, null]);
  const loop = cardUnit({ card: REFUSED, record: { refusals: 300, cardsBrief: 0 } });
  await loop.run();
  assert.deepEqual([loop.sent.length, loop.rec.stopped?.rule, loop.rec.stopped?.reason], [0, 'loop', 'Auto has refused 300 cards in one reply, so it needs you.']);
  // A new brief's reply starts both from 0.
  const fresh = cardUnit({ card: REFUSED, record: { cards: 150, refusals: 300, cardsBrief: 7 } });
  await fresh.run();
  assert.deepEqual([fresh.rec.cards, fresh.rec.refusals, fresh.rec.cardsBrief, fresh.rec.stopped], [0, 1, 0, null]);
  // A go-ahead sets both to 0.
  const step = gateUnit({ record: { cards: 12, refusals: 40 } });
  await step.pass();
  assert.deepEqual([step.rec.cards, step.rec.refusals], [0, 0]);
});

test('N1: a card Claude Code took back in the middle of its reply keeps what was counted on it; answered, or its reply over, it goes', async () => {
  const take = (reason) => cardUnit({ card: { runId: 'run-1' }, ask: () => no(), wait: async (_ms, s) => { s.waits = false; s.auto.cardGone('c1', reason); } });
  const taken = take('cancelled');
  await taken.run();
  assert.deepEqual([taken.rec.failures, taken.rec.cardFailures, taken.rec.stopped], [2, { id: 'c1', count: 2, retried: 0 }, null]);
  // Raised again in that reply: the next failure is the third.
  const card = { ...taken.card, id: 'c2' };
  taken.waits = true;
  taken.pendingId = 'c2';
  await taken.auto.onPermission(card);
  assert.deepEqual([taken.asks.length, taken.rec.stopped?.rule, taken.rec.failures], [3, 'approver', 3]);
  assert.deepEqual([taken.rec.cardFailures.id, taken.rec.cardFailures.count], ['c2', 3], 'the two go together');
  for (const reason of ['answered', 'run-ended', 'stopped', 'usage-limit']) {
    const u = take(reason);
    await u.run();
    assert.deepEqual([u.rec.failures, u.rec.cardFailures], [0, null], reason);
  }
  // Another reply's card, or a pass with no reply running: the reply has ended, so it goes.
  const other = take('cancelled');
  await other.run();
  other.waits = true; other.pendingId = 'c2';
  await other.auto.onPermission({ ...other.card, id: 'c2', runId: 'run-2' });
  assert.deepEqual([other.asks.length, other.rec.stopped, other.rec.failures], [4, null, 0], 'it starts from nothing: its first failure is not the third');
});

test('cut off three times in a row, with no reply that ended in between: the third stops Auto; a reply that ended clears the count', async () => {
  const crash = (u, n) => { u.audit.push({ action: 'send', by: 'auto', kind: 'resume-after-restart', runId: `run-${n}` }); u.over = { cutOffId: `run-${n}` }; u.restart(); };
  const AGAIN = 'Starbase stopped three times while this job was working, so it needs you.';
  const u = cutUnit();
  for (const n of [1, 2]) { crash(u, n); await u.pass(); }
  assert.deepEqual([u.resumed, u.rec.cutOffs, u.rec.stopped], [['run-1', 'run-2'], 2, null]);
  crash(u, 3); await u.pass();
  assert.deepEqual([u.resumed.length, u.rec.stopped?.rule, u.rec.stopped?.reason, u.notes.length], [2, 'loop', AGAIN, 1]);
  // His Resume clears it, and the count.
  u.t = START + MIN;
  u.audit.push({ action: 'resumed', via: 'page', at: new Date(START + 1000).toISOString() });
  await u.pass();
  assert.deepEqual([u.rec.stopped, u.rec.cutOffs], [null, 0]);
  // A reply that ended well in between; one that only stopped, errored or is another job's run before it does not count.
  for (const [status, resumed] of [['done', 3], ['error', 2], ['stopped', 2]]) {
    const w = cutUnit();
    for (const n of [1, 2]) { crash(w, n); await w.pass(); }
    w.audit.push({ action: 'run-ended', runId: 'run-2b', status });
    crash(w, 3); await w.pass();
    assert.equal(w.resumed.length, resumed, status);
  }
  // A refused resume is not counted.
  const no = cutUnit({ resume: () => { throw refusal(); } });
  crash(no, 1); await at(no, 0); await at(no, 1);
  assert.deepEqual([no.rec.cutOffs, no.rec.resumed], [0, null]);
});

test('cut off: never over his message that can\'t go now', async () => {
  const u = cutUnit({ job: () => ({ waitingHeld: true }) });
  await u.pass();
  assert.deepEqual([u.resumed.length, u.rec.stopped?.reason], [0, CUT_OFF]);
});

test('a card: a failure that can\'t be written down is not asked, or paid for, again', async () => {
  const u = cardUnit({ ask: () => no() });
  u.onUpdate = () => { if (u.asks.length && !u.rec.stopped) throw new Error('the record'); };
  await u.run();
  assert.deepEqual([u.asks.length, u.waited.length, u.rec.stopped?.reason], [1, 0, CARD_THREW]);
});
