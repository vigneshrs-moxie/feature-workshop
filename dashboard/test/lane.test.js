// The lane a job's work takes to main (lib/lane.js): release, or hotfix for an urgent production bug.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LANES, LANE_CHOICES, laneFor, laneLine, laneDecidedOf, laneChoiceOf, laneUnsure, restartLane } from '../lib/lane.js';

test('lane: the lists', () => {
  assert.deepEqual(LANES, ['release', 'hotfix']);
  assert.deepEqual(LANE_CHOICES, ['auto', 'release', 'hotfix']);
  assert.equal(laneChoiceOf('hotfix'), 'hotfix');
  assert.equal(laneChoiceOf('main'), 'auto');
  assert.equal(laneChoiceOf(undefined), 'auto');
});

test('lane: auto puts a critical or high bug in the hotfix lane, by its severity', () => {
  for (const severity of ['critical', 'high']) {
    const d = laneFor({ kind: 'bug', severity, choice: 'auto' });
    assert.deepEqual(d, { lane: 'hotfix', by: 'severity', why: `ticket severity is ${severity}` });
  }
});

test('lane: auto keeps a medium or low bug, and one with no severity, in the release lane', () => {
  assert.deepEqual(laneFor({ kind: 'bug', severity: 'medium' }), { lane: 'release', by: 'severity', why: 'ticket severity is medium' });
  assert.deepEqual(laneFor({ kind: 'bug', severity: 'low' }), { lane: 'release', by: 'severity', why: 'ticket severity is low' });
  for (const severity of [null, undefined, '', 'URGENT', 3]) {
    const d = laneFor({ kind: 'bug', severity });
    assert.equal(d.lane, 'release');
    assert.equal(d.by, 'default');
    assert.match(d.why, /not known/);
  }
});

test('lane: a feature is always release, even when it asks for hotfix', () => {
  assert.equal(laneFor({ kind: 'feature', severity: 'critical' }).lane, 'release');
  const asked = laneFor({ kind: 'feature', severity: 'critical', choice: 'hotfix' });
  assert.equal(asked.lane, 'release');
  assert.equal(asked.by, 'you');
  assert.match(asked.why, /feature never goes in the hotfix lane/);
});

test('lane: your choice wins over the severity on a bug', () => {
  assert.deepEqual(laneFor({ kind: 'bug', severity: 'low', choice: 'hotfix' }), { lane: 'hotfix', by: 'you', why: 'you chose the hotfix lane' });
  assert.deepEqual(laneFor({ kind: 'bug', severity: 'critical', choice: 'release' }), { lane: 'release', by: 'you', why: 'you chose the release lane' });
  // Orbit down: severity unknown, the start asked for hotfix.
  assert.equal(laneFor({ kind: 'bug', severity: null, choice: 'hotfix' }).lane, 'hotfix');
  // Anything else as a choice reads as auto.
  assert.equal(laneFor({ kind: 'bug', severity: 'high', choice: 'sideways' }).lane, 'hotfix');
});

test('lane: the Foreman’s line', () => {
  const hot = laneLine(laneFor({ kind: 'bug', severity: 'high' }), 'hotfix/orbit-12-dial-drops');
  assert.match(hot, /^Lane: hotfix \(ticket severity is high\)\. Branch hotfix\/orbit-12-dial-drops, from moxie\/main\./);
  assert.match(hot, /Vercel preview/);
  assert.match(hot, /PR #2 goes into main with the hotfix template, never into staging/);
  assert.match(hot, /exists only on staging it is not a hotfix: stop and ask/);
  assert.equal(laneLine(laneFor({ kind: 'feature' })), 'Lane: release. PR #2 goes into staging; the Monday release takes it to main.');
  assert.match(laneLine(laneFor({ kind: 'bug', choice: 'release' })), /^Lane: release \(you chose the release lane\)\./);
  assert.equal(laneLine(null), null);
  assert.equal(laneLine({ lane: 'sideways' }), null);
});

test('lane: a decided lane read back from options.json', () => {
  assert.deepEqual(laneDecidedOf({ lane: 'hotfix', by: 'severity', why: 'ticket severity is high' }), { lane: 'hotfix', by: 'severity', why: 'ticket severity is high' });
  assert.deepEqual(laneDecidedOf({ lane: 'release', by: 'someone' }), { lane: 'release', by: 'default', why: '' });
  assert.equal(laneDecidedOf({ lane: 'main' }), null);
  assert.equal(laneDecidedOf('hotfix'), null);
  assert.equal(laneDecidedOf(null), null);
});

test('lane: what a card shows: a hotfix and why, else nothing', async () => {
  const { hotfixView } = await import('../lib/lane.js');
  assert.deepEqual(hotfixView({ lane_decided: { lane: 'hotfix', by: 'severity', why: 'ticket severity is critical' } }, 'hotfix/orbit-1-x'), { why: 'ticket severity is critical' });
  assert.equal(hotfixView({ lane_decided: { lane: 'release', by: 'default', why: '' } }, 'hotfix/orbit-1-x'), null, 'the decided lane wins');
  assert.deepEqual(hotfixView(null, 'hotfix/orbit-1-x'), { why: 'its branch is a hotfix/ branch' });
  assert.equal(hotfixView(null, 'fix/orbit-1-x'), null);
  assert.equal(hotfixView(undefined, null), null);
});

test('lane: a job with no Orbit ticket is never a hotfix, whatever it asks', () => {
  assert.deepEqual(laneFor({ kind: 'bug', choice: 'hotfix', ticket: false }), { lane: 'release', by: 'no-ticket', why: 'the hotfix lane needs an Orbit ticket' });
  assert.deepEqual(laneFor({ kind: 'bug', severity: 'critical', ticket: false }), { lane: 'release', by: 'no-ticket', why: 'the hotfix lane needs an Orbit ticket' });
  assert.equal(laneFor({ kind: 'bug', choice: 'release', ticket: false }).by, 'you');
  assert.match(laneLine(laneFor({ kind: 'bug', ticket: false }), null, { kind: 'bug' }), /^Lane: release \(the hotfix lane needs an Orbit ticket\)\./);
  assert.equal(laneUnsure(laneFor({ kind: 'bug', ticket: false }), 'bug'), false, 'not unsure: no ticket, no hotfix');
  assert.equal(laneDecidedOf({ lane: 'release', by: 'no-ticket', why: 'x' }).by, 'no-ticket');
});

test('lane: a bug whose severity could not be read is release, and the Foreman is told to stop and ask', () => {
  const d = laneFor({ kind: 'bug', severity: null });
  assert.equal(laneUnsure(d, 'bug'), true);
  assert.equal(laneUnsure(d, 'feature'), false);
  assert.equal(laneUnsure(laneFor({ kind: 'feature' }), 'feature'), false);
  assert.equal(laneUnsure(laneFor({ kind: 'bug', severity: 'low' }), 'bug'), false);
  assert.equal(laneLine(d, null, { kind: 'bug' }), 'Lane: release (the ticket\'s severity could not be read; if this is a critical or high production bug, stop and ask before the branch exists). PR #2 goes into staging; the Monday release takes it to main.');
  // A feature's default says nothing more.
  assert.equal(laneLine(laneFor({ kind: 'feature' }), null, { kind: 'feature' }), 'Lane: release. PR #2 goes into staging; the Monday release takes it to main.');
});

test('lane: a restart keeps the old lane only when the new read gives nothing to go on', () => {
  const unread = laneFor({ kind: 'bug', severity: null });
  const oldHot = { lane: 'hotfix', by: 'severity', why: 'ticket severity is high' };
  assert.deepEqual(restartLane(unread, oldHot), { lane: 'hotfix', by: 'kept', why: 'kept from before the restart: ticket severity is high' });
  // Kept twice says the first why, not "kept from before the restart" twice.
  assert.deepEqual(restartLane(unread, restartLane(unread, oldHot)), { lane: 'hotfix', by: 'kept', why: 'kept from before the restart: ticket severity is high' });
  // The new read decided, or you did: that wins.
  const low = laneFor({ kind: 'bug', severity: 'low' });
  assert.deepEqual(restartLane(low, oldHot), low);
  const chosen = laneFor({ kind: 'bug', choice: 'release' });
  assert.deepEqual(restartLane(chosen, oldHot), chosen);
  // Nothing worth keeping: no old decision, or one that was itself only a default.
  assert.deepEqual(restartLane(unread, null), unread);
  assert.deepEqual(restartLane(unread, { lane: 'release', by: 'default', why: '' }), unread);
  assert.equal(laneLine(restartLane(unread, oldHot), 'hotfix/orbit-1-x', { kind: 'bug' }).startsWith('Lane: hotfix (kept from before the restart: ticket severity is high)'), true);
});
