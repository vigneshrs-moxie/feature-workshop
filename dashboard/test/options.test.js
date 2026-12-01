import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { normalize, defaultsFor, skippedFor, describeOptions, readOptions, writeOptions, writeAutoOption, FLOWS, LEVELS, flowFor, levelFor, foremanModel, levelsForClient, levelChangeLine, optionsAtLevel, currentModel, OPUS, FABLE, SONNET, HAIKU } from '../lib/options.js';
import { buildThread } from '../lib/thread.js';
import { workflowSettings } from '../lib/state.js';

test('job options: flows bring their defaults; your choices win', () => {
  const quick = normalize({ flow: 'quick' });
  assert.deepEqual(quick.skip, ['clarify', 'spec', 'refine', 'wireframe', 'investigate', 'spec-update']);
  assert.deepEqual(quick.reviewers, ['feature-reviewer']);
  assert.equal(quick.manual_test, true);
  assert.deepEqual(normalize({ flow: 'large' }).fable_checks, ['plan', 'review'], 'large asks Fable for second looks; the Foreman stays Opus');
  for (const [id, f] of Object.entries(FLOWS)) assert.equal(f.model, OPUS, `no flow (${id}) defaults to a Fable Foreman`);
  assert.equal(normalize({ flow: 'nonsense' }).flow, 'auto');

  const mine = normalize({ flow: 'small', skip: ['review', 'bogus'], reviewers: ['feature-review-permissions', 'nope'], fable_checks: ['plan'], review_rounds: 2, notes: ' keep it small ' });
  assert.deepEqual(mine.skip, ['review'], 'unknown stages are dropped');
  assert.deepEqual(mine.reviewers, ['feature-review-permissions']);
  assert.equal(mine.review_rounds, 2);
  assert.deepEqual(mine.fable_checks, ['plan'], 'Fable checks can be asked for on a small job');
  assert.equal(mine.notes, 'keep it small');
  assert.ok(normalize({ reviewers: [] }).skip.includes('review'), 'no reviewers means no review stage');
});

test('job options: screens and clarify follow the job’s own choice, else Settings → Workflow, else Auto', () => {
  assert.deepEqual([normalize({}).wireframes, normalize({}).clarify], ['auto', 'auto']);
  const fromSettings = normalize({ level: 2 }, { workflow: { finishLine: 'main', wireframes: 'always', clarify: 'off' } });
  assert.equal(fromSettings.wireframes, 'always');
  assert.equal(fromSettings.clarify, 'off');
  const own = normalize({ level: 2, wireframes: 'off', clarify: 'sometimes' }, { workflow: { wireframes: 'always', clarify: 'always' } });
  assert.equal(own.wireframes, 'off', 'the job’s choice wins');
  assert.equal(own.clarify, 'always', 'an unknown value falls back to the default for new jobs');
  const kept = normalize({ level: 3 }, { previous: { ...own, level: 2 } });
  assert.equal(kept.wireframes, 'off', 'a later edit keeps what the job had');
  assert.equal(optionsAtLevel(own, 0).wireframes, 'off');
  assert.ok(describeOptions(own).includes('Screens (wireframes): off.'));
  assert.ok(!describeOptions(normalize({})).some((l) => l.startsWith('Screens')), 'Auto says nothing');
  // Run as a stack (packet K2): New job's tick, kept with the job's options, told to the Foreman.
  const stacked = normalize({ level: 3, stack: true });
  assert.equal(stacked.stack, true);
  assert.ok(describeOptions(stacked).some((l) => l.startsWith('Run as a stack: the human asked for one. You are its coordinator (stack.md)')));
  assert.equal(normalize({ level: 3 }, { previous: stacked }).stack, true, 'kept when the options are saved again');
  assert.equal(normalize({ level: 3, stack: false }, { previous: stacked }).stack, undefined, 'and can be taken off');
  assert.ok(!describeOptions(normalize({ level: 3 })).some((l) => l.startsWith('Run as a stack')));
  assert.deepEqual(workflowSettings({ finishLine: 'main', wireframes: 'off', clarify: 'nope' }), { finishLine: 'main', wireframes: 'off', clarify: 'auto', autoLevel: false, inboxSuggest: true, autoEffort: 'medium', autoStart: { on: false, tag: '', max: 5 }, autoLock: true, autoLockRecord: false });
  assert.deepEqual(workflowSettings(undefined), { finishLine: 'pr1-merged', wireframes: 'auto', clarify: 'auto', autoLevel: false, inboxSuggest: true, autoEffort: 'medium', autoStart: { on: false, tag: '', max: 5 }, autoLock: true, autoLockRecord: false });
});

test('job options: the clarify and wireframe stages follow their fields; L0 and L1 skip both by default', () => {
  assert.ok(LEVELS[0].skip.includes('clarify') && LEVELS[0].skip.includes('wireframe'), 'L0 never runs them');
  assert.ok(LEVELS[1].skip.includes('clarify') && LEVELS[1].skip.includes('wireframe'), 'L1 only when asked');
  assert.ok(!LEVELS[2].skip.includes('clarify') && !LEVELS[2].skip.includes('wireframe') && !LEVELS[3].skip.includes('wireframe'), 'L2 and L3 run both');
  // Always takes the stage out of the skip list (L1: asked for); Off puts it in (L2); Auto leaves the level's choice.
  assert.deepEqual(normalize({ level: 1, wireframes: 'always', clarify: 'always' }).skip, ['spec', 'refine', 'investigate', 'spec-update']);
  assert.deepEqual(normalize({ level: 2, wireframes: 'off', clarify: 'off' }).skip, ['clarify', 'refine', 'wireframe']);
  assert.deepEqual(normalize({ level: 2 }).skip, ['refine']);
  assert.deepEqual(normalize({ level: 1 }).skip, ['clarify', 'spec', 'refine', 'wireframe', 'investigate', 'spec-update']);
  assert.ok(normalize({ level: 0, wireframes: 'always' }).skip.includes('wireframe'), 'never at L0, whatever the field says');
  // The Settings → Workflow default for new jobs drives the stage the same way.
  assert.deepEqual(normalize({ level: 1 }, { workflow: { wireframes: 'always', clarify: 'auto' } }).skip, ['clarify', 'spec', 'refine', 'investigate', 'spec-update']);
  // The skip list and the levels' hints name them.
  assert.ok(describeOptions(normalize({ level: 2, clarify: 'off' })).some((l) => l.includes('Clarify (questions before the spec)')));
  assert.ok(LEVELS[2].hint.includes('Clarify') && LEVELS[2].hint.includes('screens'));
});

test('job options: documents you already have skip their stage and must exist', () => {
  const exists = (p) => p === '/plans/spec.md';
  const o = normalize({ flow: 'small', provided: { spec: '/plans/spec.md' } }, { exists });
  assert.equal(o.provided.spec, '/plans/spec.md');
  assert.ok(o.skip.includes('spec') && o.skip.includes('refine'));
  assert.throws(() => normalize({ provided: { plan: 'relative/plan.md' } }, { exists }), /full path/);
  assert.throws(() => normalize({ provided: { plan: '/missing.md' } }, { exists }), /no file/);
});

test('job options: skipped stages, the plain summary, and the file round trip', async () => {
  assert.deepEqual(skippedFor('small', null), ['refine']);
  assert.deepEqual(skippedFor('quick', null).sort(), ['clarify', 'investigate', 'refine', 'spec', 'spec-update', 'wireframe']);
  assert.deepEqual(skippedFor('large', { skip: ['review'] }), ['review']);
  const lines = describeOptions(defaultsFor('quick'));
  assert.equal(lines[0], 'Level: L1 Small (quick flow).');
  assert.ok(lines.some((l) => /tests it by hand/.test(l)));
  assert.equal(describeOptions(defaultsFor('auto'))[0], 'Flow: Let the Foreman decide.', 'no level yet: today’s flow line');

  const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'workshop-options-')), 'job');
  await writeOptions(dir, normalize({ flow: 'quick' }), { title: 'Fix the thing', repo: '/r', kind: 'bug', evil: 'x' });
  const back = await readOptions(dir);
  assert.equal(back.flow, 'quick');
  assert.equal(back.title, 'Fix the thing');
  assert.equal(back.evil, undefined, 'only title, repo and kind ride along');
  assert.equal(await readOptions(path.join(dir, 'missing')), null);
  await fs.rm(path.dirname(dir), { recursive: true, force: true });
});

test('levels: four of them, each with a hint, and the flow an old skill reads', () => {
  assert.deepEqual(LEVELS.map((l) => `L${l.level} ${l.name}`), ['L0 Tweak', 'L1 Small', 'L2 Standard', 'L3 Large']);
  for (const l of LEVELS) {
    assert.ok(l.hint.length > 10, `L${l.level} has a one-line hint`);
    assert.equal(l.models.foreman, OPUS, `L${l.level}: the Foreman is Opus`);
  }
  assert.equal(LEVELS[0].models.build, SONNET, 'L0 builds on Sonnet');
  assert.deepEqual([0, 1, 2, 3].map(flowFor), ['quick', 'quick', 'small', 'large']);
  assert.equal(flowFor(7), 'auto');
  assert.deepEqual(['quick', 'small', 'large', 'auto', 'bogus'].map(levelFor), [1, 2, 3, null, null]);
});

test('job options: a level brings its defaults and keeps flow in step with it', () => {
  const l0 = normalize({ level: 0 });
  assert.equal(l0.level, 0);
  assert.equal(l0.flow, 'quick');
  assert.ok(['plan', 'test', 'review'].every((s) => l0.skip.includes(s)), 'L0: one build, no plan, tester or reviewers');
  assert.deepEqual(l0.reviewers, []);
  assert.deepEqual(l0.models, { foreman: OPUS, build: SONNET, checks: SONNET });

  const l3 = normalize({ level: 3, flow: 'quick' });
  assert.equal(l3.flow, 'large', 'the level wins over a flow that disagrees');
  assert.deepEqual(l3.fable_checks, ['plan', 'review']);
  assert.equal(l3.models.foreman, OPUS);

  assert.equal(normalize({ level: '2' }).level, 2, 'a level from a form field');
  assert.equal(normalize({ flow: 'small' }).level, 2, 'a v1 flow maps to its level');
  assert.equal(normalize({ flow: 'auto' }).level, null, 'auto: no level yet, the rules and the Foreman suggest one');
  assert.equal(normalize({}).level, null);
  assert.throws(() => normalize({ level: 4 }), /L0, L1, L2 or L3/);
  assert.throws(() => normalize({ level: 1.5 }), /L0, L1, L2 or L3/);

  // A page that only knows flows (the classic one) keeps the level when its flow still matches.
  assert.equal(normalize({ flow: 'quick' }, { previous: { level: 0, flow: 'quick' } }).level, 0);
  assert.equal(normalize({ flow: 'small' }, { previous: { level: 0, flow: 'quick' } }).level, 2, 'a new flow picks its own level');
  assert.equal(normalize({ level: 1 }, { previous: { level: 0 } }).level, 1);
});

test('job options: models must be ones the crew knows; review rounds go up to 3', () => {
  const o = normalize({ level: 2, models: { build: SONNET, checks: HAIKU, extra: 'x' } });
  assert.deepEqual(o.models, { foreman: OPUS, build: SONNET, checks: HAIKU });
  assert.equal(normalize({ level: 2, models: { foreman: FABLE } }).models.foreman, FABLE, 'you can still ask for Fable yourself');
  assert.throws(() => normalize({ models: { build: 'gpt-9' } }), /isn’t a model/);
  assert.throws(() => normalize({ level: 2, models: { foreman: SONNET } }), /for the Foreman/, 'the Foreman runs only on the models offered for it');
  assert.equal(normalize({ level: 2, models: { build: SONNET } }).models.build, SONNET, 'Sonnet is fine for the build');
  assert.equal(normalize({ review_rounds: 3 }).review_rounds, 3);
  assert.equal(normalize({ review_rounds: 4 }).review_rounds, 1, '4 rounds is not allowed; the default stands');
  assert.equal(normalize({ review_rounds: 0 }).review_rounds, 1);
});

test('job options: L3 never starts a Fable Foreman', () => {
  const allowed = [OPUS, FABLE, HAIKU];
  assert.equal(foremanModel(undefined, normalize({ level: 3 }), allowed), OPUS);
  assert.equal(foremanModel(undefined, normalize({ flow: 'large' }), allowed), OPUS, 'nor does the large flow');
  assert.equal(foremanModel('nonsense', normalize({ level: 3 }), allowed), OPUS);
  assert.equal(foremanModel(undefined, null, allowed), OPUS);
  assert.equal(foremanModel(HAIKU, normalize({ level: 3 }), allowed), HAIKU, 'the model you pick wins');
  assert.equal(foremanModel(SONNET, normalize({ level: 1 }), allowed), OPUS, 'only models offered for the Foreman can be picked');
  assert.equal(foremanModel(undefined, { models: { foreman: SONNET } }, allowed), OPUS, 'nor named in options.json');
  assert.equal(foremanModel(undefined, { models: { foreman: HAIKU } }, allowed), HAIKU);
  assert.equal(foremanModel(undefined, { models: { foreman: SONNET } }), OPUS, 'the default list is the Foreman list');
});

test('job options: a resave that sends no models keeps the job’s own while the level stays', () => {
  const previous = normalize({ level: 2, models: { build: SONNET, checks: HAIKU, foreman: FABLE } });
  // The classic page: a flow, no level, no models.
  const resaved = normalize({ flow: 'small', review_rounds: 2 }, { previous });
  assert.equal(resaved.level, 2);
  assert.deepEqual(resaved.models, { foreman: FABLE, build: SONNET, checks: HAIKU });
  assert.equal(resaved.review_rounds, 2);
  assert.deepEqual(normalize({ level: 2 }, { previous }).models, previous.models, 'same level, no models sent');
  // A new level brings its own models; models sent win.
  assert.deepEqual(normalize({ flow: 'large' }, { previous }).models, LEVELS[3].models);
  assert.equal(normalize({ level: 2, models: { build: OPUS } }, { previous }).models.build, OPUS);
  // Anything odd in the old file isn't carried over.
  assert.equal(normalize({ level: 2 }, { previous: { level: 2, models: { foreman: SONNET, build: 'gpt-9' } } }).models.foreman, OPUS);
  assert.equal(normalize({ level: 2 }, { previous: { level: 2, models: { foreman: SONNET, build: 'gpt-9' } } }).models.build, LEVELS[2].models.build);
});

test('optionsAtLevel: manual test and models follow the new level unless they were the job’s own choice', () => {
  const exists = () => true;
  // L0 → L1 with L0's defaults (Sonnet build and checks, no manual test): L1's Opus build and your own testing.
  const l0 = normalize({ level: 0, notes: 'Tiny.', review_rounds: 2 });
  const up = optionsAtLevel(l0, 1, { exists });
  assert.equal(up.level, 1);
  assert.equal(up.flow, 'quick');
  assert.deepEqual(up.models, LEVELS[1].models, 'L0’s default models give way to L1’s');
  assert.equal(up.manual_test, true, 'L1 tests by hand by default');
  assert.deepEqual(up.skip, LEVELS[1].skip);
  assert.deepEqual(up.reviewers, LEVELS[1].reviewers);
  assert.equal(up.notes, 'Tiny.');
  assert.equal(up.review_rounds, 2);
  // L1 → L0 with L1's defaults: back to L0's Sonnet build and no manual test.
  const down = optionsAtLevel(normalize({ level: 1 }), 0, { exists });
  assert.deepEqual(down.models, LEVELS[0].models);
  assert.equal(down.manual_test, false);
  assert.deepEqual(down.skip, LEVELS[0].skip);
  // Your own choices (differing from the old level's default) are kept either way.
  const mine = normalize({ level: 1, manual_test: false, models: { build: SONNET, checks: HAIKU } });
  const kept = optionsAtLevel(mine, 0, { exists });
  assert.deepEqual(kept.models, { foreman: OPUS, build: SONNET, checks: HAIKU });
  assert.equal(kept.manual_test, false);
  const mineUp = optionsAtLevel(normalize({ level: 0, manual_test: true, models: { build: HAIKU } }), 1, { exists });
  assert.equal(mineUp.manual_test, true);
  assert.equal(mineUp.models.build, HAIKU, 'your Haiku build stays');
  assert.equal(mineUp.models.checks, LEVELS[1].models.checks, 'L0’s default checks model gives way');
  // A job with no level yet compares with its flow's defaults; documents given earlier needn't exist now.
  const auto = optionsAtLevel({ ...defaultsFor('auto'), provided: { plan: '/gone/plan.md' } }, 2, { exists: () => false });
  assert.deepEqual(auto.models, LEVELS[2].models);
  assert.deepEqual(auto.provided, { plan: '/gone/plan.md' });
  assert.ok(auto.skip.includes('plan'));
  assert.deepEqual(optionsAtLevel(null, 3, { exists }).fable_checks, ['plan', 'review']);
});

test('levels for the page: each with its hint, models, skipped stages and reviewers', () => {
  const list = levelsForClient();
  assert.deepEqual(list.map((l) => l.label), ['L0 Tweak', 'L1 Small', 'L2 Standard', 'L3 Large']);
  assert.deepEqual(list[1].reviewers, ['feature-reviewer']);
  assert.equal(list[2].reviewers, 'auto');
  assert.ok(list[0].skip.includes('plan') && !list[3].skip.length);
  list[0].skip.push('x');
  assert.ok(!LEVELS[0].skip.includes('x'), 'a copy, not the table itself');
  // Whether you try it yourself and the Fable points, for the page's "L1→L2 adds: …" line.
  assert.deepEqual(list.map((l) => l.manualTest), [false, true, true, true]);
  assert.deepEqual(list[3].fable, ['plan', 'review']);
  list[3].fable.push('x');
  assert.ok(!LEVELS[3].fable.includes('x'), 'a copy');
});

test('levels: an options change that moves the level says so in the conversation', () => {
  assert.equal(levelChangeLine(1, 2), 'Level changed from L1 Small to L2 Standard.');
  assert.equal(levelChangeLine(null, 3), 'Level changed from none yet to L3 Large.');
  assert.equal(levelChangeLine(2, null), 'Level changed from L2 Standard to none (the Foreman suggests one).');
  assert.equal(levelChangeLine(2, 2), null, 'same level');
  assert.equal(levelChangeLine(undefined, 2), null, 'an older audit line: the level before isn’t known');
  const options = normalize({ level: 3 });
  const [changed, kept, old] = buildThread({ audit: [
    { at: '2026-10-16T10:00:00Z', action: 'options', slug: 'a', options, was: 2 },
    { at: '2026-10-16T10:01:00Z', action: 'options', slug: 'a', options, was: 3 },
    { at: '2026-10-16T10:02:00Z', action: 'options', slug: 'a', options },
  ] });
  assert.equal(changed.text, 'You changed how this job runs (from the next stage): Level changed from L2 Standard to L3 Large. Level: L3 Large (large flow). Reviewers: Head inspector, Locksmith, Gauge, Stickler, Fuse, Mason, Stopwatch, Painter, at most 1 fix round. The human tests it by hand on their computer before review. Fable checks: Before you approve the plan, When the review is wrapped up.');
  assert.ok(kept.text.startsWith('You changed how this job runs (from the next stage): Level: L3 Large'));
  assert.ok(old.text.startsWith('You changed how this job runs (from the next stage): Level: L3 Large'));
});

test('Fable 5.2 replaces 5.1: a job or session still naming an older Fable runs on the current one', async () => {
  assert.equal(FABLE, 'claude-fable-5-2');
  assert.equal(currentModel('claude-fable-5-1'), FABLE);
  assert.equal(currentModel('claude-fable-5'), FABLE);
  assert.equal(currentModel(OPUS), OPUS);
  assert.equal(currentModel(null), null);
  const allowed = ['claude-opus-5-5', FABLE, 'claude-haiku-5-5'];
  assert.equal(foremanModel('claude-fable-5-1', normalize({ level: 2 }), allowed), FABLE, 'a page still asking for 5.1 gets 5.2');
  assert.equal(foremanModel(undefined, { models: { foreman: 'claude-fable-5-1' } }, allowed), FABLE);
  // Saving options sent with 5.1 (an open page from before) stores 5.2 rather than refusing them.
  assert.equal(normalize({ level: 2, models: { build: 'claude-fable-5-1' } }).models.build, FABLE);
  assert.equal(normalize({ level: 2 }, { previous: { level: 2, models: { foreman: 'claude-fable-5-1', build: OPUS, checks: SONNET } } }).models.foreman, FABLE);
  assert.equal(optionsAtLevel({ ...normalize({ level: 1 }), models: { foreman: OPUS, build: 'claude-fable-5-1', checks: OPUS } }, 2).models.build, FABLE);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-fable-'));
  try {
    await fs.writeFile(path.join(dir, 'options.json'), JSON.stringify({ schema_version: 2, level: 3, models: { foreman: 'claude-fable-5-1', build: 'claude-fable-5-1', checks: SONNET } }));
    assert.deepEqual((await readOptions(dir)).models, { foreman: FABLE, build: FABLE, checks: SONNET });
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('job options: the whole job on Fable puts every model on it, and stays through level changes until turned off', () => {
  assert.equal(normalize({ level: 2 }).all_fable, false, 'off unless asked for');
  const on = normalize({ level: 1, all_fable: true, models: { build: SONNET } });
  assert.equal(on.all_fable, true);
  assert.deepEqual(on.models, { foreman: FABLE, build: FABLE, checks: FABLE }, 'every role is Fable, whatever else was sent');
  assert.equal(foremanModel(OPUS, on, [OPUS, FABLE, HAIKU]), FABLE, 'the Foreman starts on Fable even if Opus was picked');
  assert.equal(foremanModel(OPUS, on, [OPUS, HAIKU]), OPUS, 'unless Fable isn’t offered at all');
  const resaved = normalize({ level: 1 }, { previous: on });
  assert.equal(resaved.all_fable, true, 'a page that doesn’t know the switch keeps it');
  assert.deepEqual(resaved.models, on.models);
  const moved = optionsAtLevel(on, 3);
  assert.equal(moved.level, 3);
  assert.equal(moved.all_fable, true, 'a level change keeps it');
  assert.deepEqual(moved.models, { foreman: FABLE, build: FABLE, checks: FABLE });
  const off = normalize({ level: 1, all_fable: false, models: { foreman: OPUS, build: OPUS, checks: OPUS } }, { previous: on });
  assert.equal(off.all_fable, false);
  assert.deepEqual(off.models, { foreman: OPUS, build: OPUS, checks: OPUS });
  // The Foreman is told, in its first message and after every options change.
  assert.ok(describeOptions(on).some((l) => /^Whole job on Fable 5\.2: .*every dispatch passes model: fable.*every review lens/.test(l)));
  assert.ok(!describeOptions(normalize({ level: 1 })).some((l) => /Whole job on Fable/.test(l)));
});

test('job options: describeOptions leads with the level', () => {
  const lines = describeOptions(normalize({ level: 2 }));
  assert.equal(lines[0], 'Level: L2 Standard (small flow).');
  assert.ok(lines.some((l) => l.startsWith('Reviewers:')) && lines.some((l) => l.startsWith('Fable checks:')), 'the old lines follow');
  assert.equal(describeOptions(normalize({ level: 0 }))[0], 'Level: L0 Tweak (quick flow).');
});

test('job options: schema 2 is written with every v1 field; schema 1 files still load', async () => {
  const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'workshop-options-v2-')), 'job');
  const from = { id: 'abc', chain: ['abc'], mode: 'summary', branch: null, cwd: '/r' };
  await writeOptions(dir, normalize({ level: 2, notes: 'n' }), { title: 'T', repo: '/r', kind: 'feature', from_session: from });
  const written = JSON.parse(await fs.readFile(path.join(dir, 'options.json'), 'utf8'));
  assert.equal(written.schema_version, 2);
  for (const k of ['flow', 'skip', 'provided', 'reviewers', 'review_rounds', 'manual_test', 'fable_checks', 'notes', 'kind', 'title', 'repo', 'from_session', 'updated_at']) {
    assert.ok(k in written, `schema 2 still carries ${k}`);
  }
  assert.equal(written.flow, 'small');
  assert.equal(written.level, 2);
  assert.deepEqual(Object.keys(written.models).sort(), ['build', 'checks', 'foreman']);

  // A job started before levels: schema 1, a flow and no level or models.
  const old = path.join(path.dirname(dir), 'old-job');
  await fs.mkdir(old);
  await fs.writeFile(path.join(old, 'options.json'), JSON.stringify({
    schema_version: 1, flow: 'quick', skip: ['spec', 'refine', 'investigate', 'spec-update'], provided: {}, reviewers: ['feature-reviewer'],
    review_rounds: 2, manual_test: true, fable_checks: [], notes: '', title: 'Old', repo: '/r', kind: 'bug', updated_at: '2026-10-10T10:00:00Z',
  }));
  const back = await readOptions(old);
  assert.equal(back.schema_version, 1, 'read as it is; rewritten as schema 2 only when saved');
  assert.equal(back.level, 1, 'quick flow is L1');
  assert.equal(back.review_rounds, 2);
  assert.equal(back.models.foreman, OPUS);
  assert.equal(describeOptions(back)[0], 'Level: L1 Small (quick flow).');
  const again = normalize(back, { previous: back });
  assert.equal(again.level, 1);
  assert.equal(again.flow, 'quick');
  assert.equal(again.schema_version, 2);
  assert.equal(again.review_rounds, 2);

  await fs.writeFile(path.join(old, 'options.json'), JSON.stringify({ schema_version: 1, flow: 'auto', skip: [], reviewers: 'auto', review_rounds: 1, manual_test: false, fable_checks: [] }));
  assert.equal((await readOptions(old)).level, null, 'an auto job has no level yet');
  assert.equal(describeOptions(await readOptions(old))[0], 'Flow: Let the Foreman decide.');
  await fs.rm(path.dirname(dir), { recursive: true, force: true });
});

test('job options: a document the job already had is kept when saved again, even if it moved; a new one must exist', () => {
  const nowhere = () => false;
  const previous = { level: 2, provided: { plan: '/tmp/fw-test/moved-plan.md' } };
  const again = normalize({ level: 2, provided: { plan: '/tmp/fw-test/moved-plan.md' } }, { previous, exists: nowhere });
  assert.equal(again.provided.plan, '/tmp/fw-test/moved-plan.md');
  assert.ok(again.skip.includes('plan'), 'it still skips its stage');
  assert.throws(() => normalize({ level: 2, provided: { spec: '/tmp/fw-test/new-spec.md' } }, { previous, exists: nowhere }), /Spec: there’s no file at/);
  assert.throws(() => normalize({ level: 2, provided: { plan: '/tmp/fw-test/moved-plan.md' } }, { exists: nowhere }), /no file at/, 'without the earlier options it is checked');
});

test('auto survives normalize at every level', async () => {
  const since = '2026-11-10T09:00:00.000Z';
  for (const level of [0, 1, 2, 3]) {
    const o = normalize({ level, auto: true, auto_since: since });
    assert.equal(o.auto, true, `L${level}`);
    assert.equal(o.auto_since, since, `L${level}`);
  }
  const none = normalize({ auto: true, auto_since: since });
  assert.deepEqual([none.level, none.auto, none.auto_since], [null, true, since], 'no level yet: kept');
  for (const v of ['true', 1, {}, false, null]) assert.equal('auto' in normalize({ level: 1, auto: v, auto_since: since }), false, `auto: ${JSON.stringify(v)}`);
  assert.equal('auto_since' in normalize({ level: 1, auto_since: since }), false, 'no auto: no auto_since');
  assert.equal('auto' in normalize({ level: 1 }), false, 'nothing said: no field at all');

  // Starbase writes the two fields together and nothing else in the file changes.
  const { writeAutoOption } = await import('../lib/options.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-auto-option-'));
  const updatedAt = await writeOptions(dir, normalize({ level: 2 }), { title: 'A job' });
  assert.equal(await writeAutoOption(dir, { on: true, since }), true);
  let raw = JSON.parse(await fs.readFile(path.join(dir, 'options.json'), 'utf8'));
  assert.deepEqual([raw.auto, raw.auto_since, raw.updated_at, raw.title, raw.level], [true, since, updatedAt, 'A job', 2]);
  assert.equal(await writeAutoOption(dir, { on: true, since }), false, 'already so: not written');
  assert.equal(await writeAutoOption(dir, { on: false }), true);
  raw = JSON.parse(await fs.readFile(path.join(dir, 'options.json'), 'utf8'));
  assert.deepEqual(['auto' in raw, 'auto_since' in raw, raw.updated_at], [false, false, updatedAt]);
  assert.equal(await writeAutoOption(path.join(dir, 'nothing-here'), { on: true, since }), false, 'no options.json: nothing written');
  // A locked job's third field (Auto hands-off, Task 6): put in and taken out the same way.
  assert.equal(await writeAutoOption(dir, { on: true, since, locked: true }), true);
  assert.equal(await writeAutoOption(dir, { on: true, since, locked: true }), false);
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'options.json'), 'utf8')).locked, true);
  assert.equal(await writeAutoOption(dir, { on: false, locked: true }), true);
  raw = JSON.parse(await fs.readFile(path.join(dir, 'options.json'), 'utf8'));
  assert.deepEqual(['auto' in raw, raw.locked], [false, true]);
  assert.equal(await writeAutoOption(dir, { on: false }), true, 'a stray locked is taken out');
  raw = JSON.parse(await fs.readFile(path.join(dir, 'options.json'), 'utf8'));
  assert.deepEqual(['locked' in raw, raw.updated_at], [false, updatedAt]);
  assert.equal('locked' in normalize({ level: 1, auto: true, locked: true }), false, 'nothing sent from a page makes a job locked');
  await fs.rm(dir, { recursive: true, force: true });
});

test('describeOptions has the Auto line', () => {
  // The Auto line ends with its sentence about the database (Auto queue, Task 5): the crew runs no database command.
  const line = 'Auto: Starbase\'s Auto answers each gate for the person, no hand test is asked for, and the job stops once PR #1 is open. The crew runs no database command: Starbase applies the job\'s migrations to its own copy of the database when the job\'s turn to test comes.';
  assert.ok(describeOptions(normalize({ level: 2, auto: true, auto_since: '2026-11-10T09:00:00.000Z' })).includes(line));
  assert.ok(!describeOptions(normalize({ level: 2 })).includes(line));
  for (const level of [0, 1, 3]) assert.ok(describeOptions(normalize({ level, auto: true })).includes(line), `L${level}`);
  assert.ok(describeOptions(normalize({ auto: true })).includes(line), 'no level yet');
});

test('job options: a job\'s effort is Low, Medium or High, or left out; it stays through every save', async () => {
  for (const effort of ['low', 'medium', 'high']) assert.equal(normalize({ level: 2, effort }).effort, effort);
  for (const effort of ['max', 'xhigh', 'LOW', '', null, 3, ['low'], {}]) assert.equal('effort' in normalize({ level: 2, effort }), false, JSON.stringify(effort));
  assert.equal('effort' in normalize({ level: 2 }), false, 'left out: the default');
  const previous = normalize({ level: 2, effort: 'high' });
  assert.equal(normalize({ level: 2 }, { previous }).effort, 'high', 'a page that doesn\'t know it keeps it');
  assert.equal(normalize({ level: 2, effort: 'low' }, { previous }).effort, 'low');
  assert.equal('effort' in normalize({ level: 2, effort: null }, { previous }), false, 'Default takes it out');
  assert.equal('effort' in normalize({ level: 2 }, { previous: { level: 2, effort: 'max' } }), false, 'a stray one is not kept');
  for (const level of [0, 1, 3]) assert.equal(optionsAtLevel(previous, level).effort, 'high', `moved to L${level}`);
  assert.equal('effort' in optionsAtLevel(normalize({ level: 2 }), 3), false);
  const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'workshop-options-effort-')), 'job');
  await writeOptions(dir, previous);
  assert.equal((await readOptions(dir)).effort, 'high');
  await writeAutoOption(dir, { on: true, since: '2026-11-24T09:00:00.000Z' });
  assert.equal((await readOptions(dir)).effort, 'high', 'Auto\'s switch leaves it');
  // Told to the Foreman only when it is in force and its own choice.
  assert.ok(describeOptions(normalize({ level: 2, auto: true, effort: 'low' })).some((l) => l.startsWith('Effort: Low.')));
  for (const o of [{ effort: 'low' }, { auto: true }]) assert.ok(!describeOptions(normalize({ level: 2, ...o })).some((l) => l.startsWith('Effort')));
  await fs.rm(path.dirname(dir), { recursive: true, force: true });
});

test('settings: Auto effort is Low, Medium or High, and Medium unless set', () => {
  assert.equal(workflowSettings(undefined).autoEffort, 'medium');
  assert.equal(workflowSettings({ autoEffort: 'high' }).autoEffort, 'high');
  assert.equal(workflowSettings({ autoEffort: 'max' }).autoEffort, 'medium');
});

// ---------- The lane (lib/lane.js) ----------

test('job options: the lane choice is auto, release or hotfix; it stays through every save, and the lane decided at the start is kept', async () => {
  const { optionsAtLevel: atLevel, ticketBranch, ticketStatus } = await import('../lib/options.js');
  assert.equal(normalize({}).lane, 'auto');
  assert.equal(normalize({ lane: 'hotfix' }, { kind: 'bug' }).lane, 'hotfix');
  assert.equal(normalize({ lane: 'main' }).lane, 'auto', 'anything else sent is auto');
  const decided = { lane: 'hotfix', by: 'severity', why: 'ticket severity is high' };
  const started = { ...normalize({ level: 1, lane: 'auto' }, { kind: 'bug' }), lane_decided: decided, kind: 'bug' };
  // The options editor, a level change: the choice and the decided lane stay.
  const saved = normalize({ level: 2 }, { previous: started });
  assert.equal(saved.lane, 'auto');
  assert.deepEqual(saved.lane_decided, decided);
  assert.deepEqual(atLevel(started, 3).lane_decided, decided);
  // Only the start writes the decided lane: a page can't send one.
  assert.equal('lane_decided' in normalize({ lane_decided: decided }), false);
  // The branch: hotfix/ in the hotfix lane, whatever the kind word; the status.json's first write says the lane.
  assert.equal(ticketBranch('bug', 'orbit-12-dial', { lane: 'hotfix' }), 'hotfix/orbit-12-dial');
  assert.equal(ticketBranch('bug', 'orbit-12-dial', { lane: 'release' }), 'fix/orbit-12-dial');
  assert.equal(ticketBranch('bug', 'w12', { profile: { branch: 'work/{kind}/{n}', kinds: { bug: 'bugfix' } }, ticket: { key: 'ORBIT-12', title: 'x' }, lane: 'hotfix' }), 'work/hotfix/12', 'a profile with no hotfix word gets the general one');
  const ticket = { key: 'ORBIT-12', title: 'Dial', url: null };
  assert.equal(ticketStatus({ ticket, slug: 's', title: 't', kind: 'bug', lane: 'hotfix' }).lane, 'hotfix');
  assert.equal('lane' in ticketStatus({ ticket, slug: 's', title: 't', kind: 'bug' }), false, 'no lane decided: none written');
});

test('describeOptions has the lane line', () => {
  const o = normalize({ level: 1 }, { kind: 'bug' });
  assert.ok(!describeOptions(o).some((l) => l.startsWith('Lane:')), 'no lane decided yet: no line');
  const hot = describeOptions({ ...o, kind: 'bug', lane_decided: { lane: 'hotfix', by: 'severity', why: 'ticket severity is critical' }, branch: 'hotfix/orbit-9-x' });
  assert.ok(hot.includes("Lane: hotfix (ticket severity is critical). Branch hotfix/orbit-9-x, from moxie/main. Test it on your computer, then on the org branch's Vercel preview; PR #2 goes into main with the hotfix template, never into staging. If the bug exists only on staging it is not a hotfix: stop and ask."), hot.join('\n'));
  const rel = describeOptions({ ...o, lane_decided: { lane: 'release', by: 'default', why: '' } });
  assert.ok(rel.includes('Lane: release. PR #2 goes into staging; the Monday release takes it to main.'));
});
