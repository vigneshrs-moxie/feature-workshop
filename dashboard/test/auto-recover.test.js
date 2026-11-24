// The Approver recovers (hands-off Auto, section 2, "The Approver fails twice"): a first failed answer is asked again at
// once on Opus with the larger budget, a second waits five minutes, and only a third stops Auto. createAuto on its own,
// with an in-memory job, a clock the test moves and a fake Approver: no model, no files, no real wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuto } from '../runner/auto.js';
import { autoRecord } from '../lib/auto.js';
import { APPROVER_BUDGET_USD, APPROVER_RETRY_BUDGET_USD, APPROVER_RETRY_WAIT_MS } from '../lib/approver.js';
import { fixedStop } from '../lib/auto-rules.js';
import { FABLE, OPUS } from '../lib/options.js';

const DIR = '/jobs/recover';
const START = Date.parse('2026-11-24T10:00:00.000Z');
const ON_AT = '2026-11-24T09:00:00.000Z';
const MIN = 60_000;
const WORDS = 'the Approver failed three times running (It ended with an error).';
const CARD_YOURS = 'You wrote to this job while a card waited, so the card is yours.';
const YOURS = 'you wrote to this job while this step waited, so it is yours to decide.';

const go = (over = {}) => ({ ok: true, costUsd: 0.1, answer: { decision: 'go', answers: [], why: 'Fine.', risk: 'low', ...over } });
const allow = (over = {}) => ({ ok: true, costUsd: 0.1, answer: { decision: 'allow', why: 'Fine.', risk: 'low', ...over } });
const no = (problem = 'It ended with an error.', costUsd = 0.1) => ({ ok: false, problem, costUsd });
/** The budget of each ask, in order. */
const budgets = (u) => u.asks.map((t) => t.budgetUsd ?? APPROVER_BUDGET_USD);
const close = (a, b) => Math.abs(a - b) < 1e-9;

/** A job with a plan gate at brief 1 and a clock: ask(task, n) is the Approver, job() may change what a read gives. */
function gateUnit({ ask = () => go(), job = () => ({}), record = {}, decide = () => {} } = {}) {
  const s = { rec: { ...autoRecord(null, { on: true, now: ON_AT }), ...record }, t: START, asks: [], sent: [], lines: [], notes: [], audit: [], over: {} };
  const view = () => ({
    dir: DIR, slug: 'recover', title: 'Recover', auto: { ...s.rec }, level: 1, suggestedLevel: null, stage: 'plan', stageState: 'waiting_for_you', ticketKey: null, needsYou: false,
    statusCard: false, prOpen: false, gate: { briefNumber: 1, stale: false, questions: [], decided: [], headline: 'Plan v1', nextStage: 'implement' },
    answered: [], briefPath: null, briefAt: null, artifacts: [], running: false, locked: false, restarting: false, paused: false, worktrees: [], specDirs: [], ...job(s), ...s.over,
  });
  const make = () => createAuto({
    read: async (dir) => (s.rec.on !== true || (dir && dir !== DIR) ? [] : [view()]),
    update: async (_dir, fn) => { const next = fn({ ...s.rec }); if (next) s.rec = next; return { ...s.rec }; },
    decide: { gate: async (kind, body, opts) => { s.sent.push(body); return decide(s.sent.length, opts); }, permission: async () => {} },
    askApprover: async (task) => { s.asks.push(task); return ask(task, s.asks.length, s); },
    state: { audit: async (l) => { s.lines.push(l); }, auditFor: async () => [...s.audit] },
    notify: (n) => s.notes.push(n),
    now: () => new Date(s.t),
  });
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

test('a job that waits to ask again does not take the test place', async () => {
  const recs = { a: { ...autoRecord(null, { on: true, now: ON_AT }), failures: 2, retryAt: new Date(START + APPROVER_RETRY_WAIT_MS).toISOString() }, b: { ...autoRecord(null, { on: true, now: ON_AT }) } };
  let t = START;
  const asks = [];
  const view = (k) => ({ dir: `/jobs/${k}`, slug: k, title: k, auto: { ...recs[k] }, level: 1, suggestedLevel: null, stage: 'implement', stageState: 'waiting_for_you', statusCard: false, prOpen: false, gate: { briefNumber: 1, stale: false, questions: [], decided: [], headline: 'P', nextStage: 'test' }, answered: [], artifacts: [], running: false, locked: false, restarting: false, paused: false, worktrees: [], specDirs: [] });
  const auto = createAuto({
    read: async (dir) => Object.keys(recs).filter((k) => !dir || dir === `/jobs/${k}`).map(view),
    update: async (dir, fn) => { const k = dir.slice(6); const next = fn({ ...recs[k] }); if (next) recs[k] = next; return { ...recs[k] }; },
    decide: { gate: async () => {}, permission: async () => {} }, askApprover: async (task) => { asks.push(task.job.slug); return go(); },
    state: { audit: async () => {}, auditFor: async () => [] }, now: () => new Date(t),
  });
  await auto.pass();
  assert.deepEqual([asks, auto.testHolder(), auto.waitingToTest('/jobs/a')], [['b'], 'b', false], 'the other job takes it');
  t += APPROVER_RETRY_WAIT_MS;
  await auto.pass();
  assert.deepEqual([asks, auto.waitingToTest('/jobs/a')], [['b'], true], 'then it waits its turn, like any job');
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
  const busy = gateUnit({ decide: () => { throw Object.assign(new Error('Busy now.'), { extra: { code: 'busy' } }); } });
  await busy.pass(); await busy.pass();
  assert.equal(busy.rec.stopped, null);
  await busy.pass();
  assert.deepEqual([busy.rec.stopped?.rule, busy.notes.length], ['approver', 1]);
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
    decide: { gate: async () => {}, permission: async (_id, body) => { s.sent.push(body); s.waits = false; } },
    askApprover: async (task) => { s.asks.push(task); return ask(task, s.asks.length, s); },
    pendingCard: (id) => (s.waits && id === card.id ? { ...card } : null), cardCtx: (c) => s.cardCtx(c),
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
