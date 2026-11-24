// Jobs' Auto tab, the pure part: which jobs it takes (the server's group, never worked out here),
// the risky calls and the Working heading in words, and the paused line.
import { describe, expect, it } from 'vitest';
import { job } from '../state/test-fixtures';
import { AUTO_PAUSED, AUTO_PAUSED_LINE, autoFullLine, autoGroups, autoPausedLine, inAuto, retryWords, riskyWords, workingHeading } from './autoTab';

describe('Jobs: the Auto tab, in words', () => {
  it('inAuto and autoGroups follow the server\'s group', () => {
    const jobs = [
      job('w1', 'running', { auto: { on: true, group: 'working' } }),
      job('n1', 'needs-you', { auto: { on: true, stopped: { reason: 'blocked' }, group: 'needs-you' } }),
      job('t1', 'idle', { auto: { on: false, tooBig: { at: 'x', reason: 'Big.' }, group: 'needs-you' } }),
      job('r1', 'shipping', { auto: { on: false, finished: 'x', group: 'ready' } }),
      job('w2', 'running', { auto: { on: true, group: 'working' } }),
      // Auto is on and it isn't stopped, but the server put it in no group: it is Yours.
      job('mine', 'running', { auto: { on: true, group: null } }),
      job('plain', 'idle'),
      // A group this page doesn't know (a later server's), or an inherited name: not known, so Yours.
      job('later', 'running', { auto: { on: true, group: 'queued' as never } }),
      job('odd', 'running', { auto: { on: true, group: 'toString' as never } }),
    ];
    expect(jobs.filter(inAuto).map((j) => j.slug)).toEqual(['w1', 'n1', 't1', 'r1', 'w2']);
    expect(jobs.filter((j) => !inAuto(j)).map((j) => j.slug)).toEqual(['mine', 'plain', 'later', 'odd']);
    const g = autoGroups(jobs);
    expect(g.working.map((j) => j.slug)).toEqual(['w1', 'w2']);
    expect(g['needs-you'].map((j) => j.slug)).toEqual(['n1', 't1']);
    expect(g.ready.map((j) => j.slug)).toEqual(['r1']);
  });

  it('a job from an older laptop with no group is Yours', () => {
    const older = job('old', 'running', { auto: { on: true, by: 'tag', ran: true } });
    expect(inAuto(older)).toBe(false);
    expect(inAuto(job('none', 'idle'))).toBe(false);
    expect(Object.values(autoGroups([older])).flat()).toEqual([]);
  });

  it('riskyWords', () => {
    expect(riskyWords(0)).toBe('No risky calls');
    expect(riskyWords(1)).toBe('1 risky call');
    expect(riskyWords(2)).toBe('2 risky calls');
    expect(riskyWords(12)).toBe('12 risky calls');
  });

  it('workingHeading with and without a max', () => {
    expect(workingHeading(3, 5)).toBe('Working · 3 of 5');
    expect(workingHeading(0, 5)).toBe('Working · 0 of 5');
    expect(workingHeading(3, null)).toBe('Working · 3');
  });

  it('the paused line: the usage limit in the design\'s words, Orbit and memory in the Inbox\'s', () => {
    expect(AUTO_PAUSED_LINE).toBe('Auto is paused: the usage limit is near');
    expect(autoPausedLine('limit')).toBe(AUTO_PAUSED_LINE);
    expect(autoPausedLine('limit-reading')).toBe(AUTO_PAUSED_LINE);
    expect(autoPausedLine('orbit')).toBe(AUTO_PAUSED.orbit);
    expect(autoPausedLine('memory')).toBe(AUTO_PAUSED.memory);
    expect(autoPausedLine(null)).toBeNull();
    expect(autoPausedLine(undefined)).toBeNull();
  });

  it('the full line: every place taken, or ten unfinished; none while a place is free, Auto start is off, or it is not known', () => {
    const q = { on: true, tag: 'auto', max: 5, working: 5, unfinished: 5, ceiling: 10, paused: null, testing: null, tickets: [] };
    expect(autoFullLine(q)).toBe('Auto start is full: 5 of 5 working. The next ticket starts when one finishes or stops.');
    expect(autoFullLine({ ...q, working: 6 })).toBe('Auto start is full: 6 of 5 working. The next ticket starts when one finishes or stops.');
    expect(autoFullLine({ ...q, working: 2, unfinished: 10 })).toBe('Auto start is full: 10 Auto jobs are unfinished, the most there can be. The next ticket starts when one is finished.');
    expect(autoFullLine({ ...q, working: 4 })).toBeNull();
    expect(autoFullLine({ ...q, on: false })).toBeNull();
    expect(autoFullLine(null)).toBeNull();
    expect(autoFullLine(undefined)).toBeNull();
    expect(autoFullLine({ on: true } as never)).toBeNull();
  });

  it('retryWords: when a failed start is tried again', () => {
    const now = new Date(2026, 10, 24, 14, 30);
    expect(retryWords(new Date(2026, 10, 24, 14, 40).toISOString(), now)).toBe('Trying again at 2:40 PM.');
    expect(retryWords(new Date(2026, 10, 24, 14, 30).toISOString(), now)).toBe('Trying again as soon as it can.');
    expect(retryWords(new Date(2026, 10, 24, 14, 10).toISOString(), now)).toBe('Trying again as soon as it can.');
    for (const none of [null, undefined, '', 'soon']) expect(retryWords(none, now)).toBeNull();
  });
});
