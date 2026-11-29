// Before the swap, Starbase ends what the lock left running (lib/auto-unlock.js endLeftovers): a process of this user whose
// working folder is in the job's lock temp folder, or in its worktree with no terminal, or whose environment names that temp
// folder. Real child processes started here, in folders made here, so nothing else on this computer can match; and a fake
// process list to show Starbase's own process and its parents are never ended.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

import { endLeftovers } from '../lib/auto-unlock.js';

const mac = { skip: process.platform !== 'darwin' && 'macOS only', timeout: 60_000 };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (fn) => { for (let i = 0; i < 200; i++) { if (fn()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };

test('the job\'s leftovers are ended, a stubborn one by SIGKILL; a process that is not the job\'s is left alone', mac, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-end-')));
  const worktree = path.join(root, 'wt');
  const temp = path.join(root, 'sb-temp');
  const elsewhere = path.join(root, 'elsewhere');
  for (const d of [worktree, temp, elsewhere]) fs.mkdirSync(d);
  const kids = [];
  const start = (cwd, env = {}, script = 'sleep 300') => { const c = spawn('/bin/sh', ['-c', script], { cwd, env: { PATH: '/usr/bin:/bin', ...env }, detached: true, stdio: 'ignore' }); kids.push(c); return c.pid; };
  t.after(() => { for (const c of kids) { try { process.kill(c.pid, 'SIGKILL'); } catch { /* gone */ } } });
  const inWorktree = start(worktree);
  const inTemp = start(temp);
  const byEnv = start(elsewhere, { TMPDIR: temp });
  const byArgs = start(elsewhere, {}, `sleep 300; cat ${temp}/out-1.txt`);
  const stubborn = start(worktree, {}, "trap '' TERM; while true; do sleep 1; done");
  const notJobs = start(elsewhere);
  const notJobsEither = start(elsewhere, { TMPDIR: path.join(root, 'sb-other') });
  await new Promise((r) => setTimeout(r, 300));
  // Whether this macOS shows another process's environment at all (recent ones hide it): only then is byEnv found by it.
  const envShown = execFileSync('/bin/ps', ['-E', '-ww', '-o', 'command=', '-p', String(byEnv)]).toString().includes(temp);
  const out = await endLeftovers({ worktree, temp, wait: 600 });
  const ended = out.ended.map((p) => p.pid);
  const want = [inWorktree, inTemp, byArgs, stubborn, ...(envShown ? [byEnv] : [])];
  for (const pid of want) assert.ok(ended.includes(pid), `${pid} ended`);
  assert.ok(!ended.includes(notJobs) && !ended.includes(notJobsEither), 'never what is not the job\'s');
  assert.ok(await until(() => !want.some(alive)), 'all of them are gone');
  assert.ok(out.ended.find((p) => p.pid === stubborn).killed, 'the stubborn one took SIGKILL');
  assert.ok(alive(notJobs) && alive(notJobsEither), 'what is not the job\'s still runs');
});

/** A fake ps and lsof over the given lists: the whole list, or, with -p, that process's own line and folder. */
const fakeExec = (listed, again = null) => async (file, args) => {
  const at = args.indexOf('-p');
  const text = file.endsWith('lsof') ? listed.lsof : listed.ps;
  if (at < 0) return text;
  const pid = args[at + 1];
  if (again?.[file.endsWith('lsof') ? 'lsof' : 'ps']?.[pid] !== undefined) return again[file.endsWith('lsof') ? 'lsof' : 'ps'][pid];
  if (file.endsWith('lsof')) { const lines = text.split('\n'); const k = lines.indexOf(`p${pid}`); return k < 0 ? '' : lines.slice(k, k + 3).join('\n'); }
  return text.split('\n').filter((l) => l.trim().split(/\s+/)[0] === pid).join('\n');
};

test('a line forged into the process list never ends someone else\'s process: each is looked at again on its own first (third look, I)', async () => {
  const worktree = '/w/job';
  const temp = '/private/tmp/sb-12345678';
  // The person's shell (pid 777, a terminal, in his home) is named by a forged line (a newline in a job process's arguments).
  const listed = {
    lsof: ['p5151', 'fcwd', `n${worktree}`].join('\n'),
    ps: [`5151 1 ?? node x`, `777 1 ?? forged ${temp}/x`].join('\n'),
  };
  const again = { ps: { 777: '777 1 ttys002 -zsh' }, lsof: { 777: 'p777\nfcwd\nn/Users/me' } };
  const sent = [];
  const out = await endLeftovers({ worktree, temp, wait: 10, exec: fakeExec(listed, again), kill: (pid, sig) => { if (sig === 0) throw new Error('gone'); sent.push([pid, sig]); } });
  assert.deepEqual(out.ended.map((p) => p.pid), [5151]);
  assert.deepEqual(out.left, [{ pid: 777, why: 'no longer the job\'s' }]);
  assert.ok(!sent.some(([pid]) => pid === 777));
  // Gone between the two looks: left alone too.
  const gone = await endLeftovers({ worktree, temp, wait: 10, exec: fakeExec(listed, { ps: { 5151: '' }, lsof: { 5151: '' } }), kill: (pid, sig) => { if (sig === 0) throw new Error('gone'); sent.push(['gone', pid, sig]); } });
  assert.ok(!sent.some(([x, pid]) => x === 'gone' && pid === 5151));
  assert.ok(gone.left.some((p) => p.pid === 5151));
});

test('never Starbase\'s own process or its parents, nor a terminal\'s process in the worktree; a list that can\'t be read ends nothing', async () => {
  const me = process.pid;
  const parent = process.ppid;
  const worktree = '/w/job';
  const temp = '/private/tmp/sb-12345678';
  const listed = {
    lsof: [`p${me}`, 'fcwd', `n${worktree}`, `p${parent}`, 'fcwd', `n${worktree}/app`, 'p4242', 'fcwd', `n${worktree}`, 'p4343', 'fcwd', `n${worktree}`, 'p4444', 'fcwd', `n${temp}/x`].join('\n'),
    ps: [`${me} ${parent} ?? node starbase TMPDIR=${temp}`, `${parent} 1 ?? launchd-child`, `4242 1 ?? node x`, `4343 1 ttys001 -zsh`, `4444 1 ?? npm`, `4545 1 ?? env TMPDIR=${temp}`].join('\n'),
  };
  const sent = [];
  const exec = fakeExec(listed);
  const out = await endLeftovers({ worktree, temp, wait: 10, exec, kill: (pid, sig) => { if (sig === 0) throw new Error('gone'); sent.push([pid, sig]); } });
  assert.deepEqual(out.ended.map((p) => p.pid).sort(), [4242, 4444, 4545]);
  assert.deepEqual(out.left, [{ pid: 4343, why: 'a terminal' }]);
  assert.ok(!sent.some(([pid]) => pid === me || pid === parent));
  const none = await endLeftovers({ worktree, temp, wait: 10, exec: async () => { throw new Error('no lsof'); }, kill: (pid, sig) => sent.push(['never', pid, sig]) });
  assert.deepEqual([none.ended, sent.filter(([x]) => x === 'never')], [[], []]);
  assert.match(none.problem, /could not be listed/);
});
