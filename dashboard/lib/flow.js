// The flow map (Home): where each job's work is on its way to main, per repo.
//
// The Orbit flow (the git workflow docs): a job's branch lives in its worktree, is pushed to your
// fork (origin/<branch>), goes by PR #1 to the same-named org branch (moxie/<branch>), by PR #2
// into moxie/staging, and reaches moxie/main with the release PR (staging → main) that carries
// everything in staging. A repo without an org remote or a staging branch has a shorter flow:
// fork → main.
//
// Where a job is comes from its PRs, not from git ancestry: PRs are squash-merged, so a branch's
// own commits never show up in staging. "In staging" = its PR into staging merged; "in main" = that
// PR's merge commit is in the org's main. A job in the hotfix lane (lib/lane.js: its branch starts
// with hotfix/) skips staging: its PR #2 goes from the org hotfix branch into main, and "in main" is
// that PR merged (a bot brings main back into staging afterwards). The counts (ahead/behind main and staging, unpushed,
// uncommitted) come from local git, after a fetch.
//
//   gatherRepo()   the facts for one repo: git (read-only; `fetch` also runs git fetch --prune of
//                  both remotes) and one `gh pr list` on the org repo
//   flowView()     pure: the facts → the map's repos, lanes and boxes
//   FlowWatch      keeps the view fresh: the network every 10 minutes (or on Refresh), every
//                  minute (Settings → Workflow: 1, 5, 10 or 30) while a job waits on a reviewer or
//                  its checks (packet Q: isWaiting), the local counts every minute and when jobs
//                  change; one refresh at a time. view().github is the GitHub line: when GitHub
//                  was last read, whether it is being read now, and why it couldn't be, in words
//   githubProblem()  gh's error → { words, run }: "GitHub didn't answer. gh isn't signed in: run gh auth login"
//
// Nothing here writes to a repo or to GitHub.

import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { execGit, noFsmonitorEnv } from './git.js';
import path from 'node:path';

import { ORG_REMOTES, ORG_URL } from './hard-lines.js';
import { currentRegistry } from './repos.js';

export const NETWORK_EVERY_MS = 10 * 60 * 1000;
export const LOCAL_EVERY_MS = 60 * 1000;
/** While a job waits on someone (packet Q), GitHub is read this often by default. */
export const WAITING_EVERY_MS = 60 * 1000;

/**
 * Why GitHub couldn't be read, in words, with the line to run when there is one. err: gh's first
 * error line (the repo's errors, "gh pr list: …"), or null.
 */
export function githubProblem(err) {
  const e = String(err ?? '').replace(/^gh pr list:\s*/, '');
  if (!e) return null;
  if (/auth login|not logged in|authenticat|HTTP 401|bad credentials/i.test(e)) return { words: 'GitHub didn’t answer. gh isn’t signed in: run gh auth login', run: 'gh auth login' };
  if (/ENOENT|command not found|not installed|spawn gh/i.test(e)) return { words: 'GitHub didn’t answer. gh isn’t installed: install it from cli.github.com, then run gh auth login', run: 'gh auth login' };
  if (/timed? ?out|ETIMEDOUT|ECONNRESET|ENOTFOUND|could not resolve|network|connection|error connecting/i.test(e)) return { words: 'GitHub didn’t answer. The network looks down: it tries again by itself.', run: null };
  if (/rate limit|HTTP 403/i.test(e)) return { words: 'GitHub didn’t answer: it asks us to slow down for a while. It tries again by itself.', run: null };
  return { words: `GitHub didn’t answer: ${e.slice(0, 200)}`, run: null };
}
const BRANCH = /^(?!-)[\w./-]{1,200}$/;

// start(args, options, callback): execGit, or execFile for gh.
function run(start, args, { cwd, timeout = 15000 } = {}) {
  return new Promise((resolve) => {
    start(args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } },
      (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout ?? ''), err: err ? String(stderr || err.message).split('\n')[0] : null }));
  });
}
const git = (dir, args, opts) => run(execGit, ['-C', dir, ...args], opts);
const execGh = (args, options, callback) => execFile('gh', args, { ...options, env: noFsmonitorEnv(options.env) }, callback);

/** "Owner/name" for a GitHub address, or null. */
export function githubSlug(url) {
  const m = /github\.com[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(String(url ?? ''));
  return m ? `${m[1]}/${m[2]}` : null;
}

/** "3\t5" (git rev-list --left-right --count A...B) → { ahead: 3, behind: 5 }. */
export function parseCounts(out) {
  const m = /^(\d+)\s+(\d+)/.exec(String(out ?? '').trim());
  return m ? { ahead: Number(m[1]), behind: Number(m[2]) } : null;
}

/** A PR's checks in one word: 'failing', 'pending', 'passing', or null when it has none. */
export function checksOf(rollup) {
  const list = Array.isArray(rollup) ? rollup : [];
  if (!list.length) return null;
  const word = (c) => String(c?.conclusion || c?.state || c?.status || '').toUpperCase();
  if (list.some((c) => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(word(c)))) return 'failing';
  if (list.some((c) => ['PENDING', 'QUEUED', 'IN_PROGRESS', 'EXPECTED', 'WAITING', 'REQUESTED', ''].includes(word(c)))) return 'pending';
  return 'passing';
}

const PR_FIELDS = 'number,title,state,isDraft,headRefName,baseRefName,headRepositoryOwner,url,reviewDecision,mergedAt,mergeCommit,statusCheckRollup,updatedAt,createdAt';

/** One PR from gh's JSON, trimmed to what the map shows. */
export function prOf(p) {
  return {
    number: p.number, title: p.title ?? '', url: p.url ?? null,
    state: p.state === 'OPEN' && p.isDraft ? 'draft' : String(p.state ?? '').toLowerCase(), // open | draft | merged | closed
    head: p.headRefName, base: p.baseRefName, headOwner: p.headRepositoryOwner?.login ?? null,
    review: p.reviewDecision ? String(p.reviewDecision).toLowerCase() : null, // approved | changes_requested | review_required
    checks: checksOf(p.statusCheckRollup), mergedAt: p.mergedAt ?? null, mergeCommit: p.mergeCommit?.oid ?? null,
    updatedAt: p.updatedAt ?? null,
    createdAt: p.createdAt ?? null, // when it was opened
  };
}

// The PR to show for an arrow: the newest open one, else the newest merged, else the newest closed.
export function pickPr(prs) {
  const sorted = [...prs].sort((a, b) => b.number - a.number);
  return sorted.find((p) => p.state === 'open' || p.state === 'draft') ?? sorted.find((p) => p.state === 'merged') ?? sorted[0] ?? null;
}

// The repo's profile (lib/repos.js, the runner's registry), or null.
async function registeredProfile(repo) {
  const hit = await currentRegistry()?.profileFor(repo).catch(() => null);
  return hit?.ok ? hit.profile : null;
}

/**
 * The facts for one repo. jobs: [{ slug, branch, worktree }]. fetch: also git fetch --prune both
 * remotes and read the org's PRs with gh. prs: the PRs from the last network refresh (kept when
 * this one doesn't read them). profileFor(repo): its profile (lib/profile.js) or null; the org
 * remote, the fork and the org's GitHub name come from it when it names them.
 */
export async function gatherRepo({ repo, jobs, fetch = false, prs = null, git: gitFn = git, gh = (args) => run(execGh, args, { timeout: 30000 }), profileFor = registeredProfile }) {
  const errors = [];
  const remotesOut = await gitFn(repo, ['remote', '-v']);
  const remotes = new Map();
  for (const line of remotesOut.out.split('\n')) {
    const m = /^(\S+)\s+(\S+)\s+\(push\)$/.exec(line);
    if (m) remotes.set(m[1], m[2]);
  }
  const profile = await profileFor(repo);
  const named = (n) => (n && remotes.has(n) ? n : null);
  const orgName = named(profile?.remotes?.org) ?? [...remotes].find(([n, u]) => ORG_REMOTES.includes(n) || ORG_URL.test(u))?.[0] ?? null;
  const forkFrom = named(profile?.remotes?.fork) ?? 'origin';
  const forkName = remotes.has(forkFrom) && forkFrom !== orgName ? forkFrom : null;
  const upstream = orgName ?? forkName; // where main (and staging) live
  if (fetch) {
    for (const r of [orgName, forkName].filter(Boolean)) {
      const res = await gitFn(repo, ['fetch', '--prune', '--quiet', r], { timeout: 90000 });
      if (!res.ok) errors.push(`git fetch ${r}: ${res.err}`);
    }
  }
  const exists = async (dir, ref) => (await gitFn(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).ok;
  const counts = async (dir, a, b) => parseCounts((await gitFn(dir, ['rev-list', '--left-right', '--count', `${a}...${b}`])).out);
  const tip = async (ref) => {
    const r = await gitFn(repo, ['log', '-1', '--format=%H%x09%cI%x09%s', ref]);
    const [sha, at, subject] = r.ok ? r.out.trim().split('\t') : [];
    return sha ? { sha, at, subject } : null;
  };
  const main = upstream && await exists(repo, `${upstream}/main`) ? `${upstream}/main` : null;
  const staging = orgName && await exists(repo, `${orgName}/staging`) ? `${orgName}/staging` : null;

  let prList = prs;
  const orgSlug = profile?.github ?? githubSlug(remotes.get(orgName ?? '') ?? remotes.get(forkName ?? '') ?? '');
  if (fetch && orgSlug) {
    const res = await gh(['pr', 'list', '--repo', orgSlug, '--state', 'all', '--limit', '200', '--json', PR_FIELDS]);
    if (res.ok) { try { prList = JSON.parse(res.out).map(prOf); } catch { errors.push('gh pr list: unreadable output'); } } else errors.push(`gh pr list: ${res.err}`);
  }
  // Which of the jobs' merged PRs into staging have reached main (their merge commit is in main).
  const inMain = {};
  const branches = new Set(jobs.map((j) => j.branch).filter(Boolean));
  if (main) {
    for (const p of prList ?? []) {
      if (p.state === 'merged' && p.base === 'staging' && p.mergeCommit && branches.has(p.head)) inMain[p.mergeCommit] = (await gitFn(repo, ['merge-base', '--is-ancestor', p.mergeCommit, main])).ok;
    }
  }

  const jobFacts = [];
  for (const j of jobs) {
    if (!j.branch || !BRANCH.test(j.branch)) { jobFacts.push({ slug: j.slug, branch: j.branch ?? null }); continue; }
    const wt = j.worktree && (await gitFn(j.worktree, ['rev-parse', '--git-dir'])).ok ? j.worktree : null;
    const dir = wt ?? repo;
    const head = wt ? 'HEAD' : (await exists(repo, `refs/heads/${j.branch}`) ? `refs/heads/${j.branch}` : forkName && await exists(repo, `${forkName}/${j.branch}`) ? `${forkName}/${j.branch}` : null);
    const f = { slug: j.slug, branch: j.branch, worktree: wt, hasHead: Boolean(head) };
    if (head) {
      if (main) f.vsMain = await counts(dir, head, main);
      if (staging) f.vsStaging = await counts(dir, head, staging);
      if (forkName) f.fork = await exists(dir, `${forkName}/${j.branch}`) ? { exists: true, ...(await counts(dir, head, `${forkName}/${j.branch}`)) } : { exists: false };
      // The matching org branch is made from main when the job starts: ahead counts what it holds that main doesn't.
      if (orgName) {
        const ref = `${orgName}/${j.branch}`;
        f.org = { exists: await exists(dir, ref) };
        const own = f.org.exists && main ? await counts(dir, ref, main) : null;
        if (own) f.org.ahead = own.ahead;
      }
      if (wt) f.dirty = (await gitFn(wt, ['status', '--porcelain', '--ignore-submodules=all'])).out.split('\n').filter(Boolean).length;
    }
    jobFacts.push(f);
  }
  return {
    repo, name: path.basename(repo), fetchedNow: fetch,
    org: orgName ? { remote: orgName, url: remotes.get(orgName), slug: githubSlug(remotes.get(orgName)) } : null,
    fork: forkName ? { remote: forkName, url: remotes.get(forkName), owner: githubSlug(remotes.get(forkName))?.split('/')[0] ?? null } : null,
    main: main ? { ref: main, tip: await tip(main) } : null,
    staging: staging ? { ref: staging, tip: await tip(staging), vsMain: main ? await counts(repo, staging, main) : null } : null,
    prs: prList, inMain, jobs: jobFacts, errors,
  };
}

// ---------- pure: facts → the map ----------

const POSITIONS = ['local', 'fork', 'org', 'staging', 'main'];

/**
 * Whether a job is in the hotfix lane, and a one-line warning when its decided lane and its branch disagree. decided: the
 * lane Starbase decided at the start (options.json lane_decided.lane, lib/lane.js), else null (an older job, a terminal's):
 * then the branch's first word decides. { hotfix, conflict: string | null }.
 */
export function hotfixOf(decided, branch) {
  const b = typeof branch === 'string' ? branch : '';
  const byBranch = /^hotfix\//.test(b);
  if (decided !== 'hotfix' && decided !== 'release') return { hotfix: byBranch, conflict: null };
  const hotfix = decided === 'hotfix';
  if (!b || hotfix === byBranch) return { hotfix, conflict: null };
  return {
    hotfix,
    conflict: hotfix
      ? `This job is in the hotfix lane, but its branch ${b} does not start with hotfix/: CI only lets hotfix/ branches into main.`
      : `This job is in the release lane, but its branch ${b} is a hotfix/ one: its PR #2 is looked for into staging, not main.`,
  };
}

/**
 * One job's lane. facts: from gatherRepo (its repo's) and the job's own. job: { slug, title, lane?, … }
 * as the snapshot has it (lane: the decided lane, 'release' or 'hotfix'). Returns the lane: where the work is and each
 * arrow's PR.
 */
export function laneOf(job, jf, repoFacts) {
  const prs = (repoFacts.prs ?? []).filter((p) => p.head === jf?.branch);
  const forkOwner = repoFacts.fork?.owner ?? null;
  const fromFork = (p) => !forkOwner || p.headOwner === forkOwner || p.headOwner !== repoFacts.org?.slug?.split('/')[0];
  const hasStaging = Boolean(repoFacts.staging);
  const twoStep = Boolean(repoFacts.org && repoFacts.fork); // fork → org branch → staging
  // The hotfix lane: its PR #2 goes into main, never into staging. The decided lane when the job has one, else its branch.
  const { hotfix, conflict } = hotfixOf(job.lane ?? null, jf?.branch ?? job.branch ?? null);
  const pr1 = twoStep ? pickPr(prs.filter((p) => p.base === jf?.branch && fromFork(p))) : null;
  const toStaging = hasStaging && !hotfix ? pickPr(prs.filter((p) => p.base === 'staging')) : null;
  const toMain = pickPr(prs.filter((p) => p.base === 'main'));
  let pr2 = hotfix ? toMain : toStaging ?? (!hasStaging ? toMain : null);
  // A new round of work: a PR #1 opened after the last merge into staging. That merge was an earlier
  // round's; this round hasn't reached staging yet, so it isn't the arrow's PR now. Judged by time (a
  // sync PR #1 opened before that merge can carry a higher number, Nov 18); by number when a date is missing.
  const openedAfter = (a, b) => {
    const opened = Date.parse(a.createdAt ?? ''), merged = Date.parse(b.mergedAt ?? '');
    return Number.isFinite(opened) && Number.isFinite(merged) ? opened > merged : a.number > b.number;
  };
  const newRound = Boolean(pr1 && pr2?.state === 'merged' && pr1.state !== 'closed' && openedAfter(pr1, pr2));
  if (newRound) pr2 = null;
  let position = 'local';
  if (jf?.fork?.exists) position = 'fork';
  // With a fork, the org branch is there from the start, empty: only one that holds work, or a merged PR #1, places the job on it.
  if ((twoStep && (pr1?.state === 'merged' || (jf?.org?.exists && jf.org.ahead > 0))) || (repoFacts.org && !repoFacts.fork && jf?.org?.exists)) position = 'org';
  if (newRound) position = pr1.state === 'merged' ? 'org' : jf?.fork?.exists ? 'fork' : position;
  else {
    if (hasStaging && toStaging?.state === 'merged') position = 'staging';
    if (hasStaging && toStaging?.state === 'merged' && toStaging.mergeCommit && repoFacts.inMain?.[toStaging.mergeCommit]) position = 'main';
    if ((!hasStaging || hotfix) && toMain?.state === 'merged') position = 'main';
  }
  return {
    slug: job.slug, title: job.title ?? null, branch: jf?.branch ?? job.branch ?? null, worktree: jf?.worktree ?? null,
    position, reached: POSITIONS.indexOf(position),
    vsMain: jf?.vsMain ?? null, vsStaging: jf?.vsStaging ?? null,
    unpushed: jf?.fork?.exists ? jf.fork.ahead ?? 0 : null, forkBehind: jf?.fork?.exists ? jf.fork.behind ?? 0 : null,
    dirty: jf?.dirty ?? null, pushed: Boolean(jf?.fork?.exists), orgBranch: Boolean(jf?.org?.exists),
    pr1, pr2,
    // The hotfix lane (lib/lane.js): PR #2 is the one into main, and its merge puts the work in main.
    hotfix,
    // The decided lane and the branch disagree: one line, for the job's heads-up and its card (hotfixOf).
    laneConflict: conflict,
    // A new round: PR #2 and #3 are not started this round, whatever status.json recorded for the last one.
    newRound,
  };
}

/** The whole map from each repo's facts. jobs: the snapshot's jobs (slug, title, repoPath, …). */
export function flowView(repoFacts, jobs) {
  return repoFacts.map((rf) => {
    const lanes = rf.jobs.map((jf) => laneOf(jobs.find((j) => j.slug === jf.slug) ?? { slug: jf.slug }, jf, rf));
    const release = rf.staging ? pickPr((rf.prs ?? []).filter((p) => p.head === 'staging' && p.base === 'main')) : null;
    return {
      repo: rf.repo, name: rf.name,
      org: rf.org ? { remote: rf.org.remote, slug: rf.org.slug } : null,
      fork: rf.fork ? { remote: rf.fork.remote, slug: githubSlug(rf.fork.url) } : null,
      main: rf.main, staging: rf.staging,
      release: release && (release.state === 'open' || release.state === 'draft') ? release : null,
      prsKnown: Array.isArray(rf.prs),
      lanes, errors: rf.errors ?? [],
    };
  });
}

// ---------- keeping it fresh ----------

/**
 * jobsFor(): the jobs to map, [{ slug, title, branch, worktree, repoPath, … }]. gather: gatherRepo
 * (a demo passes invented facts). Emits 'flow' with view() whenever it changes.
 */
export class FlowWatch extends EventEmitter {
  constructor({ jobsFor, gather = gatherRepo, networkEveryMs = NETWORK_EVERY_MS, localEveryMs = LOCAL_EVERY_MS, waitingEveryMs = () => WAITING_EVERY_MS, isWaiting = () => false, now = () => Date.now() }) {
    super();
    // waitingEveryMs: a number or a function (the setting is read each time); isWaiting(): a job
    // waits on a reviewer or its checks, so GitHub is read that often instead of every 10 minutes.
    Object.assign(this, { jobsFor, gather, networkEveryMs, localEveryMs, waitingEveryMs, isWaiting, now });
    this.github = { checkedAt: null, triedAt: null, problem: null }; // the GitHub line
    this.facts = new Map(); // repo → facts
    this.repos = [];
    this.fetchedAt = null;
    this.checkedAt = null;
    this.running = null;
    this.again = null;
    this.timers = [];
    this.fetching = false; // a network refresh is under way (local recounts don't count)
    this.nextFetch = null; // the timer for the next network refresh
    this.lastSent = null;
  }

  // How long until the next network refresh: every 10 minutes, or the waiting setting while a job waits.
  everyMs() {
    let waiting = false;
    try { waiting = Boolean(this.isWaiting()); } catch { waiting = false; }
    if (!waiting) return this.networkEveryMs;
    const w = typeof this.waitingEveryMs === 'function' ? this.waitingEveryMs() : this.waitingEveryMs;
    return Number.isFinite(w) && w > 0 ? Math.min(w, this.networkEveryMs) : this.networkEveryMs;
  }

  view() {
    const every = this.everyMs();
    const next = this.fetchedAt ? new Date(Date.parse(this.fetchedAt) + every).toISOString() : null;
    return {
      repos: this.repos, fetchedAt: this.fetchedAt, checkedAt: this.checkedAt, refreshing: this.fetching, nextFetchAt: next,
      // The GitHub line (packet Q): checkedAt is the last read that worked; problem is why the last one didn't.
      github: { checkedAt: this.github.checkedAt, triedAt: this.github.triedAt, checking: this.fetching, problem: this.github.problem, everyMs: every, waiting: every !== this.networkEveryMs, nextAt: next },
    };
  }

  /** The waiting state or its setting changed: the next network refresh is due that long after the last one. */
  reschedule() {
    if (!this.started || this.fetching) return;
    clearTimeout(this.nextFetch);
    const last = this.fetchedAt ? Date.parse(this.fetchedAt) : this.now();
    const wait = Math.max(1000, last + this.everyMs() - this.now());
    this.nextFetch = setTimeout(() => this.refresh({ network: true }), wait);
    this.nextFetch.unref?.();
  }

  // 'flow' only when what the page shows changed (local recounts every minute usually change nothing).
  #emit() {
    const v = this.view();
    const key = JSON.stringify({ r: v.repos, f: v.fetchedAt, x: v.refreshing, g: v.github.problem, e: v.github.everyMs });
    if (key === this.lastSent) return;
    this.lastSent = key;
    this.emit('flow', v);
  }

  /** Refresh now. network: also fetch and read PRs. One at a time; a request during one runs after it. Never rejects. */
  refresh({ network = false } = {}) {
    if (this.running) {
      this.again = { network: network || Boolean(this.again?.network) };
      return this.running;
    }
    if (network) { this.fetching = true; this.#scheduleFetch(); }
    this.running = this.#refresh(network).catch((err) => { this.emit('problem', err); }).finally(() => {
      this.running = null;
      if (network) this.fetching = false;
      this.#emit();
      const next = this.again;
      this.again = null;
      if (next) this.refresh(next);
    });
    this.#emit();
    return this.running;
  }

  // The next network refresh is due networkEveryMs after this one (a Refresh restarts the wait).
  #scheduleFetch() {
    if (!this.started) return;
    clearTimeout(this.nextFetch);
    this.nextFetch = setTimeout(() => this.refresh({ network: true }), this.everyMs());
    this.nextFetch.unref?.();
  }

  async #refresh(network) {
    const jobs = (await this.jobsFor()).filter((j) => j.repoPath);
    const byRepo = new Map();
    for (const j of jobs) byRepo.set(j.repoPath, [...(byRepo.get(j.repoPath) ?? []), j]);
    const facts = [];
    for (const [repo, list] of byRepo) {
      try {
        const f = await this.gather({ repo, jobs: list, fetch: network, prs: this.facts.get(repo)?.prs ?? null });
        this.facts.set(repo, f);
        facts.push(f);
      } catch (err) {
        facts.push({ repo, name: path.basename(repo), jobs: [], prs: null, errors: [String(err?.message ?? err)] });
      }
    }
    for (const repo of [...this.facts.keys()]) if (!byRepo.has(repo)) this.facts.delete(repo);
    this.repos = flowView(facts, jobs);
    const at = new Date(this.now()).toISOString();
    this.checkedAt = at;
    if (network) {
      this.fetchedAt = at;
      // The GitHub line: a repo whose PRs couldn't be read says why; else GitHub was read now.
      const err = facts.flatMap((f) => f.errors ?? []).find((e) => /^gh pr list:/.test(e)) ?? null;
      this.github.triedAt = at;
      this.github.problem = githubProblem(err);
      if (!err) this.github.checkedAt = at;
    }
  }

  /**
   * A local pass first (the map shows at once), then the network; then every 10 min and every minute.
   * localEveryMs null: no minute timer (tests only: the runner's STARBASE_FLOW_QUIET).
   */
  start() {
    this.started = true;
    this.refresh({ network: false });
    this.refresh({ network: true });
    if (this.localEveryMs !== null) this.timers.push(setInterval(() => this.refresh({ network: false }), this.localEveryMs));
    for (const t of this.timers) t.unref?.();
  }

  stop() { this.started = false; clearTimeout(this.nextFetch); for (const t of this.timers) clearInterval(t); this.timers = []; }
}
