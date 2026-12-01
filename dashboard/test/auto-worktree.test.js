// The locked workspace's worktree (lib/auto-worktree.js): made by Starbase before a job's first session, from a local
// "org" repository and a fake gh. Real git on temp folders; nothing leaves the computer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { isJobBranch, makeAutoWorktree, worktreePlace } from '../lib/auto-worktree.js';
import { autoVerdict } from '../lib/auto-rules.js';
import { runGit } from '../lib/git.js';

const SLUG = 'orbit-526-status-filter';
const BRANCH = `feature/${SLUG}`;
const skip = process.platform === 'win32';

/** An org repository (bare), the person's checkout of it with a remote `moxie`, and a fake gh that makes refs in the org. */
function world({ repoName = 'orbit' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-auto-wt-')));
  const org = path.join(root, 'org.git');
  const repo = path.join(root, repoName);
  const seed = path.join(root, 'seed');
  const g = (dir, ...a) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', '-C', dir, ...a], { stdio: 'pipe' }).toString().trim();
  g(root, 'init', '-q', '--bare', '-b', 'main', org);
  g(root, 'clone', '-q', org, seed);
  const commit = (dir, name) => { fs.writeFileSync(path.join(dir, name), `${name}\n`); g(dir, 'add', '.'); g(dir, 'commit', '-qm', name); return g(dir, 'rev-parse', 'HEAD'); };
  const orgCommit = (name) => { const sha = commit(seed, name); g(seed, 'push', '-q', 'origin', 'HEAD:main'); return sha; };
  g(seed, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const first = orgCommit('one.txt');
  g(root, 'clone', '-q', org, repo);
  g(repo, 'remote', 'rename', 'origin', 'moxie');
  const newer = orgCommit('two.txt'); // the checkout hasn't seen this one
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    const ref = args.find((a) => a.startsWith('ref='))?.slice(4);
    const sha = args.find((a) => a.startsWith('sha='))?.slice(4);
    try { g(org, 'update-ref', ref, sha, ''); } catch { /* made already */ }
    return { ok: true, out: '{}', err: null };
  };
  const gits = [];
  const git = (args, options) => { gits.push(args); return runGit(args, options); };
  const orgHas = (b) => { try { return g(org, 'rev-parse', '--verify', '--quiet', `refs/heads/${b}`); } catch { return null; } };
  const make = (over = {}) => makeAutoWorktree({
    repo, slug: SLUG, branch: BRANCH, orgRemote: 'moxie', orgRepo: 'acme-org/orbit', profileWorktree: path.join(root, `orbit-${SLUG}`), git, gh, ...over,
  });
  return { root, org, repo, seed, g, commit, orgCommit, first, newer, calls, gits, gh, git, orgHas, make };
}

test('it fetches the org main, makes the worktree from that commit in the form Auto accepts, makes the org branch, and says where', { skip }, async () => {
  const w = world();
  const out = await w.make();
  const place = path.join(w.root, SLUG);
  assert.deepEqual(out, { worktree: place, branch: BRANCH, base: w.newer, gitDir: path.join(w.repo, '.git', 'worktrees', SLUG), gitCommonDir: path.join(w.repo, '.git') });
  assert.equal(w.g(place, 'rev-parse', 'HEAD'), w.newer, 'the newest org main, not what the checkout knew');
  assert.equal(w.g(place, 'symbolic-ref', 'HEAD'), `refs/heads/${BRANCH}`);
  const add = w.gits.find((a) => a.includes('worktree') && a.includes('add'));
  assert.deepEqual(add.slice(add.indexOf('worktree')), ['worktree', 'add', '--no-track', '-b', BRANCH, place, w.newer]);
  assert.throws(() => w.g(w.repo, 'config', `branch.${BRANCH}.remote`), 'nothing is tracked');
  assert.deepEqual(w.calls, [['api', '-X', 'POST', 'repos/acme-org/orbit/git/refs', '-f', `ref=refs/heads/${BRANCH}`, '-f', `sha=${w.newer}`]]);
  assert.equal(w.orgHas(BRANCH), w.newer);
  assert.equal(w.g(w.repo, 'symbolic-ref', 'HEAD'), 'refs/heads/main', 'the main checkout stays where it was');
  assert.equal(w.g(w.repo, 'rev-parse', 'HEAD'), w.first);
});

test('the two calls are ones Auto\'s own rules accept', { skip }, async () => {
  const w = world();
  const out = await w.make();
  const ctx = {
    cwd: w.repo, mainCheckout: w.repo, worktrees: [], featureDir: path.join(w.root, 'features', SLUG), specDirs: [], forkRemote: 'origin', branches: [],
    remoteUrl: (n) => (n === 'moxie' ? 'git@github.com:acme-org/orbit.git' : n === 'origin' ? 'git@github.com:me/orbit.git' : null),
    orgRemote: 'moxie', orgRepo: 'acme-org/orbit', orgShas: { [out.base]: true }, setup: { worktrees: [out.worktree], taken: [], never: [], starts: ['moxie/main'] },
  };
  const verdict = (command) => autoVerdict({ kind: 'card', toolName: 'Bash', input: { command }, hardLine: null, blockedPath: null }, ctx);
  const add = w.gits.find((a) => a.includes('worktree') && a.includes('add'));
  assert.equal(verdict(`git ${add.slice(add.indexOf('worktree')).join(' ')}`), null, 'the worktree add: plain');
  const gh = verdict(`gh ${w.calls[0].join(' ')}`);
  assert.equal(gh?.verdict, 'ask', 'the org branch call: the Approver is told the facts');
  assert.match(gh.why, /the workflow's org branch step/);
});

test('no hook runs: not post-checkout, not reference-transaction, not post-merge', { skip }, async () => {
  const w = world();
  const marker = path.join(w.root, 'hook-ran');
  for (const name of ['post-checkout', 'reference-transaction', 'post-merge', 'post-index-change']) fs.writeFileSync(path.join(w.repo, '.git', 'hooks', name), `#!/bin/sh\necho ${name} >> '${marker}'\n`, { mode: 0o755 });
  await w.make();
  w.orgCommit('three.txt');
  await w.make(); // the second try moves the worktree up
  assert.equal(fs.existsSync(marker), false);
  for (const a of w.gits) assert.ok(a.join(' ').includes('-c core.hooksPath=/dev/null'), a.join(' '));
});

test('where it goes: the profile\'s place, or the slug\'s own folder when the slug already starts with the place\'s word', { skip }, () => {
  const at = (slug, profileWorktree, otherWorktrees = []) => worktreePlace({ repo: '/w/orbit', slug, profileWorktree, otherWorktrees });
  assert.equal(at('orbit-526-filter', '/w/orbit-orbit-526-filter'), '/w/orbit-526-filter');
  assert.equal(at('csv-export', '/w/orbit-csv-export'), '/w/orbit-csv-export');
  assert.equal(at('orbit-526-filter', '/w/trees/orbit-526-filter'), '/w/trees/orbit-526-filter');
  assert.equal(at('orbit-526-filter', '/w/orbit-orbit-526-filter', ['/w/orbit-526-filter']), '/w/orbit-orbit-526-filter', 'another job\'s place is not taken');
});

test('the org branch that is there already: at the base or an older main commit is fine and is not made again; anything else fails in words and makes nothing', { skip }, async () => {
  for (const which of ['base', 'ancestor']) {
    const w = world();
    w.g(w.org, 'update-ref', `refs/heads/${BRANCH}`, which === 'base' ? w.newer : w.first);
    await w.make();
    assert.deepEqual(w.calls, [], which);
  }
  const w = world();
  const own = w.commit(w.seed, 'mine.txt');
  w.g(w.seed, 'push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`);
  await assert.rejects(w.make(), (err) => err.message.includes(`The org repository already has a branch ${BRANCH}`) && !/—|Error|fatal/.test(err.message));
  assert.equal(w.orgHas(BRANCH), own);
  assert.equal(fs.existsSync(path.join(w.root, SLUG)), false, 'no worktree');
  assert.throws(() => w.g(w.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${BRANCH}`), 'no branch');
  assert.deepEqual(w.calls, []);
});

test('a branch whose name ends like it is another branch', { skip }, async () => {
  const w = world();
  const own = w.commit(w.seed, 'mine.txt');
  w.g(w.seed, 'push', '-q', 'origin', `HEAD:refs/heads/other/${BRANCH}`);
  await w.make();
  assert.equal(w.orgHas(`other/${BRANCH}`), own);
  assert.equal(w.calls.length, 1);
});

test('gh refusing: in words; and fine when the branch was made meanwhile', { skip }, async () => {
  const w = world();
  await assert.rejects(w.make({ gh: async () => ({ ok: false, out: '', err: 'gh: Bad credentials (HTTP 401)' }) }), /The org branch .* could not be made: gh: Bad credentials/);
  const again = await w.make({ gh: async (args) => { await w.gh(args); return { ok: false, out: '', err: 'gh: Reference already exists (HTTP 422)' }; } });
  assert.equal(again.base, w.newer, 'the second try uses the worktree the first one made');
  assert.equal(w.orgHas(BRANCH), w.newer);
});

test('a second try: the worktree that is there is used when it is clean, and is moved up when the org main moved', { skip }, async () => {
  const w = world();
  const one = await w.make();
  assert.deepEqual(await w.make(), one, 'the same base');
  const third = w.orgCommit('three.txt');
  const two = await w.make();
  assert.deepEqual(two, { ...one, base: third });
  assert.equal(w.g(one.worktree, 'rev-parse', 'HEAD'), third);
  assert.equal(w.g(one.worktree, 'status', '--porcelain'), '');
  // Commits ahead of it can't be this job's: no session of it has run.
  const mine = w.commit(one.worktree, 'work.txt');
  await assert.rejects(w.make(), /has commits that are not on the main of moxie/);
  w.orgCommit('four.txt');
  await assert.rejects(w.make(), /has commits that are not on the main of moxie/);
  assert.equal(w.g(one.worktree, 'rev-parse', 'HEAD'), mine, 'left as it was');
});

test('a worktree that is there with anything in it but the checkout fails the start in words: changed, new, ignored (an env file), settings of its own, a submodule that is filled', { skip }, async () => {
  const start = async () => {
    const w = world();
    fs.writeFileSync(path.join(w.seed, '.gitignore'), '.env.local\nnode_modules/\n');
    w.orgCommit('ignores.txt');
    return { w, ...(await w.make()) };
  };
  const refused = (w, words) => assert.rejects(w.make(), words);
  const CHANGED = /has something in it besides the checkout/;
  let t = await start();
  fs.writeFileSync(path.join(t.worktree, 'one.txt'), 'changed\n');
  await refused(t.w, CHANGED);
  t = await start();
  fs.writeFileSync(path.join(t.worktree, 'left.txt'), 'x');
  await refused(t.w, CHANGED);
  t.w.g(t.w.repo, 'config', 'status.showUntrackedFiles', 'no');
  await refused(t.w, CHANGED);
  t = await start();
  fs.mkdirSync(path.join(t.worktree, 'app'));
  fs.writeFileSync(path.join(t.worktree, 'app', '.env.local'), 'SECRET=1');
  await refused(t.w, CHANGED);
  t = await start();
  fs.mkdirSync(path.join(t.worktree, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(t.worktree, 'node_modules', 'x', 'i.js'), '');
  await refused(t.w, CHANGED);
  t = await start();
  fs.writeFileSync(path.join(t.gitDir, 'config.worktree'), '');
  await refused(t.w, /has git settings of its own/);
  t = await start();
  // A submodule's folder, which git status is told not to look into.
  t.w.g(t.w.seed, 'update-index', '--add', '--cacheinfo', `160000,${t.w.first},sub`);
  fs.mkdirSync(path.join(t.w.seed, 'sub'));
  t.w.orgCommit('sub.txt');
  const again = await t.w.make();
  assert.deepEqual(fs.readdirSync(path.join(again.worktree, 'sub')), []);
  fs.writeFileSync(path.join(again.worktree, 'sub', '.env'), 'SECRET=1');
  await refused(t.w, CHANGED);
});

test('the fetch leaves the main checkout\'s FETCH_HEAD alone and keeps a pack', { skip }, async () => {
  const w = world();
  await w.make();
  assert.equal(fs.existsSync(path.join(w.repo, '.git', 'FETCH_HEAD')), false);
  const objects = path.join(w.repo, '.git', 'objects');
  assert.equal(fs.existsSync(path.join(objects, w.newer.slice(0, 2), w.newer.slice(2))), false, 'not a loose object');
  assert.ok(fs.readdirSync(path.join(objects, 'pack')).some((n) => n.endsWith('.pack')));
});

test('the branch alone is there (no worktree): used at the base or behind it; with commits of its own, ahead of the main or off an older one, it fails', { skip }, async () => {
  const w = world();
  w.g(w.repo, 'branch', BRANCH, w.first);
  assert.equal((await w.make()).base, w.newer);
  assert.equal(w.g(path.join(w.root, SLUG), 'rev-parse', 'HEAD'), w.newer);
  const x = world();
  const own = x.commit(x.repo, 'mine.txt');
  x.g(x.repo, 'branch', BRANCH, own);
  await assert.rejects(x.make(), /has commits that are not on the main of moxie/);
  assert.equal(fs.existsSync(path.join(x.root, SLUG)), false);
  const y = world();
  y.g(y.repo, 'fetch', '-q', 'moxie');
  y.g(y.repo, 'reset', '-q', '--keep', 'moxie/main');
  y.g(y.repo, 'branch', BRANCH, y.commit(y.repo, 'mine.txt'));
  await assert.rejects(y.make(), /has commits that are not on the main of moxie/, 'ahead of it');
});

test('a branch checked out somewhere else, a place with something else in it, a link, and a worktree git still lists but is gone: each fails in words', { skip }, async () => {
  const place = (w) => path.join(w.root, SLUG);
  let w = world();
  w.g(w.repo, 'worktree', 'add', '-q', '-b', BRANCH, path.join(w.root, 'elsewhere'));
  await assert.rejects(w.make(), /is already checked out in .*elsewhere/);
  w = world();
  fs.mkdirSync(place(w));
  await assert.rejects(w.make(), /There is already something at/);
  w = world();
  fs.mkdirSync(path.join(w.root, 'target'));
  fs.symlinkSync(path.join(w.root, 'target'), place(w));
  await assert.rejects(w.make(), /There is already something at/);
  w = world();
  w.g(w.repo, 'worktree', 'add', '-q', '-b', 'feature/another', place(w));
  await assert.rejects(w.make(), /is on another branch/);
  w = world();
  await w.make();
  fs.renameSync(place(w), path.join(w.root, 'moved-by-hand'));
  await assert.rejects(w.make(), /git worktree prune/);
  fs.symlinkSync(path.join(w.root, 'moved-by-hand'), place(w));
  await assert.rejects(w.make(), /There is already something at/, 'a link to the worktree itself');
});

test('a worktree whose .git file points somewhere else is not used, and no git runs in it', { skip }, async () => {
  const w = world();
  const { worktree } = await w.make();
  const evil = path.join(w.root, 'evil');
  fs.mkdirSync(evil);
  w.g(evil, 'init', '-q');
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(evil, '.git')}\n`);
  w.gits.length = 0;
  await assert.rejects(w.make(), /does not point at this repository/);
  assert.deepEqual(w.gits.filter((a) => a[a.indexOf('-C') + 1] === worktree), []);
});

test('the hotfix lane: the job\'s own hotfix/<slug> is a job\'s branch; any other hotfix/ name is not', () => {
  assert.equal(isJobBranch('hotfix/orbit-12-dial-drops', ['moxie'], { slug: 'orbit-12-dial-drops' }), true);
  assert.equal(isJobBranch('hotfix/orbit-12-dial-drops', ['moxie']), false, 'no slug: protected as before');
  assert.equal(isJobBranch('hotfix/orbit-12-dial-drops', ['moxie'], { slug: 'orbit-13-other' }), false, 'another job\'s');
  assert.equal(isJobBranch('hotfix/orbit-12-dial-drops-2', ['moxie'], { slug: 'orbit-12-dial-drops' }), false, 'exactly hotfix/<slug>, nothing longer');
  assert.equal(isJobBranch('hotfix/orbit-12-dial-drops/x', ['moxie'], { slug: 'orbit-12-dial-drops' }), false);
  assert.equal(isJobBranch('hotfix/a/b', ['moxie'], { slug: 'a/b' }), false, 'a slug with a slash is not a slug');
  assert.equal(isJobBranch('fix/orbit-12-dial-drops', ['moxie'], { slug: 'orbit-12-dial-drops' }), true);
});

test('makeAutoWorktree by lane: a hotfix lane job makes hotfix/<slug> and nothing else; any other job never makes a hotfix/ branch', { skip }, async () => {
  const hot = `hotfix/${SLUG}`;
  const w = world();
  const out = await w.make({ branch: hot, lane: 'hotfix' });
  assert.equal(out.branch, hot);
  assert.equal(w.orgHas(hot), w.newer);
  for (const lane of ['release', null, undefined]) {
    const r = world();
    await assert.rejects(r.make({ branch: hot, lane }), /is not a name for a job's branch/, String(lane));
    assert.deepEqual(r.calls, [], `${lane}: nothing made on GitHub`);
  }
  const f = world();
  await assert.rejects(f.make({ branch: BRANCH, lane: 'hotfix' }), new RegExp(`works on hotfix/${SLUG}`));
  await assert.rejects(f.make({ branch: 'hotfix/orbit-1-other', lane: 'hotfix' }), /is not a name for a job's branch/);
  assert.deepEqual(f.calls, []);
});

test('names that are never a job\'s branch, and places that are never a job\'s folder', { skip }, async () => {
  const w = world();
  for (const branch of ['main', 'staging', 'master', 'develop', 'release/1', 'moxie/x', 'HEAD', '-b', 'a..b', 'a b', 'refs/heads/x', 'feature/x.lock', `feature/${'a'.repeat(300)}`, 'a'.repeat(40), '']) {
    await assert.rejects(w.make({ branch }), /is not a name for a job's branch/, branch);
  }
  for (const profileWorktree of [w.repo, w.root, path.join(w.repo, '.git', 'wt'), path.join(w.root, 'not-there', 'wt'), 'relative', null]) {
    await assert.rejects(w.make({ slug: 'csv', profileWorktree }), /worktree/, String(profileWorktree));
  }
  await assert.rejects(w.make({ orgRemote: 'nope' }), /could not be fetched/);
  await assert.rejects(w.make({ orgRemote: '--upload-pack=x' }), /org remote/);
  await assert.rejects(w.make({ orgRepo: null }), /org remote/);
  await assert.rejects(w.make({ gh: null }), /GitHub/);
  assert.deepEqual(w.calls, []);
});

test('an address with a password in it is never in the words', { skip }, async () => {
  const w = world();
  const git = async (args, o) => { if (args.includes('fetch')) throw Object.assign(new Error('x'), { stderr: "fatal: unable to access 'https://me:ghp_secret@github.com/acme/x/': no" }); return runGit(args, o); };
  await assert.rejects(w.make({ git }), (err) => /could not be fetched/.test(err.message) && !err.message.includes('ghp_secret'));
});

test('two at once in one repository: both are made', { skip }, async () => {
  const w = world();
  const other = { slug: 'orbit-527-export', branch: 'fix/orbit-527-export', profileWorktree: path.join(w.root, 'orbit-orbit-527-export') };
  const [a, b] = await Promise.all([w.make(), w.make(other)]);
  assert.equal(a.base, b.base);
  assert.notEqual(a.gitDir, b.gitDir);
  assert.equal(w.g(b.worktree, 'symbolic-ref', 'HEAD'), 'refs/heads/fix/orbit-527-export');
});

test('a place under a folder that is a link is recorded as it really is', { skip }, async () => {
  const w = world();
  fs.mkdirSync(path.join(w.root, 'trees'));
  fs.symlinkSync(path.join(w.root, 'trees'), path.join(w.root, 'link'));
  const out = await w.make({ profileWorktree: path.join(w.root, 'link', SLUG) });
  assert.equal(out.worktree, path.join(w.root, 'trees', SLUG));
});
