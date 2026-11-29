// Starbase's own writes under a job's folder never follow a link a locked job left there (final fix wave, item 4): ownDir
// (lib/plain-read.js) for every folder on the way, and the save's rename replaces a link of the file's name, never what it
// points at. Review rounds, the PR memory and the evidence folders go through it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ownDir } from '../lib/plain-read.js';
import { saveRound } from '../lib/review-round.js';
import { writeFileAtomic } from '../lib/atomic-write.js';
import { prepareRun } from '../lib/evidence.js';

const skip = process.platform === 'win32';
const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-own-dir-')));

test('ownDir makes plain folders and refuses a link anywhere below its root', { skip }, async () => {
  const root = temp();
  const job = path.join(root, 'job');
  fs.mkdirSync(job);
  assert.equal(await ownDir(job, 'review', 'rounds'), path.join(job, 'review', 'rounds'));
  assert.ok(fs.lstatSync(path.join(job, 'review', 'rounds')).isDirectory());
  const away = path.join(root, 'commands');
  fs.mkdirSync(away);
  fs.symlinkSync(away, path.join(job, 'review', 'linked'));
  await assert.rejects(ownDir(job, 'review', 'linked'), /isn’t a plain folder/);
  await assert.rejects(ownDir(job, 'review', 'linked', 'deeper'), /isn’t a plain folder/);
  await assert.rejects(ownDir(job, '..', 'x'), /isn’t a plain folder/);
  fs.writeFileSync(path.join(job, 'file'), 'x');
  await assert.rejects(ownDir(job, 'file'), /isn’t a plain folder/);
  assert.deepEqual(fs.readdirSync(away), [], 'nothing made through the link');
});

test('a review round is never written through review/rounds swapped for a link (as to ~/.claude/commands)', { skip }, async () => {
  const root = temp();
  const job = path.join(root, 'job');
  const commands = path.join(root, 'commands');
  fs.mkdirSync(path.join(job, 'review'), { recursive: true });
  fs.mkdirSync(commands);
  fs.symlinkSync(commands, path.join(job, 'review', 'rounds'));
  await assert.rejects(saveRound(job, { round: 1, pr: 1, items: [], state: 'open' }), /isn’t a plain folder/);
  assert.deepEqual(fs.readdirSync(commands), []);
  // review/ itself a link: the same.
  const job2 = path.join(root, 'job2');
  fs.mkdirSync(job2);
  fs.symlinkSync(commands, path.join(job2, 'review'));
  await assert.rejects(saveRound(job2, { round: 1, pr: 1, items: [], state: 'open' }), /isn’t a plain folder/);
  assert.deepEqual(fs.readdirSync(commands), []);
  // Plain folders: written.
  const job3 = path.join(root, 'job3');
  fs.mkdirSync(job3);
  await saveRound(job3, { round: 1, pr: 1, items: [], state: 'open' });
  assert.ok(fs.existsSync(path.join(job3, 'review', 'rounds', 'round-1.json')));
});

test('a save replaces a link of the file\'s own name instead of writing where it points', { skip }, async () => {
  const root = temp();
  const target = path.join(root, 'secret.txt');
  fs.writeFileSync(target, 'keep\n');
  const file = path.join(root, 'prs.json');
  fs.symlinkSync(target, file);
  await writeFileAtomic(file, '{}\n');
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep\n');
  assert.ok(fs.lstatSync(file).isFile());
});

test('the evidence run folder is never made or emptied through a link at evidence/<commit>', { skip }, async () => {
  const root = temp();
  const evidenceDir = path.join(root, 'job', 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });
  const away = path.join(root, 'away');
  fs.mkdirSync(path.join(away, 'run'), { recursive: true });
  fs.writeFileSync(path.join(away, 'run', 'keep.txt'), 'x');
  fs.symlinkSync(away, path.join(evidenceDir, 'abc1234'));
  await assert.rejects(prepareRun({ evidenceDir, commit: 'abc1234', specs: [], baseURL: 'http://127.0.0.1:1', playwrightUrl: 'file:///x' }), /isn’t a plain folder/);
  assert.ok(fs.existsSync(path.join(away, 'run', 'keep.txt')), 'what the link points at is not emptied');
});
