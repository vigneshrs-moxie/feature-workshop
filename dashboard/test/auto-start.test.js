// Auto start by tag (lib/auto-start.js): which ticket starts by itself, and the starter that keeps it
// to N jobs at a time (the setting, 5 when missing) and starts nothing at the ceiling of unfinished Auto
// jobs, at most one job per ticket; a start that failed and made nothing is tried twice more. No model, no Orbit, no real job: fakes stand in.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AUTO_CEILING, AUTO_MAX, AutoStarter, START_RETRY_MS, START_TRIES, countAuto, normalizeAutoStart, pausedFor, pickNext, tagMatches, ticketsWithFolders } from '../lib/auto-start.js';

const dirs = [];
async function tmp() { const d = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-autostart-')); dirs.push(d); return d; }
after(async () => { for (const d of dirs) await fs.rm(d, { recursive: true, force: true }); });

const item = (n, o = {}) => ({ key: `ORBIT-${n}`, number: n, title: `Ticket ${n}`, type: 'bug', status: 'open', why: ['assigned'], tags: ['auto'], url: `https://orbit.test/admin/feedback/ORBIT-${n}`, job: null, ...o });
const SETTING = { on: true, tag: 'auto' };
const MEMORY = { started: [], failed: [] };
const ask = (o = {}) => pickNext({ items: [item(1)], setting: SETTING, memory: MEMORY, ticketsWithJobs: new Set(), working: 0, unfinished: 0, paused: null, tagsShown: true, ...o });

test('a tagged assigned ticket starts', () => assert.equal(ask().start.key, 'ORBIT-1'));
test('an untagged ticket never starts', () => {
  assert.deepEqual(ask({ items: [item(1, { tags: [] }), item(2, { tags: ['other'] })] }), { wait: 'nothing' });
});
test('a tagged ticket that has or had a job is not started', () => {
  assert.deepEqual(ask({ ticketsWithJobs: new Set(['ORBIT-1']) }), { wait: 'nothing' });
  assert.deepEqual(ask({ items: [item(1, { job: { slug: 'orbit-1-x' } })] }), { wait: 'nothing' });
  assert.equal(ask({ items: [item(1), item(2)], ticketsWithJobs: new Set(['ORBIT-1']) }).start.key, 'ORBIT-2');
});
test('a ticket tried before is not started again', () => {
  assert.deepEqual(ask({ memory: { started: [{ key: 'ORBIT-1', at: 'x', slug: 's', tag: 'auto' }], failed: [] } }), { wait: 'nothing' });
  assert.deepEqual(ask({ memory: { started: [], failed: [{ key: 'ORBIT-1', at: 'x', reason: 'No.' }] } }), { wait: 'nothing' });
});
test('a tag that differs only in case matches, an archived tag counts', () => {
  assert.equal(tagMatches({ tags: ['Auto'] }, ' AUTO '), true);
  assert.equal(ask({ items: [item(1, { tags: ['AuTo'] })] }).start.key, 'ORBIT-1');
  assert.equal(tagMatches({ tags: ['automatic'] }, 'auto'), false);
});
test("the ticket's text saying the tag's name starts nothing", () => {
  const sneaky = item(1, { tags: [], title: 'please auto this', description: 'tag: auto', comment: 'auto' });
  assert.equal(tagMatches(sneaky, 'auto'), false);
  assert.deepEqual(ask({ items: [sneaky] }), { wait: 'nothing' });
  assert.equal(tagMatches({ title: 'auto' }, 'auto'), false);
});
test('only assigned, open tickets are candidates', () => {
  assert.deepEqual(ask({ items: [item(1, { why: [] })] }), { wait: 'nothing' });
  assert.deepEqual(ask({ items: [item(1, { status: 'closed' })] }), { wait: 'nothing' });
  assert.deepEqual(ask({ items: [item(1, { status: 'resolved' })] }), { wait: 'nothing' });
});
test('the first candidate in the Inbox order starts', () => assert.equal(ask({ items: [item(3), item(2)] }).start.key, 'ORBIT-3'));
test('switch off, empty tag, or no tags shown: nothing starts', () => {
  assert.deepEqual(ask({ setting: { on: false, tag: 'auto' } }), { wait: 'off' });
  assert.deepEqual(ask({ setting: { on: true, tag: '   ' } }), { wait: 'no-tag' });
  assert.deepEqual(ask({ tagsShown: false }), { wait: 'no-tags-shown' });
  assert.deepEqual(ask({ tagsShown: undefined }), { wait: 'no-tags-shown' });
});
test('nothing starts while the limit warning shows or Orbit cannot be reached', () => {
  assert.deepEqual(ask({ paused: 'limit' }), { wait: 'paused-limit' });
  assert.deepEqual(ask({ paused: 'orbit' }), { wait: 'paused-orbit' });
});
test('four jobs holding a place leave room for one more, five do not', () => {
  const items = [item(1), item(2)];
  const five = { on: true, tag: 'auto', max: 5 };
  assert.equal(ask({ items, setting: five, working: 4, unfinished: 4 }).start.key, 'ORBIT-1');
  assert.deepEqual(ask({ items, setting: five, working: 5, unfinished: 5 }), { wait: 'busy' });
  assert.deepEqual(ask({ items, setting: five, working: 6, unfinished: 6 }), { wait: 'busy' });
  assert.equal(ask({ items, setting: five, working: undefined, unfinished: undefined }).start.key, 'ORBIT-1', 'working and unfinished default to 0');
});
test('the setting is trimmed and at most 60 characters', () => {
  assert.deepEqual(normalizeAutoStart(undefined), { on: false, tag: '', max: 5 });
  assert.deepEqual(normalizeAutoStart({ on: 'yes', tag: ' auto ' }), { on: false, tag: 'auto', max: 5 });
  assert.equal(normalizeAutoStart({ on: true, tag: 'x'.repeat(80) }).tag.length, 60);
});

// ---------- The starter ----------

async function rig(over = {}) {
  const dir = await tmp();
  const file = path.join(dir, 'auto-start.json');
  const r = {
    dir, file, items: [item(1)], setting: { ...SETTING }, tickets: new Set(), working: null, unfinished: null, freed: new Set(), paused: null, tagsShown: true, afterStart: null,
    started: [], failWith: null, seenFile: [], t: Date.parse('2026-11-11T10:00:00.000Z'), timers: [], folders: new Set(), attempts: [],
  };
  Object.assign(r, over);
  // now is 10:00 until a test moves r.t; timers run only when a test calls them.
  r.starter = new AutoStarter({
    file, now: () => new Date(r.t).toISOString(),
    setTimer: (fn, ms) => { const h = { fn, ms }; r.timers.push(h); return h; }, clearTimer: (h) => { r.timers = r.timers.filter((x) => x !== h); }, ...(r.write ? { write: (...a) => r.write(...a) } : {}),
    setting: async () => r.setting,
    inbox: () => ({ items: r.items, tagsShown: r.tagsShown }),
    jobs: async () => ({
      ticketsWithJobs: new Set([...r.tickets, ...r.started.map((x) => x.key)]),
      working: r.working ?? r.started.filter((x) => !r.freed.has(x.key)).length,
      unfinished: r.unfinished ?? r.started.filter((x) => !r.freed.has(x.key)).length,
      noRetry: r.folders,
    }),
    paused: () => r.paused,
    start: async (it, tag) => {
      r.seenFile.push(JSON.parse(await fs.readFile(file, 'utf8')));
      r.attempts.push(it.key);
      const why = typeof r.failWith === 'function' ? r.failWith(it) : r.failWith;
      if (why) throw new Error(why);
      r.started.push({ key: it.key, tag });
      r.afterStart?.(it);
      return { slug: `orbit-${it.number}-t` };
    },
  });
  return r;
}
/**
 * The starter tells nobody (Auto queue, Task 13): it takes no notify and has none, so nothing it does can send a notice. This
 * fails if a notify is ever given back to it (the constructor keeps what it takes). The server test checks the notices too.
 */
const tellsNothing = (r) => assert.equal('notify' in r.starter, false, 'the starter has no way to tell anyone');

test('a tagged assigned ticket starts once', async () => {
  const r = await rig();
  await r.starter.run();
  await r.starter.run();
  assert.deepEqual(r.started, [{ key: 'ORBIT-1', tag: 'auto' }]);
  assert.equal(r.seenFile[0].started[0].tries, 1, 'the try is counted before it begins');
  const saved = JSON.parse(await fs.readFile(r.file, 'utf8'));
  assert.deepEqual(saved.started, [{ key: 'ORBIT-1', at: '2026-11-11T10:00:00.000Z', slug: 'orbit-1-t', tag: 'auto' }]);
  // written before the start, and no temp file left behind
  assert.deepEqual(r.seenFile[0].started.map((e) => e.key), ['ORBIT-1']);
  assert.deepEqual((await fs.readdir(r.dir)).filter((f) => f.includes('.tmp')), []);
});
test('a started job tells nothing', async () => {
  const r = await rig({ items: [item(1, { title: 'Fix the dial' })] });
  await r.starter.run(); await r.starter.run();
  assert.deepEqual(r.started, [{ key: 'ORBIT-1', tag: 'auto' }]);
  tellsNothing(r);
});
test('two tagged tickets start one after the other', async () => {
  const r = await rig({ items: [item(1), item(2)] });
  await r.starter.run();
  assert.deepEqual(r.started.map((s) => s.key), ['ORBIT-1', 'ORBIT-2']);
});
const six = () => [1, 2, 3, 4, 5, 6].map((n) => item(n));
test('six tagged tickets, nothing running: one run starts five in Inbox order, the sixth waits', async () => {
  const r = await rig({ items: six() });
  await r.starter.run();
  assert.deepEqual(r.started.map((s) => s.key), ['ORBIT-1', 'ORBIT-2', 'ORBIT-3', 'ORBIT-4', 'ORBIT-5']);
  await r.starter.run();
  assert.equal(r.started.length, 5);
});
test('when one of the five reaches PR #1 or Auto stops on it, the sixth starts on the next pass', async () => {
  const r = await rig({ items: six() });
  await r.starter.run();
  r.freed.add('ORBIT-3'); // PR #1 is open, or Auto stopped on it
  await r.starter.run();
  assert.deepEqual(r.started.map((s) => s.key), ['ORBIT-1', 'ORBIT-2', 'ORBIT-3', 'ORBIT-4', 'ORBIT-5', 'ORBIT-6']);
});
test('a pause for the Claude limit that begins after the second start: no third start', async () => {
  const r = await rig({ items: six() });
  r.afterStart = () => { if (r.started.length === 2) r.paused = 'limit'; };
  await r.starter.run();
  assert.deepEqual(r.started.map((s) => s.key), ['ORBIT-1', 'ORBIT-2']);
});
test('each ticket is started once only, however many passes', async () => {
  const r = await rig({ items: six().slice(0, 3) });
  await r.starter.run(); await r.starter.run(); await r.starter.run();
  assert.deepEqual(r.started.map((s) => s.key), ['ORBIT-1', 'ORBIT-2', 'ORBIT-3']);
});
test('five tagged tickets in one Inbox read start five jobs in one go', async () => {
  const r = await rig({ items: six().slice(0, 5) });
  await r.starter.run();
  assert.deepEqual(r.started.map((s) => s.key), ['ORBIT-1', 'ORBIT-2', 'ORBIT-3', 'ORBIT-4', 'ORBIT-5']);
});
test('a failed start does not hold the next ticket up, and never spins: one try each', async () => {
  const r = await rig({ items: six(), failWith: (it) => (it.key === 'ORBIT-2' ? 'No repository.' : null) });
  await r.starter.run();
  assert.deepEqual(r.attempts, ['ORBIT-1', 'ORBIT-2', 'ORBIT-3', 'ORBIT-4', 'ORBIT-5', 'ORBIT-6']);
  assert.deepEqual(r.started.map((s) => s.key), ['ORBIT-1', 'ORBIT-3', 'ORBIT-4', 'ORBIT-5', 'ORBIT-6']);
  const all = await rig({ items: six(), failWith: 'No repository.' });
  await all.starter.run();
  assert.deepEqual(all.attempts, six().map((i) => i.key), 'all fail: one try each in the pass');
});
test('m4: a failed start tells nothing; its reason is kept for the Inbox', async () => {
  const r = await rig({ failWith: '  This laptop has no repository\nfor it. ' });
  await r.starter.run();
  await r.starter.run();
  assert.equal(r.seenFile.length, 1, 'tried once');
  tellsNothing(r);
  assert.equal(r.starter.failedReason('ORBIT-1'), 'This laptop has no repository for it.');
  assert.deepEqual(r.starter.failedList(), [{ key: 'ORBIT-1', reason: 'This laptop has no repository for it.', nextAt: '2026-11-11T10:10:00.000Z' }]);
  // A start refused for the limit is not a failed start: nothing is told.
  const lim = await rig({ failWith: null });
  lim.starter.start = async () => { throw Object.assign(new Error('Claude’s limit is reached.'), { code: 'limited' }); };
  await lim.starter.run();
  tellsNothing(lim);
});
test('a start that fails is remembered and not tried again before its time', async () => {
  const r = await rig({ failWith: 'This laptop has no repository for it.' });
  await r.starter.run();
  r.failWith = null;
  await r.starter.run();
  assert.deepEqual(r.started, []);
  tellsNothing(r);
  const saved = JSON.parse(await fs.readFile(r.file, 'utf8'));
  assert.deepEqual(saved, { started: [], failed: [{ key: 'ORBIT-1', at: '2026-11-11T10:00:00.000Z', reason: 'This laptop has no repository for it.', tries: 1, nextAt: '2026-11-11T10:10:00.000Z' }] });
  assert.equal(r.starter.failedReason('ORBIT-1'), 'This laptop has no repository for it.');
  // Start on its row clears it
  await r.starter.clearFailed('ORBIT-1');
  assert.equal(r.starter.failedReason('ORBIT-1'), null);
});
test('nothing starts while the limit warning shows, or Orbit is out of reach', async () => {
  const r = await rig({ paused: 'limit' });
  await r.starter.run();
  r.paused = 'orbit';
  await r.starter.run();
  assert.deepEqual(r.started, []);
});
test('switch off, empty tag, or no tags shown: the starter starts nothing', async () => {
  const r = await rig();
  r.setting = { on: false, tag: 'auto' }; await r.starter.run();
  r.setting = { on: true, tag: '' }; await r.starter.run();
  r.setting = { on: true, tag: 'auto' }; r.tagsShown = false; await r.starter.run();
  assert.deepEqual(r.started, []);
});
test('a memory file that cannot be read starts nothing', async () => {
  const r = await rig();
  await fs.writeFile(r.file, '{not json');
  await r.starter.run();
  assert.deepEqual(r.started, []);
});
test('runs overlapping start only one job', async () => {
  const r = await rig();
  await Promise.all([r.starter.run(), r.starter.run(), r.starter.run()]);
  assert.equal(r.started.length, 1);
});

// ---------- Fix round 1 ----------

test('A1: a job he switched off is not working, even with a reply running', () => {
  // Working is the record's alone (Auto on and not stopped): a reply running on the job is not asked about.
  const off = { on: false, since: 't', by: 'you', tag: null, ran: true, stopped: null, began: 'tag', beganTag: 'auto' };
  assert.deepEqual(countAuto([off]), { working: 0, unfinished: 0 }, 'switched off: no place, not unfinished');
  assert.deepEqual(countAuto([{ ...off, on: true }]), { working: 1, unfinished: 1 }, 'Auto on, idle at a gate');
  assert.deepEqual(countAuto([{ ...off, on: true, stopped: { reason: 'x' } }]), { working: 0, unfinished: 1 }, 'Auto stopped, waiting for the person');
  assert.deepEqual(countAuto([null, undefined]), { working: 0, unfinished: 0 }, 'a job never in Auto');
});

test('A2: a save that fails after a good start is not a failed start, and is retried', async () => {
  let calls = 0;
  const r = await rig({ items: [item(1)], write: async (f, data, o) => {
    calls += 1;
    if (calls === 2) throw new Error('disk full'); // the save of the slug
    return (await import('../lib/atomic-write.js')).writeFileAtomic(f, data, o);
  } });
  const out = await r.starter.run();
  assert.deepEqual(r.started.map((s) => s.key), ['ORBIT-1']);
  assert.equal(r.starter.failedReason('ORBIT-1'), null);
  assert.equal(r.starter.lastStarted().slug, 'orbit-1-t'); // in memory
  await r.starter.run();
  const saved = JSON.parse(await fs.readFile(r.file, 'utf8'));
  assert.deepEqual(saved.started.map((e) => [e.key, e.slug]), [['ORBIT-1', 'orbit-1-t']]);
  assert.deepEqual(saved.failed, []);
  assert.deepEqual(r.started.map((s) => s.key), ['ORBIT-1']);
  void out;
});

test('A3: a started entry with no slug and no job is shown as a failed start, not restarted before its time', async () => {
  const r = await rig();
  await fs.writeFile(r.file, JSON.stringify({ started: [{ key: 'ORBIT-1', at: 'x', slug: null, tag: 'auto' }], failed: [] }));
  await r.starter.run();
  assert.deepEqual(r.started, []);
  assert.match(r.starter.failedReason('ORBIT-1'), /stopped while it was starting/i);
  const saved = JSON.parse(await fs.readFile(r.file, 'utf8'));
  assert.deepEqual(saved.started, []);
  assert.equal(saved.failed[0].key, 'ORBIT-1');
  // one that does have a job is left alone
  const r2 = await rig({ tickets: new Set(['ORBIT-1']) });
  await fs.writeFile(r2.file, JSON.stringify({ started: [{ key: 'ORBIT-1', at: 'x', slug: null, tag: 'auto' }], failed: [] }));
  await r2.starter.run();
  assert.equal(r2.starter.failedReason('ORBIT-1'), null);
});

test('A4: the limit pause fails closed, unless the reading is switched off', () => {
  const ok = { orbitError: null, limited: false, warnings: 0, reading: { enabled: true, error: null, checkedAt: '2026-11-11T10:00:00Z' } };
  assert.equal(pausedFor(ok), null);
  assert.equal(pausedFor({ ...ok, orbitError: 'x' }), 'orbit');
  assert.equal(pausedFor({ ...ok, limited: true }), 'limit');
  assert.equal(pausedFor({ ...ok, warnings: 1 }), 'limit');
  assert.equal(pausedFor({ ...ok, reading: { ...ok.reading, error: 'Claude answered 429.' } }), 'limit-reading');
  assert.equal(pausedFor({ ...ok, reading: { ...ok.reading, checkedAt: null } }), 'limit-reading');
  assert.equal(pausedFor({ ...ok, reading: { enabled: false, error: null, checkedAt: null } }), null);
});

test('A5: a start refused because of the limit is not a failed start; the ticket stays untried', async () => {
  const r = await rig({ items: [item(1), item(2)] });
  r.starter.start = async () => { throw Object.assign(new Error('Limit.'), { extra: { code: 'limited' }, status: 409 }); };
  const out = await r.starter.run();
  assert.equal(r.starter.failedReason('ORBIT-1'), null);
  assert.deepEqual(JSON.parse(await fs.readFile(r.file, 'utf8')), { started: [], failed: [] });
  r.starter.start = async (it) => { r.started.push({ key: it.key }); return { slug: 's' }; };
  await r.starter.run();
  assert.deepEqual(r.started.map((s) => s.key), ['ORBIT-1', 'ORBIT-2'], 'both start once the limit lets them');
  void out;
});

test('A6: an unreadable memory file is reported', async () => {
  const r = await rig();
  assert.equal(r.starter.memoryUnreadable(), false);
  await fs.writeFile(r.file, '{not json');
  await r.starter.run();
  assert.equal(r.starter.memoryUnreadable(), true);
});

test('a refusal that is not the limit is a failed start, whatever its status', async () => {
  const r = await rig({ items: [item(1)] });
  r.starter.start = async () => { throw Object.assign(new Error('A job is already starting.'), { status: 409 }); };
  await r.starter.run();
  assert.equal(r.starter.failedReason('ORBIT-1'), 'A job is already starting.');
});

// ---------- Auto queue: places, N and the ceiling ----------

test('places: every working Auto job counts, started by the tag or by hand; a stopped, finished or set-aside one does not', () => {
  assert.deepEqual(countAuto([
    { on: true, began: 'you' },
    { on: true, began: 'tag' },
    { on: true, stopped: { reason: 'x' } },
    { on: false, finished: 't' },
    { on: false, tooBig: { at: 't', reason: 'r' } },
  ]), { working: 2, unfinished: 3 });
});

test('N is the setting: with max 2, two working start nothing more', () => {
  const two = { on: true, tag: 'auto', max: 2 };
  assert.equal(ask({ setting: two, working: 1, unfinished: 1 }).start.key, 'ORBIT-1');
  assert.deepEqual(ask({ setting: two, working: 2, unfinished: 2 }), { wait: 'busy' });
});

test('the ceiling: ten unfinished start nothing, whatever N', () => {
  assert.equal(AUTO_CEILING, 10);
  assert.deepEqual(ask({ setting: { on: true, tag: 'auto', max: 10 }, working: 3, unfinished: 10 }), { wait: 'ceiling' });
  assert.deepEqual(ask({ setting: { on: true, tag: 'auto', max: 10 }, working: 3, unfinished: 11 }), { wait: 'ceiling' });
  assert.equal(ask({ setting: { on: true, tag: 'auto', max: 10 }, working: 3, unfinished: 9 }).start.key, 'ORBIT-1');
});

test('the setting keeps max between 1 and 10, else 5', () => {
  assert.deepEqual(AUTO_MAX, { min: 1, max: 10, default: 5 });
  assert.ok(Object.isFrozen(AUTO_MAX));
  for (const max of [0, 11, 2.5, '3', undefined, null, -1]) assert.equal(normalizeAutoStart({ on: true, tag: 'auto', max }).max, 5, String(max));
  assert.equal(normalizeAutoStart({ on: true, tag: 'auto' }).max, 5, 'missing');
  assert.equal(normalizeAutoStart({ on: true, tag: 'auto', max: 1 }).max, 1);
  assert.equal(normalizeAutoStart({ on: true, tag: 'auto', max: 10 }).max, 10);
  assert.equal(normalizeAutoStart({ on: true, tag: 'auto', max: 7 }).max, 7);
});

test('the starter counts the places its jobs() gives: working against N, unfinished against the ceiling', async () => {
  const r = await rig({ items: six(), setting: { on: true, tag: 'auto', max: 2 } });
  await r.starter.run();
  assert.deepEqual(r.started.map((s) => s.key), ['ORBIT-1', 'ORBIT-2'], 'N is 2');
  const c = await rig({ items: six(), setting: { on: true, tag: 'auto', max: 10 }, working: 0, unfinished: 10 });
  await c.starter.run();
  assert.deepEqual(c.started, [], 'ten unfinished: nothing starts');
});

test('failedList: empty until the memory is read, then each failed ticket with its reason', async () => {
  const r = await rig({ items: [item(1)], failWith: 'Orbit said no.' });
  assert.deepEqual(r.starter.failedList(), []);
  await r.starter.run();
  assert.deepEqual(r.starter.failedList(), [{ key: 'ORBIT-1', reason: 'Orbit said no.', nextAt: '2026-11-11T10:10:00.000Z' }]);
  const bad = await rig();
  await fs.writeFile(bad.file, 'not json');
  await bad.starter.run();
  assert.deepEqual(bad.starter.failedList(), [], 'a memory that cannot be read lists nothing');
});

test('startedList: the tickets Auto started, for the queue\'s next up', async () => {
  const r = await rig({ items: [item(1)] });
  assert.deepEqual(r.starter.startedList(), []);
  await r.starter.run();
  assert.deepEqual(r.starter.startedList(), [{ key: 'ORBIT-1' }]);
});

test('hadJobList: null before the first pass, then every ticket with a job (closed ones too) the pass saw; load reads the memory early', async () => {
  const r = await rig({ items: [item(1)], tickets: new Set(['ORBIT-7']), setting: { on: false, tag: 'auto' } });
  assert.equal(r.starter.hadJobList(), null);
  await fs.writeFile(r.file, JSON.stringify({ started: [{ key: 'ORBIT-3', at: 'x', slug: 's', tag: 'auto' }], failed: [{ key: 'ORBIT-4', at: 'x', reason: 'No.' }] }));
  await r.starter.load();
  assert.deepEqual(r.starter.startedList(), [{ key: 'ORBIT-3' }]);
  assert.deepEqual(r.starter.failedList(), [{ key: 'ORBIT-4', reason: 'No.' }]);
  await r.starter.run();
  assert.deepEqual(r.starter.hadJobList(), ['ORBIT-7']);
});

test('the memory is read once, however many ask at once', async (t) => {
  const r = await rig({ items: [] }); // nothing to start: the rig's start reads the file too
  await fs.writeFile(r.file, JSON.stringify({ started: [], failed: [{ key: 'ORBIT-4', at: 'x', reason: 'No.' }] }));
  const reads = t.mock.method(fs, 'readFile');
  await Promise.all([r.starter.load(), r.starter.load(), r.starter.run()]);
  assert.equal(reads.mock.calls.filter((c) => c.arguments[0] === r.file).length, 1);
  assert.deepEqual(r.starter.failedList(), [{ key: 'ORBIT-4', reason: 'No.' }]);
});

// ---------- Hands-off Auto: a failed start is tried again, twice, ten minutes apart ----------

const MIN = 60_000;
const savedOf = async (r) => JSON.parse(await fs.readFile(r.file, 'utf8'));

test('a failed start is tried again 10 minutes later, twice, then stays in Couldn\'t start', async () => {
  assert.equal(START_RETRY_MS, 10 * MIN);
  assert.equal(START_TRIES, 3);
  const r = await rig({ failWith: 'No repository.' });
  await r.starter.run();
  assert.deepEqual((await savedOf(r)).failed.map((e) => [e.tries, e.nextAt]), [[1, '2026-11-11T10:10:00.000Z']]);
  r.t += 10 * MIN - 1; await r.starter.run();
  assert.equal(r.attempts.length, 1, 'not a moment early');
  r.t += 1; await r.starter.run();
  assert.equal(r.attempts.length, 2);
  assert.deepEqual((await savedOf(r)).failed.map((e) => [e.tries, e.nextAt]), [[2, '2026-11-11T10:20:00.000Z']]);
  r.failWith = 'Still none.';
  r.t += 10 * MIN; await r.starter.run();
  assert.equal(r.attempts.length, 3);
  assert.deepEqual((await savedOf(r)).failed.map((e) => [e.key, e.reason, e.tries, e.nextAt]), [['ORBIT-1', 'Still none.', 3, null]]);
  assert.deepEqual(r.starter.failedList(), [{ key: 'ORBIT-1', reason: 'Still none.' }], 'no next try');
  r.failWith = null;
  for (let i = 0; i < 5; i++) { r.t += 60 * MIN; await r.starter.run(); }
  assert.equal(r.attempts.length, 3, 'never again by itself');
  assert.deepEqual(r.timers, []);
});

test('a retry that works is kept as started, once, and leaves Couldn\'t start; written before the start, as ever', async () => {
  const r = await rig({ failWith: 'No repository.' });
  await r.starter.run();
  r.failWith = null;
  r.t += 10 * MIN; await r.starter.run(); await r.starter.run();
  assert.deepEqual(r.started, [{ key: 'ORBIT-1', tag: 'auto' }]);
  assert.deepEqual(r.seenFile[1].started.map((e) => [e.key, e.slug, e.tries]), [['ORBIT-1', null, 2]], 'on disk before the second try');
  assert.deepEqual(r.seenFile[1].failed, []);
  const saved = await savedOf(r);
  assert.deepEqual(saved.started.map((e) => [e.key, e.slug]), [['ORBIT-1', 'orbit-1-t']]);
  assert.deepEqual(saved.failed, []);
});

test('a retry that is due takes its turn in Inbox order, and holds nobody up', async () => {
  const r = await rig({ items: [item(1)], failWith: 'No repository.' });
  await r.starter.run();
  r.items = [item(9), item(1), item(2)];
  r.t += 10 * MIN; r.attempts.length = 0;
  r.failWith = (it) => (it.key === 'ORBIT-1' ? 'No repository.' : null);
  await r.starter.run();
  assert.deepEqual(r.attempts, ['ORBIT-9', 'ORBIT-1', 'ORBIT-2']);
});

test('never started twice: a ticket that has or had a job, or may have a folder, is not tried again', async () => {
  const job = await rig({ failWith: 'No repository.' });
  await job.starter.run();
  job.failWith = null; job.tickets.add('ORBIT-1');
  job.t += 10 * MIN; await job.starter.run();
  assert.equal(job.attempts.length, 1, 'it has (or had) a job');
  assert.equal(job.starter.failedRetryAt('ORBIT-1'), null, 'so no next try is promised');
  const folder = await rig({ failWith: 'The Foreman could not be started.' });
  folder.starter.start = async (it) => { folder.attempts.push(it.key); folder.folders.add(it.key); throw new Error('The Foreman could not be started.'); };
  await folder.starter.run();
  assert.deepEqual(folder.starter.failedList(), [{ key: 'ORBIT-1', reason: 'The Foreman could not be started.' }], 'no next try is promised');
  assert.equal(folder.starter.failedRetryAt('ORBIT-1'), null);
  folder.t += 10 * MIN; await folder.starter.run();
  assert.equal(folder.attempts.length, 1, 'its first try made a folder');
  // In memory as started too (a file someone edited): not tried.
  const both = await rig();
  await fs.writeFile(both.file, JSON.stringify({ started: [{ key: 'ORBIT-1', at: 'x', slug: 's', tag: 'auto' }], failed: [{ key: 'ORBIT-1', at: 'x', reason: 'No.', tries: 1, nextAt: '2026-11-11T09:00:00.000Z' }] }));
  await both.starter.run();
  assert.deepEqual(both.attempts, []);
});

test('a retry only while the ticket is still his, open and tagged, Auto start is on, and nothing is paused or full', async () => {
  const r = await rig({ failWith: 'No repository.' });
  await r.starter.run();
  r.failWith = null; r.t += 10 * MIN;
  const none = async (what, change) => { const was = { items: r.items, setting: r.setting, paused: r.paused, working: r.working }; Object.assign(r, change); await r.starter.run(); assert.equal(r.attempts.length, 1, what); Object.assign(r, was); };
  await none('untagged', { items: [item(1, { tags: [] })] });
  await none('not his', { items: [item(1, { why: [] })] });
  await none('closed', { items: [item(1, { status: 'closed' })] });
  await none('has a job', { items: [item(1, { job: { slug: 'x' } })] });
  await none('gone', { items: [] });
  await none('off', { setting: { on: false, tag: 'auto' } });
  await none('paused', { paused: 'limit' });
  await none('full', { working: 5 });
  await r.starter.run();
  assert.equal(r.attempts.length, 2, 'the positive control');
});

test('a retry refused for the limit, or because his own Start of it is going, uses up no try and keeps its place', async () => {
  for (const code of ['limited', 'starting']) {
    const r = await rig({ items: [item(1), item(2)], failWith: (it) => (it.key === 'ORBIT-1' ? 'No repository.' : null) });
    await r.starter.run();
    const was = (await savedOf(r)).failed;
    const start = r.starter.start;
    r.starter.start = async () => { throw Object.assign(new Error('Not now.'), { code }); };
    r.t += 10 * MIN; await r.starter.run();
    assert.deepEqual((await savedOf(r)).failed, was, code);
    assert.deepEqual((await savedOf(r)).started.map((e) => e.key), ['ORBIT-2']);
    r.starter.start = start; r.failWith = null;
    await r.starter.run();
    assert.deepEqual(r.started.map((s) => s.key), ['ORBIT-2', 'ORBIT-1'], `${code}: tried when it can be`);
  }
});

test('a crash mid-start is tried again too, only when no job has the key, and counts as a try', async () => {
  const lost = { started: [{ key: 'ORBIT-1', at: 'x', slug: null, tag: 'auto', tries: 1 }], failed: [] };
  const r = await rig();
  await fs.writeFile(r.file, JSON.stringify(lost));
  await r.starter.run();
  assert.deepEqual(r.attempts, []);
  assert.deepEqual((await savedOf(r)).failed.map((e) => [e.tries, e.nextAt]), [[1, '2026-11-11T10:10:00.000Z']]);
  assert.equal(r.starter.failedReason('ORBIT-1'), 'Starbase stopped while it was starting this one.');
  assert.equal((await savedOf(r)).failed[0].at, 'x', 'when the try itself began: a folder it may have made is judged by that');
  r.t += 10 * MIN; await r.starter.run();
  assert.deepEqual(r.started, [{ key: 'ORBIT-1', tag: 'auto' }]);
  // A crash in the third try: three were made, so never again.
  const third = await rig();
  await fs.writeFile(third.file, JSON.stringify({ started: [{ ...lost.started[0], tries: 3 }], failed: [] }));
  await third.starter.run(); third.t += 60 * MIN; await third.starter.run();
  assert.deepEqual(third.attempts, []);
  assert.deepEqual((await savedOf(third)).failed.map((e) => [e.tries, e.nextAt]), [[3, null]]);
  // From before the tries were counted: its job may have been made (a save that failed), so never again by itself.
  const old = await rig();
  await fs.writeFile(old.file, JSON.stringify({ started: [{ key: 'ORBIT-1', at: 'x', slug: null, tag: 'auto' }], failed: [] }));
  await old.starter.run(); old.t += 60 * MIN; await old.starter.run();
  assert.deepEqual(old.attempts, []);
  assert.deepEqual((await savedOf(old)).failed.map((e) => [e.tries, e.nextAt]), [[3, null]]);
  // Something on this laptop may be its job: shown, never tried again by itself.
  const maybe = await rig({ folders: new Set(['ORBIT-1']) });
  await fs.writeFile(maybe.file, JSON.stringify(lost));
  await maybe.starter.run(); maybe.t += 60 * MIN; await maybe.starter.run();
  assert.deepEqual(maybe.attempts, []);
  assert.deepEqual(maybe.starter.failedList(), [{ key: 'ORBIT-1', reason: 'Starbase stopped while it was starting this one.' }]);
});

test('an old memory file (no tries), or one with odd values, is never retried', async () => {
  const past = '2026-11-11T09:00:00.000Z';
  for (const extra of [{}, { nextAt: past }, { tries: 3, nextAt: past }, { tries: 0, nextAt: past }, { tries: '1', nextAt: past }, { tries: 1.5, nextAt: past }, { tries: 1 }, { tries: 1, nextAt: 'soon' }, { tries: 1, nextAt: 5 }]) {
    const r = await rig();
    await fs.writeFile(r.file, JSON.stringify({ started: [], failed: [{ key: 'ORBIT-1', at: 'x', reason: 'No.', ...extra }] }));
    await r.starter.run(); r.t += 60 * MIN; await r.starter.run();
    assert.deepEqual(r.attempts, [], JSON.stringify(extra));
    assert.deepEqual(r.starter.failedList(), [{ key: 'ORBIT-1', reason: 'No.' }], JSON.stringify(extra));
    assert.deepEqual(r.timers, [], JSON.stringify(extra));
  }
});

test('a timer wakes the starter at nextAt, one at a time, after a restart of Starbase too', async () => {
  const r = await rig({ failWith: 'No repository.' });
  let woke = 0;
  r.starter.wake = () => { woke++; };
  await r.starter.run();
  assert.deepEqual(r.timers.map((h) => h.ms), [10 * MIN]);
  r.t += 4 * MIN; await r.starter.run();
  assert.deepEqual(r.timers.map((h) => h.ms), [6 * MIN], 'one timer, the rest of the wait');
  // A new starter on the same file.
  const next = await rig({ t: r.t });
  next.starter.file = r.file;
  await next.starter.load();
  assert.deepEqual(next.timers.map((h) => h.ms), [6 * MIN]);
  r.t += 6 * MIN;
  const [h] = r.timers.splice(0);
  h.fn();
  assert.equal(woke, 1);
  // Due, and held back (paused): no timer, so nothing spins; the next Inbox read looks again.
  r.paused = 'limit';
  await r.starter.run();
  assert.deepEqual(r.timers, []);
  // With no wake given, the timer runs the starter itself.
  const self = await rig({ failWith: 'No repository.' });
  await self.starter.run();
  self.failWith = null; self.t += 10 * MIN;
  self.timers.splice(0)[0].fn();
  await self.starter.current;
  assert.deepEqual(self.started, [{ key: 'ORBIT-1', tag: 'auto' }]);
});

test('Start on the row clears a failed ticket, its retry with it', async () => {
  const r = await rig({ failWith: 'No repository.' });
  await r.starter.run();
  await r.starter.clearFailed('ORBIT-1');
  r.tickets.add('ORBIT-1'); // his job
  r.t += 10 * MIN; await r.starter.run();
  assert.equal(r.attempts.length, 1);
});

test('ticketsWithFolders: a folder that is, or may be, the ticket\'s; anything it cannot read counts, unless it is older than the try', async () => {
  const dir = await tmp();
  const has = async (key = 'ORBIT-471', at = new Date().toISOString(), featuresDir = dir) => (await ticketsWithFolders({ featuresDir, entries: [{ key, at }] })).has(key);
  const put = async (name, files = {}) => { await fs.mkdir(path.join(dir, name), { recursive: true }); for (const [f, v] of Object.entries(files)) await fs.writeFile(path.join(dir, name, f), typeof v === 'string' ? v : JSON.stringify(v)); };
  assert.equal(await has(), false);
  await put('orbit-47-a', { 'options.json': { ticket: { key: 'ORBIT-47' } } });
  await put('by-hand', { 'options.json': { level: 1 }, 'status.json': { slug: 'by-hand' } });
  await put('.restarted');
  await put('empty-one');
  await fs.writeFile(path.join(dir, 'orbit-471-notes.txt'), 'a file, not a folder');
  assert.equal(await has(), false, 'none of these is ORBIT-471\'s');
  await put('orbit-471-x');
  assert.equal(await has(), true, 'its name');
  await put('w480-title');
  assert.equal(await has('ORBIT-480'), true, 'a repository\'s own naming, the options not written yet');
  assert.equal(await has('ORBIT-48'), false);
  await put('plain-title', { 'options.json': { ticket: { key: 'orbit-490' } } });
  assert.equal(await has('ORBIT-490'), true, 'its options');
  await put('from-terminal', { 'status.json': { ticket: { key: 'ORBIT-491' } } });
  assert.equal(await has('ORBIT-491'), true, 'its status');
  assert.deepEqual([...await ticketsWithFolders({ featuresDir: dir, entries: ['ORBIT-471', 'ORBIT-600', 'ORBIT-491'].map((key) => ({ key, at: new Date().toISOString() })) })].sort(), ['ORBIT-471', 'ORBIT-491'], 'several at once');
  assert.equal(await has('ORBIT-600'), false);
  await put('broken', { 'options.json': '{half' });
  assert.equal(await has('ORBIT-600'), true, 'a folder that can\'t be read may be it');
  assert.equal(await has('ORBIT-600', 'not a time'), true, 'a try whose time is not known');
  assert.equal(await has('ORBIT-600', new Date(Date.now() + 5 * MIN).toISOString()), true, 'made within ten minutes before the failure: may be that try\'s');
  assert.equal(await has('ORBIT-600', new Date(Date.now() + 11 * MIN).toISOString()), false, 'older than the try: another\'s');
  assert.equal(await has('ORBIT-471', new Date(Date.now() + 60 * MIN).toISOString()), true, 'one that is the ticket\'s counts at any age');
  assert.equal(await has('ORBIT-1', undefined, path.join(dir, 'nope')), true, 'no folder to look in: can\'t tell');
  assert.equal(await has('nonsense'), true);
  assert.equal((await ticketsWithFolders({ featuresDir: path.join(dir, 'nope'), entries: [] })).size, 0);
});
