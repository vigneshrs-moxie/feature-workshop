#!/usr/bin/env node
// Task 13's proof: every shell call of three Auto sessions, put through the road the driver now uses for a locked job
// (lib/locked-session.js LockedCalls: hook, then canUseTool), as if each job had run in its locked workspace. Run by hand:
//
//   node docs/superpowers/proof/replay-nov23.mjs [--repo <main checkout>] [session id …]
//
// Reads only: the sessions' transcripts (and their workers'; the stage a call was made at is the job's status.json as the
// session last wrote it), each job's status.json, Starbase's audit log (when Auto was on, and where a gate was answered),
// and git facts of the repository (read-only git commands). Nothing
// is run, sent or written: Starbase's own runs (runOutside, the build) and the Approver are stand-ins that only count.
// It prints commands and Starbase's own sentences, never a file's contents or an environment value.
//
// What it can't replay: what the Approver would answer (a card for it is counted as one), the order of a reply's
// calls against its cards' limits (counted per gate, from the audit log), and a call's cwd as the locked session would
// have it (the main checkout, where the old sessions started, is read as the job's worktree, where a locked one starts).

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const lib = async (f) => import(new URL(`../../../dashboard/lib/${f}`, import.meta.url).href);
const { LockedCalls, CLOSED_TOOLS } = await lib('locked-session.js');
const { hardLine, orgPushCheck, goAheadCovers, setStateDir, setApiPort, setProfileOrgs } = await lib('hard-lines.js');
const { autoAnswer, fixedStop, refusedOutright, plainPushCard, refusedAsWritten, OUTSIDE_REASONS, HIDDEN_PROGRAM_REASON } = await lib('auto-rules.js');
const { buildLine } = await lib('build-lock.js');
const { classify, githubOwner } = await lib('policy.js');
const { autoGitFacts, gitIsAncestor, gitRemoteDefault, gitWorktrees } = await lib('auto-git.js');
const { loadProfile, stackRules, tryItRules, fillPattern, githubOrg } = await lib('profile.js');
const { AUTO_CARDS_PER_REPLY, AUTO_REFUSALS_PER_REPLY, REFUSED_RULES, refuseNote, refuseReason } = await lib('auto.js');
const { approverCut } = await lib('approver.js');

const HOME = os.homedir();
const CLAUDE = path.join(HOME, '.claude');
const STATE = path.join(HOME, '.starbase'); // read only: the audit log; its path is also what the hard lines guard
const PORT = 4477; // the number the starbase-api hard line knows; nothing connects to it
const args = process.argv.slice(2);
const at = args.indexOf('--repo');
const REPO = at >= 0 ? path.resolve(args.splice(at, 2)[1]) : path.join(HOME, 'Projects', 'moxie-portal-vrs');
const SESSIONS = args.length ? args : ['16d56555-0606-4265-a50f-481b52c8ca16', '28913bf7-1594-4135-a754-09add7c7c241', '7f6d94be-532f-4151-bd32-82fe4bc33600'];
const PROJECT = path.join(CLAUDE, 'projects', REPO.replace(/[^A-Za-z0-9]/g, '-'));
const SHELL_TOOLS = new Set(['Bash', ...Object.keys(CLOSED_TOOLS)]);

// Read-only git: every command the facts need reads (remote -v, rev-parse, symbolic-ref, worktree list, merge-base).
const gitStdout = (gitArgs, { cwd, timeout = 3000 } = {}) => new Promise((resolve, reject) => {
  execFile('git', gitArgs, { cwd, timeout, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
});
const gitRead = async (gitArgs, cwd) => { try { return (await gitStdout(gitArgs, { cwd })).trim(); } catch { return null; } };

const shown = (s) => String(s ?? '').split(HOME).join('~').replace(/\b(gh[pousr]_|github_pat_|pk_|sk-)[A-Za-z0-9_-]{8,}/g, '[token]');
const cut = (s, n = 160) => { const one = shown(s).replace(/\s*\n\s*/g, ' ⏎ '); return one.length > n ? `${one.slice(0, n - 1)}…` : one; };

// ---------- the sessions ----------

function lines(file) {
  const out = [];
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) { if (!l) continue; try { out.push(JSON.parse(l)); } catch { /* a torn line */ } }
  return out;
}

/** Every shell call of one transcript: { id, tool, input, cwd, at, old } (old: the result said Auto refused it). */
function callsOf(file, worker) {
  const calls = new Map();
  const refusedIds = new Set();
  for (const e of lines(file)) {
    const content = e.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b?.type === 'tool_use' && SHELL_TOOLS.has(b.name) && !calls.has(b.id)) calls.set(b.id, { id: b.id, tool: b.name, input: b.input ?? {}, cwd: e.cwd ?? null, at: e.timestamp ?? null, worker });
      if (b?.type === 'tool_result') {
        const text = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((x) => x?.text ?? '').join(' ') : '';
        if (/Auto refused this/.test(text)) refusedIds.add(b.tool_use_id);
      }
    }
  }
  return [...calls.values()].map((c) => ({ ...c, old: refusedIds.has(c.id) }));
}

/** The job folder a session works for: the one under ~/.claude/feature-work its transcript names most. */
function jobOf(file) {
  const counts = new Map();
  for (const m of fs.readFileSync(file, 'utf8').matchAll(/feature-work\/([a-z0-9][a-z0-9-]*)/g)) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

// ---------- one job's records and context (the runner's lockOf and autoCtxFor, from the records) ----------

const audit = lines(path.join(STATE, 'audit.jsonl'));

/** [time, stage] each time a session wrote the job's status.json with Write or Edit. */
function stagesOf(file, featureDir) {
  const out = [];
  for (const e of lines(file)) {
    for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (b?.type !== 'tool_use' || !['Write', 'Edit'].includes(b.name) || b.input?.file_path !== path.join(featureDir, 'status.json')) continue;
      const m = /"stage"\s*:\s*"([\w-]+)"/.exec(String(b.input.content ?? b.input.new_string ?? ''));
      if (m) out.push([String(e.timestamp), m[1]]);
    }
  }
  return out.sort((a, b) => a[0].localeCompare(b[0]));
}

async function jobContext(slug, transcript) {
  const featureDir = path.join(CLAUDE, 'feature-work', slug);
  const status = JSON.parse(fs.readFileSync(path.join(featureDir, 'status.json'), 'utf8'));
  const stages = stagesOf(transcript, featureDir);
  const worktree = path.resolve(status.worktree);
  const branch = status.branch;
  const mainCheckout = path.resolve(status.repo?.path ?? REPO);
  const hit = await loadProfile(path.resolve(new URL('../../../dashboard/profiles/', import.meta.url).pathname, 'orbit.md')).catch(() => null);
  const profile = hit?.ok ? hit.profile : null;
  const rules = stackRules(profile);
  setProfileOrgs([{ remote: rules.org, fork: rules.fork, org: githubOrg(profile) }]);
  const cache = new Map();
  const facts = await autoGitFacts({ cwd: worktree, dirs: [worktree], key: slug, cache, exec: gitStdout });
  const orgRemote = [rules.org, 'moxie'].filter(Boolean).find((n) => facts.remoteUrl(n)) ?? null;
  const orgRepo = orgRemote ? /github\.com[:/]+([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(facts.remoteUrl(orgRemote))?.[1] ?? null : null;
  const list = await gitWorktrees({ repo: mainCheckout, exec: gitStdout, cache });
  const never = (await Promise.all([orgRemote].filter(Boolean).map((remote) => gitRemoteDefault({ repo: mainCheckout, remote, exec: gitStdout, cache })))).filter(Boolean);
  const gitDirOf = async (rev) => { const d = await gitRead(['rev-parse', rev], worktree); return d ? path.resolve(worktree, d) : null; };
  const places = { worktree, featureDir, home: HOME, gitDir: await gitDirOf('--git-dir') ?? path.join(mainCheckout, '.git', 'worktrees', path.basename(worktree)), gitCommonDir: await gitDirOf('--git-common-dir') ?? path.join(mainCheckout, '.git') };
  const tryIt = tryItRules(profile);
  const base = {
    worktrees: [worktree], featureDir, specDirs: [path.join(mainCheckout, 'docs', 'plans')], cwd: worktree, forkRemote: rules.fork,
    remoteUrl: facts.remoteUrl, currentBranch: facts.currentBranch, branches: [branch], stateDir: STATE, apiPort: PORT,
    mainCheckout, readRoots: [path.join(CLAUDE, 'skills'), path.join(CLAUDE, 'agents')],
    lookRoots: [path.join(CLAUDE, 'wireframes')], orgRemote, orgRepo,
    filesToCopy: tryIt.files.flatMap((r) => tryIt.appDirs.map((app) => ({ from: path.normalize(fillPattern(r.from, { app }).replace(/^\/+/, '')), to: path.normalize(fillPattern(r.to, { app }).replace(/^\/+/, '')) }))),
    setup: { worktrees: [worktree], taken: (list ?? []).map((x) => x.branch).filter(Boolean), never, worktreeBranches: { [worktree]: branch }, starts: orgRemote ? [`${orgRemote}/main`, ...never.map((b) => `${orgRemote}/${b}`)] : [] },
  };
  /** autoCtxFor(run, call): the commits a gh or worktree line names, placed against the org's main first. */
  const ctxFor = async (call) => {
    const command = call?.toolName === 'Bash' ? String(call.input?.command ?? '') : '';
    const shas = /\bgh\b|\bworktree\b/.test(command) ? [...new Set(command.match(/\b[0-9a-f]{40}\b/g) ?? [])].slice(0, 4) : [];
    const orgShas = {};
    for (const sha of shas) orgShas[sha] = orgRemote ? await gitIsAncestor({ repo: mainCheckout, sha, ref: `refs/remotes/${orgRemote}/main`, exec: gitStdout, cache }) : null;
    return { ...base, orgShas };
  };
  const forkOwner = githubOwner(facts.remoteUrl(rules.fork));
  // The stage at a moment, and the moments a gate was answered (where a reply's card counts start again): Starbase's audit lines.
  const own = audit.filter((e) => e?.featureDir === featureDir || e?.slug === slug).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  // The stage: the job's own status.json as the session wrote it (stages), else the last audit line's (it lags a gate).
  const stageAt = (t) => stages.filter(([w]) => w <= String(t)).at(-1)?.[1] ?? own.filter((e) => e.stage && String(e.at) <= String(t)).at(-1)?.stage ?? null;
  const gates = own.filter((e) => e.action === 'auto' && e.what === 'gate').map((e) => String(e.at));
  const switches = own.filter((e) => e.action === 'auto' && ['on', 'off', 'finished'].includes(e.what)).map((e) => [String(e.at), e.what === 'on']);
  const autoOn = (t) => switches.filter(([w]) => w <= String(t)).at(-1)?.[1] ?? false;
  return { slug, featureDir, worktree, branch, mainCheckout, places, ctxFor, forkOwner, stageAt, autoOn, gates, there: fs.existsSync(worktree) };
}

// ---------- one call, through the road ----------

/** The card Auto's pass would take up (runner/auto.js attendCard, judgeCard): refused, a stop for the owner, or the Approver's. */
async function cardRoad(job, input, hard, held, cwd) {
  const ctx = { ...(await job.ctxFor({ toolName: 'Bash', input })), cwd };
  const asked = { kind: 'card', toolName: 'Bash', input, hardLine: hard ? { decision: 'ask', ...hard } : null, blockedPath: null };
  let hit = fixedStop(asked, ctx);
  const outright = hit ? null : refusedOutright(asked, ctx);
  if (!hit && held?.answer?.rule) hit = { rule: held.answer.rule, reason: held.answer.reason };
  const plainPush = plainPushCard(asked.hardLine, input.command, ctx.branches);
  const hardLineHit = !hit && (Boolean(outright) || (Boolean(asked.hardLine) && !plainPush));
  if (hardLineHit) hit = { rule: 'blocked', reason: null };
  const refused = Boolean(hit) && (hardLineHit || REFUSED_RULES.includes(hit.rule));
  if (hit && !refused) return { kind: 'stopped', why: hit.reason };
  if (refused) {
    let unread = false;
    if (!outright && hit.rule !== 'outside') { try { unread = refusedAsWritten({ toolName: 'Bash', input }, ctx, job.stage); } catch { unread = false; } }
    const outside = hit.rule === 'outside' ? Object.keys(OUTSIDE_REASONS).find((k) => OUTSIDE_REASONS[k] === hit.reason) ?? null : null;
    const why = refuseReason({ rule: hit.rule, outside, hardLine: hardLineHit ? (outright ?? asked.hardLine).line ?? '' : null, hidden: hit.rule === 'tool' && hit.reason === HIDDEN_PROGRAM_REASON, unread });
    return { kind: 'refused', why: refuseNote(hit.rule, why) };
  }
  if (approverCut({ request: { tool: 'Bash', headline: 'Run a command in the terminal', preview: input.command } })) return { kind: 'stopped', why: 'this command is too long for the Approver to read, so it needs you.' };
  return { kind: 'approver', why: plainPush ? 'the plain push' : (held?.answer?.why ?? (hard ? hard.line : 'no routine rule')) };
}

async function replay(job, call) {
  const check = orgPushCheck();
  const cwd = call.cwd && path.resolve(call.cwd) !== job.mainCheckout ? path.resolve(call.cwd) : job.worktree;
  job.stage = job.stageAt(call.at);
  let ran = null;
  let card = null;
  const autoCtx = (c) => job.ctxFor(c);
  const calls = new LockedCalls({
    lock: { places: job.places, prefix: 'export REPLAY=1; ', temp: path.join(os.tmpdir(), 'replay-never-written'), branch: job.branch, forkRemote: 'origin', forkOwner: job.forkOwner, orgRepo: null, skillsDir: path.join(CLAUDE, 'skills') },
    run: { backgroundTasks: [] }, port: PORT, check,
    rules: autoCtx,
    // The driver's #autoStop for a locked run: Auto's rules, always.
    autoStop: async (toolName, input, hard, at2) => autoAnswer({ kind: 'card', toolName, input, hardLine: hard, blockedPath: null }, { ...(await autoCtx({ toolName, input })), ...(at2 ? { cwd: at2 } : {}) }),
    build: { line: buildLine, run: async () => { ran = 'build'; throw new Error('not run in a replay'); } },
    outside: async ({ steps }) => { ran = `outside: ${steps.map((s) => `${s.program} ${s.args.slice(0, 2).join(' ')}`).join(', ')}`; throw new Error('not run in a replay'); },
  });
  const input = call.input;
  // The PreToolUse hook (hard-lines.js hardLineHook): a hard line that refuses, refuses before Auto is asked.
  let hard = call.tool === 'Bash' ? hardLine('Bash', input, { cwd, port: PORT }) : null;
  if (hard) { try { hard = await check(hard, cwd); } catch { /* still asks */ } }
  if (hard?.decision === 'deny') return { kind: 'refused', why: hard.reason };
  const h = await calls.hook(call.tool, input, { hard, cwd, id: call.id });
  if (h.hook?.permissionDecision === 'deny') return { kind: 'refused', why: h.hook.permissionDecisionReason };
  if (h.hook?.permissionDecision === 'allow') return { kind: 'inside' };
  const kept = { cwd, answer: h.answer ?? null };
  // canUseTool: LockedCalls.ask, with today's card road (driver.js #askInner) as its `today`.
  const today = async (asked, held) => {
    const at2 = held?.cwd ?? job.worktree;
    let hard2 = hardLine('Bash', asked, { cwd: at2, port: PORT });
    if (hard2) { try { hard2 = await check(hard2, at2); } catch { /* still asks */ } }
    if (hard2?.decision === 'deny') return { behavior: 'deny', message: hard2.reason };
    const stopped = held ? held.answer : null;
    if (hard2 && hard2.line !== 'too-long' && !stopped) {
      const covered = goAheadCovers('Bash', asked, { mode: 'auto', stage: job.stage, worktrees: [job.worktree], featureDir: job.featureDir, cwd: job.worktree, branches: [job.branch], forkOwner: job.forkOwner });
      if (covered) return { behavior: 'allow', updatedInput: asked, why: covered.reason };
    }
    if (!hard2 && !stopped) {
      const v = classify('Bash', asked, { mode: 'auto', stage: job.stage ?? 'spec', featureDir: job.featureDir, worktrees: [job.worktree], repoPath: job.mainCheckout, specDirs: [path.join(job.mainCheckout, 'docs', 'plans')], cwd: at2, defaultToNo: false, rules: [] });
      if (v?.auto) return { behavior: 'allow', updatedInput: asked, why: v.reason };
    }
    card = await cardRoad(job, asked, hard2, held, at2);
    return { behavior: 'deny', message: 'a card (replay)' };
  };
  const r = await calls.ask(call.tool, input, { toolUseID: call.id }, kept, today);
  if (card) return card;
  if (ran) return { kind: 'starbase', why: ran };
  if (r?.behavior === 'allow') return { kind: 'inside' };
  return { kind: 'refused', why: r?.message ?? 'no answer' };
}

// ---------- the run ----------

const NAMES = { inside: 'allowed inside the lock', starbase: 'run by Starbase, no card', approver: 'a card for the Approver', refused: 'refused with words', stopped: 'stopped (the owner)' };
const totals = Object.fromEntries(Object.keys(NAMES).map((k) => [k, 0]));
const totalsOn = { ...totals };
const out = [];
const say = (s = '') => out.push(s);

for (const id of SESSIONS) {
  const main = path.join(PROJECT, `${id}.jsonl`);
  if (!fs.existsSync(main)) { say(`Session ${id}: no transcript here.`); continue; }
  const slug = jobOf(main);
  const job = await jobContext(slug, main);
  const sub = path.join(PROJECT, id, 'subagents');
  const files = [[main, 'foreman'], ...(fs.existsSync(sub) ? fs.readdirSync(sub).filter((f) => f.endsWith('.jsonl')).sort().map((f) => [path.join(sub, f), f.replace(/\.jsonl$/, '')]) : [])];
  const calls = files.flatMap(([f, w]) => callsOf(f, w)).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const counts = Object.fromEntries(Object.keys(NAMES).map((k) => [k, 0]));
  const whileOn = Object.fromEntries(Object.keys(NAMES).map((k) => [k, 0]));
  const listed = [];
  const perGate = new Map(); // the gate a call came after -> { approver, refused }
  for (const call of calls) {
    let res;
    try { res = await replay(job, call); } catch (err) { res = { kind: 'refused', why: `the replay threw: ${err?.message}` }; }
    const on = job.autoOn(call.at);
    counts[res.kind] += 1;
    totals[res.kind] += 1;
    if (on) { whileOn[res.kind] += 1; totalsOn[res.kind] += 1; }
    const gate = job.gates.filter((g) => g <= String(call.at)).at(-1) ?? 'start';
    const g = perGate.get(gate) ?? { approver: 0, refused: 0 };
    if (on && res.kind === 'approver') g.approver += 1;
    if (on && res.kind === 'refused') g.refused += 1;
    perGate.set(gate, g);
    if (res.kind !== 'inside') listed.push(`  ${res.kind.padEnd(8)} ${on ? '' : '[Auto off] '}${call.old ? '[refused then] ' : ''}${call.tool === 'Bash' ? '' : `${call.tool}: `}${cut(call.input?.command ?? JSON.stringify(call.input))}\n           ${cut(res.why, 300)}`);
  }
  const maxA = Math.max(0, ...[...perGate.values()].map((x) => x.approver));
  const maxR = Math.max(0, ...[...perGate.values()].map((x) => x.refused));
  const old = calls.filter((c) => c.old).length;
  say(`== ${slug.split('-').slice(0, 2).join('-')} (session ${id.slice(0, 8)}; worktree ${job.there ? 'there' : 'gone, path as written'}): ${calls.length} shell calls, ${files.length - 1} workers' transcripts`);
  say(`  ${''.padEnd(28)} all  while Auto was on`);
  for (const k of Object.keys(NAMES)) say(`  ${NAMES[k].padEnd(28)} ${String(counts[k]).padStart(3)}  ${whileOn[k]}`);
  say(`  while Auto was on, most Approver cards between two gates: ${maxA} (limit ${AUTO_CARDS_PER_REPLY}); most refusals: ${maxR} (limit ${AUTO_REFUSALS_PER_REPLY}); calls Auto refused then: ${old}`);
  say('  Every call that is not allowed inside:');
  for (const l of listed) say(l);
  say();
}
say('== All three');
say(`  ${''.padEnd(28)} all  while Auto was on`);
for (const k of Object.keys(NAMES)) say(`  ${NAMES[k].padEnd(28)} ${String(totals[k]).padStart(4)}  ${totalsOn[k]}`);
console.log(out.join('\n'));
process.exit(0);
