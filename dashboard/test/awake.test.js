// Awake (lib/awake.js): caffeinate while an Auto job works. A fake spawn stands in: no test starts the real one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Awake } from '../lib/awake.js';

function fakeSpawn() {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const child = Object.assign(new EventEmitter(), { killed: 0, unrefd: 0, kill() { this.killed++; return true; }, unref() { this.unrefd++; } });
    calls.push({ cmd, args, opts, child });
    return child;
  };
  return { spawn, calls };
}

test('set(true) starts caffeinate -i -w <this pid> once; set(false) ends it', () => {
  const f = fakeSpawn();
  const a = new Awake({ spawn: f.spawn, platform: 'darwin' });
  a.set(false);
  assert.equal(f.calls.length, 0, 'nothing to end');
  a.set(true); a.set(true); a.set(true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].cmd, 'caffeinate');
  assert.deepEqual(f.calls[0].args, ['-i', '-w', String(process.pid)]);
  assert.equal(f.calls[0].opts.stdio, 'ignore');
  assert.equal(f.calls[0].child.unrefd, 1, 'it never holds Starbase open');
  a.set(false); a.set(false);
  assert.equal(f.calls[0].child.killed, 1);
  // Its exit, heard later, does not touch the next one.
  a.set(true);
  f.calls[0].child.emit('exit', null, 'SIGTERM');
  a.set(true);
  assert.equal(f.calls.length, 2, 'on again: a new one, once');
  a.set(false);
  assert.equal(f.calls[1].child.killed, 1);
});

test('nothing on another system', () => {
  const f = fakeSpawn();
  for (const platform of ['linux', 'win32']) { const a = new Awake({ spawn: f.spawn, platform }); a.set(true); a.set(false); }
  assert.equal(f.calls.length, 0);
});

test('a missing caffeinate is silent, and not looked for again', () => {
  const f = fakeSpawn();
  const a = new Awake({ spawn: f.spawn, platform: 'darwin' });
  a.set(true);
  f.calls[0].child.emit('error', Object.assign(new Error('spawn caffeinate ENOENT'), { code: 'ENOENT' }));
  assert.doesNotThrow(() => { a.set(true); a.set(false); a.set(true); });
  assert.equal(f.calls.length, 1);
  // A spawn that throws is silent too.
  const b = new Awake({ spawn: () => { throw new Error('EAGAIN'); }, platform: 'darwin' });
  assert.doesNotThrow(() => { b.set(true); b.set(false); });
});

test('one that ended by itself is started again at the next look', () => {
  const f = fakeSpawn();
  const a = new Awake({ spawn: f.spawn, platform: 'darwin' });
  a.set(true);
  f.calls[0].child.emit('exit', 1, null);
  a.set(true);
  assert.equal(f.calls.length, 2);
  a.set(false);
  assert.equal(f.calls[0].child.killed, 0, 'the ended one is left alone');
});
