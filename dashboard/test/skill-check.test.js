// The stale-skill check (lib/skill-check.js) on temp folders only: never ~/.claude.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { hasLevelsTable, hasLockRule, skillChecker } from '../lib/skill-check.js';

const OLD = '# Job options\n\n## Fields\n| Field | Meaning |\n|---|---|\n| `flow` | quick, small, large or auto |\n';
const NEW = `${OLD}\n## Levels\n\n| Level | Stages | Review lenses | Models |\n|---|---|---|---|\n| L0 Tweak | one build | none | Opus; Sonnet build |\n`;

async function skillsDir(text) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-skill-check-'));
  if (text !== null) {
    await fs.mkdir(path.join(dir, 'feature'), { recursive: true });
    await fs.writeFile(path.join(dir, 'feature', 'job-options.md'), text);
  }
  return dir;
}

test('skill check: the Levels table needs both its heading and its header row', () => {
  assert.equal(hasLevelsTable(NEW), true);
  assert.equal(hasLevelsTable(OLD), false);
  assert.equal(hasLevelsTable('## Levels\n\nSee the table elsewhere.\n'), false, 'a heading alone is not the table');
  assert.equal(hasLevelsTable('| Level | Stages |\n'), false, 'a table alone is not the section');
});

test('skill check: an installed skill from before levels reports levels false', async () => {
  const dir = await skillsDir(OLD);
  try {
    const r = await skillChecker(dir).check();
    assert.deepEqual(r, { installed: true, levels: false, locked: false, bugfix: false, path: path.join(dir, 'feature', 'job-options.md') }); // locked: the final fix wave, item 8
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('skill check: an up-to-date skill reports levels true, and an update is noticed', async () => {
  const dir = await skillsDir(OLD);
  try {
    const check = skillChecker(dir);
    assert.equal((await check.check()).levels, false);
    assert.equal((await check.check()).levels, false, 'cached while the file is unchanged');
    await fs.writeFile(path.join(dir, 'feature', 'job-options.md'), NEW);
    assert.equal((await check.check()).levels, true, 'a new size or time reads it again');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('skill check: no skill installed is not "out of date"', async () => {
  const dir = await skillsDir(null);
  try {
    const r = await skillChecker(dir).check();
    assert.equal(r.installed, false);
    assert.equal(r.levels, false);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('skill check: a link to the file (as install.sh makes) is followed and only read', async () => {
  const src = await skillsDir(NEW);
  const dir = await skillsDir(null);
  try {
    await fs.mkdir(path.join(dir, 'feature'), { recursive: true });
    await fs.symlink(path.join(src, 'feature', 'job-options.md'), path.join(dir, 'feature', 'job-options.md'));
    const before = await fs.readFile(path.join(src, 'feature', 'job-options.md'), 'utf8');
    assert.equal((await skillChecker(dir).check()).levels, true);
    assert.equal(await fs.readFile(path.join(src, 'feature', 'job-options.md'), 'utf8'), before, 'unchanged');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(src, { recursive: true, force: true });
  }
});

test('skill check: bugfix is true only when the /bugfix conductor is installed next to the feature skill', async () => {
  const dir = await skillsDir(NEW);
  try {
    const check = skillChecker(dir);
    assert.equal((await check.check()).bugfix, false, 'no bugfix folder yet');
    await fs.mkdir(path.join(dir, 'bugfix'), { recursive: true });
    await fs.writeFile(path.join(dir, 'bugfix', 'SKILL.md'), '---\nname: bugfix\n---\n');
    const r = await check.check();
    assert.equal(r.bugfix, true, 'noticed without the feature file changing');
    assert.equal(r.levels, true, 'the feature answer is unchanged');
    const none = await skillChecker(await skillsDir(null)).check();
    assert.equal(none.bugfix, false, 'nothing installed: no bugfix either');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

const AUTO = '## Auto (`auto`)\n\n1. Auto answers gates.\n8. When options.json also says "locked": true, the job runs in a locked workspace.\n\n## Fable second looks\n';
test('skill check: locked is true only when the Auto section has the locked workspace\'s rule (final fix wave, item 8)', async () => {
  assert.equal(hasLockRule(`${NEW}\n${AUTO}`), true);
  assert.equal(hasLockRule(NEW), false);
  assert.equal(hasLockRule('## Auto (`auto`)\n\n1. Auto answers gates.\n\n## Other\n8. When options.json says "locked": true, x.\n'), false, 'in another section it does not count');
  assert.equal(hasLockRule('## Auto (`auto`)\n\nIt says "locked": true somewhere, not as a rule.\n'), false, 'only a numbered rule');
  assert.equal(hasLockRule(null), false);
  const dir = await skillsDir(NEW);
  try {
    const check = skillChecker(dir);
    assert.equal((await check.check()).locked, false);
    await fs.writeFile(path.join(dir, 'feature', 'job-options.md'), `${NEW}\n${AUTO}`);
    assert.equal((await check.check()).locked, true);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
