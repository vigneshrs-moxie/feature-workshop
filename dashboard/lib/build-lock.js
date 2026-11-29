// A locked job's build, checks and recordings (the lock: auto-lock.js). `next build` needs a local port, which Claude Code's
// lock can't give it without opening Postgres, and a sandbox can't be started inside another. So Starbase runs the build
// itself under a macOS profile made here, and the crew's command is rewritten to show the saved output (the driver).
//
// The rule of this file: what runs under these profiles is hostile (a package's install script, next.config, a spec the job
// wrote), and Starbase does nothing for it outside them. The command is never run by a shell, only as one of three word
// lists; a variable it names is set inside the lock; the old .next is moved inside the lock too. What can't be made certain
// throws or is refused: nothing then runs.
//
//   buildLine(command, { … })   the build in a Bash line: { cwd, argv, env, outFile, show }, { refused }, or null: no build
//   buildProfile({ … })         the profile for a build, npm ci and the checks: all denied but what they need
//   runBuild({ … }), runLocked({ … })   run one under it: { code, output, timedOut }
//   BuildQueue                  at most two at once over every job
//   busyPorts()                 this computer's listening ports, for buildProfile's ports
//   insideBuildLine({ … })      the command the call is rewritten to
//   recordingRules(files), recordingEnv(base, files)   what a recording's app, specs and migrate scripts get (db-door.js)
//
// The ways out that were considered, and what closes each (tried on macOS 26.6; * = `deny default` alone did not):
//   - Another process's environment, so its tokens: the kernel gives any program of the person's another one's arguments and
//     environment *. Closed by denying process-info* but within the sandbox and sysctl kern.procargs, both: either alone does not.
//   - A signal to Starbase: SIGUSR1 opens node's debugger on a local port. Signals only within the sandbox.
//   - launchd: it refuses a submit, bootstrap, kickstart, kill or setenv from a sandbox; what it would print of a service goes
//     with process-info. Left: `launchctl disable` of a service of the person's (a nuisance, until it is enabled again).
//   - Apple events, LaunchServices (open), the keychain, the pasteboard, preferences, shortcuts, notifications, TCC: each is
//     a mach service: a build looks up two. The programs for them can't be started, nor read and so copied, either.
//   - at, cron, sudo, su, ps and everything set-uid: none is started (a sandbox refuses it); listed as well.
//   - Docker, the ssh agent, iTerm, Postgres and every other unix socket: only sockets in the job's scratch.
//   - Anything on a local port (a dev server of the person's with its sign-in off, Chrome's debugger, Starbase, Postgres): the
//     rules can't name a range, so ports that listen when the run starts are denied one by one (busyPorts). Left: one that
//     starts to listen during the run. A denied port can't be listened on either, so nobody is impersonated.
//   - Files: reads closed as in the lock; writes only to the worktree and the scratch folder. A link is judged where it lands,
//     a hard link is refused (the repository's settings are readable), terminals (/dev/tty*) are closed. No .git can be made
//     anywhere (git would run its settings), nor the worktree's .claude and .mcp.json, in any letter case.
//   - A folder the job may write, itself renamed away and a link put in its place for Starbase to follow *: pinned.
//   - Starbase's own writes: it makes plain leaf folders in the pinned scratch folder, and no other; an old .next it removes
//     is first moved where the job can't write (removeOldNext); the output file of a
//     `> file` is written inside Claude Code's lock. .next is moved by a program under the job's own profile, so a link
//     put on the way can only lead where the job may write anyway.
//   - sandbox-exec, which starts outside the profile: with a fixed environment; everything else is given inside, by env.
//   - A recording's profile allows what isn't denied (Chromium needs it): its denials are each of the above, by name. Its
//     network is this computer only, without the ports that listened before it. Left: services not on the list; and what it
//     read (the settings file) it can write into the worktree, where a build, which has HTTPS, can read it.
//   - Left, accepted: HTTPS to anywhere, DNS, and the local network's port 443, so what it can read can leave (the job's own
//     folders); a program that leaves its process group outlives the run, still under its profile.

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { both, CLOSED, folder, inside, lockedEnv, programFolders, realOf, scratchOf, trackedSamples, usable, whereGitIs } from './auto-lock.js';
import { commandIn, insideLine, onlyShows, quoted, readCommand } from './auto-outside.js';
import { SECRET_DIRS, SECRET_FILES, tooWideRoot } from './auto-rules.js';

const fail = (why) => { throw new Error(`The build's lock can't be made: ${why}.`); };
const unique = (list) => [...new Set(list)];

// ---------- the line ----------

const MAX_LINE = 20_000;
const OWN_LINE = { refused: 'Run the build on its own line: cd app && npm run build. Starbase runs it for the job, from a clean .next, and shows all its output; variables in front, one > file, | tail or | tee are fine.' };
const ASSIGNED = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** Is this one of the builds Starbase runs: npm run build, npx next build, next build? The words to run, or null. */
function buildWords(words) {
  const at = words.join(' ');
  if (at === 'npm run build' || at === 'npm run-script build') return ['npm', 'run', 'build'];
  if (['npx next build', 'npx --no-install next build', 'next build', 'node_modules/.bin/next build', './node_modules/.bin/next build'].includes(at)) return ['npx', 'next', 'build'];
  return null;
}

/** A build where a command starts, in any form: for a refusal, so it may be rough. One it misses has no port in the lock, and fails. */
const mentionsBuild = (text) => commandIn(text, (name, words) => {
  const plain = words.filter((w) => !w.startsWith('-') && !/^\d*>/.test(w));
  if (name === 'next') return plain[0] === 'build';
  if (name === 'npx') return /(^|\/)next(@|$)/.test(plain[0] ?? '') && plain[1] === 'build';
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(name)) return false;
  const run = plain.findIndex((w) => w === 'run' || w === 'run-script');
  return (run >= 0 && plain[run + 1] === 'build') || (name !== 'npm' && plain[0] === 'build');
});

/**
 * The build in a Bash line. cwd: the folder the line runs in; worktree, featureDir: the job's.
 *   null          none in command position: the line runs in the lock as it is
 *   { refused }   one inside a longer line, or where Starbase doesn't run it; a sentence for the crew
 *   { cwd, argv, env, outFile, show }   argv ['npm','run','build'] or ['npx','next','build']; env: the variables in front of
 *                 it; outFile: the file its output goes to (> or tee), written by insideBuildLine's line inside the lock,
 *                 never by Starbase; show: is the output shown too
 */
export function buildLine(command, { cwd, worktree, featureDir = null } = {}) {
  if (typeof command !== 'string' || command.length > MAX_LINE) return null;
  const stop = () => (mentionsBuild(command) ? OWN_LINE : null);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(command)) return stop();
  let dir = typeof cwd === 'string' && path.isAbsolute(cwd) ? path.resolve(cwd) : null;
  let at = 0;
  for (;;) {
    while (/\s/.test(command[at] ?? '')) at += 1;
    const c = readCommand(command, at, { toFile: true });
    if (!c) return stop();
    if (c.words[0] === 'cd' && c.words.length === 2 && !c.words[1].startsWith('-') && c.sep === '&&' && c.file === null) {
      if (dir === null && !path.isAbsolute(c.words[1])) return stop();
      dir = path.resolve(dir ?? '/', c.words[1]);
      at = c.end;
      continue;
    }
    const env = {};
    let k = 0;
    for (; ASSIGNED.test(c.words[k] ?? ''); k++) { const [, name, value] = ASSIGNED.exec(c.words[k]); env[name] = value; }
    const argv = buildWords(c.words.slice(k));
    if (!argv) return stop();
    let { file, sep, end } = c;
    let show = file === null;
    while (sep === '|') {
      const shown = readCommand(command, end);
      if (shown?.words[0] === 'tee' && shown.words.length === 2 && !shown.words[1].startsWith('-') && file === null) file = shown.words[1];
      else if (!shown || !onlyShows(shown.words)) return OWN_LINE;
      ({ sep, end } = shown);
    }
    if (!['', '\n', ';'].includes(sep) || command.slice(end).trim()) return OWN_LINE;
    if (dir === null || typeof worktree !== 'string' || !path.isAbsolute(worktree) || !inside(dir, worktree)) return { refused: 'Starbase runs the build in the job\'s worktree: cd there first, on the same line (cd app && npm run build).' };
    const outFile = file === null || file === '/dev/null' ? null : path.resolve(dir, file);
    if (file === '/dev/null') show = true; // as with 2>/dev/null: all of it is shown
    if (outFile && ![worktree, featureDir].some((r) => typeof r === 'string' && path.isAbsolute(r) && inside(outFile, r) && outFile !== path.resolve(r))) return { refused: 'Send the build\'s output to a file in the worktree or in the job\'s private folder, or leave the file out: all of it is shown.' };
    return { cwd: dir, argv, env, outFile, show };
  }
}

/** The command the build's call is rewritten to: shows the saved output, writes it to the line's file, and ends as the build did. */
export function insideBuildLine({ outputFile, code, outFile = null, show = true } = {}) {
  if (!outFile) return insideLine({ outputFile, code });
  const write = `${insideLine({ outputFile, code: 0 })} ${show ? '| /usr/bin/tee' : '>|'} ${quoted(outFile)}`;
  return code === 0 ? write : `${write}; (exit ${Number.isInteger(code) && code > 0 && code < 256 ? code : 1})`;
}

// ---------- the profiles' parts ----------

const text = (p) => JSON.stringify(p); // a path as the profile's text: usable() has refused control characters
const rule = (verb, ops, list) => (list.length ? [`(${verb} ${ops} ${unique(list).join(' ')})`] : []);
const under = (list) => list.map((p) => `(subpath ${text(p)})`);
const exactly = (list) => list.map((p) => `(literal ${text(p)})`);
const wholePort = (p) => Number.isInteger(p) && p >= 1 && p <= 65535;

// Programs that have another one do the work, read what is kept for the person, or change who runs: never started under
// either profile, and never read, so not copied to another name either.
const PROGRAMS = [
  '/bin/launchctl', '/bin/ps', '/usr/bin/osascript', '/usr/bin/osacompile', '/usr/bin/open', '/usr/bin/shortcuts', '/usr/bin/automator', '/usr/bin/at', '/usr/bin/atq', '/usr/bin/atrm', '/usr/bin/batch', '/usr/bin/crontab',
  '/usr/bin/security', '/usr/bin/defaults', '/usr/bin/pbcopy', '/usr/bin/pbpaste', '/usr/sbin/screencapture', '/usr/bin/tccutil', '/usr/bin/sandbox-exec', '/usr/bin/sudo', '/usr/bin/su', '/usr/bin/login', '/usr/bin/newgrp',
  '/usr/bin/ssh', '/usr/bin/ssh-add', '/usr/bin/ssh-agent', '/usr/bin/scp', '/usr/bin/sftp', '/usr/bin/lldb', '/usr/bin/dtrace', '/usr/bin/sample', '/usr/bin/heap', '/usr/bin/vmmap', '/usr/bin/lsappinfo', '/usr/bin/notifyutil',
];
const DOCKER = '(regex #"/(docker|docker-compose|podman|nerdctl|colima|orbctl)$")';

/** Both profiles: other processes, the programs above, terminals, hard links. Each wins over what comes before it. */
const always = () => [
  '(deny process-info*)', '(allow process-info* (target same-sandbox))', '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))', // either alone does not hold
  '(deny signal)', '(allow signal (target same-sandbox))',
  '(deny mach-priv-task-port)', '(allow mach-priv-task-port (target same-sandbox))',
  '(deny job-creation)', '(deny lsopen)', '(deny appleevent-send)', '(deny authorization-right-obtain)', '(deny user-preference-write)', '(deny distributed-notification-post)',
  '(deny file-link)', '(deny file-write-setugid)',
  ...rule('deny', 'process-exec*', [...exactly(PROGRAMS), DOCKER]),
  ...rule('deny', 'file-read*', [...exactly(PROGRAMS), '(regex #"^/dev/tty")', '(regex #"^/dev/ptmx")', '(regex #"^/dev/r?disk")', '(regex #"^/dev/bpf")']),
];
/** What no program writes whatever else it may: git's files anywhere, the worktree's settings for Claude Code, a Postgres socket; and the open folders themselves stay where they are. */
const neverWritten = (worktree, open) => [
  ...rule('deny', 'file-write*', ['(regex #"/\\.git(/|$)")', '(regex #"\\.s\\.PGSQL\\.")', ...under(both(worktree).map((w) => path.join(w, '.claude'))), ...under(both(worktree).map((w) => path.join(w, '.mcp.json')))]),
  ...rule('deny', 'file-write-unlink file-write-create', exactly(open)),
];
/** Reading: closed as in the lock, but for what is opened; Starbase's own folder and the home folder's secrets stay closed wherever they are. */
function reads({ home, stateDir, open }) {
  const secret = unique([...[stateDir, ...SECRET_DIRS.map((n) => path.join(home, n)), ...SECRET_FILES.map((n) => path.join(home, n))].flatMap(both)]);
  for (const o of open) if (secret.some((s) => inside(o, s) || inside(s, o))) fail('a folder it would open holds a place it must not read');
  return [
    ...rule('deny', 'file-read*', under(unique([...both(home), ...CLOSED]))),
    '(allow file-read-metadata (vnode-type DIRECTORY))',
    ...rule('allow', 'file-read*', under(open)),
    ...rule('deny', 'file-read*', under(secret)),
  ];
}

/** The job's folders as the profiles take them; throws when one isn't what it must be. */
function jobPlaces({ worktree, home, stateDir, temp, gitCommonDir = null, execPath }) {
  const wt = realOf(folder(worktree, 'the worktree'));
  const house = realOf(folder(home, 'the home folder'));
  const state = usable(stateDir, 'Starbase\'s folder');
  const tmp = folder(temp, 'the temp folder');
  const scratch = folder(scratchOf(tmp), 'the scratch folder');
  if (house === '/' || tooWideRoot(wt, { stateDir: state }) || inside(house, wt) || inside(realOf(state), wt) || inside(wt, realOf(state))) fail('the worktree is too wide');
  if (realOf(scratch) !== scratch) fail('the temp folder is not where it says');
  if (inside(house, scratch) || inside(wt, scratch) || inside(scratch, wt)) fail('the temp folder is not the job\'s own');
  const git = gitCommonDir === null ? [] : both(folder(gitCommonDir, 'the repository\'s git folder'));
  if (git.some((g) => inside(wt, g) || inside(house, g))) fail('the repository\'s git folder is too wide');
  const bin = path.dirname(execPath);
  const programs = unique([...programFolders(house, { execPath, searchPath: '', closed: [state] }), bin, ...(path.basename(bin) === 'bin' && path.dirname(bin) !== house && fs.existsSync(path.join(path.dirname(bin), 'lib')) ? [path.join(path.dirname(bin), 'lib')] : [])].flatMap(both));
  return { wt, house, state, scratch, git, programs, samples: git.length ? trackedSamples(git[0]) : [] };
}

// ---------- the build's profile ----------

// What a build looks up, found by trying: the name of the person it runs as (os.userInfo), and the certificates for HTTPS
// (Turbopack's fonts). Neither does anything for the one who asks.
const LOOKUPS = ['com.apple.system.opendirectoryd.libinfo', 'com.apple.trustd.agent'];
/** Ports nothing under a build's profile reaches or listens on, beside those it is given. */
const NEVER_PORTS = [5432, 4477];

/**
 * The profile for a job's build, npm ci and checks. Throws when a folder isn't what it must be.
 *   worktree, temp   the job's: what it may write (of temp, the scratch folder)
 *   gitCommonDir     the repository's .git, to read only (null: none)
 *   home, stateDir   the person's home folder, Starbase's own folder
 *   ports            whole numbers: Starbase's own, the database doors', and busyPorts()
 */
export function buildProfile({ worktree, home, stateDir, ports = [], temp, gitCommonDir = null, execPath = process.execPath } = {}) {
  const p = jobPlaces({ worktree, home, stateDir, temp, gitCommonDir, execPath });
  if (!Array.isArray(ports) || !ports.every(wholePort)) fail('a port is not a whole number from 1 to 65535');
  const barred = unique([...NEVER_PORTS, ...ports]).sort((a, b) => a - b);
  const write = [p.wt, p.scratch];
  return [
    '(version 1)', '(deny default)',
    '(allow process-fork)', '(allow process-exec*)', '(allow sysctl-read)',
    `(allow mach-lookup ${LOOKUPS.map((n) => `(global-name ${text(n)})`).join(' ')})`,
    '(allow file-read*)',
    ...reads({ home: p.house, stateDir: p.state, open: [...write, ...p.git, ...p.programs, ...whereGitIs()] }),
    ...rule('allow', 'file-write*', [...under(write), '(literal "/dev/null")']),
    ...neverWritten(p.wt, write),
    // Settings files, wherever they are (a folder holding one may be moved to the scratch folder): not read, made, renamed or
    // removed. A tracked .env.example, .sample or .test is read.
    `(deny file-read* file-write-create file-write-unlink (require-all (regex #"/\\.env(\\.[^/]*)?$")${p.samples.map((n) => ` (require-not (regex #"/\\.env\\.${n}$"))`).join('')}))`,
    '(allow network-inbound (local tcp "localhost:*"))',
    '(allow network-outbound (remote tcp "localhost:*") (remote tcp "*:443") (literal "/private/var/run/mDNSResponder"))',
    ...rule('allow', 'network-bind network-inbound network-outbound', under([p.scratch])), // unix sockets
    '(deny network-bind network-outbound (regex #"\\.s\\.PGSQL\\."))',
    ...barred.flatMap((n) => [`(deny network-bind network-inbound (local tcp "*:${n}"))`, `(deny network-outbound (remote tcp "localhost:${n}"))`]),
    ...always(),
  ].join('\n');
}

/**
 * The ports something on this computer listens on now, for buildProfile's ports: a program there would do things for the
 * build that it can't do itself. Throws when they can't be read.
 */
export function busyPorts({ exec = execFile } = {}) {
  return new Promise((resolve, reject) => {
    // netstat lists everyone's (root's sshd, cupsd and screen sharing too); lsof would list only this person's.
    exec('/usr/sbin/netstat', ['-anv', '-p', 'tcp'], { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024, env: { PATH: FIXED_PATH } }, (err, stdout) => {
      const found = unique([...String(stdout ?? '').matchAll(/^tcp[46]*\s+\d+\s+\d+\s+\S*?[.:](\d+)\s+\S+\s+LISTEN\b/gm)].map((m) => Number(m[1])).filter(wholePort)).sort((x, y) => x - y);
      // Starbase itself listens, so none at all is no answer.
      if (err || !found.length) reject(new Error('The build\'s lock can\'t be made: the ports in use can\'t be read.'));
      else resolve(found);
    });
  });
}

// ---------- a recording's rules (db-door.js sandboxProfile's files) ----------

// Services that do things for the one who asks: they open programs and files, send events and keys, hold the keychain, the
// pasteboard and the person's settings. A recording's profile allows everything else (Chromium looks up dozens).
const SERVICES = [
  'com\\.apple\\.SecurityServer', 'com\\.apple\\.securityd', 'com\\.apple\\.secd', 'com\\.apple\\.security\\.', 'com\\.apple\\.ctkd', 'com\\.apple\\.tccd', 'com\\.apple\\.authd', 'com\\.apple\\.pasteboard', 'com\\.apple\\.pbs', 'com\\.apple\\.coreservices\\.appleevents', 'com\\.apple\\.coreservices\\.launch',
  'com\\.apple\\.coreservices\\.quarantine', 'com\\.apple\\.lsd', 'com\\.apple\\.launchservices', 'com\\.apple\\.Finder', 'com\\.apple\\.systemevents', 'com\\.apple\\.hiservices', 'com\\.apple\\.ScriptMonitor', 'com\\.apple\\.scripting', 'com\\.apple\\.siri', 'com\\.apple\\.shortcuts', 'com\\.apple\\.backgroundtaskmanagement',
  'com\\.apple\\.smd', 'com\\.apple\\.ServiceManagement', 'com\\.apple\\.xpc\\.smd', 'com\\.apple\\.usernotifications', 'com\\.apple\\.notificationcenter', 'com\\.apple\\.screencapture', 'com\\.apple\\.replayd', 'com\\.apple\\.accessibility', 'com\\.apple\\.universalaccess', 'com\\.apple\\.universalAccess', 'com\\.apple\\.DiskArbitration', 'com\\.apple\\.diskarbitrationd',
  'com\\.apple\\.installd', 'com\\.apple\\.system_installd', 'com\\.apple\\.remoted', 'com\\.apple\\.CoreSimulator', 'com\\.apple\\.sharingd', 'com\\.apple\\.FileCoordination', 'com\\.apple\\.FileProvider', 'com\\.apple\\.bird', 'com\\.apple\\.containermanagerd', 'com\\.apple\\.Spotlight', 'com\\.apple\\.quicklook', 'com\\.googlecode\\.iterm2',
  // and those that use the network for the one who asks
  'com\\.apple\\.nsurlsessiond', 'com\\.apple\\.nsurlstorage', 'com\\.apple\\.mDNSResponder', 'com\\.apple\\.dnssd', 'com\\.apple\\.trustd', 'com\\.apple\\.networkserviceproxy', 'com\\.apple\\.softwareupdate', 'com\\.apple\\.mobileasset', 'com\\.apple\\.cloudd', 'com\\.apple\\.apsd', 'com\\.apple\\.accountsd', 'com\\.apple\\.identityservices', 'com\\.apple\\.WebKit', 'com\\.google\\.', 'com\\.docker\\.',
];

/**
 * What a locked job's recording adds to today's profile (db-door.js): its app, its specs and its migrate scripts are the
 * job's own code. They write only the worktree, the scratch folder and the run's own part of the evidence folder, read what a
 * build reads (and the job's folder and `read`), and reach none of the programs, processes and services above.
 *   worktree, featureDir, home, stateDir, gitCommonDir, temp   the job's, as for buildProfile
 *   read    folders more: Playwright's own, its browsers
 *   ports   never reached: Starbase's own
 */
export function recordingRules({ worktree, featureDir, home, stateDir, gitCommonDir = null, temp, read = [], ports = [], execPath = process.execPath } = {}) {
  const p = jobPlaces({ worktree, home, stateDir, temp, gitCommonDir, execPath });
  const job = realOf(folder(featureDir, 'the job\'s folder'));
  if (inside(p.house, job) || inside(p.wt, job) || inside(job, p.wt) || inside(p.scratch, job)) fail('the job\'s folder is too wide');
  if (!Array.isArray(ports) || !ports.every(wholePort)) fail('a port is not a whole number from 1 to 65535');
  const more = read.map((r) => realOf(usable(r, 'a folder to read')));
  for (const r of more) if (inside(p.house, r) || inside(job, r)) fail('a folder to read is too wide');
  // Starbase makes evidence/<commit>/run before the run and reads it after: the run writes below that folder, and can put
  // nothing in its place. A link where `evidence` should be opens nothing: rules are judged where a path lands.
  const evidence = path.join(job, 'evidence');
  const write = [p.wt, p.scratch];
  return [
    ...reads({ home: p.house, stateDir: p.state, open: [...write, job, ...p.git, ...p.programs, ...whereGitIs(), ...more] }),
    '(deny file-write*)',
    ...rule('allow', 'file-write*', [...under(write), '(literal "/dev/null")', '(literal "/dev/dtracehelper")',
      `(require-all (subpath ${text(evidence)}) (regex #"/evidence/[0-9a-f]+/run/."))`,
      `(require-all (subpath ${text(evidence)}) (regex #"/evidence/[0-9a-f]+/report\\.json$"))`]),
    // Starbase reads and copies what the run left there: no link and no pipe, only files and folders.
    `(deny file-write-create (require-all (subpath ${text(evidence)}) (require-not (vnode-type REGULAR-FILE)) (require-not (vnode-type DIRECTORY))))`,
    ...neverWritten(p.wt, write),
    `(deny mach-lookup ${SERVICES.map((s) => `(global-name-regex #"^${s}")`).join(' ')})`,
    // This computer only: it reads the settings file, whose secrets must not leave. No name is looked up elsewhere either.
    '(deny network-outbound (remote ip "*:*"))', '(allow network-outbound (remote ip "localhost:*"))',
    '(deny network-inbound (local ip "*:*"))', '(allow network-inbound (local ip "localhost:*"))', // nobody else may ask it either
    ...unique([...NEVER_PORTS, ...ports]).map((n) => `(deny network-outbound (remote tcp "*:${n}"))`),
    '(deny network-outbound (remote unix-socket))',
    ...rule('allow', 'network-outbound', under([p.scratch])),
    ...always(),
  ];
}

// ---------- running ----------

const FIXED_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const OUTPUT_MAX = 200 * 1024;
const RUN_TIMEOUT = 20 * 60_000;

/** The folders of the scratch folder a run's programs use, made by name in it (it is pinned): one that is there already, or is a link, is the job's own doing and leads only where its profile lets it. */
function scratchFolders(temp) {
  const scratch = scratchOf(temp);
  const at = Object.fromEntries(['home', 'npm', 'cache', 'tmp'].map((n) => [n, path.join(scratch, n)]));
  for (const d of Object.values(at)) { try { fs.mkdirSync(d, { mode: 0o700 }); } catch (err) { if (err?.code !== 'EEXIST') fail('its scratch folder can\'t be used'); } }
  return at;
}

/** The environment sandbox-exec and everything under it starts with. Nothing of Starbase's own is in it. */
function runEnv(temp, execPath) {
  const at = scratchFolders(temp);
  return {
    PATH: `${path.dirname(execPath)}:${FIXED_PATH}:/opt/homebrew/bin:/usr/local/bin`, HOME: at.home, TMPDIR: at.tmp, XDG_CACHE_HOME: at.cache, npm_config_cache: at.npm, npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false',
    LANG: 'en_US.UTF-8', CI: '1', NEXT_TELEMETRY_DISABLED: '1', HUSKY: '0', NO_COLOR: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
  };
}

/** What a locked job's recording starts with: the person's environment without its tokens, and its own home, temp and cache folders. */
export function recordingEnv(base, { home, temp }) {
  const at = scratchFolders(temp);
  return { ...lockedEnv(base), HOME: at.home, TMPDIR: at.tmp, XDG_CACHE_HOME: at.cache, npm_config_cache: at.npm, PLAYWRIGHT_BROWSERS_PATH: base.PLAYWRIGHT_BROWSERS_PATH || path.join(home, 'Library', 'Caches', 'ms-playwright'), NEXT_TELEMETRY_DISABLED: '1', HUSKY: '0' };
}

/**
 * Runs one program, no shell and nothing to read, as the head of a process group of its own: { code, output, timedOut }. Both
 * streams as they came, at most `max` bytes, the first quarter and the end kept. At the time limit, and when the program has
 * ended, whatever is left of its group is stopped; the end of its output is then waited for a moment only.
 */
export function runCapped(file, args, { cwd, env, timeout = RUN_TIMEOUT, max = OUTPUT_MAX }) {
  return new Promise((resolve) => {
    const head = [];
    let headSize = 0;
    let tail = Buffer.alloc(0);
    let lost = 0;
    const first = Math.floor(max / 4);
    const keep = (d) => {
      let rest = d;
      if (headSize < first) { const part = rest.subarray(0, first - headSize); head.push(part); headSize += part.length; rest = rest.subarray(part.length); }
      if (!rest.length) return;
      tail = Buffer.concat([tail, rest]);
      if (tail.length > 2 * max) { const over = tail.length - (max - first); lost += over; tail = Buffer.from(tail.subarray(over)); }
    };
    let child;
    try { child = spawn(file, args, { cwd, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (err) { resolve({ code: 127, output: `${file} could not be started (${err.code ?? err.message}).\n`, timedOut: false }); return; }
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* none of it is left */ } };
    let timedOut = false;
    let ended = null;
    let waited = null;
    let done = false;
    const end = (code, more = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(waited);
      const over = Math.max(0, tail.length - (max - first));
      lost += over;
      const gap = lost ? `\n(${lost} bytes are left out here.)\n` : '';
      resolve({ code, output: `${Buffer.concat(head).toString('utf8')}${gap}${tail.subarray(over).toString('utf8')}${more}`, timedOut });
    };
    const finish = () => { child.stdout.destroy(); child.stderr.destroy(); end(timedOut ? 124 : ended ?? 1, timedOut ? `\nStopped after ${Math.round(timeout / 60_000) || 1} minutes.\n` : ''); };
    const timer = setTimeout(() => { timedOut = true; killGroup(); waited = setTimeout(finish, 2000); }, timeout);
    child.on('error', (err) => end(127, `${file} could not be started (${err.code ?? err.message}).\n`));
    child.on('exit', (code) => { ended = code ?? 1; killGroup(); clearTimeout(timer); waited ??= setTimeout(finish, 2000); });
    child.on('close', () => { if (ended !== null) finish(); });
  });
}

/** At most `max` runs at once, the others in the order they came. One queue serves every job. */
export class BuildQueue {
  constructor({ max = 2 } = {}) { this.max = max; this.running = 0; this.waiting = []; }

  run(fn) {
    return new Promise((resolve, reject) => {
      this.waiting.push(() => Promise.resolve().then(fn).then(resolve, reject).finally(() => { this.running -= 1; this.#next(); }));
      this.#next();
    });
  }

  #next() {
    if (this.running >= this.max || !this.waiting.length) return;
    this.running += 1;
    this.waiting.shift()();
  }
}

/**
 * Removes the .next folders moved away before, which fill the disk: Starbase's own fs.rm, in the scratch folder only. The
 * scratch folder is pinned (nobody under a lock can put a link in its place), and only a real folder by mkdtemp's name in it
 * counts. It is first renamed into a folder of Starbase's own beside it, which the job can't write: so nothing in it is
 * swapped for a link while it is removed. A link in it is removed as a link. Not removed is no harm: it is tried again.
 */
async function removeOldNext(temp) {
  try {
    const scratch = scratchOf(temp);
    const gone = path.join(temp, 'old-next');
    await fsp.mkdir(gone, { recursive: true, mode: 0o700 });
    if (realOf(scratch) !== scratch || realOf(gone) !== gone) return;
    for (const n of await fsp.readdir(scratch)) {
      if (!/^old-next-[A-Za-z0-9]{6}$/.test(n) || !(await fsp.lstat(path.join(scratch, n))).isDirectory()) continue;
      await fsp.rename(path.join(scratch, n), path.join(gone, `${n}-${Date.now().toString(36)}`));
    }
    await fsp.rm(gone, { recursive: true, force: true }); // not in one go: Starbase goes on meanwhile
  } catch { /* left for the next time */ }
}

const refusedRun = (why) => ({ code: 2, output: `Starbase did not run this: ${why}.\n`, timedOut: false, refused: why });

/** npm, npx and node are the ones beside the node Starbase runs on; anything else is named by its whole path. */
function program(argv, execPath) {
  if (!Array.isArray(argv) || !argv.length || !argv.every((w) => typeof w === 'string' && !w.includes('\0'))) return null;
  const [name, ...rest] = argv;
  if (name === 'node') return [execPath, ...rest];
  if (name === 'npm') return [path.join(path.dirname(execPath), 'npm'), ...rest];
  if (name === 'npx') return [path.join(path.dirname(execPath), 'npx'), '--no-install', ...rest.filter((w, k) => !(k === 0 && w === '--no-install'))];
  return path.isAbsolute(name) ? argv : null;
}

// Moves the old .next out of the way, under the job's own profile: what is there now, by its own name, never through a link.
const MOVE = `const fs = require('fs');
const path = require('path');
const [from, scratch] = process.argv.slice(1);
const stat = fs.lstatSync(from, { throwIfNoEntry: false });
if (stat) {
  if (!stat.isDirectory()) { console.log('it is not a folder'); process.exit(3); }
  fs.renameSync(from, path.join(fs.mkdtempSync(path.join(scratch, 'old-next-')), '.next'));
}`;

/**
 * Runs one command of a locked job's under its profile: { code, output, timedOut } (refused: why, when it was not run).
 *   cwd       the folder, in the worktree
 *   argv      ['npm' | 'npx' | 'node', …] or a program by its whole path
 *   places    { worktree, temp }: the job's, from Starbase's own records
 *   profile   buildProfile's text for that job, or a function that gives it (or a promise of it) as the run begins: busyPorts is then
 *             asked after the wait in the queue
 *   queue     the BuildQueue over every job; null: it runs at once
 *   env       more variables, set inside the lock only; those the run is given are not changed by it
 *   exec      (file, args, { cwd, env, timeout }) -> { code, output, timedOut }; the tests hand in one
 *   cleanNext move <cwd>/.next away first, and remove those moved before (runBuild)
 */
export async function runLocked({ cwd, argv, places, profile, queue = null, exec = runCapped, env = {}, timeout = RUN_TIMEOUT, execPath = process.execPath, platform = process.platform, cleanNext = false }) {
  const go = async () => {
    try {
      if (platform !== 'darwin') return refusedRun('its lock works on macOS only');
      const lock = typeof profile === 'function' ? await profile() : profile;
      if (typeof lock !== 'string' || !lock.startsWith('(version 1)\n(deny default)\n')) return refusedRun('it has no lock');
      const words = program(argv, execPath);
      if (!words) return refusedRun('the command is not one it runs');
      const worktree = realOf(folder(places?.worktree, 'the worktree'));
      const temp = folder(places?.temp, 'the temp folder');
      const at = realOf(usable(cwd, 'the folder it runs in'));
      if (!inside(at, worktree) || !fs.lstatSync(at).isDirectory()) return refusedRun('the folder it runs in is not in the worktree');
      const fixed = runEnv(temp, execPath);
      const more = Object.entries(env ?? {}).filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === 'string' && !v.includes('\0') && !Object.hasOwn(fixed, k)).map(([k, v]) => `${k}=${v}`);
      const locked = (list, limit) => exec(SANDBOX_EXEC, ['-p', lock, ...list], { cwd: at, env: fixed, timeout: limit });
      if (cleanNext) {
        await removeOldNext(temp);
        const moved = await locked([execPath, '-e', MOVE, path.join(at, '.next'), scratchOf(temp)], 60_000);
        if (moved.code !== 0) return refusedRun(`the last build's .next could not be moved away${/^[\w .]+$/.test(moved.output.trim()) ? ` (${moved.output.trim()})` : ''}`);
      }
      return await locked(more.length ? ['/usr/bin/env', ...more, ...words] : words, timeout);
    } catch (err) {
      return refusedRun(/lock(ed workspace)? can't be made/.test(err?.message) ? err.message.replace(/\.$/, '') : 'something in the job\'s folders could not be read');
    }
  };
  return queue ? queue.run(go) : go();
}

/** The build, from a clean .next. Settings checks made for a deployed app are off, as in the repository's own CI: a locked worktree has no settings file. */
export function runBuild({ env = {}, ...rest }) {
  return runLocked({ ...rest, env: { SKIP_ENV_VALIDATION: 'true', ...env }, cleanNext: true });
}
