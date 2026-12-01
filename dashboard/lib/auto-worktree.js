// The locked workspace's worktree: made by Starbase, before a job's first session, so that session can run in it. The
// rule: what is made here is what Auto's own rules accept from a Foreman (lib/auto-rules.js: the worktree from a full
// commit of the org's main, the org branch by one gh call with its two fields), in the job's own place and on the job's
// own branch, and nothing that was there before is changed, moved or removed. What can't be told fails the start, in words.
//
//   makeAutoWorktree(…)  fetches the org's main, makes the worktree and its branch from it, makes the branch of the same name
//                        on the org repository, and returns { worktree, branch, base, gitDir, gitCommonDir }
//   worktreePlace(…)     where a job's worktree goes
//
// What is there already (a second try, or a job that was started again):
//   the worktree     used when it is this job's place and branch, has nothing in it but the checkout (ignored files count:
//                    an env file an earlier job left must not be in a locked folder), no git settings of its own, and its
//                    branch has no commit that is not on the org's main;
//   the branch       with no worktree: the same last rule. No session of this job has run, so no commit can be its own.
//                    One that is behind is moved up to the org's main (a fast-forward);
//   the org branch   used when it is at the org's main or at an older commit of it.
// Anything else fails. A start that fails later leaves the worktree and the branches; the next try uses them (the runner
// takes back the rest, so it has the same name).
//
// Every git here runs with its hooks off (a post-checkout hook must not run) and goes into no submodule, and none runs inside a worktree that was
// there before its .git file has been seen to point at this repository.

import fs from 'node:fs';
import path from 'node:path';

import { NEVER_JOB_BRANCH, slugWorktreeOf } from './auto-context.js';
import { runGit } from './git.js';
import { ORG_REMOTES } from './hard-lines.js';

const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never', '-c', 'submodule.recurse=false', '-c', 'fetch.unpackLimit=1'];
const QUICK_MS = 20_000;
const SLOW_MS = 180_000; // a fetch, or the checkout of a large repository
const NAME = /^[A-Za-z0-9][\w.-]{0,99}$/;
const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
// As auto-rules.js has them: branches that are never a job's, and a name git may read as a commit.
const PROTECTED = /^(main|master|staging|stage|production|prod|develop|development|trunk|release([/-].*)?|releases\/.*|hotfix\/.*)$/i;
const COMMIT_NAME = /^[0-9a-f]{40}$/i;

const MAC = process.platform === 'darwin';
const fold = (x) => (MAC ? String(x).toLowerCase() : String(x));
const inside = (p, dir) => { const rel = path.relative(fold(dir), fold(p)); return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };
const lstat = (p) => { try { return fs.lstatSync(p); } catch (err) { if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null; throw err; } };
const fail = (why) => { throw new Error(why); };

/** What a failed git or gh said, on one line, without a sign-in in an address. */
function said(err) {
  if (err?.killed) return 'it took too long.';
  const line = String(err?.stderr || err?.err || err?.message || err || '').split('\n').map((l) => l.trim()).find(Boolean) ?? 'it failed';
  return `${line.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1').replace(/^(fatal|error):\s*/i, '').slice(0, 300).replace(/[.\s]+$/, '')}.`;
}

/** git's own environment without anything that names another repository, and with no prompt for a password. */
function gitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE)$/.test(k)));
  return { ...env, GIT_TERMINAL_PROMPT: '0', ...(env.GIT_SSH_COMMAND ? {} : { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }) };
}

/**
 * Is this a name for a job's branch: a plain one, never a protected one, HEAD, a full ref, a commit's, or one that starts with a
 * remote's name? slug: given only for a job in the hotfix lane (lib/lane.js), or from Starbase's own record of a branch it
 * made: then exactly hotfix/<slug> is a job's branch too. No other hotfix/ name ever is.
 */
export function isJobBranch(branch, remotes = [], { slug = null } = {}) {
  const b = typeof branch === 'string' ? branch : '';
  if (!/^[A-Za-z0-9][\w./-]{0,199}$/.test(b) || b.includes('..') || b.includes('//') || b.endsWith('/') || b.endsWith('.')) return false;
  if (b.split('/').some((x) => x.startsWith('.') || x.endsWith('.lock')) || b === 'HEAD' || b.startsWith('refs/')) return false;
  const ownHotfix = typeof slug === 'string' && NAME.test(slug) && b === `hotfix/${slug}`;
  if ((PROTECTED.test(b) && !ownHotfix) || NEVER_JOB_BRANCH.test(b) || COMMIT_NAME.test(b)) return false;
  return !(b.includes('/') && ['origin', ...ORG_REMOTES, ...remotes].includes(b.split('/')[0]));
}

/**
 * Where a job's worktree goes: the profile's place; or, when that says the ticket's word twice (../orbit-{slug} with the
 * slug orbit-526-…), the folder next to the repository named by the slug, as a Foreman makes it (lib/auto-context.js
 * slugWorktreeOf), unless that is another job's place.
 */
export function worktreePlace({ repo, slug, profileWorktree, otherWorktrees = [] }) {
  const base = path.basename(profileWorktree);
  const word = base.endsWith(slug) ? base.slice(0, base.length - slug.length) : '';
  if (!word || !slug.startsWith(word)) return profileWorktree;
  return slugWorktreeOf({ repo, slug, profileWorktree, otherWorktrees }) ?? profileWorktree;
}

/** git worktree list --porcelain: [{ path, branch }], the main checkout first. */
function parseList(text) {
  const list = [];
  for (const line of String(text).split('\n')) {
    if (line.startsWith('worktree ')) list.push({ path: path.resolve(line.slice(9)), branch: null });
    else if (line.startsWith('branch ') && list.length) list.at(-1).branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  return list;
}

/** A small plain file's one line, or null. */
function lineOf(file) {
  const st = lstat(file);
  if (!st?.isFile() || st.size > 4096) return null;
  const text = fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  return text.includes('\n') ? null : text;
}
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };

/** The worktree's record in the repository, when its .git file and that record name each other; else it throws. */
function recordOf(worktree, gitCommonDir) {
  const no = () => fail(`The .git file in ${worktree} does not point at this repository's record of it, so that folder can't be used.`);
  const pointer = lineOf(path.join(worktree, '.git'));
  const gitDir = pointer?.startsWith('gitdir: ') ? real(path.resolve(worktree, pointer.slice(8))) : null;
  if (!gitDir || fold(path.dirname(gitDir)) !== fold(path.join(gitCommonDir, 'worktrees'))) no();
  const back = lineOf(path.join(gitDir, 'gitdir'));
  const common = lineOf(path.join(gitDir, 'commondir'));
  if (!back || fold(real(path.dirname(path.resolve(gitDir, back))) ?? '') !== fold(worktree)) no();
  if (!common || fold(real(path.resolve(gitDir, common)) ?? '') !== fold(gitCommonDir)) no();
  return gitDir;
}

const same = (a, b) => fold(real(a) ?? path.resolve(a)) === fold(real(b) ?? path.resolve(b));

/**
 * What is here already of the job's worktree and branch, read and never changed: { listed (the worktree at its place, to
 * take up, or null), tip (its branch's commit, or null) }. Throws, in words, for anything that can't be this job's.
 */
async function whatIsThere({ run, tipOf, isIn, main, place, branch, base, orgRemote, gitCommonDir }) {
  const list = parseList(await run(main, ['worktree', 'list', '--porcelain']).catch((err) => fail(`The repository's worktrees could not be read: ${said(err)}`)));
  const st = lstat(place);
  const listed = list.slice(1).find((x) => same(x.path, place)) ?? null;
  if (st && (!st.isDirectory() || !listed)) fail(`There is already something at ${place} that is not this job's worktree. Move it away, then start the job again.`);
  if (!st && listed) fail(`Git still lists a worktree at ${place}, but the folder is gone. Run git worktree prune in ${main}, then start the job again.`);
  if (listed && listed.branch !== branch) fail(`The worktree at ${place} is on another branch (${listed.branch ?? 'none'}), so it can't be this job's. Move it away, then start the job again.`);
  const elsewhere = list.find((x) => x.branch === branch && !same(x.path, place));
  if (elsewhere) fail(`The branch ${branch} is already checked out in ${elsewhere.path}.`);
  const tip = await tipOf(`refs/heads/${branch}`);
  if (tip && !(await isIn(tip, base))) fail(`The branch ${branch} is already there and has commits that are not on the main of ${orgRemote}, so it can't be this job's. Rename it if it is not needed, then start the job again.`);
  if (!listed) return { listed, tip };
  // Before any git runs in it: its pointers. Then nothing but the checkout, whatever the person's status settings hide.
  const gitDir = recordOf(place, gitCommonDir);
  if (lstat(path.join(gitDir, 'config.worktree'))) fail(`The worktree at ${place} has git settings of its own, so it can't be used. Move it away, then start the job again.`);
  let more;
  try {
    more = (await run(place, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=all'])).trim() !== '';
    // Status was told not to look into a submodule's folder: an empty one is the checkout's, as git leaves it.
    const subs = (await run(place, ['ls-files', '-s', '-z'])).split('\0').filter((l) => l.startsWith('160000 ')).map((l) => path.join(place, l.slice(l.indexOf('\t') + 1)));
    more ||= subs.some((d) => lstat(d) && (!lstat(d).isDirectory() || fs.readdirSync(d).length > 0));
  } catch (err) { fail(`The worktree at ${place} could not be read: ${said(err)}`); }
  if (more) fail(`The worktree at ${place} has something in it besides the checkout (changed, new or ignored files). Move it away, then start the job again.`);
  return { listed, tip };
}

// One at a time in a repository: two fetches at once would want the same ref.
const turns = new Map();
function inTurn(key, fn) {
  const mine = (turns.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  turns.set(key, mine);
  return mine.finally(() => { if (turns.get(key) === mine) turns.delete(key); });
}

/**
 * Makes (or takes up again) the worktree of one job. in:
 *   repo             the repository's main checkout
 *   slug, branch     the job's name and its branch (lib/options.js ticketBranch)
 *   lane             the lane decided at the start (lib/lane.js): only 'hotfix' lets the branch be hotfix/<slug>, and then
 *                    only that one
 *   orgRemote        the org repository's remote here, and orgRepo its name on GitHub (owner/name)
 *   profileWorktree  where the repository's profile puts the worktree (lib/repos.js worktreeFor); otherWorktrees: every other job's
 *   git(args, options) -> { stdout }   lib/git.js runGit          gh(args) -> { ok, out, err }   lib/git.js ghRunner
 * out: { worktree, branch, base, gitDir, gitCommonDir }: real paths, and base the full commit of the org's main it starts
 * from. Throws an Error whose message is for a person.
 */
export async function makeAutoWorktree({ repo, slug, branch, orgRemote, orgRepo, profileWorktree, otherWorktrees = [], lane = null, git = runGit, gh }) {
  if (typeof repo !== 'string' || !path.isAbsolute(repo)) fail('The job\'s repository is not known, so its worktree can\'t be made.');
  if (typeof slug !== 'string' || !NAME.test(slug)) fail('The job\'s name can\'t be used for a worktree\'s folder.');
  if (typeof orgRemote !== 'string' || !NAME.test(orgRemote) || typeof orgRepo !== 'string' || !REPO.test(orgRepo)) fail('This repository has no org remote on GitHub that Starbase knows, so the job\'s worktree and its org branch can\'t be made.');
  // The lane decided at the start (lib/lane.js): a hotfix lane job's branch is hotfix/<slug> and nothing else; any other job's
  // (the release lane, or a lane not known) is never a hotfix/ one.
  const hotfix = lane === 'hotfix';
  if (!isJobBranch(branch, [orgRemote], hotfix ? { slug } : {})) fail(`"${String(branch).slice(0, 60)}" is not a name for a job's branch.`);
  if (hotfix && branch !== `hotfix/${slug}`) fail(`A job in the hotfix lane works on hotfix/${slug}, not "${String(branch).slice(0, 60)}".`);
  if (typeof profileWorktree !== 'string' || !path.isAbsolute(profileWorktree)) fail('Where the job\'s worktree goes is not known.');
  if (typeof gh !== 'function') fail('GitHub can\'t be asked from here, so the org branch can\'t be made.');

  const env = gitEnv();
  const run = async (dir, args, timeout = QUICK_MS) => String((await git(['-C', dir, ...SAFE, ...args], { timeout, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })).stdout ?? '');
  const quiet = async (dir, args) => { try { return (await run(dir, args)).trim() || null; } catch { return null; } };

  const gitCommonDir = real(path.resolve(repo, await quiet(repo, ['rev-parse', '--git-common-dir']) ?? 'not-a-repository/'));
  if (!gitCommonDir || path.basename(gitCommonDir) !== '.git' || !lstat(gitCommonDir)?.isDirectory()) fail(`${repo} is not a plain git checkout, so the job's worktree can't be made from it.`);
  const main = path.dirname(gitCommonDir);

  // The place, as it really is: its folder is there, and it is neither the main checkout, a folder that holds it, nor inside .git.
  const wanted = path.resolve(worktreePlace({ repo, slug, profileWorktree, otherWorktrees }));
  const parent = real(path.dirname(wanted));
  if (!parent) fail(`The job's worktree can't be made at ${wanted}: ${path.dirname(wanted)} is not there.`);
  const place = path.join(parent, path.basename(wanted));
  if (inside(main, place) || inside(place, gitCommonDir)) fail(`The job's worktree can't be made at ${place}: that is the repository itself.`);

  return inTurn(gitCommonDir, async () => {
    const tipOf = (ref) => quiet(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    // Is commit a in commit b? What git can't say is no.
    const isIn = async (a, b) => { try { await run(repo, ['merge-base', '--is-ancestor', a, b]); return true; } catch { return false; } };

    // The org's main, fresh. The refspec is written out: whatever the remote's own says, this ref is the commit fetched now.
    // Never the person's FETCH_HEAD (their own pull may be about to read it), and kept as a pack.
    try { await run(repo, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', orgRemote, `+refs/heads/main:refs/remotes/${orgRemote}/main`], SLOW_MS); } catch (err) { fail(`The org's main could not be fetched from ${orgRemote}: ${said(err)}`); }
    const base = await tipOf(`refs/remotes/${orgRemote}/main`);
    if (!base || !SHA.test(base)) fail(`Git does not know ${orgRemote}/main after the fetch, so the job's worktree can't be made.`);

    // What the org repository has under this name now: a commit, or null.
    const onOrg = async () => {
      let text;
      try { text = await run(repo, ['ls-remote', '--heads', orgRemote, `refs/heads/${branch}`], QUICK_MS * 2); } catch (err) { fail(`The org repository's branches could not be read from ${orgRemote}: ${said(err)}`); }
      return text.split('\n').map((l) => l.split('\t')).find(([, ref]) => ref?.trim() === `refs/heads/${branch}`)?.[0]?.trim() ?? null;
    };
    const checkOrg = async (sha) => { if (!SHA.test(sha) || !(await isIn(sha, base))) fail(`The org repository already has a branch ${branch}, with commits that are not on its main. Rename or remove that branch if it is not needed, then start the job again.`); };
    const there = await onOrg();
    if (there) await checkOrg(there);

    const { listed, tip } = await whatIsThere({ run, tipOf, isIn, main, place, branch, base, orgRemote, gitCommonDir });
    if (!listed) {
      try { await run(repo, ['worktree', 'add', ...(tip ? [place, branch] : ['--no-track', '-b', branch, place, base])], SLOW_MS); } catch (err) { fail(`The job's worktree could not be made at ${place}: ${said(err)}`); }
    }

    // As it is now, whatever made it: a real folder at the place, this repository's, on the job's branch, from the base.
    if (!lstat(place)?.isDirectory() || fold(real(place) ?? '') !== fold(place)) fail(`The job's worktree could not be made at ${place}: what is there is not a plain folder.`);
    const gitDir = recordOf(place, gitCommonDir);
    if (await quiet(place, ['symbolic-ref', 'HEAD']) !== `refs/heads/${branch}`) fail(`The worktree at ${place} is not on the branch ${branch}.`);
    if (tip && tip !== base) {
      try { await run(place, ['merge', '--quiet', '--ff-only', base], SLOW_MS); } catch (err) { fail(`The branch ${branch} could not be moved up to the newest main of ${orgRemote}: ${said(err)}`); }
    }
    if (await tipOf(`refs/heads/${branch}`) !== base) fail(`The worktree at ${place} does not start from the newest main of ${orgRemote}.`);

    // Last, what others can see: the branch of the same name on the org repository. A no is fine when it was made meanwhile.
    if (!there) {
      let res;
      try { res = await gh(['api', '-X', 'POST', `repos/${orgRepo}/git/refs`, '-f', `ref=refs/heads/${branch}`, '-f', `sha=${base}`]); } catch (err) { res = { ok: false, err: err?.message }; }
      if (res?.ok !== true) {
        const now = await onOrg();
        if (!now) fail(`The org branch ${branch} could not be made: ${said(res)}`);
        await checkOrg(now);
      }
    }
    return { worktree: place, branch, base, gitDir, gitCommonDir };
  });
}
