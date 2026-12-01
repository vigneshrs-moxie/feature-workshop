// Hand-off nudges (lib/nudges.js): which one a job gets at each PR place, from its lane or its
// status.json, after the finish line or not, and dismissed. Invented jobs and PRs only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NUDGE_IDS, nudgesFor as nudgesOf } from '../lib/nudges.js';

// PR #2's reviewer comes from the repository's route (the runner reads it): an invented one here, unless a test says otherwise.
const NAMED = { name: 'Dana', login: 'dana-example' };
const nudgesFor = (c, l, o = {}) => nudgesOf(c, l, { pr2Reviewer: NAMED, ...o });

const URL1 = 'https://github.com/acme/portal/pull/141';
const URL2 = 'https://github.com/acme/portal/pull/142';
const pr = (number, state, extra = {}) => ({ number, url: number === 141 ? URL1 : URL2, state, review: null, checks: 'passing', mergedAt: null, ...extra });
const lane = (position, pr1, pr2) => ({ slug: 'a', position, reached: ['local', 'fork', 'org', 'staging', 'main'].indexOf(position), pr1, pr2 });
const card = (extra = {}) => ({ stage: 'review', prs: [], closed: null, ...extra });
const ids = (list) => list.map((n) => n.id);

test('the table: one nudge per PR place, in words, with a link or a sentence for the Foreman', () => {
  assert.deepEqual(NUDGE_IDS, ['pr1-merge', 'pr2-open', 'pr2-review', 'pr2-changes', 'pr2-merge', 'pr1-merged', 'pr2-merged']);
  const cases = [
    [lane('fork', pr(141, 'open', { checks: 'failing' }), null), 'pr1-merge', 'link', 'Self-review and merge PR #1 on GitHub', URL1],
    [lane('org', pr(141, 'merged'), null), 'pr2-open', 'ask', 'Open PR #2 to staging?', 'Please open PR #2 (org branch → staging).'],
    [lane('org', pr(141, 'merged'), pr(142, 'open', { review: 'review_required' })), 'pr2-review', 'ask', 'Ask Dana for a review?', 'Please request Dana’s review on PR #2.'],
    [lane('org', pr(141, 'merged'), pr(142, 'open', { review: null })), 'pr2-review', 'ask', 'Ask Dana for a review?', 'Please request Dana’s review on PR #2.'],
    // The reviewer asked for changes: asking again is wrong; the review is yours to read, the changes the Foreman's.
    [lane('org', pr(141, 'merged'), pr(142, 'open', { review: 'changes_requested' })), 'pr2-changes', 'link', 'Address Dana’s review on PR #2', URL2],
    [lane('org', pr(141, 'merged'), pr(142, 'open', { review: 'approved' })), 'pr2-merge', 'link', 'Merge PR #2 into staging on GitHub', URL2],
  ];
  for (const [l, id, kind, title, target] of cases) {
    const got = nudgesFor(card({ stage: l.pr2 || l.pr1?.state === 'merged' ? 'pr2' : 'pr1' }), l, { finishLine: 'main' });
    assert.equal(got.length, 1, id);
    const n = got[0];
    assert.equal(n.id, id);
    assert.equal(n.kind, kind);
    assert.equal(n.title, title);
    assert.ok(n.text.length > 20, 'says what it is about');
    if (kind === 'link') { assert.equal(n.link, target); assert.equal(n.action, null); } else { assert.equal(n.link, null); assert.deepEqual(n.action, { send: target }); }
    assert.equal(n.afterLine, false, 'the finish line is main: nothing is after it');
  }
  assert.match(nudgesFor(card(), lane('fork', pr(141, 'open', { checks: 'failing' }), null), { finishLine: 'main' })[0].text, /checks are failing/);
  assert.match(nudgesFor(card({ stage: 'pr2' }), lane('org', pr(141, 'merged'), pr(142, 'open', { review: 'changes_requested' })), { finishLine: 'main' })[0].text, /Dana asked for changes on PR #2 \(#142\)/);
});

test('sent ids are left out too: a nudge whose sentence went to the Foreman stays away while the PRs catch up', () => {
  const l = lane('org', pr(141, 'merged'), null);
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr2' }), l, { finishLine: 'main' })), ['pr2-open']);
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr2' }), l, { finishLine: 'main', sent: ['pr2-open'] })), []);
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr2' }), l, { finishLine: 'main', sent: 'pr2-open' })), ['pr2-open'], 'not a list: nothing sent');
  // Once PR #2 is open the record is harmless: the next nudge is a different id.
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr2' }), lane('org', pr(141, 'merged'), pr(142, 'open')), { finishLine: 'main', sent: ['pr2-open'] })), ['pr2-review']);
});

test('nothing before PR #1, once PR #2 is merged, past the pr2 stage, or on a dropped job', () => {
  assert.deepEqual(nudgesFor(card(), lane('local', null, null), { finishLine: 'main' }), []);
  assert.deepEqual(nudgesFor(card(), lane('fork', null, null), { finishLine: 'main' }), []);
  assert.deepEqual(nudgesFor(card(), lane('fork', pr(141, 'draft'), null), { finishLine: 'main' }), [], 'a draft PR #1 is not ready to merge');
  assert.deepEqual(nudgesFor(card({ stage: 'pr2' }), lane('org', pr(141, 'merged'), pr(142, 'draft')), { finishLine: 'main' }), [], 'a draft PR #2 is not ready for review');
  assert.deepEqual(nudgesFor(card({ stage: 'pr3' }), lane('staging', pr(141, 'merged'), pr(142, 'merged')), { finishLine: 'main' }), []);
  assert.deepEqual(nudgesFor(card({ stage: 'staging-qa' }), lane('org', pr(141, 'merged'), null), { finishLine: 'main' }), [], 'past pr2: no second PR #2');
  assert.deepEqual(nudgesFor(card({ stage: 'pr1', closed: { as: 'dropped', at: '2026-10-21T10:00:00Z' } }), lane('fork', pr(141, 'open'), null), { finishLine: 'main' }), []);
  assert.deepEqual(nudgesFor(null, null, {}), []);
});

test('falls back to status.json’s prs when the map has no lane; not_started is no PR', () => {
  const prs = [{ number: 1, label: 'fork → org branch', url: URL1, state: 'open' }, { number: 2, label: 'org branch → staging', url: null, state: 'not_started' }];
  const got = nudgesFor(card({ stage: 'pr1', prs }), null, { finishLine: 'main' });
  assert.deepEqual(ids(got), ['pr1-merge']);
  assert.equal(got[0].link, URL1);
  assert.match(got[0].text, /#1 \(#1\)/);
  const merged = [{ number: 1, url: URL1, state: 'merged' }, { number: 2, url: URL2, state: 'open' }];
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr2', prs: merged }), null, { finishLine: 'main' })), ['pr2-review']);
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr2', prs: [merged[0]] }), null, { finishLine: 'main' })), ['pr2-open']);
  // The lane wins over the record when both are there: merged on GitHub, open in the record.
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr1', prs }), lane('org', pr(141, 'merged'), null), { finishLine: 'main' })), ['pr1-merged']);
});

test('afterLine: a job past the finish line keeps its nudges, marked, whether the card or the setting says so', () => {
  const l = lane('org', pr(141, 'merged'), pr(142, 'open', { review: 'review_required' }));
  // The default line (PR #1 merged) is crossed: the nudge is after it.
  assert.equal(nudgesFor(card({ stage: 'pr2' }), l, { finishLine: 'pr1-merged' })[0].afterLine, true);
  assert.equal(nudgesFor(card({ stage: 'pr2' }), l, { finishLine: 'staging' })[0].afterLine, false);
  // A card that carries `finish` is believed as it is.
  assert.equal(nudgesFor(card({ stage: 'pr2', finish: { reached: true, at: null, by: 'pr1-merged', landed: null } }), l, { finishLine: 'main' })[0].afterLine, true);
  assert.equal(nudgesFor(card({ stage: 'pr2', finish: { reached: false, at: null, by: null, landed: null } }), l, { finishLine: 'pr1-open' })[0].afterLine, false);
  // Marked done by hand: after the line too.
  assert.equal(nudgesFor(card({ stage: 'pr1', closed: { as: 'done', at: '2026-10-21T10:00:00Z' } }), lane('fork', pr(141, 'open'), null), { finishLine: 'main' })[0].afterLine, true);
});

test('dismissed ids are left out; unknown ids in the list are harmless', () => {
  const l = lane('org', pr(141, 'merged'), pr(142, 'open'));
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr2' }), l, { finishLine: 'main', dismissed: ['pr2-review'] })), []);
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr2' }), l, { finishLine: 'main', dismissed: ['pr1-merge', 'nonsense'] })), ['pr2-review']);
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr2' }), l, { finishLine: 'main', dismissed: 'pr2-review' })), ['pr2-review'], 'not a list: nothing dismissed');
});

test('merged on GitHub while the Foreman still waits at that PR: a nudge to tell it, instead of the next step', () => {
  const at1 = nudgesFor(card({ stage: 'pr1', prs: [{ number: 141, url: URL1, state: 'open' }] }), lane('org', pr(141, 'merged'), null), { finishLine: 'main' });
  assert.deepEqual(ids(at1), ['pr1-merged']);
  assert.equal(at1[0].kind, 'ask');
  assert.match(at1[0].action.send, /PR #1 \(#141\) is already merged on GitHub/);
  assert.equal(at1[0].link, URL1);
  // The Foreman has caught up (status.json says merged): the usual next step.
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr1', prs: [{ number: 141, state: 'merged' }] }), lane('org', pr(141, 'merged'), null), { finishLine: 'main' })), ['pr2-open']);
  // Only from GitHub (the lane), never from status.json alone.
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr1', prs: [{ number: 141, state: 'merged' }] }), null, { finishLine: 'main' })), ['pr2-open']);
  const at2 = nudgesFor(card({ stage: 'pr2', prs: [{ state: 'merged' }, { number: 142, state: 'open' }] }), lane('staging', pr(141, 'merged'), pr(142, 'merged')), { finishLine: 'main' });
  assert.deepEqual(ids(at2), ['pr2-merged']);
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr1', prs: [{ state: 'open' }] }), lane('org', pr(141, 'merged'), null), { finishLine: 'main', sent: ['pr1-merged'] })), []);
});

test('a job with a review round: the four hand-offs the round covers are left out, the merged-on-GitHub ones stay', () => {
  const l = lane('org', pr(141, 'merged'), pr(142, 'open'));
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr2' }), l, { finishLine: 'main', inRound: true })), []);
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr2' }), l, { finishLine: 'main' })), ['pr2-review']);
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr1', prs: [{ number: 141, state: 'open' }] }), lane('fork', pr(141, 'open'), null), { finishLine: 'main', inRound: true })), []);
  const at2 = nudgesFor(card({ stage: 'pr2', prs: [{ state: 'merged' }, { number: 142, state: 'open' }] }), lane('staging', pr(141, 'merged'), pr(142, 'merged')), { finishLine: 'main', inRound: true });
  assert.deepEqual(ids(at2), ['pr2-merged']);
});

test('a new round on the map: status.json’s last-round PR #2 is not this round’s, so Open PR #2 is offered once the new PR #1 merged', () => {
  // Nov 18, orbit-463: #259 merged into staging last round; the follow-up's PR #1 is #276.
  const prs = [{ number: 1, url: URL1, state: 'merged' }, { number: 2, url: URL2, state: 'merged' }];
  const round = { ...lane('org', pr(141, 'merged'), null), newRound: true };
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr2', prs }), round, { finishLine: 'main' })), ['pr2-open']);
  // Without the mark the record still counts (older jobs GitHub's read does not return).
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr2', prs }), lane('org', pr(141, 'merged'), null), { finishLine: 'main' })), []);
});

test('the hotfix lane: PR #2 is opened into main after the preview, and once open the one nudge is to merge it yourself', () => {
  const hot = (position, pr1, pr2) => ({ ...lane(position, pr1, pr2), hotfix: true });
  const open = nudgesFor(card({ stage: 'pr2' }), hot('org', pr(141, 'merged'), null), { finishLine: 'main' });
  assert.deepEqual(ids(open), ['pr2-open']);
  assert.equal(open[0].title, 'Open PR #2 into main?');
  assert.match(open[0].text, /Vercel preview/);
  assert.match(open[0].action.send, /org hotfix branch → main\) with the hotfix PR template/);
  assert.doesNotMatch(open[0].action.send, /staging/);
  for (const review of [null, 'review_required', 'approved', 'changes_requested']) {
    const got = nudgesFor(card({ stage: 'pr2' }), hot('org', pr(141, 'merged'), pr(142, 'open', { review })), { finishLine: 'main' });
    assert.deepEqual(ids(got), ['pr2-merge'], String(review));
    assert.equal(got[0].title, 'Merge PR #2 into main on GitHub');
    assert.equal(got[0].link, URL2);
    assert.doesNotMatch(got[0].text, /Raj/);
  }
});

test('PR #2 into staging when the route names no reviewer (Orbit: "you merge it"): no review is asked for; green checks: merge it yourself', () => {
  const at = (extra) => nudgesFor(card({ stage: 'pr2' }), lane('org', pr(141, 'merged'), pr(142, 'open', extra)), { finishLine: 'main', pr2Reviewer: null });
  const green = at({ review: null, checks: 'passing' });
  assert.deepEqual(ids(green), ['pr2-merge']);
  assert.equal(green[0].title, 'Merge PR #2 into staging on GitHub');
  assert.equal(green[0].kind, 'link');
  assert.equal(green[0].link, URL2);
  assert.match(green[0].text, /checks are green\. Merge it on GitHub yourself; no one else’s approval is needed/);
  for (const checks of ['pending', 'failing', null]) assert.deepEqual(ids(at({ review: null, checks })), [], `checks ${checks}: nothing yet`);
  // A review someone left anyway still shows, in words that name nobody.
  const changes = at({ review: 'changes_requested' });
  assert.equal(changes[0].title, 'Address the review on PR #2');
  assert.match(changes[0].text, /^A reviewer asked for changes/);
  assert.equal(at({ review: 'approved', checks: 'pending' })[0].title, 'Merge PR #2 into staging on GitHub');
  // "you review it" is the same as nobody else.
  assert.deepEqual(ids(nudgesFor(card({ stage: 'pr2' }), lane('org', pr(141, 'merged'), pr(142, 'open')), { finishLine: 'main', pr2Reviewer: { name: 'you', you: true } })), ['pr2-merge']);
  // A repository without staging: PR #2 goes into main, and the words say so.
  assert.equal(at({ base: 'main' })[0].title, 'Merge PR #2 into main on GitHub');
  for (const n of [...green, ...changes]) assert.doesNotMatch(`${n.title} ${n.text}`, /Raj/);
});

test('PR #2 while the route is not known yet: no review asked for and no merge offered for an unapproved PR', () => {
  const at = (extra) => nudgesFor(card({ stage: 'pr2' }), lane('org', pr(141, 'merged'), pr(142, 'open', extra)), { finishLine: 'main', pr2Reviewer: undefined });
  assert.deepEqual(ids(at({ review: null })), []);
  assert.deepEqual(ids(at({ review: 'approved' })), ['pr2-merge']);
  assert.deepEqual(ids(at({ review: 'changes_requested' })), ['pr2-changes']);
});
