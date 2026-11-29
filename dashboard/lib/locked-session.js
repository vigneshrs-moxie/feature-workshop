// A session in the locked workspace: how the driver starts one and answers its calls (lib/driver.js). What the lock is, and why
// nothing leaves it: auto-lock.js; what Starbase runs itself: auto-outside.js; which lines still stop: auto-rules.js
// lockedVerdict. The rule of this file: code inside the lock is hostile and so may the model's command lines be, so what
// can't be told is refused, and a call is only ever passed on as this file wrote it.
//
//   startLock(lockOf, run)         the run's lock (lockOf, the runner's), whole, or null for a job that is not locked; a throw,
//                                  a half record or 30 seconds ends the reply before any session starts
//   makeLock({ … })                a job's lock, made from what the runner knows of it: what lockOf gives
//   userParts({ settings, claude })   what the person's own Claude Code settings give a locked session: the servers it may have,
//                                  and the settings it starts with. Throws, naming it, when they would widen the lock
//   lockedOptions(lock, options, added)   the query options: the driver's that are known here, then the lock's
//   new LockedCalls({ … })         hook(…) and ask(…): the answers of the PreToolUse hook and of canUseTool
//
// A Bash call, in this order: a hard line that refuses, refuses; a merge, a database change or a push that is not the job's own,
// anywhere in the line, stops as on any Auto job; a line of network git or gh is judged as it is written by today's whole road
// (rules, go-ahead, routine list, card, Approver), and when that allows it Starbase runs it (runOutside), and a build the same
// way without a judge; everything else runs, locked. Whatever runs is rebuilt from the command, its description, its time limit
// and whether it runs in the background (insideInput), with the lock's prefix in front: no flag or field of the model's passes.
// A line Starbase ran is not in the call any more: the call shows the saved output and goes on with the line's rest, locked.
//
// The edit tools run outside the lock, so there is one race that can't be closed here: a program of the job's that still runs can
// swap a folder of the worktree for a link between the look (writeTarget) and the write, as often as it likes, and an Edit then
// writes the rest of the file too, which that program may have written. Accepted, and watched: after each edit where it landed is
// looked at again (seenNow, wentWrong). What is not as it was ends the reply and
// stops Auto. That finds it, it does not prevent it, and a swap put back at once, with the same text in the right place, is not seen.
// A read (Read, Grep) has the same race and no such look.
//
// What Claude Code starts by itself runs outside the lock with the worktree as its folder, so it must find no program there:
// servers are the http ones only (strictMcpConfig), plugins are off (their hooks and language servers), no worktree is made
// (its git would run hooks), and the person's own hooks must not go through npx, npm or a relative path.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { insidePrefix, lockedEnv, lockFor, makeLockTemp, seedScratch } from './auto-lock.js';
import { insideLine, parseOutside, runOutside } from './auto-outside.js';
import { lockedVerdict } from './auto-rules.js';
import { hardLine } from './hard-lines.js';
import { readPlain } from './plain-read.js';
import { TOKEN_ENV } from './orbit.js';

const LOCK_TIMEOUT = 30_000;
/** The PreToolUse hook's own time limit, in seconds: past it Claude Code does not run the call. Nothing is run in the hook, only judged. */
const HOOK_SECONDS = 600;
export const CHECK_FAILED = 'Auto could not check this step, so it did not run.';

const isObject = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
const isAbsolute = (x) => typeof x === 'string' && path.isAbsolute(x);

// ---------- starting ----------

/** What is missing from a lock's record, or null when it is whole. */
function missing(lock) {
  if (!isObject(lock)) return 'it is not a record';
  const { sandbox: s, env } = lock;
  const on = isObject(s) && s.enabled === true && s.failIfUnavailable === true && s.allowUnsandboxedCommands === false && Array.isArray(s.excludedCommands) && !s.excludedCommands.length
    && s.network?.strictAllowlist === true && s.network.allowLocalBinding === false && s.filesystem?.disabled === false && s.filesystem.denyWrite?.length > 0 && s.filesystem.denyRead?.length > 0 && Array.isArray(s.credentials?.envVars);
  if (!on) return 'the sandbox\'s settings';
  for (const k of ['temp', 'emptyDir', 'bodyDir']) if (!isAbsolute(lock[k])) return k;
  for (const k of ['worktree', 'featureDir', 'gitDir', 'gitCommonDir', 'home']) if (!isAbsolute(lock.places?.[k])) return `places.${k}`;
  if (!isObject(env) || env.CLAUDE_CODE_TMPDIR !== lock.temp) return 'the environment';
  // A token Claude Code itself needs may be in it only when its locked commands don't get it.
  const open = lockedEnv(env, { temp: lock.temp });
  const closed = new Set(s.credentials.envVars.filter((v) => v?.mode === 'deny').map((v) => v.name));
  const shown = Object.keys(env).find((n) => !(n in open) && !closed.has(n));
  if (shown) return `the environment (${shown} is not hidden from commands)`;
  if (typeof lock.prefix !== 'string' || !/^export .*; $/s.test(lock.prefix)) return 'the prefix';
  if (!Array.isArray(lock.additionalDirectories) || !lock.additionalDirectories.every(isAbsolute)) return 'the folders';
  if (!isObject(lock.mcpServers) || !Object.values(lock.mcpServers).every(isRemote)) return 'the servers';
  if (!isObject(lock.settings)) return 'the settings';
  return null;
}

/** The run's lock, or null when the job is not locked. Never longer than the time limit; never half a lock. */
export async function startLock(lockOf, run, { timeout = LOCK_TIMEOUT, tries = 2 } = {}) {
  try { return await startOnce(lockOf, run, timeout); } catch (err) {
    if (tries > 1 && err?.late === true) return startLock(lockOf, run, { timeout, tries: tries - 1 }); // a busy Mac: once more
    throw err;
  }
}

async function startOnce(lockOf, run, timeout) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('The locked workspace can\'t be made: it took longer than 30 seconds, twice.'), { late: true })), timeout); });
  try {
    const asked = Promise.resolve().then(() => lockOf(run));
    asked.catch(() => {});
    const lock = await Promise.race([asked, late]);
    if (lock === null) return null;
    const gap = missing(lock);
    if (gap) throw new Error(`The locked workspace can't be made: its record is not whole (${gap}).`);
    return lock;
  } finally { clearTimeout(timer); }
}

// ---------- the person's own Claude Code settings ----------

const REMOTE_KEYS = new Set(['type', 'url', 'headers', 'timeout']);
const REMOTE_TYPES = new Set(['http', 'streamable-http', 'sse']);
// A header's value is in the session's command line, so it is a variable's name (Bearer ${ORBIT_FEEDBACK_TOKEN}), never a token.
const HEADER_VALUE = /^(?:[A-Za-z]+ )?\$\{[A-Z][A-Z0-9_]*\}$/;
/** A server reached over https, with no program to start (a command, a headersHelper) and no token written out. */
function isRemote(server) {
  return isObject(server) && REMOTE_TYPES.has(server.type) && Object.keys(server).every((k) => REMOTE_KEYS.has(k)) && typeof server.url === 'string' && /^https:\/\/[^\s@$?#\\]+$/.test(server.url)
    && (server.headers === undefined || (isObject(server.headers) && Object.entries(server.headers).every(([k, v]) => /^[A-Za-z][A-Za-z0-9-]*$/.test(k) && typeof v === 'string' && HEADER_VALUE.test(v))));
}

// Settings of the sandbox that can't widen it, or that the lock's own override. Every other one that is there and not empty does.
const SANDBOX_FINE = new Set(['enabled', 'failIfUnavailable', 'autoAllowBashIfSandboxed', 'allowUnsandboxedCommands', 'ignoreViolations', 'filesystem.denyWrite', 'filesystem.denyRead', 'network.deniedDomains']);
const empty = (v) => v === null || v === undefined || v === false || (typeof v === 'object' && Object.values(v).every(empty));
function sandboxWidens(sandbox) {
  if (!isObject(sandbox)) return empty(sandbox) ? null : 'sandbox';
  for (const [k, v] of Object.entries(sandbox)) {
    if (k === 'filesystem' || k === 'network') {
      if (!isObject(v) && !empty(v)) return `sandbox.${k}`;
      for (const [k2, v2] of Object.entries(v ?? {})) if (!SANDBOX_FINE.has(`${k}.${k2}`) && !empty(v2)) return `sandbox.${k}.${k2}`;
    } else if (!SANDBOX_FINE.has(k) && !empty(v)) return `sandbox.${k}`;
  }
  return null;
}
// An allow rule that opens a place for writing (Claude Code joins every edit rule to the sandbox's write list) or a site.
const WIDE_RULE = /^\s*(?:Edit|Write|MultiEdit|NotebookEdit|Update)\b|^\s*WebFetch\s*\(\s*domain:/i;
// A command Claude Code starts by itself, in the worktree, outside the lock: one that finds a program or a file there is the job's.
const BY_FOLDER = /(?:^|[\s;&|("'`/])(?:npx|npm|pnpm|pnpx|yarn|bunx|bun|deno|corepack)(?:["'\s;]|$)|CLAUDE_PROJECT_DIR|(?:^|[\s"'=;&|(])\.{1,2}\/|\bnode\s+(?:-\S+\s+)*["']?(?![-"'/~$])\w/;
const RUNS_FILE = /\b(?:node|python[\d.]*|bash|sh|zsh|ruby|perl|php|tsx|ts-node)\s+(?:-\S+\s+)*["']?(?![-"'/~$])\w[^\s"']*\.\w+/;
const firstWord = (c) => (/^\s*(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(c) ?? []).slice(1).find((x) => x !== undefined) ?? '';
const relative = (w) => w.includes('/') && !/^(?:\/|~\/|\$|[a-z][a-z0-9+.-]*:\/\/|-{1,2}[\w-]+=(?:\/|~\/|\$))/i.test(w);
const byFolder = (c) => typeof c === 'string' && (BY_FOLDER.test(c) || RUNS_FILE.test(c) || relative(firstWord(c)) || c.split(/[\s"'=;&|()<>]+/).some(relative));
/** One hook of the person's: its command and its arguments (either form), as one line; a kind that is not known counts as one that runs a file. */
const hookLine = (h) => (isObject(h) ? (h.type === undefined || ['command', 'prompt', 'agent', 'http', 'mcp_tool'].includes(h.type) ? [h.command, ...(Array.isArray(h.args) ? h.args : [])].filter((x) => typeof x === 'string').join(' ') : `./${String(h.type)}`) : null);
const PROGRAM_KEYS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper', 'proxyAuthHelper'];

/** The first thing in the person's settings a locked session can't start with, in words, or null. */
function widens(settings) {
  const sandbox = sandboxWidens(settings.sandbox);
  if (sandbox) return sandbox;
  const { permissions: p, hooks, env } = settings;
  for (const [what, v, ok] of [['permissions', p, isObject], ['permissions.allow', p?.allow, Array.isArray], ['permissions.additionalDirectories', p?.additionalDirectories, Array.isArray], ['hooks', hooks, isObject], ['env', env, isObject], ['enabledPlugins', settings.enabledPlugins, isObject]]) {
    if (v !== undefined && v !== null && !ok(v)) return `${what}, in a form Starbase can't read`;
  }
  const rule = (p?.allow ?? []).find((r) => typeof r !== 'string' || WIDE_RULE.test(r));
  if (rule !== undefined) return `permissions.allow: ${typeof rule === 'string' ? rule.slice(0, 120) : 'a rule Starbase can\'t read'}`;
  if (p?.additionalDirectories?.length) return `permissions.additionalDirectories: ${String(p.additionalDirectories[0]).slice(0, 120)}`;
  const temp = Object.keys(env ?? {}).find((n) => /^(CLAUDE_TMPDIR|CLAUDE_CODE_TMPDIR|CLAUDE_CODE_SHELL_PREFIX|BASH_ENV|ZDOTDIR)$/i.test(n));
  if (temp) return `env.${temp}`;
  const commands = [...Object.entries(hooks ?? {}).flatMap(([event, list]) => (Array.isArray(list) ? list : []).flatMap((m) => (Array.isArray(m?.hooks) ? m.hooks : []).map((h) => [`hooks.${event}`, hookLine(h)]))),
    ...PROGRAM_KEYS.map((k) => [k, settings[k]]), ['statusLine', settings.statusLine?.command], ['fileSuggestion', settings.fileSuggestion?.command]];
  const bad = commands.find(([, c]) => byFolder(c));
  return bad ? `${bad[0]}: ${String(bad[1]).slice(0, 120)} (it would run a program found in the job's folder, outside the lock)` : null;
}

const parsed = (text, what) => {
  if (text === null || text === undefined) return {};
  let out = null;
  try { out = JSON.parse(text); } catch { out = null; }
  if (!isObject(out)) throw new Error(`The locked workspace can't be made: ${what} can't be read.`);
  return out;
};

/**
 * What the person's own Claude Code settings give a locked session. settings: ~/.claude/settings.json's text, claude: the text of
 * the file that names their servers (~/.claude.json); null when there is no such file. Throws, naming the line, when the settings
 * would widen the lock.
 *   mcpServers  the servers it may have (strictMcpConfig): reached over https, nothing to start
 *   settings    its own settings, over the person's: every plugin off, also those Claude Code fetches from claude.ai, and its connectors
 *   keepEnv     the token variables Claude Code itself needs for those servers; hideEnv: more names its commands must not see
 */
export function userParts({ settings = null, claude = null } = {}) {
  const own = parsed(settings, 'your Claude Code settings (~/.claude/settings.json)');
  const widen = widens(own);
  if (widen) throw new Error(`The locked workspace can't be made: your Claude Code settings (~/.claude/settings.json) hold ${widen}, which would open it. Take that out of the file.`);
  const servers = parsed(claude, 'your Claude Code servers (~/.claude.json)').mcpServers ?? {};
  if (!isObject(servers)) throw new Error('The locked workspace can\'t be made: your Claude Code servers (~/.claude.json) can\'t be read.');
  const mcpServers = Object.fromEntries(Object.entries(servers).filter(([name, s]) => /^[A-Za-z0-9_-]+$/.test(name) && isRemote(s)));
  const keepEnv = JSON.stringify(mcpServers).includes(`\${${TOKEN_ENV}}`) ? [TOKEN_ENV] : [];
  const names = Object.keys(own.env ?? {});
  const open = lockedEnv(Object.fromEntries(names.map((n) => [n, String(own.env[n])])));
  return {
    mcpServers, keepEnv, hideEnv: [...new Set([...keepEnv, ...names.filter((n) => !(n in open))])],
    settings: { enabledPlugins: Object.fromEntries(Object.keys(own.enabledPlugins ?? {}).map((id) => [id, false])), syncClaudeAiPlugins: false, disableClaudeAiConnectors: true },
  };
}

// ---------- making a lock ----------

const textOf = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch (err) { if (err?.code === 'ENOENT') return null; throw new Error(`The locked workspace can't be made: ${file} can't be read.`); } };
/** A folder of Starbase's own, for nobody else: there, no link, closed to others. Made when it is not. */
function ownFolder(dir) {
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (err) { if (err?.code !== 'EEXIST') throw new Error(`The locked workspace can't be made: ${dir} can't be made.`); }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0) throw new Error(`The locked workspace can't be made: ${dir} is not Starbase's own folder.`);
  return dir;
}

// Variables that make Claude Code start something of its own, or treat its commands another way, whatever the settings say.
const SWITCHES = /^CLAUDE_CODE_(SHELL_PREFIX|SUBPROCESS_ENV_SCRUB|SYNC_PLUGINS|PLUGIN_DIRS|PLUGIN_SEED_DIR|USE_COWORK_PLUGINS)$/i;
const withoutSwitches = (env) => Object.fromEntries(Object.entries(env ?? {}).filter(([n]) => !SWITCHES.test(n)));

/**
 * One job's lock, for one reply (startLock says what it must hold). Throws, in words, when any of it can't be made.
 *   workspace       the job's, from its record (lib/auto.js workspaceOf), with mainCheckout
 *   featureDir, stateDir, home, readRoots, otherCheckouts, otherJobs   lockFor's
 *   env             the environment a session of any job would have, the Orbit token in it
 *   settingsFile, claudeFile   the person's Claude Code settings, and the file that names their servers
 *   forkRemote, forkOwner, orgRepo   where the job pushes and opens its pull request (null: Starbase then runs no such line)
 *   additionalDirectories      the session's own folders; skillsDir: where the workflow's skills are installed; base: where temp folders are made (makeLockTemp)
 *   sessionId                  the session this reply resumes, or null (lockFor: only its tool-results are read)
 */
export function makeLock({ workspace, mainCheckout, featureDir, stateDir, home, readRoots, otherCheckouts = [], otherJobs = [], env, settingsFile, claudeFile, forkRemote = null, forkOwner = null, orgRepo = null, additionalDirectories, skillsDir = null, sessionId = null, base }) {
  const { worktree, gitDir, gitCommonDir, branch } = workspace;
  const parts = userParts({ settings: textOf(settingsFile), claude: textOf(claudeFile) });
  const temp = makeLockTemp({ featureDir, ...(base ? { base } : {}) });
  const sandbox = lockFor({ worktree, featureDir, mainCheckout, gitCommonDir, gitDir, branch, stateDir, home, otherCheckouts, otherJobs, readRoots, temp, sessionId });
  // Once for a temp folder, before any session of the job (the mark is where its commands can't write): later, something of the job's may still run.
  const seeded = path.join(temp, 'seeded');
  if (!fs.lstatSync(seeded, { throwIfNoEntry: false })) { seedScratch({ home, temp }); fs.writeFileSync(seeded, '', { mode: 0o600 }); }
  const emptyDir = ownFolder(path.join(temp, 'empty'));
  if (fs.readdirSync(emptyDir).length) throw new Error('The locked workspace can\'t be made: its empty folder is not empty.');
  return {
    sandbox: { ...sandbox, credentials: { ...sandbox.credentials, envVars: [...sandbox.credentials.envVars, ...parts.hideEnv.filter((n) => !sandbox.credentials.envVars.some((v) => v.name === n)).map((name) => ({ name, mode: 'deny' }))] } },
    env: { ...lockedEnv(withoutSwitches(env), { temp }), ...Object.fromEntries(parts.keepEnv.filter((n) => typeof env?.[n] === 'string' && env[n]).map((n) => [n, env[n]])) },
    prefix: insidePrefix({ temp }), temp, emptyDir, bodyDir: ownFolder(path.join(fs.realpathSync.native(stateDir), 'lock-bodies')),
    places: { worktree, featureDir, gitDir, gitCommonDir, home }, additionalDirectories, branch, forkRemote, forkOwner, orgRepo,
    mcpServers: parts.mcpServers, settings: parts.settings, skillsDir, readRoots: (readRoots ?? []).filter(isAbsolute),
  };
}

// ---------- the query's options ----------

// The driver's own options a locked session keeps. Anything else (a plugin, an allowed tool, an argument for the program) is left out.
const KEPT = ['canUseTool', 'abortController', 'stderr', 'resume', 'model', 'pathToClaudeCodeExecutable'];
const AGENT_KEPT = ['description', 'prompt', 'model', 'effort', 'tools', 'disallowedTools', 'skills', 'maxTurns', 'background', 'memory', 'initialPrompt'];

/** The options of a locked session: the driver's own, of what was added to them (added) the effort and the crew, then the lock's over them. */
export function lockedOptions(lock, options, added = {}, landed = null) {
  const out = Object.fromEntries(KEPT.filter((k) => options[k] !== undefined).map((k) => [k, options[k]]));
  // A worker's definition brings no server, no permission mode and no hook of its own.
  if (typeof added.effort === 'string') out.effort = added.effort;
  if (isObject(added.agents)) out.agents = Object.fromEntries(Object.entries(added.agents).map(([n, a]) => [n, Object.fromEntries(AGENT_KEPT.filter((k) => a?.[k] !== undefined).map((k) => [k, a[k]]))]));
  return {
    ...out,
    cwd: lock.places.worktree,
    additionalDirectories: lock.additionalDirectories,
    permissionMode: 'default',
    settingSources: ['user'],
    sandbox: lock.sandbox,
    env: lock.env,
    strictMcpConfig: true,
    mcpServers: lock.mcpServers,
    settings: { ...(isObject(options.settings?.autoMode) ? { autoMode: options.settings.autoMode } : {}), ...lock.settings },
    hooks: {
      PreToolUse: (options.hooks?.PreToolUse ?? []).map((m) => ({ ...m, timeout: HOOK_SECONDS })),
      ...(landed ? Object.fromEntries(['PostToolUse', 'PostToolUseFailure'].map((event) => [event, [{ matcher: '^(Write|Edit|MultiEdit|NotebookEdit)$', hooks: [landed], timeout: HOOK_SECONDS }]])) : {}),
      // No worktree is made in a locked session, however it is asked for (EnterWorktree, an agent's isolation): a hook that names
      // no folder makes Claude Code give up.
      WorktreeCreate: [{ hooks: [async () => ({})] }],
    },
  };
}

// ---------- the calls ----------

/** The input a locked Bash call runs with, made from nothing: the only way one is ever passed on. */
export function insideInput(input, command, { background = true } = {}) {
  return {
    command,
    ...(typeof input?.description === 'string' ? { description: input.description } : {}),
    ...(Number.isFinite(input?.timeout) && input.timeout > 0 ? { timeout: input.timeout } : {}),
    ...(background && input?.run_in_background === true ? { run_in_background: true } : {}),
  };
}

/** Tools that run a command (or a program of the job's) some other way than Bash, or make a worktree. Refused; a tool no rule knows stops as today. */
export const CLOSED_TOOLS = Object.freeze({
  Monitor: 'Use Bash with run_in_background instead of Monitor: this job runs in its locked workspace.',
  PowerShell: 'Use Bash: this job runs in its locked workspace.',
  REPL: 'Use Bash: this job runs in its locked workspace.',
  LSP: 'Use Read and Grep: a language server would run outside the job\'s locked workspace.',
  EnterWorktree: 'This job already runs in its own worktree. Work there.',
  ExitWorktree: 'This job runs in its own worktree to its end.',
});
const ISOLATED = 'Start it without isolation: this job has its own worktree, and the worker works in it.';
const closedTool = (toolName, input) => CLOSED_TOOLS[toolName] ?? (/^(Agent|Task)$/.test(toolName) && input?.isolation !== undefined && input.isolation !== null ? ISOLATED : null);

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// Starbase's own files in a job's folder: a courtesy, so the crew does not write one by mistake. Only options.json and auto-log.md
// are closed to its commands (auto-lock.js); whatever reads the others must not trust them.
const OWN_FILES = new Set(['options.json', 'auto-log.md', 'lock.json', 'pr-feedback.json', 'pr-comments.json', 'review-rounds.json', 'prototype.json']);
const CODE_PARTS = new Set(['.git', '.claude', '.mcp.json']);
const fold = (x) => x.normalize('NFKC').toLowerCase(); // as the disk may compare two names
const under = (p, dir) => { const rel = path.relative(fold(dir), fold(p)); return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };

/** Where a file lands: its deepest folder that is there, as it really is, with the rest added. */
function landing(file) {
  const rest = [];
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    let real = null;
    try { real = fs.realpathSync.native(dir); } catch (err) {
      if (err?.code !== 'ENOENT' || dir === path.dirname(dir) || fs.lstatSync(dir, { throwIfNoEntry: false })) throw err; // a link that goes nowhere is not a folder to be made
      rest.unshift(path.basename(dir));
      continue;
    }
    if (!fs.lstatSync(real).isDirectory()) throw new Error('not a folder');
    return path.join(real, ...rest, path.basename(file));
  }
}

/**
 * Where an edit tool would write, for a locked job whose path Auto's rules let through:
 *   'inside'     the job's worktree or private folder, a plain file or a new one: it needs no card
 *   'odd'        there by its name, but a link, a file with a second name, one of Starbase's or Claude Code's own, or not to be told
 *   'temp'       a locked job's temp folder: Starbase's own, and another job's caches
 *   'elsewhere'  another place today's rules allow
 * It is a look, and these tools run outside the lock: what a program of the job's changes between the look and the write is not seen.
 */
export function writeTarget(file, { worktree, featureDir, temp }) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.split('/').some((x) => x !== x.trim())) return 'odd';
  const asked = path.resolve(file);
  let at = null;
  try { at = landing(asked); } catch { return 'odd'; }
  const temps = path.join(fs.realpathSync.native(path.dirname(temp)), 'sb-');
  for (const p of [at, asked]) if (fold(p).startsWith(fold(temps))) return 'temp';
  let root = null;
  try { root = [worktree, featureDir].map((r) => fs.realpathSync.native(r)).find((r) => under(at, r)) ?? null; } catch { return 'odd'; }
  if (!root) return [worktree, featureDir].some((r) => under(asked, r)) ? 'odd' : 'elsewhere';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(file) || asked !== file) return 'odd';
  const parts = fold(path.relative(fold(root), fold(at))).split(path.sep);
  if (parts.some((x) => CODE_PARTS.has(x)) || (parts.length === 1 && OWN_FILES.has(parts[0]))) return 'odd';
  // What Starbase's own checks said (runner/auto-checks.js): closed to the job's commands too.
  if (parts[0] === 'checks' && !under(root, worktree) && fold(root) !== fold(fs.realpathSync.native(worktree))) return 'odd';
  let stat = null;
  try { stat = fs.lstatSync(at); } catch (err) { if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return 'odd'; }
  return stat && (!stat.isFile() || stat.nlink !== 1) ? 'odd' : 'inside';
}

/** The file an edit tool names. */
const editFile = (toolName, input) => (toolName === 'NotebookEdit' ? input?.notebook_path : input?.file_path);

// ---------- what a locked job reads and writes with Claude Code's own tools ----------
// These tools run outside the lock, so the lock's read list does not bound them: they are bounded here. A read tool reads only
// inside the job's own folders (its worktree, its private folder, its lock's temp folder, the skills and agents, and this
// session's own tool-results), by real path, with macOS's other spellings of the same place (/System/Volumes/Data/…) folded
// first; an edit tool writes only a plain file of the worktree or the private folder (writeTarget 'inside'). Anything else is
// refused in words, with no card: no Approver judges a read of a secret or a write outside.

/** The read tools, and the field that names where each reads (none given: the session's folder). */
const READ_TOOLS = Object.freeze({ Read: 'file_path', NotebookRead: 'notebook_path', Grep: 'path', Glob: 'path', LS: 'path' });
export const READS_OWN = 'A locked job reads only its own folders.';
export const WRITES_OWN = 'A locked job writes only plain files of its own worktree and private folder.';
const DATA_VOLUME = '/System/Volumes/Data';

/** A place as it really is: the real path (of its deepest folder that is there, with the rest), the data volume's spelling folded; null when it can't be told. */
export function realPlace(p) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || /[\u0000-\u001f\u007f]/.test(p)) return null;
  let at = null;
  try { at = fs.realpathSync.native(p); } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return null;
    try { at = landing(path.resolve(p)); } catch { return null; }
  }
  for (let i = 0; i < 4 && (fold(at) === fold(DATA_VOLUME) || fold(at).startsWith(`${fold(DATA_VOLUME)}/`)); i++) at = at.slice(DATA_VOLUME.length) || '/';
  if (/^\/\.vol(\/|$)/i.test(at)) return null; // a place by its disk's numbers: not to be told
  return at;
}

/**
 * Where an edit's file is now, for the look before it and the look after: where it lands, the folders it goes through as they are
 * on the disk, and the file itself.
 */
export function seenNow(file, roots = []) {
  const at = path.resolve(String(file));
  const folders = new Map();
  // Only the folders inside the job's own (roots, as they really are): the lock writes no folder above them, and another worker may
  // make one again inside them, which is still seen.
  const within = (dir) => roots.some((r) => dir.startsWith(`${r}${path.sep}`) || dir === r);
  for (let dir = path.dirname(at); within(dir); dir = path.dirname(dir)) {
    const s = fs.lstatSync(dir, { throwIfNoEntry: false });
    folders.set(dir, s ? `${s.dev}:${s.ino}:${s.isDirectory() ? 'folder' : s.isSymbolicLink() ? 'link' : 'other'}` : null);
    if (dir === path.dirname(dir)) break;
  }
  const s = fs.lstatSync(at, { throwIfNoEntry: false });
  return { lands: landing(at), folders, file: s ? { plain: s.isFile() && s.nlink === 1, mark: `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}` } : null };
}

/** What is wrong with an edit that has run (done) or failed, from the looks before and after it; null when nothing is. */
export function wentWrong(before, after, { done, text = null }) {
  if (!before || !after) return 'no look';
  if (before.lands !== after.lands) return 'it lands elsewhere';
  for (const [dir, was] of before.folders) {
    const is = after.folders.get(dir);
    if (was !== null && is !== was) return `${dir} changed`;
    if (was === null && is !== null && !is?.endsWith(':folder')) return `${dir} is not a folder`;
  }
  if (after.file && !after.file.plain) return 'it is not a plain file';
  if (!done) return null;
  if (!after.file) return 'it is not there';
  if (before.file && before.file.mark === after.file.mark) return 'it is as it was';
  if (text === null) return null;
  // A whole file written: what is there must be it, or it was written somewhere else.
  let there = null;
  try { there = readPlain(after.lands); } catch { return 'it can\'t be read'; }
  return there.replace(/\r\n/g, '\n') === text.replace(/\r\n/g, '\n') ? null : 'it is not what was written';
}

/** The text of a git or gh line as the steps Starbase runs, on a line of their own: what today's road judges when more follows them. */
function stepsLine(steps, cwd) {
  const word = (w) => (/^[A-Za-z0-9_./:@%+,=-]+$/.test(w) ? w : quoted(w));
  let at = path.resolve(cwd);
  return steps.map((s) => {
    const go = s.cwd && s.cwd !== at ? `cd ${word(s.cwd)} && ` : '';
    at = s.cwd ?? at;
    return `${go}${[s.program, ...s.args].map(word).join(' ')}`;
  }).join(' && ');
}

// gh's own waiting (pr checks --watch) is left out: Starbase runs the line once and shows what it says.
function withoutWatch(steps) {
  return steps.map((s) => {
    if (s.program !== 'gh' || s.args[0] !== 'pr' || s.args[1] !== 'checks') return s;
    const args = [];
    for (let k = 0; k < s.args.length; k++) {
      if (s.args[k] === '--watch' || s.args[k] === '--fail-fast' || /^--interval=/.test(s.args[k])) continue;
      if (s.args[k] === '--interval' || s.args[k] === '-i') { k += 1; continue; }
      args.push(s.args[k]);
    }
    return { ...s, args };
  });
}

const ONLY_TEXT = ' If git or gh is only text in this line, write that text to a file with Write (a commit\'s message: git commit -F).';
export const LANDED_OUTSIDE = 'A file this job wrote may have landed outside its folder, so it needs you.';
const quoted = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const allow = (updatedInput) => ({ behavior: 'allow', updatedInput });
const deny = (message) => ({ behavior: 'deny', message });

/**
 * The answers to one locked run's calls, the Foreman's and every worker's alike.
 *   lock            startLock's record; run: the driver's
 *   port            the port Starbase is served on; check: orgPushCheck's
 *   rules(call)     what Auto's rules need to know for this call (the driver's autoCtx)
 *   autoStop(tool, input, hard, cwd)   Auto's rules today: a stop, an ask, or null
 *   refused(input, verdict, where) and ran(input, where, { code, reason })   writing down; they change no answer
 *   alarm(words)    a file may have landed outside: the reply ends and Auto stops
 *   build           { line(command, { cwd, worktree, featureDir }) -> { … } | { refused } | null, run(line, { run, places, temp, signal })
 *                   -> { code, output, timedOut } }, or null: a build runs in the lock as it is
 *   gate            runOutside's gate: a locked job's push and gh pr create wait for green checks (Never past red), or null
 *   outside         runOutside (the tests hand in one)
 */
export class LockedCalls {
  // A call's id -> the line it was rewritten to, so canUseTool knows its own when it is asked about it again.
  #written = new Map();
  // An edit's call id -> the look right before it.
  #before = new Map();

  constructor({ lock, run, port = null, check, rules, autoStop, refused = async () => {}, ran = async () => {}, alarm = async () => {}, build = null, gate = null, outside = runOutside }) {
    Object.assign(this, { lock, run, port, check, rules, autoStop, refused, ran, alarm, build, gate, outside });
  }

  /** The job's own folders, as written and as they really are. */
  #roots() {
    const { worktree, featureDir } = this.lock.places;
    return [...new Set([worktree, featureDir].flatMap((r) => { try { return [path.resolve(r), fs.realpathSync.native(r)]; } catch { return [path.resolve(r)]; } }))];
  }

  /** The look before an edit that is about to run. */
  #look(toolName, input, id) {
    if (!id) return;
    let seen = null;
    try { seen = seenNow(editFile(toolName, input), this.#roots()); } catch { seen = null; }
    this.#before.set(id, seen);
    if (this.#before.size > 500) this.#before.delete(this.#before.keys().next().value);
  }

  /** The hook after an edit tool (PostToolUse, PostToolUseFailure): where it landed, against where it was judged. */
  async landed(input) {
    const id = input?.tool_use_id ?? null;
    const before = this.#before.get(id) ?? null;
    this.#before.delete(id);
    const done = input?.hook_event_name === 'PostToolUse';
    // A call that failed before it was looked at (Claude Code refused it) wrote nothing.
    if (!done && !before) return {};
    let wrong = null;
    try { wrong = wentWrong(before, seenNow(editFile(input.tool_name, input.tool_input), this.#roots()), { done, text: input.tool_name === 'Write' && typeof input.tool_input?.content === 'string' ? input.tool_input.content : null }); } catch { wrong = 'it can\'t be looked at'; }
    if (!wrong) return {};
    try { await this.alarm(LANDED_OUTSIDE, wrong); } catch { /* the reply ends all the same */ }
    return { continue: false, stopReason: LANDED_OUTSIDE };
  }

  /** Where a read tool may read: the job's own folders, as they really are. */
  #readRoots() {
    const { worktree, featureDir, home } = this.lock.places;
    const sid = typeof this.run?.sessionId === 'string' && /^[\w-]{1,100}$/.test(this.run.sessionId) ? this.run.sessionId : null;
    const results = sid && isAbsolute(home) ? path.join(home, '.claude', 'projects', worktree.replace(/[^A-Za-z0-9]/g, '-'), sid, 'tool-results') : null;
    return [worktree, featureDir, this.lock.temp, this.lock.skillsDir, ...(Array.isArray(this.lock.readRoots) ? this.lock.readRoots : []), results]
      .filter(isAbsolute).map((r) => realPlace(r)).filter(Boolean);
  }

  /** Why a read or edit tool is refused for where it reads or writes; null when it may go on (today's road then judges it). */
  #place(toolName, input, cwd) {
    if (EDIT_TOOLS.has(toolName)) {
      const where = writeTarget(editFile(toolName, input), { ...this.lock.places, temp: this.lock.temp });
      return where === 'inside' ? null : WRITES_OWN;
    }
    if (!Object.hasOwn(READ_TOOLS, toolName)) return null;
    const field = input?.[READ_TOOLS[toolName]];
    if (field !== undefined && field !== null && (typeof field !== 'string' || !field)) return READS_OWN;
    const at = field ?? cwd ?? this.lock.places.worktree;
    if (typeof at !== 'string' || (!path.isAbsolute(at) && !isAbsolute(cwd))) return READS_OWN;
    // A pattern that climbs or starts at the top reads outside whatever folder it is given.
    for (const pattern of [toolName === 'Glob' ? input?.pattern : null, toolName === 'Grep' ? input?.glob : null]) {
      if (pattern !== null && pattern !== undefined && (typeof pattern !== 'string' || pattern.startsWith('/') || pattern.startsWith('~') || pattern.split(/[/\\]/).includes('..'))) return READS_OWN;
    }
    const real = realPlace(path.resolve(isAbsolute(cwd) ? cwd : '/', at));
    if (!real) return READS_OWN;
    return this.#readRoots().some((r) => fold(real) === fold(r) || under(real, r)) ? null : READS_OWN;
  }

  /** What this file answers itself about a tool that is not Bash: { deny }, { allow: true }, or null. */
  #own(toolName, input, cwd = null) {
    const closed = closedTool(toolName, input);
    if (closed) return { deny: closed };
    let kept = null;
    try { kept = this.#place(toolName, input, cwd); } catch { kept = READ_TOOLS[toolName] ? READS_OWN : EDIT_TOOLS.has(toolName) ? WRITES_OWN : null; }
    if (kept) return { deny: kept };
    // A background task of this reply's own may be stopped; a skill that is installed only loads its text.
    if (/^(TaskStop|KillShell|KillBash)$/.test(toolName)) {
      const id = input?.task_id ?? input?.shell_id;
      return (this.run.backgroundTasks ?? []).some((t) => t.id === id) ? { allow: true } : { deny: 'That is not a background task of this reply that still runs.' };
    }
    if (toolName === 'ToolSearch') return { allow: true };
    if (toolName === 'Skill' && typeof this.lock.skillsDir === 'string' && /^[A-Za-z0-9][\w.-]*$/.test(String(input?.skill ?? '')) && fs.existsSync(path.join(this.lock.skillsDir, input.skill, 'SKILL.md'))) return { allow: true };
    return null;
  }

  /** One Bash line: { kind: 'refused', line, why } | { kind: 'today', stop, … } | { kind: 'outside', steps, rest } | { kind: 'build', build } | { kind: 'inside' }. */
  async #judge(command, cwd) {
    if (typeof command !== 'string' || !command.trim()) return { kind: 'refused', line: 'locked', why: 'There is no command in this call.' };
    let hard = hardLine('Bash', { command }, { cwd, port: this.port });
    if (hard) { try { hard = await this.check(hard, cwd); } catch { /* a failed lookup still asks */ } }
    const ctx = await this.rules({ toolName: 'Bash', input: { command } });
    if (!isObject(ctx)) throw new Error('the job\'s folders are not known');
    const v = lockedVerdict({ kind: 'card', toolName: 'Bash', input: { command }, hardLine: hard }, { ...ctx, cwd });
    if (v.verdict === 'refuse') return { kind: 'refused', line: v.line, why: v.reason };
    const line = parseOutside(command, { cwd });
    const steps = line?.steps ? withoutWatch(line.steps) : null;
    if (v.verdict === 'stop') return { kind: 'today', hard, stop: { rule: v.rule, reason: v.reason }, steps, rest: line?.rest ?? null, refusedLine: line?.refused ?? null };
    if (line?.refused) return { kind: 'refused', line: 'locked', why: `${line.refused}${ONLY_TEXT}` };
    if (steps && line.rest) {
      // What follows the steps runs inside, so the lock bounds it; only the steps go today's road, as a line of their own.
      const rest = lockedVerdict({ kind: 'card', toolName: 'Bash', input: { command: line.rest }, hardLine: null }, { ...ctx, cwd });
      if (rest.verdict !== 'allow') return { kind: 'refused', line: rest.line ?? 'locked', why: rest.reason };
      const own = stepsLine(steps, cwd);
      let ownHard = hardLine('Bash', { command: own }, { cwd, port: this.port });
      if (ownHard) { try { ownHard = await this.check(ownHard, cwd); } catch { /* a failed lookup still asks */ } }
      if (ownHard?.decision === 'deny') return { kind: 'refused', line: ownHard.line, why: ownHard.reason };
      return { kind: 'outside', hard: ownHard, steps, rest: line.rest, asked: own };
    }
    if (steps) return { kind: 'outside', hard, steps, rest: null, asked: command };
    if (v.verdict === 'ask') return v.network ? { kind: 'refused', line: v.line, why: v.reason } : { kind: 'today', hard, stop: { rule: null, ask: true, why: v.line, reason: v.reason }, steps: null, rest: null };
    if (v.verdict !== 'allow') throw new Error('not judged');
    const build = this.build ? await this.build.line(command, { cwd, worktree: this.lock.places.worktree, featureDir: this.lock.places.featureDir }) : null;
    if (build?.refused) return { kind: 'refused', line: 'locked', why: String(build.refused) };
    return build ? { kind: 'build', build } : { kind: 'inside' };
  }

  async #judged(command, cwd) {
    try { return await this.#judge(command, cwd); } catch { return { kind: 'refused', line: 'locked', why: CHECK_FAILED }; }
  }

  async #refuse(input, j, where) {
    try { await this.refused(input, { decision: 'deny', line: j.line, reason: j.why }, where); } catch { /* recording must not change the answer */ }
    return j.why;
  }

  /**
   * The PreToolUse hook's answer: { answer, hook }. answer: Auto's, kept for the card road that follows (null: none); hook: what
   * the hook says, else the answer asks (or, null, nothing is said and the call goes today's road).
   */
  async hook(toolName, input, { hard = null, cwd, id = null, agentID = null } = {}) {
    const no = async (line, why) => ({ answer: null, hook: { permissionDecision: 'deny', permissionDecisionReason: await this.#refuse(input, { line, why }, { toolName, id, agentID }) } });
    if (toolName !== 'Bash') {
      const own = this.#own(toolName, input, cwd);
      if (own?.deny) return no('locked', own.deny);
      if (own?.allow) return { answer: null, hook: { permissionDecision: 'allow' } };
      const answer = (await this.autoStop(toolName, input, hard, cwd)) ?? null;
      if (answer || !EDIT_TOOLS.has(toolName)) return { answer };
      // An edit that reaches here writes a plain file of the job's own (#place): no card.
      this.#look(toolName, input, id);
      return { answer: null, hook: { permissionDecision: 'allow' } };
    }
    const j = await this.#judged(input?.command, cwd);
    if (j.kind === 'refused') return no(j.line, j.why);
    if (j.kind === 'inside') return { answer: null, hook: { permissionDecision: 'allow', updatedInput: this.#inside(input, input.command, id) } };
    if (j.kind === 'today') return { answer: j.stop };
    let answer = null;
    if (j.kind === 'outside') { try { answer = (await this.autoStop('Bash', insideInput(input, j.asked), j.hard, cwd)) ?? null; } catch { answer = { rule: null, reason: 'Auto could not check this step, so it needs you.' }; } }
    return { answer, hook: { permissionDecision: 'ask', permissionDecisionReason: answer?.reason ?? 'Starbase runs this line itself, outside the locked workspace.' } };
  }

  #inside(input, command, id = null) {
    const out = insideInput(input, `${this.lock.prefix}${command}`);
    if (id) {
      this.#written.set(id, out.command);
      if (this.#written.size > 500) this.#written.delete(this.#written.keys().next().value);
    }
    return out;
  }

  /**
   * canUseTool's answer. kept: { cwd, answer } of the hook for this call, or null when it did not run. today(input, kept): the
   * card road as on any job, with the call as the crew wrote it.
   */
  async ask(toolName, input, opts, kept, today) {
    const id = opts.toolUseID ?? null;
    const where = { toolName, id, agentID: opts.agentID ?? null };
    if (toolName !== 'Bash') {
      const own = this.#own(toolName, input, kept?.cwd ?? null);
      if (own?.deny) return deny(await this.#refuse(input, { line: 'locked', why: own.deny }, where));
      if (own?.allow) return allow(input);
      const r = await today(input, kept);
      if (r?.behavior === 'allow' && EDIT_TOOLS.has(toolName)) this.#look(toolName, input, id);
      // "Allow for this reply" can add a folder, and every folder of a session is one its locked commands may write.
      return r?.behavior === 'allow' ? allow(r.updatedInput) : r;
    }
    const command = input?.command;
    if (id && typeof command === 'string' && this.#written.get(id) === command) return allow(insideInput(input, command));
    const cwd = kept?.cwd ?? this.lock.places.worktree;
    const j = await this.#judged(command, cwd);
    if (j.kind === 'refused') return deny(await this.#refuse(input, j, where));
    if (j.kind === 'inside') return allow(this.#inside(input, command));
    if (j.kind === 'build') return this.#build(input, j.build, opts, where);
    const r = await today(insideInput(input, j.asked ?? command), j.stop ? { cwd, answer: j.stop } : kept);
    if (r?.behavior !== 'allow') return r;
    if (this.#over(opts)) return deny('The reply was stopped before this ran.');
    if (j.refusedLine) return deny(j.refusedLine);
    return j.steps ? this.#outside(input, j, r.why ?? null, where) : allow(this.#inside(input, command));
  }

  #over(opts) { return Boolean(this.run.stopRequested || opts?.signal?.aborted); }

  async #outside(input, { steps, rest }, reason, where) {
    const { places, forkRemote, forkOwner, orgRepo, branch, emptyDir, bodyDir, exec } = this.lock;
    let done = null;
    try { done = await this.outside({ steps, places, forkRemote, forkOwner, orgRepo, branch, emptyDir, bodyDir, gate: this.gate, ...(exec ? { exec } : {}) }); } catch { return deny('Starbase could not run this line to its end. Look at what it did before you run it again.'); }
    if (!done.refused) await this.#ran(input, where, done.code, reason ?? 'Allowed on its card.');
    return this.#show(input, done, (outputFile) => insideLine({ outputFile, code: done.code, rest }));
  }

  async #build(input, build, opts, where) {
    let done = null;
    try { done = await this.build.run(build, { run: this.run, places: this.lock.places, temp: this.lock.temp, signal: opts.signal ?? null }); } catch { return deny('The build could not be run. Go on without it and say so in the next brief.'); }
    const code = Number.isInteger(done?.code) ? done.code : 1;
    await this.#ran(input, where, code, 'Auto: Starbase runs the job\'s build.');
    const out = build.outFile ? ` ${build.show ? '| /usr/bin/tee' : '>'} ${quoted(path.resolve(build.cwd ?? this.lock.places.worktree, build.outFile))}` : '';
    return this.#show(input, { code, output: `${done?.output ?? ''}${done?.timedOut ? '\nStopped: it took too long.\n' : ''}` }, (outputFile) => (out ? `/bin/cat ${quoted(outputFile)}${out}; (exit ${code > 0 && code < 256 ? code : code === 0 ? 0 : 1})` : insideLine({ outputFile, code })));
  }

  async #ran(input, where, code, reason) {
    try { await this.ran(input, where, { code, reason }); } catch { /* it ran: a line not written changes nothing */ }
  }

  /** The call, rewritten to show what Starbase's own run said. The file is in the job's temp folder: read by the lock, never written by it. */
  #show(input, { code, output }, line) {
    const file = path.join(this.lock.temp, `out-${crypto.randomBytes(8).toString('hex')}.txt`);
    try { fs.writeFileSync(file, String(output), { flag: 'wx', mode: 0o600 }); } catch { return deny(`Starbase ran this line (it ended with exit code ${code}) but could not keep what it said. Look at what it did before you run it again.`); }
    return allow(insideInput(input, `${this.lock.prefix}${line(file)}`, { background: false }));
  }
}
