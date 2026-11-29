// The runner's evidence recorder (packet L): once the tester has written test-report.md and its
// specs for the commit under test, and the job's level and options say yes (lib/evidence.js
// evidenceWanted), it records the evidence: Try it for the job on its own port with the sign-in
// skip from the profile's filesToCopy (lib/local.js), the profile's database check, Playwright with
// the config lib/evidence.js writes, the pictures and videos into evidence/<commit>/AC-<n>/ and
// evidence/evidence.json, and the dev server stopped again if it started it. Once per commit. Each
// recording, done or not, sends one `evidence` event and writes one audit line (action 'evidence').
//
//   evidenceRunner({ jobs, local, state, events, on, demo, env, onAutoDbProblem, autoTimes })
//     jobs()     the runner's job records (features())
//     local      its LocalRunner (Try it)
//     on         its event door: a 'change' (a job folder changed) looks for jobs ready to record
//
// An Auto job (its record on) whose app has a database key in the profile records only on Auto's
// own database (lib/local.js autoDatabase), made afresh inside the one-at-a-time queue, never on
// his: the app starts with Auto's address (startServer's databaseUrl), is asked once, and must
// connect to Auto's database within 30 s (AUTO_DB_NOT_USED). His Try it server for the job is never
// stopped for it (AUTO_TRY_IT_RUNNING). No saved original yet: the Test step says it waits
// (AUTO_DB_WAITING) and it looks again. A recording put off like that is still made after the job
// has moved on past Test (stillOwed). A migration that fails goes to the Foreman (onAutoDbProblem).
// A locked job is recorded only while Settings, Workflow, "Record evidence in locked Auto jobs" is on (lockedRecording; off by
// default, and then nothing of it is recorded and its settings file is never copied): lockedOff below.
// A locked job's (lib/auto.js workspaceOf, while its Auto is on) has the file rules in that sandbox too, for its
// app, its migrate scripts and its specs (lib/build-lock.js recordingRules): lockedFiles below.
// Its Playwright run starts inside the sandbox its app runs in (lib/db-door.js): a spec is the job's
// own code, and could open a database connection. An Auto job whose app names no database where
// Starbase looks has no copy and no door, but its app and its Playwright run start inside the sandbox
// all the same (startServer's fenced): its own code may name one. No sandbox, no recording. A
// recording asked for while the job was Auto's, whose turn comes once it no longer is, is not made
// (recordNow's wasAuto): it would start as any job of his, on his database.
//
// The test place (hands-off Auto): any number of Auto jobs may be in Test, and the recording takes turns, not the job. A
// recording holds the place (testHolder), and with it Auto's copy, from making that copy until it has ended (done, failed
// or refused), whatever becomes of its job meanwhile: the next one's copy is never made before that. Its job goes on
// while it waits; by its turn one sent back before Test, closed or gone is not recorded. A recording never stops Auto and
// tells nobody (ruling 6): the go-ahead to PR #1 waits for it and reports it (recordingState, runner/auto.js readyForPr1).
// The two exceptions are about the job's migrations, not its recording (onAutoDbProblem): as ever.
//   returns the door the site's routes use (site/routes-evidence.js, through runner.local.evidence):
//     view(slug)          { evidence, commit, wanted, why, recording, problem, progress, watch, folder, folderUrl }
//                         (progress: by line while Playwright runs, else null; each change is an
//                         `evidence` event with outcome 'progress', and one with progress null at the end;
//                         watch: true while Playwright runs, so the laptop's page can show Watch)
//     progressWords(slug) "Recording evidence: line 4 of 19" while it runs ("…: starting, 19 lines" before
//                         a line begins), else null (the Jobs card's `testing`)
//     file(slug, rel)     { abs, type, size } of one picture or video inside evidence/, else 404
//     recordingState(slug) how the recording for the commit the report names stands, for Auto: { state: 'off' | 'none' |
//                         'queued' | 'running' | 'done' | 'failed', passed, total, reason }
//     waitsTurn(slug)     whether an Auto recording of the job is queued behind another now
//     testHolder()        the slug of the job whose Auto recording holds the test place, else null
//     live(slug)          { abs, type: 'image/jpeg', size, bytes } of the hidden browser's picture while it
//                         records and someone watches (each ask marks it watched for 5 s), else 404; laptop only
//     record(slug)        records for the commit the report names now (409 "Already recorded for …");
//                         one that takes longer than a moment carries on by itself ({ started: true })
//
// Playwright is the dashboard's own, pinned in package.json (@playwright/test), run as
// `node <its cli.js> test --config <evidence/playwright.config.mjs>` in the job's worktree: that is
// `npx playwright test` without npx looking anything up. STARBASE_PLAYWRIGHT names another script
// to run the same way (the tests' fake, which copies dashboard/test/fixtures/evidence/). In demo
// mode nothing real runs, so only that script can record there.
//
// The demo's recording under way (demo mode only, `demo` as the server was started): a job folder
// with evidence/demo-progress.json shows that progress in view() while nothing really records it,
// and live() answers evidence/demo-live.jpg beside it (dashboard/demo/run-demo.js writes both for
// Nightly Export). Outside demo mode both files are ignored.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HttpError } from '../lib/http-guard.js';
import { EVIDENCE_DIR, EvidenceError, NO_LIVE, evidenceFile, evidenceForView, evidenceWanted, liveFiles, markWatched, readEvidence, readLiveFrame, readyToRecord, recordEvidence, recordingWords, reportCommit, shortCommit } from '../lib/evidence.js';
import { guessedWorktree, guessWords } from '../lib/locate.js';
import { fillPattern } from '../lib/profile.js';
import { killTree, shellFor } from '../lib/platform.js';
import { PRODUCT } from '../lib/brand.js';
import { AUTO_NO_FENCE, AUTO_RECORDING_APP, AUTO_RECORDING_NO_DB, AUTO_TRY_IT_RUNNING, AUTO_TRY_IT_RUNNING_NO_DB, AutoDbError } from '../lib/local.js';
import { sandboxed } from '../lib/db-door.js';
import { lockedNow, workspaceOf } from '../lib/auto.js';
import { makeLockTemp } from '../lib/auto-lock.js';
import { busyPorts, recordingEnv } from '../lib/build-lock.js';
import { STAGE_IDS } from '../lib/stages.js';

/** Why a locked job's recording is not made while Settings, Workflow, "Record evidence in locked Auto jobs" is off. */
const LOCKED_OFF = 'Recording is off for Auto jobs in a locked workspace (Settings, Workflow), so nothing was recorded.';

const require = createRequire(import.meta.url);
const SERVER_WAIT_MS = 180_000;

// ---------- An Auto job's recording, on Auto's own database (lib/local.js autoDatabase) ----------

/** The app answered but nothing connected to Auto's database: it uses another one (plan's words). */
export const AUTO_DB_NOT_USED = "The app didn't connect to Auto's database, so nothing was recorded.";
/** The Test step's line while there is no saved original of his database to copy (plan's words). */
export const AUTO_DB_WAITING = `Waiting for a copy of your database. ${PRODUCT} makes it when nothing is connected to it.`;
/** A new backend on his database while Auto's app started: maybe the app, so nothing is recorded (lead's words). */
export const AUTO_DB_HIS_NEW = "Something new connected to your database while Auto's app was starting, so no recording was made. Auto will try again.";
/** Something already on Auto's fresh copy before its app started (an old app reconnecting): nothing is recorded (implementer's words). */
export const AUTO_DB_TAKEN = "Something was still connected to Auto's copy of the database, so no recording was made. Auto will try again.";
/** After this many refusals in a row for a commit (AUTO_DB_HIS_NEW or AUTO_DB_TAKEN), the recording is not tried again. */
export const AUTO_DB_TRIES = 3;
/** What the Test step says after AUTO_DB_TRIES of AUTO_DB_HIS_NEW. */
export const AUTO_DB_HIS_NEW_LAST = "Something new connected to your database each of the 3 times Auto's app started, so no recording was made. If that was your own app or a query of yours, press Record.";
/** What the Test step says after AUTO_DB_TRIES of AUTO_DB_TAKEN. */
export const AUTO_DB_TAKEN_LAST = "Something stayed connected to Auto's copy of the database through 3 tries, so no recording was made. Stop whatever is using it, then press Record.";
/** A migration that exited well but isn't in Auto's copy: Auto stops on the job with this reason (lead's words). */
export const AUTO_NOT_LANDED_STOP = 'A migration from this job did not land on Auto\'s copy of the database. It may have run on yours. Check your database before this job goes on.';
/** A recording asked for while the job was Auto's, whose turn came once it no longer was: nothing is recorded (lead's words). */
export const AUTO_ENDED = "Auto was no longer on for this job when its recording's turn came, so nothing was recorded. Press Record to record it as your own job.";
/**
 * The note on a recording during which the door refused a session (lib/db-door.js): Auto's app asked
 * for another database than its own copy. The recording is kept. refusal: lib/local.js autoRefusal's
 * { asked, hint } (lead's words).
 */
export function autoRefusedNote({ asked, hint }) {
  return `Auto’s app asked for the database ${asked} and ${PRODUCT} refused it: Auto only uses its own copy.${hint ? ` A setting in ${hint.file} (${hint.key}) may be what names it.` : ''}`;
}
/** How the recording waits for the app to connect to Auto's database, and when a waiting job is looked at again. */
export const AUTO_DB_TIMES = Object.freeze({ connectEveryMs: 500, connectForMs: 30_000, lookAgainMs: 60_000, sessionsSettleMs: 1100 });

/** The message to the job's Foreman for a migration that failed on Auto's database (plan's words; the skills name its first and last words). */
export function autoMigrationMessage(err) {
  return `${PRODUCT} couldn't apply ${err.migration} to Auto's copy of the database:\n${err.tail ?? ''}\nFix it, then raise the brief into Test again.`;
}

/** The dashboard's own Playwright: its command line and the URL its specs import. */
function ownPlaywright() {
  try {
    return { cli: require.resolve('@playwright/test/cli'), url: import.meta.resolve('@playwright/test') };
  } catch {
    return null;
  }
}

const httpError = (err) => (err instanceof EvidenceError ? new HttpError(err.status, err.message, { ...(err.fix ? { fix: err.fix } : {}), ...(err.code ? { code: err.code } : {}) }) : err);

// ---------- The demo's recording under way (demo mode only) ----------

/** The demo's progress and picture, in a job's evidence/ folder (run-demo.js writes them). */
export const DEMO_PROGRESS_FILE = 'demo-progress.json';
export const DEMO_LIVE_FILE = 'demo-live.jpg';
const DEMO_PROGRESS_MAX_BYTES = 64 * 1024;
const DEMO_LINES_MAX = 200;
const LINE_STATES = new Set(['waiting', 'running', 'passed', 'failed', 'skipped']);

/**
 * One of the demo's files in the job's evidence/ folder, by the server's own name for it: its path
 * when evidence/ is a real folder (not a link) and the file a plain file (not a link), else null.
 */
async function demoPath(jobDir, name) {
  const root = path.join(path.resolve(jobDir), EVIDENCE_DIR);
  const dir = await fsp.lstat(root).catch(() => null);
  if (!dir?.isDirectory()) return null;
  const file = path.join(root, name);
  const st = await fsp.lstat(file).catch(() => null);
  return st?.isFile() ? file : null;
}

/**
 * The demo's progress (evidence/demo-progress.json) in the shape a recording's has (lib/evidence.js):
 * { commit, startedAt, line, of, lines: [{ id, title, state, video, at }] }, or null when the file is
 * missing, a link, too big or not that shape. Read from a file opened without following a link.
 */
async function readDemoProgress(jobDir) {
  const file = await demoPath(jobDir, DEMO_PROGRESS_FILE);
  if (!file) return null;
  let fh;
  let raw;
  try {
    fh = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = await fh.stat();
    if (!st.isFile() || st.size < 2 || st.size > DEMO_PROGRESS_MAX_BYTES) return null;
    raw = JSON.parse(await fh.readFile('utf8'));
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.lines) || !raw.lines.length || raw.lines.length > DEMO_LINES_MAX) return null;
  const text = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : null);
  const lines = [];
  for (const l of raw.lines) {
    if (!l || typeof l !== 'object' || typeof l.id !== 'string' || !/^AC-[1-9]\d{0,3}$/.test(l.id) || !LINE_STATES.has(l.state)) return null;
    lines.push({ id: l.id, title: text(l.title, 300) ?? l.id, state: l.state, video: null, at: text(l.at, 40) });
  }
  const count = (v) => (Number.isInteger(v) && v >= 0 && v <= lines.length ? v : null);
  const line = count(raw.line);
  const of = count(raw.of) || lines.length;
  if (line === null) return null;
  return { commit: text(raw.commit, 40), startedAt: text(raw.startedAt, 40), line, of, lines };
}

/**
 * The demo's picture for Watch (evidence/demo-live.jpg): { abs, type, size, bytes }, or null. Read as
 * the real picture is (lib/evidence.js readLiveFrame: opened without following a link, a plain file
 * of at most LIVE_MAX_BYTES), but it is a still, so any age will do.
 */
async function readDemoFrame(jobDir) {
  const file = await demoPath(jobDir, DEMO_LIVE_FILE);
  const bytes = file ? await readLiveFrame(file, { now: Number.NEGATIVE_INFINITY }) : null;
  return bytes ? { abs: file, type: 'image/jpeg', size: bytes.length, bytes } : null;
}

/** The folder of packages a script is in (the outermost node_modules), or its own folder: what a run of it may read. */
function packagesOf(script) {
  const parts = fs.realpathSync(script).split(path.sep);
  const k = parts.indexOf('node_modules');
  return k > 0 ? parts.slice(0, k + 1).join(path.sep) : path.dirname(parts.join(path.sep));
}

/**
 * A locked job's evidence folder as Starbase is about to write in it: no link where one of its own folders goes (the job may
 * write there, and Starbase's writes would follow it).
 */
async function plainEvidence(jobDir) {
  const root = path.join(jobDir, EVIDENCE_DIR);
  const look = async (dir, depth) => {
    const st = await fsp.lstat(dir).catch((err) => { if (err?.code === 'ENOENT') return null; throw err; });
    if (!st) return;
    if (st.isSymbolicLink()) throw new EvidenceError(409, 'This job’s evidence folder holds a link, so nothing was recorded.', { code: 'no-lock' });
    if (!st.isDirectory() || depth === 2) return;
    for (const name of await fsp.readdir(dir)) await look(path.join(dir, name), depth + 1);
  };
  await look(root, 0);
}

/** Run one command line through the shell: resolves { code, output } (code null when it couldn't start). */
function runShell(command, { cwd, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    const sh = shellFor(command);
    let output = '';
    let child;
    try { child = spawn(sh.file, sh.args, { cwd, ...sh.options, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (err) { resolve({ code: null, output: err.message }); return; }
    const timer = setTimeout(() => { if (child.pid) killTree(child.pid); }, timeoutMs);
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: null, output: `${output}${err.message}` }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, output }); });
  });
}

/**
 * onAutoDbProblem(f, err): Auto's database couldn't be made for an Auto job's recording because of a
 * migration (AutoDbError 'migration': the runner sends the Foreman autoMigrationMessage(err); 'not-landed':
 * the runner stops Auto on the job with AUTO_NOT_LANDED_STOP). Once per commit; a result of
 * { sent: false } lets a later recording of that commit try again.
 * autoTimes: AUTO_DB_TIMES (tests shorten them). spawnFn: what starts the browser run (tests look
 * at the command it is given). home: the person's home folder. ownPorts(): Starbase's own ports, which
 * a locked job's app and specs never reach (4477 always), as any port that listens before it.
 */
export function evidenceRunner({ jobs, local, state, events, on, demo = false, env = process.env, onAutoDbProblem = () => {}, autoTimes = AUTO_DB_TIMES, spawnFn = spawn, home = os.homedir(), ownPorts = () => [], lockedRecording = async () => true }) {
  const recording = new Set(); // slugs being recorded now
  const problems = new Map(); // slug -> { commit, message, fix, at }: the last recording that couldn't finish
  const progress = new Map(); // slug -> the recording's progress by line (lib/evidence.js), while Playwright runs
  const tried = new Set(); // `${slug}@${commit}` the change watcher already started once (Record tries again)
  const holding = new Map(); // slug -> the recorder's app (serverFor), from its start() to the recording's end: Try it may not stop it
  const turns = new Set(); // slugs whose Auto recording waits for its turn in the queue
  const begun = new Set(); // slugs whose recording's turn has come
  const telling = new Set(); // slugs whose migration problem is on its way to the Foreman (onAutoDbProblem)
  const told = new Set(); // `${slug}@${commit}` whose failed migration the Foreman was sent
  const lookingAgain = new Set(); // slugs waiting for Auto's database, with a look again set
  const refusals = new Map(); // `${slug}@${commit}` -> refusals in a row for something new on his database or something on Auto's
  const autoHolding = new Map(); // slug -> the words his Try it Start is refused with while an Auto recording holds the job's app (on Auto's database, or fenced with none)
  let queue = Promise.resolve(); // one recording at a time: one browser, one worker

  const jobOf = async (slug) => {
    const f = (await jobs()).find((x) => x.slug === slug);
    if (!f) throw new HttpError(404, 'No job by that name.');
    return f;
  };

  /** The way Playwright runs here: the fake (STARBASE_PLAYWRIGHT), the dashboard's own, or none. */
  function playwright() {
    const own = ownPlaywright();
    if (env.STARBASE_PLAYWRIGHT) return { script: env.STARBASE_PLAYWRIGHT, url: own?.url ?? '@playwright/test' };
    if (demo || !own) return null;
    return { script: own.cli, url: own.url };
  }

  /**
   * onLine(text): each line of Playwright's own output (stdout, where the progress reporter writes) as it comes.
   * profile: an Auto recording's sandbox profile (its app's, lib/db-door.js; an app that names no
   * database has one too): the same command is started inside the sandbox, since a spec is the job's
   * own code and could open a database connection. Its environment is as ever: the browser talks to
   * the app, not to a database. files: a locked job's (lockedFiles): its environment has no tokens.
   */
  function runPlaywright(script, { configFile, cwd, specs, onLine = null, profile = null, files = null }) {
    return new Promise((resolve) => {
      let output = '';
      let partial = '';
      const usual = { file: process.execPath, args: [script, 'test', '--config', configFile] };
      const run = profile ? sandboxed(usual.file, usual.args, profile) : usual;
      const child = spawnFn(run.file, run.args, {
        cwd, env: { ...(files ? recordingEnv(process.env, files) : process.env), FORCE_COLOR: '0', PLAYWRIGHT_HTML_OPEN: 'never' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
      const limit = setTimeout(() => { if (child.pid) killTree(child.pid); }, 60_000 * (specs.length + 2));
      const keep = (d) => { output = (output + d).slice(-200_000); };
      const tell = (line) => { try { onLine?.(line); } catch { /* a reader's trouble never stops the run */ } };
      const lines = (d) => {
        partial += d;
        const all = partial.split('\n');
        partial = all.pop().slice(-200_000);
        for (const line of all) tell(line);
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => { keep(d); lines(d); });
      child.stderr.on('data', keep);
      child.on('error', (err) => { clearTimeout(limit); resolve({ code: null, output: `${output}\n${err.message}` }); });
      child.on('close', (code) => { clearTimeout(limit); if (partial) tell(partial); resolve({ code, output }); });
    });
  }

  /**
   * Try it for the job: its port, its settings file (with the sign-in skip) and its dev server.
   * handOver(): Try it's Start while the recording holds the app makes it the owner's, so stop()
   * leaves it running (even when the start that made it is still under way here).
   * onAutoDb: an Auto job whose app names a database: Auto's database is made afresh (autoDatabase,
   * which throws AutoDbError), nothing may be connected to it yet, the app starts on it, and it must
   * connect to it while nothing new connects to his (usesAutoDb). His Try it server running for the
   * job is never stopped for it: the recording is refused (cannotStart, before it says it records).
   * An app on Auto's database is never handed over. copied(): called once Auto's copy is ready.
   * auto: an Auto job's recording, whether its app names a database or not. One that names none
   * where Starbase looks (auto and not onAutoDb) has no copy, no door and no check of what it
   * connects to, but its app is started inside the sandbox all the same (local.startServer's
   * fenced), since its own code may name a database: so it too is refused while his Try it server
   * runs, its app is never handed over, and copied() is called once its app is started (a
   * computer with no sandbox refuses the start, so nothing says it records).
   * files: a locked job's places (lockedFiles): what it starts has the file rules.
   */
  function serverFor(f, { auto = false, onAutoDb = false, files = null, copied = () => {} } = {}) {
    let startedHere = false;
    let releaseHis = () => {};
    let handed = false;
    let profile = null; // an Auto recording: the sandbox profile its app was started under
    const locked = files ? { files } : {};
    let put = []; // a locked job's settings files Starbase put there for this recording: taken back when it has ended
    const takeBack = async () => { const mine = put; put = []; if (mine.length && !(await local.takeBackEnv(f, mine).catch(() => false))) console.error(`evidence (${f.slug}): its settings file could not be taken back.`); };
    const tryItRuns = () => { const r = local.jobs.get(f.slug)?.server; return Boolean(r && ['starting', 'running'].includes(r.status)); };
    return {
      handOver() { if (!auto) handed = true; },
      async start() {
        const w = await local.where(f);
        if (!w.app) throw new EvidenceError(409, w.reason ?? 'This job’s worktree has no app to start (a package.json with a "dev" script), so there is nothing to record.');
        const port = await local.portFor(f.slug);
        const envFile = await local.envStatus(w, port);
        // The profile's settings file, with the job's port and the sign-in skip: Try it's Set up.
        if (envFile && !envFile.ready && !demo) {
          try { const made = await local.setupEnv(f, ...(files ? [{ locked: true }] : [])); if (files) put = made.put ?? []; } catch (err) { throw new EvidenceError(409, `Try it couldn’t set up this job’s settings file: ${err.message}`); }
          const again = await local.envStatus(w, port);
          if (again && again.signInSkipped === false) throw new EvidenceError(409, `The sign-in skip is off in ${again.file}, so the specs would meet the sign-in page. Turn it on with Set up in Try it, then press Record again.`);
        }
        const running = local.jobs.get(f.slug)?.server;
        const runs = Boolean(running && ['starting', 'running'].includes(running.status));
        let databaseUrl = null;
        let his = null;
        if (onAutoDb) {
          if (runs) throw new EvidenceError(409, AUTO_TRY_IT_RUNNING);
          databaseUrl = (await local.autoDatabase(f, { env, ...(files ? { files } : {}) })).url; // before the app starts
          // A fresh copy has nobody on it: anything there now (an old app reconnecting) would pass the check below.
          if ((await local.autoConnections(f)) > 0) throw new EvidenceError(409, AUTO_DB_TAKEN, { code: 'auto-db-retry' });
          // Held until the recording's finally (releaseHis); Postgres counts sessions up to a second late.
          releaseHis = await local.holdHisReads(f);
          await settleSessions();
          his = { backends: new Set(await local.hisBackends(f)), sessions: await local.hisSessions(f) };
          copied();
        }
        if (auto || !runs) {
          // An Auto job's app with no database: fenced, and refused while his own (unfenced) app runs. No sandbox here
          // is refused as autoDatabase refuses it (AutoDbError).
          try { await local.startServer(f, ...(onAutoDb ? [{ databaseUrl, ...locked }] : auto ? [{ fenced: true, ...locked }] : [])); } catch (err) { throw err instanceof AutoDbError ? err : new EvidenceError(409, err.message); }
          startedHere = true;
          if (auto) profile = local.autoProfile(f.slug);
          if (auto && !onAutoDb) copied();
        }
        try {
          const until = Date.now() + SERVER_WAIT_MS;
          for (;;) {
            const s = local.jobs.get(f.slug)?.server;
            if (s?.status === 'running') break;
            if (!s || !['starting', 'running'].includes(s.status)) throw new EvidenceError(409, 'The app stopped before it was ready. Its output is in Try it.');
            if (Date.now() > until) throw new EvidenceError(504, 'The app didn’t answer within 3 minutes, so nothing was recorded. Its output is in Try it.');
            await new Promise((r) => setTimeout(r, 500));
          }
          const baseURL = fillPattern(w.tryIt.url, { port });
          if (onAutoDb) await usesAutoDb(f, baseURL, his);
          if (files) await plainEvidence(f.dir); // Starbase writes there next
          return { baseURL, startedHere, cwd: w.root };
        } catch (err) {
          // An Auto recording's app goes with the refusal (the recording's finally never runs for a start that failed).
          if (auto && startedHere && !handed) await local.stopServerAndWait(f.slug).catch(() => {});
          throw err;
        }
      },
      releaseHis: () => releaseHis(),
      // An Auto recording: the fence its app runs in, for the browser run (null: none, or not Auto's).
      profile: () => profile,
      // The record's notes: on Auto's database, what its app asked the door for and was refused.
      notes: async () => { if (files) await plainEvidence(f.dir); const refusal = onAutoDb && startedHere ? local.autoRefusal(f.slug) : null; return refusal ? [autoRefusedNote(refusal)] : []; },
      stop: async () => { if (startedHere && !handed) await local.stopServerAndWait(f.slug); },
      takeBack,
      // A branch only guessed (lib/locate.js): Try it's where() refuses it with these words, so say them before the start.
      cannotStart: () => (f.worktree && guessedWorktree(f) ? guessWords(f) : auto && tryItRuns() ? (onAutoDb ? AUTO_TRY_IT_RUNNING : AUTO_TRY_IT_RUNNING_NO_DB) : null),
    };
  }

  /**
   * One GET of the app's address, then for the whole window (connectForMs, a look every
   * connectEveryMs): what is connected to Auto's database, and which backends are on HIS database
   * (through the admin database, client backends only), and at its end the sessions his database has
   * had against those before the app started (pg_stat_database, when the server keeps them). At the end: nothing ever on Auto's, the app uses another database
   * (AUTO_DB_NOT_USED); a backend on his that wasn't there before the app started (before), maybe the
   * app's (AUTO_DB_HIS_NEW, and it is tried again). He may have connected himself in those seconds:
   * that only puts the recording off.
   */
  const settleSessions = () => (autoTimes.sessionsSettleMs > 0 ? new Promise((r) => { setTimeout(r, autoTimes.sessionsSettleMs); }) : Promise.resolve());
  async function usesAutoDb(f, baseURL, his) {
    const before = his.backends;
    await fetch(baseURL, { signal: AbortSignal.timeout(SERVER_WAIT_MS), redirect: 'manual' }).then((r) => r.arrayBuffer()).catch(() => {});
    let onAuto = false;
    let hisNew = false;
    for (const until = Date.now() + autoTimes.connectForMs; ;) {
      if ((await local.autoConnections(f).catch(() => 0)) > 0) onAuto = true;
      if ((await local.hisBackends(f)).some((pid) => !before.has(pid))) hisNew = true;
      if (Date.now() >= until) break;
      await new Promise((r) => setTimeout(r, autoTimes.connectEveryMs));
    }
    // Every session his database had, however short (none of Starbase's own: those wait, holdHisReads).
    if (his.sessions !== null) {
      await settleSessions();
      const now = await local.hisSessions(f);
      if (now !== null && now > his.sessions) hisNew = true;
    }
    if (!onAuto) throw new EvidenceError(409, AUTO_DB_NOT_USED, { code: 'auto-db-not-used' });
    if (hisNew) throw new EvidenceError(409, AUTO_DB_HIS_NEW, { code: 'auto-db-retry' });
  }

  /**
   * The profile's database check: its own command (database.check, e.g. pg_isready) when it names
   * one, else Try it's own look at the local copy (the database the profile's settings file points
   * at: down when it can't be read or isn't there). It says nothing when the app has no local database.
   */
  async function dbCheckFor(f) {
    if (demo) return null;
    const hit = f.repoPath && local.registry ? await local.registry.profileFor(f.repoPath).catch(() => null) : null;
    const command = hit?.ok ? hit.profile?.database?.check : null;
    if (command) return async () => ({ ok: (await runShell(command, { cwd: f.repoPath })).code === 0 });
    return async () => {
      const db = await local.dbView(f, { fresh: true }).catch(() => null);
      if (!db) return null; // no local database to check
      const down = db.gone || (db.available === false && /Couldn’t read the local database|doesn’t exist on this computer/.test(String(db.reason ?? '')));
      return { ok: !down };
    };
  }

  /** Whether the job would be recorded as an Auto job now: its Auto record says on. Never in demo mode (nothing real runs there). */
  async function isAuto(f) {
    if (demo) return false;
    const now = (await jobs().catch(() => [])).find((x) => x.slug === f.slug) ?? f;
    return now.auto?.on === true;
  }

  /**
   * Whether this recording is an Auto job's (auto: the job's Auto record says on now, as the
   * recording starts; switched off later, it finishes as it began), and whether it is on Auto's
   * database (onAutoDb: its app also names a database anywhere, lib/local.js namesADatabase). Every
   * Auto recording's app and browser run go under the fence; only one on Auto's database has a copy
   * and a door. Never in demo mode (nothing real runs there).
   */
  async function autoFor(f) {
    if (!(await isAuto(f))) return { auto: false, onAutoDb: false };
    // Decided by the address, not the profile: an app that names any database records on Auto's or not at all.
    return { auto: true, onAutoDb: await local.namesADatabase(f, env), ...(await lockedFiles(f).then((files) => ({ files }), (refused) => ({ refused }))) }; // Starbase's own environment (the runner's)
  }

  /**
   * A locked job's places for the sandbox its recording runs in (lib/build-lock.js recordingRules), from Starbase's own
   * record of the job; null for a job that is not locked. A record that is not whole, or a worktree that isn't the one
   * recorded, is no recording: never one without the rules.
   */
  async function lockedFiles(f) {
    const record = ((await jobs().catch(() => [])).find((x) => x.slug === f.slug) ?? f).auto ?? null;
    if (!lockedNow(record)) return null;
    if (await lockedOff(f)) throw new EvidenceError(409, LOCKED_OFF, { code: 'locked-off' });
    try {
      const w = workspaceOf(record);
      if (!f.worktree || fs.realpathSync(f.worktree) !== fs.realpathSync(w.worktree)) throw new Error('its worktree is not the one Starbase made');
      const pw = playwright();
      return {
        worktree: w.worktree, featureDir: f.dir, home, stateDir: state.dir, gitCommonDir: w.gitCommonDir, temp: makeLockTemp({ featureDir: f.dir }), ports: [...ownPorts(), ...(await busyPorts())],
        read: [...(pw ? [packagesOf(pw.script)] : []), env.PLAYWRIGHT_BROWSERS_PATH || path.join(home, 'Library', 'Caches', 'ms-playwright')].filter((d) => fs.existsSync(d)),
      };
    } catch (err) { throw new EvidenceError(409, `This job runs in a locked workspace, and its recording's lock can't be made (${String(err?.message ?? err).replace(/\.$/, '')}), so nothing was recorded.`, { code: 'no-lock' }); }
  }

  /**
   * wasAuto: the job was Auto's when this recording was asked for (queued by the look, or by his
   * Record). One recording runs at a time, so its turn may come minutes later. Asked for as an Auto
   * job's and not Auto's now (Auto finished on it when PR #1 opened, or was switched off): nothing is
   * recorded, since it would start as any job of his does, on his database and with no fence. The
   * commit is forgotten (a job of his still in Test is recorded by the next look) and a waiting line
   * goes. The same for one the look queued whose job has been sent back before Test, closed or gone by its turn. The look's ends as an answer; his own press is told why (AUTO_ENDED) as any refusal is.
   * Asked for as his and Auto's now: recorded as Auto's.
   */
  async function recordNow(f, via, wasAuto = false) {
    const pw = playwright();
    turns.delete(f.slug);
    begun.add(f.slug);
    // An Auto job goes on while its recording waits its turn: it is recorded as it is now, or not at all (left, below).
    const fresh = wasAuto ? (await jobs().catch(() => [])).find((x) => x.slug === f.slug) : f;
    f = fresh ?? f;
    const { auto, onAutoDb, files = null, refused = null } = await autoFor(f);
    const left = wasAuto && via !== 'page' && (!fresh || fresh.closed || (fresh.stage !== 'test' && !afterTest(fresh.stage)));
    const sayRecording = () => events.emit('evidence', f.slug, { slug: f.slug, outcome: 'recording', at: new Date().toISOString() });
    // An Auto recording says it records once Auto's copy is ready (with no database: once its fenced app is started), not while it waits for one.
    const server = serverFor(f, { auto, onAutoDb, files, copied: sayRecording });
    let cwd = f.worktree ?? f.repoPath;
    const at = new Date().toISOString();
    try {
      if (refused) throw refused; // a locked job whose recording's lock can't be made
      if (wasAuto && (!auto || left)) {
        tried.delete(`${f.slug}@${await reportCommit(f.dir)}`);
        if (problems.get(f.slug)?.waiting) problems.delete(f.slug);
        throw new EvidenceError(409, AUTO_ENDED, { code: via === 'page' ? 'auto-ended' : 'not-wanted' });
      }
      if (!pw && evidenceWanted(f.options).on) {
        throw new EvidenceError(409, demo ? 'Demo mode: nothing real runs, so no evidence is recorded.' : `Playwright isn’t installed with ${PRODUCT}. Run npm install in ${PRODUCT}’s folder, then press Record again.`);
      }
      const result = await recordEvidence({
        job: f, playwrightUrl: pw?.url, cwd,
        onStart: () => { if (!auto) sayRecording(); },
        onProgress: (p) => {
          progress.set(f.slug, p);
          events.emit('evidence', f.slug, { slug: f.slug, outcome: 'progress', at: new Date().toISOString(), progress: p });
        },
        // From here to the end (lib/evidence.js stops the app in its finally), the recording holds the app.
        server: { start: async () => { holding.set(f.slug, server); if (auto) autoHolding.set(f.slug, onAutoDb ? AUTO_RECORDING_APP : AUTO_RECORDING_NO_DB); const s = await server.start(); cwd = s.cwd ?? cwd; return s; }, stop: server.stop, cannotStart: server.cannotStart },
        // On Auto's database his is never looked at: making Auto's copy says whether the server is there.
        dbCheck: onAutoDb ? null : await dbCheckFor(f),
        // An Auto recording's browser run goes under the fence its app runs in (the specs are the job's code), database named or not; with no fence, no run.
        run: (opts) => {
          if (!auto) return runPlaywright(pw.script, { ...opts, cwd });
          const profile = server.profile();
          if (!profile) throw new EvidenceError(409, AUTO_NO_FENCE);
          return runPlaywright(pw.script, { ...opts, cwd, profile, files });
        },
        notes: server.notes,
      });
      problems.delete(f.slug);
      for (const k of [...refusals.keys()]) if (k.startsWith(`${f.slug}@`)) refusals.delete(k);
      const ev = result.evidence;
      const count = (s) => ev.criteria.filter((c) => c.status === s).length;
      const summary = { commit: ev.commit, passed: count('passed'), failed: count('failed'), skipped: count('skipped') };
      await state.audit({ action: 'evidence', featureDir: f.dir, slug: f.slug, outcome: 'recorded', via, ...summary });
      events.emit('evidence', f.slug, { slug: f.slug, outcome: 'recorded', at: ev.at, ...summary });
      return ev;
    } catch (err) {
      // No copy of his database to make Auto's from yet, or another switch didn't end: not a failure. The
      // Test step says it waits, the next change looks again, and so does a timer.
      // So is something on Auto's copy before its app, or something new on his while it started.
      // The third such refusal in a row for the commit is not tried again: the Test step says why.
      if (err instanceof EvidenceError && err.code === 'auto-db-retry') {
        const key = `${f.slug}@${await reportCommit(f.dir)}`;
        const n = (refusals.get(key) ?? 0) + 1;
        refusals.set(key, n);
        if (n >= AUTO_DB_TRIES) {
          refusals.delete(key);
          err = new EvidenceError(409, err.message === AUTO_DB_TAKEN ? AUTO_DB_TAKEN_LAST : AUTO_DB_HIS_NEW_LAST, { code: 'auto-db-last' });
        }
      }
      if ((err instanceof AutoDbError && ['no-original', 'busy'].includes(err.code)) || (err instanceof EvidenceError && err.code === 'auto-db-retry')) {
        const message = err.code === 'no-original' ? AUTO_DB_WAITING : err.message;
        const commit = await reportCommit(f.dir);
        problems.set(f.slug, { commit, message, fix: null, at, waiting: true });
        tried.delete(`${f.slug}@${commit}`);
        if (!lookingAgain.has(f.slug)) {
          lookingAgain.add(f.slug);
          setTimeout(() => { lookingAgain.delete(f.slug); lookForReady().catch(() => {}); }, autoTimes.lookAgainMs).unref?.();
        }
        events.emit('evidence', f.slug, { slug: f.slug, outcome: 'waiting', at, reason: message });
        throw new EvidenceError(409, message, { code: 'auto-db-waiting' });
      }
      // A migration that failed on Auto's database is the job's to fix: its Foreman is told. One that ended
      // well but isn't in Auto's copy may have run on his: Auto stops on the job. Once per commit; not done, tried again later.
      if (err instanceof AutoDbError && ['migration', 'not-landed'].includes(err.code)) {
        const key = `${f.slug}@${await reportCommit(f.dir)}`;
        if (!told.has(key)) {
          told.add(key);
          telling.add(f.slug);
          Promise.resolve().then(() => onAutoDbProblem(f, err))
            .then((r) => { if (r?.sent === false) told.delete(key); })
            .catch((e2) => { told.delete(key); console.error(`evidence (${f.slug}): Auto's database problem wasn’t passed on:`, e2?.message ?? e2); })
            .finally(() => telling.delete(f.slug));
        }
      }
      // A migration that may have run on his database: the Test step says so in the stop's own words.
      const e = err instanceof EvidenceError ? err
        : err instanceof AutoDbError ? new EvidenceError(409, err.code === 'not-landed' ? AUTO_NOT_LANDED_STOP : err.message, { code: `auto-${err.code}` })
          : new EvidenceError(500, `The recording stopped: ${String(err?.message ?? err).split('\n')[0]}`);
      // "Already recorded" and "not for this job" are answers, not problems.
      if (!['already', 'not-wanted'].includes(e.code)) {
        problems.set(f.slug, { commit: await reportCommit(f.dir), message: e.message, fix: e.fix ?? null, at });
        await state.audit({ action: 'evidence', featureDir: f.dir, slug: f.slug, outcome: 'not-recorded', via, reason: e.message });
        events.emit('evidence', f.slug, { slug: f.slug, outcome: 'not-recorded', at, reason: e.message, fix: e.fix ?? null });
      }
      if (!(err instanceof EvidenceError) && !(err instanceof AutoDbError)) console.error(`evidence (${f.slug}):`, err);
      throw e;
    } finally {
      holding.delete(f.slug);
      autoHolding.delete(f.slug);
      await server.takeBack();
      server.releaseHis(); // Starbase's own reads of his database go again
      // However it ended (recorded, refused, Playwright dead part way), the card and the page stop saying a line runs.
      if (progress.delete(f.slug)) events.emit('evidence', f.slug, { slug: f.slug, outcome: 'progress', at: new Date().toISOString(), progress: null });
    }
  }

  /** One recording at a time; a job already recording says so. wasAuto: whether the job is Auto's now, as it is asked for (recordNow). */
  function record(f, via, wasAuto = false) {
    if (recording.has(f.slug)) return Promise.reject(new EvidenceError(409, 'Evidence for this job is being recorded now.', { code: 'busy' }));
    recording.add(f.slug);
    if (wasAuto) turns.add(f.slug);
    const job = queue.then(() => recordNow(f, via, wasAuto)).finally(() => { recording.delete(f.slug); begun.delete(f.slug); });
    queue = job.catch(() => {});
    return job;
  }

  // ---------- After the tester: a job folder changed ----------

  /** A stage after Test in the product's own stage order (Review, the PRs). An unknown stage is not. */
  const afterTest = (stage) => STAGE_IDS.indexOf(stage) > STAGE_IDS.indexOf('test');

  /**
   * Whether a job that has left Test is still owed a recording: one that was put off (it waits for
   * Auto's database: its problem says waiting) for the commit the test report names now. Auto's pass
   * does not wait for a recording, so the job may have moved on while its recording waited. Only
   * while it would still be recorded as an Auto job: with Auto switched off on it since, the put-off
   * recording is dropped, so the Test step stops saying it waits. And only in a stage after Test: a
   * job sent back to Build (or in a stage Starbase does not know) drops it the same way, and the
   * ordinary look records the job when it reaches Test again.
   */
  async function stillOwed(f) {
    const p = problems.get(f.slug);
    if (!p?.waiting) return false; // never put off: recorded only in Test
    if (!afterTest(f.stage) || !(await isAuto(f))) { problems.delete(f.slug); return false; }
    return p.commit === await reportCommit(f.dir);
  }

  let looking = false;
  let again = false;
  /** A locked job while "Record evidence in locked Auto jobs" is off (Settings, Workflow): nothing of it is recorded. A setting that can't be read is off. */
  async function lockedOff(f) {
    const record = ((await jobs().catch(() => [])).find((x) => x.slug === f.slug) ?? f).auto ?? null;
    return lockedNow(record) && (await lockedRecording().catch(() => false)) !== true;
  }

  async function lookForReady() {
    if (looking) { again = true; return; }
    looking = true;
    try {
      do {
        again = false;
        for (const f of await jobs()) {
          if (f.closed || recording.has(f.slug)) continue;
          if (f.stage !== 'test' && !(await stillOwed(f))) continue;
          if (await lockedOff(f)) continue;
          const ready = await readyToRecord(f).catch(() => null);
          if (!ready || tried.has(`${f.slug}@${ready.commit}`)) continue;
          const wasAuto = await isAuto(f);
          tried.add(`${f.slug}@${ready.commit}`);
          record(f, 'auto', wasAuto).catch(() => {});
        }
      } while (again);
    } finally {
      looking = false;
    }
  }
  // The report may still be settling: look once now and once a few seconds later.
  on('change', () => {
    lookForReady().catch((err) => console.error('evidence:', err.message));
    setTimeout(() => lookForReady().catch(() => {}), 3000).unref?.();
  });

  return {
    async view(slug) {
      const f = await jobOf(slug);
      const evidence = evidenceForView(await readEvidence(f.dir)); // its notes cleaned for the page (lib/evidence.js)
      const wanted = evidenceWanted(f.options);
      const folder = evidence ? path.join(f.dir, EVIDENCE_DIR, evidence.commit) : path.join(f.dir, EVIDENCE_DIR);
      // In demo mode only, and only while nothing really records the job: the demo's recording under way.
      const demoProgress = demo && !recording.has(f.slug) && !progress.has(f.slug) ? await readDemoProgress(f.dir) : null;
      return {
        evidence, commit: await reportCommit(f.dir), wanted: wanted.on, why: wanted.why,
        recording: recording.has(f.slug) || demoProgress !== null, problem: problems.get(f.slug) ?? null, progress: progress.get(f.slug) ?? demoProgress,
        watch: progress.has(f.slug) || demoProgress !== null, waitsTurn: turns.has(f.slug),
        folder, folderUrl: pathToFileURL(folder).href + (folder.endsWith(path.sep) ? '' : '/'),
      };
    },
    /**
     * How the recording for the commit the test report names now stands, for the go-ahead to PR #1. 'queued' also while it
     * is put off (Auto's copy can't be made yet), while a look is about to start it, and while a migration problem is on its
     * way to the Foreman. reason: Starbase's own sentence up to its first colon (what follows can be the job's own output).
     */
    async recordingState(slug) {
      const f = await jobOf(slug);
      if (!evidenceWanted(f.options).on) return { state: 'off' };
      if (!recording.has(f.slug) && await lockedOff(f)) return { state: 'none', reason: 'off for locked jobs' };
      if (recording.has(f.slug)) return { state: begun.has(f.slug) ? 'running' : 'queued' };
      if (telling.has(f.slug)) return { state: 'queued' };
      const commit = await reportCommit(f.dir);
      const ev = await readEvidence(f.dir);
      if (commit && ev?.commit && (ev.commit.startsWith(commit) || commit.startsWith(ev.commit))) {
        return { state: 'done', passed: ev.criteria.filter((c) => c.status === 'passed').length, total: ev.criteria.length, commit: ev.commit };
      }
      const p = problems.get(f.slug);
      if (p && p.commit === commit) return p.waiting ? { state: 'queued' } : { state: 'failed', reason: p.message.split(': ')[0] };
      if (!commit) return { state: 'none', reason: 'the test report names no commit' };
      const ready = f.stage === 'test' ? await readyToRecord(f, { quietMs: 0 }).catch(() => null) : null;
      if (ready && !tried.has(`${f.slug}@${ready.commit}`)) {
        lookForReady().catch(() => {});
        return { state: 'queued' };
      }
      return { state: 'none', reason: 'nothing was recorded for the tested commit' };
    },
    /** Whether an Auto recording of the job waits its turn behind another now. */
    waitsTurn(slug) {
      return turns.has(slug);
    },
    /** The job whose Auto recording holds the test place now (Auto's copy, or the fence with no database), else null. */
    testHolder() {
      return autoHolding.keys().next().value ?? null;
    },
    /** Whether a recording holds the job's app now (from the recorder's start of it to the recording's end): Try it's Stop is refused. */
    holdsApp(slug) {
      return holding.has(slug);
    },
    /** Why his Try it Start is refused now (an Auto recording runs the job's app on Auto's database, or fenced with no database), else null. */
    startRefusal(slug) {
      return autoHolding.get(slug) ?? null;
    },
    /** Try it's Start while a recording holds the app: the app is the owner's now, and the recording leaves it running at its end. */
    handAppOver(slug) {
      holding.get(slug)?.handOver();
    },
    /** The Jobs card's words while Playwright records the job ("Recording evidence: line 4 of 19"; lib/evidence.js recordingWords), else null. */
    progressWords(slug) {
      return recordingWords(progress.get(slug));
    },
    async file(slug, rel) {
      const f = await jobOf(slug);
      try { return await evidenceFile(f.dir, rel); } catch (err) { throw httpError(err); }
    },
    /**
     * Watch (the laptop only): the hidden browser's newest picture while Playwright records the job.
     * Each ask touches the run's watch file, so the guard saves a picture every half second for the
     * next 5 s (lib/evidence.js guardModule); the picture is answered when one was saved in the last
     * 5 s, else a 404. Both paths are the server's own (evidence/<commit>/run/), never the asker's,
     * and nothing is made when no recording runs (the run's folder goes with the run). Neither file
     * is ever used through a link, and the picture's bytes are read here (at most LIVE_MAX_BYTES).
     * In demo mode only, with no real recording of the job: the demo's still picture, while its
     * progress file is there (readDemoFrame), else the 404.
     */
    async live(slug) {
      const f = await jobOf(slug);
      const p = progress.get(f.slug);
      if (!p?.commit) {
        const demoFrame = demo && !recording.has(f.slug) && (await readDemoProgress(f.dir)) ? await readDemoFrame(f.dir) : null;
        if (demoFrame) return demoFrame;
        throw new HttpError(404, NO_LIVE);
      }
      const { liveFile, watchFile } = liveFiles(path.join(f.dir, EVIDENCE_DIR), p.commit);
      // Only into the run's folder while it is there, and never through a link (lib/evidence.js markWatched).
      if (!(await markWatched(watchFile))) throw new HttpError(404, NO_LIVE);
      // Read here, from a file opened without following a link, fresh and under the cap.
      const bytes = await readLiveFrame(liveFile);
      if (!bytes || !progress.has(f.slug)) throw new HttpError(404, NO_LIVE);
      return { abs: liveFile, type: 'image/jpeg', size: bytes.length, bytes };
    },
    /**
     * Record now. A quick answer (already recorded, not for this job, the database copy down…) comes
     * back as it is; a recording that takes longer goes on by itself: { started: true }, and its
     * `evidence` event says when it is done.
     */
    async record(slug, { waitMs = 1500 } = {}) {
      const f = await jobOf(slug);
      const wasAuto = await isAuto(f);
      let job;
      try { job = record(f, 'page', wasAuto); } catch (err) { throw httpError(err); }
      const quick = await Promise.race([job.then((ev) => ({ ev }), (err) => ({ err })), new Promise((r) => { setTimeout(() => r(null), waitMs).unref?.(); })]);
      if (!quick) { job.catch(() => {}); return { ok: true, started: true }; }
      if (quick.err) throw httpError(quick.err);
      return { ok: true, started: false, evidence: quick.ev };
    },
    shortCommit,
  };
}

// ---------- Up to the hosted site (packet 2B) ----------

const UPLOAD_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webm': 'video/webm', '.mp4': 'video/mp4' };

/**
 * Sends a job's pictures and videos (its evidence list's, and while it records, each finished
 * line's video its progress names) to the site's private Blob store, each once (sent: a Map kept
 * by the caller, `${slug}\n${file}` -> its size and time). For each new one the site makes a
 * one-time upload link for exactly that path (ask → { url, pathname }), the file goes straight to
 * the store with a PUT (putFile: fetch), and the site is told it is there (done). The file's bytes
 * never pass through the site, and nothing but the evidence files leaves.
 */
export async function uploadEvidence({ slug, view, door, sent, ask, done, putFile, log = () => {} }) {
  const fsp = await import('node:fs/promises');
  // The evidence list's files, and each finished line's video while a recording runs (its progress).
  const groups = [
    ...(view?.evidence?.criteria ?? []).map((c) => [...(c.screenshots ?? []).map((x) => x?.file), typeof c.video === 'string' ? c.video : c.video?.file]),
    (view?.progress?.lines ?? []).map((l) => l?.video),
  ];
  for (const group of groups) {
    const files = group.filter((f) => typeof f === 'string');
    for (const file of files) {
      const type = UPLOAD_TYPES[path.extname(file).toLowerCase()];
      if (!type) continue;
      let f;
      try { f = await door.file(slug, file); } catch { continue; }
      const mark = `${f.size}:${f.mtimeMs ?? ''}`;
      const key = `${slug}\n${file}`;
      if (sent.get(key) === mark) continue;
      const a = await ask({ slug, file, type, size: f.size });
      if (a?.status !== 200 || !a.body?.url) { log(`evidence ${file}: the site didn’t give an upload link (${a?.body?.error ?? a?.status ?? 'no answer'}).`); continue; }
      if (!a.body.upload) { sent.set(key, mark); continue; } // the site has it already
      const bytes = await fsp.readFile(f.abs);
      const put = await putFile(a.body.url, { method: 'PUT', headers: { 'content-type': type }, body: bytes });
      if (!put.ok) { log(`evidence ${file}: the upload was refused (${put.status}).`); continue; }
      const d = await done({ slug, file, pathname: a.body.pathname });
      if (d?.status === 200) sent.set(key, mark);
    }
  }
}
