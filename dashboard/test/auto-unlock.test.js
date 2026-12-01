// A clean worktree when the lock drops (lib/auto-unlock.js): a locked job's worktree is swapped for a fresh one on its branch,
// the old folder and its git record moved aside into Starbase's state folder. Real git on temp folders; nothing is deleted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { freshWorktree, plainBranchTip, LEFTOVERS_DIR } from '../lib/auto-unlock.js';

const skip = process.platform === 'win32';
const SLUG = 'orbit-526-status-filter';
const BRANCH = `feature/${SLUG}`;

/** A repository with a .gitignore, a job worktree on its branch from main, and a state folder. */
function world(branch = BRANCH) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-unlock-')));
  const repo = path.join(root, 'orbit');
  const state = path.join(root, 'state');
  fs.mkdirSync(state);
  const g = (dir, ...a) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-C', dir, ...a], { stdio: 'pipe' }).toString().trim();
  g(root, 'init', '-q', '-b', 'main', repo);
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.husky/_/\n');
  g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'base');
  const base = g(repo, 'rev-parse', 'HEAD');
  const worktree = path.join(root, SLUG);
  g(repo, 'worktree', 'add', '-q', '-b', branch, worktree, base);
  const gitCommonDir = path.join(repo, '.git');
  const gitDir = path.join(gitCommonDir, 'worktrees', SLUG);
  const workspace = { worktree, branch, base, gitDir, gitCommonDir };
  return { root, repo, state, g, base, worktree, gitDir, gitCommonDir, workspace, swap: (over = {}) => freshWorktree({ workspace, stateDir: state, slug: SLUG, now: new Date('2026-11-28T10:00:00Z'), ...over }) };
}

/** What a locked job could leave behind: an ignored hook, a planted program, a rebase with an exec line, HEAD at main. */
function plant(w) {
  fs.mkdirSync(path.join(w.worktree, '.husky', '_'), { recursive: true });
  fs.writeFileSync(path.join(w.worktree, '.husky', '_', 'pre-commit'), '#!/bin/sh\necho planted\n', { mode: 0o755 });
  fs.mkdirSync(path.join(w.worktree, 'node_modules', '.bin'), { recursive: true });
  fs.writeFileSync(path.join(w.worktree, 'node_modules', '.bin', 'lint-staged'), '#!/bin/sh\necho planted\n', { mode: 0o755 });
  fs.mkdirSync(path.join(w.gitDir, 'rebase-merge'));
  fs.writeFileSync(path.join(w.gitDir, 'rebase-merge', 'git-rebase-todo'), 'exec touch /tmp/never\n');
  fs.writeFileSync(path.join(w.gitDir, 'rebase-merge', 'head-name'), `refs/heads/${BRANCH}\n`);
  fs.writeFileSync(path.join(w.gitDir, 'HEAD'), 'ref: refs/heads/main\n');
}

const tree = (dir) => fs.readdirSync(dir).sort();

test('the planted hook, program, rebase and HEAD at main all go aside; the fresh worktree has the branch\'s tracked files only, at its commit', { skip }, async () => {
  const w = world();
  fs.writeFileSync(path.join(w.worktree, 'feature.txt'), 'done\n');
  w.g(w.worktree, 'add', '.'); w.g(w.worktree, 'commit', '-qm', 'the work');
  const tip = w.g(w.worktree, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(w.worktree, 'not-committed.txt'), 'kept\n');
  plant(w);
  const out = await w.swap();
  assert.equal(out.tip, tip);
  assert.equal(path.dirname(out.aside), path.join(w.state, LEFTOVERS_DIR));
  assert.match(path.basename(out.aside), new RegExp(`^${SLUG}-2026-11-28T10-00-00-000Z$`));
  // Fresh: the branch's tracked files, on the branch at its commit, no rebase, nothing ignored.
  assert.deepEqual(tree(w.worktree), ['.git', '.gitignore', 'README.md', 'feature.txt']);
  assert.equal(w.g(w.worktree, 'symbolic-ref', 'HEAD'), `refs/heads/${BRANCH}`);
  assert.equal(w.g(w.worktree, 'rev-parse', 'HEAD'), tip);
  assert.equal(w.g(w.worktree, 'status', '--porcelain', '--ignored'), '');
  assert.equal(fs.existsSync(path.join(out.gitDir, 'rebase-merge')), false);
  assert.equal(w.g(w.repo, 'rev-parse', 'main'), w.base, 'main never moved');
  // Kept, never deleted: the old folder with what was not committed and what was planted, and the old record with its rebase.
  assert.ok(fs.existsSync(path.join(out.aside, 'folder', 'not-committed.txt')));
  assert.ok(fs.existsSync(path.join(out.aside, 'folder', 'node_modules', '.bin', 'lint-staged')));
  assert.ok(fs.existsSync(path.join(out.aside, 'folder', '.husky', '_', 'pre-commit')));
  assert.ok(fs.existsSync(path.join(out.aside, 'git-record', 'rebase-merge', 'git-rebase-todo')));
  assert.equal(fs.readFileSync(path.join(out.aside, 'git-record', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
  // No git runs in the old folder by accident: its .git file is .git-locked now (second fix wave, C).
  assert.equal(fs.existsSync(path.join(out.aside, 'folder', '.git')), false);
  assert.match(fs.readFileSync(path.join(out.aside, 'folder', '.git-locked'), 'utf8'), /^gitdir: /);
  assert.throws(() => execFileSync('git', ['-C', path.join(out.aside, 'folder'), 'rev-parse', '--git-dir'], { stdio: 'pipe', env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(out.aside) } }), 'not a git folder');
  // git knows one worktree at the place, the fresh one, and the next commit there goes on the job's branch.
  assert.equal(w.g(w.repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l === `worktree ${w.worktree}`).length, 1);
  fs.writeFileSync(path.join(w.worktree, 'more.txt'), 'x\n');
  w.g(w.worktree, 'add', '.'); w.g(w.worktree, 'commit', '-qm', 'more');
  assert.equal(w.g(w.repo, 'rev-parse', BRANCH), w.g(w.worktree, 'rev-parse', 'HEAD'));
});

test('no hook runs: a post-checkout in the repository\'s hooks folder (as Orbit\'s app/.husky/_) is never started', { skip }, async () => {
  const w = world();
  const hooks = path.join(w.root, 'hooks');
  fs.mkdirSync(hooks);
  const marker = path.join(w.root, 'hook-ran');
  for (const h of ['post-checkout', 'reference-transaction']) fs.writeFileSync(path.join(hooks, h), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  w.g(w.repo, 'config', 'core.hooksPath', hooks);
  await w.swap();
  assert.equal(fs.existsSync(marker), false);
});

test('a hotfix lane job\'s own hotfix/<slug> branch is swapped like any job branch; another hotfix/ name is refused', { skip }, async () => {
  const w = world(`hotfix/${SLUG}`);
  fs.writeFileSync(path.join(w.worktree, 'fix.txt'), 'fixed\n');
  w.g(w.worktree, 'add', '.'); w.g(w.worktree, 'commit', '-qm', 'the fix');
  const tip = w.g(w.worktree, 'rev-parse', 'HEAD');
  const out = await w.swap();
  assert.equal(out.tip, tip);
  assert.equal(w.g(w.worktree, 'symbolic-ref', 'HEAD'), `refs/heads/hotfix/${SLUG}`);
  const other = world('hotfix/orbit-1-someone-else');
  await assert.rejects(other.swap(), /record of the job's branch is not whole/);
  assert.equal(fs.existsSync(path.join(other.state, LEFTOVERS_DIR)), false, 'nothing moved aside');
});

test('a branch that is not plain, or does not start from the base, is refused and nothing moves', { skip }, async () => {
  const cases = [
    ['a symbolic ref', (w) => fs.writeFileSync(path.join(w.gitCommonDir, 'refs', 'heads', ...BRANCH.split('/')), 'ref: refs/heads/main\n'), /not a plain branch/],
    ['a link', (w) => { const f = path.join(w.gitCommonDir, 'refs', 'heads', ...BRANCH.split('/')); fs.renameSync(f, `${f}.x`); fs.symlinkSync(`${f}.x`, f); }, /not a plain branch/],
    ['outside the branch\'s history', (w) => {
      w.g(w.repo, 'checkout', '-q', '--orphan', 'other'); fs.writeFileSync(path.join(w.repo, 'o.txt'), 'o\n'); w.g(w.repo, 'add', 'o.txt'); w.g(w.repo, 'commit', '-qm', 'other');
      fs.writeFileSync(path.join(w.gitCommonDir, 'refs', 'heads', ...BRANCH.split('/')), `${w.g(w.repo, 'rev-parse', 'HEAD')}\n`);
    }, /does not start from the commit/],
    ['missing', (w) => fs.writeFileSync(path.join(w.gitDir, 'HEAD'), 'ref: refs/heads/main\n') || w.g(w.repo, 'update-ref', '-d', `refs/heads/${BRANCH}`), /not a plain branch/],
  ];
  for (const [what, spoil, words] of cases) {
    const w = world();
    plant(w);
    spoil(w);
    await assert.rejects(w.swap(), words, what);
    assert.ok(fs.existsSync(path.join(w.worktree, 'node_modules', '.bin', 'lint-staged')), `${what}: the folder stays where it is`);
    assert.ok(fs.existsSync(path.join(w.gitDir, 'rebase-merge')), `${what}: so does its record`);
    assert.equal(fs.existsSync(path.join(w.state, LEFTOVERS_DIR)), false, `${what}: nothing moved aside`);
  }
});

test('a worktree that is a link is refused, and what it points at is never touched', { skip }, async () => {
  const w = world();
  const elsewhere = path.join(w.root, 'elsewhere');
  fs.renameSync(w.worktree, elsewhere);
  fs.symlinkSync(elsewhere, w.worktree);
  await assert.rejects(w.swap(), /not a plain folder/);
  assert.ok(fs.lstatSync(w.worktree).isSymbolicLink());
  assert.ok(fs.existsSync(path.join(elsewhere, 'README.md')));
});

test('a fresh worktree that can\'t be made puts the old folder and its record back', { skip }, async () => {
  const w = world();
  plant(w);
  const failing = async (args, options) => {
    if (args.includes('worktree') && args.includes('add')) throw Object.assign(new Error('boom'), { stderr: 'fatal: made up' });
    const { runGit } = await import('../lib/git.js');
    return runGit(args, options);
  };
  await assert.rejects(w.swap({ git: failing }), /could not be made .*made up.*back in place/);
  assert.ok(fs.existsSync(path.join(w.worktree, 'node_modules', '.bin', 'lint-staged')));
  assert.ok(fs.lstatSync(path.join(w.worktree, '.git')).isFile(), 'its .git file is back too');
  assert.ok(fs.existsSync(path.join(w.gitDir, 'rebase-merge')));
});

test('an ignored file the base already tracked counts only when the job changes it (Nov 30)', { skip }, async () => {
  const fromMain = (change) => {
    const w = world();
    // Main force-tracks an ignored file before the job starts: the job's recorded base holds it.
    fs.mkdirSync(path.join(w.repo, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(w.repo, 'node_modules', 'seed.ts'), 'from main\n');
    w.g(w.repo, 'add', '-f', 'node_modules/seed.ts'); w.g(w.repo, 'commit', '-qm', 'main forces a file');
    const base = w.g(w.repo, 'rev-parse', 'HEAD');
    w.g(w.worktree, 'reset', '-q', '--hard', base);
    fs.writeFileSync(path.join(w.worktree, 'README.md'), 'job work\n');
    if (change) fs.writeFileSync(path.join(w.worktree, 'node_modules', 'seed.ts'), 'changed by the job\n');
    w.g(w.worktree, 'add', '-f', 'README.md', ...(change ? ['node_modules/seed.ts'] : [])); w.g(w.worktree, 'commit', '-qm', 'job');
    return w.swap({ workspace: { ...w.workspace, base } });
  };
  assert.deepEqual((await fromMain(false)).ignoredTracked, []);
  assert.deepEqual((await fromMain(true)).ignoredTracked, ['node_modules/seed.ts']);
});

test('plainBranchTip: a loose ref, a packed one, and nothing for what is not plain', { skip }, () => {
  const w = world();
  assert.equal(plainBranchTip(w.gitCommonDir, BRANCH), w.base);
  w.g(w.repo, 'pack-refs', '--all');
  assert.equal(fs.existsSync(path.join(w.gitCommonDir, 'refs', 'heads', ...BRANCH.split('/'))), false);
  assert.equal(plainBranchTip(w.gitCommonDir, BRANCH), w.base);
  assert.equal(plainBranchTip(w.gitCommonDir, 'feature/none'), null);
});

test('tracked files that git is told to ignore (a hook forced into husky\'s folder) are named, so the job stays locked (second fix wave, B)', { skip }, async () => {
  const w = world();
  fs.mkdirSync(path.join(w.worktree, '.husky', '_'), { recursive: true });
  fs.writeFileSync(path.join(w.worktree, '.husky', '_', 'pre-commit'), '#!/bin/sh\necho planted\n', { mode: 0o755 });
  w.g(w.worktree, 'add', '-f', '.husky/_/pre-commit');
  w.g(w.worktree, 'commit', '-qm', 'forced');
  const out = await w.swap();
  assert.deepEqual(out.ignoredTracked, ['.husky/_/pre-commit']);
  const clean = world();
  assert.deepEqual((await clean.swap()).ignoredTracked, []);
});
