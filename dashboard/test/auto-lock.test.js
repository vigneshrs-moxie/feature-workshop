// The locked workspace's settings (lib/auto-lock.js): the lists a job's session gets, its temp folder and its environment.
// What the lists do to a real git is in auto-lock-real.test.js; what runs outside the lock is in auto-outside.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { allBut, HIDDEN_ENV, insidePrefix, lineOf, lockedEnv, lockFor, makeLockTemp, seedScratch } from '../lib/auto-lock.js';
import { SECRET_DIRS } from '../lib/auto-rules.js';
import { SIGN_IN_NAMES } from '../lib/approver.js';
import { git, places } from './helpers/lock-places.js';

const onWindows = process.platform === 'win32';
const only = { skip: onWindows && 'the lock is macOS\'s' };

/** A glob of the sandbox's as Claude Code reads it for a denied path, compared as macOS does (both in lower case, names decomposed). */
const denies = (glob, p) => new RegExp(`^${glob.toLowerCase().replace(/[.^$+{}()|\\]/g, '\\$&').replace(/\*\*\//g, '\0A').replace(/\*\*/g, '\0B').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0A/g, '(.*/)?').replace(/\0B/g, '.*')}(/.*)?$`, 'u').test(p.normalize('NFD').toLowerCase());
const denied = (list, p) => list.some((g) => denies(g, p));

// ---------- lockFor ----------

const uid = process.getuid?.() ?? 0;
/** Is this path open for reading: not closed, or closed and opened again (a longer opened path wins, as the sandbox has it). */
const readable = (f, p) => !denied(f.denyRead, p) || (denied(f.allowRead, p) && !f.denyRead.some((d) => denies(d, p) && f.allowRead.some((a) => denies(a, d) && a !== d)));

test('the lock is on, can\'t be skipped, and nothing may leave it', only, () => {
  const p = places();
  const lock = lockFor(p.lockPlaces(p.jobs[0]));
  assert.equal(lock.enabled, true);
  assert.equal(lock.failIfUnavailable, true);
  assert.equal(lock.autoAllowBashIfSandboxed, true);
  assert.equal(lock.allowUnsandboxedCommands, false);
  assert.deepEqual(lock.excludedCommands, []);
  assert.ok(!lock.enableWeakerNestedSandbox && !lock.enableWeakerNetworkIsolation && !lock.allowAppleEvents);
  assert.deepEqual(lock.network, {
    allowedDomains: ['registry.npmjs.org', '*.npmjs.org', 'binaries.prisma.sh', 'fonts.googleapis.com', 'fonts.gstatic.com'],
    strictAllowlist: true, allowLocalBinding: false, allowUnixSockets: [], allowAllUnixSockets: false, allowMachLookup: ['com.apple.trustd.agent'],
  });
  assert.equal(lock.filesystem.disabled, false);
});

test('a job may write its worktree, its folder, its part of its temp folder and git\'s few places, and no shared cache', only, () => {
  const p = places();
  const j = p.jobs[0];
  const g = p.gitCommonDir;
  const temp = makeLockTemp({ featureDir: j.featureDir });
  const { allowWrite } = lockFor(p.lockPlaces(j)).filesystem;
  assert.deepEqual(allowWrite, [
    j.worktree, j.featureDir, path.join(g, 'worktrees', path.basename(j.worktree)), `${temp}/claude-${uid}`, `${temp}/scratch`, `${g}/objects`,
    `${g}/logs/refs/heads/${j.branch}`, `${g}/refs/heads/${j.branch}`, `${g}/refs/heads/${j.branch}.lock`, `${g}/packed-refs.lock`,
  ]);
});

test('never written: the worktree\'s pointer, hooks and servers; any .git; git\'s settings, pointers, packs; other branches and records', only, () => {
  const p = places();
  const j = p.jobs[0];
  const g = p.gitCommonDir;
  const temp = makeLockTemp({ featureDir: j.featureDir });
  const record = `${g}/worktrees/${path.basename(j.worktree)}`;
  const list = lockFor(p.lockPlaces(j)).filesystem.denyWrite;
  for (const x of [
    `${j.worktree}/.git`, `${j.worktree}/.claude`, `${j.worktree}/.claude/settings.json`, `${j.worktree}/.mcp.json`,
    ...[j.worktree, j.featureDir, `${temp}/claude-${uid}`, `${temp}/scratch`, record, `${g}/objects`].flatMap((d) => [`${d}/sub/.git`, `${d}/a/b/.GIT/config`, `${d}/x/.git/hooks/post-checkout`]),
    ...['commondir', 'gitdir', 'config.worktree', 'config.worktree.lock', 'hooks/pre-commit', 'FETCH_HEAD', 'modules/x/config'].map((n) => `${record}/${n}`),
    ...['config', 'config.lock', 'config.worktree', 'commondir', 'hooks', 'hooks/pre-push', 'info/attributes', 'info/exclude', 'modules/x/config', 'remotes/evil', 'branches/evil', 'lost-found/x', 'packed-refs', 'packed-refs.new', 'HEAD', 'HEAD.lock', 'ORIG_HEAD', 'FETCH_HEAD',
      'index', 'shallow', 'rr-cache/x', 'lfs/x', 'reftable/x', 'rebase-merge/done', 'objectsx', 'obj', 'ref', 'logs2', 'worktree', 'objects/info/alternates', 'objects/pack/pack-1.pack', 'refs/remotes/origin/main', 'refs/tags/v1', 'refs/stash', 'refs/replace/abc', 'refs/headsx',
      'refs/heads/main', 'refs/heads/staging', 'refs/heads/main.lock', 'refs/heads/feature/orbit-526', 'refs/heads/feature/orbit-526-date', 'refs/heads/feature/orbit-526-dates-two', 'refs/heads/feature/orbit-526-dates-', 'refs/heads/feature/orbit-527-dates', 'refs/heads/feature/o', 'refs/heads/feature/orbit-526-dates.1',
      'refs/heads/feature/orbit-526-dates.lock2', 'refs/heads/fix/orbit-526-dates', 'refs/heads/feature2/x', 'refs/heads/featur/x', 'refs/heads/feature-x/y', 'refs/heads/feature/Ünder', 'refs/heads/feature/_x', 'refs/heads/feature/#1', 'refs/heads/feature/]x',
      'logs/HEAD', 'logs/refs/remotes/origin/main', 'logs/refs/stash', 'logs/refs/heads/main', 'logs/refs/heads/feature/orbit-526-dates-two',
      'worktrees/orbit-526-dates-two/HEAD', 'worktrees/orbit-526-dates-two/commondir', 'worktrees/orbit-526/HEAD', 'worktrees/not-made-yet/config.worktree'].map((n) => `${g}/${n}`),
    `${j.featureDir}/options.json`, `${j.featureDir}/auto-log.md`, `${j.featureDir}/checks/abc1234.log`, `${p.home}/.claude/skills/one`, `${p.home}/.claude/agents/x.md`, '/tmp/claude/x', '/private/tmp/claude/x',
  ]) assert.ok(denied(list, x), `${x.replace(p.top, '')} is denied`);
});

test('and what a commit, a rebase and the work itself write is not denied', only, () => {
  const p = places();
  const j = p.jobs[0];
  const g = p.gitCommonDir;
  const temp = makeLockTemp({ featureDir: j.featureDir });
  const record = `${g}/worktrees/${path.basename(j.worktree)}`;
  const list = lockFor(p.lockPlaces(j)).filesystem.denyWrite;
  for (const x of [
    `${j.worktree}/app/src/a.ts`, `${j.worktree}/.gitignore`, `${j.worktree}/.github/workflows/ci.yml`, `${j.worktree}/node_modules/x/.gitkeep`, `${j.worktree}/.env.example`, `${j.worktree}/refs/heads/main`, `${j.worktree}/logs/x`, `${temp}/scratch/origin.git/config`, `${temp}/scratch/origin.git/HEAD`, `${j.worktree}/fixtures/x.git/refs/heads/main`,
    `${j.featureDir}/status.json`, `${j.featureDir}/plan.md`,
    ...['HEAD', 'HEAD.lock', 'index', 'index.lock', 'COMMIT_EDITMSG', 'ORIG_HEAD', 'MERGE_HEAD', 'REBASE_HEAD', 'rebase-merge/done', 'logs/HEAD', 'AUTO_MERGE', 'refs/rewritten/x', 'refs/bisect/bad'].map((n) => `${record}/${n}`),
    ...['objects/ab', 'objects/ab/cdef', 'objects/ab/tmp_obj_x', `refs/heads/${j.branch}`, `refs/heads/${j.branch}.lock`, `logs/refs/heads/${j.branch}`, 'packed-refs.lock', 'refs/heads/feature', 'refs/heads', 'refs', 'logs/refs/heads/feature', 'worktrees', 'objects'].map((n) => `${g}/${n}`),
    `${temp}/scratch/npm/_cacache/x`, `${temp}/claude-${uid}/t.txt`,
  ]) assert.ok(!denied(list, x), `${x.replace(p.top, '')} is not denied by ${list.find((e) => denies(e, x))}`);
});

test('reading: the home folder is closed but for what a job needs', only, () => {
  const p = places();
  const j = p.jobs[0];
  const temp = makeLockTemp({ featureDir: j.featureDir });
  const nodeBin = path.join(p.home, '.nvm', 'versions', 'node', 'v1', 'bin');
  const lock = lockFor(p.lockPlaces(j, { searchPath: `${nodeBin}:${p.home}/.ssh:${p.home}:/usr/bin:${p.home}/.claude/projects/other:relative`, execPath: path.join(nodeBin, 'node') }));
  const f = lock.filesystem;
  const env = f.denyRead.filter((x) => x.includes('/**/.env')); // the settings files in every folder the job writes, but the tracked example
  assert.equal(env.length, 12);
  assert.deepEqual(f.denyRead.filter((x) => !env.includes(x)), [p.home, '/Users', '/Volumes', '/private/tmp', '/private/var/folders', '/private/var/tmp', '/opt/homebrew/var', '/usr/local/var', '/Library/PostgreSQL', `${p.home}/.config/git/credentials`]);
  for (const x of [
    ...SECRET_DIRS.map((n) => `${p.home}/${n}/x`), `${p.home}/.netrc`, `${p.home}/.npmrc`, `${p.home}/.claude.json`, `${p.home}/.zshrc`, `${p.home}/.psql_history`, `${p.home}/.pgpass`, `${p.home}/.viminfo`, `${p.home}/Documents/x`, `${p.home}/Library/Application Support/com.vercel.cli/auth.json`, `${p.home}/Library/Cookies/x`,
    p.stateDir, `${p.home}/.claude/settings.json`, `${p.home}/.claude/projects/other/x`, `${p.home}/.claude/history.jsonl`, p.jobs[1].featureDir, p.jobs[1].worktree, `${p.main}/.env`, `${p.main}/a.txt`, `${p.home}/Projects`, `${p.home}/.config/git/credentials`, `${p.home}/.config/gh/hosts.yml`,
    `${p.home}/Projects/workflow/README.md`, '/Users/someone/x', '/Volumes/disk/x', `/private/tmp/claude-${uid}/x`, `${fs.realpathSync(os.tmpdir())}/other-program/x`, '/private/var/tmp/x', '/opt/homebrew/var/postgresql@17/base',
  ]) assert.ok(!readable(f, x), `${x.replace(p.top, '')} is closed`);
  for (const x of [
    `${j.worktree}/.env.example`, `${j.featureDir}/plan.md`, `${p.gitCommonDir}/config`, `${p.gitCommonDir}/packed-refs`, `${p.home}/.gitconfig`, `${p.home}/.config/git/ignore`, `${temp}/out.txt`, `${temp}/claude-${uid}/x`, `${nodeBin}/node`, `${p.home}/.nvm/versions/node/v1/lib/node_modules/npm/x.js`,
    `${p.home}/.claude/skills/feature/SKILL.md`, `${p.home}/.claude/shell-snapshots/x.sh`, `${p.home}/Projects/workflow/skills/one/run.sh`, '/usr/bin/git', '/opt/homebrew/bin/gh',
  ]) assert.ok(readable(f, x), `${x.replace(p.top, '')} can be read`);
  assert.ok(!f.allowRead.includes(`${p.home}/.ssh`) && !f.allowRead.includes(p.home) && !f.allowRead.some((a) => a.startsWith(`${p.home}/.claude/projects/other`)), 'a folder on the path is not enough');
});

test('of the transcripts, only the resumed session\'s own tool-results are read (final fix wave, item 6)', only, () => {
  const p = places();
  const j = p.jobs[0];
  const munged = j.worktree.replace(/[^A-Za-z0-9]/g, '-');
  const mine = `${p.home}/.claude/projects/${munged}`;
  const lock = lockFor(p.lockPlaces(j, { sessionId: 'sess-1' }));
  assert.ok(readable(lock.filesystem, `${mine}/sess-1/tool-results/r.txt`));
  for (const x of [`${mine}/sess-1.jsonl`, `${mine}/other-session.jsonl`, `${mine}/other-session/tool-results/r.txt`, `${mine}/sess-1/subagents/a.jsonl`]) assert.ok(!readable(lock.filesystem, x), x.replace(p.top, ''));
  const fresh = lockFor(p.lockPlaces(j));
  assert.ok(!fresh.filesystem.allowRead.some((a) => a.includes('/.claude/projects/')), 'a new session: none');
  const odd = lockFor(p.lockPlaces(j, { sessionId: '../x' }));
  assert.ok(!odd.filesystem.allowRead.some((a) => a.includes('/.claude/projects/')));
});

test('the lists stay short: in the prompt of every session, however many checkouts there are', only, () => {
  const p = places({ a: 'feature/orbit-526-last-month-option', b: 'feature/x' });
  const j = p.jobs[0];
  for (let i = 0; i < 60; i++) git(p.main, 'worktree', 'add', '-q', '--no-track', '-b', `feature/orbit-${i}-some-other-work`, path.join(p.home, 'Projects', `orbit-${i}-some-other-work`), p.base);
  const size = (over) => {
    const f = lockFor(p.lockPlaces(j, over)).filesystem;
    const text = JSON.stringify({ read: { denyOnly: f.denyRead, allowWithinDeny: f.allowRead }, write: { allowOnly: f.allowWrite, denyWithinAllow: f.denyWrite } });
    return text.split(p.home).join('/Users/someone').split(p.home.replace(/[^A-Za-z0-9]/g, '-')).join('-Users-someone').length; // as long as a real home folder's name
  };
  const alone = size({});
  assert.ok(alone < 8000, String(alone)); // the evidence and settings-file rules (Nov 24, 28)
  const others = Array.from({ length: 60 }, (_, i) => path.join(p.home, 'Projects', `orbit-${i}-some-other-work`));
  assert.equal(size({ otherCheckouts: others, otherJobs: Array.from({ length: 60 }, (_, i) => p.make('home', '.claude', 'feature-work', `other-${i}`)), secretPaths: [path.join(p.home, 'keys')] }), alone);
});

test('another checkout, another job or a secret that is elsewhere, or inside an open folder, is closed by name', only, () => {
  const p = places();
  const j = p.jobs[0];
  const away = fs.mkdtempSync('/private/tmp/sb-test-');
  const away2 = '/opt/starbase-test/elsewhere';
  const inMine = path.join(j.worktree, 'vendor');
  fs.mkdirSync(inMine);
  const f = lockFor(p.lockPlaces(j, { otherCheckouts: [away, away2], secretPaths: [inMine, path.join(p.home, 'Documents')] })).filesystem;
  assert.ok(!f.denyRead.includes(away), 'closed already');
  assert.ok(f.denyRead.includes(away2) && f.denyRead.includes(inMine) && f.denyWrite.includes(inMine));
  assert.ok(!f.denyRead.includes(path.join(p.home, 'Documents')), 'closed already');
});

test('git\'s own settings can be read, with what they include or name; one that holds a token stops the lock', only, () => {
  const p = places();
  const j = p.jobs[0];
  fs.writeFileSync(path.join(p.home, '.gitconfig'), '[user]\n\tname = T\n[include]\n\tpath = ~/dot/more.gitconfig\n[core]\n\texcludesFile = ~/dot/ignore\n');
  p.make('home', 'dot');
  fs.writeFileSync(path.join(p.home, 'dot', 'more.gitconfig'), '[alias]\n\tst = status\n');
  const f = lockFor(p.lockPlaces(j)).filesystem;
  for (const n of ['.gitconfig', 'dot/more.gitconfig', 'dot/ignore']) assert.ok(readable(f, path.join(p.home, n)), n);
  assert.ok(!readable(f, path.join(p.home, 'dot', 'other')));
  for (const [file, text] of [['dot/more.gitconfig', '[url "https://me:tok@github.com/"]\n\tinsteadOf = x\n'], ['.gitconfig', '[http]\n\textraheader = AUTHORIZATION: basic x\n'], ['Projects/orbit/.git/config', '[remote "o"]\n\turl = https://ghp_x@github.com/o/r\n']]) {
    const at = path.join(p.home, file);
    const was = fs.readFileSync(at, 'utf8');
    fs.writeFileSync(at, was + text);
    assert.throws(() => lockFor(p.lockPlaces(j)), /hold a password or a token/, file);
    fs.writeFileSync(at, was);
  }
  fs.writeFileSync(path.join(p.home, '.gitconfig'), '[broken\n');
  assert.throws(() => lockFor(p.lockPlaces(j)), /can't be read/);
});

test('each path is given as written and as it really is', only, () => {
  const p = places();
  const above = `${p.top}-as-written`;
  fs.symlinkSync(p.top, above);
  const link = path.join(above, 'home');
  const j = { ...p.jobs[0], worktree: path.join(link, 'Projects', p.jobs[0].slug), featureDir: path.join(link, '.claude', 'feature-work', p.jobs[0].slug) };
  const lock = lockFor({ ...p.lockPlaces(j), home: link, stateDir: path.join(link, '.starbase') });
  const f = lock.filesystem;
  for (const [list, n] of [[f.allowWrite, `Projects/${j.slug}`], [f.denyWrite, `Projects/${j.slug}/.claude`], [f.denyWrite, `Projects/${j.slug}/.git`], [f.denyWrite, `Projects/${j.slug}/**/.git`], [f.denyRead, null], [f.allowRead, `Projects/${j.slug}`], [f.allowRead, `.claude/feature-work/${j.slug}`]]) {
    for (const top of [link, p.home]) assert.ok(list.includes(n === null ? top : `${top}/${n}`), `${top}/${n}`);
  }
});

test('it throws, in words, when a folder is missing, is a link or a file, or is not what a job\'s is', only, () => {
  const p = places();
  const j = p.jobs[0];
  const ok = p.lockPlaces(j);
  assert.ok(lockFor(ok));
  const file = path.join(p.top, 'file');
  fs.writeFileSync(file, '');
  const link = path.join(p.top, 'link');
  fs.symlinkSync(j.worktree, link);
  const said = /The locked workspace can't be made: /;
  for (const k of ['worktree', 'featureDir', 'mainCheckout', 'gitCommonDir', 'gitDir', 'stateDir', 'home']) {
    for (const bad of [undefined, null, '', 'relative', path.join(p.top, 'nowhere'), file, link, `${ok[k]}/../x`, `${ok[k]}*`, `${ok[k]}\n`, '/']) assert.throws(() => lockFor({ ...ok, [k]: bad }), said, `${k}: ${bad}`);
  }
  for (const branch of [undefined, '', 'main', 'staging', 'a..b', '-x', 'feature/', '/feature', 'feature/x.lock', 'feature/x*', 'feature/x y', 'feature/é', '.x']) assert.throws(() => lockFor({ ...ok, branch }), /branch is not a job's own|a character/, String(branch));
  assert.throws(() => lockFor({ ...ok, gitDir: path.join(p.gitCommonDir, 'worktrees', p.jobs[1].slug) }), /does not point|does not know/, 'another worktree\'s record');
  assert.throws(() => lockFor({ ...ok, featureDir: p.home }), said, 'the home folder');
  assert.throws(() => lockFor({ ...ok, otherJobs: [path.dirname(j.featureDir)] }), /holds this one's/);
  assert.throws(() => lockFor({ ...ok, secretPaths: [j.worktree] }), /must not read/);
  assert.throws(() => lockFor({ ...ok, stateDir: j.worktree }), said);
  assert.throws(() => lockFor({ ...ok, temp: path.join(p.top, 'nowhere') }), said);
  assert.throws(() => lockFor({ ...ok, temp: p.make('a-temp-folder-whose-path-is-long') }), /too long for Claude Code/);
  for (const k of ['otherCheckouts', 'otherJobs', 'secretPaths', 'readRoots']) assert.throws(() => lockFor({ ...ok, [k]: [`${p.home}/x*`] }), said, k);
  assert.throws(() => lockFor(), said);
});

test('it throws rather than leave something out: a folder it can\'t list, a pointer that is not plain, a name it has no rules for', only, () => {
  const said = /The locked workspace can't be made: /;
  const broken = (change, why = said) => { const p = places(); const at = p.lockPlaces(p.jobs[0]); change(at, p); assert.throws(() => lockFor(at), why); };
  const put = (f, text) => fs.writeFileSync(f, text);
  broken((at) => put(path.join(at.worktree, '.git'), 'gitdir: /tmp\n'), /\.git file/);
  broken((at) => put(path.join(at.worktree, '.git'), `gitdir: ${at.gitDir}\nx\n`), /\.git file/);
  broken((at) => { fs.renameSync(path.join(at.worktree, '.git'), path.join(at.worktree, 'was')); fs.symlinkSync('was', path.join(at.worktree, '.git')); }, /\.git file/);
  broken((at) => put(path.join(at.gitDir, 'commondir'), '/tmp\n'), /commondir/);
  broken((at) => put(path.join(at.gitDir, 'gitdir'), '/tmp/.git\n'), /does not know/);
  broken((at) => { fs.renameSync(path.join(at.gitDir, 'HEAD'), path.join(at.gitDir, 'H')); fs.symlinkSync('H', path.join(at.gitDir, 'HEAD')); }, /HEAD/);
  for (const n of ['FETCH_HEAD', 'ORIG_HEAD', 'config.worktree']) broken((at, p) => { if (fs.existsSync(path.join(at.gitDir, n))) fs.renameSync(path.join(at.gitDir, n), path.join(at.gitDir, 'was')); fs.symlinkSync(path.join(p.home, '.zshrc'), path.join(at.gitDir, n)); }, new RegExp(n));
  broken((at) => { fs.renameSync(path.join(at.gitDir, 'logs'), path.join(at.gitDir, 'l')); fs.symlinkSync('l', path.join(at.gitDir, 'logs')); }, /logs/);
  broken((at, p) => { put(path.join(p.home, 'x'), ''); fs.linkSync(path.join(p.home, 'x'), path.join(at.gitDir, 'FETCH_HEAD')); }, /FETCH_HEAD/);
  broken((at) => fs.mkdirSync(path.join(at.gitCommonDir, 'reftable')), /no rules/);
  broken((at, p) => { const d = path.join(p.home, '.claude', 'agents'); put(d, 'not a folder'); });
  broken((at, p) => fs.chmodSync(path.join(p.home, '.claude', 'skills'), 0));
  // A worktree whose record has a name with a letter the rules can't tell apart.
  const p = places();
  git(p.main, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/odd', path.join(p.home, 'Projects', 'orbit+odd'), p.base);
  const at = { ...p.lockPlaces(p.jobs[0]), worktree: path.join(p.home, 'Projects', 'orbit+odd'), branch: 'feature/odd', gitDir: path.join(p.gitCommonDir, 'worktrees', 'orbit+odd') };
  assert.throws(() => lockFor(at), /a character its rules can't be written for/);
});

test('it makes the branch\'s folders in .git, since the sandbox refuses to', only, () => {
  const p = places();
  const j = p.jobs[0];
  git(p.main, 'pack-refs', '--all');
  lockFor(p.lockPlaces(j));
  for (const top of ['refs/heads/feature', 'logs/refs/heads/feature']) assert.ok(fs.lstatSync(path.join(p.gitCommonDir, top)).isDirectory());
});

test('the job\'s temp folder: short, its own, the same each time; a link, another\'s or an open one stops the lock', only, () => {
  const p = places();
  const { featureDir } = p.jobs[0];
  const temp = makeLockTemp({ featureDir });
  assert.match(temp, /^\/private\/tmp\/sb-[0-9a-f]{8}$/);
  assert.equal(makeLockTemp({ featureDir }), temp);
  assert.notEqual(makeLockTemp({ featureDir: p.jobs[1].featureDir }), temp);
  const inIt = [temp, `${temp}/claude-${uid}`, `${temp}/scratch`];
  for (const d of inIt) { const s = fs.lstatSync(d); assert.ok(s.isDirectory() && s.uid === uid && (s.mode & 0o777) === 0o700, d); }
  assert.ok(Buffer.byteLength(inIt[1]) <= 44, 'Claude Code uses it only when it is this short');
  const base = p.make('b');
  assert.throws(() => makeLockTemp({ featureDir, base }), /too long for Claude Code/);
  // Not as it was left: no lock.
  fs.chmodSync(temp, 0o755);
  assert.throws(() => makeLockTemp({ featureDir }), /not this person's own folder/);
  assert.throws(() => lockFor(p.lockPlaces(p.jobs[0], { temp })), /not this person's own folder/);
  fs.chmodSync(temp, 0o700);
  fs.renameSync(`${temp}/scratch`, `${temp}/was`);
  fs.symlinkSync(`${temp}/was`, `${temp}/scratch`);
  assert.throws(() => makeLockTemp({ featureDir }), /not this person's own folder/);
  const linked = makeLockTemp({ featureDir: p.jobs[1].featureDir });
  fs.renameSync(linked, `${linked}x`);
  fs.symlinkSync(`${linked}x`, linked);
  assert.throws(() => makeLockTemp({ featureDir: p.jobs[1].featureDir }), /not this person's own folder/);
});

test('allBut tells every other name apart, and never the kept ones', () => {
  const keep = ['orbit-526-dates_x', 'orbit-526-dates_x.lock'];
  const list = allBut('/r/', keep);
  for (const n of [...keep, 'ORBIT-526-Dates_x']) assert.ok(!denied(list, `/r/${n}`), n);
  const others = new Set(['a', '-', '.', '_', 'o', 'z9', 'orbit-526-dates_x-', 'orbit-526-dates_x.', 'orbit-526-dates_x.loc', 'orbit-526-dates_x.lock.lock', 'orbit-526-dates_x2', 'main', 'é', 'orbit-526-dates_é', '漢', '😀']);
  for (let i = 0; i <= keep[0].length; i++) {
    others.add(keep[0].slice(0, i));
    for (const c of 'az09-._~!@#,=+]{^ é') { others.add(keep[0].slice(0, i) + c + keep[0].slice(i + 1)); others.add(keep[0].slice(0, i) + c); }
  }
  for (const n of others) if (n && !keep.includes(n)) assert.ok(denied(list, `/r/${n}`), n);
  assert.throws(() => allBut('/r/', ['a b']), /a character/);
});

// ---------- the environment ----------

test('a locked session\'s environment has no token, password or key but Claude Code\'s own sign-in, and nothing of git\'s or gh\'s', () => {
  const env = { PATH: '/bin', HOME: '/h', LANG: 'en', HTTPS_PROXY: 'http://u:p@proxy:1', KEYBOARD: 'x', TOKENS: '4', TMPDIR: '/t', GITTER: 'x' };
  const kept = { ...env };
  for (const n of HIDDEN_ENV) env[n] = 'x';
  for (const n of ['MY_TOKEN', 'my_token', 'A_SECRET', 'DB_PASSWORD', 'X_API_KEY', 'SIGNING_KEY', 'npm_config_//registry.npmjs.org/:_authToken', 'database_url', 'A_PAT', 'B_AUTH', 'C_COOKIE', 'D_CREDENTIALS', 'E_DSN',
    'GIT_DIR', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_VALUE_0', 'GIT_SSH_COMMAND', 'GH_HOST', 'GH_CONFIG_DIR', 'GITHUB_ACTIONS', 'git_dir']) env[n] = 'x';
  env.SOME_ADDRESS = 'postgres://me:secret@127.0.0.1/db';
  for (const n of SIGN_IN_NAMES) { env[n] = 'sign-in'; kept[n] = 'sign-in'; }
  env.NOT_TEXT = 7;
  assert.deepEqual(lockedEnv(env), kept);
  assert.equal(env.MY_TOKEN, 'x', 'the one it was given is not changed');
});

test('with the temp folder: Claude Code keeps locked commands\' files there, and nothing else is moved', () => {
  assert.deepEqual(lockedEnv({ PATH: '/bin', TMPDIR: '/t', CLAUDE_TMPDIR: '/x', CLAUDE_CODE_TMPDIR: '/y', npm_config_cache: '/h/.npm' }, { temp: '/private/tmp/sb-1' }), { PATH: '/bin', TMPDIR: '/t', npm_config_cache: '/h/.npm', CLAUDE_CODE_TMPDIR: '/private/tmp/sb-1' });
  assert.throws(() => lockedEnv({}, { temp: 'rel' }), /./);
});

test('its Bash commands don\'t see the sign-in either', only, () => {
  const p = places();
  const names = lockFor(p.lockPlaces(p.jobs[0])).credentials.envVars;
  for (const n of [...HIDDEN_ENV, ...SIGN_IN_NAMES]) assert.ok(names.some((e) => e.name === n && e.mode === 'deny'), n);
});

test('what goes in front of a locked command: its caches in the scratch folder, and the command\'s own exit code', only, () => {
  const prefix = insidePrefix({ temp: '/private/tmp/sb-it\'s' });
  const out = spawnSync('/bin/sh', ['-c', `${prefix}printf '%s\\n' "$npm_config_cache" "$XDG_CACHE_HOME"; git config gc.auto; git config maintenance.auto; echo "$HUSKY"; exit 3`], { encoding: 'utf8', cwd: os.tmpdir() });
  assert.equal(out.stdout, '/private/tmp/sb-it\'s/scratch/npm\n/private/tmp/sb-it\'s/scratch/cache\n0\nfalse\n0\n');
  assert.equal(out.status, 3);
  for (const bad of [undefined, '', 'rel', '/a\nb']) assert.throws(() => insidePrefix({ temp: bad }), /./);
});

// ---------- the scratch folder's first content ----------

test('Prisma\'s engines are copied into the job\'s own cache once, and never through a link', only, () => {
  const p = places();
  const engines = path.join(p.home, '.cache', 'prisma', 'master', 'abc');
  fs.mkdirSync(engines, { recursive: true });
  fs.writeFileSync(path.join(engines, 'schema-engine'), 'engine', { mode: 0o755 });
  const fresh = (i) => makeLockTemp({ featureDir: p.make('home', '.claude', 'feature-work', `seed-${i}`) });
  const at = (temp) => path.join(temp, 'scratch', 'cache', 'prisma');
  const a = fresh(1);
  assert.equal(seedScratch({ home: p.home, temp: a }), true);
  assert.equal(fs.readFileSync(path.join(at(a), 'master', 'abc', 'schema-engine'), 'utf8'), 'engine');
  assert.ok(fs.lstatSync(path.join(at(a), 'master', 'abc', 'schema-engine')).mode & 0o100);
  fs.writeFileSync(path.join(at(a), 'mine'), 'x');
  assert.equal(seedScratch({ home: p.home, temp: a }), false, 'there already: left as it is');
  assert.ok(fs.existsSync(path.join(at(a), 'mine')) && !fs.existsSync(path.join(at(a), 'prisma')));
  // Links on the way or at the end: nothing is copied, and nothing lands where they point.
  const target = p.make('target');
  const b = fresh(2);
  fs.mkdirSync(path.join(b, 'scratch', 'cache'));
  fs.symlinkSync(target, at(b));
  assert.equal(seedScratch({ home: p.home, temp: b }), false);
  const c = fresh(3);
  fs.symlinkSync(target, path.join(c, 'scratch', 'cache'));
  assert.equal(seedScratch({ home: p.home, temp: c }), false);
  const d = fresh(4);
  fs.renameSync(path.join(d, 'scratch'), path.join(d, 'was'));
  fs.symlinkSync(target, path.join(d, 'scratch'));
  assert.equal(seedScratch({ home: p.home, temp: d }), false);
  const e = fresh(5);
  fs.mkdirSync(path.join(e, 'scratch', 'cache'));
  fs.symlinkSync(path.join(p.top, 'nowhere'), at(e));
  assert.equal(seedScratch({ home: p.home, temp: e }), false, 'a link that goes nowhere');
  assert.deepEqual(fs.readdirSync(target), []);
  assert.equal(fs.existsSync(path.join(p.top, 'nowhere')), false);
  // Nothing to copy, or a link there: nothing, and no failure.
  assert.equal(seedScratch({ home: p.make('bare-home'), temp: fresh(6) }), false);
  const linked = p.make('linked-home', '.cache');
  fs.symlinkSync(path.join(p.home, '.ssh'), path.join(linked, 'prisma'));
  const f = fresh(7);
  assert.equal(seedScratch({ home: path.dirname(linked), temp: f }), false);
  assert.equal(fs.existsSync(at(f)), false);
  for (const bad of [undefined, 'rel', path.join(p.top, 'nowhere-at-all')]) assert.equal(seedScratch({ home: p.home, temp: bad }), false);
});

test('one line of a file is read without waiting: a pipe, a folder, a link, a second name and a long file give none', only, () => {
  const p = places();
  const f = (n) => path.join(p.top, n);
  fs.writeFileSync(f('one'), 'a line\n');
  assert.equal(lineOf(f('one')), 'a line');
  spawnSync('/usr/bin/mkfifo', [f('pipe')]);
  fs.symlinkSync(f('one'), f('link'));
  fs.writeFileSync(f('two'), 'a\nb\n');
  fs.writeFileSync(f('long'), 'x'.repeat(5000));
  fs.writeFileSync(f('named'), 'a line\n');
  fs.linkSync(f('named'), f('again'));
  for (const n of ['link', 'two', 'long', 'named', 'home', 'nowhere']) assert.equal(lineOf(f(n)), null, n);
  // In a process of its own: a reading that waits would stop this one for good.
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { lineOf } from ${JSON.stringify(new URL('../lib/auto-lock.js', import.meta.url).href)}; console.log(lineOf(${JSON.stringify(f('pipe'))}));`], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.stdout, 'null\n');
});
