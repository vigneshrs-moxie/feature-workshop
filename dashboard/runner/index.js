// The runner: Starbase's machine half (plan §2, §2.1). It owns the Foreman driver, the job
// folders and their locks, git and worktrees, Try it on this computer, usage reading, the
// notifications, the flow map, the integration board and the Orbit read token. It knows nothing
// about HTTP: the site (dashboard/site/) asks it things through three doors only:
//
//   handle(command)  every change: one command from lib/protocol.js, checked by parseCommand first,
//                    then the same code the routes ran before the split. Returns the answer's data;
//                    a refusal is an HttpError (lib/http-guard.js) with the status and words the
//                    page has always had.
//   read             what the site reads in local mode: jobs, one job, its documents and thread,
//                    diffs, costs, usage, the flow map, Orbit's status. Plain functions returning
//                    data (in v2 these become mirrored records).
//   on(type, fn)     the events it sends up (lib/protocol.js EVENT_TYPES), which feed the page's
//                    event streams.
//
// `local` is what only this computer's own page uses, in local mode: the notifier's presence and
// test, a flow refresh, Play's secrets, the Orbit token and inbox, the integration board.
//
// start() opens it: the usage limit, parked gates, the watchers, and the restart replay
// (runner/replay.js): a reply paused by a clean stop carries on by itself, one cut off by a crash
// is shown paused. stop() pauses every reply in progress (sessions stay resumable), writes the
// audit line `service-stop` naming them, and removes service.json (runner/service-file.js).

import { briefHappened, mentionedRefs } from '../lib/doc-refs.js';
/** A brief's longer detail file (briefs/006-review-detail.md; lib/job-payload-cache.js DETAIL_FILE), never the brief's own words. */
const DETAIL_BRIEF = /^briefs\/\d+-(?:.+-)?detail\.md$/;
import { EventEmitter } from 'node:events';
import { nodeCommand, tempDirs, terminalApps } from '../lib/platform.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadFeatures, loadGateStates, SessionIndex } from '../lib/features.js';
import { STAGES, AGENTS } from '../lib/stages.js';
import { PRICES, PRICES_AS_OF, whatIfConductor, costCsv, costMarkdown, modelLabel } from '../lib/cost.js';
import { OLD_STATE_FOLDER, State, WORKFLOW_CHOICES, restartTimes } from '../lib/state.js';
import { Driver, Busy } from '../lib/driver.js';
import { renderMarkdown, indexIds } from '../lib/markdown.js';
import * as git from '../lib/git.js';
import { recentRepos, checkRepo, reposDoor, ticketRepo, repoByName, keptAnswer } from '../lib/repos.js';
import { HttpError } from '../lib/http-guard.js';
import { RestartFailed, START_WRITES, dated, planRestart, restartJob } from '../lib/restart.js';
import { liveTerminals } from '../lib/live.js';
import { readHookSessions } from '../lib/hook-events.js';
import { classify, githubOwner, matchRule, POLICIES } from '../lib/policy.js';
import { RuleStore, RuleError, validateRule, describeRule } from '../lib/rules.js';
import { buildOverview, parseBrief } from '../lib/overview.js';
import { LimitWatch } from '../lib/limits.js';
import { PlanUsage } from '../lib/plan-usage.js';
import { LocalRunner } from '../lib/local.js';
import { History, historyMarkdown } from '../lib/history.js';
import { removeWorktree, checkWorktree } from '../lib/close.js';
import { AUTO_EFFORTS, FLOWS, SKIPPABLE, PROVIDABLE, REVIEWERS, FABLE_POINTS, OPUS, FABLE, currentModel, FOREMAN_MODEL_IDS, MODEL_IDS, MODEL_CHOICES, defaultsFor, normalize as normalizeOptions, readOptions, writeOptions, writeAutoOption, withAutoFields, describeOptions, foremanModel, levelsForClient, optionsAtLevel, isLevel, normalizeTicket, ticketSlug, ticketBranch, startFromTicket, shortTitle, slugName, TICKET_KEY_PROBLEM } from '../lib/options.js';
import { autoHas, groupCards, laneFor } from '../lib/snapshot.js';
import { FINISH_LINES, FINISH_LINE_INFO, finishLineReached } from '../lib/finish.js';
import { NUDGE_IDS, nudgesFor } from '../lib/nudges.js';
import { buildThread, pageThread } from '../lib/thread.js';
import { DECISIONS_FILE, autoLines, briefNames, decisionLog, decisionRows, localDay, orbitCopy, writeDecisionsFile, writeRepoCopy } from '../lib/decisions.js';
import { typicalRuns } from '../lib/run-typical.js';
import { proofStamp } from '../lib/proof.js';
import { suggestLevel, changedPaths, diffSummary } from '../lib/levels.js';
import { checkDiff, chooseLevel, ownLevelStands } from '../lib/auto-level.js';
import { crewAgents, effortOf } from '../lib/auto-effort.js';
import { AUTO_MARK, CARRY_ON_KIND, LOCKED_OFF, autoAllowed, autoCardView, autoOption, autoRecord, isWorking, lockedNow, needsUnlock, pausedByYou, saysLocked, workspaceOf, wroteWhileWaiting } from '../lib/auto.js';
import { makeAutoWorktree } from '../lib/auto-worktree.js';
import { endLeftovers, freshWorktree } from '../lib/auto-unlock.js';
import { NO_CHECKS, createAuto } from './auto.js';
import { askApprover as askApproverLib, approverOptions, setApproverStateDir, approverEnv } from '../lib/approver.js';
import { NAME_PROBLEM, NAME_TIMEOUT_MS, ownName, suggestName, validName } from '../lib/branch-name.js';
import { autoCost, autoLog, autoLogRecord, writeAutoLog } from '../lib/auto-log.js';
import { GATE_PARK_MS, GateParking, RaisedVersions, isGateWaiting, isParkable, gateView, answeredBriefs, isGateDecision, feedParking } from '../lib/gate.js';
import { composeReply, cleanChips } from '../lib/compose.js';
import { pictureFile, savePicture } from '../lib/pictures.js';
import { skillChecker } from '../lib/skill-check.js';
import { DEMO_OFF, prototypesSetup, publishScript, runPublish } from '../lib/prototype.js';
import { DOC_MAX_BYTES, DocError, describeDoc, docVersion, jsonHtml, listJobDocs, readJobDoc, readSummary, readWalkthrough, readWireframes, readWireframesPack, servableSpec } from '../lib/docs.js';
import { PlayBook, PlayError, PAGE_SECRETS, PLAY_EVENTS, TEAPOT, hexCommit, ledgerView, parseReviewFindings, playSettings, themeUnlocked, validatePlayPatch } from '../lib/play.js';
import { parseStatusJson } from '../lib/status-json.js';
import { autoModeEnvironment, remotesOf } from '../lib/auto-env.js';
import { GIT_SETTING_CHANGE, goAheadCovers, ORG_REMOTES, PR_STAGES, setApiPort, setStateDir } from '../lib/hard-lines.js';
import { jobRepo, slugWorktreeOf, verifiedJobContext } from '../lib/auto-context.js';
import { guessedWorktree, guessWords, jobTerminals, ownBranch, ownCodeDir, ownLane, ownWorktree } from '../lib/locate.js';
import { autoGitFacts, gitIsAncestor, gitRemoteDefault, gitWorktrees } from '../lib/auto-git.js';
import { readStack, sectionOwnership } from '../lib/stack.js';
import { fillPattern, stackNames, stackRules, tryItRules } from '../lib/profile.js';
import { FlowWatch, gatherRepo } from '../lib/flow.js';
import { noticeBody, Notifier, validateNotifyPatch } from '../lib/notify.js';
import { Integrator, IntegrateError } from '../lib/integrate.js';
import { MCP_NAME, OrbitError, OrbitInbox, canonicalKey, clearToken, jobsByTicket, removeMcpEntry, sessionEnv, normalizeOrbitUrl, orbitClient, setToken } from '../lib/orbit.js';
import { tokenStore } from '../lib/orbit-token.js';
import { InboxSuggester, SUGGEST_MODEL, askHaiku, demoAsk, suggestPrompt } from '../lib/inbox-suggest.js';
import { TICKET_FILE, readTicket, ticketDescription } from '../lib/ticket-file.js';
import { hotfixView, laneDecidedOf, laneFor as releaseLaneFor, laneUnsure, restartLane } from '../lib/lane.js'; // the job's way to main (release or hotfix), not the Jobs board's lane
import { readAcceptance, stepDocs, stepTimes } from '../lib/job-page.js';
import { planView, prRows } from '../lib/job-page.js';
import { keepLatest, planDone } from '../lib/job-page.js';
import { reviewRows } from '../lib/play.js';
import { stopOf } from '../lib/stage-view.js';
import { checkCounts } from '../lib/job-page.js';
import { askedOf, buildJobPage } from '../lib/job-payload.js';
import { bodyHash, itemSources, jobPageCache } from '../lib/job-payload-cache.js';
import { inVersionsFolder, keepVersions } from '../lib/doc-versions.js';
import { crewLogs, jobWork, runLines, workFacts } from '../lib/work-rows.js';
import { writeFileAtomic } from '../lib/atomic-write.js';
import { UsageLog, TurnMeter, turnLines, usageDir, starbaseUser, claudeAccountId } from '../lib/usage-log.js';
import { statusTicketKey, slugTicketKey } from '../lib/orbit.js';
import { AUTO_MAX, AUTO_START_FILE, AutoStarter, countAuto, normalizeAutoStart, pausedFor, startsByItself, ticketsWithFolders } from '../lib/auto-start.js';
import { Awake } from '../lib/awake.js';
import { jobPaused, jobWorking, rowWorking } from '../lib/working.js';
import { autoQueueView } from '../lib/auto-queue.js';
import { activeWarnings } from '../lib/usage-warnings.js';
import { telemetry as telemetryOf } from '../lib/telemetry.js';
import { ClaudeCodeUsage, CLAUDE_CODE_NOTE, CLAUDE_CODE_WORDS, readSetting as claudeCodeSetting, writeSetting as setClaudeCodeSetting } from '../lib/claude-code-usage.js';
import { EVENT_TYPES, NOTES_MAX, parseCommand } from '../lib/protocol.js';
import { JobLocked, heldElsewhere } from '../lib/lock.js';
import { WAITING_FILE, WaitingExists, WaitingMessages } from '../lib/queued.js';
import { RESTART_TEXT, RESUME_KIND, replay, withRestartNotes } from './replay.js';
import { removeServiceFile, writeServiceFile } from './service-file.js';
import { createStacks } from './stacks.js';
import { commentKey, itemSummary, lookAt, noteFeedback, readFeedback } from '../lib/pr-feedback.js';
import { ReviewRefused, createReviewRounds, gitRead, parseRoute, readRounds, routeForLane, routeStep } from '../lib/review-round.js';
import { ACTION_NUDGE, prLines, readDue, tellMerges as tellMergesFor, unpushedOf } from '../lib/pr-lines.js';
import { makeLock } from '../lib/locked-session.js';
import { BuildQueue, buildLine, buildProfile, busyPorts, runBuild, runLocked } from '../lib/build-lock.js';
import { makeLockTemp } from '../lib/auto-lock.js';
import { inPlace } from '../lib/plain-read.js';
import { createAutoChecks } from './auto-checks.js';
import { WriteRefused, createGhWrite, yes as ghYes } from '../lib/gh-write.js';
import { askMessage, checkMessage, createPrComments, fixMessage, markCheck, markPosted, markRows, readKept } from '../lib/pr-comments.js';
import { createSiteLink, siteTokenStore } from './site-link.js';
import { PRODUCT } from '../lib/brand.js';

/** The Foreman models the page offers (meta.models); a reply's model must be one of them. */
export const MODELS = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5', note: 'The everyday Foreman: strong and much cheaper than Fable. Asks Fable for a second look where your job options say.' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2', note: 'Best judgment, highest cost and quickest to use up your limits. Only if you want it: the Foreman is Opus at every level, and Fable already takes second looks at L3.' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', note: `Cheapest. For trying ${PRODUCT} out, not real jobs.` },
];

/** A reply still going (the driver's states before it ends). */
export const ACTIVE_RUN = new Set(['starting', 'running', 'waiting_permission', 'stopping']);

// The notes a job's notes.md may hold (meta.jobOptions.notesMax; the site refuses more).
export { NOTES_MAX };

const str = (v, max = 20000) => (typeof v === 'string' ? v.slice(0, max) : '');

/**
 * Builds the machine half. config (dashboard/server.js reads it from the environment):
 *   host, port, token          where the page is served and its write token (for service.json and
 *                              the notifications' links)
 *   dashboardDir               the dashboard folder (the Foreman's hook script, the integration
 *                              board's default repository)
 *   claudeDir, featuresDir, projectsDir, agentsDir, skillsDir, stateDir
 *   demo                       the pretend Foreman (demo/fake-query.js) and fake flow; nothing real runs
 *   claudePath                 the Claude Code executable (null: the SDK's own)
 *   claudeSettingsFile         where the Foreman's Orbit MCP entry is written; legacySettingsFile:
 *                              where it used to be (an entry left there moves on the next token save)
 *   gateParkMs, planUsage, orbitStore, integrateDir, integrateRoot
 *   awake                      false: the Mac is never kept awake; a test hands in its own { set(on) } (lib/awake.js)
 *   env                        read at call time (STARBASE_EXTRA_REPOS, STARBASE_ORBIT_URL)
 *   queryFn                    the SDK's query() (null: the SDK's, or the fake one in demo mode)
 */
export async function createRunner(config) {
  const {
    host: HOST, port: PORT, token: TOKEN = null, dashboardDir: HERE, claudeDir: CLAUDE_DIR,
    featuresDir: FEATURES_DIR, projectsDir: PROJECTS_DIR, agentsDir: AGENTS_DIR, skillsDir: SKILLS_DIR,
    stateDir, demo: DEMO = false, claudePath = null, claudeSettingsFile: CLAUDE_SETTINGS_FILE, legacySettingsFile = null,
    gateParkMs = null, planUsage: planUsageOn = true, orbitStore: orbitStorePrefer = 'auto',
    integrateDir: INTEGRATE_DIR, integrateRoot, env = process.env, siteLink: siteLinkOn = true, testHooks = null,
  } = config;
  // Whether the installed /feature skill knows levels (read only; Settings warns when it doesn't),
  // and whether /bugfix is installed: a bug job's Foreman is then /bugfix (conductorFor).
  const skill = skillChecker(SKILLS_DIR);
  let skillNow = { installed: false, levels: false, locked: false, bugfix: false, path: skill.path };
  const checkSkill = async () => (skillNow = await skill.check());
  // The command that starts or resumes a job's Foreman: /bugfix for a bug job once that skill is installed.
  const conductorFor = (kind) => (kind === 'bug' && skillNow.bugfix ? '/bugfix' : '/feature');

  // ---------- What the runner sends up ----------
  // Two page streams take these (dashboard/site/index.js): the new UI's (?v=2, every event below
  // with its job) and the classic page's (/api/events, `broadcast`). Nothing here leaves this
  // computer in local mode, so events reach the page as they are; lib/protocol.js makeEvent is
  // what a v2 runner sends over the network.
  const out = new EventEmitter();
  out.setMaxListeners(0);
  const events = {
    emit(type, job = null, data = {}, opts = {}) {
      if (!EVENT_TYPES.includes(type)) throw new Error(`Not an event the runner sends: ${type}`);
      out.emit('event', type, job ?? null, data ?? {}, opts);
    },
  };
  const broadcast = (event, data) => out.emit('legacy', event, data);

  // ---------- Engine ----------

  const sessionIndex = new SessionIndex(PROJECTS_DIR);
  const state = new State(stateDir);
  setStateDir(state.dir); // jobs may not write here (the starbase-state hard line)
  setApproverStateDir(state.dir); // nor is it ever a folder the Approver reads in
  setApiPort(PORT); // nor call Starbase's own address (the starbase-api hard line)
  // Your "Always allow" rules (rules.json next to the dashboard's other state; see lib/rules.js).
  const rules = new RuleStore(state.dir);
  // The one message waiting for each job's Foreman (lib/queued.js, the job page's R8), kept beside sessions.json.
  const waitingMessages = new WaitingMessages({ file: path.join(state.dir, WAITING_FILE) });
  await waitingMessages.load();
  const HOOK_SCRIPT = path.join(HERE, 'hooks', 'record.mjs');
  const queryFn = config.queryFn ?? (DEMO
    ? (await import('../demo/fake-query.js')).makeFakeQuery({ featuresDir: FEATURES_DIR })
    : (await import('@anthropic-ai/claude-agent-sdk')).query);
  // The Approver's sessions (lib/approver.js askApprover), apart from the Foreman's. The demo never
  // calls a model: its Approver is a stand-in (demo/fake-approver.js).
  const approverQuery = config.approverQuery ?? (DEMO
    ? (await import('../demo/fake-approver.js')).makeFakeApprover()
    : (await import('@anthropic-ai/claude-agent-sdk')).query);
  // Every build of a locked job's, its own and the checks' before PR #1, takes its turn here.
  const buildQueue = new BuildQueue();
  const buildProfileFor = async ({ worktree, gitCommonDir, temp }) => buildProfile({ worktree, gitCommonDir, temp, home: os.homedir(), stateDir: state.dir, ports: [PORT, ...await busyPorts()].filter((p) => Number.isInteger(p) && p > 0) });
  const driver = new Driver({
    queryFn, state, projectsDir: PROJECTS_DIR, cliPath: claudePath,
    policy: policyFor, modeFor: (run) => state.policyFor(run.featureDir), cover: goAheadFor, autoCtx: autoCtxFor, apiPort: PORT, settingsFor: sessionSettings,
    // Where a locked job's session runs, at every reply (its worktree); null for every other job.
    placeOf: workspacePlace,
    // The Orbit token as ORBIT_FEEDBACK_TOKEN, so the Foreman's MCP entry has it (never an argument).
    envFor: async () => ({ ...process.env, ...(orbitStoreReady ? await sessionEnv(orbitStoreReady) : {}) }),
    // An Auto job's effort and its workers' definitions, asked at each reply (lib/auto-effort.js).
    sessionFor: sessionOptions,
    // A locked job's lock, made at each reply's start (lib/locked-session.js); null for every other job.
    lockOf: workspaceLock,
    // Never past red: a locked job's push waits for its commit's checks and goes only when they are green; PR #1 is opened only
    // from a green commit Starbase pushed (runner/auto-checks.js forPush, pushedGreen).
    pushGate: (what) => pushGate(what),
    // A locked job's build: Starbase runs it under the job's own build profile (lib/build-lock.js), through the one queue.
    build: {
      line: buildLine,
      run: ({ cwd, argv, env: more }, { places, temp }) => runBuild({ cwd, argv, env: more, places: { worktree: places.worktree, temp }, queue: buildQueue, profile: () => buildProfileFor({ worktree: places.worktree, gitCommonDir: places.gitCommonDir, temp }) }),
    },
  });
  // Tests only: they hand in an object and get the driver in it. Nothing the site or the pages reach holds it.
  if (testHooks && typeof testHooks === 'object') testHooks.driver = driver;
  // Whether auto mode works for this account, as the last reply that asked for it found out.
  driver.on('auto-mode', ({ available, reason = null }) => {
    (async () => {
      const was = (await state.getSettings()).autoMode;
      if (was?.available === available && (was?.reason ?? null) === reason) return;
      await state.setSettings({ autoMode: { available, reason: available ? null : reason, checkedAt: new Date().toISOString() } });
      settingsChanged();
    })().catch((err) => console.error(err));
  });
  // Claude usage limits: pause everything when one is reached, carry on when it resets.
  // A paused job is carried on only if it's still driven from here by the same Foreman session.
  const limits = new LimitWatch({
    driver, state,
    canResume: async (job) => {
      const f = await featureBySlug(job.slug);
      if (!f || f.closed || closing.has(f.dir)) return false; // marked done meanwhile
      if (restarting.has(f.dir)) return false; // being started again on another model: its worktree is being moved
      const drive = f ? await driveState(f) : null;
      // A reply held for a job with no Foreman session yet starts one, as long as none has started since.
      if (job.send && !job.sessionId) return Boolean(drive && ['none', 'terminal-open'].includes(drive.mode));
      return Boolean(drive && drive.mode === 'workshop' && drive.sessionId === job.sessionId);
    },
    // A job whose Auto is working carries on when the limit resets, whatever the switch says for the rest (hands-off Auto, section 2).
    carriesOn: async (job) => isWorking((await state.sessionFor(job.featureDir))?.auto),
  });
  if (testHooks && typeof testHooks === 'object') testHooks.limits = limits; // tests only, as the driver above
  driver.on('usage-limit', (e) => { limits.onLimit(e).catch((err) => console.error(err)); });
  driver.on('usage-status', (info) => limits.onStatus(info));
  // The plan's 5-hour and weekly usage for the top bar's meters, read once a minute (lib/plan-usage.js).
  const planUsage = new PlanUsage({ enabled: planUsageOn });
  if (testHooks && typeof testHooks === 'object') testHooks.planUsage = planUsage; // tests only, as the driver above
  // Trying a job's work on this computer (its own port, dev server, commands, terminal, database).
  const local = new LocalRunner({ state, demo: DEMO });
  if (testHooks && typeof testHooks === 'object') testHooks.local = local; // tests only, as the driver above
  // The Orbit token's store, once it is open (below); the driver reads it for each session's env.
  let orbitStoreReady = null;
  // Jobs being marked done right now (sends and automatic carry-ons wait).
  const closing = new Set();
  // Jobs (by folder) being started again on another model right now: nothing else is sent to them.
  const restarting = new Set();
  // Jobs whose Auto a restart has switched off (inside restartJob's beforeMoves), until that restart ends.
  const autoArchiving = new Set();
  // What a failed restart says when it had already switched Auto off. Where the message ends "Nothing was changed.", that
  // sentence gives way to the first one: Auto did change.
  const AUTO_OFF_ONLY_CHANGE = 'Only Auto changed: it was switched off for the restart. Turn it on again if you want it.';
  const AUTO_OFF_FOR_RESTART = ' Auto was switched off for the restart. Turn it on again if you want it.';
  const BEING_RESTARTED = 'This job is being started again on another model right now. Wait for that to finish.';
  // Try it's Stop while the evidence recording holds the job's app (runner/evidence.js holdsApp).
  const APP_HELD = 'The evidence recording is using this app. It stops by itself when the recording ends.';
  // Jobs whose reply the last stop cut off (runner/replay.js), by job folder: { how: 'clean' (it
  // carries on by itself) or 'crash' (it waits for Resume), at, runId, sessionId, cwd, model, slug }.
  // Gone once anything is sent to the job, or it is marked done.
  const restartPaused = new Map();
  // When this Starbase started: no run of its own is older (lib/working.js rowWorking).
  const RUNNER_STARTED_AT = new Date().toISOString();
  // Past Claude Code conversations, to start a job from one.
  const history = new History(PROJECTS_DIR);
  async function historyContext() {
    const linked = new Map();
    for (const f of await features()) {
      for (const id of f.sessionIds ?? []) linked.set(id, f.slug);
      if (f.options?.from_session?.id) for (const id of f.options.from_session.chain ?? [f.options.from_session.id]) linked.set(id, f.slug);
    }
    const ownSessions = new Set([...Object.values(await state.allSessions()).map((x) => x.sessionId), ...driver.list().map((r) => r.sessionId)].filter(Boolean));
    return { linked, ownSessions };
  }

  const isInside = (p, dir) => {
    if (!p || !dir) return false;
    const rel = path.relative(path.resolve(dir), path.resolve(p));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };

  // What every safety rule knows about a run's job: its record, repo, worktrees, spec folders and
  // branches, from Starbase's own records and git, never from the job's word alone (lib/auto-context.js).
  // One function for all: Auto's rules, the routine list, both covers, auto mode's environment and the Approver.
  async function jobContext(run) {
    const all = await features();
    const f = all.find((x) => x.dir === run.featureDir);
    const recordedRepo = await recordedRepoOf(run.featureDir);
    const knownRepos = local.registry ? (await local.registry.entries().catch(() => [])).map((e) => e.path) : [];
    const repoFor = jobRepo({ recordedRepo, f, knownRepos });
    // Where the job's worktree goes, from its repository's profile (lib/repos.js worktreeFor).
    const profileWorktree = repoFor && local.registry ? await local.registry.worktreeFor(repoFor, path.basename(run.featureDir)).catch(() => null) : null;
    const hit = repoFor && local.registry ? await local.registry.profileFor(repoFor).catch(() => null) : null;
    const rules = stackRules(hit?.ok ? hit.profile : null);
    const orgRemote = rules.org;
    const slug = path.basename(run.featureDir);
    const stack = await readStack(run.featureDir).catch(() => null);
    // The profile's folders for this job's stack parts, and for every other job Starbase knows (never this job's).
    const stackWorktrees = repoFor ? (stack?.sections ?? []).filter((s) => typeof s?.name === 'string').map((s) => stackNames(rules, repoFor, { slug, section: s.name }).worktree) : [];
    const otherWorktrees = repoFor ? all.filter((x) => x.dir !== run.featureDir).map((x) => path.resolve(repoFor, fillPattern(rules.worktree, { slug: path.basename(x.dir) }))) : [];
    const slugWorktree = slugWorktreeOf({ repo: repoFor, slug, profileWorktree, otherWorktrees });
    const v = await verifiedJobContext({
      featureDir: run.featureDir, slug, f, recordedRepo, knownRepos, profileWorktree, slugWorktree, stackWorktrees, otherWorktrees, stack,
      git: {
        worktrees: (repo, { fresh = false } = {}) => gitWorktrees({ repo, exec: gitStdout, cache: autoGitCache, fresh }),
        defaultBranch: async (repo) => (await Promise.all([...new Set([orgRemote, ...ORG_REMOTES].filter(Boolean))].map((remote) => gitRemoteDefault({ repo, remote, exec: gitStdout, cache: autoGitCache })))).filter(Boolean),
      },
    });
    // Each of the job's worktrees' branch, read fresh from git (at most every quarter second): a push with HEAD or no branch
    // named sends the branch checked out where it runs (R4). Only a branch that is the job's own is kept.
    const worktreeBranches = {};
    if (v.repo && v.worktrees.length) {
      const list = await gitWorktrees({ repo: v.repo, exec: gitStdout, cache: autoGitCache, fresh: true }).catch(() => null);
      const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
      for (const wt of v.worktrees) {
        const hit = (list ?? []).find((x) => real(x.path) === real(wt));
        if (hit?.branch && v.branches.includes(hit.branch)) worktreeBranches[wt] = hit.branch;
      }
    }
    return { f, repo: v.repo, worktrees: v.worktrees, specDirs: v.specDirs, branches: v.branches, mainCheckout: v.mainCheckout, setup: { worktrees: [profileWorktree, slugWorktree, ...stackWorktrees].filter(Boolean), taken: v.listedBranches ?? [], never: v.neverBranches ?? [], worktreeBranches } };
  }
  // The repository Starbase recorded for a job: the one you set (sessions.json), else the one the
  // start handler wrote in its new-job audit line. null for a job Starbase did not make.
  const recordedRepos = new Map(); // featureDir -> { repo, at }
  async function recordedRepoOf(dir) {
    const saved = await state.sessionFor(dir);
    if (typeof saved?.repoPath === 'string' && path.isAbsolute(saved.repoPath)) return saved.repoPath;
    // A locked job's, from the start: its first reply begins before its new-job line is written.
    const own = knownWorkspace(saved?.auto)?.repoPath;
    if (own) return own;
    const hit = recordedRepos.get(dir);
    if (hit && (hit.repo || Date.now() - hit.at < 30_000)) return hit.repo;
    const line = (await state.auditAll()).filter((e) => e?.featureDir === dir && e.action === 'new-job' && typeof e.repo === 'string' && path.isAbsolute(e.repo)).at(-1);
    recordedRepos.set(dir, { repo: line?.repo ?? null, at: Date.now() });
    return line?.repo ?? null;
  }
  const gitStdout = async (args, opts) => (await git.runGit(args, { ...opts, windowsHide: true })).stdout;

  // The Foreman session's own Claude Code settings: the job's auto mode environment (lib/auto-env.js),
  // so auto mode's safety model knows the job's repo, fork and org remote. Added to your settings.
  // Auto mode: does your go-ahead already cover this hard line (lib/hard-lines.js goAheadCovers)?
  async function goAheadFor(run, toolName, input) {
    const { f, repo, worktrees, branches } = await jobContext(run);
    // A pull request is covered only into the job's own branch, from it or the fork's copy of it (I7): the fork's owner from git.
    const hit = repo && local.registry ? await local.registry.profileFor(repo).catch(() => null) : null;
    const fork = stackRules(hit?.ok ? hit.profile : null).fork;
    const forkOwner = githubOwner((await cachedRemotes(repo)).find((r) => r.name === fork)?.url);
    return goAheadCovers(toolName, input, { mode: await state.policyFor(run.featureDir), stage: f?.stage ?? null, worktrees, featureDir: run.featureDir, cwd: run.cwd, branches, forkOwner });
  }

  // What Auto's fixed stop list (lib/auto-rules.js) needs to know about a job: its folders, its fork
  // remote, the branch checked out, and where each remote pushes. Git is asked asynchronously with a
  // 3 second limit (lib/auto-git.js), so a slow answer never holds the server; a failed one gives a ctx
  // that stops pushes. The job's branches are its own and its stack's parts.
  const autoGitCache = new Map();
  // Claude Code's own name for a folder under ~/.claude/projects: every character but a letter or a digit is a dash.
  const projectFolderName = (cwd) => String(cwd ?? '').replace(/[^A-Za-z0-9]/g, '-');
  const gitSettingCalls = new Set(); // runs whose last call may have changed a git setting
  // A repository's org remote (its profile's, else a known name) and that remote's repository on GitHub, from the remote's
  // address as git gives it (autoGitFacts; never a job file).
  function orgOf(profile, facts) {
    const orgRemote = [stackRules(profile).org, ...ORG_REMOTES].filter(Boolean).find((name) => facts.remoteUrl(name)) ?? null;
    const orgRepo = orgRemote ? /github\.com[:/]+([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(facts.remoteUrl(orgRemote))?.[1] ?? null : null;
    return { orgRemote, orgRepo };
  }
  // call: { toolName, input } when the context is for one call: a commit it names for the org branch or the worktree is placed by git first (I2).
  async function autoCtxFor(run, call = null) {
    const { repo, worktrees, specDirs, branches, mainCheckout, setup } = await jobContext(run);
    const hit = repo && local.registry ? await local.registry.profileFor(repo).catch(() => null) : null;
    const profile = hit?.ok ? hit.profile : null;
    // After a call that may change where a push goes (git config, git remote, git branch -u), the remembered remotes are forgotten (I6).
    const key = run.id ?? run.featureDir;
    if (gitSettingCalls.has(key)) { autoGitCache.delete(key); gitSettingCalls.delete(key); }
    if (call?.toolName === 'Bash' && GIT_SETTING_CHANGE.test(String(call.input?.command ?? ''))) gitSettingCalls.add(key);
    const facts = await autoGitFacts({ cwd: run.cwd, dirs: worktrees, key, cache: autoGitCache, exec: gitStdout });
    const { orgRemote, orgRepo } = orgOf(profile, facts);
    // Each commit the call names, checked against the org remote's main: true, false, or null when git can't say.
    const shas = call?.toolName === 'Bash' && /\bgh\b|\bworktree\b/.test(String(call.input?.command ?? '')) ? [...new Set(String(call.input.command).match(/\b[0-9a-f]{40}\b/g) ?? [])].slice(0, 4) : [];
    const orgShas = {};
    for (const sha of shas) orgShas[sha] = orgRemote && mainCheckout ? await gitIsAncestor({ repo: mainCheckout, sha, ref: `refs/remotes/${orgRemote}/main`, exec: gitStdout, cache: autoGitCache }) : null; // the remote's own ref, never a branch or tag of that name (N5)
    // The files the profile copies from the main checkout into a worktree (filesToCopy), {app} filled.
    const rules = tryItRules(profile);
    const filesToCopy = rules.files.flatMap((r) => rules.appDirs.map((app) => ({ from: path.normalize(fillPattern(r.from, { app }).replace(/^\/+/, '')), to: path.normalize(fillPattern(r.to, { app }).replace(/^\/+/, '')) })));
    // The job's lane as Starbase recorded it at the start (lib/lane.js), never options.json (the job can write that): only a
    // hotfix lane job may make or push its own hotfix/<slug>. Not recorded (an older job): not known, and hotfix/ stays protected.
    const savedLane = (await state.sessionFor(run.featureDir).catch(() => null))?.lane;
    return {
      lane: savedLane === 'hotfix' || savedLane === 'release' ? savedLane : null,
      worktrees, featureDir: run.featureDir, specDirs, cwd: run.cwd, forkRemote: stackRules(profile).fork,
      remoteUrl: facts.remoteUrl, currentBranch: facts.currentBranch, branches, stateDir: state.dir, apiPort: PORT,
      // Read without a question, never changed: the repository's own checkout and the session's read folders (C5).
      mainCheckout, readRoots: [SKILLS_DIR, AGENTS_DIR].filter(Boolean),
      // Read too, never run from (Nov 23): the session's own saved outputs and the wireframes folder.
      lookRoots: [...(run.sessionId ? [path.join(PROJECTS_DIR, projectFolderName(run.cwd), run.sessionId, 'tool-results')] : []), path.join(CLAUDE_DIR, 'wireframes')],
      orgRemote: orgRemote ?? null, orgRepo, orgShas, filesToCopy,
      // The workflow's set-up from the main checkout (N7): where the worktree may be made, and from what.
      setup: { ...setup, starts: orgRemote ? [`${orgRemote}/main`, ...(setup?.never ?? []).map((b) => `${orgRemote}/${b}`)] : [] },
    };
  }

  // Each repo's remotes, asked of git at most once a minute (they rarely change; every reply needs them).
  const remotesCache = new Map();
  function cachedRemotes(repo) {
    const hit = remotesCache.get(repo);
    if (hit && Date.now() - hit.at < 60_000) return hit.remotes;
    const remotes = remotesOf(repo);
    remotesCache.set(repo, { at: Date.now(), remotes });
    return remotes;
  }

  async function sessionSettings(run) {
    const { f, repo, worktrees } = await jobContext(run);
    const environment = autoModeEnvironment({ title: f?.title ?? run.title, slug: f?.slug ?? run.slug, repoPath: repo, worktrees, featureDir: run.featureDir }, await cachedRemotes(repo));
    return environment.length ? { autoMode: { environment } } : null;
  }

  /**
   * More query options for a job's reply: how hard an Auto job thinks (lib/auto-effort.js). Null for a
   * job whose Auto is off by Starbase's own record (options.json's `auto` is the Foreman's to write, so it
   * doesn't count), and for a stack's section, which keeps its own. The job's options are read again at each
   * reply, so a change applies from the next one.
   */
  async function sessionOptions(run) {
    if (!run.featureDir || (await state.sessionFor(run.featureDir))?.auto?.on !== true) return null;
    if (run.kind === 'stack-section' || run.owned || await sectionOwnership(run.featureDir).catch(() => null)) return null;
    const options = await readOptions(run.featureDir);
    const effort = effortOf({ options, level: options?.level ?? null, setting: (await state.getSettings()).workflow.autoEffort });
    const agents = await crewAgents({ agentsDir: AGENTS_DIR, effort });
    return { effort, ...(Object.keys(agents).length ? { agents } : {}) };
  }

  // Routine steps are handled without asking (see lib/policy.js); everything else comes to you.
  async function policyFor(run, toolName, input, opts) {
    const mode = await state.policyFor(run.featureDir);
    const { f, repo, worktrees, specDirs } = await jobContext(run);
    return classify(toolName, input, {
      mode, stage: f?.stage ?? 'spec', featureDir: run.featureDir, worktrees, repoPath: repo, specDirs,
      // The folder the call is judged in: the hook's, when it ran (the driver hands it in opts.cwd), else the session's.
      cwd: opts?.cwd ?? run.cwd, defaultToNo: Boolean(opts?.defaultToNo), rules: await rules.list(),
    });
  }

  // Read access the Foreman gets without asking: its own instructions and the jobs' private folders.
  // Anything that changes files or runs commands still asks you.
  async function readDirs() {
    const out = [];
    for (const d of [SKILLS_DIR, AGENTS_DIR, FEATURES_DIR]) {
      try { if ((await fsp.stat(d)).isDirectory()) out.push(d); } catch { /* missing */ }
    }
    return out;
  }

  // ---------- The locked workspace (lib/auto-worktree.js, lib/auto.js workspaceOf) ----------
  // A locked job's session runs in its worktree, at every reply to its end: Claude Code keeps a session by its folder, so
  // a reply from anywhere else would not find it. Which jobs those are, and where, is only ever in the Auto record.

  /** A locked job's workspace with its main checkout (repoPath), or null: for a job that is not locked, or a record that is not whole (the driver refuses that one's replies). */
  function knownWorkspace(record) {
    try { const w = workspaceOf(record); return w && { ...w, repoPath: path.dirname(w.gitCommonDir), now: lockedNow(record) }; } catch { return null; }
  }
  /** What a locked session may read without asking: its worktree, its own job's folder, and the skills and agents. Never the other jobs' folders. */
  function lockedDirs(workspace, dir) {
    const isDir = (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };
    return [workspace.worktree, dir, ...[SKILLS_DIR, AGENTS_DIR].filter((d) => d && isDir(d))];
  }
  /** readDirs for one job. */
  async function readDirsFor(f) {
    const w = lockedNow(f.auto) ? knownWorkspace(f.auto) : null;
    return w ? lockedDirs(w, f.dir) : readDirs();
  }
  /**
   * The driver's placeOf: { cwd, additionalDirectories } of a locked job's reply, whoever starts it (a send, a held reply
   * saved before, a carry-on, PR feedback, a status fix, a review round); null for any other job. Throws, in words, when
   * the worktree is not there or the record is not whole: the reply never runs somewhere else instead. Once Auto is off it
   * still runs in the worktree, with the folders any job gets. No file is read here but by a sync look (autoMaySend).
   */
  async function workspacePlace(dir) {
    const saved = await state.sessionFor(dir);
    const record = saved?.auto ?? null;
    let w;
    try { w = workspaceOf(record); } catch (err) { throw new HttpError(409, `${err.message} Nothing was sent.`, { code: 'no-workspace' }); }
    if (!w) return null;
    let there = false;
    try { there = fs.lstatSync(w.worktree).isDirectory(); } catch { there = false; }
    if (!there) throw new HttpError(409, `This job's Foreman works in its own worktree, ${w.worktree}, and that folder is not there any more, so the conversation can't go on. Nothing was sent.`, { code: 'no-workspace' });
    // Last, with nothing awaited after it: Starbase is swapping the folder for a fresh one (unlockJob), so no reply starts in it.
    if (unlocking.has(dir)) throw new HttpError(409, 'Starbase is cleaning this job\'s folder after Auto. Try again in a moment. Nothing was sent.', { code: 'busy' });
    return { cwd: w.worktree, ...(lockedNow(record) ? { additionalDirectories: lockedDirs(w, dir) } : {}) };
  }
  /**
   * The driver's lockOf: the lock of a job whose record says it is locked now, else null. Anything that can't be told is a throw:
   * a record not whole, a record that was lost, another system, a place that is not what it was.
   */
  async function workspaceLock(run) {
    const dir = run.featureDir;
    const saved = await state.sessionFor(dir);
    const record = saved?.auto ?? null;
    if (!lockedNow(record)) {
      // A record that says nothing of a workspace Starbase's own log says it made for this job is a record that was lost.
      if (!saysLocked(record) && (await state.auditFor(dir, Infinity)).findLast((e) => e.action === 'auto-worktree' || e.action === 'start-taken-back')?.action === 'auto-worktree') throw new Error('The locked workspace can\'t be made: Starbase\'s record of this job was lost.');
      return null;
    }
    const w = workspaceOf(record);
    if (lockedStarts?.platform !== 'darwin') throw new Error('The locked workspace can\'t be made: it is macOS\'s.');
    const mainCheckout = path.dirname(w.gitCommonDir);
    const hit = await local.registry?.profileFor(mainCheckout).catch(() => null);
    const profile = hit?.ok ? hit.profile : null;
    const facts = await autoGitFacts({ cwd: mainCheckout, exec: gitStdout });
    const forkRemote = stackRules(profile).fork;
    const others = Object.entries(await state.allSessions()).filter(([d]) => d !== dir).map(([, x]) => knownWorkspace(x?.auto)?.worktree);
    const registered = local.registry ? (await local.registry.entries().catch(() => [])).map((e) => e.path) : [];
    const jobs = (await fsp.readdir(FEATURES_DIR, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => path.join(FEATURES_DIR, e.name));
    return makeLock({
      workspace: w, mainCheckout, featureDir: dir, stateDir: state.dir, home: os.homedir(), readRoots: [SKILLS_DIR, AGENTS_DIR].filter(Boolean),
      otherCheckouts: [...new Set([...registered, ...others])].filter((p) => p && p !== mainCheckout), otherJobs: jobs.filter((d) => d !== dir),
      env: { ...process.env, ...(orbitStoreReady ? await sessionEnv(orbitStoreReady) : {}) }, settingsFile: path.join(CLAUDE_DIR, 'settings.json'), claudeFile: CLAUDE_SETTINGS_FILE,
      forkRemote, forkOwner: githubOwner(facts.remoteUrl(forkRemote)), orgRepo: orgOf(profile, facts).orgRepo, additionalDirectories: lockedDirs(w, dir), skillsDir: SKILLS_DIR ?? null, sessionId: run.sessionId ?? null,
      ...(process.platform === 'darwin' ? {} : { base: fs.realpathSync(os.tmpdir()) }), // a test elsewhere says it is a Mac
    });
  }
  /** A folder as the repository it stands for: a locked job's worktree is its main checkout. */
  async function mainOf() {
    const main = new Map(Object.values(await state.allSessions()).map((x) => knownWorkspace(x?.auto)).filter(Boolean).map((w) => [w.worktree, w.repoPath]));
    return (cwd) => main.get(cwd) ?? cwd;
  }
  // Whether new Auto jobs are locked, and the gh that makes the org branch. macOS only: elsewhere today's road. The demo
  // and the tests touch no GitHub, so there a job is locked only when the runner is handed config.lockedStarts ({ gh, platform }).
  const lockedStarts = config.lockedStarts ?? (DEMO ? null : { platform: process.platform, gh: git.ghRunner(env.STARBASE_GH || 'gh', { timeout: 60_000 }) });
  // The installed skills must know the locked workspace too (lib/skill-check.js hasLockRule): with older ones a job runs as today.
  const locksNewJobs = async () => lockedStarts?.platform === 'darwin' && (await state.getSettings()).workflow.autoLock !== false && (await checkSkill()).locked === true;
  /** Makes a new job's worktree, branch and org branch (lib/auto-worktree.js). A failure is the start's, in words. */
  async function makeWorkspace({ repo, slug, featureDir, branch, lane = null }) {
    let made;
    try {
      const hit = await local.registry?.profileFor(repo).catch(() => null);
      const profile = hit?.ok ? hit.profile : null;
      const pattern = stackRules(profile).worktree;
      const placeFor = (name) => path.resolve(repo, fillPattern(pattern, { slug: name }));
      const { orgRemote, orgRepo } = orgOf(profile, await autoGitFacts({ cwd: repo, exec: gitStdout }));
      if (!orgRemote || !orgRepo) throw new Error(`${path.basename(repo)} has no org remote on GitHub that ${PRODUCT} knows. To start it without one, turn off "Run Auto jobs in a locked workspace" in Settings, Workflow.`);
      const workspace = await makeAutoWorktree({
        repo, slug, branch, lane, orgRemote, orgRepo, profileWorktree: placeFor(slug), gh: lockedStarts.gh,
        otherWorktrees: (await features()).filter((x) => x.dir !== featureDir).map((x) => placeFor(path.basename(x.dir))),
      });
      made = { workspace, orgRemote, orgRepo };
      autoGitCache.delete(`worktrees\u0000${path.resolve(repo)}`); // git lists one more now
    } catch (err) {
      throw new HttpError(409, `The locked workspace could not be made, so the job did not start. ${err.message}`, { code: 'no-workspace' });
    }
    const { workspace, orgRemote, orgRepo } = made;
    await state.audit({ action: 'auto-worktree', featureDir, slug, orgRepo, ...workspace });
    return { workspace, words: `Locked workspace: ${PRODUCT} has already made this job's worktree and branch, and this session runs in it.\n- Worktree: ${workspace.worktree}\n- Branch: ${workspace.branch}, from ${orgRemote}/main at ${workspace.base} (the base). The branch of the same name is on ${orgRepo} too.\nWork there. Don't make another worktree or branch, and don't work in the main checkout.` };
  }

  async function crewModels() {
    const out = {};
    for (const type of Object.keys(AGENTS)) {
      if (type === 'conductor' || type === 'approver') continue; // the Approver has no agent file of its own
      try {
        const text = await fsp.readFile(path.join(AGENTS_DIR, `${type}.md`), 'utf8');
        const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '';
        const field = (k) => new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(front)?.[1].trim().replace(/^["']|["']$/g, '') ?? null;
        out[type] = { model: field('model'), effort: field('effort') };
      } catch {
        out[type] = { model: null, effort: null };
      }
    }
    return out;
  }

  let knownRepos = { at: 0, list: [] };
  async function repoList() {
    if (Date.now() - knownRepos.at > 60000) {
      const extra = (env.STARBASE_EXTRA_REPOS ?? '').split(path.delimiter).filter(Boolean);
      knownRepos = { at: Date.now(), list: (await recentRepos(sessionIndex, extra, { mainOf: await mainOf() })).map((r) => r.path) };
    }
    return knownRepos.list;
  }

  // The sessions record as the last job list read it (the starting cards' Auto).
  let sessionsNow = {};

  // ---------- Auto mode's switch (lib/auto.js) ----------
  // The sessions record says whether a job is in Auto; options.json's auto, auto_since and locked only
  // mirror it, for the skills. Every pass over the jobs (features) puts options.json back in line:
  // with the record off, an auto or auto_since found there (the Foreman, or anyone, wrote it) is taken
  // out and audited as a stray option, each time; with it on, the two are written as the record says.
  // So is a `locked` in a job that is not locked; a locked job's is written, on or off.
  // Writes to a job's Auto fields go one at a time (autoLocked), so the switch and a pass never cross.
  const autoLocks = new Map();
  function autoLocked(dir, fn) {
    const mine = (autoLocks.get(dir) ?? Promise.resolve()).catch(() => {}).then(fn);
    autoLocks.set(dir, mine);
    return mine.finally(() => { if (autoLocks.get(dir) === mine) autoLocks.delete(dir); });
  }
  /**
   * Called under the job's Auto lock right before Auto's own answer goes (a gate reply or a card decision): refuses unless
   * Auto is on and not stopped, and the job is not being closed, restarted or archived, nor closed (Auto runs at every level). The refusal's code, 'auto-gone', is one the pass treats as moved on: nothing is
   * sent and no failure is counted.
   *
   * Keep the record check the last thing before driver.start / driver.decide. That there is no window between the check
   * and the start rests on state.sessionFor answering from memory: nothing that reads a file (or waits on anything else)
   * may be put between the record check and the start, or a click could land in between again.
   */
  async function autoMaySend(dir) {
    const gone = () => new HttpError(409, 'Auto was switched off or stopped, or the job is being closed or restarted, before its answer went. Nothing was sent.', { code: 'auto-gone' });
    // The record, from memory, last.
    const saved = await state.sessionFor(dir);
    const rec = saved?.auto ?? null;
    if (rec?.on === true && !rec.stopped && !saved?.closed && !closing.has(dir) && !restarting.has(dir) && !autoArchiving.has(dir)) return;
    throw gone();
  }
  const autoFieldsOf = (o) => ({ on: o?.auto === true, since: o?.auto_since, any: Boolean(o) && (Object.hasOwn(o, 'auto') || Object.hasOwn(o, 'auto_since')), locked: o?.locked === true, anyLocked: Boolean(o) && Object.hasOwn(o, 'locked') });
  /** Options with Auto's fields as the record says (autoOption), for any write of options.json. */
  const withAutoOf = (options, record) => withAutoFields(options, autoOption(record, options?.level ?? null));
  // Set by stop(): a runner that is stopping writes no job's options.json any more (its records in memory may be old; a new
  // runner on the same folders may already have changed them).
  let mirrorsOff = false;
  async function mirrorAuto(list) {
    for (const f of list) {
      if (mirrorsOff) return;
      if (!f.options) continue;
      const want = autoOption(f.auto, f.options.level ?? null);
      const has = autoFieldsOf(f.options);
      if ((want.on ? has.on && has.since === want.since : !has.any) && (want.locked ? has.locked : !has.anyLocked)) continue;
      try {
        await autoLocked(f.dir, async () => {
          // Read again inside the lock: the switch may have just changed the record.
          const record = (await state.sessionFor(f.dir))?.auto ?? null;
          const now = autoOption(record, f.options.level ?? null);
          if (!(await writeAutoOption(f.dir, now))) return;
          // A stray: Auto said on over a record that says off, or locked over one that does not.
          const stray = now.locked ? has.any : true;
          if ((!now.on && record?.on !== true && stray) || (has.anyLocked && !now.locked)) await state.audit({ action: 'auto', what: 'stray-option', featureDir: f.dir, slug: f.slug });
        });
        f.options = withAutoOf(f.options, (await state.sessionFor(f.dir))?.auto ?? null);
      } catch (err) { console.warn(`Auto: options.json for ${f.slug} not put back in line: ${err.message}`); }
    }
  }
  /**
   * Write a job's options.json from Starbase (the options editor, a gate chip, an automatic level),
   * with Auto's fields as the record says. Returns { options, updatedAt } as written.
   */
  function writeJobOptions(f, options, about) {
    return autoLocked(f.dir, async () => {
      const out = withAutoOf(options, (await state.sessionFor(f.dir))?.auto ?? null);
      return { options: out, updatedAt: await writeOptions(f.dir, out, about) };
    });
  }

  let cached = null;
  // features() is single flight: callers that arrive while a load runs share it. A change (invalidate) starts a new
  // generation: a load begun before it neither serves later callers nor fills the cache.
  let cacheGen = 0;
  let loading = null; // { gen, promise }
  function invalidate() { cached = null; cacheGen++; loading = null; }
  // Each job's stage at the last read, for a notification's text (lib/notify.js noticeBody).
  const knownStage = new Map();
  // Each job's title at the last read: auto-log.md is written from inside the Auto lock, where features() must not be called.
  const knownTitle = new Map();
  async function features() {
    if (cached && Date.now() - cached.at < 1500) return cached.list;
    if (loading && loading.gen === cacheGen) return loading.promise;
    const gen = cacheGen;
    const promise = loadAll(gen).finally(() => { if (loading?.promise === promise) loading = null; });
    loading = { gen, promise };
    return promise;
  }
  async function loadAll(gen) {
    testHooks?.featuresLoaded?.(); // tests only: one load of everything
    runEnds = await state.lastRunEnds();
    const saved = await state.allSessions();
    const overrides = Object.fromEntries(Object.entries(saved).filter(([, v]) => v.repoPath || v.branch).map(([k, v]) => [k, { repoPath: v.repoPath, branch: v.branch }]));
    // A folder restarted (lib/restart.js) holds a new job: the old job's session logs are not its own.
    const restartedAt = restartTimes(await state.auditAll());
    // The locked jobs' worktrees and branches: Starbase's own record of them, not a guess (lib/locate.js).
    // A record that says locked but is not whole: { broken: true }, no folder at all (never status.json's instead).
    // now, for locateJob's branch name only: Auto runs it (the job's folders come from the record, on or off).
    const workspaces = Object.fromEntries(Object.entries(saved).map(([k, v]) => { const w = knownWorkspace(v?.auto); return [k, w ? { ...w, now: v.auto.on === true } : saysLocked(v?.auto) ? { broken: true, now: true } : null]; }).filter(([, w]) => w));
    const list = await loadFeatures({ featuresDir: FEATURES_DIR, sessionIndex, overrides, knownRepos: await repoList(), restartedAt, workspaces });
    // Jobs you marked done or dropped (kept in the dashboard's own state; the job's records are untouched).
    for (const f of list) f.closed = saved[f.dir]?.closed ?? null;
    // The folder's last restart that counts: runs and session logs from at or before it are the old job's.
    for (const f of list) f.restartedAt = restartedAt[f.dir] ?? null;
    // Hand-off nudges you dismissed on this job, and the ones whose sentence already went to its
    // Foreman (lib/nudges.js), kept in the same record.
    for (const f of list) f.dismissedNudges = Array.isArray(saved[f.dir]?.dismissedNudges) ? saved[f.dir].dismissedNudges : [];
    for (const f of list) f.sentNudges = Array.isArray(saved[f.dir]?.sentNudges) ? saved[f.dir].sentNudges : [];
    // Auto mode's record (lib/auto.js): only this says a job is in Auto. Its options.json follows it.
    for (const f of list) f.auto = saved[f.dir]?.auto ?? null;
    // The Approver's cost (lib/auto-log.js autoCost): a row of its own, in perModel and in the total. Only a job whose Auto has run is read.
    await Promise.all(list.filter((f) => f.auto?.ran === true).map(async (f) => {
      const usd = autoCost(await state.auditFor(f.dir, Infinity).catch(() => []));
      if (!(usd > 0)) return;
      const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
      f.cost = {
        ...f.cost, totalUsd: f.cost.totalUsd + usd, perModel: { ...f.cost.perModel, [FABLE]: (f.cost.perModel[FABLE] ?? 0) + usd },
        agents: [...f.cost.agents, { agentType: 'approver', name: AGENTS.approver.name, model: FABLE, stage: 'auto', usd, tokens }].sort((a, b) => b.usd - a.usd),
      };
    }));
    sessionsNow = saved;
    // Code that holds autoLocked must never call features() or jobContext: they wait on the same lock.
    await mirrorAuto(list);
    for (const f of list) noteRaisedVersions(f);
    if (gen === cacheGen) cached = { at: Date.now(), list };
    for (const f of list) { knownStage.set(f.slug, f.stage ?? null); knownTitle.set(f.dir, f.title); }
    return list;
  }
  const featureBySlug = async (slug) => (await features()).find((f) => f.slug === slug) ?? null;
  // For the background watchers (the flow map, notifications) that all wake on the same change: one
  // load shared between them instead of one each.
  let sharedLoad = null;
  // A read of GitHub a job's page asked for (prRead: the page opening, Pull now) wakes the same watchers; for 30 seconds
  // after it they take the job list already held, so one page's read never reads every agent's log again. That list is
  // never older than the last change: every invalidate() drops it (`cached`), and the next load reads it afresh.
  let heldListUntil = 0;
  const featuresShared = () => (Date.now() < heldListUntil && cached ? Promise.resolve(cached.list) : (sharedLoad ??= features().finally(() => { sharedLoad = null; })));

  // The spec and artifact versions each brief was raised at (lib/gate.js RaisedVersions), noted
  // whenever the jobs are read. The gate card compares them with the versions now (gate.stale).
  const raisedVersions = new RaisedVersions();
  const noteRaisedVersions = (f) => raisedVersions.note(f.dir, f.statusBriefFile, f.versions);

  // A marked done or dropped job that hasn't changed since: off the board, no gate.
  const closedOff = (f) => Boolean(f.closed && !(f.updatedAt && f.updatedAt > f.closed.at));

  // Gates left waiting too long (lib/gate.js): parked by time (still under Needs you, with a
  // "parked" chip), and alerted once each with a 'gate-stale' event. STARBASE_GATE_PARK_MS shortens
  // the 4 hours for tests and the demo. The alerted gates are kept in gate-parking.json in the
  // dashboard's state folder, so a restart doesn't alert them again.
  const PARK_MS = Number(gateParkMs) > 0 ? Number(gateParkMs) : GATE_PARK_MS;
  // How often the timer looks: every 5 minutes (a quarter of the time when it is shortened, at least
  // 200 ms). The demo looks every 30 seconds, so its gate seeded 5 hours ago is alerted soon after start.
  const PARK_CHECK_MS = Math.min(DEMO ? 30_000 : 5 * 60_000, Math.max(200, Math.floor(PARK_MS / 4)));
  const parking = new GateParking({ thresholdMs: PARK_MS, file: path.join(state.dir, 'gate-parking.json') });
  // When the wait for you began: the gate's time, or for a job Auto stopped, the stop's time when it is later (the decision
  // became his at the stop, and the stop's Needs you told him then). The parked mark and the four-hour reminder both count from it.
  const waitStart = (f) => {
    const stop = f.auto?.stopped?.at;
    const later = Number.isFinite(Date.parse(stop ?? '')) && Number.isFinite(Date.parse(f.gateWaitingSince ?? '')) && Date.parse(stop) > Date.parse(f.gateWaitingSince);
    return later ? stop : f.gateWaitingSince;
  };
  const gateOf = (f, runActive) => ({ slug: f.slug, briefNumber: f.currentBrief?.number ?? null, briefAt: f.currentBrief?.at ?? null, waitingSince: waitStart(f), runActive: Boolean(runActive) });
  // A job whose Auto is on and not stopped: its decision is Auto's (Auto answers it, or stops and tells you), so it is never
  // parked and never reminded, waiting for its recording or not. The one rule, on a job or its card: the waiting check
  // (checkWaitingNow) and the board's "you wrote while waiting" (boardCards) use it too.
  const autoDecides = (f) => f?.auto?.on === true && !f.auto.stopped;
  const gateParked = (f, runActive) => isParkable(f) && !closedOff(f) && !autoDecides(f) && parking.isParked(gateOf(f, runActive));
  // Briefs answered from a gate card: read from the audit once at start, then kept up as replies are
  // sent (or held until the usage limit resets: you've decided, so the gate isn't parked, unless
  // that held reply is dropped). The same rule as answeredBriefs.
  const noteAnswered = (e) => {
    if (!e?.featureDir) return;
    parking.noteAudit(e.slug ?? path.basename(e.featureDir), e);
    // A restart that failed and put everything back: the old job's answers count again.
    if (e.action === 'restart-failed' && e.afterBoundary === true) {
      state.auditFor(e.featureDir, Infinity).then((lines) => feedParking(parking, (l) => l.slug ?? path.basename(l.featureDir), lines)).catch(() => {});
    }
  };
  state.on('audit', noteAnswered);

  // decisions.md (lib/decisions.js): the job's decision file, written again from its audit lines
  // after every gate (and when it is read, GET /api/jobs/:slug/decisions.md).
  const writeDecisions = async (f) => writeDecisionsFile(f.dir, { audit: await state.auditFor(f.dir, Infinity), slug: f.slug, title: f.title });
  state.on('audit', (e) => {
    if (!isGateDecision(e) || !e.slug) return;
    featureBySlug(e.slug).then((f) => (f ? writeDecisions(f) : null)).catch((err) => console.warn(`decisions.md for ${e.slug} not written: ${err.message}`));
  });

  // ---------- Play (lib/play.js): crew met, quests done, achievements, secrets ----------
  // Built from local data only, kept in play.json next to the dashboard's other state, refreshed a
  // moment after an audit line or a job file changes (each audit line folded in as it is written,
  // one job re-read when its files change). A new achievement, or a quest done, is a 'play' event
  // ({ achievement } or { quest }). Never a model call.
  // Play mode Off means nothing: no refresh, no events, GET /api/play says only { mode: 'off' }.
  // The play settings live here in memory, read once at start and changed by POST /api/settings.
  let playNow = (await state.getSettings()).play;
  const playOn = () => playNow.mode !== 'off';
  // The finish line (Settings → Workflow, lib/finish.js): what counts as done, for every card's
  // `finish`, the Jobs list's groups, the play ledger's quests and the Done notification. Read once at
  // start (the old play.questDone is moved by state.js), changed by POST /api/settings { workflow }.
  let finishLineNow = (await state.getSettings()).workflow.finishLine;

  // review.md per job, read again only when its size or time changed.
  const reviewCache = new Map();
  async function reviewOf(dir) {
    const file = path.join(dir, 'review.md');
    try {
      const st = await fsp.stat(file);
      if (!st.isFile() || st.size > DOC_MAX_BYTES) return null;
      const hit = reviewCache.get(file);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
      const counts = parseReviewFindings(await fsp.readFile(file, 'utf8'));
      const value = counts ? { at: st.mtime.toISOString(), counts } : null;
      reviewCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
      return value;
    } catch {
      reviewCache.delete(file);
      return null;
    }
  }
  // The job's own branch's commits (base..branch, at most 500), for the plan's steps and the Hex
  // Sommelier: one `git rev-parse` each time, and one `git log` only when the branch's head moved. Never
  // a branch Starbase only guessed, nor in the worktree found through it (lib/locate.js ownBranch,
  // ownCodeDir): null, as with no folder, branch or base. A git that fails throws.
  const BRANCH_COMMITS_KEPT = 50; // the most branches whose commits are kept, the oldest out first
  const branchCommitsCache = new Map(); // codeDir|branch|base -> { head, commits }
  // The Build step's commits with their files (GET /api/job/:slug/commits), kept the same way.
  const commitsWithFilesCache = new Map(); // codeDir|branch|base -> { head, commits }
  // The Build step's commit list (GET /api/job/:slug/commits): { list, common, stamp }. list is the route's
  // answer; common and stamp (lib/git.js commonDirOf, refStamp: taken before the list is read) let a later
  // ask see, without git, that the branch has not moved. Read again only when the head moved: one
  // `git rev-parse` each time.
  const commonDirs = new Map(); // codeDir -> git's common folder
  async function commitListOf(f) {
    if (testHooks && typeof testHooks === 'object') testHooks.commitLists = (testHooks.commitLists ?? 0) + 1; // tests only: how many reads
    // A branch Starbase only guessed is read as no branch (ownBranch, ownCodeDir).
    const codeDir = ownCodeDir(f);
    const branch = ownBranch(f);
    if (!codeDir || !branch || !(await git.isGitRepo(codeDir))) return { list: { dir: codeDir, commits: [], note: 'No feature branch yet. Commits show up here once building starts.' }, common: null, stamp: null };
    try {
      if (!commonDirs.has(codeDir)) keepLatest(commonDirs, codeDir, await git.commonDirOf(codeDir), BRANCH_COMMITS_KEPT);
      const common = commonDirs.get(codeDir) ?? null;
      const stamp = await git.refStamp(common, branch).catch(() => null);
      const head = await git.headOf(codeDir, branch);
      const key = `${codeDir}|${branch}|${f.baseSha ?? ''}`;
      const hit = head ? commitsWithFilesCache.get(key) : null;
      let commits = hit?.head === head ? hit.commits : null;
      if (!commits) {
        commits = await git.commitsWithFiles(codeDir, { base: f.baseSha ?? null, head: branch });
        if (head) keepLatest(commitsWithFilesCache, key, { head, commits }, BRANCH_COMMITS_KEPT);
      }
      // cut: the list stopped at its limit, so a commit not in it may still be on the branch (What you asked).
      return { list: { dir: codeDir, base: f.baseSha ?? null, head: branch, commits, cut: commits.length >= git.COMMITS_LISTED }, common, stamp: head ? stamp : null };
    } catch (err) {
      return { list: { dir: codeDir, commits: [], note: `Couldn’t read the branch: ${String(err.message).split('\n')[0]}` }, common: null, stamp: null };
    }
  }
  // The newest commit's diff, kept by its sha (a commit's diff never changes): { sha, shown }.
  const newestDiffs = new Map(); // codeDir|sha -> { sha, shown }
  async function newestDiffOf(codeDir, sha) {
    const key = `${codeDir}|${sha}`;
    if (!newestDiffs.has(key)) keepLatest(newestDiffs, key, { sha, shown: await git.show(codeDir, sha) }, BRANCH_COMMITS_KEPT);
    return newestDiffs.get(key);
  }
  // The list the job page keeps (jobPageSource's commitsLater): the last one again, with no git at all, while the
  // branch's ref files are as they were and its base and branch are the same; else read (commitListOf), with the
  // newest commit's diff (read once per commit: a commit's diff never changes).
  async function keptCommitsOf(f, slug) {
    const prev = jobPages.commits(slug);
    if (prev?.stamp && prev.list.base === (f.baseSha ?? null) && prev.list.head === ownBranch(f)
      && prev.stamp === await git.refStamp(prev.common, prev.list.head).catch(() => null)) return prev;
    const out = await commitListOf(f);
    const newest = out.list.commits?.[0]?.sha;
    if (newest) out.newest = await newestDiffOf(out.list.dir, newest).catch(() => null);
    return out;
  }
  async function branchCommitsOf(f) {
    const base = f.baseSha ?? f.baseBranch;
    const branch = ownBranch(f);
    const codeDir = ownCodeDir(f);
    if (!codeDir || !branch || !base) return null;
    const head = await git.headOf(codeDir, branch);
    if (!head) return null;
    const key = `${codeDir}|${branch}|${base}`;
    const hit = branchCommitsCache.get(key);
    if (hit && hit.head === head) return hit.commits;
    const commits = await git.commits(codeDir, { base, head: branch, limit: 500 });
    keepLatest(branchCommitsCache, key, { head, commits }, BRANCH_COMMITS_KEPT);
    return commits;
  }

  // The Hex Sommelier commit on a job's branch (hexCommit). Looked for only on a full job read (at most
  // every JOBS_EVERY_MS), one job at a time, and not at all once the secret is found; a branch's
  // commits are read again only when its head moved. Only the job's own commits count (base..branch,
  // never the history it started from): with no base known, it isn't looked at.
  const hexKnown = new Map(); // job folder -> what the last full read found (the quick reads reuse it)
  async function hexCommitOf(f) {
    let commits = null;
    try { commits = await branchCommitsOf(f); } catch { commits = null; }
    return commits ? hexCommit(commits) : null;
  }
  async function lookForHex(list) {
    if (playbook.ledger?.secrets?.['hex-sommelier']) return;
    for (const f of list) hexKnown.set(f.dir, await hexCommitOf(f).catch(() => null));
  }

  // The job page's plan, review and pull requests (design 3.2, Part 3 Task 4; lib/job-page.js).
  // The plan's steps come from implementation-plan.md (else quick-plan.md); which are built from the
  // branch's own commits (base..branch, as hexCommitOf reads them), read only for a job at Build or
  // later, on a full job read: one `git rev-parse` each time, and one `git log` (at most 500
  // commits) only when the branch's head moved. No folder, branch or base, or a git that fails: no
  // commits. A job closed as done, or whose PR #1 is merged, has every step done and reads none
  // (lib/job-page.js planDone). The review's rows from review.md (lib/play.js reviewRows); the PRs
  // from status.json and the flow map's lane. A part that fails is null, so an older job still has
  // a whole page.
  // A branch Starbase only guessed (lib/locate.js branchGuessed) may be another job's: the page's facts
  // read nothing from it, its worktree or its pull requests, as for a job with no branch (lib/locate.js
  // ownBranch, ownCodeDir, ownLane).
  async function planCommitsOf(f) {
    return ((await branchCommitsOf(f)) ?? []).map((c) => ({ step: c.step }));
  }
  const factPart = (read) => read().catch(() => null);
  function planFacts(f) {
    return factPart(async () => {
      for (const file of ['implementation-plan.md', 'quick-plan.md']) {
        const text = await readInside(f.dir, file, { noLink: true });
        if (text === null) continue;
        return planView({
          text, version: docVersion(f.dir, file, f.recordedArtifacts), stage: f.stage,
          building: stopOf(f.stage) === 'build' && f.stageState === 'working' && !closedOff(f),
          finished: planDone({ closed: closedOff(f) ? f.closed : null, prs: f.prs, lane: ownLane(f, flowLanes) }),
          readCommits: () => planCommitsOf(f),
        });
      }
      return null;
    });
  }
  function reviewFacts(f) {
    return factPart(async () => {
      const st = await fsp.stat(path.join(f.dir, 'review.md')).catch(() => null);
      if (!st?.isFile() || st.size > DOC_MAX_BYTES) return null;
      const text = await readInside(f.dir, 'review.md', { noLink: true });
      return text === null ? null : { at: st.mtime.toISOString(), rows: reviewRows(text) };
    });
  }
  const playJobOf = async (f) => ({
    slug: f.slug, dir: f.dir, kind: f.kind, level: f.level, prs: f.prs, updatedAt: f.updatedAt,
    // When the Foreman's first session began (Speedrun), and the PRs its logs say were created, with when.
    startedAt: f.firstSessionAt ?? null, prLinks: f.prLinks ?? [],
    workers: (f.activity ?? []).filter((a) => a.who !== 'conductor').map((a) => ({ agentType: a.who, startedAt: a.startedAt ?? null, lastAt: a.lastAt ?? null })),
    review: await reviewOf(f.dir),
    hexCommit: hexKnown.get(f.dir) ?? null,
  });
  // The jobs as the ledger's last read saw them, by slug: its lanes go through ownLane (lib/locate.js),
  // so a job whose branch is only a guess is never credited from another job's lane.
  let playSeen = new Map();
  const playLanes = () => [...flowLanes.keys()].map((slug) => ownLane(playSeen.get(slug) ?? { slug }, flowLanes)).filter(Boolean);
  // Every job: the cached list when it is fresh (fresh: true asks for that only), else a full read.
  async function playJobs({ fresh }) {
    const list = fresh ? (cached && Date.now() - cached.at < 1500 ? cached.list : null) : await features();
    if (list && !fresh) await lookForHex(list);
    if (list) playSeen = new Map(list.map((f) => [f.slug, f]));
    return list ? Promise.all(list.map(playJobOf)) : null;
  }
  // One job whose files changed: its status.json and review.md again, the rest as last read.
  async function playJobFiles(folder, known) {
    const dir = known?.dir ?? path.join(FEATURES_DIR, folder);
    let status = null;
    try { const sj = parseStatusJson(await fsp.readFile(path.join(dir, 'status.json'), 'utf8')); status = sj?.ok ? sj : null; } catch { status = null; }
    if (!known && !status) return null; // not a job (yet): the next full read finds it
    const base = known ?? { slug: folder, dir, kind: status?.kind ?? null, level: null, startedAt: null, prLinks: [], workers: [] };
    return { ...base, ...(status ? { prs: status.prs ?? null, updatedAt: status.updatedAt ?? base.updatedAt ?? null } : {}), review: await reviewOf(dir) };
  }
  const playbook = new PlayBook({
    dir: state.dir,
    isOn: playOn,
    sources: {
      readAudit: () => state.auditAll(),
      auditStat: async () => { try { const st = await fsp.stat(state.auditFile); return { size: st.size, ino: st.ino }; } catch { return null; } },
      jobs: playJobs,
      job: playJobFiles,
      settings: () => playNow,
      workflow: () => ({ finishLine: finishLineNow }),
      flow: playLanes,
    },
    onUnlock: (achievement) => { if (playOn()) events.emit('play', null, { achievement }); },
    // A quest done: the page celebrates it (a toast), from the ledger alone.
    onQuest: (quest) => { if (playOn()) events.emit('play', quest.slug ?? null, { quest }); },
    // An L3 review's boss defeated (Full mode celebrates it), once per job.
    onBoss: (boss) => { if (playOn()) events.emit('play', boss.slug ?? null, { boss }); },
    // A job's review round changed: nothing to celebrate, but a page showing its boss fetches again.
    onReview: (review) => { if (playOn()) events.emit('play', review.slug ?? null, { review }); },
  });
  state.on('audit', (e) => { playbook.noteAudit(e); playbook.schedule(); });
  /** An easter egg found (Play on): one audit line the first time, so a rebuilt ledger finds it again. True when it was new. */
  async function recordSecret(id) {
    if (!playOn()) return false;
    if ((await playbook.current())?.secrets?.[id]) return false;
    await state.audit({ action: 'play-secret', id });
    await playbook.refresh();
    return true;
  }

  // The jobs for the timer: the cached full list when it is fresh, else a light read of each job
  // folder (status.json, brief files; no session logs, no git), so the timer stays cheap.
  async function gateJobs() {
    if (cached && Date.now() - cached.at < Math.min(PARK_CHECK_MS, 60_000)) return cached.list;
    const saved = await state.allSessions();
    const list = await loadGateStates({ featuresDir: FEATURES_DIR });
    for (const f of list) { f.closed = saved[f.dir]?.closed ?? null; f.auto = saved[f.dir]?.auto ?? null; noteRaisedVersions(f); }
    return list;
  }
  async function checkParkedGates() {
    const waiting = (await gateJobs()).filter((f) => isParkable(f) && !closedOff(f));
    const gates = waiting.map((f) => gateOf(f, driver.activeRunFor({ featureDir: f.dir })));
    let changed = parking.trim(gates);
    for (const g of parking.due(gates)) {
      if (autoDecides(waiting.find((x) => x.slug === g.slug))) continue; // Auto's decision: not marked, not told
      parking.mark(g);
      changed = true;
      events.emit('gate-stale', g.slug, { job: g.slug, briefNumber: g.briefNumber, waitingSince: g.waitingSince });
      const f = waiting.find((x) => x.slug === g.slug);
      tell({ level: 'needs', title: f?.title ?? g.slug, body: noticeBody({ stage: f?.stage, waitingSince: g.waitingSince, headline: f?.headline, title: f?.title, what: 'Your decision has waited 4 hours.' }), slug: g.slug, key: `parked:${g.slug}` });
    }
    if (changed) {
      await parking.save();
      invalidate();
      broadcast('change', { at: Date.now() });
    }
  }
  // The timer never keeps the process alive.
  async function startGateParking() {
    await parking.load();
    for (const e of await state.auditAll()) noteAnswered(e);
    let checking = false;
    setInterval(() => {
      if (checking) return;
      checking = true;
      checkParkedGates().catch((err) => console.error(err)).finally(() => { checking = false; });
    }, PARK_CHECK_MS).unref();
  }

  // The paths changed on a job's branch (for the rules' level), only for the job page. Cached per
  // job by worktree, base and status.json's updated_at, and at most a minute old, so git runs at most
  // about once a minute per open job, never for the snapshot.
  const DIFF_TTL_MS = 60_000;
  const diffCache = new Map();
  async function changedPathsFor(f) {
    const base = f.baseSha ?? f.baseBranch;
    // A worktree found only through a guessed branch may be another job's: its changes say nothing of this one.
    if (!f.worktree || !base || guessedWorktree(f)) return null;
    const key = `${f.worktree}\n${base}\n${f.updatedAt ?? ''}`;
    const hit = diffCache.get(f.dir);
    if (hit && hit.key === key && Date.now() - hit.at < DIFF_TTL_MS) return hit.paths;
    const paths = await changedPaths(f.worktree, base);
    diffCache.set(f.dir, { key, at: Date.now(), paths });
    return paths;
  }

  // Claude Code terminals open in this job's repository or worktree right now.
  async function terminalsFor(f) {
    const open = DEMO ? [] : await liveTerminals();
    // Never one in a worktree found only through a guessed branch (lib/locate.js jobTerminals).
    return jobTerminals(f, open);
  }

  // Terminal sessions seen through the optional live link that worked on this job.
  async function hookSessionsFor(f) {
    const { enabled, sessions } = await readHookSessions(state.dir);
    return { enabled, sessions: sessions.filter((s) => s.mentions.includes(f.slug)) };
  }

  // Who may reply to this job's Foreman right now.
  async function driveState(f) {
    const run = driver.activeRunFor({ featureDir: f.dir });
    const saved = await state.sessionFor(f.dir);
    const cs = f.conductorSession;
    const sessionId = cs?.sessionId ?? saved?.sessionId ?? null;
    const terminals = await terminalsFor(f);
    const hook = await hookSessionsFor(f);
    const liveHook = hook.sessions.filter((s) => !s.ended).sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)))[0] ?? null;
    // The model the next message goes on. A started job's Foreman model is fixed (spec 1.5): the one
    // its session was started with, whatever its options say now (a retired Fable id moves to the
    // current one). A job with no session yet takes what its options name: Fable when the whole job
    // runs on it, else models.foreman.
    const named = f.options?.all_fable === true ? FABLE : currentModel(f.options?.models?.foreman ?? null);
    const model = sessionId ? currentModel(cs?.model ?? saved?.model ?? null) : MODELS.some((x) => x.id === named) ? named : null;
    // A locked job's session is in its worktree, whatever a log or the records say (and whether Auto is on or off).
    const base = { sessionId, cwd: knownWorkspace(saved?.auto)?.worktree ?? cs?.cwd ?? saved?.cwd ?? f.repoPath ?? null, model, terminals, liveLink: hook.enabled, terminalSession: liveHook };
    if (run) return { ...base, mode: 'running', runId: run.id };
    if (liveHook && (!saved?.takenOverAt || String(liveHook.lastAt) > saved.takenOverAt)) return { ...base, mode: 'terminal', lastTerminalAt: liveHook.lastAt, sessionId: liveHook.sessionId };
    if (!sessionId) return { ...base, mode: terminals.length ? 'terminal-open' : 'none' };
    const takenOverAt = saved?.sessionId === sessionId ? saved.takenOverAt ?? null : null;
    const lastTerminalAt = cs?.lastTerminalAt ?? null;
    if (lastTerminalAt && (!takenOverAt || lastTerminalAt > takenOverAt)) return { ...base, mode: 'terminal', lastTerminalAt };
    return { ...base, mode: 'workshop', takenOverAt };
  }




  /**
   * The runs of this job that the driver holds: in its folder, and started after the folder's last restart that counts
   * (f.restartedAt, the bound the session logs use), so a restarted job lists none of the old job's runs.
   */
  function runsOf(f) {
    const bound = Date.parse(f?.restartedAt ?? '');
    return driver.list().filter((r) => r.featureDir === f.dir && !(Number.isFinite(bound) && Date.parse(r.startedAt) <= bound));
  }
  function runFor(f) {
    return runsOf(f).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] ?? null;
  }

  // When a reply sent from the dashboard ends, the process that ran it (and any workers inside it)
  // has ended too, and so has every run of this Starbase when it stops. Whether a crew row still has
  // a live process behind it is one rule (lib/working.js rowWorking): an active run; never while the
  // job is paused; on a job Starbase ran, not from before its last run ended, nor from before this
  // Starbase started unless another live process holds the job's lock; else while recent or locked.
  function stillRunning(f, a, active) {
    const locked = () => lockView(f.dir) !== null;
    return rowWorking(a, {
      active, paused: jobPaused({ restart: restartPaused.get(f.dir)?.how ?? null, limit: Boolean(limits.pausedJob(f.dir)), locked }), endedAt: runEnds[f.dir]?.at ?? null,
      startedAt: RUNNER_STARTED_AT, locked,
    });
  }
  let runEnds = {};
  // Each job's flow lane (lib/flow.js laneOf) by slug, from the last map refresh: where its PRs are.
  let flowLanes = new Map();
  // PR #2's reviewer by repository, from its profile's routes (lib/review-round.js): { at, release, hotfix }, each the step's
  // reviewer { name, login } or null when the route names nobody else (Orbit's: "you merge it"). The nudges and the PR lines
  // read it (lib/nudges.js pr2Reviewer); never a name written in code. Read again at most once a minute; a change redraws.
  const pr2Routes = new Map();
  const pr2Loading = new Set();
  const reviewerOfStep = (route) => { const r = routeStep(route, 2).reviewer; return r && !r.you ? { name: r.name, login: r.login ?? null } : null; };
  async function loadPr2Route(repo) {
    if (pr2Loading.has(repo)) return;
    pr2Loading.add(repo);
    try {
      const hit = local.registry ? await local.registry.profileFor(repo).catch(() => null) : null;
      const profile = hit?.ok ? hit.profile : null;
      const next = { release: reviewerOfStep(parseRoute(profile?.prRoute)), hotfix: reviewerOfStep(routeForLane(profile, { hotfix: true })) };
      const before = pr2Routes.get(repo);
      pr2Routes.set(repo, { at: Date.now(), ...next });
      if (!before || JSON.stringify([before.release, before.hotfix]) !== JSON.stringify([next.release, next.hotfix])) { invalidate(); broadcast('change', { at: Date.now() }); }
    } finally { pr2Loading.delete(repo); }
  }
  /** The route's PR #2 reviewer for a job's lane, or undefined while its repository's profile has not been read yet. */
  function pr2ReviewerOf(repo, lane) {
    if (typeof repo !== 'string' || !repo) return undefined;
    const known = pr2Routes.get(repo);
    if (!known || Date.now() - known.at > 60_000) loadPr2Route(repo).catch(() => {});
    if (!known) return undefined;
    return lane?.hotfix === true ? known.hotfix : known.release;
  }

  // The job's lock when another live process holds it: { owner, pid, branch, acquiredAt }, else null.
  function lockView(dir) {
    let lock = null;
    try { lock = heldElsewhere(dir); } catch { lock = null; }
    return lock ? { owner: lock.owner, pid: lock.pid, branch: lock.branch, acquiredAt: lock.acquiredAt } : null;
  }

  // A job's review round state (set once review rounds exist, below): its nudges leave out what the round covers.
  let roundStateOf = () => null;
  // The evidence recording's words for a job while Playwright runs it (set once the evidence door exists, below).
  let testingOf = () => null;
  // Whether an Auto job's recording waits its turn (runner/evidence.js; set once the evidence door exists, below).
  let waitingToTestOf = () => false;
  function boardCard(f, run) {
    const ids = STAGES.map((s) => s.id).filter((id) => !f.skipped.includes(id));
    const at = ids.indexOf(f.stage);
    const active = run && ACTIVE_RUN.has(run.status) ? run : null;
    const pendingList = driver.pendingPermissions().filter((p) => p.featureDir === f.dir);
    const running = f.activity.filter((a) => stillRunning(f, a, active));
    // The record says "working" but nobody is: say so honestly instead of showing a busy crew.
    const notRunning = !active && !running.length && f.stageState === 'working';
    const limitPaused = !active && limits.pausedJob(f.dir) ? limits.view().resetsAt : null;
    // A crash's pause gives way once a terminal takes the job's lock; a clean stop's waits for the lock (lib/working.js jobPaused).
    const restart = !active && jobPaused({ restart: restartPaused.get(f.dir)?.how ?? null, locked: () => lockView(f.dir) !== null }) ? restartPaused.get(f.dir) : null;
    const pausedHere = Boolean(limitPaused) || Boolean(restart) || (notRunning && runEnds[f.dir]?.status === 'stopped');
    const nowDoing = running.map((a) => ({
      who: a.who, name: a.name, doing: a.doing, quietMs: a.quiet?.quietMs ?? null,
      since: a.who === 'conductor' ? a.since : a.startedAt ?? a.since, lastAt: a.lastAt,
      // The model's label (Fable 5.2, Opus 5.5…); null when its log doesn't say.
      model: a.model ? modelLabel(a.model) : null,
    }));
    if (active && !nowDoing.length) {
      nowDoing.push({ who: 'conductor', name: 'Foreman', doing: active.lastAction ?? 'Reading your message', since: active.startedAt, model: active.model ? modelLabel(active.model) : null });
    }
    // Marked done or dropped, and nothing has happened since: off the board. A crew member still
    // counted as running brings it back only if its log moved after the mark.
    const workedSinceMark = f.closed && running.some((a) => a.lastAt && a.lastAt > f.closed.at);
    const off = Boolean(f.closed) && !active && !workedSinceMark && !(f.updatedAt && f.updatedAt > f.closed.at);
    // The finish line (lib/finish.js): crossed or not, by what, and where the work has landed.
    // Not a lane the map still has from before the branch was only a guess (ownLane).
    const lane = ownLane(f, flowLanes);
    // An Auto job's finish line is PR #1 open, whatever Settings says (lib/auto.js: ran stays true).
    const finish = finishLineReached({ prs: f.prs, closed: off ? f.closed : null }, lane, f.auto?.ran === true ? 'pr1-open' : finishLineNow);
    return {
      slug: f.slug, title: f.title, kind: f.kind, kindGuessed: f.kindGuessed, project: f.project, route: f.route, skipped: f.skipped,
      stage: f.stage, stageState: active ? 'working' : pausedHere ? 'paused' : notRunning ? 'idle' : f.stageState, paused: pausedHere, waitingFor: pendingList.length ? 'permission' : f.waitingFor,
      waitingSince: pendingList.length ? pendingList[0].createdAt : f.waitingSince,
      needsYou: pendingList.length > 0 || (!active && f.needsYou), working: jobWorking({ active, paused: pausedHere, working: running.length > 0 }), quiet: f.quiet && running.length > 0,
      nowDoing, firstQuestion: f.questions[0]?.text ?? null, questions: f.questions.length,
      unconfirmed: f.decidedOnYourBehalf.filter((d) => !d.confirmed).length,
      headline: f.latestBrief?.headline ?? (f.sources.statusJson ? null : f.currentText) ?? null, nextProposed: f.nextProposed,
      // The screens the wireframer drew (the Preview pane's Screens tab), with their version; null when none.
      wireframes: f.wireframes ?? null,
      // Its last publish to the prototypes site (lib/prototype.js), with the link; null when none.
      prototype: f.prototype ?? null,
      // The review walkthrough built for its branch (lib/docs.js walkthroughInfo): the Preview pane's Walkthrough tab.
      walkthrough: f.walkthrough ?? null,
      // branchGuessed: the branch is only a guess (lib/locate.js): the web shows no branch for it.
      repo: f.repoPath ? { name: path.basename(f.repoPath), branch: f.branch, ...(f.locate?.branchGuessed ? { branchGuessed: true } : {}) } : null,
      cost: { totalUsd: Math.max(f.cost.totalUsd, active?.costUsd ?? 0), source: f.cost.source },
      progress: { done: f.stageState === 'done' ? ids.length : Math.max(0, at), total: ids.length },
      updatedAt: f.updatedAt, sources: f.sources, permissions: pendingList.length, limitPaused, limitAuto: limits.autoResume || isWorking(f.auto),
      // When the job started: the Foreman's first session, else when its folder was made (the 3D
      // floor gives benches out in this order).
      createdAt: f.firstSessionAt ?? f.folderCreatedAt ?? null,
      // Another process working on this job (lib/lock.js heldElsewhere: a terminal, another copy of
      // Starbase), or null.
      lock: lockView(f.dir),
      // Paused by a restart (runner/replay.js): 'clean' carries on by itself, 'crash' waits for Resume.
      ...(restart ? { restartPaused: { how: restart.how, at: restart.at } } : {}),
      // Levels: chosen (options.json), the Foreman's suggestion (status.json), the rules' (description only here).
      level: f.level, suggestedLevel: f.suggestedLevel, levelReason: f.levelReason, rulesLevel: f.rulesLevel,
      // The hotfix lane (lib/lane.js): { why } for a job in it (the "Hotfix" chip), else null.
      hotfix: hotfixView(f.options, f.locate?.branchGuessed ? null : f.branch),
      // A bug job put in the release lane only because its ticket's severity could not be read (lib/lane.js laneUnsure):
      // a small "Lane unsure" where the Hotfix chip goes.
      ...(laneUnsure(f.options?.lane_decided, f.kind) ? { laneUnsure: true } : {}),
      // The decided lane and the branch disagree (lib/flow.js hotfixOf): one line, beside the Hotfix chip.
      ...(lane?.laneConflict ? { laneWarning: lane.laneConflict } : {}),
      // A stack suggested in the first brief (packet K2): the Job page offers "Run as a stack instead".
      stackSuggested: f.stackSuggested ?? null,
      // A gate left waiting past the parking time: still Needs you, with a "parked" chip.
      parked: gateParked(f, active),
      finish,
      // Auto mode (lib/auto.js): on, ran, stopped, deciding, and whether this job's level allows it; its
      // Auto group (none when closed); whether its recording waits its turn behind another's (runner/evidence.js).
      auto: autoCardView(f.auto, { level: f.level, suggestedLevel: f.suggestedLevel, closed: Boolean(f.closed), waitingToTest: f.auto?.on === true && waitingToTestOf(f.slug) }),
      // Its evidence being recorded now, by line ("Recording evidence: line 4 of 19"; runner/evidence.js), else null.
      testing: testingOf(f.slug),
      // The PR hand-offs waiting on someone (lib/nudges.js): the Desk's nudge items.
      nudges: nudgesFor({ stage: f.stage, prs: f.prs, closed: off ? f.closed : null, finish }, lane, { dismissed: f.dismissedNudges, sent: f.sentNudges, inRound: roundStateOf(f.slug) !== null, pr2Reviewer: pr2ReviewerOf(f.repoPath, lane) }),
      // Marked done or dropped: off the board, unless something is going on or the job changed since.
      ...(off
        ? { closed: f.closed, needsYou: false, working: false, quiet: false, nowDoing: [], waitingFor: null, parked: false, stageState: f.closed.as === 'done' ? 'done' : 'idle' }
        : f.closed ? { closedEarlier: f.closed } : {}),
    };
  }

  const projectOf = (dir) => ({ name: path.basename(dir ?? ''), path: dir });
  // Jobs started from the dashboard whose folder the Foreman hasn't created yet.
  function startingCards(list) {
    return driver.list()
      .filter((r) => r.newJob && ACTIVE_RUN.has(r.status) && !list.some((f) => f.dir === r.featureDir))
      .map((r) => {
        const pending = driver.pendingPermissions().filter((p) => p.runId === r.id);
        return {
          slug: r.slug, title: r.title, kind: r.kind === 'bug' ? 'bug' : 'feature', kindGuessed: false,
          project: projectOf(knownWorkspace(sessionsNow[r.featureDir]?.auto)?.repoPath ?? r.cwd), route: null, skipped: [], stage: 'spec',
          stageState: 'working', waitingFor: pending.length ? 'permission' : null, waitingSince: pending[0]?.createdAt ?? null,
          needsYou: pending.length > 0, working: true, quiet: false,
          nowDoing: [{ who: 'conductor', name: 'Foreman', doing: r.lastAction ?? 'Reading your request', since: r.startedAt }],
          firstQuestion: null, questions: 0, unconfirmed: 0, headline: null, nextProposed: null,
          cost: { totalUsd: r.costUsd ?? 0, source: 'claude-code' }, progress: { done: 0, total: 11 }, updatedAt: r.startedAt,
          sources: { workflowStatus: false, statusJson: false }, permissions: pending.length, starting: true,
          level: null, suggestedLevel: null, levelReason: null, rulesLevel: null, parked: false, lock: null,
          auto: autoCardView(sessionsNow[r.featureDir]?.auto ?? null, { level: null, suggestedLevel: null }),
        };
      });
  }

  const idHref = (f) => (id) => `#/job/${encodeURIComponent(f.slug)}/id/${encodeURIComponent(id)}`;

  // Read a file inside a folder, refusing anything that escapes it. noLink: refuse the file itself
  // being a symlink (it could point anywhere), or anything but a plain file.
  async function readInside(dir, rel, { noLink = false } = {}) {
    const root = path.resolve(dir);
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep)) return null;
    if (noLink) {
      const st = await fsp.lstat(file).catch(() => null);
      if (!st?.isFile()) return null;
    }
    try { return await fsp.readFile(file, 'utf8'); } catch { return null; }
  }

  // The spec lives in the repository; its path comes from the job's own records.
  function specFile(f) {
    const p = f.spec?.path;
    if (!p) return null;
    if (path.isAbsolute(p)) return p;
    return f.repoPath ? path.resolve(f.repoPath, p) : null;
  }

  // The spec when the dashboard may show it: a .md inside the job's repository or its own folder
  // (status.json, which names it, is written by the AI; lib/docs.js servableSpec). Else null.
  const shownSpec = (f) => servableSpec(specFile(f), [f.repoPath, f.dir]);

  // One document as its source text (read.doc renders it; the new job page's cache keeps it). Inside
  // the job folder only: no way out, no symlinks, .md and .json only, at most DOC_MAX_BYTES (lib/docs.js).
  // The spec ('spec') only when it is a .md inside the job's repository or folder (shownSpec).
  async function docOf(f, file) {
    let doc;
    let name;
    let specPath = null;
    if (file === 'spec') {
      const p = (specPath = await shownSpec(f));
      name = 'Product spec';
      const st = p ? await fsp.stat(p).catch(() => null) : null;
      if (!st?.isFile()) throw new HttpError(404, 'That file isn’t there (yet).');
      if (st.size > DOC_MAX_BYTES) throw new HttpError(413, `The spec is too big to show here (at most ${Math.round(DOC_MAX_BYTES / 1024)} KB). Open it in your editor instead.`);
      const text = await fsp.readFile(p, 'utf8').catch(() => null);
      if (text === null) throw new HttpError(404, 'That file isn’t there (yet).');
      doc = { text, updatedAt: st.mtime.toISOString(), size: st.size };
    } else {
      try { doc = await readJobDoc(f.dir, file); } catch (err) { throw err instanceof DocError ? new HttpError(err.status, err.message) : err; }
      name = f.artifacts.find((a) => a.file === file)?.name ?? describeDoc(file).name;
    }
    const type = /\.json$/i.test(file) ? 'json' : 'md';
    // Its Key points, when the Foreman wrote them (summaries/, lib/docs.js readSummary): null when none.
    const summary = await readSummary(f.dir, file, file === 'spec' ? f.spec?.version ?? null : docVersion(f.dir, file, f.recordedArtifacts)).catch(() => null);
    return { file, name, type, text: doc.text, updatedAt: doc.updatedAt, size: doc.size, specPath, summary };
  }

  async function jobDocs(f) {
    const docs = [];
    const spec = await shownSpec(f);
    if (spec) { try { docs.push({ name: 'Product spec', file: 'spec', text: await fsp.readFile(spec, 'utf8'), isSpec: true }); } catch { /* not readable */ } }
    for (const a of f.artifacts) {
      const text = await readInside(f.dir, a.file);
      if (text !== null) docs.push({ name: a.name, file: a.file, text });
    }
    return docs;
  }

  // One page of the conversation with the Foreman (see lib/thread.js): the newest items, or the ones
  // just before the item `before`. Only the replies on this page are rendered. Null: `before` unknown.
  // whole: also the whole conversation as built (all, nothing rendered) and each brief's text (texts:
  // file -> text), for the new job page's cache.
  async function threadPage(f, audit, { before = null, whole = false } = {}) {
    const briefs = [];
    const texts = new Map();
    for (const b of f.briefs) {
      const st = await fsp.stat(path.join(f.dir, b.file)).catch(() => null);
      const text = (await readInside(f.dir, b.file)) ?? '';
      if (whole) texts.set(b.file, text);
      const parsed = parseBrief(text);
      // Versions only on the brief status.json names (as first seen); older briefs have none.
      const versions = b.file === f.statusBriefFile ? raisedVersions.get(f.dir, b.file) ?? f.versions : null;
      briefs.push({ number: b.number, stage: b.stage, file: b.file, at: st?.mtime.toISOString() ?? null, headline: parsed.headline, point: parsed.happened[0] ?? parsed.next ?? null, versions });
    }
    // Starbase's own stops and starts name no job folder: read beside the job's lines (lib/thread.js).
    const service = (await state.auditAll()).filter((e) => e.action === 'service-stop' || e.action === 'service-start');
    const all = withRestartNotes(buildThread({ briefs, audit, autoResume: limits.autoResume || isWorking(f.auto), service, featureDir: f.dir }), audit);
    const page = pageThread(all, { before });
    if (!page) return null;
    const items = page.items.map(({ reply, ...it }) => (it.kind === 'reply' ? { ...it, html: renderMarkdown(reply, { idHref: idHref(f) }) } : it));
    return whole ? { items, more: page.more, all, texts } : { items, more: page.more };
  }

  // The job page's overview facts (design 3.1): the ticket with who filed it (Starbase's own record,
  // written at the start) and its description (ticket.md); what we're building (the spec's Key
  // points, else the first brief's); the check lists (acceptance.md). A read that fails gives that
  // part null, so a job from an older Starbase still has a page.
  async function pageFacts(f) {
    const part = (read) => read().catch(() => null);
    const ticket = await part(async () => {
      const t = f.options?.ticket;
      if (!t || typeof t !== 'object' || typeof t.key !== 'string') return null;
      const facts = (await state.sessionFor(f.dir).catch(() => null))?.ticketFacts ?? null;
      const md = await readInside(f.dir, TICKET_FILE, { noLink: true });
      const text = (v) => (typeof v === 'string' ? v : null);
      return {
        key: t.key, title: text(t.title), url: text(t.url),
        filedBy: text(facts?.filedBy), filedAt: text(facts?.filedAt), description: md ? ticketDescription(md) : null,
      };
    });
    const building = await part(async () => {
      const spec = await readSummary(f.dir, 'spec', f.spec?.version ?? null).catch(() => null);
      const first = f.briefs[0]?.file;
      const s = spec ?? (first ? await readSummary(f.dir, first, null).catch(() => null) : null);
      return s ? { from: spec ? 'spec' : 'brief', version: s.version ?? null, outcome: s.outcome, risks: s.risks } : null;
    });
    const check = await part(async () => {
      const text = await readInside(f.dir, 'acceptance.md', { noLink: true });
      const lists = text === null ? null : readAcceptance(text);
      return lists ? { version: docVersion(f.dir, 'acceptance.md', f.recordedArtifacts), ...lists } : null;
    });
    return { ticket, building, check };
  }

  // Each step's time and documents (design 3.2, lib/job-page.js): when it ran by its briefs, from
  // the job's start (its new-job audit line, null when Starbase did not start it), and the Docs
  // list sorted by step. A read that fails gives that part null.
  async function stepFacts(f, audit) {
    const part = (read) => read().catch(() => null);
    const times = await part(async () => stepTimes({
      briefs: f.briefs, startedAt: audit.find((e) => e.action === 'new-job')?.at ?? null, stage: f.stage, kind: f.kind, skipped: f.skipped,
      // Marked done or dropped with nothing since (closedOff): its last step has ended.
      closed: closedOff(f) ? f.closed : null,
    }));
    const docs = await part(async () => {
      const specPath = await shownSpec(f);
      return stepDocs(await listJobDocs(f.dir, { spec: specPath ? { path: specPath, version: f.spec?.version ?? null } : null, recorded: f.recordedArtifacts }), f.kind);
    });
    return { times, docs };
  }

  // The Test step's own facts (design 3.5): the Tester's check counts from test-report.md, with the
  // report's time (null: no report, or no line marked), and the owner's hand test: when Try it's app
  // was last started from the page (Starbase's own record, tryStartedAt; null: not started). The
  // hand test stores no result: his Go or Send back at the Test step is the result. A read that
  // fails gives that part null.
  async function testFacts(f) {
    const part = (read) => read().catch(() => null);
    const checks = await part(async () => {
      const text = await readInside(f.dir, 'test-report.md', { noLink: true });
      const counts = text === null ? null : checkCounts(text);
      if (!counts) return null;
      const at = await fsp.stat(path.join(f.dir, 'test-report.md')).then((st) => st.mtime.toISOString(), () => null);
      return { ...counts, at };
    });
    const handTest = await part(async () => {
      const at = (await state.sessionFor(f.dir))?.tryStartedAt;
      return { startedAt: typeof at === 'string' ? at : null };
    });
    return { checks, handTest };
  }

  // Try it's app started from the page (the try-it command's start) is the hand test starting. The
  // evidence recorder starts the app itself (runner/evidence.js), never through here.
  async function markHandTestStarted(f) {
    try { await state.setSession(f.dir, { tryStartedAt: new Date().toISOString() }); } catch { /* the page shows it as not started */ }
  }

  // whole: also the whole conversation (threadAll) and each brief's text (briefTexts), for the new job page's cache.
  async function jobDetail(f, { whole = false } = {}) {
    const run = runFor(f);
    const latestPath = f.latestBrief?.path ?? f.briefs.at(-1)?.file ?? null;
    let latestBrief = null;
    if (latestPath) {
      const text = await readInside(f.dir, latestPath);
      const st = await fsp.stat(path.join(f.dir, latestPath)).catch(() => null);
      if (text !== null) latestBrief = { number: f.latestBrief?.number ?? f.briefs.at(-1)?.number ?? null, path: latestPath, html: renderMarkdown(text, { idHref: idHref(f) }), text, at: st?.mtime.toISOString() ?? null };
    }
    // The Foreman's last answer to something sent from here, shown when it's newer than the brief.
    // All of the job's audit lines are read, so thread ids don't depend on how far back we looked.
    const audit = await state.auditFor(f.dir, Infinity);
    const lastEnd = [...audit].reverse().find((e) => e.action === 'run-ended' && e.reply);
    const lastReply = lastEnd ? { at: lastEnd.at, status: lastEnd.status, html: renderMarkdown(lastEnd.reply, { idHref: idHref(f) }) } : null;
    const drive = await driveState(f);
    const settings = await state.getSettings();

    // Things worth knowing before you act, found by the dashboard itself.
    const headsUp = [];
    if (!f.repoPath) headsUp.push({ kind: 'repo', text: 'I couldn’t tell which repository this job is in. Pick it below so the Foreman knows where to work.' });
    if (f.locate?.checkoutBranch && f.branch && f.locate.checkoutBranch === f.branch && ['plan', 'implement'].includes(f.stage)) {
      headsUp.push({ kind: 'branch', text: `${f.branch} is checked out in your main folder. The Foreman builds in its own worktree, which needs that branch free: run “git switch main” in your main folder before building starts.` });
    }
    if (drive.mode === 'terminal-open') headsUp.push({ kind: 'terminal', text: `Claude Code is open in this repository in ${drive.terminals.length} terminal${drive.terminals.length === 1 ? '' : 's'}. If one of them is this job’s Foreman, keep talking to it there, or close it (type /exit) before continuing here.` });
    // The lane decided at the start and the branch disagree (lib/flow.js hotfixOf).
    const laneConflict = ownLane(f, flowLanes)?.laneConflict;
    if (laneConflict) headsUp.push({ kind: 'lane', text: laneConflict });
    if (drive.terminalSession?.waitingForPermission) headsUp.push({ kind: 'permission', text: `This job’s Foreman in your terminal is waiting for a permission click: ${drive.terminalSession.waitingMessage}` });

    const latestBriefText = latestBrief?.text ?? null;
    const overview = buildOverview({
      status: f.statusSummary ? { summary: f.statusSummary, nextProposed: f.nextProposed, updatedAt: f.updatedAt } : null,
      briefText: latestBriefText, briefAt: latestBrief?.at, recordText: latestBriefText ? null : f.recordText, recordAt: f.recordAt,
      questions: f.questions, decided: f.decidedOnYourBehalf, headsUp,
    });

    // The rules' level with the branch's changed paths added, once there's a worktree and a base
    // (git runs here only, cached: see changedPathsFor). Without them, the description alone.
    // (null: git couldn't tell, so the description alone; [] is "nothing changed yet".)
    const paths = await changedPathsFor(f);
    const rulesLevel = paths ? { ...suggestLevel({ description: f.description, paths }), fromDiff: true, changedFiles: paths.length } : f.rulesLevel;

    // The gate card: what the Foreman waits for you to decide (null when it isn't waiting).
    let gate = null;
    if (isGateWaiting(f) && !closedOff(f)) {
      const cb = f.currentBrief;
      let headline = cb?.headline ?? null;
      if (!headline && cb?.file) headline = parseBrief(cb.file === latestBrief?.path ? latestBrief.text : (await readInside(f.dir, cb.file)) ?? '').headline ?? null;
      const runActive = Boolean(run && ACTIVE_RUN.has(run.status));
      gate = gateView(
        { ...f, decided: f.decidedOnYourBehalf, waitingSince: f.gateWaitingSince },
        {
          brief: cb ? { ...cb, headline } : null, raisedVersions: f.statusBriefFile ? raisedVersions.get(f.dir, f.statusBriefFile) : null,
          parked: gateParked(f, runActive), runActive, usage: limits.view(),
        },
      );
      // The proof stamp: the commit the test report checked, and whether the branch moved on since.
      const reportText = await readInside(f.dir, 'test-report.md');
      if (reportText) {
        // Not against a branch Starbase only guessed: its head says nothing of this job's commits.
        const where = f.worktree ?? f.repoPath;
        const branch = ownBranch(f);
        const head = where && branch ? await git.headOf(where, branch) : null;
        const reportAt = await fsp.stat(path.join(f.dir, 'test-report.md')).then((st) => st.mtime.toISOString(), () => null);
        gate = { ...gate, proof: proofStamp({ reportText, reportAt, head }) };
      }
    }

    const threadPart = await threadPage(f, audit, { whole });
    const card = boardCard(f, run);
    // What Auto decided that Copy decisions keeps, in its words, oldest first (the gate card lists it): only on a job Auto ran on.
    const autoDecided = f.auto?.ran === true ? autoLines(decisionRows(audit, { briefs: await briefNames(f.dir) })) : null;
    return {
      ...card,
      rulesLevel, gate,
      // The card's Auto, with the tag that started it (or null).
      auto: { ...card.auto, tag: f.auto?.tag ?? null, ...(autoDecided ? { decided: autoDecided } : {}) },
      // Briefs already decided: a deciding gate reply (audit 'send' lines with gateBrief), or a
      // decision from the classic page sent after the current brief was written.
      answeredBriefs: answeredBriefs(audit, f.currentBrief),
      // No worktree found only through a guessed branch (ownWorktree): Mark done never offers to remove it.
      dir: f.dir, repoPath: f.repoPath, branch: f.branch, worktree: ownWorktree(f), baseSha: f.baseSha, prs: f.prs,
      options: f.options, optionsSummary: f.options ? describeOptions(f.options) : null,
      spec: f.spec, specFile: specFile(f), currentText: f.currentText, questionsFull: f.questions, decidedOnYourBehalf: f.decidedOnYourBehalf,
      latestBrief, briefs: f.briefs, approvals: f.approvals, history: f.history, artifacts: f.artifacts, recordedArtifacts: f.recordedArtifacts,
      costDetail: { ...f.cost, whatIf: whatIfConductor(f.cost.agents) },
      activity: f.activity.map((a) => (a.state === 'running' && !stillRunning(f, a, run && ACTIVE_RUN.has(run.status) ? run : null) ? { ...a, state: 'stopped' } : a)),
      drive, run, runs: runsOf(f), overview, thread: threadPart.items, threadMore: threadPart.more, locate: f.locate,
      page: {
        ...(await pageFacts(f)),
        ...(await stepFacts(f, audit)),
        ...(await testFacts(f)),
        plan: await planFacts(f),
        review: await reviewFacts(f),
        prs: prRows(f.prs, ownLane(f, flowLanes)),
      },
      // policy: the setting in force for this job; policyOverride: the job's own (null: it follows yours).
      // While Auto is on, 'auto' (lib/state.js policyFor), the job's own setting kept as it was.
      policy: await state.policyFor(f.dir), policyOverride: settings.jobPolicy?.[f.dir] ?? null, globalPolicy: settings.policy, autoMode: settings.autoMode,
      permissionsPending: driver.pendingPermissions().filter((p) => p.featureDir === f.dir),
      lastReply, audit: audit.slice(-50), warnings: f.warnings,
      statusForCompose: statusForCompose(f),
      // A gate reply waiting for the usage limit to reset ({ kind, gateBrief, at }), or null.
      heldReply: limits.heldFor(f.dir),
      // The message waiting for the Foreman ({ text, at, why }), or null (lib/queued.js, the job page's R8).
      waiting: waitingMessages.view(f.dir),
      // runLines: each reply's start and end from the whole audit, for Details (lib/work-rows.js) to tell which reply a crew row was part of.
      ...(whole ? { threadAll: threadPart.all, briefTexts: threadPart.texts, runLines: runLines(audit) } : {}),
    };
  }

  // What composeReply needs from the job's records (the page composes with the same).
  function statusForCompose(f) {
    return { questions: f.questions, decidedOnYourBehalf: f.decidedOnYourBehalf, nextProposed: f.nextProposed, spec: f.spec, artifacts: f.recordedArtifacts, brief: f.latestBrief };
  }


  function limitMessage() {
    const v = limits.view();
    const when = v.resetsAt ? new Date(v.resetsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : null;
    return `Claude’s ${v.label ?? 'usage limit'} is reached${when ? ` (${v.resetKnown ? 'it resets' : 'trying again'} around ${when})` : ''}. Paused jobs carry on by themselves then. If you know it’s lifted (for example you turned on extra usage), use “Carry on now” at the top of the page.`;
  }



  // ---------- Sending to a job's Foreman (…/send and …/gate) ----------

  /**
   * The checks before anything goes to a job's Foreman, then what starting the reply needs: the
   * model, where it runs, which session, and the exact text (a job with no Foreman session yet gets
   * one that picks it up from its files). Each refusal is a 409 the page explains.
   * holding: the reply waits for the usage limit to reset (…/gate startAfterReset), so the limit
   * doesn't refuse it.
   */
  function sendPlan(f, drive, body, text, { holding = false } = {}) {
    if (restarting.has(f.dir)) throw new HttpError(409, BEING_RESTARTED);
    if (drive.mode === 'running') throw new HttpError(409, 'The Foreman is still working on your last message. Wait for it, or pause it first.');
    if (closing.has(f.dir)) throw new HttpError(409, 'This job is being marked done right now. Wait a moment.');
    if (!holding && limits.isLimited() && body.despiteLimit !== true) throw new HttpError(409, limitMessage(), { code: 'limited' });
    if (drive.mode === 'terminal') throw new HttpError(409, 'This job’s Foreman was last used in your terminal.', { code: 'terminal', lastTerminalAt: drive.lastTerminalAt });
    if (drive.mode === 'terminal-open' && body.confirmNoTerminal !== true) throw new HttpError(409, 'Claude Code is open in this repository in a terminal. Make sure none of those windows is this job’s Foreman, then confirm.', { code: 'terminal-open', terminals: drive.terminals.length });
    // The Foreman's model is fixed once the job has started (spec 1.5): a model in the request is
    // ignored. Only a job with no Foreman session yet may still be given one.
    const asked = drive.sessionId ? null : body.model;
    const model = MODELS.some((x) => x.id === currentModel(asked)) ? currentModel(asked) : currentModel(drive.model) ?? OPUS;
    const cwd = drive.cwd ?? f.repoPath;
    if (!cwd) throw new HttpError(400, 'I don’t know which repository this job belongs to.');
    const fresh = drive.mode === 'none' || drive.mode === 'terminal-open';
    return {
      featureDir: f.dir, slug: f.slug, title: f.title, cwd, model,
      sessionId: fresh ? null : drive.sessionId,
      text: fresh ? `${conductorFor(f.kind)} ${f.slug} Private folder: ${f.dir}\n\n${text}` : text,
    };
  }

  /**
   * Start the reply sendPlan prepared. gateBrief: the brief a gate card's reply answers (audited).
   * by: 'auto' only from Auto's own code (gateDecision's third argument), never from a request.
   */
  async function startSend(f, out, { kind, gateBrief = null, by = 'you', keepLimit = false }) {
    const additionalDirectories = await readDirsFor(f);
    const go = () => {
      // A start that failed may have just been taken back (takeBackStart): no session is started in a folder that is gone.
      if (!fs.existsSync(f.dir)) throw new HttpError(409, 'This job’s folder is gone. Nothing was sent.');
      return driver.start({ ...out, kind, gateBrief, by, additionalDirectories });
    };
    let run;
    if (by === 'auto') {
      await testHooks?.atAutoDoor?.({ kind: 'gate', slug: f.slug }); // tests only: the person's click lands here
      // Auto's reply: the last check and the start under the job's Auto lock (the switch, close and restart write under it).
      run = await autoLocked(f.dir, async () => { await autoMaySend(f.dir); return go(); });
    } else {
      run = await go();
    }
    if (by !== 'auto' && !keepLimit) await limits.forget(f.dir); // you've picked it up yourself (not Starbase's own tell)
    await reopenIfClosed(f);
    invalidate();
    return run;
  }

  // ---------- The message waiting for the Foreman (lib/queued.js, the job page's R8) ----------

  /** The job's waiting message changed: its payload is built again (v moves) and the website's copy is sent again. */
  function waitingMoved(slug) {
    invalidate();
    events.emit('change', slug, { at: Date.now() });
  }
  /** A refusal at send time, in its own plain words (the payload's waiting.why). */
  const whyNot = (err) => String(err?.message ?? err).split('\n')[0].slice(0, 600);
  const flushing = new Set(); // job folders whose waiting message is being sent now
  const flushAgain = new Map(); // ... and asked for again meanwhile (a reply ended during the look): dir -> asked
  /** After a plain stop (Pause, Take over, a stop before Done): kept until his Send. Plain words, shown in its place. */
  const KEPT_STOPPED = 'Kept: you stopped the reply. Press Send to send it.';
  /** The reply ended at a go-ahead, a question or a card: the page moves the words into the box (M4). */
  const ASKED_FIRST = 'The Foreman is asking you something first.';
  /** Run ids stopped by Stop it and send now: their stopped end sends the waiting message. */
  const sendAfterStop = new Set();

  /**
   * The job's waiting message goes now, once, unless something stops it: the same checks as a message from
   * the box (sendPlan: a restart or close under way, the usage limit, the terminal) and the job's lock. A
   * refusal keeps it, with why. A reply that is going (another start came first) keeps it for that reply's
   * end; so does a reply the last clean stop paused, which carries on first. One kept after a plain stop
   * (held) or moved to the box (toBox) waits for him. When the Foreman is asking him something (a go-ahead,
   * a question), it does not go: its words go to the box (toBox) unless he asked for it (asked: his Send,
   * Stop it and send now).
   */
  async function flushWaiting(dir, { asked = false } = {}) {
    if (stopping) return; // Starbase is stopping: it waits for the next start
    if (flushing.has(dir)) { flushAgain.set(dir, asked || flushAgain.get(dir) === true); return; }
    if (!waitingMessages.get(dir)) return;
    flushing.add(dir);
    let slug = null;
    try {
      const w = waitingMessages.get(dir);
      const f = (await features()).find((x) => x.dir === dir) ?? null;
      if (!w || !f) return;
      slug = f.slug;
      if (!asked && (w.held || w.toBox)) return;
      const drive = await driveState(f);
      if (drive.mode === 'running' || restartPaused.get(dir)?.how === 'clean') return;
      if (!asked && f.needsYou === true && !f.closed) {
        await waitingMessages.refuse(dir, ASKED_FIRST, { toBox: true });
        waitingMoved(slug);
        return;
      }
      let out;
      try {
        if (f.closed) throw new Error('This job is marked done. Nothing was sent.');
        out = sendPlan(f, drive, { confirmNoTerminal: w.confirmNoTerminal }, w.text);
        let held = null;
        try { held = heldElsewhere(dir); } catch { held = null; }
        if (held) throw new JobLocked(held);
      } catch (err) {
        if (w.why !== whyNot(err)) { await waitingMessages.refuse(dir, whyNot(err)); waitingMoved(slug); }
        return;
      }
      // Kept by a plain stop (or marked for the box) while this look was under way: it stays.
      // So does everything once Starbase is stopping (the next start sends it).
      const still = waitingMessages.get(dir);
      if (stopping || !still || (!asked && (still.held || still.toBox))) return;
      // Replaced, or added to (keepUnread), while this look was under way: what waits now is what goes.
      if (still.text !== w.text) {
        try {
          out = sendPlan(f, drive, { confirmNoTerminal: still.confirmNoTerminal }, still.text);
        } catch (err) {
          await waitingMessages.refuse(dir, whyNot(err));
          waitingMoved(slug);
          return;
        }
      }
      const taken = await waitingMessages.take(dir);
      if (!taken) return;
      waitingMoved(slug);
      try {
        await startSend(f, out, { kind: 'message' });
      } catch (err) {
        // Not started: back as it was (a reply that started first: it goes when that one ends).
        await waitingMessages.putBack(dir, taken, err instanceof Busy ? null : whyNot(err));
        waitingMoved(slug);
        return;
      }
      await markActed(f.dir); // his message
      await clearTooBig(f.dir);
    } catch (err) {
      console.error(`waiting message (${slug ?? dir}):`, err?.message ?? err);
    } finally {
      flushing.delete(dir);
      if (flushAgain.has(dir)) {
        const again = flushAgain.get(dir);
        flushAgain.delete(dir);
        flushWaiting(dir, { asked: again }).catch(() => {});
      }
    }
  }
  /** Every job's waiting message, one job after another (at the start, after the usage limit lifts, after a restart's carry-on). */
  async function flushAllWaiting() {
    for (const dir of waitingMessages.dirs()) await flushWaiting(dir);
  }
  /** A plain stop ended the reply: the waiting message is kept until his Send (I1). */
  async function keepAfterStop(dir) {
    const w = waitingMessages.get(dir);
    if (!w || w.held) return; // a look under way checks again before it sends
    await waitingMessages.refuse(dir, KEPT_STOPPED, { held: true });
    waitingMoved(w.slug);
  }

  async function reopenIfClosed(f) {
    if (!f.closed) return;
    await state.setSession(f.dir, { closed: null });
    await state.audit({ action: 'reopen', featureDir: f.dir, slug: f.slug, how: 'message' });
  }


  // A gate reply for a brief the Foreman has moved on from: 409 stale-brief, nothing is sent.
  function staleBriefCheck(f, briefNumber) {
    const now = f.currentBrief?.number;
    if (briefNumber && now && now !== briefNumber) {
      throw new HttpError(409, `The Foreman has moved on to brief ${now} since this card was shown. Nothing was sent; decide on the new brief.`, { code: 'stale-brief', briefNumber: now });
    }
  }

  // The gate as the job page shows it (gateView), enough to tell whether it is stale; null when the Foreman isn't waiting.
  function gateNow(f) {
    if (!isGateWaiting(f) || closedOff(f)) return null;
    return gateView({ ...f, decided: f.decidedOnYourBehalf, waitingSince: f.gateWaitingSince }, { raisedVersions: f.statusBriefFile ? raisedVersions.get(f.dir, f.statusBriefFile) : null });
  }

  // The status fields composeReply reads, without the ones the job's records leave empty (null).
  const present = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));

  const OPTION_KEYS = ['schema_version', 'level', 'flow', 'skip', 'provided', 'reviewers', 'review_rounds', 'manual_test', 'fable_checks', 'models', 'notes', 'all_fable', 'effort', 'lane', 'lane_decided'];
  /**
   * The job's options after the gate card's chips (the workflow's job-options.md, "Option lines from
   * the gate card"): skip adds the stage to `skip`, ask Fable adds the point to `fable_checks`, a
   * level change is optionsAtLevel (the new level's skip, reviewers and Fable defaults; the job's own
   * provided documents, notes and fix rounds; manual test and models only where they were the job's
   * own choice), then the other chips apply on top. Lighter, heavier and "I'll do it" are for the
   * next step only: their line in the reply is the instruction, options.json doesn't change. Null: no change.
   */
  function chipOptions(current, chips) {
    const patching = chips.filter((c) => ['skip', 'fable', 'level'].includes(c.kind));
    if (!patching.length) return null;
    const before = current ?? defaultsFor('auto');
    let o = Object.fromEntries(OPTION_KEYS.filter((k) => k in before).map((k) => [k, structuredClone(before[k])]));
    const lv = patching.find((c) => c.kind === 'level');
    if (lv) o = levelOptions(before, lv.level);
    for (const c of patching) {
      if (c.kind === 'skip' && !o.skip.includes(c.stage)) o.skip = SKIPPABLE.map((s) => s.id).filter((s) => s === c.stage || o.skip.includes(s));
      if (c.kind === 'fable' && !o.fable_checks.includes(c.point)) o.fable_checks = FABLE_POINTS.map((p) => p.id).filter((p) => p === c.point || o.fable_checks.includes(p));
    }
    return o;
  }

  // optionsAtLevel, with its refusals as a 400.
  function levelOptions(current, level) {
    try { return optionsAtLevel(current, level); } catch (err) { throw new HttpError(400, err.message); }
  }

  async function saveChipOptions(f, options) {
    if (!options) return;
    const written = await writeJobOptions(f, options, { title: f.options?.title ?? f.title, repo: f.options?.repo, kind: f.options?.kind, from_session: f.options?.from_session });
    await state.audit({ action: 'options', featureDir: f.dir, slug: f.slug, options: written.options, via: 'gate', was: f.options?.level ?? null });
    invalidate();
    auto.pass(); // a level chip may have changed the level: Auto's pass looks again (an Auto job stays in Auto at every level)
  }


  // ---------- A job's notes (notes.md in its private folder) ----------

  const notesFile = (f) => path.join(f.dir, 'notes.md');

  // No notes yet: empty. A notes.md that is a symlink (or not a plain file) isn't followed: 404.
  async function readNotes(f) {
    const st = await fsp.lstat(notesFile(f)).catch(() => null);
    if (st && !st.isFile()) throw new HttpError(404, 'This job’s notes.md isn’t a plain file, so it isn’t shown.');
    const text = st ? await readInside(f.dir, 'notes.md', { noLink: true }) : null;
    return { text: text ?? '', updatedAt: text === null ? null : st.mtime.toISOString() };
  }

  /** Replace notes.md, atomically (a new temp file renamed over it), only inside the job's own folder. */
  async function writeNotes(f, text) {
    if (!isInside(f.dir, FEATURES_DIR) || path.resolve(f.dir) === FEATURES_DIR) throw new HttpError(400, `This job’s folder isn’t where ${PRODUCT} keeps jobs.`);
    const tmp = path.join(f.dir, `.notes.md.${crypto.randomBytes(6).toString('hex')}.tmp`);
    await fsp.writeFile(tmp, text, { flag: 'wx', mode: 0o600 });
    try { await fsp.rename(tmp, notesFile(f)); } catch (err) { await fsp.rm(tmp, { force: true }); throw err; }
  }

  function slugify(s) {
    const full = String(s).toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
    // At most 48 characters, cut at the last hyphen at or under 48 so no word is cut (Nov 18: "-priority-mediu").
    const at = full.length > 48 ? full.slice(0, 49).lastIndexOf('-') : -1;
    return (full.length <= 48 ? full : at > 0 ? full.slice(0, at) : full.slice(0, 48)).replace(/-$/, '') || 'job';
  }

  // restartOf: the folder of the job a restart is starting again (its folder already moved aside). Its
  // own runs, still held by the driver, don't take its name: the new job keeps it, and so its branch.
  // Slugs a start has picked and not yet finished with (HANDLERS.start frees its own): two starts at once, say the person's
  // Start and Auto start on one ticket, never get the same folder, so one's Auto record can't land on the other's job.
  // reserve: false (the New job form's name command) only says which slug a start would get now, and holds nothing.
  const startingSlugs = new Set();
  async function uniqueSlug(base, { restartOf = null, reserve = true } = {}) {
    const taken = new Set([...(await features()).map((f) => f.slug), ...driver.list().filter((r) => !(restartOf && r.featureDir === restartOf)).map((r) => r.slug), ...startingSlugs]);
    let slug = base;
    for (let i = 2; taken.has(slug) || fs.existsSync(path.join(FEATURES_DIR, slug)); i++) slug = `${base}-${i}`;
    if (reserve) startingSlugs.add(slug);
    return slug;
  }
  // The New job form's previews (HANDLERS.name) asking the model right now, and how many may.
  const PREVIEWS_ASKING = 2;
  let previewsAsking = 0;
  // Tickets whose start is in flight, key → how many (HANDLERS.start holds and lets go of its own). A ticket's job has no
  // folder until its name is known (up to five seconds), so meanwhile Auto's starter counts it as having a job and a
  // second Start of it, his or Auto's, is refused. A count, so one start's letting go never frees another's.
  const startingTickets = new Map();
  const holdTicket = (key) => { startingTickets.set(key, (startingTickets.get(key) ?? 0) + 1); };
  // The tickets seen with a job since Starbase started (each Auto start pass adds what it sees, each start its own): a
  // ticket that had a job is never Auto's, though its folder is away for a moment (a restart archives it) or the job list is old.
  const hadTickets = new Set();
  const letGoTicket = (key) => {
    const left = (startingTickets.get(key) ?? 1) - 1;
    if (left > 0) startingTickets.set(key, left); else startingTickets.delete(key);
  };

  // The demo's pretend jobs never reach the real site: it publishes only through a skills folder of
  // its own that holds a script, which is the tests' stand-in.
  const demoOff = () => DEMO && (SKILLS_DIR === path.join(CLAUDE_DIR, 'skills') || !fs.existsSync(publishScript(SKILLS_DIR)));
  const prototypesFor = async () => (demoOff() ? { prototypes: null, prototypesWhy: DEMO_OFF } : prototypesSetup(CLAUDE_DIR));
  const publishing = new Set();

  async function meta({ token = TOKEN, wireframesOrigin = null } = {}) {
    return {
      token, stages: STAGES, agents: AGENTS, prices: { asOf: PRICES_AS_OF, models: PRICES },
      featuresDir: FEATURES_DIR, crewModels: await crewModels(), demo: DEMO, models: MODELS, readDirs: await readDirs(),
      // How notifications reach macOS here (null: they can't, or the demo, which sends only the test).
      notifyMethod: DEMO ? null : await notifier.method(),
      // Where a job's screens page is served from (its own origin): the Screens tab frames <origin>/job/<slug>/wireframes.
      // null when that server couldn't listen (screensDown): the tab then shows nothing and says so.
      wireframesOrigin,
      // Whether this laptop can publish to the prototypes site, and why not (never the token).
      ...(await prototypesFor()),
      settings: await allSettings(), liveLink: { enabled: (await readHookSessions(state.dir)).enabled, script: HOOK_SCRIPT, command: nodeCommand(HOOK_SCRIPT) },
      // The finish line's choices (lib/finish.js), with their words, for Settings → Workflow.
      finishLines: FINISH_LINES.map((id) => ({ id, ...FINISH_LINE_INFO[id] })),
      jobOptions: { flows: Object.entries(FLOWS).map(([id, f]) => ({ id, label: f.label, note: f.note, model: f.model, defaults: defaultsFor(id) })), skippable: SKIPPABLE, providable: PROVIDABLE, reviewers: REVIEWERS, fablePoints: FABLE_POINTS,
        // The options editor's model choices: the Foreman's (FOREMAN_MODEL_IDS) and the crew's (MODEL_IDS), with names.
        models: { foreman: FOREMAN_MODEL_IDS, crew: MODEL_IDS, choices: MODEL_CHOICES }, notesMax: NOTES_MAX },
      // L0–L3 with their one-line "what runs" hints, for the level picker.
      levels: levelsForClient(),
      // The installed skill's job-options.md: has it the Levels table? (lib/skill-check.js)
      skill: await checkSkill(),
    };
  }

  // Every job's card, most urgent first (jobs being started from here come first).
  async function boardCards(list) {
    // A step the person wrote to while it waited is theirs at once (lib/auto.js wroteWhileWaiting), before Auto's pass writes the
    // stop: auto.yours. Only a card with Auto on, not stopped and a gate waiting reads the job's audit lines, one job after
    // another, so the shared audit file is parsed once (state.auditAll keeps the parse) however many such jobs there are.
    const yours = new Set();
    for (const f of list) {
      if (!autoDecides(f) || !isGateWaiting(f) || closedOff(f)) continue;
      if (wroteWhileWaiting(await state.auditFor(f.dir, Infinity).catch(() => []), { briefAt: f.currentBrief?.at, since: f.auto.since })) yours.add(f.dir);
    }
    const withYours = (c, mine) => ({ ...c, auto: { ...c.auto, yours: mine } });
    const cards = [...startingCards(list).map((c) => withYours(c, false)), ...list.map((f) => withYours(boardCard(f, runFor(f)), yours.has(f.dir)))];
    const rank = (c) => (c.needsYou ? 0 : c.working || c.stageState === 'working' ? 1 : c.stageState === 'done' ? 3 : 2);
    cards.sort((a, b) => rank(a) - rank(b) || (a.needsYou ? String(a.waitingSince ?? '').localeCompare(String(b.waitingSince ?? '')) : 0));
    // Each card's lane on Jobs and the reason in words (lib/snapshot.js laneFor, packet M).
    const pending = driver.pendingPermissions();
    // Never the lane of a branch only guessed (ownLane); a job just starting has no record yet.
    const bySlug = new Map(list.map((f) => [f.slug, f]));
    return cards.map((c) => {
      const waits = { pending: pending.filter((p) => p.slug === c.slug), handled: (id) => auto.handlingCard(id), recordingFirst: auto.waitsForRecording(bySlug.get(c.slug)?.dir), checksFirst: ({ checks: 'running', 'checks-queued': 'queued' })[auto.waitsFor(bySlug.get(c.slug)?.dir)] ?? false };
      // autoHas: what waits here is Auto's to answer, so nothing counts it as waiting for the person (lib/snapshot.js).
      return { ...c, ...(autoHas(c, waits) ? { autoHas: true } : {}), ...laneFor(c, { lane: ownLane(bySlug.get(c.slug) ?? c, flowLanes), ...waits }) };
    });
  }
  // The waiting cards with Auto's mark on those it is answering, by their job's card (as boardCards made them).
  function markedPermissions(cards) {
    const bySlug = new Map(cards.map((c) => [c.slug, c]));
    return driver.pendingPermissions().map((p) => {
      const a = bySlug.get(p.slug)?.auto;
      return a?.on === true && !a.stopped && a.yours !== true && auto.handlingCard(p.id) ? { ...p, autoHas: true } : p;
    });
  }


  let changeTimer = null;
  function notifyChange() {
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => { invalidate(); broadcast('change', { at: Date.now() }); events.emit('change', null, { at: Date.now() }); flowJobsChanged(); checkWaiting().catch(() => {}); checkLevels(); auto.pass(); }, 700);
  }
  driver.on('run', (run) => { invalidate(); broadcast('run', run); events.emit('run', run.slug, run); });
  // Nudges on their way to the Foreman (run id -> the job's folder and the nudge id; the nudge route).
  // A nudge reply that ends in error never delivered its sentence, so the id leaves sentNudges and
  // the nudge comes back on the Desk.
  const nudgeRuns = new Map();
  async function unsendNudge(featureDir, id) {
    const saved = await state.sessionFor(featureDir);
    const sent = Array.isArray(saved?.sentNudges) ? saved.sentNudges : [];
    if (!sent.includes(id)) return;
    await state.setSession(featureDir, { sentNudges: sent.filter((x) => x !== id) });
    invalidate();
    broadcast('change', { at: Date.now() }); events.emit('change', null, { at: Date.now() });
  }
  /** How a reply ended ('done', 'error', 'stopped', …), or null while it runs or isn't known. */
  function runEnded(runId) {
    const r = driver.list().find((x) => x.id === runId);
    return r && !ACTIVE_RUN.has(r.status) ? r.status : null;
  }
  /**
   * A nudge's sentence to the job's Foreman, exactly as a message from the box goes (sendPlan, startSend),
   * remembered as sent once the reply has started (see the nudge command), audited. by: 'starbase' when
   * Starbase tells the Foreman itself (a merge by hand, lib/pr-lines.js mergedToTell), else his yes.
   */
  async function sendNudge(f, id, text, body = {}, { by = null } = {}) {
    const drive = await driveState(f);
    const out = sendPlan(f, drive, body, text);
    const run = await startSend(f, out, { kind: 'nudge', keepLimit: by === 'starbase' });
    const tracked = { featureDir: f.dir, nudge: id, failed: runEnded(run.id) === 'error' };
    nudgeRuns.set(run.id, tracked);
    const saved = await state.sessionFor(f.dir);
    const sent = Array.isArray(saved?.sentNudges) ? saved.sentNudges : [];
    await state.setSession(f.dir, { sentNudges: [...new Set([...sent, id])] });
    invalidate();
    // The reply already ended in error (a spawn failure, before or while it was tracked): not sent after all.
    if (tracked.failed || runEnded(run.id) === 'error') { tracked.failed = true; await unsendNudge(f.dir, id); }
    await state.audit({ action: 'nudge', featureDir: f.dir, slug: f.slug, nudge: id, text, runId: run.id, ...(by ? { by } : {}) });
    return { run, tracked };
  }
  driver.on('run', (run) => {
    const tracked = run.kind === 'nudge' ? nudgeRuns.get(run.id) : null;
    if (!tracked || ACTIVE_RUN.has(run.status)) return;
    nudgeRuns.delete(run.id);
    if (run.status !== 'error') return;
    tracked.failed = true;
    unsendNudge(tracked.featureDir, tracked.nudge).catch((err) => console.error('nudge:', err));
  });


  // ---------- The flow map (Home): where each job's work is on its way to main (lib/flow.js) ----------

  // Open jobs, and jobs closed in the last 30 days (their work may still be on its way to main).
  const FLOW_CLOSED_DAYS = 30;
  // Tests only: STARBASE_FLOW_QUIET=1 stops the map's minute recount and the recount after a change, so
  // the map recounts only at the start, on POST /api/flow/refresh and when a job's branch is set (repo).
  const FLOW_QUIET = env.STARBASE_FLOW_QUIET === '1';
  const flow = new FlowWatch({
    ...(FLOW_QUIET ? { localEveryMs: null } : {}),
    jobsFor: async () => (await featuresShared())
      .filter((f) => !f.closed || Date.now() - Date.parse(f.closed.at ?? 0) < FLOW_CLOSED_DAYS * 86400000)
      // A branch Starbase only guessed (lib/locate.js) may be another job's: no lane, so no finish, notices, nudges,
      // PR feedback or review round from that branch's pull requests until it is confirmed (your choice) or recorded.
      .filter((f) => !f.locate?.branchGuessed)
      // auto: the job is or was in Auto (only the demo's pretend map reads it: demo/fake-flow.js).
      // lane: the lane decided at the start (lib/lane.js), which the flow lane follows over the branch's first word.
      .map((f) => ({ slug: f.slug, title: f.title, branch: f.branch, worktree: f.worktree, repoPath: f.repoPath, stage: f.stage ?? null, closed: f.closed ?? null, auto: f.auto?.on === true || f.auto?.ran === true, lane: laneDecidedOf(f.options?.lane_decided)?.lane ?? null })),
    gather: DEMO ? (await import('../demo/fake-flow.js')).fakeFlow : gatherRepo,
  });
  // Live only (not kept for replay): a page that reconnects fetches the map again. The lanes are kept
  // for each card's `finish`; when one moved, the cards' groups may have, so the pages fetch again.
  flow.on('flow', (view) => {
    const lanes = new Map(view.repos.flatMap((r) => r.lanes.map((l) => [l.slug, l])));
    // Each repository's PR #2 reviewer, read ahead of the cards that need it (pr2ReviewerOf).
    for (const r of view.repos) if (typeof r.repo === 'string') pr2ReviewerOf(r.repo, null);
    // Moved: a lane's place or one of its PRs' state or review (a merge on an org branch that
    // already existed doesn't move the lane, but it changes the job's nudges).
    const mark = (l) => l && JSON.stringify([l.position, l.pr1?.state, l.pr2?.state, l.pr2?.review]);
    const movedSlugs = [...[...lanes].filter(([slug, l]) => mark(flowLanes.get(slug)) !== mark(l)).map(([slug]) => slug), ...[...flowLanes.keys()].filter((slug) => !lanes.has(slug))];
    const moved = movedSlugs.length > 0;
    flowLanes = lanes;
    if (moved) { invalidate(); broadcast('change', { at: Date.now() }); events.emit('change', null, { at: Date.now() }); }
    // The new job page: each job whose lane moved is a change to that job (lib/job-payload-cache.js).
    for (const slug of movedSlugs) jobPages.touch(slug);
    events.emit('flow', null, view, { replay: false });
    if (!view.refreshing) flowNotices(view).catch((err) => console.error('flow notices:', err));
  });
  flow.on('problem', (err) => console.error('flow:', err));

  // ---------- PR feedback (lib/pr-feedback.js): failed checks and review comments back to the Foreman ----------
  // After each network refresh of the flow map (no polling of its own), each open job's open PRs are
  // read with the read-only gh helpers (lib/git.js prChecks, prComments, failedLog); each failed
  // check or comment not seen before parks one Needs you card (lib/driver.js parkFeedbackCard), and
  // a card a restart left waiting comes back. The first look at a PR seeds: the comments already on
  // it are marked seen without a card (audit line pr-feedback-seeded, with the count). Your answer
  // goes through the allow and deny commands; the driver resumes the job's session (feedbackSession
  // below) and reports each outcome, which is written here: the audit lines pr-feedback-found, -sent, -left, -queued and -not-sent, and the
  // item's state in the job's pr-feedback.json. Nothing is ever written to GitHub.
  // STARBASE_GH names the gh executable (tests use a fake one); the demo reads no GitHub without it.
  const feedbackGh = env.STARBASE_GH ? git.ghRunner(env.STARBASE_GH) : DEMO ? null : git.ghRunner();
  let feedbackFetchedAt = null;
  let feedbackPass = Promise.resolve();
  let feedbackLogin; // the GitHub login gh is signed in as, asked once
  driver.feedbackSession = async (dir) => {
    const f = (await features()).find((x) => x.dir === dir);
    if (!f) return { refused: 'This job’s folder is gone.' };
    if (f.closed || closing.has(dir)) return { refused: 'This job is marked done.' };
    if (limits.isLimited()) return { refused: limitMessage() };
    const drive = await driveState(f);
    if (drive.mode === 'terminal') return { refused: 'This job’s Foreman was last used in your terminal. Take the job over here first, or pass it on from the terminal.' };
    if (!drive.sessionId || drive.mode === 'none' || drive.mode === 'terminal-open') return { refused: 'This job has no Foreman session here to carry on yet. Send the Foreman a message first.' };
    return { sessionId: drive.sessionId, slug: f.slug, title: f.title, cwd: drive.cwd ?? f.repoPath, model: drive.model ?? OPUS, additionalDirectories: await readDirsFor(f) };
  };
  const feedbackQueued = (dir, key) => (driver.feedbackQueue.get(dir) ?? []).some((q) => q.card.item.key === key);
  async function feedbackForPr(f, job, pr, repo, me) {
    const record = await readFeedback(f.dir);
    const where = { featureDir: f.dir, slug: f.slug, title: f.title };
    for (const [key, rec] of Object.entries(record.items)) {
      if (!['waiting', 'queued'].includes(rec?.state) || rec.item?.pr?.number !== pr.number) continue;
      if (!driver.feedbackCardFor(f.dir, key) && !feedbackQueued(f.dir, key)) driver.parkFeedbackCard(where, rec.item);
    }
    let checks = null;
    let comments = null; // null: unread (a first look then waits for one that reads them)
    try { checks = await git.prChecks(repo, pr.number, { gh: feedbackGh }); } catch (err) { console.error(`pr feedback (${f.slug}, checks):`, err.message); }
    try { comments = await git.prComments(repo, pr.number, { gh: feedbackGh }); } catch (err) { console.error(`pr feedback (${f.slug}, comments):`, err.message); }
    // The first look at a PR seeds: the comments already on it get no card (lib/pr-feedback.js lookAt).
    const { items, seeded } = await lookAt({ featureDir: f.dir, job, pr: { ...pr, headSha: checks?.head ?? null }, checks: checks?.checks ?? [], comments, me });
    if (seeded !== null) await state.audit({ action: 'pr-feedback-seeded', featureDir: f.dir, slug: f.slug, pr: pr.number, prLabel: pr.label, count: seeded });
    for (const item of items) {
      if (item.kind === 'check') {
        item.log = null;
        if (item.runId) { try { item.log = await git.failedLog(repo, item.runId, { gh: feedbackGh }); } catch (err) { console.error(`pr feedback (${f.slug}, log):`, err.message); } }
      }
      await noteFeedback(f.dir, item.key, { state: 'waiting', item });
      await state.audit({ action: 'pr-feedback-found', featureDir: f.dir, slug: f.slug, ...itemSummary(item) });
      driver.parkFeedbackCard(where, item);
    }
  }
  async function prFeedbackFor(view) {
    const jobs = await featuresShared();
    // A job marked done takes its cards with it.
    for (const c of [...driver.feedbackCards.values()]) if (jobs.find((j) => j.dir === c.featureDir)?.closed) driver.dropFeedbackCard(c.id, 'closed');
    for (const r of view.repos) {
      const repo = r.org?.slug ?? r.fork?.slug ?? null;
      if (!r.prsKnown || !repo) continue;
      if (feedbackLogin === undefined) feedbackLogin = await git.ghLogin({ gh: feedbackGh });
      const me = [r.fork?.slug?.split('/')[0], feedbackLogin].filter(Boolean);
      const twoStep = Boolean(r.org && r.fork);
      for (const l of r.lanes) {
        const f = jobs.find((j) => j.slug === l.slug);
        if (!f || f.closed) continue;
        const job = { slug: f.slug, branch: l.branch ?? f.branch ?? null, closed: f.closed ?? null };
        for (const [which, p] of [['pr1', l.pr1], ['pr2', l.pr2]]) {
          if (!p || !['open', 'draft'].includes(p.state)) continue;
          const label = twoStep ? (which === 'pr1' ? 'PR #1' : 'PR #2') : `PR #${p.number}`;
          try { await feedbackForPr(f, job, { number: p.number, label, head: p.head, url: p.url ?? null }, repo, me); } catch (err) { console.error(`pr feedback (${f.slug}):`, err.message); }
        }
      }
    }
  }
  flow.on('flow', (view) => {
    if (!feedbackGh || view.refreshing || !view.fetchedAt || view.fetchedAt === feedbackFetchedAt) return;
    feedbackFetchedAt = view.fetchedAt;
    feedbackPass = feedbackPass.then(() => prFeedbackFor(view)).catch((err) => console.error('pr feedback:', err.message));
  });
  driver.on('pr-feedback', (e) => {
    (async () => {
      await noteFeedback(e.featureDir, e.item.key, { state: e.outcome });
      const line = { featureDir: e.featureDir, slug: e.slug, ...itemSummary(e.item) };
      if (e.outcome === 'sent') await state.audit({ action: 'pr-feedback-sent', ...line, runId: e.runId, sessionId: e.sessionId });
      else if (e.outcome === 'left') await state.audit({ action: 'pr-feedback-left', ...line, note: e.note ?? undefined });
      else if (e.outcome === 'queued') await state.audit({ action: 'pr-feedback-queued', ...line });
      else if (e.outcome === 'waiting') await state.audit({ action: 'pr-feedback-not-sent', ...line, reason: e.reason ?? undefined });
      invalidate();
    })().catch((err) => console.error('pr feedback:', err.message));
  });

  // ---------- Review rounds (packet Q, lib/review-round.js; every GitHub write in lib/gh-write.js) ----------
  // One reviewer's "Request changes" (or two comments or more close together) is one round, with
  // the failed checks on the same commit: one card (lib/driver.js parkRoundCard), Fix with the
  // Foreman on one yes (the job's session, kind 'review-round'), Send back on one go, then the PR's
  // own states up to the merge. It reads GitHub after each network refresh of the flow map, before
  // N's look at the same PRs (prependListener), so a round's items are marked in pr-feedback.json
  // before N would card them one by one. The panel's routes: site/routes-review.js.
  // The writer (lib/gh-write.js): the same gh, every call with your yes; the demo and tests push
  // only to local folders, and the demo writes nothing without STARBASE_GH's fake.
  const ghWrites = feedbackGh ? createGhWrite({ gh: env.STARBASE_GH ? git.ghRunner(env.STARBASE_GH, { timeout: 60000 }) : git.ghRunner('gh', { timeout: 60000 }), audit: (line) => state.audit(line), lockFor: (dir) => heldElsewhere(dir), localOnly: DEMO }) : null;
  let roundsFetchedAt = null;
  const reviewRounds = createReviewRounds({
    gh: feedbackGh, driver, write: ghWrites,
    // A worktree Starbase made for a locked job holds the job's own hooks: a push from it runs none (a record not whole counts).
    noHooks: async (dir) => saysLocked((await state.sessionFor(dir))?.auto),
    // A branch Starbase only guessed (lib/locate.js): no round, every action refused in `guess`'s words, and no worktree to push from.
    jobs: async () => (await featuresShared()).map((f) => ({ dir: f.dir, slug: f.slug, title: f.title, branch: f.branch ?? null, worktree: ownWorktree(f), repoPath: f.repoPath ?? null, closed: f.closed ?? null, ticket: slugTicketKey(f.slug) ?? null, guess: f.locate?.branchGuessed ? guessWords(f) : null })),
    profileFor: async (repo) => { const hit = await local.registry?.profileFor(repo).catch(() => null); return hit?.ok ? hit.profile : null; },
    // Settings → Workflow's "Who reviews and merges each pull request": every registered repository's route.
    routes: async () => {
      const out = [];
      for (const r of (await local.registry?.listRepos().catch(() => [])) ?? []) {
        if (!r.ok) continue;
        const hit = await local.registry.profileFor(r.path).catch(() => null);
        if (hit?.ok) out.push({ name: hit.profile.name ?? r.name, prRoute: hit.profile.prRoute ?? null, hotfixRoute: hit.profile.hotfixRoute ?? null });
      }
      return out;
    },
    audit: (line) => state.audit(line),
    emit: (slug, view) => events.emit('pr', slug, view, { replay: false }),
    changed: () => { invalidate(); notifyChange(); },
    lockFor: (dir) => heldElsewhere(dir),
    readStatus: async (dir) => { try { const sj = parseStatusJson(await fsp.readFile(path.join(dir, 'status.json'), 'utf8')); return sj?.ok ? sj : null; } catch { return null; } },
    login: () => git.ghLogin({ gh: feedbackGh }),
    git: gitRead,
    failedLog: (repo, runId) => git.failedLog(repo, runId, { gh: feedbackGh }),
    settings: async () => (await state.getSettings()).review ?? {},
    saveSettings: async (review) => { await state.setSettings({ review }); githubEveryMs = (review.githubEveryMin ?? 1) * 60000; flow.reschedule(); settingsChanged(); },
    refresh: () => flow.refresh({ network: true }),
    problem: (err) => console.error('review rounds:', err.message),
  });
  driver.roundAnswer = (a) => reviewRounds.answerCard(a);
  if (testHooks && typeof testHooks === 'object') testHooks.reviewRounds = reviewRounds; // tests only, as the driver above
  roundStateOf = (slug) => reviewRounds.stateOf(slug);
  // While a job waits on a reviewer, its checks or the follow-up PR #1, GitHub is read every minute
  // (Settings → Workflow: 1, 5, 10 or 30) instead of every ten (lib/flow.js everyMs).
  let githubEveryMs = 60000;
  state.getSettings().then((s) => { githubEveryMs = (s.review?.githubEveryMin ?? 1) * 60000; }).catch(() => {});
  flow.isWaiting = () => reviewRounds.isWaiting();
  flow.waitingEveryMs = () => githubEveryMs;
  flow.prependListener('flow', (view) => {
    if (!feedbackGh || view.refreshing || !view.fetchedAt || view.fetchedAt === roundsFetchedAt) return;
    roundsFetchedAt = view.fetchedAt;
    feedbackPass = feedbackPass.then(() => reviewRounds.pass(view)).then(() => flow.reschedule()).catch((err) => console.error('review rounds:', err.message));
  });
  // The Foreman's progress (status.json) and its replies starting and ending move the panel.
  driver.on('run', (run) => { if (run.kind === 'review-round' || reviewRounds.facts.has(run.slug)) reviewRounds.refreshJob(run.slug).catch(() => {}); });
  const roundsTimer = setInterval(() => {
    if (!reviewRounds.isFixing()) return;
    for (const slug of reviewRounds.facts.keys()) reviewRounds.refreshJob(slug).catch(() => {});
  }, 5000);
  roundsTimer.unref?.();
  driver.on('review-round-message', (e) => {
    const line = { featureDir: e.featureDir, slug: e.slug, key: e.key ?? undefined };
    if (e.outcome === 'sent') state.audit({ action: 'review-round-message', ...line, outcome: 'sent', runId: e.runId, sessionId: e.sessionId }).catch(() => {});
    else if (e.outcome === 'not-sent') state.audit({ action: 'review-round-message', ...line, outcome: 'not-sent', reason: e.reason ?? undefined }).catch(() => {});
    reviewRounds.refreshJob(e.slug).catch(() => {});
  });

  // ---------- PR comments on the new job page (lib/pr-comments.js; the job page rebuild, Task 21, R3) ----------
  // After each network refresh of the flow map, after the review rounds' and pr-feedback's looks (the same chain),
  // the open PRs of each job the new page has open or cached are read (read-only gh, and git cat-file for the code
  // lines a comment sits on); the page's rebuild then makes the rows. Never on a page request.
  const prComments = createPrComments({
    gh: feedbackGh, git, read: gitRead, jobs: async () => featuresShared(), wanted: (slug) => jobPages.has(slug),
    codeDir: (f) => ownCodeDir(f), touch: (slug) => jobPages.touch(slug), rounds: (dir) => readRounds(dir),
    problem: (err) => console.error('pr comments:', err.message),
  });
  if (testHooks && typeof testHooks === 'object') testHooks.prComments = prComments; // tests only
  let commentsFetchedAt = null;
  flow.on('flow', (view) => {
    if (!feedbackGh || view.refreshing || !view.fetchedAt || view.fetchedAt === commentsFetchedAt) return;
    commentsFetchedAt = view.fetchedAt;
    feedbackPass = feedbackPass.then(() => prComments.pass(view)).catch((err) => console.error('pr comments:', err.message));
  });

  // ---------- Notifications outside the browser (lib/notify.js) ----------

  const notifier = new Notifier({ dir: state.dir, settings: async () => (await state.getSettings()).notify, baseUrl: `http://${HOST}:${PORT}`, demo: DEMO });
  const stageOfSlug = (slug) => knownStage.get(slug) ?? null;
  async function tell(n) {
    try { events.emit('notification', n.slug ?? null, await notifier.notify(n)); } catch (err) { console.error('notify:', err); }
  }
  // A job that has just started waiting for you (a go-ahead, a question, a reply). Permissions are
  // told as they arrive (below). What was already waiting when the dashboard started never tells.
  let waitingBefore = null;
  let checking = null;
  let checkAgain = false;
  // One check at a time; a request during one runs once after it (so a job is never told twice).
  function checkWaiting() {
    if (checking) { checkAgain = true; return checking; }
    checking = checkWaitingNow().catch(() => {}).finally(() => {
      checking = null;
      if (checkAgain) { checkAgain = false; checkWaiting(); }
    });
    return checking;
  }
  // "Choose the level for me" (Settings → Workflow; lib/auto-level.js). Off: nothing here runs.
  // On, for each open job: with no level yet and the Foreman's first suggestion in, pick the level
  // (or, when the rules say to ask you, say why once in the conversation and leave the level card);
  // with a level, check the branch's real diff after each change and raise the level when a rule or
  // the L0 limits say so. Never lowers a level. The diff is the branch's own, from where
  // it left the org's main (levelBaseOf). Each automatic change is an 'auto-level' audit line
  // (shown in the conversation and the Decisions tab). One pass at a time, like checkWaiting.
  let levelling = null;
  let levelAgain = false;
  const levelDiffSeen = new Map(); // job folder → the worktree, base (the one used) and head last checked
  function checkLevels() {
    if (levelling) { levelAgain = true; return levelling; }
    levelling = checkLevelsNow().catch(() => {}).finally(() => {
      levelling = null;
      if (levelAgain) { levelAgain = false; checkLevels(); }
    });
    return levelling;
  }
  async function setLevelAutomatically(f, level, record) {
    const options = levelOptions(f.options, level);
    await writeJobOptions(f, options, { title: f.options?.title, repo: f.options?.repo, kind: f.options?.kind, from_session: f.options?.from_session });
    await state.audit({ action: 'auto-level', featureDir: f.dir, slug: f.slug, level, was: f.level ?? null, ...record });
    invalidate();
    auto.pass(); // the level changed: Auto's pass looks again (an Auto job stays in Auto at every level)
  }
  // Where a job's branch left the org's main (the org remote's own ref, never a branch or tag of that name), for the diff
  // its level is judged on: a branch that starts at a newer main than the base its job recorded would else be judged on
  // main's commits too, and a job can't hide its own by recording a late base. The recorded base is used when git has no such
  // ref or can't say, and for a stack's section, which is judged from its parent's branch. Few git calls: where a worktree's
  // refs are is asked once, the org's main once a pass for each repository (`mains`), and the merge base only when the
  // branch or that main has moved.
  const levelRefsDirs = new Map(); // worktree → where git keeps its refs (shared by a repository's worktrees)
  const levelBases = new Map(); // job folder → { from, sha }: the last merge base asked for, and from which worktree, head and main
  async function levelBaseOf(f, head, recorded, mains) {
    const refsDir = levelRefsDirs.get(f.worktree) ?? await git.commonDirOf(f.worktree);
    if (!refsDir) return recorded;
    levelRefsDirs.set(f.worktree, refsDir);
    if (!mains.has(refsDir)) mains.set(refsDir, await orgMainOf(f.worktree, refsDir));
    const main = mains.get(refsDir);
    if (!main) return recorded;
    const from = `${f.worktree}\n${head}\n${main}`;
    const known = levelBases.get(f.dir);
    if (known?.from === from) return known.sha;
    const sha = (await sectionOwnership(f.dir)) ? null : await git.mergeBase(f.worktree, head, main);
    if (sha) levelBases.set(f.dir, { from, sha });
    return sha ?? recorded;
  }
  /** The commit the org remote's main names in a worktree's repository: the profile's org remote, else a usual name for one; null when there is none. */
  async function orgMainOf(worktree, refsDir) {
    const hit = local.registry ? await local.registry.profileFor(path.dirname(refsDir)).catch(() => null) : null;
    const org = stackRules(hit?.ok ? hit.profile : null).org;
    for (const remote of org ? [org] : ORG_REMOTES) {
      const sha = await git.headOf(worktree, `refs/remotes/${remote}/main`);
      if (sha) return sha;
    }
    return null;
  }
  async function checkLevelsNow() {
    if (!(await state.getSettings()).workflow.autoLevel) return;
    const mains = new Map(); // where a repository's refs are → its org main's commit, read once a pass
    for (const f of await featuresShared()) {
      if (closedOff(f)) continue;
      if (f.level === null || f.level === undefined) {
        if (f.suggestedLevel === null || f.suggestedLevel === undefined) continue;
        const c = chooseLevel({ description: f.description, predictedPaths: f.predictedPaths, foreman: f.suggestedLevel });
        if (!c.ask) { await setLevelAutomatically(f, c.level, { how: 'chose', note: c.note, rules: c.rules, foreman: c.foreman }); continue; }
        // Asks you: said once per suggestion, then the level card waits for you.
        const said = (await state.auditFor(f.dir, 400)).some((e) => e.action === 'auto-level-ask' && e.foreman === f.suggestedLevel);
        if (!said) await state.audit({ action: 'auto-level-ask', featureDir: f.dir, slug: f.slug, foreman: f.suggestedLevel, rules: c.rules, reason: c.ask });
        continue;
      }
      const recorded = f.baseSha ?? f.baseBranch;
      // Not a worktree found only through a guessed branch (lib/locate.js): it may be another job's.
      if (!f.worktree || !recorded || guessedWorktree(f)) continue;
      const head = await git.headOf(f.worktree, 'HEAD');
      if (!head) continue;
      const base = await levelBaseOf(f, head, recorded, mains);
      const key = `${f.worktree}\n${base}\n${head}`;
      if (levelDiffSeen.get(f.dir) === key) continue;
      levelDiffSeen.set(f.dir, key);
      // You changed an automatic level yourself (the options editor or a gate card's level chip): your choice stands; no more
      // automatic raises here. The one rule Auto's pass uses too (lib/auto-level.js ownLevelStands), on all of the job's lines.
      if (ownLevelStands(await state.auditFor(f.dir, Infinity))) continue;
      const diff = await diffSummary(f.worktree, base);
      // The files only: the description was weighed when the level was chosen.
      const r = checkDiff({ level: f.level, diff });
      if (r.raiseTo !== null) await setLevelAutomatically(f, r.raiseTo, { how: 'diff', reasons: r.reasons, head });
    }
  }

  async function checkWaitingNow() {
    const cards = await boardCards(await featuresShared());
    // A job Auto is handling (on, not stopped) is not waiting for you: Auto answers its gate.
    const now = new Map(cards.filter((c) => c.needsYou && c.waitingFor !== 'permission' && !autoDecides(c)).map((c) => [c.slug, c]));
    if (waitingBefore) {
      for (const [slug, c] of now) {
        if (waitingBefore.has(slug) || autoStopping.has(slug)) continue;
        const what = c.waitingFor === 'answers' ? 'The Foreman asked you something.' : c.waitingFor === 'approval' ? 'The Foreman is waiting for your go-ahead.' : 'The Foreman is waiting for your reply.';
        tell({ level: 'needs', title: c.title, body: noticeBody({ stage: c.stage, waitingSince: c.waitingSince, headline: c.headline, title: c.title, what }), slug, key: `wait:${slug}` });
      }
    }
    waitingBefore = new Set(now.keys());
  }
  // ---------- Auto's pass (runner/auto.js) ----------
  // Answers the gate of each job in Auto the way a click does (gateDecision with by: 'auto'), or stops
  // and says why. Called next to checkWaiting: from the change timer and when a reply ends.

  // The Approver's sessions: a fixed empty working folder, the same Claude Code executable as the Foreman's.
  const approverEmptyDir = path.join(state.dir, 'approver-empty');
  const askForAuto = config.askApprover ?? (async (task, { roots, job }) => {
    await fsp.mkdir(approverEmptyDir, { recursive: true });
    const options = { ...approverOptions({ featureDir: job.dir, worktrees: job.worktrees, specDirs: job.specDirs, emptyDir: approverEmptyDir, kind: task.kind, safer: Boolean(task.safer) }), ...(claudePath ? { pathToClaudeCodeExecutable: claudePath } : {}) };
    return askApproverLib(task, { query: approverQuery, options, roots });
  });

  // A ticket's job's short name (lib/branch-name.js suggestName): one ask on the Approver's path (its query, the same
  // Claude Code, its empty working folder, its cut-down environment) with no tools at all. The demo asks no model;
  // a test hands in config.askNamer({ ticket, description, avoid }) instead.
  const askNamer = config.askNamer ?? (DEMO ? null : async ({ ticket, description, avoid }) => {
    await fsp.mkdir(approverEmptyDir, { recursive: true });
    const options = { cwd: approverEmptyDir, env: approverEnv(), ...(claudePath ? { pathToClaudeCodeExecutable: claudePath } : {}) };
    return suggestName({ ticket, description, avoid, query: approverQuery, options });
  });
  /**
   * The model's name for a ticket's job, or null. Never more than five seconds, never a throw, and code checks the
   * answer again (validName, not one of `avoid`), whoever the namer is.
   */
  async function modelName({ ticket, description = null, avoid = [] }) {
    if (!askNamer) return null;
    let timer;
    try {
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), NAME_TIMEOUT_MS); });
      const asked = Promise.resolve().then(() => askNamer({ ticket, description, avoid }));
      asked.catch(() => {});
      const name = await Promise.race([asked, late]);
      return validName(name) && !avoid.map(ownName).includes(name) ? name : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The name a restarted job was given: the `name` of the old job's last name line (whatever its `by`; every line in the
   * file, since the restart's boundary is already written), else read back from its slug (a job from before names were
   * recorded, or its last line holds no name), else null (today's short title). A recorded name counts only when it is one:
   * words of a-z and 0-9 joined by single hyphens, at most 60 characters (an old short title can be more than five words,
   * so not ownName).
   */
  async function keptName(oldDir, ticket, profile) {
    const recorded = (await state.auditAll().catch(() => [])).filter((e) => e?.featureDir === oldDir && e.action === 'name').at(-1)?.name;
    const isName = typeof recorded === 'string' && recorded.length <= 60 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(recorded);
    return isName ? recorded : slugName(path.basename(oldDir), ticket, profile);
  }

  /** Change a job's Auto record under the Auto lock (fn(prev) returns the next record, or null for no change); options.json follows. */
  function updateAuto(dir, fn) {
    return autoLocked(dir, async () => {
      const prev = (await state.sessionFor(dir))?.auto ?? null;
      // A restart has switched Auto off and is archiving this job's record: nothing writes it until the restart ends.
      if (autoArchiving.has(dir)) return prev;
      const next = fn(prev);
      if (!next) return prev;
      await state.setSession(dir, { auto: next });
      try { await writeAutoOption(dir, autoOption(next, (await readOptions(dir))?.level ?? null)); } catch (err) { console.warn(`Auto: options.json for ${path.basename(dir)} not put in line now: ${err.message}`); }
      invalidate();
      return next;
    });
  }

  /**
   * He acted on a job after PR #1 (design section 1): a message to the Foreman, Go, Send back, a nudge's yes, or a ship
   * step (a review round's action, a PR feedback card's answer). A record Auto finished and he has not acted on since gets
   * acted (now), under the Auto lock, so the job leaves Ready for you to try (lib/auto.js autoGroup). Starbase's own sends,
   * Auto's and Try it never call this. What he did has already happened by then, so a failed write is only logged.
   */
  async function markActed(dir) {
    if (!dir) return;
    try {
      await updateAuto(dir, (prev) => (prev?.finished && !prev.acted ? { ...prev, acted: new Date().toISOString() } : null));
    } catch (err) { console.warn(`Auto: ${path.basename(dir)} not marked as acted on: ${err.message}`); }
  }
  /**
   * His own send to a job (a message of any kind, Run as a stack instead among them, Go, Send back, stop), never Starbase's
   * own nor Auto's: a job set aside as too big for Auto is no longer marked (Auto queue, Task 12), so it moves to Yours.
   * Auto stays off. What he sent has already gone by then, so a failed write is only logged.
   */
  async function clearTooBig(dir) {
    if (!dir) return;
    try {
      // asOne: once he has acted on a set-aside job, it is never set aside again (switched back on, it runs as one job).
      await updateAuto(dir, (prev) => (prev?.tooBig ? { ...prev, tooBig: null, asOne: true } : null));
    } catch (err) { console.warn(`Auto: ${path.basename(dir)} still marked as too big for Auto: ${err.message}`); }
  }
  /** The job folder of a PR feedback card or a review round card (a ship step he answers), else null. */
  const shipCardDir = (requestId) => (driver.feedbackCards?.get(requestId) ?? driver.roundCards?.get(requestId))?.featureDir ?? null;

  /**
   * Switch a job's Auto off for a reason of Starbase's own (a restart, closing the job): one `off` line that carries the
   * Approver's money not yet on a line, under the job's Auto lock, and options.json without Auto. Resolves whether Auto was on.
   * Nothing is written for a job that never had Auto on and owes nothing.
   */
  async function autoOff(f, via) {
    let wasOn = false;
    await autoLocked(f.dir, async () => {
      const prev = (await state.sessionFor(f.dir))?.auto ?? null;
      wasOn = prev?.on === true;
      const owed = prev?.spent > 0 ? prev.spent : 0;
      if (!wasOn && !owed) return;
      if (via === 'restart') autoArchiving.add(f.dir);
      const next = { ...autoRecord(prev, { on: false, by: 'you' }), spent: 0 };
      await state.setSession(f.dir, { auto: next });
      await auditAuto({ action: 'auto', what: 'off', by: 'you', via, featureDir: f.dir, slug: f.slug, stage: f.stage ?? null, asked: '', chose: '', why: '', ...(owed ? { costUsd: owed } : {}) });
      try { await writeAutoOption(f.dir, autoOption(next, f.level ?? null)); } catch { /* the next pass puts options.json in line */ }
    });
    if (wasOn) { invalidate(); await driver.applyModes(); runAutoStart(); }
    return wasOn;
  }

  // ---------- A clean worktree when the lock drops (lib/auto-unlock.js) ----------
  // A locked job stays locked after its Auto ends (finished at PR #1, switched off, set aside, closed, restarted) until
  // Starbase has swapped its worktree for a fresh one on its branch (lib/auto.js lockedNow, needsUnlock): what locked code
  // left there (a gitignored hook, node_modules, a half-done rebase, a HEAD that names main) never runs unlocked. The swap runs
  // under the job's Auto lock with no reply running, and no reply starts while it runs (workspacePlace). Done: the record gets
  // cleaned (when) and leftovers (where the old folder went). Failed: cleanFailed { at, why }, the job stays locked, and the
  // owner is told once; switching Auto on and off again tries again. A job that was never locked is never touched.
  const unlocking = new Set();
  const UNLOCK_FAILED = 'Starbase could not clean this job\'s folder after Auto, so it stays locked:';
  /** Swaps one job's worktree if it needs it. { ok: true } when done or not needed, { later: true } while something runs in it, { ok: false, why } when it failed (marked and told). */
  async function unlockJob(dir) {
    if (unlocking.has(dir)) return { later: true };
    unlocking.add(dir);
    try {
      return await autoLocked(dir, async () => {
        const rec = (await state.sessionFor(dir))?.auto ?? null;
        if (!needsUnlock(rec)) return { ok: true };
        // A reply whose place was asked for before `unlocking` was set is listed within this turn: wait it out, then look.
        await new Promise((r) => setImmediate(r));
        const slug = path.basename(dir);
        if (driver.activeRunFor({ featureDir: dir }) || local.busy(slug) || local_.evidence.holdsApp(slug)) return { later: true };
        const at = new Date().toISOString();
        try {
          const w = workspaceOf(rec);
          await local.stopServerAndWait(slug).catch(() => {}); // Try it's app runs from that folder
          // What the lock left running is ended first (best effort, lib/auto-unlock.js endLeftovers): it could still write here.
          let leftovers = { ended: [], left: [] };
          if (process.platform === 'darwin') {
            try { leftovers = await (config.endLeftovers ?? endLeftovers)({ worktree: w.worktree, temp: makeLockTemp({ featureDir: dir }) }); } catch (err) { leftovers = { ended: [], left: [], problem: err.message }; }
          }
          const out = await freshWorktree({ workspace: w, stateDir: state.dir, slug, now: new Date(at) });
          if (out.ignoredTracked?.length) {
            // Swapped, but the branch itself holds files git is told to ignore: they could run on the person's computer.
            const names = out.ignoredTracked.slice(0, 5).join(', ');
            await state.setSession(dir, { auto: { ...rec, leftovers: out.aside, ...(out.gitDir ? { gitDir: out.gitDir } : {}) } });
            throw new Error(`its branch holds files that git is told to ignore (${names}${out.ignoredTracked.length > 5 ? ', …' : ''}), and they could run on your computer.`);
          }
          await state.setSession(dir, { auto: { ...rec, cleaned: at, leftovers: out.aside, ...(out.gitDir ? { gitDir: out.gitDir } : {}), cleanFailed: null } });
          await state.audit({ action: 'auto-unlocked', featureDir: dir, slug, leftovers: out.aside, tip: out.tip, ended: leftovers.ended.map((p) => ({ pid: p.pid, command: p.command, killed: p.killed })), left: leftovers.left, ...(leftovers.problem ? { endProblem: leftovers.problem } : {}) });
          autoGitCache.delete(`worktrees\u0000${path.dirname(w.gitCommonDir)}`);
          return { ok: true };
        } catch (err) {
          const why = String(err?.message ?? err).replace(/\s+/g, ' ').trim().slice(0, 400) || 'no reason given.';
          await state.setSession(dir, { auto: { ...((await state.sessionFor(dir))?.auto ?? rec), cleanFailed: { at, why } } });
          await state.audit({ action: 'auto-unlock-failed', featureDir: dir, slug, why });
          tell({ level: 'needs', title: knownTitle.get(dir) ?? slug, body: `${UNLOCK_FAILED} ${why}`, slug, key: `auto-unlock-failed:${slug}:${at}` });
          return { ok: false, why };
        }
      });
    } finally {
      unlocking.delete(dir);
      invalidate();
    }
  }
  let unlockRun = null;
  /** Every job that needs its swap gets it, one after another; one pass at a time. Called with Auto's pass. */
  function unlockPass() {
    unlockRun ??= (async () => {
      try {
        for (const [dir, saved] of Object.entries(await state.allSessions())) {
          if (!needsUnlock(saved?.auto) || restarting.has(dir) || closing.has(dir)) continue;
          await unlockJob(dir).catch((err) => console.error(`unlock (${path.basename(dir)}):`, err.message));
        }
      } finally { unlockRun = null; }
    })();
    return unlockRun;
  }

  // The Mac is kept awake while any open job's Auto is working (lib/awake.js): looked at by each pass, so at least
  // once a minute, and let go at the stop. Not in the demo (its jobs do no work) unless a test hands one in.
  const awake = config.awake && typeof config.awake === 'object' ? config.awake : DEMO || config.awake === false ? null : new Awake();
  function keepAwake(list) {
    if (!stopping) awake?.set(autoPlaces(list).working > 0);
  }

  /** What the pass needs to know about each job in Auto, read fresh from the job's records. */
  async function autoJobs(only = null) {
    const jobs = [];
    // One job asked for again (the pass looks again after the Approver has answered): read fresh.
    if (only) invalidate();
    const list = await features();
    keepAwake(list);
    if (stopping) return []; // Starbase is stopping: its replies end now for that alone, and the next start looks again
    for (const f of list) {
      if (f.auto?.on !== true || (only && f.dir !== only)) continue;
      const { worktrees, specDirs } = await jobContext({ featureDir: f.dir, cwd: f.repoPath });
      const g = gateNow(f);
      const cb = f.currentBrief;
      let locked = null;
      try { locked = heldElsewhere(f.dir); } catch { locked = null; }
      // All of the job's lines: a long reply after the person's own answer must not push it out of view.
      const lines = await state.auditFor(f.dir, Infinity);
      const p = restartPaused.get(f.dir);
      const cut = p?.how === 'crash' ? { runId: p.runId, clean: p.clean === true } : null;
      jobs.push({
        dir: f.dir, slug: f.slug, title: f.title, auto: f.auto, level: Number.isInteger(f.level) ? f.level : null, suggestedLevel: Number.isInteger(f.suggestedLevel) ? f.suggestedLevel : null,
        needsYou: f.needsYou === true,
        // The first brief thinks the ticket is big enough for a stack (status.json stack_suggested): Auto sets the job aside.
        stackSuggested: f.stackSuggested ?? null,
        stage: f.stage ?? null, stageState: f.stageState ?? null, ticketKey: f.options?.ticket?.key ?? null,
        statusCard: driver.pendingPermissions().some((p) => p.featureDir === f.dir && p.statusCard === true),
        // PR #1 open by status.json or by the flow map: the same sources the ordinary Done notice reads (flowNotices).
        // With a branch Starbase only guessed (lib/locate.js), the map's lane may be another job's: status.json alone (ownLane).
        prOpen: finishLineReached({ prs: f.prs, closed: null }, ownLane(f, flowLanes), 'pr1-open').reached,
        gate: g ? { ...g, briefNumber: cb?.number ?? null, headline: cb?.headline ?? null } : null,
        answered: answeredBriefs(lines, cb),
        // Why a blocked Foreman is blocked, in its words (status.json next_proposed, which its rules say holds the reason then).
        blockedOn: f.stageState === 'blocked' ? f.nextProposed ?? null : null,
        briefPath: cb?.file ? path.join(f.dir, cb.file) : null,
        // When the current brief was raised (its file's time): a message of the person's after it makes the step theirs.
        briefAt: cb?.at ?? null,
        artifacts: (f.recordedArtifacts ?? []).map((a) => a?.path).filter((x) => typeof x === 'string' && x),
        made: (f.recordedArtifacts ?? []).map((a) => [a?.name ?? '', a?.path ?? null]),
        running: Boolean(driver.activeRunFor({ featureDir: f.dir })), locked: Boolean(locked), restarting: restarting.has(f.dir),
        // The usage limit: in force (for Auto, also the wait after one of its jobs hit it again, the switch off), or this job still waits to be carried on after it (not one whose held reply waits for his click).
        paused: limits.holds() || limits.entriesFor(f.dir).some((j) => !j.send),
        // His message waiting for the Foreman that can't go now (kept after a stop, held back): his, as a message he wrote.
        waitingHeld: Boolean(waitingMessages.get(f.dir)?.why && !waitingMessages.get(f.dir)?.toBox),
        // A reply cut off by a crash, or by a restart that could not carry it on: Auto resumes it, once for each cut-off (its run's id).
        cutOff: cut !== null, cutOffId: cut ? p.runId ?? p.at : null, resuming: p?.how === 'clean',
        // Paused or stopped by him (or his reply held for the limit): Auto sends it nothing of its own accord.
        pausedByYou: pausedByYou(lines, { cutOff: cut }) || Boolean(limits.heldFor(f.dir)),
        worktrees, specDirs,
      });
    }
    return jobs;
  }

  // The stop notification (Needs you) and the set-aside one (Too big for Auto) replace "waiting for your go-ahead": that job is already told.
  // Jobs whose stop or set-aside Auto is writing now: checkWaiting does not tell them "waiting" in that window (Auto's notice does).
  const autoStopping = new Set();
  const autoNotify = (n) => {
    if (n.slug && /^auto-(stop|too-big):/.test(String(n.key ?? ''))) waitingBefore?.add(n.slug);
    return tell(n);
  };

  // Every Auto line goes through here: the audit line, then auto-log.md written again from the job's lines
  // (a failed file write is logged and never fails the decision), and, when the line carries the
  // Approver's cost, one line in the usage log (worker approver). A job with no Auto lines has no file.
  // The writes for one folder go one after another, so the file never ends one line behind the audit.
  const logChains = new Map();
  async function auditAuto(line) {
    await state.audit(line);
    if (!line.featureDir) return;
    const dir = line.featureDir;
    const mine = (logChains.get(dir) ?? Promise.resolve()).then(() => writeLogFor(line));
    logChains.set(dir, mine);
    try { await mine; } finally { if (logChains.get(dir) === mine) logChains.delete(dir); }
    afterLog(line);
  }
  async function writeLogFor(line) {
    try {
      const lines = await state.auditFor(line.featureDir, Infinity);
      const title = knownTitle.get(line.featureDir) ?? line.slug ?? path.basename(line.featureDir);
      await writeAutoLog(line.featureDir, lines, { title, now: new Date().toISOString(), record: (await state.sessionFor(line.featureDir))?.auto ?? null });
    } catch (err) { console.warn(`Auto: auto-log.md for ${line.slug ?? line.featureDir} not written: ${err.message}`); }
  }
  function afterLog(line) {
    if (line.costUsd > 0) {
      logTurn({
        runId: `auto-${crypto.randomUUID()}`, slug: line.slug ?? null, featureDir: line.featureDir, sessionId: null, total: line.costUsd, runPrev: null,
        groups: [{ worker: 'approver', agentType: 'approver', model: FABLE, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } }],
      });
    }
  }

  // Files of a job's folder that a reply, or Starbase after it, writes again whatever was done: never something new (mark).
  const EVERY_REPLY = new Set(['status.json', 'workflow-status.md', 'options.json', 'ticket.md', 'decisions.md', 'auto-log.md']);
  /** Something of his goes to the Foreman before anything Auto sends of its own accord: his message waiting for it, or his reply held for the limit. */
  function waitsFirst(dir) {
    const w = waitingMessages.get(dir);
    return flushing.has(dir) || Boolean(w && !w.toBox) || Boolean(limits.heldFor(dir));
  }
  // The push gate (the driver's pushGate): null to go on, else the reason, in words for the crew. Never waits: a commit whose
  // checks are not green yet is refused at once and its checks start; Auto's pass sends one message when they end (runner/auto.js
  // afterPush). While Auto is on the push stays held even after the person's own Go: Auto's promise is that nothing red leaves
  // the lock while it runs the job. With Auto off nothing is held. A red counts toward the three (once per commit, on disk); a
  // gate that throws refuses and counts as one of Auto's failures (three running stop it).
  async function pushGate({ run, kind, commit }) {
    const dir = run.featureDir;
    const record = (await state.sessionFor(dir))?.auto ?? null;
    // Auto's own promise: with Auto off a locked job's push is still run by Starbase, but waits for no checks.
    if (!lockedNow(record) || record.on !== true) return null;
    const short = String(commit ?? '').slice(0, 7);
    try {
      if (kind === 'pushed') { await autoChecks.pushed(dir, commit); return null; }
      if (kind === 'pr') return autoChecks.pushedGreen(dir) ? null : 'PR #1 is opened only from a commit whose checks passed: push the branch first, and Starbase checks it';
      const st = await autoChecks.forPush({ dir, slug: path.basename(dir), auto: record }, commit);
      if (st.state === 'green') return null;
      const [job] = await autoJobs(dir);
      if (st.state === 'nothing') { if (job) await auto.stopWith(job, { rule: 'blocked', reason: NO_CHECKS }); return 'Starbase found no checks to run for this repository'; }
      if (st.state === 'red') {
        if (job) await auto.redAt(job, commit, st.failed ?? []);
        return `the checks Starbase ran on ${short} failed: ${(st.failed ?? []).join(', ')}. Fix them, commit, and push again`;
      }
      await autoChecks.awaitFor(dir, commit);
      return `Starbase is checking this commit (${short}). End your reply now; Starbase will send you a message when the checks are done, then push again`;
    } catch (err) {
      try { const [job] = await autoJobs(dir); if (job) await auto.failed(job, new Error(`Starbase could not look at the checks before a push (${String(err?.message ?? err).replace(/\.$/, '')})`)); } catch { /* refused all the same */ }
      return 'the checks before it could not be looked at';
    }
  }
  // Never past red: a locked job's checks before PR #1, run by Starbase under the job's build profile (runner/auto-checks.js).
  const autoChecks = createAutoChecks({
    git: git.runGit, stateDir: state.dir,
    run: async ({ worktree, gitCommonDir, cwd, argv, env: more, build, timeout }) => {
      const temp = makeLockTemp({ featureDir: worktree }); // each checkout of Starbase's has its own, never the job's
      const profile = () => buildProfileFor({ worktree, gitCommonDir, temp });
      return (build ? runBuild : runLocked)({ cwd, argv, env: more, places: { worktree, temp }, queue: build ? buildQueue : null, profile, timeout });
    },
    profileOf: async (job) => {
      const hit = local.registry ? await local.registry.profileFor(path.dirname(workspaceOf(job.auto).gitCommonDir)) : null;
      if (hit && !hit.ok) throw new Error('the repository\'s profile could not be read'); // none at all: the repository's root
      const profile = hit?.profile ?? null;
      return { checks: profile?.checks ?? [], app: profile?.tryIt?.app ?? null, setup: profile?.setup ?? [] };
    },
    // Where the branch left the org's main, as its level is judged; the record's base when git can't say.
    baseOf: async (job, w, sha) => { const main = await orgMainOf(w.worktree, w.gitCommonDir); return main ? git.mergeBase(w.worktree, sha, main) : null; },
    changed: () => { invalidate(); setTimeout(() => { auto.pass(); }, 300).unref?.(); },
    // Before each run: what an earlier run left running in that checkout, or with its temp folder, is ended (third look, H).
    beforeRun: async (place) => { if (process.platform === 'darwin') await (config.endLeftovers ?? endLeftovers)({ worktree: place, temp: makeLockTemp({ featureDir: place }) }); },
  });
  const auto = createAuto({
    read: autoJobs, update: updateAuto, state: { audit: auditAuto, auditFor: (...a) => state.auditFor(...a) }, notify: autoNotify, askApprover: askForAuto,
    ...(typeof testHooks?.autoWait === 'function' ? { wait: testHooks.autoWait } : {}), // tests only: a card's five minutes before the third ask
    stopping: (slug, on) => { if (on) autoStopping.add(slug); else autoStopping.delete(slug); },
    decide: {
      gate: (kind, body, opts) => gateDecision(kind, body, opts),
      // Carry on: Starbase's own message, with the refusals Auto's gate reply has (gateDecision), in the job's own session only.
      carryOn: async (job, text) => {
        const f = await jobOf(job.slug);
        const drive = await driveState(f);
        if (waitsFirst(f.dir) || restartPaused.has(f.dir)) throw new HttpError(409, 'Something waits to go to the Foreman first.', { code: 'busy' });
        const out = sendPlan(f, drive, {}, text);
        if (!out.sessionId) throw new HttpError(409, 'This job has no Foreman session to carry on.', { code: 'no-session' });
        return startSend(f, out, { kind: CARRY_ON_KIND, by: 'auto' });
      },
      resume: async (job) => resumeCut(await jobOf(job.slug), { by: 'auto', cutOffId: job.cutOffId }),
      // One message of Starbase's own of that kind (the checks' message after a refused push), as Carry on goes.
      send: async (job, text, kind) => {
        const f = await jobOf(job.slug);
        const drive = await driveState(f);
        if (waitsFirst(f.dir) || restartPaused.has(f.dir)) throw new HttpError(409, 'Something waits to go to the Foreman first.', { code: 'busy' });
        const out = sendPlan(f, drive, {}, text);
        if (!out.sessionId) throw new HttpError(409, 'This job has no Foreman session to send to.', { code: 'no-session' });
        return startSend(f, out, { kind, by: 'auto' });
      },
      // A card answered for the person: only code passes by: 'auto' (a request's body never does).
      permission: async (id, body, { by } = {}) => {
        if (!by) throw new TypeError('A decision for a card says who sent it.');
        const go = () => driver.decide(id, { ...body, by });
        let ok;
        if (by === 'auto') {
          await testHooks?.atAutoDoor?.({ kind: 'card', id }); // tests only: the person's click lands here
          const dir = driver.pendingRequest(id)?.featureDir ?? null;
          // The last check and the decision under the card's job's Auto lock, as for a gate reply (startSend).
          ok = dir ? await autoLocked(dir, async () => { await autoMaySend(dir); return go(); }) : false;
        } else {
          ok = await go();
        }
        if (!ok) throw new Error('That card was already answered or has gone.');
      },
    },
    // The job's worktrees' commits, its recorded artifacts with their files' times, and its stage; null when a commit can't be read.
    mark: async (job) => {
      const heads = await Promise.all((job.worktrees ?? []).filter((w) => fs.existsSync(w)).map((w) => git.headOf(w, 'HEAD'))); // its place may not be made yet
      if (heads.includes(null)) return null;
      const made = await Promise.all((job.made ?? []).filter(([, file]) => !EVERY_REPLY.has(path.basename(String(file)))).map(async ([name, file]) => `${name}@${(typeof file === 'string' && file ? await fsp.stat(path.resolve(job.dir, file)).catch(() => null) : null)?.mtimeMs ?? null}`));
      return `${heads.sort().join(',') || null}|${made.sort().join(',')}|${job.stage ?? null}`;
    },
    // A card as it waits now (with its full input), and what the fixed stop list needs to know of its reply.
    pendingCard: (id) => driver.pendingRequest(id),
    // The card's call is judged in the folder the hook judged it in (the card's cwd, Round 3), else the session's.
    cardCtx: async (card) => {
      const run = driver.runs.get(card.runId);
      if (!run) return null;
      const full = driver.pendingRequest(card.id);
      const ctx = await autoCtxFor(run, full ? { toolName: full.toolName, input: full.input } : null);
      const cwd = full?.cwd ?? card.cwd;
      return ctx && typeof cwd === 'string' && cwd ? { ...ctx, cwd } : ctx;
    },
    // The Foreman suggests L1, L2 or L3 above the job's level: applied before the gate is answered (raise only).
    recording: (job) => local_.evidence.recordingState(job.slug), // how its recording stands, for the go-ahead to PR #1
    checks: autoChecks,
    // Green checks: the job's decisions file, then its copy in the worktree (a ticket's job only); the crew commits it.
    decisions: async (job) => {
      const f = await jobOf(job.slug);
      await writeDecisions(f);
      const worktree = workspaceOf(f.auto ?? job.auto).worktree;
      const r = await writeRepoCopy({ jobDir: f.dir, worktree, locked: true });
      if (!r.ok && r.code !== 'no-ticket') console.warn(`Auto: the decisions file of ${f.slug} was not written into its worktree: ${r.reason}`);
      // What Starbase wrote there is no uncommitted work of the crew's (the checks' dirty look), while it holds what was written.
      if (r.ok) await autoChecks.wrote(f.dir, r.paths.map((rel) => ({ rel, text: inPlace(worktree, path.join(worktree, rel)) ?? '' })));
    },
    raiseLevel: async (job, level) => {
      const f = await featureBySlug(job.slug);
      if (f) await setLevelAutomatically(f, level, { how: 'chose', note: `Level set to L${level} automatically (Foreman L${level}; the higher one wins).`, rules: null, foreman: level });
    },
    // A record changed that other parts show: a reply in progress changes its permission mode, the pages fetch again.
    changed: () => { driver.applyModes().catch(() => {}); settingsChanged(); invalidate(); },
    // A job stopped or finished: its Auto start place is free, so a waiting tagged ticket starts now, not at the next Inbox poll.
    freed: () => { invalidate(); runAutoStart(); unlockPass(); },
    // Auto is done with a card that still waits: it is the person's now, and the pages are told.
    left: (card) => { invalidate(); showPermission(card); },
  });

  // The finish line (lib/finish.js) and the flow map. "Done" is told once, when a job crosses the
  // line you set, whatever crossed it (a PR merged, Mark done); reaching staging or main after that
  // is a quiet "Landed" (no sound, only while Done isn't off); never twice for one job and one place.
  // Only from a repo whose PRs were read without errors: after a refresh that couldn't read them
  // (offline at start-up, gh not signed in), every job would seem to move at once. What was already
  // past the line when the dashboard started is never told (finishTold is seeded at the first look).
  const finishBefore = new Map(); // slug → { reached, landed } at the last look
  const finishTold = new Map(); // slug → Set of 'done' | 'staging' | 'main'
  const toldOf = (slug) => { if (!finishTold.has(slug)) finishTold.set(slug, new Set()); return finishTold.get(slug); };
  function doneWords(finish, repoName) {
    if (finish.by === 'marked') return 'Marked done.';
    if (finish.by === 'pr1-open') return 'PR #1 is open: the finish line you set.';
    if (finish.by === 'pr1-merged') return `PR #1 merged: it’s on ${repoName ? `${repoName}’s` : 'the'} Moxie branch, the finish line you set.`;
    if (finish.by === 'staging') return `In staging${repoName ? ` (${repoName})` : ''}: the finish line you set.`;
    return `Released: it’s in ${repoName ? `${repoName}’s` : ''} main, the finish line you set.`;
  }
  // One look at a job: tells what is new since the last look. first: the first look seeds, tells nothing.
  function noteFinish({ slug, title, finish, repoName, auto: record = null }) {
    const was = finishBefore.get(slug);
    finishBefore.set(slug, { reached: finish.reached, landed: finish.landed });
    const told = toldOf(slug);
    if (was === undefined) {
      if (finish.reached) told.add('done');
      if (finish.landed) { told.add('staging'); if (finish.landed === 'main') told.add('main'); }
      return;
    }
    if (finish.reached && !was.reached && !told.has('done')) {
      told.add('done');
      // The crossing itself was a landing too: one notification, not two.
      if (finish.landed && finish.by === finish.landed) told.add(finish.landed);
      // Auto's own "Ready for you to try" tells this event: a job it has finished, or is about to (PR #1 open), is not also told Done.
      const autoTells = finish.by === 'pr1-open' && record?.ran === true && (record.on === true || typeof record.finished === 'string');
      if (!autoTells) tell({ level: 'done', title, body: doneWords(finish, repoName), slug, key: `finish:${slug}` });
    }
    if (!finish.reached || !finish.landed) return;
    for (const place of finish.landed === 'main' ? ['staging', 'main'] : ['staging']) {
      if (told.has(place)) continue;
      told.add(place);
      if (place !== finish.landed) continue; // staging passed on the way to main: say main only
      const body = place === 'main' ? `Landed in main${repoName ? ` (${repoName})` : ''}: released.` : `Landed in staging${repoName ? ` (${repoName})` : ''}, waiting for the release.`;
      tell({ level: 'done', title, body, slug, key: `landed:${slug}:${place}`, quiet: true });
    }
  }
  async function flowNotices(view) {
    const jobs = new Map((await featuresShared()).map((f) => [f.slug, f]));
    for (const r of view.repos) {
      if (!r.prsKnown || r.errors?.length) continue;
      for (const l of r.lanes) {
        const f = jobs.get(l.slug);
        const finish = finishLineReached({ prs: f?.prs ?? null, closed: f?.closed ?? null }, l, finishLineNow);
        noteFinish({ slug: l.slug, title: l.title ?? f?.title ?? l.slug, finish, repoName: r.name, auto: f?.auto ?? null });
      }
    }
  }
  // A card raised for you: told as it arrives, once. A card on a job whose Auto is on and not stopped is not told: Auto answers
  // it, or stops on it and its Needs you tells him (runner/auto.js onPermission). A stopped Auto job's cards are told here.
  const toldCards = new Set();
  const tellPermission = (p) => {
    if (toldCards.has(p.id)) return;
    toldCards.add(p.id);
    if (toldCards.size > 500) toldCards.delete(toldCards.values().next().value);
    return tell({ level: 'needs', title: p.title ?? p.slug, body: noticeBody({ stage: stageOfSlug(p.slug), what: p.kind === 'question' ? 'A question for you.' : `Permission: ${String(p.plain?.headline ?? p.toolName).slice(0, 100)}` }), slug: p.slug, key: `perm:${p.id}` });
  };
  driver.on('permission', (p) => {
    state.sessionFor(p.featureDir).then((record) => {
      // Auto handles a card only while it is on and not stopped; a stopped Auto job's cards are his, told as on any job.
      // leftWaiting: a card that reaches Auto after it stopped (queued behind the card it stopped on) is told here too.
      if (record?.auto?.on === true && !record.auto.stopped) {
        const handling = auto.onPermission(p, { leftWaiting: tellPermission });
        showPermission(p);
        return handling;
      }
      showPermission(p);
      return tellPermission(p);
    }).catch((err) => { console.error('permission:', err.message); showPermission(p); tellPermission(p); });
  });
  // The card to the pages, once Auto has taken it up or not: marked Auto's (autoHas) while it handles it, so that no page counts
  // it as waiting for the person, and sent again without the mark when Auto leaves it to him (createAuto's `left`). Not a card
  // that has gone meanwhile: the pages were told so first.
  function showPermission(p) {
    if (!driver.pendingRequest(p.id)) return;
    const shown = auto.handlingCard(p.id) ? { ...p, autoHas: true } : p;
    broadcast('permission', shown);
    events.emit('permission', p.slug, shown);
  }
  driver.on('permission-gone', (p) => auto.cardGone(p.id, p.reason));
  const toldErrors = new Set();
  const endedRuns = new Set();
  driver.on('run', (run) => {
    // A reply ended: the job may now wait for your go-ahead (its card shows only once nothing runs).
    // A reply holds no Auto start place (the record alone does), but its end asks Auto start to look again: an extra look, not a freed place (F5).
    if (!ACTIVE_RUN.has(run.status) && !endedRuns.has(run.id)) { endedRuns.add(run.id); setTimeout(() => { checkWaiting(); auto.pass(); runAutoStart(); unlockPass(); }, 1000); }
    if (run.status !== 'error' || toldErrors.has(run.id)) return;
    toldErrors.add(run.id);
    const problem = () => tell({ level: 'problem', title: run.title ?? run.slug, body: noticeBody({ stage: stageOfSlug(run.slug), what: 'The reply ended with an error. Open the job to see it.' }), slug: run.slug, key: `error:${run.id}` });
    // The lock could not start: Auto stops the job and says why (its one notice); the ordinary one when Auto is off or stopped already.
    const why = driver.runs.get(run.id)?.lockFailed?.split('\n')[0].replace(/^The locked workspace can't be made: /, '').replace(/\.$/, '').slice(0, 300);
    if (!why) { problem(); return; }
    stopAutoFor({ dir: run.featureDir, slug: run.slug, title: run.title ?? run.slug, stage: null }, `The locked workspace could not start (${why}), so it needs you.`).then((wrote) => { if (!wrote) problem(); }, () => problem());
  });
  // A locked job's edit may have landed outside (lib/locked-session.js): its reply has been ended, and Auto stops.
  driver.on('landed-outside', (e) => { stopAutoFor({ dir: e.featureDir, slug: e.slug, title: e.title ?? e.slug, stage: null }, e.reason).catch((err) => console.error('auto stop:', err.message)); });
  driver.on('usage-limit', ({ run }) => tell({ level: 'problem', title: 'Usage limit reached', body: `Work is paused until Claude’s limit resets${run?.title ? ` (${run.title})` : ''}.`, slug: run?.slug ?? null, key: 'usage-limit' }));
  // Marked done: the finish line crossed by hand (unless this job was already told).
  state.on('audit', (e) => {
    if (e.action !== 'close' || e.as !== 'done' || !e.slug) return;
    featureBySlug(e.slug).then((f) => {
      const finish = finishLineReached({ prs: f?.prs ?? null, closed: { as: 'done', at: e.at } }, ownLane(f ?? { slug: e.slug }, flowLanes), finishLineNow);
      const was = finishBefore.get(e.slug);
      if (was === undefined) finishBefore.set(e.slug, { reached: false, landed: finish.landed }); // never seen: still news
      noteFinish({ slug: e.slug, title: f?.title ?? e.slug, finish, repoName: f?.repoPath ? path.basename(f.repoPath) : null });
    }).catch(() => {});
  });
  // Jobs changed: recount locally (no network), at most every 15 seconds.
  let flowLocalAt = 0;
  function flowJobsChanged() {
    if (FLOW_QUIET || Date.now() - flowLocalAt < 15000) return;
    flowLocalAt = Date.now();
    flow.refresh({ network: false }).catch(() => {});
  }
  driver.on('permission-gone', (p) => { broadcast('permission-gone', p); events.emit('permission-gone', p.slug ?? null, p); });
  // Where a steered message is (queued, delivered, acted-on, cancelled): the new UI only.
  driver.on('steer', (s) => {
    events.emit('steer', s.slug ?? null, s);
    if (s.state === 'cancelled') keepUnread(s);
  });
  // A message sent into a reply that ended, or was stopped, before the Foreman read it is not lost (the job
  // page's Send while it works): it becomes the job's waiting message, after the words already waiting. The
  // reply's end then treats it as any waiting message (the 'run' listener below): it goes as a new message; after
  // a plain stop it is kept until his Send; at a go-ahead or a question its words go back to the box.
  // The driver reports it cancelled before it reports the reply ended, and the words are in memory before this
  // returns (lib/queued.js put), so the end always finds them.
  function keepUnread(s) {
    const dir = driver.runs.get(s.runId)?.featureDir;
    if (!dir || !s.text) return;
    const was = waitingMessages.get(dir);
    const text = was ? `${was.text}\n\n${s.text}` : s.text;
    waitingMessages.put(dir, { slug: s.slug ?? was?.slug ?? path.basename(dir), text, confirmNoTerminal: was?.confirmNoTerminal === true }, { replace: true })
      .then(() => waitingMoved(s.slug ?? path.basename(dir)), (err) => console.error(`unread message (${s.slug ?? dir}):`, err?.message ?? err));
  }
  // How long a Foreman reply usually takes (lib/run-typical.js), for the running rows' "usually 2m".
  // Read from the audit at start and again after each reply ends.
  let runTypical = { all: null, byKind: {} };
  async function refreshRunTypical() {
    const next = typicalRuns(await state.auditAll());
    if (JSON.stringify(next) === JSON.stringify(runTypical)) return;
    runTypical = next;
    events.emit('run-typical', null, runTypical);
  }
  const countedRuns = new Set();
  driver.on('run', (run) => {
    if (!run.endedAt || countedRuns.has(run.id)) return;
    countedRuns.add(run.id);
    refreshRunTypical().catch(() => {});
    checkLevels();
  });
  planUsage.on('change', (view) => { events.emit('plan-usage', null, view); });
  limits.on('change', () => { invalidate(); broadcast('change', { at: Date.now() }); events.emit('usage', null, limits.view()); });
  local.on('output', (e) => { broadcast('local', e); events.emit('local', e.slug ?? null, e, { replay: false }); }); // live only: see EventLog.emit
  local.on('changed', (e) => { broadcast('local-state', e); events.emit('local-state', e.slug ?? null, e); });


  // A job's conversation changed: one 'thread' event per job, a moment after the last change, so
  // the page refetches only that job. Sources: the dashboard's audit log, and files in the job's folder.
  const threadTimers = new Map();
  function threadChanged(slug, why) {
    if (!slug) return;
    clearTimeout(threadTimers.get(slug));
    threadTimers.set(slug, setTimeout(() => { threadTimers.delete(slug); events.emit('thread', slug, { why }); }, 300));
  }
  // The rule list changed: open Settings views refetch it.
  rules.on('change', (list) => { events.emit('rules', null, { count: list.length }); });
  // Your permission settings changed (global, a job's own, or whether auto mode is available).
  function settingsChanged() {
    allSettings().then((s) => events.emit('settings', null, s)).catch(() => {});
  }
  // GET /api/repos: git once per folder the session logs name, so the answer is kept a minute, and dropped
  // when a repository is added or forgotten here or a job's repository is set (POST /api/job/:slug/repo).
  const recentReposAnswer = keptAnswer(60_000, async () => ({ repos: await recentRepos(sessionIndex, [...(env.STARBASE_EXTRA_REPOS ?? '').split(path.delimiter).filter(Boolean), ...(await features()).map((f) => f.repoPath)], { mainOf: await mainOf() }) }));
  const afterRepoChange = (r) => { if (r?.ok) { recentReposAnswer.drop(); settingsChanged(); } return r; }; // a repository added or forgotten (local_.repos)
  /** The settings, with Settings → Workflow's "Count my Claude Code use outside the app" (kept by lib/claude-code-usage.js). */
  async function allSettings() {
    const s = await state.getSettings();
    return { ...s, workflow: { ...s.workflow, countClaudeCode: (await claudeCodeSetting(state.dir)).count } };
  }
  state.on('audit', (e) => { if (e.featureDir) threadChanged(e.slug ?? path.basename(e.featureDir), e.action); });
  function featureFileChanged(_type, filename) {
    // fs.watch names the file relative to the jobs folder: its first part is the job's folder name.
    const slug = filename ? String(filename).split(path.sep)[0] : null;
    if (slug && !slug.startsWith('.')) { threadChanged(slug, 'files'); playbook.noteJob(slug); playbook.schedule(); }
  }

  // ---------- The new job page's warm cache (lib/job-payload-cache.js; the job page rebuild, Task 4) ----------
  // One payload per job the page has opened, rebuilt at the moments the runner already tells the pages
  // a job changed (below), never on a request. Every costly read is here, in the rebuild: jobDetail (all
  // of the job's audit, every brief, `ps` for terminals, git for the proof stamp), the job's lane, its
  // commits (git) and the text of each document its steps show.
  async function jobPageSource(slug) {
    const f = await featureBySlug(slug);
    if (!f) return null;
    const detail = await jobDetail(f, { whole: true });
    const card = (await boardCards([f])).find((c) => c.slug === slug) ?? detail;
    const commits = await branchCommitsOf(f).then((c) => (Array.isArray(c) ? c.length : null), () => null);
    const evidence = await local_.evidence.view(slug).catch(() => null);
    const key = detail.page?.ticket?.key ?? (await statusTicketKey(f.dir).catch(() => null)) ?? null;
    const prFacts = await prFactsOf(f, detail.threadAll ?? []).catch(() => null);
    const payload = buildJobPage({
      card, lane: card.lane ?? null, laneReason: card.laneReason ?? null, lanePaused: card.paused === true,
      detail, thread: detail.threadAll, commits, evidence: evidence?.evidence || evidence?.recording ? evidence : null,
      usage: limits.view(), key, orbitUrl, hosted: false,
      // R2 (Task 20): the PR lines' facts: the flow map's lane and GitHub line, the commits a push carries (git);
      // Task 21: each PR's comment rows, with the Foreman's answers from the conversation.
      prFacts,
    });
    // The documents the steps list and the ones only the reader reaches (a step's `more`).
    const files = [...new Set(payload.steps.flatMap((st) => [...st.outputs, ...st.more]).filter((o) => o.kind === 'doc').map((o) => o.id))];
    const docs = (await Promise.all(files.map((file) => docOf(f, file).catch(() => null)))).filter(Boolean);
    // Each document output carries its text's hash (its body's version), so a document rewritten without
    // a new version number still moves v and the page can tell its kept copy is old.
    const docHash = new Map(docs.map((d) => [d.file, bodyHash(d.text)]));
    for (const st of payload.steps) for (const o of [...st.outputs, ...st.more]) if (o.kind === 'doc') o.hash = docHash.get(o.id) ?? null;
    // Each numbered document's words are kept by version in the job's versions/ folder (lib/doc-versions.js),
    // here at the rebuild only; each output lists its older versions, and the item route serves them.
    const versionOf = new Map();
    for (const st of payload.steps) for (const o of [...st.outputs, ...st.more]) if (o.kind === 'doc' && !versionOf.has(o.id)) versionOf.set(o.id, o.version);
    const older = await keepVersions(f.dir, docs.map((d) => ({ file: d.file, name: d.name, version: versionOf.get(d.file) ?? null, text: d.text, type: d.type }))).catch(() => new Map());
    for (const st of payload.steps) for (const o of [...st.outputs, ...st.more]) if (o.kind === 'doc') o.versions = (older.get(o.id) ?? []).map(({ n, id }) => ({ n, id }));
    // What you asked (R5): a change the Foreman shows in a version older than the one now opens that version.
    if (payload.asked) payload.asked = askedOf(detail.threadAll, payload.steps);
    const versionDocs = [...older.entries()].flatMap(([of, list]) => list.map((v) => ({ file: v.id, name: v.name, type: 'md', text: v.text, updatedAt: v.updatedAt, size: v.text.length, summary: null, version: v.n, of })));
    // The whole conversation is here (the website's is cut to the newest 60: mirrorJobPage says more there).
    payload.rows.conversation.more = false;
    const sources = itemSources({
      payload, thread: detail.threadAll, briefTexts: detail.briefTexts, docs: [...docs, ...versionDocs],
      decided: detail.decidedOnYourBehalf, autoDecided: Array.isArray(detail.auto?.decided) ? detail.auto.decided : [], page: detail.page,
      render: (text, { json = false } = {}) => (json ? jsonHtml(text) : renderMarkdown(text, { idHref: idHref(f) })),
    });
    // What the ids a waiting decision mentions mean (lib/doc-refs.js), in the payload: the decision box
    // shows each one's meaning beside it from its first paint.
    if (payload.move && (payload.move.kind === 'gate' || payload.move.kind === 'question')) {
      const refs = mentionedRefs(sources.get('refs')?.meta?.refs ?? {}, payload.move);
      if (refs) payload.move.refs = refs;
    }
    // The waiting brief's "What happened", in the decision card (its one place while it waits).
    if (payload.move?.kind === 'gate' && payload.move.brief != null) {
      const it = (detail.threadAll ?? []).find((x) => x?.kind === 'brief' && x.number === payload.move.brief && !DETAIL_BRIEF.test(String(x.file ?? '')));
      const happened = briefHappened(it ? detail.briefTexts?.get(it.file) : null);
      if (happened.length) payload.move.happened = happened;
    }
    // Task 21: each PR's comment rows are a body (GET /api/job/:slug/pr/:n answers from it), never in the payload.
    for (const c of Object.values(prFacts?.comments ?? {})) {
      const meta = { number: c.number, url: c.url, rows: c.rows, checks: c.checks, verdict: c.verdict, readAt: c.readAt, problem: c.problem };
      sources.set(`pr:${c.n}`, { kind: 'pr', version: c.v, text: '', meta, html: () => '' });
    }
    // The bodies the payload names no line or output for carry their hash here, so a kept copy is dropped when it moves on.
    payload.hashes = { ticket: sources.get('ticket')?.version ?? null, decisions: sources.get('decisions')?.version ?? null, findings: sources.get('findings')?.version ?? null, checks: sources.get('checks')?.version ?? null };
    // Details (lib/work-rows.js): the corrected activity, the cost rows and the replies' ends; the crew's logs are read only when Details asks.
    // The Build step's commit list and its newest commit's diff, when a step shows Changes: read behind the
    // page's answer (the page never waits for them), so the routes answer a pick without git.
    const wantsCommits = payload.hosted !== true && payload.steps.some((st) => st.outputs.some((o) => o.kind === 'changes'));
    return { payload, sources, work: workFacts(detail), ...(wantsCommits ? { commitsLater: () => keptCommitsOf(f, slug) } : {}) };
  }
  // Each crew member's first instruction and how its log ends, for Details: kept by each log's size and time.
  const crewLogReader = crewLogs({ projectsDir: PROJECTS_DIR });
  const jobPages = jobPageCache({ build: jobPageSource, onVersion: (slug, v) => events.emit('job-page', slug, { slug, v }) });
  if (testHooks && typeof testHooks === 'object') testHooks.jobPages = jobPages;
  // The jobs folder's watch. A copy the job page keeps in a job's versions/ folder (lib/doc-versions.js,
  // written at a rebuild) is no change of the job: it would start another rebuild, and so on.
  const featuresWatch = watchHandler(featureFileChanged, inVersionsFolder);
  if (testHooks && typeof testHooks === 'object') testHooks.featuresWatch = featuresWatch;
  // The change points (interfaces note §4): a job's own events rebuild that job; a change that names no
  // job (a job folder or session log written, the usage limit, the flow map's lanes) rebuilds the open
  // ones. A reply's `run` events come many times a second: only a new status counts.
  const JOB_PAGE_EVENTS = new Set(['thread', 'permission', 'permission-gone', 'gate-stale', 'evidence', 'pr', 'change']);
  const runStatusSeen = new Map(); // run id -> its last status
  on('*', (type, job, data) => {
    if (type === 'run') {
      if (!job || !data?.id || runStatusSeen.get(data.id) === data.status) return;
      runStatusSeen.set(data.id, data.status);
      if (runStatusSeen.size > 500) runStatusSeen.delete(runStatusSeen.keys().next().value); // a run that never ended goes in time
      if (!ACTIVE_RUN.has(data.status)) setTimeout(() => runStatusSeen.delete(data.id), 60_000).unref?.();
      jobPages.touch(job);
    } else if (type === 'usage') {
      jobPages.touchAll();
    } else if (type === 'evidence' && data?.outcome === 'progress') {
      // A recording's line moving: its `change` for the job (below the evidence runner) counts, at most one each 150 ms.
    } else if (JOB_PAGE_EVENTS.has(type)) {
      if (job) jobPages.touch(job); else if (type === 'change') jobPages.touchAll();
    }
  });

  // ---------- The job page's PR lines (lib/pr-lines.js; the job page rebuild, Task 20, R2; phase4-design.md) ----------
  // Each PR's line and its one next action are built with the job's payload (jobPageSource): the flow map's
  // lane and GitHub line, and the commits a push would carry (read-only git, at the rebuild). GitHub is read
  // by the flow map only (flow.refresh({ network: true })): when a page opens a job and the last read is over
  // two minutes old (the page's one GET …/pr/1?read=old as it opens), and on Pull now; never on the page's
  // request for its payload (speed rule 6), never waited on, and never on a timer of the page's. A button's yes sends its fixed sentence to the Foreman (prs.go below), which does
  // the git work under the hard lines and the PR steps' go-ahead as they are: nothing here pushes or writes to GitHub.
  const prSent = new Map(); // slug -> Map(key -> { runId, endedAt }): PR sentences on their way to the Foreman (key: the action and its commit)
  const prAsked = new Set(); // jobs whose page asked for a read: rebuilt when it ends, so `read` moves
  const prPushCache = new Map(); // what a push carries, kept while the branch and the fork's copy stay put (lib/pr-lines.js unpushedOf)
  /** The keys (lib/pr-lines.js: action and commit) of the sentences still on their way: until the reply ends in error, or GitHub was read after it ended. */
  function prPending(slug) {
    const m = prSent.get(slug);
    if (!m) return [];
    const readAt = Date.parse(flow.view().github?.checkedAt ?? '');
    for (const [key, e] of m) if (e.endedAt && Number.isFinite(readAt) && readAt > Date.parse(e.endedAt)) m.delete(key);
    if (!m.size) prSent.delete(slug);
    return [...m.keys()];
  }
  /** What lib/pr-lines.js prLines needs for this job, but its rows (jobDetail's page.prs). */
  async function prFactsOf(f, thread = null) {
    const view = flow.view();
    const lane = ownLane(f, flowLanes);
    const repo = lane ? view.repos.find((r) => r.lanes.some((l) => l.slug === f.slug)) ?? null : null;
    const fork = repo?.fork?.remote ?? null;
    const dir = fork ? ownCodeDir(f) : null;
    const push = dir ? await unpushedOf({ dir, branch: ownBranch(f), base: f.baseSha ?? f.baseBranch ?? null, fork, git: gitRead, cache: prPushCache }).catch(() => null) : null;
    // No branch yet (the build hasn't made it): PR #1's line says so.
    const branch = ownBranch(f);
    const noBranch = Boolean(dir) && !push && (!branch || !(await gitRead(dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])).ok);
    const saved = await state.sessionFor(f.dir);
    // The PR steps' go-ahead (lib/hard-lines.js goAheadCovers, as goAheadFor asks it): auto mode at a PR step.
    const covered = (await state.policyFor(f.dir)) === 'auto' && PR_STAGES.has(f.stage);
    const list = (k) => (Array.isArray(saved?.[k]) ? saved[k] : []);
    return {
      lane, repo: repo ? { org: repo.org ?? null, fork: repo.fork ?? null } : null, github: view.github ?? null, push, noBranch,
      job: { stage: f.stage ?? null, prs: f.prs ?? null, closed: closedOff(f) ? f.closed : null, title: f.title ?? null, key: slugTicketKey(f.slug) ?? null },
      sent: list('sentNudges'), dismissed: list('dismissedNudges'), inRound: roundStateOf(f.slug) !== null, pending: prPending(f.slug), covered,
      pr2Reviewer: pr2ReviewerOf(repo?.repo ?? f.repoPath, lane),
      // Task 21: each PR's comment rows (thread: the job's conversation, for the Foreman's answers; null: as last built),
      // and a review round ready to send back (its Send back is Push the fixes).
      comments: thread ? await prComments.factsOf(f, thread) : prComments.lastOf(f.slug),
      round: roundStateOf(f.slug) === 'ready' ? await reviewRounds.planFor(f.slug).catch(() => null) : null,
    };
  }
  /** Read GitHub now for this job's page (the flow map's network refresh; one at a time, never waited on). */
  function prRead(slug) {
    prAsked.add(slug);
    heldListUntil = Date.now() + 30_000;
    flow.refresh({ network: true }).catch(() => {});
    jobPages.touch(slug); // its line says GitHub is being read
  }
  // The seam is lib/pr-lines.js tellMerges (its conditions are tested there): only jobs a live page stream watches.
  const tellMerges = async () => {
    const told = await tellMergesFor({
      jobs: await featuresShared(), watched: (slug) => jobPages.watched(slug), sessionFor: (dir) => state.sessionFor(dir),
      laneOf: (f) => ownLane(f, flowLanes), driveOf: (f) => driveState(f), limited: () => limits.isLimited(), closed: closedOff,
      send: (f, t, o) => sendNudge(f, t.id, t.text, {}, o),
    });
    for (const t of told) jobPages.touch(t.slug);
  };
  // A read ended: the pages that asked see it. A network read that worked: a merge by hand the Foreman hasn't
  // seen is told with its nudge's own sentence, on a job a live page watches (lib/pr-lines.js tellMerges).
  let prToldAfter = null;
  flow.on('flow', (view) => {
    if (view.refreshing) return;
    if (prAsked.size) { for (const slug of prAsked) jobPages.touch(slug); prAsked.clear(); }
    if (!view.fetchedAt || view.fetchedAt === prToldAfter || view.github?.problem) return;
    prToldAfter = view.fetchedAt;
    tellMerges().catch((err) => console.error('pr lines:', err.message));
  });
  // A PR sentence's reply ended: in error it never went, so its button comes back; else GitHub is read
  // again so the line shows what the Foreman did.
  driver.on('run', (run) => {
    if (ACTIVE_RUN.has(run.status)) return;
    for (const [slug, m] of prSent) {
      for (const [check, e] of m) {
        if (e.runId !== run.id || e.endedAt) continue;
        if (run.status === 'error') m.delete(check); else e.endedAt = new Date().toISOString();
        if (run.status === 'error') jobPages.touch(slug); else prRead(slug);
      }
    }
  });
  const prPosting = new Set(); // Post it on its way, by job, PR and comment: never twice at once
  const prGoing = new Set(); // a PR line's yes on its way, by job: two quick clicks never run it twice
  /** A round's planned steps without the replies step, whose count his own edits of the drafted replies can move. */
  const stepsBesideReplies = (steps) => (steps ?? []).filter((w) => !/^Reply on GitHub to each of /.test(w));
  /** One PR's comment rows as the page's last build made them (the cache entry's `pr:<n>` body), or null. */
  async function prBody(slug, n) {
    return (await jobPages.item(slug, `pr:${n}`).catch(() => null))?.meta ?? null;
  }
  const prs = {
    /**
     * GET /api/job/:slug/pr/:n: the line and the GitHub read, from the warm cache (Task 21 adds the comment rows).
     * readIfOld (the page opening a job, ?read=old): GitHub is read too, in the background, when the last read is
     * over two minutes old; the answer never waits for it.
     */
    async view(slug, n, { readIfOld = false } = {}) {
      const p = await jobPages.page(slug, null);
      const line = (p.prs ?? []).find((l) => l.n === n) ?? null;
      if (!line) throw new HttpError(404, 'This job has no such pull request line.');
      const reading = readIfOld && readDue(flow.view().github);
      if (reading) prRead(slug);
      // Task 21: the comment rows, from the same cache entry (a body, never in the payload).
      const body = await prBody(slug, n);
      return { n, line, github: p.github ?? null, rows: body?.rows ?? [], checks: body?.checks ?? [], verdict: body?.verdict ?? null, readAt: body?.readAt ?? null, problem: body?.problem ?? null, number: body?.number ?? line.number ?? null, reading };
    },
    /**
     * Task 21. POST …/pr/:n/fix { ids } (Fix these) and …/ask { ids } (What is he asking?): one prepared message
     * quoting each ticked comment goes to the Foreman, as his own message; Fix these marks them Fixing, and a
     * pr-feedback card waiting on one of them goes (the Desk never asks again). Only rows the page showed.
     */
    async comments(slug, n, what, { ids = [], confirmNoTerminal = false } = {}) {
      const f = await jobOf(slug);
      const body = await prBody(slug, n);
      const rows = ids.map((id) => body?.rows?.find((r) => r.id === id) ?? null);
      if (!rows.length || rows.some((r) => !r)) throw new HttpError(409, 'Those comments moved on since you looked: read the PR again. Nothing was sent.', { code: 'pr-moved' });
      const number = body.number;
      if (what === 'leave') {
        await markRows(f.dir, number, Object.fromEntries(rows.map((r) => [r.id, { state: 'left', why: 'you left it' }])));
        await state.audit({ action: 'pr-comments', what, featureDir: f.dir, slug: f.slug, pr: n, ids });
        jobPages.touch(slug);
        return { ok: true, left: ids.length };
      }
      const text = (what === 'fix' ? fixMessage : askMessage)(rows, { label: `PR #${n}`, number });
      const drive = await driveState(f);
      const out = sendPlan(f, drive, { confirmNoTerminal }, text);
      // Marked before the send, so the Foreman's answer is always newer than the mark.
      const at = new Date().toISOString();
      const run = await startSend(f, out, { kind: 'message' });
      if (what === 'fix') {
        await markRows(f.dir, number, Object.fromEntries(rows.map((r) => [r.id, { state: 'fixing' }])), at);
        const record = await readFeedback(f.dir);
        for (const r of rows) {
          const key = commentKey({ number }, r.id);
          const card = driver.feedbackCardFor?.(f.dir, key);
          if (card) driver.dropFeedbackCard(card.id, 'page');
          if (['waiting', 'queued'].includes(record.items[key]?.state)) await noteFeedback(f.dir, key, { state: 'sent' });
        }
      }
      await state.audit({ action: 'pr-comments', what, featureDir: f.dir, slug: f.slug, pr: n, ids, runId: run.id });
      await markActed(f.dir);
      invalidate();
      jobPages.touch(slug);
      return { ok: true, sent: true, text, run };
    },
    /** Task 21. POST …/pr/:n/fix-check { name } (Fix it): the failed check's failing lines go to the Foreman; it shows Fixing. */
    async fixCheck(slug, n, { name, confirmNoTerminal = false } = {}) {
      const f = await jobOf(slug);
      const body = await prBody(slug, n);
      const check = body?.checks?.find((c) => c.name === name) ?? null;
      if (!check) throw new HttpError(409, 'That check isn’t failing any more: read the PR again. Nothing was sent.', { code: 'pr-moved' });
      const text = checkMessage(check, { label: `PR #${n}`, number: body.number });
      const out = sendPlan(f, await driveState(f), { confirmNoTerminal }, text);
      const at = new Date().toISOString();
      const run = await startSend(f, out, { kind: 'message' });
      await markCheck(f.dir, body.number, check, 'fixing', at);
      await state.audit({ action: 'pr-comments', what: 'fix-check', featureDir: f.dir, slug: f.slug, pr: n, check: check.name, runId: run.id });
      await markActed(f.dir);
      invalidate();
      jobPages.touch(slug);
      return { ok: true, sent: true, text, run };
    },
    /**
     * Task 21. POST …/pr/:n/reply { id, body } (Post it): his reply, as he edited it, posted on GitHub through
     * lib/gh-write.js with his yes made here, answering his click: in the thread for a line comment, else on the PR
     * quoting the comment. The row then says Posted.
     */
    async reply(slug, n, { id, body: text }) {
      // Once per comment, taken before anything is read: a second click (or a page that hasn't caught up yet) never
      // posts it again, however the two requests interleave.
      const key = `${slug}\0${n}\0${id}`;
      if (prPosting.has(key)) throw new HttpError(409, 'That reply is posted already. Nothing was posted again.', { code: 'already-posted' });
      prPosting.add(key);
      try {
        const f = await jobOf(slug);
        const body = await prBody(slug, n);
        const row = body?.rows?.find((r) => r.id === id) ?? null;
        if (!row) throw new HttpError(409, 'That comment moved on since you looked: read the PR again. Nothing was posted.', { code: 'pr-moved' });
        if (row.round) throw new HttpError(409, 'This reply goes with Push the fixes (the review round’s Send back). Nothing was posted.', { code: 'in-round' });
        if (!ghWrites) throw new HttpError(409, `${PRODUCT} can’t write to GitHub here. Copy the reply and post it on GitHub.`, { code: 'no-writer' });
        const kept = (await readKept(f.dir)).prs[body.number]?.rows?.[id] ?? null;
        const postedSince = Boolean(kept?.reply?.posted) && (Date.parse(kept.at ?? '') || 0) >= (Date.parse(row.markAt ?? '') || 0);
        if (row.reply?.posted || postedSince) throw new HttpError(409, 'That reply is posted already. Nothing was posted again.', { code: 'already-posted' });
        const facts = await prFactsOf(f);
        const repo = facts.repo?.org?.slug ?? facts.repo?.fork?.slug ?? null;
        const githubId = Number(String(row.id).slice(1));
        let res;
        try {
          // His words exactly: in the thread for a line comment, else a PR comment with nothing put in front.
          res = await ghWrites.reply({
            yes: ghYes({ what: `Post your reply to ${row.author}’s comment on PR #${n}` }), featureDir: f.dir, slug: f.slug, repo, number: body.number,
            comment: { type: row.kind === 'line' ? 'line' : 'issue', id: githubId }, body: text,
          });
        } catch (err) {
          if (err instanceof WriteRefused) throw new HttpError(409, err.message, { code: err.code });
          throw err;
        }
        if (!res.ok) throw new HttpError(502, `GitHub didn’t take the reply: ${res.err ?? 'it failed'}. Nothing was posted.`, { code: 'gh-failed' });
        const postId = Number.isInteger(res.posted) ? `${row.kind === 'line' ? 'c' : 'i'}${res.posted}` : null;
        await markPosted(f.dir, body.number, row.id, { state: row.state === 'new' || row.state === 'fixing' ? 'answered' : row.state, commit: row.commit, why: row.why, reply: { draft: text, posted: text } }, postId);
        await markActed(f.dir);
        jobPages.touch(slug);
        return { ok: true, posted: text };
      } finally {
        prPosting.delete(key);
      }
    },
    /** POST …/pr/:n/draft { id, body }: his edit of a review round's drafted reply, kept in the round (it goes with Push the fixes). */
    async draft(slug, n, { id, body: text }) {
      const body = await prBody(slug, n);
      const row = body?.rows?.find((r) => r.id === id) ?? null;
      if (!row?.round) throw new HttpError(409, 'Only a review round’s reply is kept here: copy or post the others.', { code: 'not-in-round' });
      try { await reviewRounds.act(slug, 'item', { id, reply: text }); } catch (err) { if (err instanceof ReviewRefused) throw new HttpError(err.status, err.message); throw err; }
      jobPages.touch(slug);
      return { ok: true };
    },
    /** POST …/pr/:n/pull: read GitHub now (Pull now). */
    async pull(slug) {
      await jobPages.page(slug, null); // the job is known from the page's cache: no load of every job (and every agent's log)
      prRead(slug);
      return { reading: true };
    },
    /**
     * POST …/pr/:n/go { id, check }: his yes. The line is built again now; only when it gives the same action
     * and sentence (check) does the sentence go to the Foreman, as a nudge's does. Refused in plain words otherwise.
     */
    async go(slug, n, body = {}) {
      // One yes at a time per job, taken before anything is read: a second click while the first is on its way
      // (a review round's Send back starts after several reads) is refused, never run twice.
      if (prGoing.has(slug)) throw new HttpError(409, 'That is on its way already. Nothing was sent again.', { code: 'pr-sent' });
      prGoing.add(slug);
      try {
        return await goOnce(slug, n, body);
      } finally {
        prGoing.delete(slug);
      }
    },
  };
  /** prs.go's work, once its per-job guard is taken. */
  async function goOnce(slug, n, body) {
    {
      const f = await jobOf(slug);
      const facts = await prFactsOf(f);
      const line = prLines({ ...facts, rows: prRows(f.prs, facts.lane) }).lines.find((l) => l.n === n) ?? null;
      const next = line?.next ?? null;
      if (!next || next.id !== body.id || next.check !== body.check) {
        const sent = line?.why === 'Sent to the Foreman';
        throw new HttpError(409, sent ? 'That was already sent to the Foreman. Nothing was sent again.' : 'That PR moved on since you looked: read its line again. Nothing was sent.', { code: sent ? 'pr-sent' : 'pr-moved' });
      }
      // Task 21: a review round ready to send back: Push the fixes is the round's own Send back (lib/review-round.js:
      // push, replies, resolve, ask again), every write through lib/gh-write.js with the yes made there, on this click.
      // The plan it runs is the one his click confirmed (expect: the steps' words, as shown); his edits of the round's
      // drafted replies (the PR view's textareas) go in first, so what is posted is what he left there.
      if (next.round) {
        try {
          const shown = facts.round?.steps ?? [];
          let expect = shown;
          const edits = Object.entries(body.replies ?? {});
          for (const [id, text] of edits) await reviewRounds.act(slug, 'item', { id, reply: text });
          if (edits.length) {
            // His edits can give a reply to a comment that had none, which moves the replies step's count: the plan is
            // read again, and it must be the one he saw in every other step (or nothing runs).
            const after = (await reviewRounds.planFor(slug).catch(() => null))?.steps ?? null;
            if (!after || JSON.stringify(stepsBesideReplies(after)) !== JSON.stringify(stepsBesideReplies(shown))) {
              throw new HttpError(409, 'The round’s steps changed since you looked: read them again. Nothing was sent.', { code: 'pr-moved' });
            }
            expect = after;
          }
          await reviewRounds.act(slug, 'send', { go: true, expect });
        } catch (err) { if (err instanceof ReviewRefused) throw new HttpError(err.status, err.message, err.code ? { code: err.code } : {}); throw err; }
        await state.audit({ action: 'pr-line', featureDir: f.dir, slug: f.slug, pr: n, id: next.id, round: true });
        await markActed(f.dir);
        jobPages.touch(slug);
        return { ok: true, sent: false, sendBack: true };
      }
      const drive = await driveState(f);
      const out = sendPlan(f, drive, { confirmNoTerminal: body.confirmNoTerminal === true }, next.sends);
      const run = await startSend(f, out, { kind: 'nudge' });
      // Tracked at once, and for a nudge's action (Open PR #2, Request review) as a nudge, so a reply that errors
      // (even one that ended while startSend still ran) gives the button back and the Desk its nudge.
      const entry = { runId: run.id, endedAt: null };
      if (!prSent.has(slug)) prSent.set(slug, new Map());
      prSent.get(slug).set(next.key, entry);
      const nudge = ACTION_NUDGE[next.id];
      const tracked = nudge ? { featureDir: f.dir, nudge, failed: false } : null;
      if (tracked) {
        nudgeRuns.set(run.id, tracked);
        const saved = await state.sessionFor(f.dir);
        const sent = Array.isArray(saved?.sentNudges) ? saved.sentNudges : [];
        await state.setSession(f.dir, { sentNudges: [...new Set([...sent, nudge])] });
      }
      const ended = runEnded(run.id);
      if (ended === 'error' || tracked?.failed) {
        prSent.get(slug)?.delete(next.key);
        if (tracked) { tracked.failed = true; await unsendNudge(f.dir, nudge); }
      } else if (ended && !entry.endedAt) {
        entry.endedAt = new Date().toISOString();
        prRead(slug);
      }
      await state.audit({ action: 'pr-line', featureDir: f.dir, slug: f.slug, pr: n, id: next.id, text: next.sends, runId: run.id });
      await markActed(f.dir);
      invalidate();
      jobPages.touch(slug);
      return { ok: true, sent: true, text: next.sends, run };
    }
  }

  /** What a watched folder's change does; `ignore` names the changes that do nothing. */
  function watchHandler(onFile = null, ignore = null) {
    return (type, filename) => { if (ignore?.(filename)) return; notifyChange(); onFile?.(type, filename); };
  }
  // Claude Code writes its logs many times a second while agents work. Their changes reach notifyChange
  // at most once every `everyMs` (the first at once), instead of once per write: a steady writer neither
  // rebuilds the job list after every short pause nor holds every other change back.
  function throttledChange(everyMs) {
    let last = 0;
    let timer = null;
    return () => {
      if (timer) return;
      timer = setTimeout(() => { timer = null; last = Date.now(); notifyChange(); }, Math.max(0, last + everyMs - Date.now()));
      timer.unref?.();
    };
  }
  function watch(dir, handler = watchHandler()) {
    try {
      fs.watch(dir, { recursive: true }, handler).on('error', () => {});
    } catch {
      console.warn(`Not watching ${dir} (missing or not supported); the page still refreshes every 30 seconds.`);
    }
  }


  // ---------- The integration board (packet Z): /api/integrate/* (lib/integrate.js) ----------
  // The packet worktrees of the repository this dashboard runs from, and "Merge next" into its main
  // checkout (INTEGRATE_ROOT overrides which repository). Its settings live in
  // ~/.starbase/integrate.json (STARBASE_DIR overrides the folder). Never pushes.
  //   GET  /api/integrate              the packets, the order, packets at once, the last result
  //   GET  /api/integrate/stream       the running step's output, live (server-sent events)
  //   POST /api/integrate/order        { order: ['Z', 'C', …] }  save the order
  //   POST /api/integrate/slots        { slots: 3 }              save "packets at once"
  //   POST /api/integrate/merge-next   start Merge next (202; the result comes on the stream)
  //   POST /api/integrate/run-tests    { id }  run both test suites in that packet's worktree (202)
  const integrator = new Integrator({
    root: integrateRoot,
    configDir: INTEGRATE_DIR,
    stateDirs: [...new Set([INTEGRATE_DIR, path.join(os.homedir(), OLD_STATE_FOLDER), state.dir])],
    // This dashboard's own runs count too: a job it is driving on that checkout.
    extraRunning: async (root) => {
      const r = driver.list().find((x) => ACTIVE_RUN.has(x.status) && x.cwd && !path.relative(root, x.cwd).startsWith('..') && !path.isAbsolute(path.relative(root, x.cwd)));
      return r ? { slug: r.slug ?? r.title ?? 'a job', dir: r.featureDir ?? null } : null;
    },
  });


  // ---------- Orbit: the Inbox (lib/orbit.js, lib/orbit-token.js) ----------
  // Portal Feedback tickets read with your own read-only token (ORBIT-479): every call to Orbit is a
  // GET. The token lives in the OS credential store (in demo mode, or with STARBASE_ORBIT_STORE=file,
  // in a 600 file in the state folder) and never in an answer, a record or the audit. The routes are
  // the site's (site/routes-orbit.js).
  const orbitStore = await tokenStore({ stateDir: state.dir, prefer: orbitStorePrefer });
  orbitStoreReady = orbitStore;
  let orbitUrl = null;
  const orbit = orbitClient({ baseUrl: () => orbitUrl, getToken: () => orbitStore.get() });
  const orbitInbox = new OrbitInbox({ client: orbit, orbitUrl: () => orbitUrl });
  if (testHooks && typeof testHooks === 'object') testHooks.orbitInbox = orbitInbox; // tests only, as the driver above

  // An Orbit refusal (lib/orbit.js OrbitError) as the answer the page has always had.
  const ORBIT_STATUS = { token: 400, settings: 400, 'not-found': 404, auth: 401, scope: 403, rate: 429 };
  const orbitHttpError = (err) => (err instanceof OrbitError ? new HttpError(ORBIT_STATUS[err.kind] ?? 502, err.message, { kind: err.kind, retryAfterMs: err.retryAfterMs ?? undefined }) : err);

  async function orbitSettings() {
    const o = (await state.getSettings()).orbit;
    return o && typeof o === 'object' ? o : {};
  }

  async function orbitStatus() {
    const o = await orbitSettings();
    const token = Boolean(await orbitStore.get().catch(() => null));
    const v = orbitInbox.view();
    const expired = Boolean(o.expiresAt && Date.parse(o.expiresAt) <= Date.now());
    return {
      tokenPresent: token, store: token ? orbitStore.kind : null, url: orbitUrl, savedAt: o.savedAt ?? null, expiresAt: o.expiresAt ?? null, expired,
      lastPoll: v.checkedAt, lastTryAt: v.lastTryAt, lastError: v.error, errorKind: v.errorKind, everyMs: v.everyMs, watchers: v.watchers, waitingMs: v.waitingMs,
      mcp: { name: MCP_NAME, file: CLAUDE_SETTINGS_FILE },
    };
  }

  /** Inbox rows with "you are already on this": the open job on the same ticket, if any. */
  async function withJobs(items, list = null) {
    const onTicket = await jobsByTicket(list ?? await features());
    return items.map((i) => {
      const job = onTicket.get(i.key) ?? null;
      // A next try is promised only while the ticket still fits the starter's own rule, its failed tries aside.
      const retryAt = startsByItself({ ...i, job }, autoStartSetting, null) ? autoStarter.failedRetryAt(i.key) : null;
      return { ...i, job, autoStartFailed: autoStarter.failedReason(i.key), ...(retryAt ? { autoStartRetryAt: retryAt } : {}) };
    });
  }


  // The suggested order for tickets Orbit has not ranked (lib/inbox-suggest.js): Haiku on this
  // computer, asked when the list changes and at most every 30 minutes. Settings → Workflow turns it off.
  // The demo, and a test that passes suggestAsk, use no model.
  let suggestOn = true;
  const suggestAsk = config.suggestAsk ?? (DEMO
    ? demoAsk
    : (input) => askHaiku(suggestPrompt(input), { queryFn, cliPath: claudePath, cwd: path.join(state.dir, 'inbox-suggest') }));
  // Not while Claude can't be used: its limit is reached or a warning about it shows (Auto start's rule too).
  const claudeHeld = () => limits.isLimited() || Boolean(limits.view().warning) || activeWarnings(planUsage.view()).length > 0;
  const suggester = new InboxSuggester({ ask: suggestAsk, enabled: () => suggestOn, paused: claudeHeld });
  limits.on('change', () => suggester.resume());
  planUsage.on('change', () => suggester.resume());

  /** The open jobs with a worktree, newest first, as the suggestion's "files already being changed". */
  async function suggestJobs() {
    const open = (await features()).filter((f) => f.worktree && !f.closed)
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
    const out = [];
    for (const f of open.slice(0, 8)) {
      const key = [...(await jobsByTicket([f])).keys()][0] ?? null;
      out.push({ title: f.title ?? f.slug, ticket: key, repo: f.repoPath ? path.basename(f.repoPath) : '', paths: (await changedPathsFor(f).catch(() => null)) ?? [] });
    }
    return out;
  }
  let considering = Promise.resolve();
  function considerSuggestion() {
    considering = considering.then(async () => {
      if (!suggestOn) return;
      const v = orbitInbox.view();
      // The open jobs' changed paths (git diff) are worked out only when a call is made (lib/inbox-suggest.js).
      suggester.consider({ items: await withJobs(v.items), rows: orbitInbox.rows, jobs: suggestJobs });
    }).catch((err) => console.error('inbox suggestion:', err.message));
  }
  orbitInbox.on('change', considerSuggestion);
  // The site link looks again when the ready suggestion changes (its answer, or switched off).
  let suggestSent = 'null';
  suggester.on('change', () => {
    const now = JSON.stringify(read.inboxSuggest());
    if (now === suggestSent) return;
    suggestSent = now;
    events.emit('inbox-suggest', null, { at: Date.now() });
  });
  function setSuggestOn(on) {
    suggestOn = on !== false;
    if (suggestOn) considerSuggestion(); else suggester.off();
  }

  // Auto start by tag (lib/auto-start.js): after each Inbox refresh, a ticket assigned to you with the
  // Orbit tag you wrote starts a job with Auto on, up to N at a time (ten unfinished at most), each ticket one job. A start that
  // failed and made nothing is tried again twice, ten minutes apart. It never runs
  // when the setting is off. The website can only change the setting (the auto-start command).
  let autoStartSetting = normalizeAutoStart(null);
  /** The setting as it is now; while it is on (with a tag: nothing starts without one), the Inbox is read every minute (lib/orbit.js). */
  function useAutoStart(raw) {
    autoStartSetting = normalizeAutoStart(raw);
    orbitInbox.setAutoWatch(autoStartSetting.on && Boolean(autoStartSetting.tag));
  }
  const autoPaused = () => {
    const meters = planUsage.view();
    return pausedFor({ orbitError: orbitInbox.view().error, limited: limits.isLimited(), warnings: activeWarnings(meters).length, reading: { enabled: meters.enabled, error: meters.error, checkedAt: meters.checkedAt } });
  };
  /** The places, { working, unfinished }: every open job's Auto record, whether the tag or he switched it on (countAuto). The starter and the snapshot both count with this. */
  function autoPlaces(list) { return countAuto(list.filter((f) => !f.closed).map((f) => f.auto)); }
  const autoStarter = new AutoStarter({
    file: path.join(state.dir, AUTO_START_FILE),
    setting: async () => autoStartSetting,
    inbox: () => orbitInbox.view(),
    paused: autoPaused,
    jobs: async (memory) => {
      const before = [...startingTickets.keys()]; // and again below: a start may end, or begin, while the list is read
      const list = await features();
      for (const f of list) {
        const key = (f.dir ? await statusTicketKey(f.dir) : null) ?? slugTicketKey(f.slug);
        if (key && fs.existsSync(f.dir)) hadTickets.add(key); // a start taken back while the list was read (takeBackStart) has no job
      }
      // The failed starts (and those a crash cut off) that must not be tried again: a folder here is, or may be, the
      // ticket's. Read from the disk, not from the job list (it may be a moment old). Few: those still to be tried again.
      const noRetry = await ticketsWithFolders({ featuresDir: FEATURES_DIR, entries: [...memory.failed.filter((e) => e.nextAt), ...memory.started.filter((e) => !e.slug)] });
      // A start in flight, its folder not made yet, counts too.
      return { ticketsWithJobs: new Set([...before, ...hadTickets, ...startingTickets.keys()]), ...autoPlaces(list), noRetry };
    },
    wake: () => runAutoStart(), // a failed start is due again
    start: async (item, tag) => {
      const out = await HANDLERS.start({
        description: `${item.key}: ${item.title}`, ticket: { key: item.key, title: item.title, url: item.url },
        kind: item.type === 'bug' ? 'bug' : 'feature', options: { auto: true },
      }, { autoStart: { tag } });
      await state.audit({ action: 'auto-start', key: item.key, tag, slug: out.slug });
      return { slug: out.slug };
    },
  });
  if (testHooks && typeof testHooks === 'object') testHooks.autoStarter = autoStarter; // tests only, as the driver above
  autoStarter.load().catch(() => {}); // the memory early: the queue knows what was started or failed before the first pass
  function runAutoStart() {
    testHooks?.autoStartAsked?.(); // tests only: a place may be free
    if (!autoStartSetting.on) { autoQueueMoved(); return; }
    autoStarter.run().catch((err) => console.error('auto start:', err.message)).finally(autoQueueMoved).catch((err) => console.error('auto queue:', err.message));
  }
  orbitInbox.on('change', runAutoStart);
  /** What the Inbox shows of it: the setting, and why it is paused (null when it is not). */
  const autoStartView = () => ({ ...autoStartSetting, paused: autoStartSetting.on ? autoPaused() ?? (autoStarter.memoryUnreadable() ? 'memory' : null) : null });
  // The Auto queue's inputs that no job's move announces: the Inbox's list, the setting, the paused reason and the starter's
  // memory. After each Inbox change and each starter pass, a change event (queue: true) when they differ from the last
  // look, so the pages read the snapshot's autoQueue again; none when nothing differs.
  let autoQueueSeen = null;
  function autoQueueMoved() {
    const now = JSON.stringify([orbitInbox.view().items, autoStartView(), autoStarter.failedList(), autoStarter.startedList(), autoStarter.hadJobList()]);
    if (now === autoQueueSeen) return;
    autoQueueSeen = now;
    events.emit('change', null, { at: Date.now(), queue: true });
  }
  // A pause from the plan-usage meters alone ('limit', 'limit-reading') changes the queue too.
  planUsage.on('change', () => { try { autoQueueMoved(); } catch (err) { console.error('auto queue:', err.message); } });

  /** Reads the saved address and starts the poller when there is a token. At start and after a save. */
  async function startOrbit() {
    const o = await orbitSettings();
    useAutoStart((await state.getSettings()).workflow?.autoStart);
    suggestOn = (await state.getSettings()).workflow?.inboxSuggest !== false;
    orbitUrl = o.url ? (() => { try { return normalizeOrbitUrl(o.url); } catch { return null; } })() : null;
    if (!orbitUrl && env.STARBASE_ORBIT_URL) { try { orbitUrl = normalizeOrbitUrl(env.STARBASE_ORBIT_URL); } catch { /* ignored: Settings says what is missing */ } }
    if (orbitUrl && await orbitStore.get().catch(() => null)) orbitInbox.start(); else orbitInbox.stop();
  }


  // ---------- Telemetry (packet T): usage.jsonl and /api/telemetry (lib/usage-log.js, lib/telemetry.js) ----------
  // One line per Foreman turn in usage.jsonl: who (the Starbase user), the Claude account, job,
  // ticket, stage, section, worker, model, tokens, cost and both plan meters. It lives in
  // ~/.starbase, or in the state folder when one is set (STARBASE_STATE_DIR, demo mode);
  // STARBASE_DIR overrides both. Nothing is sent anywhere.
  const usageLog = new UsageLog({ dir: usageDir({ stateDir: env.STARBASE_STATE_DIR || DEMO ? state.dir : null }) });
  const turnMeter = new TurnMeter();
  const usageUser = starbaseUser();
  const usageAccount = DEMO ? Promise.resolve(null) : claudeAccountId();
  const RUN_ENDED = new Set(['done', 'stopped', 'error', 'limited']);
  // One turn at a time, in order, so each one's cost is worked out after the one before is written.
  let usageChain = Promise.resolve();
  function logTurn(turn) {
    if (!turn) return;
    usageChain = usageChain.then(async () => {
      const f = turn.slug ? await featureBySlug(turn.slug).catch(() => null) : null;
      const dir = f?.dir ?? turn.featureDir ?? null;
      const status = dir ? await fsp.readFile(path.join(dir, 'status.json'), 'utf8').then(JSON.parse).catch(() => null) : null;
      const lines = turnLines(turn, {
        at: new Date().toISOString(), user: usageUser, account: await usageAccount,
        ticket: (dir ? await statusTicketKey(dir) : null) ?? slugTicketKey(turn.slug),
        stage: f?.stage ?? status?.stage ?? stageOfSlug(turn.slug),
        section: typeof status?.section === 'string' ? status.section : null,
        meters: planUsage.view(),
        sessionPrev: turn.runPrev === null ? await usageLog.sessionTotal(turn.sessionId) : null,
      });
      await usageLog.append(lines);
    }).catch((err) => console.error('usage log:', err.message));
  }
  driver.on('usage', (e) => logTurn(turnMeter.onMessage(e)));
  // The inbox suggestion's Haiku call: one line, no job, Claude Code's own cost.
  let suggestCalls = 0;
  suggester.onCall = ({ costUsd, tokens }) => logTurn({
    runId: `inbox-suggest-${Date.now()}-${++suggestCalls}`, slug: null, featureDir: null, sessionId: null, total: costUsd, runPrev: null,
    groups: [{ worker: 'inbox-suggest', agentType: null, model: SUGGEST_MODEL, tokens }],
  });
  // Your Claude Code use outside this app (packet U, lib/claude-code-usage.js): this computer's
  // Claude Code logs, read for usage numbers only, in the background, cached in the state folder.
  // Never in the demo. The first read starts a little after the dashboard does (when the setting
  // is on), so Telemetry rarely has to say it is still reading.
  const claudeCodeUsage = DEMO ? null : new ClaudeCodeUsage({ projectsDir: PROJECTS_DIR, stateDir: state.dir, user: usageUser });
  if (claudeCodeUsage) setTimeout(() => { claudeCodeSetting(state.dir).then((s) => { if (s.count) claudeCodeUsage.poke(); }, () => {}); }, 20_000).unref();
  // This app's own Claude sessions and job worktrees, left out of "your Claude Code use outside the app".
  async function ownJobs(lines, list) {
    const sessions = new Set([
      ...lines.map((l) => l.session), ...list.flatMap((f) => f.sessionIds ?? []),
      ...Object.values(await state.allSessions()).map((x) => x?.sessionId), ...driver.list().map((r) => r.sessionId),
    ].filter(Boolean));
    const dirs = list.flatMap((f) => [f.worktree, f.statusWorktree]).filter(Boolean);
    return { sessions, dirs };
  }
  // A reply stopped before its result: what it used so far is a turn too (an estimate).
  driver.on('run', (run) => { if (RUN_ENDED.has(run.status)) logTurn(turnMeter.forget(run.id, run)); });
  // A reply ended: the message waiting for the Foreman goes now (lib/queued.js, the job page's R8).
  // Not after a plain stop (Pause, Take over, a stop before Done): kept until his Send. Stop it and send now sends it;
  // a usage-limit pause is the limit's (held back with its why); Starbase stopping leaves it for the next start.
  driver.on('run', (run) => {
    if (!RUN_ENDED.has(run.status) || !run.featureDir) return;
    const asked = sendAfterStop.delete(run.id);
    if (run.status === 'stopped' && !asked && run.stopReason !== 'usage-limit') {
      if (!stopping) keepAfterStop(run.featureDir).catch(() => {});
      return;
    }
    if (asked && waitingMessages.get(run.featureDir)) {
      waitingMessages.release(run.featureDir).then(() => flushWaiting(run.featureDir, { asked: true })).catch(() => {});
      return;
    }
    flushWaiting(run.featureDir).catch(() => {});
  });
  // A message held back when it was time to send (the job's lock, a terminal) is tried again when the job changes (the lock let go).
  on('thread', (slug) => {
    const dir = waitingMessages.dirs().find((d) => path.basename(d) === slug && waitingMessages.get(d)?.why);
    if (!dir) return;
    let held = null;
    try { held = heldElsewhere(dir); } catch { held = null; }
    if (!held) flushWaiting(dir).catch(() => {}); // still held: nothing to try (a terminal at work changes the folder often)
  });
  // The usage limit lifted: messages it held go.
  limits.on('change', () => { if (!limits.isLimited() && waitingMessages.dirs().length) flushAllWaiting().catch(() => {}); });


  // ---------- Commands (lib/protocol.js): every change the site asks for ----------
  // Each handler is the code its route ran before the split, with the command in place of the
  // request body. The site has already checked the request's shape (and, for the gate card, read
  // it with readGateBody), so a refusal here is about the job: the same status and words as before.

  const jobOf = async (slug) => {
    const f = await featureBySlug(slug);
    if (!f) throw new HttpError(404, 'No job by that name.');
    return f;
  };

  /**
   * Carry on a reply a restart paused, or one he paused with Stop (the `resume` command). by 'auto' (Auto's pass only, never a
   * request): a reply a crash cut off, the one cutOffId names, and no other; it is noted as Starbase's (via 'auto').
   */
  async function resumeCut(f, { via = 'page', by = 'you', cutOffId = null } = {}) {
    const auto = by === 'auto';
    const p = restartPaused.get(f.dir) ?? null;
    const drive = await driveState(f);
    if (drive.mode === 'running') throw new HttpError(409, 'The Foreman is already working on this job.', auto ? { code: 'busy' } : {});
    if (auto && waitsFirst(f.dir)) throw new HttpError(409, 'Something waits to go to the Foreman first.', { code: 'busy' });
    const stoppedHere = !auto && drive.mode === 'workshop' && runEnds[f.dir]?.status === 'stopped';
    if ((!p && !stoppedHere) || (auto && (p.how !== 'crash' || (p.runId ?? p.at) !== cutOffId))) throw new HttpError(409, 'This job isn’t paused, so there is nothing to resume. Send the Foreman a message instead.', { code: 'not-paused' });
    const out = sendPlan(f, drive, { model: p?.model ?? null }, RESTART_TEXT);
    if (p?.sessionId) Object.assign(out, { sessionId: p.sessionId, text: RESTART_TEXT, cwd: knownWorkspace(f.auto)?.worktree ?? p.cwd ?? out.cwd });
    if (!out.sessionId) throw new HttpError(409, 'This job has no Foreman session to carry on. Send the Foreman a message instead.', { code: 'no-session' });
    if (!p) out.text = 'Carry on from where you were.';
    const run = await startSend(f, out, { kind: RESUME_KIND, by });
    restartPaused.delete(f.dir);
    await state.audit({ action: 'resumed', featureDir: f.dir, slug: f.slug, runId: run.id, sessionId: out.sessionId, via: auto ? 'auto' : via });
    return { ok: true, run };
  }

  /** The gate card's decision (approve, send-back, stop, or its own message): POST /api/job/:slug/gate. */
  async function gateDecision(kind, body, { by = 'you' } = {}) {
    // A decision from the gate card: answers, verdicts, next-step chips and a note, composed into
    // the reply here (composeReply, as the page previews it; or the text you edited, for "Edit, then
    // approve"). Chips that change an option patch
    // options.json first. With a reply in progress nothing is sent: the text comes back for the
    // composer to hold. With the usage limit reached, startAfterReset holds it until the reset.
    // `by` comes only from code (Auto's pass), never from a request. A reply Auto sends is read fresh,
    // carries no chips and no edited text, and is never held for the usage limit.
    const auto = by === 'auto';
    if (auto) invalidate();
    const f = await jobOf(body.slug);
    if (restarting.has(f.dir)) throw new HttpError(409, BEING_RESTARTED);
    const g = { kind, briefNumber: body.briefNumber ?? null, note: body.note ?? '', answers: body.answers ?? {}, verdicts: body.verdicts ?? {}, chips: auto ? [] : body.chips ?? [], edited: auto ? null : body.text ?? null, startAfterReset: !auto && body.startAfterReset === true };
    // Answers, verdicts and chips for an older brief mustn't land on the new brief's questions; only
    // a stop goes through whichever brief is current.
    if (g.kind !== 'stop' && g.briefNumber) staleBriefCheck(f, g.briefNumber);
    // An approval of a spec or plan that changed since the card was raised approves something you
    // haven't seen: refused, as the card greys out (gate.stale).
    if (g.kind === 'approve' && gateNow(f)?.stale) {
      throw new HttpError(409, 'The spec or plan changed since this card was shown. Nothing was sent; read the new version, then decide.', { code: 'stale-gate' });
    }
    // A level chip names the level the job is at now (the server's word, not the page's).
    const level = Number.isInteger(f.options?.level) ? f.options.level : null;
    if (level === null && g.chips.some((c) => c?.kind === 'level')) throw new HttpError(400, 'Pick a level for this job first.');
    const chips = cleanChips(g.chips.map((c) => (c?.kind === 'level' ? { ...c, was: level } : c)));
    // A message needs something of yours in it (the reply would otherwise only list open decisions).
    if (g.kind === 'message' && !g.note.trim() && !chips.length && !Object.keys(g.answers).length && !Object.keys(g.verdicts).length) throw new HttpError(400, 'The message is empty.');
    const options = auto ? null : chipOptions(f.options, chips);
    // Auto's note is labelled lines already (runner/auto.js), the mark last: each line is put on one
    // line here again, and the mark goes after everything else, so it is the last line of the reply.
    const autoLines = auto ? String(g.note).split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l && l !== AUTO_MARK) : [];
    const composed = composeReply({ kind: g.kind, status: present(statusForCompose(f)), answers: g.answers, verdicts: g.verdicts, note: auto ? '' : g.note, chips });
    const text = g.edited ?? (auto ? [composed, ...autoLines, AUTO_MARK].join('\n') : composed);
    if (!text) throw new HttpError(400, 'The message is empty.');
    const reply = { ok: true, text, chipsDropped: g.chips.length - chips.length, ...(options ? { options, summary: describeOptions(options) } : {}) };
    const drive = await driveState(f);
    // Auto never queues, and never answers ahead of his message waiting for the Foreman: that goes first.
    // A message that can't go now (kept after a stop, held back, moved to the box) is his instead: Auto's pass
    // reads it as his message (autoJobs waitingHeld → yours now) or, moved to the box, runs its rules as usual.
    const waits = waitingMessages.get(f.dir);
    if (auto && drive.mode !== 'running' && (flushing.has(f.dir) || (waits && !waits.why))) throw new HttpError(409, 'Your message waiting for the Foreman goes first.', { code: 'busy' });
    if (drive.mode === 'running') {
      if (auto) throw new HttpError(409, 'The Foreman is still working on your last message. Wait for it, or pause it first.', { code: 'busy' });
      await saveChipOptions(f, options);
      return { ...reply, sent: false, queued: false, message: `The Foreman is still working on a reply, so nothing was sent${options ? '. The option changes are saved and apply from its next stage' : ''}. Send this text once the reply is done.` };
    }
    // Auto's reply is never parked for the limit: refused as "limited", and Auto keeps its answer and sends it on a later pass.
    if (auto && limits.isLimited()) throw new HttpError(409, limitMessage(), { code: 'limited' });
    const hold = g.startAfterReset && body.despiteLimit !== true && limits.isLimited();
    const out = sendPlan(f, drive, body, text, { holding: hold });
    if (!auto) await saveChipOptions(f, options);
    if (hold) {
      const held = await limits.hold({ featureDir: f.dir, slug: f.slug, title: f.title, cwd: out.cwd, sessionId: out.sessionId, model: out.model, additionalDirectories: await readDirsFor(f) }, { text: out.text, kind: g.kind, gateBrief: g.briefNumber });
      await state.audit({ action: 'send-held', featureDir: f.dir, slug: f.slug, kind: g.kind, text, autoResume: held.autoResume, resetsAt: held.resetsAt, ...(g.briefNumber ? { gateBrief: g.briefNumber } : {}) });
      await reopenIfClosed(f);
      invalidate();
      await markActed(f.dir); // his, held for the limit: he has acted
      await clearTooBig(f.dir);
      const when = new Date(held.resetsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      return { ...reply, sent: false, held: true, resetsAt: held.resetsAt, message: held.autoResume ? `Held: it goes to the Foreman when Claude’s usage limit resets (around ${when}).` : `Held: it goes to the Foreman when you press “Carry on now” after Claude’s usage limit resets (around ${when}).` };
    }
    const run = await startSend(f, out, { kind: g.kind, gateBrief: g.briefNumber, by });
    if (!auto) await markActed(f.dir); // his Go, Send back, stop or message
    if (!auto) await clearTooBig(f.dir);
    return { ...reply, sent: true, run };
  }

  /**
   * Takes back what a start made before it failed, for any new job whose folder that start made itself and whose reply never
   * started (`replied`): its private folder moves to where a restart puts an old one (<features>/.restarted/<slug>-<date>;
   * nothing is deleted) and the record is as it was before. A locked job's worktree and branches stay: the next try takes
   * them up. Never a folder another process holds (the driver refused, or a live lock is in it), nor one with anything in it
   * the start does not write, nor with a message of his waiting for it. The last look and the move are one step, so no reply
   * of this Starbase can start in between. Returns whether it was taken back.
   */
  async function takeBackStart({ featureDir, slug, recordBefore, replied, err }) {
    if (err instanceof JobLocked) return false;
    let movedTo = null;
    try {
      const archiveRoot = path.join(FEATURES_DIR, '.restarted');
      await fsp.mkdir(archiveRoot, { recursive: true });
      movedTo = planRestart({ slug, branch: null, worktree: null, archiveRoot }, { today: dated(), existingArchives: (await fsp.readdir(archiveRoot)).map((n) => path.join(archiveRoot, n)) }).archiveDir;
      const onlyItsOwn = fs.readdirSync(featureDir, { withFileTypes: true }).every((e) => e.isFile() && START_WRITES.has(e.name));
      if (replied() || !onlyItsOwn || heldElsewhere(featureDir) || limits.entriesFor(featureDir).length || waitingMessages.get(featureDir)) return false;
      fs.renameSync(featureDir, movedTo);
    } catch (e) {
      console.warn(`The folder of a start that failed (${slug}) was not moved away: ${e.message}`);
      return false;
    }
    invalidate();
    try {
      await autoLocked(featureDir, async () => {
        const plain = (r) => { const { updatedAt: _at, ...rest } = r ?? {}; return rest; }; // eslint-disable-line no-unused-vars
        if (JSON.stringify(plain(await state.sessionFor(featureDir))) === JSON.stringify(plain(recordBefore))) return;
        await state.clearSession(featureDir);
        if (recordBefore) await state.setSession(featureDir, plain(recordBefore));
      });
    } catch (e) {
      console.warn(`The record of a start that failed (${slug}) was not taken out: ${e.message}`);
      return false;
    } finally {
      await state.audit({ action: 'start-taken-back', featureDir, slug, movedTo, error: String(err?.message ?? err).slice(0, 500) }).catch(() => {});
      invalidate();
    }
    return true;
  }

  const HANDLERS = {
    // POST /api/jobs: a new job.
    // `internal` is only ever passed by Auto start and the restart (never from a request): { autoStart: { tag } } turns Auto
    // on by that tag; { restartOf: featureDir } is the job a restart starts again, whose name the new job keeps, and
    // lockedBefore: true when that job was ever locked: the new one starts locked too, whatever Auto says (third look, G);
    // laneBefore: that job's lane_decided, kept when the new read of the ticket gives no severity (lib/lane.js restartLane).
    async start(body, internal = {}) {
      const description = str(body.description, 600).replace(/\s+/g, ' ').trim();
      if (description.length < 4) throw new HttpError(400, 'Describe the job in a few words.');
      if (limits.isLimited() && body.despiteLimit !== true) throw new HttpError(409, limitMessage(), { code: 'limited' });
      // A ticket's Start from the hosted site names no folder (the site doesn't know this laptop's):
      // the registered repository for Orbit's tickets (lib/repos.js ticketRepo).
      let repoPath = str(body.repoPath, 1000);
      // The site's Start form names a repository this laptop registered, by its name. The laptop
      // matches it itself; a name it doesn't know (or two share) fails the start.
      if (!repoPath && typeof body.repo === 'string' && body.repo) {
        repoPath = await repoByName(local.registry, body.repo);
        if (!repoPath) throw new HttpError(400, `This laptop doesn't have a repository called "${body.repo.slice(0, 100)}". Pick another in the form.`);
      }
      if (!repoPath && body.ticket) {
        repoPath = await ticketRepo(local.registry);
        if (!repoPath) throw new HttpError(400, 'This laptop doesn’t know which repository a ticket’s job goes in. Add the repository in Settings → Repos on the laptop, then press Start again.');
      }
      const repo = await checkRepo(repoPath);
      if (!repo.ok) throw new HttpError(400, repo.reason);
      let options;
      // A new job starts with Settings → Workflow's screens and clarify defaults, unless you chose here.
      const kind = body.kind === 'bug' ? 'bug' : 'feature';
      try { options = normalizeOptions(body.options ?? {}, { workflow: (await state.getSettings()).workflow, kind }); } catch (err) { throw new HttpError(400, err.message); }
      // The one you picked, else the job's models.foreman, else Opus: never Fable because the job is L3.
      const model = foremanModel(body.model, options, MODELS.map((x) => x.id));
      // Started from an Orbit ticket (the Inbox's Start, or a key typed in New job): the job, its folder
      // (orbit-<n>-<short-title>) and its branch share the ticket's key (lib/options.js, plan D1).
      let ticket = null;
      try { ticket = normalizeTicket(body.ticket); } catch (err) { throw new HttpError(400, err.message); }
      // His own name for a ticket's folder and branch (the New job form), checked before anything is made. A start
      // with no ticket takes no name.
      // A blank name (empty, or only white space) is no name: the laptop names the job itself.
      const nameGiven = Boolean(ticket) && body.name !== undefined && body.name !== null && !(typeof body.name === 'string' && !body.name.trim());
      const ownNamed = nameGiven ? ownName(body.name) : null;
      if (nameGiven && !ownNamed) throw new HttpError(400, NAME_PROBLEM);
      // One ticket, one start at a time (startingTickets): held from here until the start ends, whichever way. A second
      // Start of a ticket that is starting, his or Auto's, is refused: the check and the hold are one step, so of two that
      // come together only the first goes on. Auto's is refused too when the ticket got a job since its pass looked. Its
      // starter reads the code 'starting' as put off, not failed. A restart is neither held nor refused.
      const holds = Boolean(ticket) && !internal.restartOf;
      if (holds && (startingTickets.has(ticket.key) || (internal.autoStart && hadTickets.has(ticket.key)))) {
        throw new HttpError(409, `A job for ${ticket.key} is starting right now. It will show in a few seconds.`, internal.autoStart ? { code: 'starting' } : undefined);
      }
      if (holds) holdTicket(ticket.key);
      const hadBefore = Boolean(ticket) && hadTickets.has(ticket.key); // a job of its own before this start
      let from = null;
      let sessionId = null;
      let cwd = repo.path;
      let profile = null;
      let named = null;
      let slug;
      try {
        // Starting from a past conversation: a fresh Foreman reads an extract of it (history.md), or
        // a copy of the conversation itself becomes the Foreman (the original is never changed).
        if (body.fromSession) {
          const id = str(body.fromSession.id, 40);
          const mode = body.fromSession.mode === 'continue' ? 'continue' : 'summary';
          const d = /^[0-9a-f-]{36}$/.test(id) ? await history.detail(id, await historyContext()) : null;
          if (!d) throw new HttpError(400, 'That conversation isn’t there any more, or has nothing in it.');
          from = { id: d.id, chain: d.chain, mode, branch: d.branch ?? null, cwd: d.cwd ?? null, title: d.title };
          if (mode === 'continue') {
            if (DEMO || PROJECTS_DIR !== path.join(CLAUDE_DIR, 'projects')) throw new HttpError(400, 'Continuing a conversation only works with your real Claude Code history. Use “Fresh Foreman with a summary” instead.');
            if (!d.cwd || !fs.existsSync(d.cwd)) throw new HttpError(400, `The folder that conversation ran in (${d.cwd ?? 'unknown'}) isn’t there any more, so it can’t be continued. Use “Fresh Foreman with a summary” instead.`);
            // The continued conversation runs where it ran before, so that must be inside the job's repository.
            if (!isInside(d.cwd, repo.path)) throw new HttpError(400, `That conversation ran in ${d.cwd}, which isn’t inside ${repo.path}. Pick that repository, or use “Fresh Foreman with a summary”.`);
            const { forkSession } = await import('@anthropic-ai/claude-agent-sdk');
            sessionId = (await forkSession(d.id, { dir: d.cwd, title: `${d.title} (${PRODUCT})` })).sessionId;
            cwd = d.cwd;
            from.forkedTo = sessionId;
          }
          from.detail = d;
        }
        // The repository's profile names a ticket's folder and branch (lib/profile.js); none: the general case.
        const hit = ticket ? await local.registry.profileFor(repo.path).catch(() => null) : null;
        profile = hit?.ok ? hit.profile : null;
        // A ticket's short name (lib/branch-name.js) fills the slug's and the branch's {title}: his own; on a restart the
        // old job's (it keeps its folder and branch); else the model's, checked by code. None: today's short title.
        if (ticket) {
          const kept = internal.restartOf ? await keptName(internal.restartOf, ticket, profile) : null;
          const asked = ownNamed || internal.restartOf ? null : await modelName({ ticket, description });
          named = ownNamed ? { name: ownNamed, by: 'you' } : kept ? { name: kept, by: 'kept' } : asked ? { name: asked, by: 'model' } : { name: null, by: 'title' };
        }
        slug = await uniqueSlug(ticket ? ticketSlug(ticket, profile, { name: named.name }) : slugify(description), { restartOf: internal.restartOf ?? null });
      } catch (err) {
        if (holds) letGoTicket(ticket.key);
        throw err;
      }
      const featureDir = path.join(FEATURES_DIR, slug);
      let autoWritten = false;
      let started = false;
      let madeFolder = false;
      let takenBack = false;
      let autoOn = null;
      const runsBefore = new Set(driver.list().map((r) => r.id));
      const recordBefore = structuredClone(await state.sessionFor(featureDir).catch(() => null));
      // The lines of a job that started.
      const newJobLines = async () => {
        if (ticket) hadTickets.add(ticket.key);
        await state.audit({ action: 'new-job', featureDir, slug, repo: repo.path, model, description, options, fromSession: from ? { id: from.id, mode: from.mode, forkedTo: from.forkedTo } : undefined, ticket: ticket?.key });
        // Where a ticket's job's name came from: the model, you, the old job (a restart) or the title (today's rule).
        if (named) await state.audit({ action: 'name', featureDir, slug, name: named.name ?? shortTitle(ticket.title), by: named.by }).catch(() => {});
        if (autoOn) await auditAuto({ action: 'auto', what: 'on', by: autoOn.by, featureDir, slug, via: 'start', stage: null, asked: '', chose: '', why: '' });
      };
      try {
        const inAuto = options.auto === true && autoAllowed({ level: options.level }).ok;
        // The ticket is read once, before the branch is named: its severity decides the lane (lib/lane.js), and the same
        // read writes ticket.md below. Orbit being slow or down never stops a start: the severity is not known, and the job
        // goes in the release lane unless the start asked for the hotfix lane.
        const read = ticket ? await readTicket(orbit, ticket) : null;
        // A restart whose new read gives nothing to go on keeps the old job's lane (lib/lane.js restartLane). A job with no
        // ticket is never a hotfix.
        const decided = releaseLaneFor({ kind, severity: read?.facts?.severity ?? null, choice: options.lane, ticket: Boolean(ticket) });
        const lane = internal.restartOf ? restartLane(decided, internal.laneBefore) : decided;
        options = { ...options, lane_decided: lane };
        const branch = ticket ? ticketBranch(kind, slug, { profile, ticket, name: named.name, lane: lane.lane }) : ticketBranch(kind, slug, { lane: lane.lane });
        // The locked workspace, before anything of the job is written: a new session of a job that starts in Auto. Never a
        // continued conversation's (its session is kept by the folder it ran in). A failure is the start's, and the next
        // try takes up the worktree that is there.
        const inherits = internal.lockedBefore === true;
        if (inherits && (!lockedStarts || sessionId)) throw new HttpError(409, `This job ran in a locked workspace, and ${PRODUCT} can't start it again in one here, so it was not started again unlocked.`, { code: 'no-workspace' });
        const lock = (inherits || (inAuto && await locksNewJobs())) && !sessionId ? await makeWorkspace({ repo: repo.path, slug, featureDir, branch, lane: lane.lane }) : null;
        if (lock) cwd = lock.workspace.worktree;
        // The folder, before anything is written for it, and only if nobody else has made it since its name was picked (a
        // terminal's /feature, another copy of Starbase): theirs is never written in. A restart's is its own (lib/restart.js).
        if (!internal.restartOf) {
          await fsp.mkdir(FEATURES_DIR, { recursive: true });
          try { await fsp.mkdir(featureDir); } catch (err) {
            if (err?.code === 'EEXIST') throw new HttpError(409, `Another job made the folder ${slug} at the same moment, so this one did not start. Start it again.`);
            throw err;
          }
          madeFolder = true;
        }
        // The job's options go in its private folder (read before every stage) and in the first message.
        const { detail: fromDetail, ...fromRecord } = from ?? {};
        // Started in Auto (options.auto): its record first, so the Foreman's very first reply runs in
        // Auto's permission mode, and options.json says so with the record's time. Auto runs at every level.
        if (inAuto) {
          autoOn = autoRecord(null, { on: true, ...(internal.autoStart ? { by: 'tag', tag: internal.autoStart.tag } : { by: 'you' }), lock: lock?.workspace ?? null });
          await state.setSession(featureDir, { auto: autoOn });
          autoWritten = true;
        } else if (inherits && lock) {
          // Started again from a job that ran locked, with Auto off: the lock, and nothing of Auto's. Its worktree is fresh,
          // so it needs no swap (cleaned).
          autoOn = { ...autoRecord(null, { on: false }), locked: true, ...lock.workspace, cleaned: new Date().toISOString() };
          await state.setSession(featureDir, { auto: autoOn });
          autoWritten = true;
        }
        options = withAutoOf(options, autoOn);
        const optionsOut = from ? { ...options, from_session: fromRecord } : options;
        await writeOptions(featureDir, options, { title: description, repo: repo.path, kind, from_session: from ? fromRecord : undefined, ticket: ticket ?? undefined, branch: ticket || lock ? branch : undefined });
        // The ticket's safe details go in ticket.md before the Foreman's first message (lib/ticket-file.js).
        // Orbit being slow or down never stops a start: no file, and the message says so.
        let detailsRead = false;
        if (ticket) {
          if (read?.md) {
            try { await fsp.mkdir(featureDir, { recursive: true }); await writeFileAtomic(path.join(featureDir, TICKET_FILE), read.md, { mode: 0o600 }); detailsRead = true; } catch { /* the job starts without it */ }
          }
          // The lane decided above, in Starbase's own record too (Auto's rules read it there: lib/auto-rules.js ctx.lane).
          try { await state.setSession(featureDir, { lane: lane.lane }); } catch { /* not known: Auto keeps hotfix/ protected */ }
          // Who filed it and when, for the job page: kept in Starbase's own record, never in the job folder.
          if (read?.facts) {
            try { await state.setSession(featureDir, { ticketFacts: read.facts }); } catch { /* the page shows them as not known */ }
          }
        }
        // A ticket's job starts with a status.json of schema version 2 holding the ticket block.
        const fromTicket = ticket ? await startFromTicket(featureDir, { ticket, slug, title: description, kind, level: options.level, repo: repo.path, profile, detailsRead, name: named.name, lane: lane.lane }) : null;
        if (fromDetail) await fsp.writeFile(path.join(featureDir, 'history.md'), historyMarkdown(fromDetail), { mode: 0o600 });
        // The /feature (or /bugfix) command must come first in the message, or it doesn't run. A bug job
        // goes to /bugfix when that skill is installed; an older install still gets /feature with a note.
        await checkSkill();
        const conductor = conductorFor(kind);
        const tail = from?.mode === 'continue'
          ? `\n\nThis conversation is now a ${PRODUCT} job: carry it on through the feature workflow from here. Everything said earlier in it is background, not approval.`
          : '';
        const text = `${conductor} ${description}${kind === 'bug' && conductor === '/feature' ? ' (This is a bug fix.)' : ''} Private folder: ${featureDir}\n\nJob options (also in options.json in that folder; read it before every stage):\n${kind === 'bug' ? '- Kind: bug fix.\n' : ''}${describeOptions(ticket || lock ? { ...optionsOut, branch, kind } : { ...optionsOut, kind }).map((l) => `- ${l}`).join('\n')}${fromTicket ? `\n\n${fromTicket.brief}` : ''}${lock ? `\n\n${lock.words}` : ''}${tail}`;
        const run = await driver.start({ featureDir, slug, title: description, cwd, sessionId, model, text, kind, newJob: true, additionalDirectories: lock ? lockedDirs(lock.workspace, featureDir) : await readDirs() });
        started = true; // its folder and record stay, whatever fails after
        await newJobLines();
        invalidate();
        // Start on a ticket's row works as usual and clears "couldn't start by itself".
        if (ticket && !internal.autoStart) await autoStarter.clearFailed(ticket.key).catch(() => {});
        return { run, slug };
      } catch (err) {
        // Did a reply start all the same (the driver lists it, or someone's send to the new card did)? Then it is a job.
        const replied = () => started || driver.list().some((r) => r.featureDir === featureDir && !runsBefore.has(r.id));
        // The start failed and no reply ever started: what it made is taken back, so the same ticket can be started again
        // under the same name, in the same worktree. A restart takes its own start back (lib/restart.js).
        takenBack = madeFolder && await takeBackStart({ featureDir, slug, recordBefore, replied, err });
        // No job was left, so the ticket can be tried again. Last, after the move and invalidate: a pass with the old list
        // adds no folder that is gone. A job it had before this start still counts.
        if (takenBack && ticket && !hadBefore) hadTickets.delete(ticket.key);
        // A reply of his to the new card came first: it is a job, and its lines say so.
        if (!started && madeFolder && replied()) await newJobLines().catch((e) => console.warn(`The lines of a new job (${slug}) were not written: ${e.message}`));
        // Else, the Auto record it wrote (and options.json's mirror of it) is taken out again, so no job is left in Auto
        // that never started (nor was its `on` line written: that comes after the start).
        if (autoWritten && !takenBack && !replied()) {
          try { await state.setSession(featureDir, { auto: null }); } catch (e) { console.warn(`Auto: the record of a failed start (${slug}) not taken out: ${e.message}`); }
          try { await writeAutoOption(featureDir, { on: false, since: null }); } catch { /* no options.json yet */ }
        }
        throw err;
      } finally {
        startingSlugs.delete(slug);
        if (holds) letGoTicket(ticket.key);
        if (takenBack && ticket) runAutoStart(); // the ticket is free again: what the last pass saw of it is old
      }
    },

    // POST /api/jobs/name: the New job form's branch name for a ticket, { name, by, slug, branch, laneOpen?, hotfixBranch? }: the model's name
    // (else today's short title, by: 'title'), and the slug and branch a start would get right now. Nothing is held
    // or written; it answers within about five seconds whatever the model does. The demo asks no model.
    async name(body) {
      let ticket = null;
      try { ticket = normalizeTicket(body.ticket); } catch (err) { throw new HttpError(400, err.message); }
      if (!ticket) throw new HttpError(400, TICKET_KEY_PROBLEM);
      const avoid = body.avoid ?? [];
      if (!Array.isArray(avoid) || avoid.length > 5 || !avoid.every((a) => typeof a === 'string' && a.length <= 40)) throw new HttpError(400, 'Avoid: at most five names of at most 40 characters each.');
      let repoPath = str(body.repoPath, 1000);
      if (!repoPath) {
        repoPath = await ticketRepo(local.registry);
        if (!repoPath) throw new HttpError(400, 'This laptop doesn’t know which repository a ticket’s job goes in. Add the repository in Settings → Repos on the laptop, then press Start again.');
      }
      const repo = await checkRepo(repoPath);
      if (!repo.ok) throw new HttpError(400, repo.reason);
      const kind = body.kind === 'bug' ? 'bug' : 'feature';
      const hit = await local.registry.profileFor(repo.path).catch(() => null);
      const profile = hit?.ok ? hit.profile : null;
      const description = str(body.description, 600).replace(/\s+/g, ' ').trim() || null;
      // At most PREVIEWS_ASKING previews ask the model at once (each runs a Claude program); one more is answered from
      // the title at once. Starts are not counted and never wait on this.
      let asked = null;
      if (previewsAsking < PREVIEWS_ASKING) {
        previewsAsking++;
        try { asked = await modelName({ ticket, description, avoid }); } finally { previewsAsking--; }
      }
      const slug = await uniqueSlug(ticketSlug(ticket, profile, { name: asked }), { reserve: false });
      // The lane the start would decide (lib/lane.js): the form's choice, and the severity the Inbox row showed (Orbit is
      // not read here; the start reads it again and decides for itself).
      const lane = releaseLaneFor({ kind, severity: typeof body.severity === 'string' ? body.severity : null, choice: body.lane });
      // A bug whose severity the form doesn't know, on Auto: fix/ or hotfix/ is decided at the start, from the ticket's
      // severity. laneOpen says so, and hotfixBranch is the other name it may get.
      const laneOpen = laneUnsure(lane, kind);
      return {
        name: asked ?? shortTitle(ticket.title), by: asked ? 'model' : 'title', slug, branch: ticketBranch(kind, slug, { profile, ticket, name: asked, lane: lane.lane }),
        ...(laneOpen ? { laneOpen: true, hotfixBranch: ticketBranch(kind, slug, { profile, ticket, name: asked, lane: 'hotfix' }) } : {}),
      };
    },

    // POST /api/job/:slug/send (via 'box'), or the gate card's own message (via 'card').
    async reply(body) {
      if (body.via === 'card') return gateDecision('message', body);
      const f = await jobOf(body.slug);
      const text = body.text ?? '';
      if (!text) throw new HttpError(400, 'The message is empty.');
      // gateBrief: a gate reply composed while a reply was in progress (…/gate gave the text back) and
      // sent now; it still answers that brief, so it must still be the current one (as …/gate checks).
      const gateBrief = body.gateBrief ?? null;
      const kind = body.kind || 'message';
      if (gateBrief && kind !== 'stop') staleBriefCheck(f, gateBrief);
      const drive = await driveState(f);
      const out = sendPlan(f, drive, body, text);
      const run = await startSend(f, out, { kind, gateBrief });
      await markActed(f.dir); // his message, of any kind
      await clearTooBig(f.dir); // Run as a stack instead is one of these
      return { run };
    },
    // POST /api/job/:slug/send with queue (lib/queued.js, the job page's R8): while the Foreman works the message
    // waits (one per job; replace puts it in place of the one waiting, else a 409 names that one) and goes when
    // the reply ends. With nothing running it goes now, as a message from the box does. Never Auto's.
    async 'queue-message'(body) {
      const f = await jobOf(body.slug);
      const text = body.text ?? '';
      if (!text) throw new HttpError(400, 'The message is empty.');
      if (restarting.has(f.dir)) throw new HttpError(409, BEING_RESTARTED);
      if ((await driveState(f)).mode !== 'running') {
        return HANDLERS.reply({ slug: body.slug, via: 'box', text, kind: 'message', model: body.model ?? null, despiteLimit: body.despiteLimit, confirmNoTerminal: body.confirmNoTerminal });
      }
      let waiting;
      try {
        waiting = await waitingMessages.put(f.dir, { slug: f.slug, text, confirmNoTerminal: body.confirmNoTerminal === true }, { replace: body.replace === true });
      } catch (err) {
        if (!(err instanceof WaitingExists)) throw err;
        const first = err.waiting.text.length > 120 ? `${err.waiting.text.slice(0, 119)}…` : err.waiting.text;
        throw new HttpError(409, `A message is already waiting for the Foreman: “${first}” Replace it, or cancel it first.`, { code: 'waiting', waiting: err.waiting });
      }
      waitingMoved(f.slug);
      // The reply may have ended while it was saved: then it goes now.
      flushWaiting(f.dir).catch(() => {});
      return { ok: true, waiting };
    },
    // POST /api/job/:slug/waiting/send: his Send on a waiting message kept or held back: it goes now (or when the reply going ends).
    async 'send-waiting'(body) {
      const f = await jobOf(body.slug);
      if (!waitingMessages.get(f.dir)) return { ok: true, waiting: null };
      await waitingMessages.release(f.dir);
      waitingMoved(f.slug);
      await flushWaiting(f.dir, { asked: true });
      return { ok: true, waiting: waitingMessages.view(f.dir) };
    },
    // POST /api/runs/:id/stop with then: 'send-waiting' (Stop it and send now): the stopped end sends the waiting message.
    async 'stop-then-send'(body) {
      sendAfterStop.add(body.runId);
      try {
        return await HANDLERS.pause({ runId: body.runId });
      } catch (err) {
        sendAfterStop.delete(body.runId);
        throw err;
      }
    },
    // POST /api/job/:slug/waiting/cancel: the waiting message removed; text: its words (null when none waited).
    async 'cancel-waiting'(body) {
      const f = await jobOf(body.slug);
      const was = await waitingMessages.cancel(f.dir);
      if (was) waitingMoved(f.slug);
      return { ok: true, cancelled: Boolean(was), text: was?.text ?? null };
    },
    approve: (body) => gateDecision('approve', body),
    'send-back': (body) => gateDecision('changes', body),
    stop: (body) => gateDecision('stop', body),

    // POST /api/permissions/:id
    async allow(body) {
      const decision = body.scope === 'run' ? 'allow-run' : 'allow';
      const ship = shipCardDir(body.requestId);
      if (!(await driver.decide(body.requestId, { decision, note: body.note ?? '', answers: body.answers ?? null }))) throw new HttpError(404, 'That request was already answered or has expired.');
      await markActed(ship);
      return { ok: true };
    },
    async deny(body) {
      const ship = shipCardDir(body.requestId);
      if (!(await driver.decide(body.requestId, { decision: 'deny', note: body.note ?? '', answers: body.answers ?? null }))) throw new HttpError(404, 'That request was already answered or has expired.');
      await markActed(ship);
      return { ok: true };
    },

    // POST /api/runs/:id/stop
    async pause(body) {
      if (!(await driver.stop(body.runId))) throw new HttpError(404, 'That reply already finished.');
      return { ok: true };
    },

    // Auto start's setting from the website (lib/auto-start.js): only the setting; this laptop's own
    // starter is what starts a job by it.
    async 'auto-start'(body) {
      await HANDLERS.settings({ workflow: { autoStart: { on: body.on, tag: body.tag, ...(body.max !== undefined ? { max: body.max } : {}) } } });
      return { ok: true, autoStart: autoStartSetting };
    },

    // POST /api/job/:slug/takeover
    async 'take-over'(body) {
      const f = await jobOf(body.slug);
      const drive = await driveState(f);
      if (!drive.sessionId) throw new HttpError(400, 'There’s no Foreman session to take over yet.');
      await state.setSession(f.dir, { sessionId: drive.sessionId, cwd: drive.cwd, model: drive.model, takenOverAt: new Date().toISOString() });
      await state.audit({ action: 'takeover', featureDir: f.dir, slug: f.slug, sessionId: drive.sessionId });
      return { ok: true };
    },

    // GET /api/job/:slug/commit/:sha: one commit's diff, for the live view. Answered to the asker only.
    // Merge next on a stack, queued from the hosted site (packet 2B): the stack page's own "merge".
    async 'stack-merge'(body) {
      const stacks = local_.stacks;
      if (!stacks) throw new HttpError(404, `Stacks run only in ${PRODUCT} on your own computer.`);
      try { return await stacks.merge(body.slug, { section: body.section ?? undefined }); } catch (err) { throw stacks.httpError(err); }
    },

    async 'fetch-diff'(body) {
      // The newest commit's diff the job page's build kept (speed rule 2): answered without git while the
      // branch's ref files are as they were then (so it is still the branch's own).
      const kept = await jobPages.commitsReady(body.slug);
      if (kept?.newest && kept.newest.sha === String(body.commit).toLowerCase() && kept.stamp !== null
        && kept.stamp === await git.refStamp(kept.common, kept.list.head).catch(() => null)) return { dir: kept.list.dir, ...kept.newest.shown };
      const f = await jobOf(body.slug);
      // Never in a worktree found only through a guessed branch (ownCodeDir): the repository instead.
      const codeDir = ownCodeDir(f);
      if (!codeDir) throw new HttpError(404, 'No repository for this job.');
      try {
        const shown = await git.show(codeDir, body.commit);
        // Git knows it, but is it this job's? A commit from another branch is said to be not on this branch
        // (merge-base --is-ancestor answers 1 for no), so `Fixed in <sha>` never shows another branch's diff.
        const branch = ownBranch(f);
        if (branch && /^[0-9a-fA-F]{4,40}$/.test(String(body.commit))) {
          const on = await gitRead(codeDir, ['merge-base', '--is-ancestor', String(body.commit), `refs/heads/${branch}`]);
          if (!on.ok && on.code === 1) throw new HttpError(404, `Commit ${body.commit} is not on this branch.`, { code: 'no-commit' });
        }
        return { dir: codeDir, ...shown };
      } catch (err) {
        if (err instanceof HttpError) throw err;
        // A sha git does not know (mistyped, or gone in a rebase): said plainly, for Changes to show (Task 18).
        if (/unknown revision|bad object|bad revision|not a valid object|ambiguous argument/i.test(String(err?.message ?? ''))) throw new HttpError(404, `Commit ${body.commit} is not on this branch.`, { code: 'no-commit' });
        throw err;
      }
    },

    // POST /api/runs/:id/steer: add a message to a reply in progress (see lib/driver.js). Its states arrive as 'steer' events.
    async steer(body) {
      const steer = await driver.steer(body.runId, body.text);
      if (!steer) throw new HttpError(404, 'That reply already finished. Send your message as a new one.', { code: 'finished' });
      await markActed(driver.list().find((r) => r.id === body.runId)?.featureDir); // his message, into the reply
      return { steer };
    },

    // POST /api/job/:slug/close
    async close(body) {
      const f = await jobOf(body.slug);
      if (restarting.has(f.dir)) throw new HttpError(409, BEING_RESTARTED);
      if (driver.activeRunFor({ featureDir: f.dir })) throw new HttpError(409, 'The Foreman is working on a reply. Pause it first, then mark the job.');
      if (closing.has(f.dir)) throw new HttpError(409, 'This job is already being marked. Wait a moment.');
      const as = body.as === 'dropped' ? 'dropped' : 'done';
      const note = body.note || null;
      let worktree = null;
      closing.add(f.dir);
      try {
        await limits.forget(f.dir); // no automatic carry-on for it from now on
        // Optional: remove the job's worktree, only when nothing would be lost (see lib/close.js).
        if (body.removeWorktree === true) {
          if (!f.worktree) throw new HttpError(400, 'This job has no worktree to remove.');
          // A worktree found only through a guessed branch (lib/locate.js) may be another job's: never removed from here.
          if (guessedWorktree(f)) throw new HttpError(400, guessWords(f));
          // Nothing may still be working in it: a command from the job page, a crew member, a terminal.
          if (local.busy(f.slug)) throw new HttpError(409, 'Not marked yet: a command from the job page is still running in its worktree. Stop it first.');
          const run = runFor(f);
          if (f.activity.some((a) => stillRunning(f, a, run && ACTIVE_RUN.has(run.status) ? run : null))) throw new HttpError(409, 'Not marked yet: a crew member is still working on this job.');
          if ((await terminalsFor(f)).some((t) => isInside(t.cwd, f.worktree))) throw new HttpError(409, 'Not marked yet: Claude Code is open in its worktree in a terminal. Close it (/exit) first.');
          // Check before touching anything, so a refusal leaves your app running.
          const check = await checkWorktree(f.worktree, f.repoPath, { jobDir: f.dir });
          if (!check.ok) throw new HttpError(409, `Not marked yet: the worktree can’t be removed safely. ${check.reason}`);
          await local.stopServerAndWait(f.slug); // its app, if started from the job page
          worktree = await removeWorktree(f.worktree, f.repoPath, { fetch: false, jobDir: f.dir });
          if (!worktree.ok) throw new HttpError(409, worktree.partial ? `Not marked yet. ${worktree.reason}` : `Not marked yet: the worktree can’t be removed safely. ${worktree.reason}`);
        }
        if (driver.activeRunFor({ featureDir: f.dir })) throw new HttpError(409, 'The Foreman started a reply meanwhile. Not marked; try again once it’s done.');
        // A closed or finished job is out of Auto, so reopening it does not start Auto again by itself. Switched off while
        // the job is still marked as closing, so an answer of Auto's on its way is refused at its last check (autoMaySend).
        try { await autoOff(f, 'close'); } catch (err) { console.warn(`Auto: ${f.slug} not switched off at close: ${err.message}`); }
        // A locked job's folder is swapped for a fresh one (only its record goes aside when the folder was removed above).
        await unlockJob(f.dir);
      } finally {
        closing.delete(f.dir);
      }
      const closed = { as, note, at: new Date().toISOString(), worktreeRemoved: worktree?.ok ? f.worktree : null };
      await state.setSession(f.dir, { closed });
      await markActed(f.dir); // closing is acting on it: reopened, it does not come back to Ready for you to try
      await state.audit({ action: 'close', featureDir: f.dir, slug: f.slug, as, note: note ?? undefined, worktreeRemoved: closed.worktreeRemoved ?? undefined });
      invalidate();
      return { ok: true, closed };
    },
    // POST /api/job/:slug/reopen
    async reopen(body) {
      const f = await jobOf(body.slug);
      await state.setSession(f.dir, { closed: null });
      await state.audit({ action: 'reopen', featureDir: f.dir, slug: f.slug, how: 'button' });
      invalidate();
      return { ok: true };
    },

    // POST /api/job/:slug/options
    async options(body) {
      const f = await jobOf(body.slug);
      // The new UI's options editor sends the updated_at it loaded (null: the job had none), so a
      // change made elsewhere since (a gate chip, the level chip, the classic page) isn't overwritten.
      // The classic page sends none and saves as before.
      if (Object.hasOwn(body, 'updated_at')) {
        const now = (await readOptions(f.dir))?.updated_at ?? null;
        if (now !== (body.updated_at ?? null)) throw new HttpError(409, 'These options changed elsewhere since you opened them.', { code: 'options-changed' });
      }
      // The Foreman's model is fixed once the job has a Foreman session (spec 1.5): the Foreman model and
      // the whole-job-on-Fable switch, the two fields the options editor locks, keep their stored values.
      const started = Boolean((await driveState(f)).sessionId);
      let options;
      if (body.options === undefined && body.level !== undefined) {
        // A level on its own (the header's level chip, the LevelCard): merged here with the job's
        // options now, the same way as the gate card's level chip (optionsAtLevel).
        if (!isLevel(body.level)) throw new HttpError(400, 'Level: pick L0, L1, L2 or L3.');
        options = levelOptions(f.options, body.level);
      } else {
        const asked = started ? { ...(body.options ?? {}), all_fable: undefined, models: body.options?.models ? { ...body.options.models, foreman: undefined } : undefined } : (body.options ?? {});
        try { options = normalizeOptions(asked, { previous: f.options }); } catch (err) { throw new HttpError(400, err.message); }
      }
      if (started && f.options?.models?.foreman) options = { ...options, models: { ...options.models, foreman: f.options.models.foreman }, all_fable: f.options.all_fable === true };
      let updatedAt;
      ({ options, updatedAt } = await writeJobOptions(f, options, { title: f.options?.title, repo: f.options?.repo, kind: f.options?.kind, from_session: f.options?.from_session }));
      // was: the level before, so the conversation can say "Level changed from L2 Standard to L3 Large".
      // overrode: 'auto' when the level you set replaces one chosen automatically (lib/auto-level.js),
      // the record of overrides; the automatic raises stop for this job.
      const lastLevel = (await state.auditFor(f.dir, 400)).filter((e) => e.action === 'auto-level' || (e.action === 'options' && Number.isInteger(e.options?.level))).at(-1);
      const overrode = lastLevel?.action === 'auto-level' && options.level !== lastLevel.level ? 'auto' : undefined;
      await state.audit({ action: 'options', featureDir: f.dir, slug: f.slug, options, was: f.options?.level ?? null, overrode });
      invalidate();
      auto.pass(); // the level may have changed: Auto's pass looks again (an Auto job stays in Auto at every level)
      return { ok: true, options, summary: describeOptions(options), updated_at: updatedAt };
    },

    // POST /api/job/:slug/restart: the Foreman's model is fixed for a started job; another one starts
    // the job again from step one (lib/restart.js). Nothing is deleted or pushed.
    async restart(body) {
      const f = await jobOf(body.slug);
      // One restart at a time per job, and nothing else sent to it meanwhile: set before the first check.
      if (restarting.has(f.dir)) throw new HttpError(409, 'This job is already being started again. Wait for that to finish. Nothing was changed.');
      restarting.add(f.dir);
      try {
        // Tests only: a runner made by a test can hold a restart here (testHooks.holdRestart), so the test can act
        // while a restart is under way without depending on timing. A real Starbase has no such hook.
        if (typeof testHooks?.holdRestart === 'function') await testHooks.holdRestart(f.slug);
        if (!MODELS.some((x) => x.id === body.model)) throw new HttpError(400, 'That isn’t a model the Foreman can run on.');
        const drive = await driveState(f);
        if (drive.mode === 'running' || closing.has(f.dir)) throw new HttpError(409, 'Stop the reply first.');
        // Nothing from the job page may still be working in the worktree that is about to move (as close checks).
        if (local.busy(f.slug)) throw new HttpError(409, 'A command from the job page is still running in its worktree. Stop it first, then try again. Nothing was changed.');
        // What would stop the new job from starting is checked before anything is moved.
        if (limits.isLimited()) throw new HttpError(409, limitMessage(), { code: 'limited' });
        const repoPath = f.repoPath ?? f.options?.repo ?? '';
        const repo = await checkRepo(repoPath);
        if (!repo.ok) throw new HttpError(400, repo.reason);
        const job = {
          slug: f.slug, dir: f.dir, title: f.options?.title ?? f.title, kind: f.kind === 'bug' ? 'bug' : 'feature', ticket: f.options?.ticket ?? null,
          // A branch Starbase only guessed, and the worktree it found through it, may be another job's: never moved or renamed (lib/locate.js).
          repoPath: repo.path, branch: ownBranch(f), baseBranch: f.baseBranch ?? null, worktree: ownWorktree(f), prs: f.prs, running: false,
          // The org branch Starbase made with a locked job's worktree, as it made it: no reason not to start the job again.
          // Only that branch: once Auto is off the job may be on another.
          madeAt: ownBranch(f) && knownWorkspace(f.auto)?.branch === ownBranch(f) ? knownWorkspace(f.auto).base : null,
          terminalOpen: drive.mode === 'terminal-open' || (drive.mode === 'terminal' && drive.terminals.length > 0),
          lastRunInTerminal: drive.mode === 'terminal' && drive.terminals.length === 0,
          options: f.options, archiveRoot: path.join(FEATURES_DIR, '.restarted'),
        };
        // Auto does not follow the job to its new start. Its money not yet on a line goes on an `off` line now,
        // under the job's Auto lock, before the record is archived; nothing writes the record from here (updateAuto).
        let autoWasOn = false;
        let out;
        let policyCleared = false;
        let boundary = false;
        // Who filed the ticket stays in Starbase's own record: the copy of the record kept with the archived folder
        // goes without it, and a restart that is put back writes it back. The new start reads it from Orbit again.
        let ticketFacts;
        try {
          out = await restartJob(job, {
            model: body.model,
            session: {
              read: async (dir) => { const record = await state.sessionFor(dir); if (!record) return record; const { ticketFacts: facts, ...rest } = record; ticketFacts = facts; return rest; },
              clear: (dir) => state.clearSession(dir),
              write: (dir, record) => state.setSession(dir, ticketFacts ? { ...record, ticketFacts } : record),
            },
            parked: { read: async (dir) => limits.entriesFor(dir), forget: (dir) => limits.forget(dir) },
            // The old job's own permission setting, pause and run end are cleared before the new job starts, so its
            // first tool call never runs under them; put back when the restart is undone.
            // Auto goes off only once no refusal can come any more (restartJob calls this just before it moves anything).
            // The job page's app is stopped here too, once no refusal can come, so a refusal leaves it running.
            beforeMoves: async () => {
              await local.stopServerAndWait(f.slug); autoWasOn = await autoOff(f, 'restart');
              // A locked job's folder is swapped for a fresh one before the restart moves it aside, or the restart stops here.
              const u = await unlockJob(f.dir);
              if (u.ok !== true) throw new HttpError(409, u.why ? `${UNLOCK_FAILED} ${u.why}` : 'Starbase could not clean this job\'s folder after Auto yet: something still runs in it. Try again in a moment.');
            },
            clearOldState: async () => {
              // The boundary: the old folder is archived, nothing of the new job is written yet. Every reader of this
              // folder's lines starts here (state.auditFor). If it can't be written the restart is put back.
              await state.audit({ action: 'restart', featureDir: f.dir, slug: f.slug, model: body.model, was: drive.model ?? null });
              boundary = true;
              const policy = (await state.getSettings()).jobPolicy?.[f.dir] ?? null;
              const paused = restartPaused.get(f.dir);
              const ended = Object.hasOwn(runEnds, f.dir) ? runEnds[f.dir] : undefined;
              if (policy) { await state.setJobPolicy(f.dir, null); policyCleared = true; }
              restartPaused.delete(f.dir);
              delete runEnds[f.dir];
              return async () => {
                if (paused) restartPaused.set(f.dir, paused);
                if (ended !== undefined) runEnds[f.dir] = ended;
                if (policy) { policyCleared = false; await state.setJobPolicy(f.dir, policy); await driver.applyModes(); }
                invalidate();
              };
            },
            // laneBefore comes from the restart (lib/restart.js), never from a request's body: it goes in `internal`.
            start: async ({ laneBefore, ...startBody }) => { invalidate(); return HANDLERS.start(startBody, { restartOf: f.dir, lockedBefore: saysLocked(f.auto), laneBefore: laneBefore ?? null }); },
          });
        } catch (err) {
          // A refusal or a failure (put back, or part way) is on the record too, with what it says.
          if (autoWasOn && err instanceof Error) err.message = /Nothing was changed\.$/.test(err.message) ? err.message.replace(/Nothing was changed\.$/, AUTO_OFF_ONLY_CHANGE) : err.message + AUTO_OFF_FOR_RESTART;
          await state.audit({ action: 'restart-failed', featureDir: f.dir, slug: f.slug, model: body.model, error: String(err?.message ?? err), ...(err?.moved?.length ? { stillMoved: err.moved } : {}), ...(boundary && !err?.moved?.length ? { afterBoundary: true } : {}) }).catch(() => {});
          // The restart's own sentence (what moved, what was put back, what happened to Auto) is the answer the page shows:
          // 409 when nothing, or only Auto, changed and everything was put back; 500 when the job was left part way.
          if (err instanceof RestartFailed) {
            const partWay = err.moved?.length > 0;
            throw new HttpError(partWay ? 500 : 409, err.message, { code: 'restart-failed', ...(partWay ? { stillMoved: err.moved } : {}) });
          }
          throw err;
        }
        // State kept by the old job's folder starts fresh: the new job's folder is often the same path (a ticket job).
        // Saved "Always allow" rules are one list for every job, not kept per job, so there is nothing to clear for them.
        // (Cleared before the start, by clearOldState.) What is left to do here must not fail the restart: the new job is running.
        const notes = [...(out.notes ?? [])];
        const oneLine = (err) => String(err?.message ?? err).split('\n')[0];
        if (policyCleared) { try { await driver.applyModes(); settingsChanged(); } catch (err) { notes.push(`The permission modes could not be refreshed (${oneLine(err)}).`); } }
        if (autoWasOn) notes.push('A restart switches Auto off. Turn it on again on the new job if you want it.');
        // Its branch and worktree were withheld above (a guess may be another job's): the sheet promised a backup branch, so it says so.
        // A worktree status.json names is the job's own and was moved aside: then only the branch was left.
        if (f.locate?.branchGuessed) notes.push(out.worktreeAside ? 'Starbase isn\'t sure which branch is this job\'s, so it left the branch alone.' : 'Starbase isn\'t sure which branch is this job\'s, so it left branches and folders alone.');
        try { await state.audit({ action: 'restart-done', featureDir: f.dir, slug: f.slug, newSlug: out.slug, model: body.model, was: drive.model ?? null, archive: out.archive, backupBranch: out.backupBranch, worktreeAside: out.worktreeAside }); } catch (err) { notes.push(`The restart could not be written to the record (${oneLine(err)}).`); }
        invalidate();
        return { ok: true, slug: out.slug, archive: out.archive, backupBranch: out.backupBranch, worktreeAside: out.worktreeAside, notes };
      } finally {
        restarting.delete(f.dir);
        autoArchiving.delete(f.dir);
      }
    },
    // POST /api/job/:slug/auto: Auto mode's switch (lib/auto.js). The record in sessions.json is what
    // turns it on; options.json gets auto and auto_since for the skills, and nothing else changes.
    // Never refused for the level: Auto runs at every level, and applies a suggested one by raising the job's level.
    async auto(body) {
      const f = await jobOf(body.slug);
      // A restart is moving this job's folders and record aside: Auto set now would land on the old job.
      if (restarting.has(f.dir)) throw new HttpError(409, BEING_RESTARTED);
      // Inside the lock nothing may call features() or jobContext: they wait on this same lock.
      const { record, changed } = await autoLocked(f.dir, async () => {
        const prev = (await state.sessionFor(f.dir))?.auto ?? null;
        // Already so: nothing changes. On again never moves `since` or clears a stop (telling Auto to
        // carry on is its own action); off on a job never in Auto makes no record.
        if ((prev?.on === true) === body.on) return { record: prev, changed: false };
        // The switch, either way, carries the Approver's money not yet on a line (spent) onto its own line (off or on), and
        // starts again from 0: money put on a record that was off (an answer that came after the off) is not lost.
        const owed = prev?.spent > 0 ? prev.spent : 0;
        const next = { ...autoRecord(prev, { on: body.on, by: 'you' }), spent: 0 };
        await state.setSession(f.dir, { auto: next });
        // Audited as soon as the record changed: a failed file write below can't leave it unsaid.
        await auditAuto({ action: 'auto', what: body.on ? 'on' : 'off', by: 'you', featureDir: f.dir, slug: f.slug, stage: f.stage ?? null, asked: '', chose: '', why: '', ...(owed ? { costUsd: owed } : {}) });
        try {
          const want = autoOption(next, f.level);
          const file = path.join(f.dir, 'options.json');
          const missing = await fsp.stat(file).then(() => false, () => true);
          // A job with no options.json (one run from a terminal) gets one, so the skills see Auto.
          // Off leaves a file there as it is, without the two fields.
          if (missing && want.on) {
            const workflow = (await state.getSettings()).workflow;
            await writeOptions(f.dir, withAutoOf(normalizeOptions({}, { workflow, kind: f.kind }), next), { title: f.title, repo: f.repoPath, kind: f.kind });
          } else {
            await writeAutoOption(f.dir, want);
          }
        } catch (err) { console.warn(`Auto: options.json for ${f.slug} not written now (the next pass puts it in line): ${err.message}`); }
        return { record: next, changed: true };
      });
      if (!changed) return { ok: true, auto: { ...autoCardView(record, { level: f.level, suggestedLevel: f.suggestedLevel, closed: Boolean(f.closed) }), tag: record?.tag ?? null } };
      await driver.applyModes(); // a reply in progress switches mode now
      settingsChanged();
      invalidate();
      if (!body.on) runAutoStart(); // switched off: its Auto start place is free now
      // Switched off: a locked job's folder is swapped for a fresh one now, or once its reply ends (unlockPass).
      if (!body.on && needsUnlock(record)) await unlockJob(f.dir);
      return { ok: true, auto: { ...autoCardView(record, { level: f.level, suggestedLevel: f.suggestedLevel, closed: Boolean(f.closed) }), tag: record.tag ?? null } };
    },

    // POST /api/job/:slug/policy: one job's own permission setting; null clears it (the job follows your global setting again).
    async policy(body) {
      const f = await jobOf(body.slug);
      if (body.policy !== null && !POLICIES.includes(body.policy)) throw new HttpError(400, 'Unknown setting.');
      await state.setJobPolicy(f.dir, body.policy);
      await state.audit({ action: 'job-policy', featureDir: f.dir, slug: f.slug, policy: body.policy });
      await driver.applyModes();
      settingsChanged();
      const s = await state.getSettings();
      return { policy: await state.policyFor(f.dir), policyOverride: s.jobPolicy?.[f.dir] ?? null, globalPolicy: s.policy, autoMode: s.autoMode };
    },

    // PUT /api/job/:slug/notes: the job's notes (notes.md), saved whole from the job drawer. Audited by size only.
    async notes(body) {
      const f = await jobOf(body.slug);
      await writeNotes(f, body.text);
      await state.audit({ action: 'notes', featureDir: f.dir, slug: f.slug, size: body.text.length });
      return { ok: true, ...(await readNotes(f)) };
    },

    // POST /api/jobs/:slug/prototype/publish and …/notes: the Screens tab's two buttons. One at a
    // time per job, so a double click can't make two revisions.
    async prototype(body) {
      const f = await jobOf(body.slug);
      const setup = await prototypesFor();
      if (!setup.prototypes) throw new HttpError(409, setup.prototypesWhy);
      if (publishing.has(f.slug)) throw new HttpError(409, 'Starbase is already talking to the prototypes site for this job.');
      publishing.add(f.slug);
      const audit = (extra) => state.audit({ action: 'prototype', featureDir: f.dir, slug: f.slug, what: body.action, ...extra });
      try {
        const out = await runPublish({ slug: f.slug, action: body.action, script: publishScript(SKILLS_DIR), featuresDir: FEATURES_DIR });
        await audit(body.action === 'publish' ? { revision: out.revision } : { lines: out.lines.length });
        notifyChange();
        return out;
      } catch (err) {
        await audit({ failed: true });
        throw err;
      } finally {
        publishing.delete(f.slug);
      }
    },

    // POST /api/job/:slug/local: "Try it on your computer".
    async 'try-it'(body) {
      const f = await jobOf(body.slug);
      const action = body.action;
      const audit = (extra = {}) => state.audit({ action: 'local', featureDir: f.dir, slug: f.slug, what: action, ...extra });
      try {
        if (action === 'env') {
          // A locked job while Auto is on: nothing of the person's is copied into its worktree unless "Record evidence in locked
          // Auto jobs" is on, and then only the locked way (no link followed). Once Auto is off, as for any job.
          // Copied the locked way (no link followed) for any job that was ever locked; refused only while its Auto is on.
          const locked = lockedNow(f.auto);
          if (locked && f.auto?.on === true && (await state.getSettings().catch(() => null))?.workflow?.autoLockRecord !== true) throw new HttpError(409, LOCKED_OFF);
          const r = await local.setupEnv(f, ...(locked ? [{ locked: true }] : []));
          await audit({ changed: r.changed });
          return r;
        }
        // While the evidence recording holds the app (runner/evidence.js holdsApp), Stop is refused and
        // Start hands the running app to him: the recording then leaves it running when it ends.
        if (action === 'start') {
          // An Auto recording runs the app on Auto's copy of the database: never handed to him (runner/evidence.js startRefusal).
          const autoRuns = local_.evidence.startRefusal(f.slug);
          if (autoRuns) throw new HttpError(409, autoRuns);
          const r = await local.startServer(f);
          // Handed over only once his start has the app: a start that fails leaves it the recording's.
          if (local_.evidence.holdsApp(f.slug)) local_.evidence.handAppOver(f.slug);
          await audit({ port: r.port }); await markHandTestStarted(f); return r;
        }
        if (action === 'stop') {
          if (local_.evidence.holdsApp(f.slug)) throw new HttpError(409, APP_HELD);
          return { ok: local.stopServer(f.slug) };
        }
        if (action === 'run') {
          const preset = body.preset || null;
          const command = body.command ?? '';
          const where = body.where === 'root' ? 'root' : 'app';
          const prepared = await local.prepareCommand(f, { command, preset, where });
          await audit({ command: preset ? undefined : command, preset: preset ?? undefined, where });
          local.startPrepared(f.slug, prepared); // output streams to the page
          return { ok: true };
        }
        if (action === 'stop-cmd') return { ok: local.stopCommand(f.slug) };
        if (action === 'open') {
          const what = ['terminal', 'finder', 'vscode'].includes(body.what) ? body.what : 'terminal';
          const terminalApp = (await state.getSettings()).local?.terminalApp ?? terminalApps()[0];
          return await local.open(f, what, terminalApp);
        }
        if (action === 'follow') {
          // The Stage's "Open in terminal" (lib/stage-view.js): 'foreman' continues the job's own
          // Claude Code conversation in its folder; a crew member's ref follows its log, read-only. On
          // macOS a small script is opened in the chosen terminal app; in the demo nothing is opened.
          const sv = await import('../lib/stage-view.js');
          const ref = typeof body.what === 'string' ? body.what : '';
          const plan = sv.followPlan({ ref, activity: f.activity, drive: await driveState(f), lock: lockView(f.dir), platform: DEMO ? 'darwin' : process.platform });
          if (plan.why) throw new HttpError(400, plan.why);
          const file = plan.kind === 'watch' && !DEMO ? await sv.findCrewLog({ projectsDir: PROJECTS_DIR, entry: plan.entry }) : null;
          if (plan.kind === 'watch' && !DEMO && !file) throw new HttpError(400, `I couldn’t find the ${plan.role}’s log on this computer.`);
          await audit({ follow: plan.kind, ref });
          if (DEMO) return { ok: true, demo: true, kind: plan.kind };
          const chosen = (await state.getSettings()).local?.terminalApp;
          const app = terminalApps().includes(chosen) ? chosen : terminalApps()[0];
          const dir = path.join(os.tmpdir(), 'starbase-terminal');
          await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
          // Scripts from earlier days are of no more use.
          for (const name of await fsp.readdir(dir).catch(() => [])) {
            const old = path.join(dir, name);
            const st = await fsp.stat(old).catch(() => null);
            if (st && Date.now() - st.mtimeMs > 86_400_000) await fsp.rm(old, { force: true }).catch(() => {});
          }
          const script = path.join(dir, `${f.slug}-${ref.replace(/\W/g, '-')}-${Date.now()}.command`);
          await fsp.writeFile(script, plan.kind === 'continue'
            ? sv.continueScript({ claude: claudePath ?? 'claude', cwd: plan.cwd, sessionId: plan.sessionId })
            : sv.followScript({ file, role: plan.role }), { mode: 0o700 });
          const { openIn } = await import('../lib/platform.js');
          const r = await openIn('terminal', script, { terminalApp: app });
          if (!r.ok) throw new HttpError(400, `Couldn’t open ${app}: ${r.message}`);
          return { ok: true, kind: plan.kind, terminalApp: app };
        }
        if (action === 'terminal-app') {
          const name = terminalApps().includes(body.name) ? body.name : null;
          if (!name) throw new HttpError(400, 'Choose iTerm or Terminal.');
          await local.setTerminalApp(name);
          return { ok: true };
        }
        if (action === 'db') {
          const what = body.db ?? '';
          await audit({ db: what });
          await local.database(f, what);
          return { ok: true };
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, err.message);
      }
      throw new HttpError(400, 'Unknown action.');
    },

    // POST /api/settings (and POST /api/usage/auto, autoResume).
    async settings(body) {
      if (body.autoResume !== undefined) {
        await limits.setAutoResume(body.autoResume === true);
        await state.audit({ action: 'settings', autoResume: body.autoResume === true });
        return limits.view();
      }
      // notify: notifications outside the browser (lib/notify.js validateNotifyPatch).
      if (body.notify !== undefined) {
        let next;
        try { next = validateNotifyPatch(body.notify, (await state.getSettings()).notify); } catch (err) { throw new HttpError(400, err.message); }
        await state.setSettings({ notify: next });
        settingsChanged();
        return state.getSettings();
      }
      // workflow: the finish line (lib/finish.js): what counts as done, everywhere; and the screens
      // (wireframes) and clarify defaults a new job's options.json starts with (lib/state.js).
      if (body.workflow !== undefined) {
        let w = body.workflow;
        if (!w || typeof w !== 'object' || Array.isArray(w)) throw new HttpError(400, 'The workflow settings must be an object.');
        const keys = Object.keys(w);
        for (const k of keys) if (!['finishLine', 'wireframes', 'clarify', 'autoLevel', 'countClaudeCode', 'inboxSuggest', 'autoStart', 'autoLock', 'autoLockRecord', 'autoEffort'].includes(k)) throw new HttpError(400, `Unknown workflow setting: ${String(k).slice(0, 40)}.`);
        if (!keys.length) throw new HttpError(400, 'Send a workflow setting to change: finishLine, wireframes, clarify, autoLevel, inboxSuggest, autoStart, autoLock, autoLockRecord, autoEffort or countClaudeCode.');
        if (w.autoLevel !== undefined && typeof w.autoLevel !== 'boolean') throw new HttpError(400, 'Choose the level for me: on or off.');
        if (w.inboxSuggest !== undefined && typeof w.inboxSuggest !== 'boolean') throw new HttpError(400, 'Suggest what to start next: on or off.');
        if (w.autoLock !== undefined && typeof w.autoLock !== 'boolean') throw new HttpError(400, 'Run Auto jobs in a locked workspace: on or off.');
        if (w.autoLockRecord !== undefined && typeof w.autoLockRecord !== 'boolean') throw new HttpError(400, 'Record evidence in locked Auto jobs: on or off.');
        if (w.autoEffort !== undefined && !AUTO_EFFORTS.includes(w.autoEffort)) throw new HttpError(400, 'Auto effort: Low, Medium or High.');
        if (w.autoStart !== undefined) {
          const a = w.autoStart;
          const maxOk = (m) => m === undefined || (Number.isInteger(m) && m >= AUTO_MAX.min && m <= AUTO_MAX.max);
          if (!a || typeof a !== 'object' || Array.isArray(a) || typeof a.on !== 'boolean' || typeof a.tag !== 'string' || a.tag.trim().length > 60 || !maxOk(a.max)) throw new HttpError(400, 'Auto start: on or off, a tag of at most 60 characters, and 1 to 10 jobs at a time.');
          // No max sent (an older page or site): the saved N stays.
          const max = a.max ?? normalizeAutoStart((await state.getSettings()).workflow?.autoStart).max;
          w = { ...w, autoStart: normalizeAutoStart({ ...a, max }) };
        }
        if (w.countClaudeCode !== undefined && typeof w.countClaudeCode !== 'boolean') throw new HttpError(400, 'Count my Claude Code use outside the app: on or off.');
        if (w.finishLine !== undefined && !FINISH_LINES.includes(w.finishLine)) throw new HttpError(400, 'The finish line is PR #1 open, PR #1 merged, in staging, in main, or when you mark it done.');
        for (const k of ['wireframes', 'clarify']) if (w[k] !== undefined && !WORKFLOW_CHOICES.includes(w[k])) throw new HttpError(400, `${k === 'wireframes' ? 'Screens' : 'Clarify questions'} for new jobs: Auto, Always or Off.`);
        // Count my Claude Code use outside the app: kept by lib/claude-code-usage.js, not in settings.json.
        const { countClaudeCode, ...rest } = w;
        if (countClaudeCode !== undefined) await setClaudeCodeSetting(state.dir, { count: countClaudeCode });
        const was = (await state.getSettings()).workflow;
        const next = { ...was, ...rest };
        await state.setSettings({ workflow: next });
        finishLineNow = next.finishLine;
        if (rest.inboxSuggest !== undefined) setSuggestOn(rest.inboxSuggest);
        if (rest.autoStart !== undefined) {
          useAutoStart(rest.autoStart);
          runAutoStart();
        }
        if (next.finishLine !== was.finishLine) {
          // Every card's group may move: the pages fetch again. The ledger counts quests by the new
          // line, muted (what it finds was earned before). The Done notices start over: the next look
          // seeds what is already past the new line (never told again), and a job told Done at the
          // old line but short of the new one is told again when it gets there.
          invalidate();
          broadcast('change', { at: Date.now() });
          events.emit('change', null, { at: Date.now() });
          playbook.schedule(0, { muted: true });
          finishBefore.clear();
          finishTold.clear();
        }
        await state.audit({ action: 'settings', workflow: w });
        settingsChanged();
        if (next.autoLevel && !was.autoLevel) checkLevels();
        return allSettings();
      }
      // play: Play mode and sounds (lib/play.js validatePlayPatch).
      if (body.play !== undefined) {
        let patch;
        try { patch = validatePlayPatch(body.play); } catch (err) { if (err instanceof PlayError) throw new HttpError(400, err.message); throw err; }
        const was = (await state.getSettings()).play;
        const next = playSettings({ ...was, ...patch });
        await state.setSettings({ play: next });
        playNow = next;
        // Off: stop and forget. Back on: one refresh to catch up, with no unlock events (like a
        // rebuild: it only finds what was earned meanwhile).
        if (next.mode === 'off') playbook.forget();
        else if (was.mode === 'off') playbook.refresh({ muted: true }).catch((err) => console.error('play ledger:', err));
        await state.audit({ action: 'settings', play: patch });
        settingsChanged();
        if (body.policy === undefined && body.recheckAuto !== true) return state.getSettings();
      }
      // recheckAuto: forget that auto mode wasn't available, so the next reply that asks for it tries again.
      if (body.recheckAuto === true) {
        await state.setSettings({ autoMode: { available: null, reason: null, checkedAt: null } });
        settingsChanged();
        if (body.policy === undefined) return state.getSettings();
      }
      const policy = POLICIES.includes(body.policy) ? body.policy : null;
      if (!policy) throw new HttpError(400, 'Unknown setting.');
      await state.setSettings({ policy });
      await state.audit({ action: 'settings', policy });
      await driver.applyModes(); // replies in progress switch now
      settingsChanged();
      return state.getSettings();
    },

    // POST /api/rules (add) and DELETE /api/rules/:id (remove).
    async rules(body) {
      if (body.action === 'remove') {
        const rule = await rules.remove(body.id);
        if (!rule) throw new HttpError(404, 'That rule was already removed.');
        await state.audit({ action: 'rule-removed', rule: rule.id, tool: rule.tool, kind: rule.kind, value: rule.value, label: rule.label });
        return { ok: true, rule };
      }
      // "Always allow…": save a rule you confirmed, and (with permissionId) allow the request it was
      // drafted from. The rule must cover that request; nothing broader than its kind is accepted.
      let v;
      try { v = validateRule(body.rule); } catch (err) { if (err instanceof RuleError) throw new HttpError(400, err.message); throw err; }
      const permissionId = body.permissionId || null;
      const req = permissionId ? driver.pendingRequest(permissionId) : null;
      if (permissionId) {
        if (!req) throw new HttpError(404, 'That request was already answered or has expired. Nothing was saved.');
        if (req.kind !== 'permission') throw new HttpError(400, 'Questions can’t be always allowed.');
        if (req.defaultToNo) throw new HttpError(400, 'Claude Code flagged this step as risky, so it can’t be always allowed. Use Allow once instead.');
        if (req.hardLine) throw new HttpError(400, 'This step is a hard line: it asks you every time, whatever your rules say. Use Allow once instead.');
        if (!matchRule(v, req.toolName, req.input)) throw new HttpError(400, `That rule (${describeRule(v)}) wouldn’t cover this request, so it wasn’t saved. Change it so it does, or use Allow once.`);
      }
      let saved;
      try { saved = await rules.add(v, { from: req ? { slug: req.slug, title: req.title ?? null, headline: req.plain?.headline ?? null } : null }); } catch (err) { if (err instanceof RuleError) throw new HttpError(400, err.message); throw err; }
      const { rule, added } = saved;
      if (added) await state.audit({ action: 'rule-added', rule: rule.id, tool: rule.tool, kind: rule.kind, value: rule.value, label: rule.label, featureDir: req?.featureDir, slug: req?.slug });
      const allowed = req ? await driver.decide(permissionId, { decision: 'allow', rule: rule.id }) : false;
      // Other requests waiting right now that the rule covers are allowed too, as later ones will be:
      // each by its own job's setting (a job set to "ask about everything" keeps asking).
      // active: whether the rule is used for the job it was drafted from (else your setting).
      const active = (await state.policyFor(req?.featureDir ?? null)) !== 'ask-all';
      let alsoAllowed = 0;
      for (const p of driver.pendingPermissions()) {
        if (p.kind !== 'permission' || p.defaultToNo || p.hardLine) continue;
        // A card of a job in Auto is for the person or the Approver, one by one: a saved rule never answers it.
        if ((await state.sessionFor(p.featureDir))?.auto?.on === true) continue;
        if ((await state.policyFor(p.featureDir)) === 'ask-all') continue;
        const full = driver.pendingRequest(p.id);
        if (full && matchRule(rule, full.toolName, full.input) && (await driver.decide(p.id, { decision: 'allow', rule: rule.id }))) alsoAllowed++;
      }
      return { rule, added, allowed, alsoAllowed, active };
    },

    // POST /api/job/:slug/nudge/:id/(dismiss|yes)
    async nudge(body) {
      // A hand-off nudge on the Desk (lib/nudges.js). dismiss: remembered for this job, so it isn't
      // shown again. yes: the nudge's one sentence goes to the job's Foreman exactly as a message from
      // the box does (sendPlan, startSend), audited as a 'send' of kind 'nudge' plus a 'nudge' line.
      // The id is remembered as sent (sentNudges, in the same record) once the message has started:
      // the nudge's source is the PR state, which changes only once the Foreman has done the work, so
      // without that it would come straight back and a second yes would send the sentence again. Not
      // before: a start that fails (Busy: a reply began in between; a spawn failure) would otherwise
      // leave the nudge marked sent, with nothing sent and no audit. A reply that ends in error never
      // delivered it either, so the id is dropped again then (nudgeRuns, below the 'run' listener).
      const f = await jobOf(body.slug);
      const id = body.nudge;
      if (!NUDGE_IDS.includes(id)) throw new HttpError(404, 'No nudge by that name.');
      const saved = await state.sessionFor(f.dir);
      const listOf = (key) => (Array.isArray(saved?.[key]) ? saved[key] : []);
      if (body.answer === 'dismiss') {
        const dismissed = [...new Set([...listOf('dismissedNudges'), id])];
        await state.setSession(f.dir, { dismissedNudges: dismissed });
        await state.audit({ action: 'nudge-dismissed', featureDir: f.dir, slug: f.slug, nudge: id });
        invalidate();
        return { ok: true, dismissed };
      }
      if (listOf('sentNudges').includes(id)) throw new HttpError(409, 'That was already sent to the Foreman. Nothing was sent again.', { code: 'nudge-sent' });
      const nudgeLane = ownLane(f, flowLanes);
      const nudge = nudgesFor({ stage: f.stage, prs: f.prs, closed: f.closed }, nudgeLane, { finishLine: finishLineNow, pr2Reviewer: pr2ReviewerOf(f.repoPath, nudgeLane) }).find((n) => n.id === id);
      if (!nudge) throw new HttpError(409, 'That nudge no longer applies: the PRs have moved on. Nothing was sent.', { code: 'stale-nudge' });
      if (!nudge.action) throw new HttpError(400, 'That nudge is a link to GitHub; there is nothing to send.');
      const { run, tracked } = await sendNudge(f, id, nudge.action.send, body);
      if (!tracked.failed) await markActed(f.dir); // his yes, on its way to the Foreman
      return { ok: true, sent: true, text: nudge.action.send, run };
    },

    // POST /api/job/:slug/repo
    async repo(body) {
      const f = await jobOf(body.slug);
      const repo = await checkRepo(body.repoPath ?? '');
      if (!repo.ok) throw new HttpError(400, repo.reason);
      const branch = body.branch || null;
      if (branch && !/^(?!-)[\w./-]{1,200}$/.test(branch)) throw new HttpError(400, 'That doesn’t look like a branch name.');
      await state.setSession(f.dir, { repoPath: repo.path, branch });
      recentReposAnswer.drop();
      await state.audit({ action: 'repo-set', featureDir: f.dir, slug: f.slug, repo: repo.path, branch });
      // Every open page reads the job again, and the flow map recounts now (not at its next timer), so a
      // branch confirmed from a guess (This is the job's branch) gets its lane back at once.
      invalidate();
      notifyChange();
      flow.refresh({ network: false }).catch(() => {});
      return { ok: true, repoPath: repo.path };
    },

    // POST /api/job/:slug/resume, and `starbase resume <job>` (via 'cli'): carry on a reply a
    // restart paused (a crash's waits for this), or one you paused with Stop. The same session,
    // audited as a 'send' of kind 'resume-after-restart' plus a 'resumed' line saying who asked.
    async resume(body) {
      return resumeCut(await jobOf(body.slug), { via: body.via ?? 'page' });
    },

    // POST /api/usage/resume: "Carry on now".
    async 'usage-resume'() {
      if (!limits.isLimited()) throw new HttpError(409, 'Nothing is paused for the usage limit.');
      return limits.resume('you');
    },
  };

  /**
   * Run one command. from: 'local' for this computer's own page (both lists), 'site' for anything
   * that may have come over the network (lib/protocol.js REMOTE_COMMANDS only). A command that
   * doesn't pass parseCommand is a 400 and nothing runs.
   */
  async function handle(raw, { from = 'site' } = {}) {
    const parsed = parseCommand(raw, { from });
    if (!parsed.ok) throw new HttpError(400, parsed.error, { code: 'bad-command' });
    try {
      return await HANDLERS[parsed.command.type](parsed.command);
    } catch (err) {
      // The driver's "already working on a reply" (lib/driver.js Busy): a 409, as before.
      if (err instanceof Busy) throw new HttpError(409, err.message);
      throw err;
    }
  }

  // ---------- Reads: what the site shows ----------

  const read = {
    meta,
    /** The suggested tickets for the site (lib/inbox-suggest.js): the ready answer only, null when off or none yet. */
    inboxSuggest() {
      const v = suggester.view();
      return v && v.state === 'ready' ? { at: v.at, picks: v.picks, forList: v.forList } : null;
    },
    /** The registered repositories and the ticket default, for the site's Start form (the link sends names only). */
    startRepos: async () => ({ repos: (await local.registry?.listRepos().catch(() => [])) ?? [], defaultPath: await ticketRepo(local.registry).catch(() => null) }),
    /** Everything the new UI needs to draw itself (GET /api/snapshot), apart from the event log's seq and epoch. */
    async snapshot(pageMeta) {
      const list = await features();
      const jobs = groupCards(await boardCards(list));
      // The Auto queue (lib/auto-queue.js): the places and the Inbox's Auto groups. testing: the job whose recording holds the test place (runner/evidence.js testHolder).
      const autoQueue = autoQueueView({
        setting: autoStartSetting, paused: autoStartView().paused, cards: jobs, items: await withJobs(orbitInbox.view().items ?? [], list),
        failed: autoStarter.failedList(), started: autoStarter.startedList(), hadJobs: autoStarter.hadJobList(), places: autoPlaces(list),
        testing: local_.evidence.testHolder(),
      });
      return {
        meta: await meta(pageMeta), jobs,
        needsYou: jobs.filter((j) => j.group === 'needs-you').length, autoQueue,
        permissions: markedPermissions(jobs), usage: limits.view(), planUsage: planUsage.view(), runTypical, generatedAt: new Date().toISOString(),
      };
    },
    // Notifications outside the browser: how they reach macOS here, and the last 50.
    notifications: async () => ({ method: await notifier.method(), blocked: notifier.blocked, history: await notifier.list() }),
    // The flow map (Home): each repo's jobs on their way to staging and main (lib/flow.js).
    flow: async () => flow.view(),
    async features() {
      const list = await features();
      const cards = await boardCards(list);
      const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
      const spend = await sessionIndex.spendSince({ today: startOfToday.getTime(), week: startOfToday.getTime() - 6 * 86400000 });
      const shown = new Set(cards.filter((c) => !c.closed).map((c) => c.slug));
      const agents = list.filter((f) => shown.has(f.slug)).flatMap((f) => f.activity.filter((a) => stillRunning(f, a, driver.activeRunFor({ featureDir: f.dir }))));
      const totalUsd = list.reduce((a, f) => a + f.cost.totalUsd, 0);
      const open = cards.filter((c) => !c.closed);
      const stats = {
        today: spend.today, week: spend.week, featuresUsd: totalUsd,
        needsYou: open.filter((c) => c.needsYou && !c.autoHas).length,
        workingAgents: agents.filter((a) => a.state === 'running').length + cards.filter((c) => c.starting).length,
        workingFeatures: cards.filter((c) => c.working).length,
        quiet: list.filter((f) => f.quiet).length,
        inProgress: open.filter((c) => c.stageState !== 'done').length,
        done: cards.filter((c) => c.stageState === 'done' || c.closed?.as === 'done').length,
        dropped: cards.filter((c) => c.closed?.as === 'dropped').length,
        projects: new Set(cards.map((c) => c.project.name)).size,
      };
      return { features: cards, needsYou: stats.needsYou, totalUsd, stats, permissions: markedPermissions(cards), usage: limits.view(), generatedAt: new Date().toISOString() };
    },
    runs: async () => ({ runs: driver.list(), permissions: driver.pendingPermissions() }),
    // The play ledger (lib/play.js ledgerView): crew met, quests done, achievements, secrets found.
    // Play mode Off: only that, nothing read or built.
    play: async () => (playOn() ? ledgerView(await playbook.current(), playNow) : { mode: 'off' }),
    playOn: () => playOn(),
    // Your "Always allow" rules. active: false while your (global) setting is "ask about everything"
    // (then they wait). It describes your setting only: jobOverrides counts the jobs whose own
    // setting makes the rules apply differently there (on for them, or off for them).
    async rules() {
      const s = await state.getSettings();
      const active = s.policy !== 'ask-all';
      const jobOverrides = Object.values(s.jobPolicy ?? {}).filter((p) => (p !== 'ask-all') !== active).length;
      return { rules: await rules.list(), active, jobOverrides, unreadable: rules.broken ? rules.file : null };
    },
    repos: () => recentReposAnswer(),
    async costs() {
      const list = await features();
      return {
        jobs: list.map((f) => ({ slug: f.slug, title: f.title, project: f.project, stage: f.stage, stageState: f.stageState, cost: f.cost, whatIf: whatIfConductor(f.cost.agents) })),
        pricesAsOf: PRICES_AS_OF,
      };
    },
    costsCsv: async () => costCsv(await features()),
    costsMarkdown: async () => costMarkdown(await features()),
    /** Past Claude Code conversations (GET /api/history). p: the query's q, repo, linked, dashboard and test. */
    async history(p) {
      // Filtered here, before the list is cut, so searching reaches every conversation.
      const { rows, missing } = await history.list(await historyContext());
      const q = (p.q ?? '').trim().toLowerCase().slice(0, 200);
      const repo = p.repo ?? '';
      const show = { linked: p.linked === '1', dashboard: p.dashboard === '1', test: p.test === '1' };
      const matches = rows.filter((r) => (!r.job || show.linked) && (r.kind !== 'dashboard' || show.dashboard) && (r.kind !== 'test' || show.test)
        && (!repo || r.repo === repo) && (!q || `${r.title} ${r.firstPrompt ?? ''}`.toLowerCase().includes(q)));
      const LIMIT = 200;
      return {
        rows: matches.slice(0, LIMIT), matched: matches.length, total: rows.length, limit: LIMIT,
        repos: [...new Set(rows.map((r) => r.repo).filter(Boolean))].sort(),
        missing: missing.slice(0, 100), canContinue: !DEMO && PROJECTS_DIR === path.join(CLAUDE_DIR, 'projects'),
      };
    },
    async historyDetail(id) {
      const d = await history.detail(id, await historyContext());
      if (!d) throw new HttpError(404, 'That conversation isn’t there any more, or has nothing in it.');
      const cut = (t, n) => (t && t.length > n ? `${t.slice(0, n - 1)}…` : t);
      const prompts = d.prompts.length > 15 ? [...d.prompts.slice(0, 12), { gap: d.prompts.length - 15 }, ...d.prompts.slice(-3)] : d.prompts;
      return { ...d, prompts: prompts.map((p) => (p.gap ? p : { at: p.at, text: cut(p.text, 600) })), filesEdited: d.filesEdited.slice(0, 50), moreFiles: Math.max(0, d.filesEdited.length - 50), lastAnswer: cut(d.lastAnswer, 1500) };
    },
    /** The job's decisions.md (lib/decisions.js), written again first so it has every decision so far. */
    async decisionsFile(slug) {
      const f = await jobOf(slug);
      const d = await writeDecisions(f);
      if (!d) throw new HttpError(404, 'This job’s folder isn’t there any more, so it has no decision file.');
      const ticket = /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(d.prefix) ? d.prefix : null;
      return { file: DECISIONS_FILE, path: d.file, text: d.text, orbit: orbitCopy(d.rows, { ticket, title: f.title, today: localDay(), notDoing: d.notDoing }) };
    },
    hasJob: async (slug) => Boolean(await featureBySlug(slug)),
    /** The new job page's payload from the warm cache, or { same: true, v } when v is current (site/routes-job-page.js). */
    jobPage: (slug, v = null, o = {}) => jobPages.page(slug, v, o),
    /** One body of the new job page, from the warm cache: { id, kind, version, html, text, meta }. */
    jobItem: (slug, id, o = {}) => jobPages.item(slug, id, o),
    /** The new job page's Details: the cached facts, with each crew member's log read only now (lib/work-rows.js). */
    jobWork: async (slug, o = {}) => jobWork(await jobPages.work(slug, o), { logs: crewLogReader }),
    /** The job a name means: its slug, or a ticket key (ORBIT-479) an open job is for. Null: none. */
    async jobForName(name) {
      if (await featureBySlug(name)) return name;
      const key = canonicalKey(name);
      return key ? (await jobsByTicket(await features())).get(key)?.slug ?? null : null;
    },
    job: async (slug) => jobDetail(await jobOf(slug)),
    /** "Load older": only the thread items before the given one. */
    async threadBefore(slug, before) {
      const f = await jobOf(slug);
      const page = await threadPage(f, await state.auditFor(f.dir, Infinity), { before });
      if (!page) throw new HttpError(404, 'That part of the conversation isn’t there any more. Reload the job.');
      return { slug: f.slug, thread: page.items, threadMore: page.more };
    },
    notes: async (slug) => readNotes(await jobOf(slug)),
    // The Decisions tab: every choice you made on this job, newest first (lib/decisions.js).
    async decisions(slug) {
      const f = await jobOf(slug);
      return { decisions: decisionLog(await state.auditFor(f.dir, Infinity)) };
    },
    // What Auto decided on a job (lib/auto-log.js): null when Auto has not run on it.
    async autoLog(slug) {
      const f = await jobOf(slug);
      if (f.auto?.ran !== true) return null; // Auto has never run here: no reason to read and parse the audit
      // The job's ticket key: its status.json's, else the one it was started from, else its slug's (orbit-<n>-…).
      const ticket = (await statusTicketKey(f.dir)) ?? f.options?.ticket?.key ?? slugTicketKey(f.slug);
      return autoLogRecord(await state.auditFor(f.dir, Infinity), { title: f.title, record: f.auto ?? null, ticket });
    },
    async docs(slug) {
      // The Docs tab's list: every document of the job, grouped, with versions and times (lib/docs.js).
      const f = await jobOf(slug);
      const specPath = await shownSpec(f);
      return { docs: await listJobDocs(f.dir, { spec: specPath ? { path: specPath, version: f.spec?.version ?? null } : null, recorded: f.recordedArtifacts }) };
    },
    async doc(slug, file) {
      const f = await jobOf(slug);
      const doc = await docOf(f, file);
      const html = doc.type === 'json' ? jsonHtml(doc.text) : renderMarkdown(doc.text, { idHref: idHref(f) });
      return { file, name: doc.name, type: doc.type, html, text: doc.text, updatedAt: doc.updatedAt, size: doc.size, vscode: file === 'spec' ? doc.specPath : path.join(f.dir, file), summary: doc.summary };
    },
    async ids(slug, id) {
      const index = indexIds(await jobDocs(await jobOf(slug)));
      return index[id] ?? { id, definition: null, mentions: [] };
    },
    localView: async (slug, { fresh = false } = {}) => local.view(await jobOf(slug), { fresh }),
    async commits(slug) {
      // The job page's build keeps the list (speed rule 2): answered from it while the branch's ref files
      // are as they were then (three stats, no git); else read now, as before.
      const kept = await jobPages.commitsReady(slug);
      if (kept && kept.stamp !== null && kept.stamp === await git.refStamp(kept.common, kept.list.head).catch(() => null)) return kept.list;
      return (await commitListOf(await jobOf(slug))).list;
    },
    /** Markdown you are writing (the drawer's notes Preview), rendered by the same sanitising renderer as every document. */
    render: async (slug, text) => ({ html: renderMarkdown(text, { idHref: idHref(await jobOf(slug)) }) }),
    /** A job's screens or walkthrough page, for the screens server (lib/docs.js readWireframes, readWalkthrough). */
    async screen(slug, which, { forDownload = false } = {}) {
      const f = await jobOf(slug);
      // A branch only guessed has no walkthrough of this job's (ownBranch): read as a job with no branch, so none.
      try { return which === 'walkthrough' ? await readWalkthrough({ ...f, branch: ownBranch(f) }, { forDownload }) : await readWireframes(f.dir); } catch (err) { throw err instanceof DocError ? new HttpError(err.status, err.message) : err; }
    },
    /** A job's screens PDF pack (lib/docs.js readWireframesPack): { bytes }, or 404. */
    async wireframesPack(slug) {
      const f = await jobOf(slug);
      try { return await readWireframesPack(f.dir); } catch (err) { throw err instanceof DocError ? new HttpError(err.status, err.message) : err; }
    },
    orbitStatus,
    /**
     * Telemetry's ten insight graphs (lib/telemetry.js, lib/insights.js) for one window, plus the plan
     * meters now. 100 days of the usage log (this month against last, eight plan weeks), the job list
     * (route size, the finish line) and the audit lines (send-backs, answers) go in; readFrom says where
     * the lines read start, so a week that wasn't read is never shown as an empty one.
     */
    /**
     * Your Claude Code replies outside this app since `since` (ms), for the site link's usage upload
     * (site-link.js): { state: 'demo' | 'off' | 'reading' | 'ready' | 'error', replies }. The same
     * leave-out rule as Telemetry: never this app's own job sessions or worktrees.
     */
    async claudeCodeReplies({ since }) {
      if (!claudeCodeUsage || !(await claudeCodeSetting(state.dir)).count) return { state: DEMO ? 'demo' : 'off', replies: null };
      claudeCodeUsage.poke();
      const lines = await usageLog.read({ since });
      return claudeCodeUsage.view({ exclude: await ownJobs(lines, await features()), since, until: Date.now() });
    },
    async telemetry({ window }) {
      const now = new Date();
      const readFrom = now.getTime() - 100 * 24 * 3600e3;
      const lines = await usageLog.read({ since: readFrom });
      const list = await features();
      const titles = Object.fromEntries(list.map((f) => [f.slug, f.title ?? f.slug]));
      const cards = await boardCards(list);
      const dirOf = new Map(list.map((f) => [f.slug, f.dir]));
      const done = (c) => Boolean(c.finish?.reached) || c.closed?.as === 'done' || c.closedEarlier?.as === 'done';
      const jobs = cards.filter((c) => !c.starting).map((c) => ({
        slug: c.slug, title: c.title ?? c.slug, route: c.route ?? null, finished: done(c),
        finishedAt: c.finish?.at ?? (c.closed ?? c.closedEarlier)?.at ?? null, dir: dirOf.get(c.slug) ?? null,
      }));
      // A dashboard whose own job folder is a temp one (a test, a demo) keeps its jobs: nothing to drop.
      const tempRoots = tempDirs().some((t) => FEATURES_DIR === t || FEATURES_DIR.startsWith(`${t}${path.sep}`)) ? [] : undefined;
      const meters = planUsage.view();
      // Your Claude Code use outside this app, when counted and read: never this app's own job
      // sessions (by session id: usage.jsonl's and the jobs' own; and by the jobs' worktrees).
      const counting = claudeCodeUsage ? (await claudeCodeSetting(state.dir)).count : false;
      let cc = null;
      if (counting) {
        claudeCodeUsage.poke(); // reads what is new in the background; never waits
        cc = claudeCodeUsage.view({ exclude: await ownJobs(lines, list), since: readFrom, until: now.getTime() });
      }
      const outside = cc?.state === 'ready' ? cc.replies : null;
      const body = telemetryOf(lines, { window, now, me: usageUser, meters, titles, jobs, audit: await state.auditAll(), readFrom, tempRoots, outside });
      const ccState = DEMO ? 'demo' : !counting ? 'off' : cc.state;
      const claudeCode = {
        state: ccState, counted: outside !== null, words: CLAUDE_CODE_WORDS[ccState], note: CLAUDE_CODE_NOTE,
        usd: body.claudeCode?.usd ?? null, replies: body.claudeCode?.replies ?? null, readAt: cc?.readAt ?? null,
      };
      return { ...body, claudeCode, meters, file: usageLog.file };
    },
  };

  // Auto's database couldn't be made because of one of the job's migrations (runner/auto-db-problems.js): a failed one
  // goes to the Foreman as Starbase's own message; one that didn't land on Auto's copy stops Auto on the job.
  // Auto's own stop on a job, with a reason of Starbase's (runner/auto.js stopWith): true when it wrote the stop.
  const stopAutoFor = (f, reason) => auto.stopWith({ dir: f.dir, slug: f.slug, title: f.title, stage: f.stage }, { rule: 'blocked', reason });
  // The message goes only while the job's Auto is on and not stopped: a stopped job is his, and nothing is written to its Foreman.
  const autoDb = await import('./auto-db-problems.js');
  const onAutoDbProblem = autoDb.autoDbProblems({
    driver, state, ...autoDb.autoQuestions((dir) => state.sessionFor(dir)), stopAuto: stopAutoFor, notify: autoNotify,
  });

  // ---------- Local mode only: what this computer's own page uses beyond jobs ----------

  const local_ = {
    /** The page's event streams opening and closing (site/index.js): which jobs an open page watches (lib/job-payload-cache.js). */
    jobPageViewers: { open: (id) => jobPages.viewerOpen(id), gone: (id) => jobPages.viewerGone(id) },
    /** The job page's PR lines (Task 20): the line, Pull now, and his yes to a line's next action (site/routes-job-page.js). */
    prs,
    /** The page is visible: notifications that it shows anyway don't pop on macOS meanwhile. */
    presence(visible) {
      if (visible === true) notifier.seen();
      else if (visible === false) notifier.unseen();
    },
    async testNotification() {
      const entry = await notifier.notify({ level: 'needs', title: `A test from ${PRODUCT}`, body: `Notifications reach you here. Clicking one opens ${PRODUCT}.`, test: true });
      events.emit('notification', null, entry);
      return entry;
    },
    /** Fetch both remotes and read the PRs now (read-only), instead of waiting for the next 10-minute refresh. */
    refreshFlow() {
      flow.refresh({ network: true }).catch((err) => console.error('flow:', err));
      return flow.view();
    },
    /** The top bar's usage meters: read the plan's usage now instead of at the next minute. */
    checkPlanUsage: () => planUsage.check(),
    /** Settings → Repos (site/routes-repos.js): the registry's list, add, remove and check. On a first start the list is seeded from the recent repositories. */
    // A repository added or forgotten is a settings change: the site link offers the website's Start form the new list.
    repos: ((door) => ({ ...door, add: async (x) => afterRepoChange(await door.add(x)), remove: async (p) => afterRepoChange(await door.remove(p)) }))(reposDoor(local.registry, { recent: () => repoList() })),
    evidence: (await import('./evidence.js')).evidenceRunner({ jobs: features, local, state, events, on, demo: DEMO, env, onAutoDbProblem, lockedRecording: async () => (await state.getSettings()).workflow.autoLockRecord === true }), // evidence at the test stage: runner/evidence.js, site/routes-evidence.js
    /** Pasted pictures for pin notes (Task 17): saved in the job's own folder (lib/pictures.js, site/routes-pictures.js). */
    pictures: {
      save: async (slug, bytes) => savePicture((await jobOf(slug)).dir, bytes),
      file: async (slug, name) => pictureFile((await jobOf(slug)).dir, name),
    },
    recordSecret,
    /**
     * An easter egg found, or something the page saw you do (a theme tried), from fixed lists only.
     * Recorded once, as an audit line, so the ledger can always be rebuilt. Nothing while Play is Off.
     * The teapot, the headers and the Hex Sommelier are the dashboard's to find, never the page's.
     */
    async playEvent({ secret, id, kind }) {
      if (secret && !PAGE_SECRETS.includes(id)) throw new HttpError(400, 'Unknown secret.');
      if (!secret && !(Object.hasOwn(PLAY_EVENTS, kind) && PLAY_EVENTS[kind].includes(id))) throw new HttpError(400, 'Unknown play event.');
      if (!playOn()) return { recorded: false, reason: 'Play mode is off.' };
      const ledger = await playbook.current();
      // A hidden theme (CRT Terminal, Gold) counts only once the ledger has unlocked it.
      if (!secret && kind === 'theme' && !themeUnlocked(ledger, id)) throw new HttpError(409, 'That theme is still locked.');
      const already = secret ? Boolean(ledger?.secrets?.[id]) : Boolean(ledger?.themes?.[id]);
      if (!already) {
        await state.audit(secret ? { action: 'play-secret', id } : { action: 'play-event', kind, id });
        await playbook.refresh();
      }
      const view = ledgerView(playbook.ledger, playNow);
      return { recorded: !already, secrets: view.secrets, themesTried: view.themesTried };
    },
    teapot: TEAPOT,
    orbit: {
      status: orbitStatus, inbox: orbitInbox, autoStartView, suggester, client: orbit, url: () => orbitUrl, withJobs, httpError: orbitHttpError,
      /** Save a pasted token (and wire up the Foreman's MCP entry). Throws OrbitError in plain words. */
      async saveToken(body) {
        const was = await orbitSettings();
        const days = [7, 30, 90].includes(body.expiresInDays) ? body.expiresInDays : null;
        const typedUrl = typeof body.url === 'string' && body.url.trim() ? body.url : (was.url ?? env.STARBASE_ORBIT_URL);
        let saved;
        try { saved = await setToken(body.token, { store: orbitStore, claudeSettingsFile: CLAUDE_SETTINGS_FILE, orbitUrl: typedUrl }); } catch (err) { throw orbitHttpError(err); }
        const now = new Date();
        await state.setSettings({ orbit: { url: normalizeOrbitUrl(typedUrl), savedAt: now.toISOString(), expiresAt: days ? new Date(now.getTime() + days * 86_400_000).toISOString() : null } });
        await state.audit({ action: 'orbit-token', what: 'saved', store: saved.store, mcp: MCP_NAME });
        // An entry left in the file it used to be written to (Claude Code doesn't read it there): moved.
        if (legacySettingsFile && path.resolve(legacySettingsFile) !== path.resolve(CLAUDE_SETTINGS_FILE)) {
          if (await removeMcpEntry(legacySettingsFile).catch(() => false)) await state.audit({ action: 'orbit-mcp-moved', from: legacySettingsFile, to: CLAUDE_SETTINGS_FILE, mcp: MCP_NAME });
        }
        orbitInbox.reset();
        await startOrbit();
        await orbitInbox.refresh(); // says at once whether Orbit takes the token
        return orbitStatus();
      },
      /** Forget the token: out of the store, and the MCP entry out of Claude Code's settings. */
      async clearToken() {
        await clearToken({ store: orbitStore, claudeSettingsFile: CLAUDE_SETTINGS_FILE });
        if (legacySettingsFile && path.resolve(legacySettingsFile) !== path.resolve(CLAUDE_SETTINGS_FILE)) await removeMcpEntry(legacySettingsFile).catch(() => false);
        const was = await orbitSettings();
        await state.setSettings({ orbit: { url: was.url ?? null, savedAt: null, expiresAt: null } });
        await state.audit({ action: 'orbit-token', what: 'cleared' });
        orbitInbox.reset();
        await startOrbit();
        return orbitStatus();
      },
    },
    integrator,
    /** Review rounds (packet Q): the panel's routes (site/routes-review.js). */
    review: {
      list: () => reviewRounds.list(), view: (slug) => reviewRounds.view(slug),
      // A review round's action is a ship step: done, the job leaves Ready for you to try.
      act: async (slug, action, body) => { const out = await reviewRounds.act(slug, action, body); await featureBySlug(slug).then((f) => markActed(f?.dir), () => {}); return out; },
      setSettings: (body) => reviewRounds.setSettings(body),
      github: () => flow.view().github ?? null,
      httpError: (err) => (err instanceof ReviewRefused ? new HttpError(err.status, err.message, err.code ? { code: err.code } : undefined) : err),
    },
    stacks: createStacks({ driver, state, featuresDir: FEATURES_DIR, registry: local.registry, integrator, readDirs, models: MODELS.map((m) => m.id), onChange: () => { invalidate(); notifyChange(); }, onSettings: settingsChanged }), // Stacks (packet K): runner/stacks.js
    /** An integration board refusal (lib/integrate.js IntegrateError) as the answer the page has always had. */
    integrateHttpError: (err) => (err instanceof IntegrateError ? new HttpError(err.status, err.message) : err),
    /** Something outside the runner changed what the page shows (the screens server went down): every page fetches again. */
    changed() { invalidate(); notifyChange(); },
  };
  testingOf = (slug) => local_.evidence.progressWords(slug);
  waitingToTestOf = (slug) => local_.evidence.waitsTurn(slug);
  // A recording's line moving, or its progress gone, changes that job's card (`testing`, its lane): the pages fetch
  // again. The card reads the progress live, so nothing cached is dropped. Lines that come close together make one
  // change (at most one per job each 150 ms, always one after the last).
  const testingMoved = new Map(); // slug -> its pending change
  on('evidence', (slug, data) => {
    // A recording ended: the go-ahead to PR #1 may wait for it, so Auto's pass looks now (once the recorder has let go of it).
    if (data?.outcome === 'recorded' || data?.outcome === 'not-recorded') setTimeout(() => { auto.pass(); }, 300).unref?.();
    if (data?.outcome !== 'progress' || !slug || testingMoved.has(slug)) return;
    testingMoved.set(slug, setTimeout(() => {
      testingMoved.delete(slug);
      broadcast('change', { at: Date.now() });
      events.emit('change', slug, { at: Date.now() });
    }, 150));
  });

  // ---------- After a restart (runner/replay.js) ----------

  // Sending anything to the job, or marking it done, ends its restart pause.
  state.on('audit', (e) => {
    if (!e.featureDir || !restartPaused.has(e.featureDir)) return;
    if (e.action === 'send' || e.action === 'close') { restartPaused.delete(e.featureDir); invalidate(); }
  });

  // Replies a clean stop paused carry on by themselves: tried now and every few seconds while one
  // waits, once the job's lock is free (another process may hold it: a terminal, another copy of
  // Starbase) and no usage limit holds.
  let resumeTimer = null;
  let resuming = false;
  const RESUME_EVERY_MS = 3000;
  async function carryOnAfterRestart() {
    if (resuming) return;
    resuming = true;
    try {
      for (const [dir, p] of [...restartPaused]) {
        // A job being started again on another model is skipped (its entry stays, tried again on the next tick).
        if (p.how !== 'clean' || limits.isLimited() || closing.has(dir) || restarting.has(dir)) continue;
        let held = null;
        try { held = heldElsewhere(dir); } catch { held = null; }
        if (held) continue;
        const f = (await features()).find((x) => x.dir === dir);
        if (!f || f.closed) { restartPaused.delete(dir); continue; }
        const drive = await driveState(f);
        // Picked up in a terminal meanwhile: that session is the terminal's now.
        if (drive.mode === 'terminal') { restartPaused.delete(dir); invalidate(); continue; }
        if (drive.mode === 'running') continue;
        const cwd = knownWorkspace(f.auto)?.worktree ?? p.cwd ?? drive.cwd ?? f.repoPath;
        if (!cwd) { restartPaused.delete(dir); continue; }
        try {
          const run = await driver.start({
            featureDir: dir, slug: f.slug, title: f.title, cwd, sessionId: p.sessionId, model: p.model ?? drive.model ?? OPUS,
            text: RESTART_TEXT, kind: RESUME_KIND, additionalDirectories: await readDirsFor(f),
          });
          restartPaused.delete(dir);
          await state.audit({ action: 'resumed', featureDir: dir, slug: f.slug, runId: run.id, sessionId: p.sessionId, via: 'auto' });
        } catch (err) {
          // Taken meanwhile: tried again later. Anything else: left for you (the job shows paused).
          if (!(err instanceof JobLocked) && !(err instanceof Busy)) {
            console.error(`resume after restart (${f.slug}):`, err.message);
            restartPaused.set(dir, { ...p, how: 'crash', clean: true });
          }
        }
        invalidate();
      }
    } finally {
      resuming = false;
    }
    // A pause dropped without a reply (a terminal took it, no folder, the start failed): its waiting message goes now or says why.
    flushAllWaiting().catch(() => {});
    testHooks?.carriedOn?.(); // tests only: one pass is done
    if (![...restartPaused.values()].some((p) => p.how === 'clean') && resumeTimer) { clearInterval(resumeTimer); resumeTimer = null; }
  }
  function startCarryingOn() {
    if (resumeTimer || ![...restartPaused.values()].some((p) => p.how === 'clean')) return;
    resumeTimer = setInterval(() => { carryOnAfterRestart().catch((err) => console.error(err)); }, RESUME_EVERY_MS);
    resumeTimer.unref?.();
    carryOnAfterRestart().catch((err) => console.error(err));
  }

  /** The replay (runner/replay.js): rebuilds each open job's restart pause and status-check count. */
  async function replayRestart() {
    const jobs = await replay({ state, featuresDir: FEATURES_DIR });
    for (const [dir, j] of jobs) {
      if (j.cutOff) restartPaused.set(dir, { how: j.cutOff, at: j.cutOffAt ?? new Date().toISOString(), runId: j.runId, sessionId: j.sessionId, cwd: j.cwd, model: j.model, slug: j.slug });
      if (j.statusTries || j.statusErrors.length) {
        driver.statusChecks.set(dir, { seen: undefined, tries: j.statusTries, errors: j.statusErrors, cardId: null, silenced: false, session: j.sessionId ? { sessionId: j.sessionId, model: j.model } : null });
      }
    }
    return jobs;
  }
  // Tests only: the replay start() makes, without the watchers and timers start() opens; a start with
  // `internal` (as Auto start makes one), which no request can pass.
  if (testHooks && typeof testHooks === 'object') {
    testHooks.replay = replayRestart;
    testHooks.startJob = (body, internal) => HANDLERS.start(body, internal);
    testHooks.checkParked = checkParkedGates; // one look for parked gates, without start()'s timer
    testHooks.flushWaiting = flushAllWaiting; // start()'s look at the messages waiting for the Foreman
    testHooks.carryOn = carryOnAfterRestart; // one pass of the carry-on after a restart, without start()'s timer
  }

  // ---------- Start and stop ----------

  let started = false;
  /**
   * Opens the runner. listen: opens the site's port (the host's server.listen, which prints the
   * console lines); the background work that used to start once the port was open starts after it.
   */
  async function start({ listen = async () => {} } = {}) {
    if (started) return;
    started = true;
    await limits.load();
    await startGateParking();
    await checkSkill(); // read once at start; /api/meta re-reads only when the file changes
    // Before the routes open: what the last stop (or crash) left (runner/replay.js).
    await replayRestart();
    watch(FEATURES_DIR, featuresWatch);
    watch(PROJECTS_DIR, throttledChange(2000));
    await listen();
    // How `starbase resume` finds this service (runner/service-file.js): pid, port, token.
    if (TOKEN && PORT) { try { writeServiceFile(state.dir, { pid: process.pid, host: HOST, port: PORT, token: TOKEN }); } catch (err) { console.error('service.json:', err.message); } }
    // The play ledger: read play.json, or rebuild it from the audit log when it is missing. Not while Play is Off.
    if (playOn()) playbook.refresh().catch((err) => console.error('play ledger:', err));
    // The flow map: fetch and read PRs now, then every 10 minutes; recount locally every minute.
    flow.start();
    // The top bar's usage meters: read now, then every minute.
    planUsage.start();
    // The Orbit inbox: polled once there is a token (every minute while Auto start is on; else every 15 minutes, or 3 while one is open).
    startOrbit().catch((err) => console.error('orbit:', err.message));
    refreshRunTypical().catch(() => {});
    // What waits for you now: later changes are told as notifications, these never are.
    checkWaiting().catch(() => {});
    // A gate Auto can't act on stops it after ten minutes (runner/auto.js): the pass looks about once a minute even when nothing changes.
    setInterval(() => { auto.pass(); unlockPass(); }, 60_000).unref?.();
    // Replies the last clean stop paused carry on.
    startCarryingOn();
    // Messages waiting for the Foreman at the last stop go now (one whose reply carries on first goes when it ends).
    // One for a job folder that is gone is dropped.
    for (const dir of waitingMessages.dirs()) if (!fs.existsSync(dir)) await waitingMessages.cancel(dir).catch(() => {});
    // Then jobs in Auto that waited at the last stop carry on: his messages have had their turn.
    flushAllWaiting().catch((err) => console.error('waiting messages:', err.message)).finally(() => { auto.pass(); });
    // The hosted site (packet 2A): idle until `starbase login` pairs this laptop.
    if (siteLinkOn) startSiteLink().catch((err) => console.error('site link:', err.message));
  }

  let siteLink = null;
  async function startSiteLink() {
    const store = await siteTokenStore({ stateDir: state.dir, prefer: orbitStorePrefer === 'file' ? 'file' : 'auto' });
    let version = '';
    try { version = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version ?? ''; } catch { /* unknown */ }
    if (stopping) return;
    siteLink = createSiteLink({
      runner: { read, handle, on, local: local_ }, stateDir: state.dir, store, version,
      // The site's decisions are audited here too (who, from the site, what on), and this laptop's go up.
      audit: (line) => state.audit(line), onAudit: (fn) => { state.on('audit', fn); return () => state.off('audit', fn); },
    }).start();
  }

  /**
   * Stopping pauses any reply in progress; sessions stay resumable. Dev servers and commands
   * started from the page stop too. One audit line `service-stop` names the replies paused (and
   * those still waiting to carry on from the last restart), so the next start resumes them.
   */
  let stopping = null;
  function stop() {
    mirrorsOff = true;
    stopping ??= (async () => {
      if (resumeTimer) { clearInterval(resumeTimer); resumeTimer = null; }
      awake?.set(false);
      siteLink?.stop();
      jobPages.close();
      const active = driver.list().filter((r) => ACTIVE_RUN.has(r.status));
      const paused = active.map((r) => ({ runId: r.id, slug: r.slug, featureDir: r.featureDir, sessionId: r.sessionId, model: r.model, cwd: r.cwd, kind: r.kind }));
      for (const [dir, p] of restartPaused) {
        if (p.how === 'clean' && !paused.some((x) => x.featureDir === dir)) paused.push({ runId: p.runId, slug: p.slug, featureDir: dir, sessionId: p.sessionId, model: p.model, cwd: p.cwd, kind: RESUME_KIND });
      }
      try { await state.audit({ action: 'service-stop', pid: process.pid, paused }); } catch (err) { console.error('service-stop:', err.message); }
      for (const r of active) driver.stop(r.id);
      local.stopAll(); // dev servers and commands started from the page stop with it
      removeServiceFile(state.dir);
    })();
    return stopping;
  }

  /**
   * The events the runner sends up. type: one of lib/protocol.js EVENT_TYPES (fn(job, data, opts)),
   * '*' for all of them (fn(type, job, data, opts)), or 'legacy' for the classic page's stream
   * (fn(event, data)). Returns a function that stops listening.
   */
  function on(type, fn) {
    if (type === 'legacy') { out.on('legacy', fn); return () => out.off('legacy', fn); }
    if (type !== '*' && !EVENT_TYPES.includes(type)) throw new Error(`Not an event the runner sends: ${type}`);
    const listener = type === '*' ? fn : (t, job, data, opts) => { if (t === type) fn(job, data, opts); };
    out.on('event', listener);
    return () => out.off('event', listener);
  }

  // `auto` is for code inside this computer (the tests, a later task): the pass, the set of
  // jobs being started again, the look at what waits for you. The site and the pages reach the runner only through handle and read.
  // A decision sent as Auto ({ by: 'auto' }) is reachable only from inside: the pass, and a test's hooks, never this object.
  if (testHooks && typeof testHooks === 'object') testHooks.decideGate = gateDecision;
  return { handle, read, local: local_, on, start, stop, auto: { pass: auto.pass, restarting, checkWaiting, checkLevels, leftCard: (id) => auto.leftCard(id) } };


}
