// What a locked job does on the network: git fetch, git push, git ls-remote and gh, run by Starbase itself (the lock, and
// why nothing leaves it: auto-lock.js). The rule: Starbase runs a program from a list of words, never a shell, with an
// environment made here, from an empty folder of its own, against the repository's own .git. Nothing the job can write (its
// worktree, its .git file, its index, HEAD, a nested repository, a settings file) says what is run or where it goes. What
// can't be read for certain is refused in words the crew can act on.
//
//   parseOutside(command, { cwd })  the line's steps: null (no network git, no gh: it runs in the lock as it is),
//                                   { refused: why }, or { steps: [{ program, args, cwd }], rest }; a line over 20,000
//                                   letters is refused before it is looked at
//   runOutside({ … })               runs the steps: { code, output }
//   insideLine({ … })               the command the call is rewritten to: shows the saved output, then the line's rest
//
// The line as written is judged by Auto's rules and the Approver before any of this (the driver). Missing a git or gh in a
// line is safe: in the lock it has no network and no sign-in. So the search for one may be rough; the reading of one is not.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { lineOf, plainText } from './auto-lock.js';

const NETWORK_GIT = new Set(['fetch', 'push', 'ls-remote']);
const ALSO_NETWORK = new Set(['pull', 'clone']);
const MAX_LINE = 20_000;
const refusal = (why) => ({ refused: `Run git fetch, git push and gh each on a line of their own: Starbase runs them for the job, outside its locked workspace, and could not run this line (${why}). cd in front, && between them, and && before what runs after them are fine.` });

// ---------- reading the line ----------

// "$(cat <<'EOF' … EOF)": a quoted delimiter, so the text is taken as it is. Only where a double quote opens.
const HEREDOC = /"\$\(cat <<(['"])(\w+)\1\n([\s\S]*?)\n\2\n\s*\)"/y;

/**
 * The simple command at `from`: { words, end, sep }, sep the separator after it ('' at the end of the line) and end where
 * the next one starts; or null when it holds anything but plain words, quotes, and output kept together or thrown away.
 * toFile: it may also send its output to one file (> file, &> file): file, else null (build-lock.js).
 */
export function readCommand(line, from, { toFile = false } = {}) {
  const words = [];
  let word = null;
  let file = null;
  let opened = false; // a > was read, and its file's name was not yet
  const keep = () => { if (word === null) return; if (opened) { file = word; opened = false; } else words.push(word); word = null; };
  const done = (sep, end) => { keep(); return opened ? null : { words, end, sep, file }; };
  for (let i = from; i < line.length; i++) {
    const c = line[i];
    const ahead = line.slice(i);
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return null;
      word = (word ?? '') + line.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      HEREDOC.lastIndex = i;
      const lifted = HEREDOC.exec(line);
      if (lifted) {
        if (lifted[3].split('\n').includes(lifted[2])) return null;
        word = (word ?? '') + lifted[3];
        i = HEREDOC.lastIndex - 1;
        continue;
      }
      word = word ?? '';
      for (i += 1; line[i] !== '"'; i++) {
        if (i >= line.length || line[i] === '$' || line[i] === '`') return null;
        if (line[i] === '\\') {
          if (line[i + 1] === '\n') { i += 1; continue; }
          if (['"', '\\', '$', '`'].includes(line[i + 1])) i += 1; // any other keeps its backslash
        }
        word += line[i];
      }
    } else if (c === ' ' || c === '\t') {
      keep();
    } else if (c === '\\' && line[i + 1] === '\n') i += 1;
    else if (word === null && /^(2>&1|[12&]?>\/dev\/null)(?=[\s;&|]|$)/.test(ahead)) i += /^(2>&1|[12&]?>\/dev\/null)/.exec(ahead)[0].length - 1;
    else if (toFile && word === null && file === null && !opened && /^&?>(?![>&|(])/.test(ahead)) { opened = true; if (c === '&') i += 1; }
    else if (ahead.startsWith('&&') || ahead.startsWith('||')) return done(ahead.slice(0, 2), i + 2);
    else if (c === '|' || c === '&' || c === ';' || c === '\n') return done(c, i + 1);
    else if (/[A-Za-z0-9_./:@%+,=-]/.test(c) && !(c === '=' && word === null)) word = (word ?? '') + c;
    else return null;
  }
  return done('', line.length);
}

/** Is this command network git or gh? */
function outsideCommand(words) {
  if (words[0] === 'gh') return true;
  if (words[0] !== 'git') return false;
  for (let k = 1; k < words.length; k++) {
    if (words[k] === '-C' || words[k] === '-c') { k += 1; continue; }
    if (words[k].startsWith('-')) continue;
    return NETWORK_GIT.has(words[k]) || ALSO_NETWORK.has(words[k]);
  }
  return false;
}

/** The text without its here-documents' bodies and its quoted words; a $( or ` in double quotes is kept. Each letter is looked at once. */
function unquoted(text) {
  const lines = text.split('\n');
  const kept = [];
  for (let k = 0; k < lines.length; k++) {
    kept.push(lines[k]);
    const ends = /<<-?[ \t]*(['"\\]?)(\w+)\1/.exec(lines[k])?.[2];
    if (ends) while (k + 1 < lines.length && lines[k + 1].trim() !== ends) k += 1;
    if (ends) k += 1;
  }
  const t = kept.join('\n');
  const out = [];
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '\\') { out.push(t[i + 1] === '\n' ? ' ' : 'Q'); i += 1; continue; }
    if (t[i] !== "'" && t[i] !== '"') { out.push(t[i]); continue; }
    let end = i + 1;
    while (end < t.length && t[end] !== t[i]) end += t[i] === '"' && t[end] === '\\' ? 2 : 1;
    if (end >= t.length) { out.push(t.slice(i + 1)); break; }
    const held = t.slice(i + 1, end);
    out.push(t[i] === '"' && (held.includes('$(') || held.includes('`')) ? ` ${held} ` : ' Q ');
    i = end;
  }
  return out.join('');
}
// A rough search for network git or gh where a command starts: at the line's start, after a separator or an opening
// bracket, past a wrapper. Text in quotes and a here-document's body are not commands.
const WRAPPER = /^(?:then|do|else|elif|if|while|until|time|env|command|sudo|nohup|exec|-exec|xargs|timeout|!)$/;
const GIVES = /^(?:\w+=.*|\d+[smh]?)$/; // a variable's value, a wrapper's number
/** Is there a command in this text that `is` says yes to? is(name, words): the command's name without its folder, and the words after it. */
export function commandIn(text, is) {
  for (const part of unquoted(text).split(/[\n;&|(){`]/)) {
    const words = part.split(/\s+/).filter(Boolean);
    let starts = true;
    for (let k = 0; k < words.length; k++) {
      if (WRAPPER.test(words[k])) { starts = true; continue; }
      if (!starts || GIVES.test(words[k])) continue;
      starts = false;
      if (is(words[k].slice(words[k].lastIndexOf('/') + 1), words.slice(k + 1))) return true;
    }
  }
  return false;
}
const mentionsOutside = (text) => commandIn(text, (name, words) => {
  if (name !== 'git') return name === 'gh';
  let k = 0;
  for (; k < words.length && words[k].startsWith('-'); k++) if (/^-[Cc]$/.test(words[k])) k += 1;
  return NETWORK_GIT.has(words[k]) || ALSO_NETWORK.has(words[k]);
});

/** The whole output is shown, so a pipe that only shows part of it, or all, is dropped: cat, head and tail with a count of lines. */
export function onlyShows(words) {
  const [name, ...rest] = words;
  if (name === 'cat') return rest.length === 0;
  if (name !== 'head' && name !== 'tail') return false;
  return rest.length === 0 || (rest.length === 1 && /^-(n ?)?\d+$/.test(rest[0])) || (rest.length === 2 && rest[0] === '-n' && /^\d+$/.test(rest[1]));
}

/** git's words without what is in front of the subcommand: -C moves the folder, --no-pager says nothing here. */
function gitStep(words, dir) {
  let k = 1;
  let cwd = dir;
  for (;; k++) {
    if (words[k] === '-C' && words[k + 1]) { cwd = path.resolve(cwd, words[k + 1]); k += 1; } else if (words[k] !== '--no-pager') break;
  }
  if (!NETWORK_GIT.has(words[k])) return null;
  return { program: 'git', args: words.slice(k), cwd };
}

/**
 * The line's network git and gh (ruling 8). cwd: the folder the line runs in.
 *   null                  none: it runs in the lock as it is
 *   { refused }           one Starbase can't run as written; a sentence for the crew
 *   { steps, rest }       steps: [{ program: 'git' | 'gh', args, cwd }], to run in order, each only after the one before;
 *                         rest: what comes after them, to run in the lock when they succeeded (null: nothing)
 */
export function parseOutside(command, { cwd } = {}) {
  if (typeof command !== 'string') return null;
  if (command.length > MAX_LINE) return { refused: 'This line is longer than 20,000 letters, and Starbase does not run one it can\'t read whole. Write the text to a file first (with Write), or run it in parts.' };
  const steps = [];
  let dir = typeof cwd === 'string' && path.isAbsolute(cwd) ? path.resolve(cwd) : null;
  let moved = false;
  let at = 0;
  // Whatever stops the reading: with no step read, a line with none at all is the lock's own.
  const stop = (why) => (steps.length || mentionsOutside(command) ? refusal(why) : null);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(command)) return stop('it holds a control character');
  for (;;) {
    while (/[\s]/.test(command[at] ?? '')) at += 1;
    if (at >= command.length) break;
    const from = at;
    const c = readCommand(command, at);
    if (c && c.words[0] === 'cd' && c.words.length === 2 && !c.words[1].startsWith('-') && (c.sep === '&&' || c.sep === '')) {
      if (dir === null && !path.isAbsolute(c.words[1])) return stop('the folder it runs in is not known');
      dir = path.resolve(dir ?? '/', c.words[1]);
      moved = true;
      at = c.end;
      if (c.sep === '') break;
      continue;
    }
    if (c && outsideCommand(c.words)) {
      const step = c.words[0] === 'gh' ? { program: 'gh', args: c.words.slice(1), cwd: dir } : gitStep(c.words, dir ?? '/');
      if (!step) return refusal(c.words.includes('pull') ? 'git pull is git fetch and then git merge or git rebase' : 'only -C and --no-pager may stand before fetch, push or ls-remote, and nothing is cloned');
      steps.push(step);
      let sep = c.sep;
      at = c.end;
      while (sep === '|') {
        const shown = readCommand(command, at);
        if (!shown || !onlyShows(shown.words)) return refusal('its output is piped to another program; all of it is shown');
        sep = shown.sep;
        at = shown.end;
      }
      if (sep === '&&') { if (!command.slice(at).trim()) return refusal('it ends in &&'); continue; }
      if (sep === '\n') { if (command.slice(at).trim()) return refusal('another line follows it'); break; }
      if (sep === '') break;
      return refusal(`${sep} comes after it`);
    }
    if (!steps.length) return stop('another command comes before it, or a word in it is not plain');
    const rest = command.slice(from).trimEnd();
    if (mentionsOutside(rest)) return refusal('more of them come after another command');
    return { steps, rest: moved && dir ? `cd ${quoted(dir)} && ${rest}` : rest };
  }
  return steps.length ? { steps, rest: null } : null;
}

export const quoted = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/**
 * The command the call is rewritten to: shows the saved output, then runs the line's rest (only after the steps succeeded),
 * or ends as they did. It runs in the lock.
 */
export function insideLine({ outputFile, code, rest = null } = {}) {
  if (typeof outputFile !== 'string' || !path.isAbsolute(outputFile)) throw new Error('The saved output has no path.');
  const show = `/bin/cat ${quoted(outputFile)}`;
  if (code !== 0) return `${show}; (exit ${Number.isInteger(code) && code > 0 && code < 256 ? code : 1})`;
  return rest ? `${show} && ${rest}` : show;
}

// ---------- running the steps ----------

const OUTPUT_MAX = 200 * 1024;
const STEP_TIMEOUT = 10 * 60_000;
const BODY_MAX = 1024 * 1024;
const PACKED_MAX = 64 * 1024 * 1024;
// macOS: no link anywhere in the path is followed (fcntl.h; not in node's own list). It is the lock's only system.
const O_NOFOLLOW_ANY = 0x20000000;
const GIT = 'git';
const GH = 'gh';
const FIXED_PATH = '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin';

// What git is told, over any settings file: no hook or helper program, no transport but https and ssh (a remote that is a
// folder would run that repository's hooks), no submodule entered, nothing cleaned up, and what is fetched is kept in packs,
// which the lock can't write.
const GIT_SETTINGS = [
  ['core.hooksPath', '/dev/null'], ['core.fsmonitor', 'false'],
  ['protocol.allow', 'never'], ['protocol.https.allow', 'always'], ['protocol.ssh.allow', 'always'], ['protocol.ext.allow', 'never'], ['protocol.file.allow', 'never'],
  ['fetch.recurseSubmodules', 'false'], ['push.recurseSubmodules', 'no'], ['submodule.recurse', 'false'], ['diff.ignoreSubmodules', 'all'],
  ['gc.auto', '0'], ['maintenance.auto', 'false'], ['fetch.unpackLimit', '1'], ['transfer.unpackLimit', '1'], ['fetch.writeCommitGraph', 'false'],
  ['push.followTags', 'false'], ['push.gpgSign', 'false'], ['core.attributesFile', '/dev/null'],
];

/** The environment Starbase's own git and gh run with: nothing of the caller's but who and where the person is, and their ssh agent. */
export function outsideEnv({ home, base = process.env } = {}) {
  const env = {
    PATH: FIXED_PATH, HOME: home, LANG: 'en_US.UTF-8',
    GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_EDITOR: '/usr/bin/false', GIT_PAGER: 'cat', PAGER: 'cat', SSH_ASKPASS_REQUIRE: 'never',
    GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_PAGER: 'cat', GH_BROWSER: '/usr/bin/false', GH_EDITOR: '/usr/bin/false', BROWSER: '/usr/bin/false', NO_COLOR: '1',
    GIT_CONFIG_COUNT: String(GIT_SETTINGS.length),
  };
  for (const n of ['USER', 'LOGNAME', 'SSH_AUTH_SOCK']) if (typeof base[n] === 'string' && base[n]) env[n] = base[n];
  GIT_SETTINGS.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return env;
}

/**
 * Runs one program, with no shell and nothing to read: { code, stdout, output } (both streams as they came, cut at 200 KB).
 * It is the head of a process group of its own: past the time limit all it started is stopped too (git's helper, ssh), and
 * its end is not waited for longer than a moment.
 */
export function runProgram(file, args, { cwd, env, timeout = STEP_TIMEOUT }) {
  return new Promise((resolve) => {
    const all = [];
    const out = [];
    let size = 0;
    let cut = false;
    const child = spawn(file, args, { cwd, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const keep = (d, list) => { if (size >= OUTPUT_MAX) { cut = true; return; } const part = d.subarray(0, OUTPUT_MAX - size); if (part.length < d.length) cut = true; size += part.length; all.push(part); if (list) list.push(part); };
    child.stdout.on('data', (d) => keep(d, out));
    child.stderr.on('data', (d) => keep(d, null));
    let late = false;
    let waited = null;
    const timer = setTimeout(() => {
      late = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      waited = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); end(124, 'Stopped after 10 minutes.\n'); }, 2000);
    }, timeout);
    const end = (code, more = '') => { clearTimeout(timer); clearTimeout(waited); resolve({ code, stdout: Buffer.concat(out).toString('utf8'), output: `${Buffer.concat(all).toString('utf8')}${cut ? '\n(The output is cut here.)\n' : ''}${more}` }); };
    child.on('error', (err) => end(127, `${file} could not be started (${err.code ?? err.message}).\n`));
    child.on('close', (code) => end(late ? 124 : code ?? 1, late ? 'Stopped after 10 minutes.\n' : ''));
  });
}

class Refused extends Error {}
const refuse = (why) => { throw new Refused(why); };

const REMOTE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const REF = /^(?!.*(?:\.\.|\/\/|\.lock$|\.$|\/$))[A-Za-z0-9][A-Za-z0-9_./-]*$/;
const COMMIT = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ADDRESS = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;
const sameText = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** The flags and the other words of a git command; a flag not on the list is refused. */
function gitWords(args, flags) {
  const named = [];
  const given = [];
  for (const x of args) {
    if (!x.startsWith('-')) named.push(x);
    else if (Object.hasOwn(flags, x)) { if (flags[x]) given.push(flags[x]); } else refuse(`git ${x} is not one of the options Starbase takes there`);
  }
  return { named, given };
}

/**
 * The commit to push: the job's branch, read once from the files themselves. Each must be plain: a branch file that points
 * somewhere else, or a link, is refused, so what is pushed is the commit and where it goes is Starbase's to say.
 */
function branchCommit({ gitDir, gitCommonDir }, branch, { asHead }) {
  const head = lineOf(path.join(gitDir, 'HEAD'));
  if (head === null || !(head === `ref: refs/heads/${branch}` || (!asHead && COMMIT.test(head)))) refuse(`the worktree's HEAD is not on ${branch}`);
  const file = path.join(gitCommonDir, 'refs', 'heads', ...branch.split('/'));
  let loose = true;
  try { fs.lstatSync(file); } catch (err) { if (err?.code !== 'ENOENT') refuse(`${branch} can't be read`); loose = false; }
  if (loose) {
    const line = lineOf(file);
    return line !== null && COMMIT.test(line) ? line : refuse(`${branch} is not a plain branch`);
  }
  const packed = plainText(path.join(gitCommonDir, 'packed-refs'), PACKED_MAX) ?? '';
  const line = packed.split('\n').find((l) => l.slice(41) === `refs/heads/${branch}` && COMMIT.test(l.slice(0, 40)));
  return line ? line.slice(0, 40) : refuse(`there is no branch ${branch} yet`);
}

const inRoot = (p, root) => { const rel = path.relative(root, p); return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };

/** Where copies of a pull request's text go: this person's alone, no link on the way, and nowhere the job can read or write. */
function bodyFolder(bodyDir, { worktree, featureDir, gitCommonDir }, emptyDir) {
  if (typeof bodyDir !== 'string' || !path.isAbsolute(bodyDir)) refuse('Starbase has no folder for a pull request\'s text');
  const stat = fs.lstatSync(bodyDir, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || fs.realpathSync.native(bodyDir) !== bodyDir || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) refuse('Starbase\'s folder for a pull request\'s text is not its own');
  for (const r of [worktree, featureDir, gitCommonDir, path.dirname(emptyDir)].map((x) => fs.realpathSync.native(x))) if (r === bodyDir || inRoot(bodyDir, r)) refuse('Starbase\'s folder for a pull request\'s text is one the job can read');
  return bodyDir;
}

/**
 * A pull request's text, copied from a file of the job's (its worktree or private folder) to one of Starbase's, which is put
 * on `copies` (runOutside removes it). It is opened by its real path with no link followed anywhere on the way, so a folder
 * swapped for a link in between opens nothing; what is looked at and read is what was opened.
 */
function copyBody(value, step, { places, emptyDir, bodyDir, copies }) {
  if (process.platform !== 'darwin') refuse('a pull request\'s text is read from a file on macOS only');
  if (value === '-') refuse('a pull request\'s text can\'t be read from the line');
  if (!step.cwd && !path.isAbsolute(value)) refuse('the folder it runs in is not known');
  const to = bodyFolder(bodyDir, places, emptyDir);
  const at = path.resolve(step.cwd ?? '/', value);
  const roots = [places.worktree, places.featureDir].map((r) => fs.realpathSync.native(r));
  let dir = null;
  try { dir = fs.realpathSync.native(path.dirname(at)); } catch { refuse(`${value} is not there`); }
  const real = path.join(dir, path.basename(at));
  if (!roots.some((r) => inRoot(real, r))) refuse(`${value} is not in the job's worktree or folder`);
  if (real.split(path.sep).some((x) => /^\.git$/i.test(x))) refuse(`${value} is one of git's own files`);
  let fd = null;
  try { fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | O_NOFOLLOW_ANY); } catch { refuse(`${value} is not a plain file`); }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > BODY_MAX) refuse(`${value} is not a plain file of at most 1 MB`);
    const buf = Buffer.alloc(stat.size);
    const n = fs.readSync(fd, buf, 0, stat.size, 0);
    const copy = path.join(to, `body-${crypto.randomBytes(6).toString('hex')}.md`);
    copies.push(copy);
    fs.writeFileSync(copy, buf.subarray(0, n), { flag: 'wx', mode: 0o600 });
    return copy;
  } finally { fs.closeSync(fd); }
}

// The gh commands a job may have run, and their options by gh's own names: "name n" takes a value, "name n!" does not.
const GH_COMMANDS = {
  'pr create': ['title t', 'body b', 'base B', 'head H', 'body-file F', 'repo R', 'draft d!', 'no-maintainer-edit !'],
  'pr view': ['json ', 'jq q', 'repo R', 'comments c!'],
  'pr list': ['state s', 'head H', 'base B', 'limit L', 'json ', 'jq q', 'search S', 'author A', 'label l', 'repo R', 'draft d!'],
  'pr status': ['json ', 'jq q', 'repo R', 'conflict-status c!'],
  'pr checks': ['json ', 'jq q', 'interval i', 'repo R', 'required !', 'watch !', 'fail-fast !'],
  'pr diff': ['color ', 'repo R', 'name-only !', 'patch !'],
  'issue view': ['json ', 'jq q', 'repo R', 'comments c!'],
  'run view': ['job j', 'json ', 'jq q', 'attempt a', 'repo R', 'log !', 'log-failed !', 'exit-status !', 'verbose v!'],
  'run list': ['branch b', 'limit L', 'workflow w', 'status s', 'json ', 'jq q', 'commit c', 'event e', 'user u', 'repo R', 'all a!'],
  'repo view': ['json ', 'jq q', 'branch b'],
  'auth status': [],
  api: ['method X', 'header H', 'raw-field f', 'field F', 'jq q', 'cache ', 'paginate !', 'silent !', 'slurp !', 'include i!'],
};
// Each takes one word of its own at most: a pull request, an issue, a run, a repository, an address.
const ONE_WORD = new Set(['pr view', 'pr checks', 'pr diff', 'issue view', 'run view', 'repo view', 'api']);

/** A gh command's options by their whole names, [[name, value or null]], and its other words; what is not on its list is refused. */
function ghWords(name, args) {
  const byFlag = new Map();
  for (const spec of GH_COMMANDS[name]) {
    const [long, short] = spec.replace('!', '').split(' ');
    const option = { long, value: !spec.endsWith('!') };
    byFlag.set(`--${long}`, option);
    if (short) byFlag.set(`-${short}`, option);
  }
  const options = [];
  const words = [];
  for (let k = 0; k < args.length; k++) {
    const x = args[k];
    if (!x.startsWith('-')) { words.push(x); continue; }
    const eq = x.startsWith('--') ? x.indexOf('=') : -1;
    const option = byFlag.get(eq > 0 ? x.slice(0, eq) : x);
    if (!option) refuse(`gh ${name} ${x} is not one of the options Starbase takes there`);
    if (!option.value) { if (eq > 0) refuse(`${x} takes no value`); options.push([option.long, null]); continue; }
    const value = eq > 0 ? x.slice(eq + 1) : args[++k];
    if (value === undefined) refuse(`${x} has no value`);
    options.push([option.long, value]);
  }
  if (words.length > (ONE_WORD.has(name) ? 1 : 0)) refuse(`gh ${name} has a word too many: ${words.at(-1)}`);
  return { options, words };
}

/** The words gh is started with: every option by its whole name with its value in it, so gh reads them as they were read here. */
function ghArguments(step, { forkOwner, orgRepo, branch, ...body }) {
  const name = step.args[0] === 'api' ? 'api' : step.args.slice(0, 2).join(' ');
  if (!Object.hasOwn(GH_COMMANDS, name)) refuse(`gh ${step.args.slice(0, 2).join(' ')} is not one of the commands Starbase runs for a job`);
  const { options, words } = ghWords(name, step.args.slice(name.split(' ').length));
  const given = (n) => options.filter(([k]) => k === n).map(([, v]) => v);
  const start = [...name.split(' ')];
  // Only the job's own two repositories: the org's and the person's fork of it (final fix wave, item 6).
  const fork = `${forkOwner}/${orgRepo.split('/')[1]}`;
  const ours = (r) => sameText(r, orgRepo) || sameText(r, fork);
  if (name === 'api') return [...start, ...apiArguments({ options, words, given, orgRepo, fork, branch })];
  if (name === 'auth status') return start;
  const repos = given('repo');
  if (repos.some((r) => !REPO.test(r))) refuse('--repo takes owner/name');
  if (repos.some((r) => !ours(r))) refuse(`gh reads only ${orgRepo} and ${fork} for this job`);
  let word = words[0] ?? null;
  if (name === 'repo view') {
    if (word !== null && !REPO.test(word)) refuse('gh repo view takes owner/name');
    if (word !== null && !ours(word)) refuse(`gh reads only ${orgRepo} and ${fork} for this job`);
    return [...start, ...asFlags(options), '--', word ?? orgRepo];
  }
  if (name === 'pr create') {
    if (repos.some((r) => !sameText(r, orgRepo))) refuse(`a pull request of the job's is on ${orgRepo}`);
    if (given('head').some((h) => ![branch, `${forkOwner}:${branch}`].some((x) => sameText(h, x)))) refuse(`a pull request of the job's is from ${forkOwner}:${branch}`);
    for (const n of ['title', 'base']) if (given(n).length !== 1) refuse(`gh pr create needs --${n}`);
    if (given('body').length + given('body-file').length !== 1) refuse('gh pr create needs --body or --body-file');
    if (!REF.test(given('base')[0])) refuse('--base is not a branch');
    if (given('base')[0] !== branch) refuse(`PR #1 goes into the job's own branch on ${orgRepo}, ${branch}`);
    const copied = options.filter(([k]) => k !== 'repo' && k !== 'head').map(([k, v]) => [k, k === 'body-file' ? copyBody(v, step, body) : v]);
    return [...start, ...asFlags([...copied, ['repo', orgRepo], ['head', `${forkOwner}:${branch}`]])];
  }
  if (['pr view', 'pr checks', 'pr diff'].includes(name)) {
    word ??= `${forkOwner}:${branch}`; // gh would ask git which branch this is
    const own = new RegExp(`^https://github\\.com/${orgRepo.replace(/[.]/g, '\\.')}/pull/\\d+$`, 'i');
    if (!/^\d+$/.test(word) && !REF.test(word) && !own.test(word) && !(/^[A-Za-z0-9-]+:/.test(word) && REF.test(word.slice(word.indexOf(':') + 1)))) refuse(`${word} is not a pull request's number or branch`);
  } else if (word !== null && !/^\d+$/.test(word)) refuse(`${word} is not a number`);
  if (name === 'run view' && word === null && !given('job').length) refuse('gh run view needs the run\'s number');
  if (name === 'issue view' && word === null) refuse('gh issue view needs the issue\'s number');
  return [...start, ...asFlags([...options.filter(([k]) => k !== 'repo'), ['repo', repos.at(-1) ?? orgRepo]]), ...(word === null ? [] : ['--', word])];
}
const asFlags = (options) => options.map(([k, v]) => (v === null ? `--${k}` : `--${k}=${v}`));

const API_PATH = /^\/?repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/[A-Za-z0-9_./%:+@-]*)?(?:\?[A-Za-z0-9_=&%+.,:/-]*)?$/;
/** gh api: a read of the job's own two repositories (the org's and the fork), or the workflow's one write (the job's branch made on the org's repository). */
function apiArguments({ options, words, given, orgRepo, fork, branch }) {
  const [address] = words;
  if (words.length !== 1 || !API_PATH.test(address) || address.includes('..')) refuse(`gh api takes one path of ${orgRepo} or ${fork}: repos/…`);
  const of = API_PATH.exec(address)[1];
  if (!sameText(of, orgRepo) && !sameText(of, fork)) refuse(`gh api reads only ${orgRepo} and ${fork} for this job`);
  const methods = given('method').map((m) => m.toUpperCase());
  const fields = [...given('raw-field'), ...given('field')];
  if (methods.length > 1) refuse('gh api has two methods');
  if (fields.some((f) => /=@/.test(f) || f.startsWith('@'))) refuse('gh api may not send a file');
  if (given('header').some((h) => !/^accept:\s*[\w.+/;= -]+$/i.test(h))) refuse('gh api takes an Accept header only');
  const reads = methods[0] === 'GET' || (!methods.length && !fields.length);
  if (!reads) {
    const pairs = Object.fromEntries(fields.map((f) => [f.slice(0, Math.max(0, f.indexOf('='))), f.slice(f.indexOf('=') + 1)]));
    const makes = (methods[0] ?? 'POST') === 'POST' && sameText(address.replace(/^\//, ''), `repos/${orgRepo}/git/refs`) && fields.length === 2
      && pairs.ref === `refs/heads/${branch}` && COMMIT.test(pairs.sha ?? '');
    if (!makes) refuse(`gh api only reads, or makes the job's branch ${branch} on ${orgRepo}`);
    return [...asFlags([['method', 'POST'], ['raw-field', `ref=${pairs.ref}`], ['raw-field', `sha=${pairs.sha}`], ...options.filter(([k]) => ['jq', 'silent', 'include'].includes(k))]), '--', address];
  }
  return [...asFlags([['method', 'GET'], ...options.filter(([k]) => k !== 'method')]), '--', address];
}

/**
 * Runs a line's steps in order, each only after the one before ended well, and gives { code, output } (refused: why, when
 * Starbase would not run one: then none was run).
 *   steps       parseOutside's
 *   places      { worktree, featureDir, gitDir, gitCommonDir, home }: the job's, from Starbase's own records
 *   forkRemote, forkOwner, orgRepo, branch   where the job pushes, whose fork it is, the org's repository, the job's branch
 *   emptyDir    an empty folder of Starbase's own that the job can't write
 *   bodyDir     a folder of Starbase's own (mode 700) that the job can't read, so not in its temp folder: a pull request's
 *               text is copied there, and removed when its step has ended
 *   exec        (file, args, { cwd, env, timeout }) -> { code, stdout, output }; the tests hand in one
 */
/**
 * gate (a locked job's, Never past red): gate({ kind: 'push', commit }) before a push and gate({ kind: 'pr' }) before gh pr create
 * resolve null to go on or the reason it is refused; gate({ kind: 'pushed', commit }) after a push went. A gate that throws refuses.
 */
export async function runOutside({ steps, places, exec = runProgram, forkRemote, forkOwner, orgRepo, branch, emptyDir, bodyDir, gate = null }) {
  const copied = [];
  const remove = (files) => { for (const f of files) { try { fs.rmSync(f, { force: true }); } catch { /* still in a folder of Starbase's alone */ } } };
  try {
    for (const k of ['worktree', 'featureDir', 'gitDir', 'gitCommonDir', 'home']) if (typeof places?.[k] !== 'string' || !path.isAbsolute(places[k]) || !fs.lstatSync(places[k]).isDirectory()) refuse('the job\'s folders are not known');
    if (!REMOTE.test(String(forkRemote ?? '')) || !/^[A-Za-z0-9-]+$/.test(String(forkOwner ?? '')) || !REPO.test(String(orgRepo ?? '')) || !REF.test(String(branch ?? ''))) refuse('the job\'s remotes and branch are not known');
    if (typeof emptyDir !== 'string' || !path.isAbsolute(emptyDir) || !fs.lstatSync(emptyDir).isDirectory() || fs.readdirSync(emptyDir).length) refuse('Starbase\'s empty folder is not empty');
    for (const r of [places.worktree, places.featureDir]) if (inRoot(fs.realpathSync.native(emptyDir), fs.realpathSync.native(r))) refuse('Starbase\'s empty folder is the job\'s');
    if (!Array.isArray(steps) || !steps.length) refuse('there is nothing to run');
    const gated = async (what) => {
      if (!gate) return;
      let no;
      try { no = await gate(what); } catch { refuse('the checks before it could not be looked at'); }
      if (no) refuse(String(no));
    };
    const env = outsideEnv({ home: places.home });
    // git works on the repository itself: no index, no HEAD, no folder of the job's. gh is told everything, and starts no git.
    const gitEnv = { ...env, GIT_DIR: places.gitCommonDir, GIT_WORK_TREE: emptyDir, GIT_INDEX_FILE: path.join(path.dirname(emptyDir), 'no-index') };
    const ghEnv = { ...env, GIT_CEILING_DIRECTORIES: path.dirname(emptyDir) };
    const git = (args) => exec(GIT, args, { cwd: emptyDir, env: gitEnv, timeout: STEP_TIMEOUT });
    const answer = async (args, why) => { const r = await git(args); return r.code === 0 ? r.stdout : refuse(why); };
    const known = async (name, { push }) => {
      if (!name || !REMOTE.test(name)) refuse('name the remote, not an address');
      if (!(await answer(['remote'], 'the repository\'s remotes can\'t be read')).split('\n').includes(name)) refuse(`the repository has no remote ${name}`);
      const list = (await answer(['remote', 'get-url', ...(push ? ['--push'] : []), '--all', name], `${name}'s address can't be read`)).split('\n').filter(Boolean);
      const owners = list.map((u) => ADDRESS.exec(u)?.[1] ?? null);
      if (!owners.length || owners.includes(null)) refuse(`${name} is not on github.com`);
      return owners;
    };
    // Every step is made ready before the first is run: a line is run whole or not at all.
    const ready = [];
    for (const step of steps) {
      if (step.program === 'gh') {
        const copies = [];
        copied.push(copies);
        const args = ghArguments(step, { places, forkOwner, orgRepo, branch, emptyDir, bodyDir, copies });
        if (args[0] === 'pr' && args[1] === 'create') await gated({ kind: 'pr' });
        ready.push({ file: GH, args, env: ghEnv, copies });
        continue;
      }
      const [sub, ...args] = step.program === 'git' ? step.args : [];
      if (sub === 'fetch') {
        const { named: [remote, ...refs], given } = gitWords(args, { '--prune': '--prune', '-p': '--prune', '--no-tags': '--no-tags', '-n': '--no-tags', '-q': '--quiet', '--quiet': '--quiet', '--no-recurse-submodules': null });
        await known(remote, { push: false });
        if (!refs.every((r) => REF.test(r))) refuse('a fetch takes plain branch names');
        ready.push({ file: GIT, args: ['fetch', '--no-write-fetch-head', '--no-recurse-submodules', '--no-auto-maintenance', ...given, '--', remote, ...refs], env: gitEnv });
      } else if (sub === 'ls-remote') {
        const { named: [remote, ...refs], given } = gitWords(args, { '--heads': '--heads', '--branches': '--heads', '--tags': '--tags', '-t': '--tags', '--refs': '--refs', '-q': '--quiet', '--quiet': '--quiet', '--exit-code': '--exit-code', '--symref': '--symref' });
        await known(remote, { push: false });
        if (!refs.every((r) => /^[A-Za-z0-9*][A-Za-z0-9_./*-]*$/.test(r))) refuse('git ls-remote takes plain branch names');
        ready.push({ file: GIT, args: ['ls-remote', ...given, '--', remote, ...refs], env: gitEnv });
      } else if (sub === 'push') {
        const { named: [remote, ...refs], given } = gitWords(args, { '-u': null, '--set-upstream': null, '-q': '--quiet', '--quiet': '--quiet', '-n': '--dry-run', '--dry-run': '--dry-run', '--no-verify': null, '--no-recurse-submodules': null });
        if (remote !== forkRemote) refuse(`a job pushes to ${forkRemote}, the fork, and names it`);
        if ((await known(remote, { push: true })).some((o) => !sameText(o, forkOwner))) refuse(`${remote} is not ${forkOwner}'s fork`);
        const own = [branch, 'HEAD', `refs/heads/${branch}`];
        if (refs.length > 1) refuse('a job pushes one branch');
        const [from = 'HEAD', to = branch, more] = (refs[0] ?? 'HEAD').split(':');
        if (more !== undefined || !own.includes(from) || ![branch, `refs/heads/${branch}`].includes(to)) refuse(`a job pushes its own branch, ${branch}`);
        const commit = branchCommit(places, branch, { asHead: from === 'HEAD' });
        if ((await answer(['cat-file', '-t', commit], `${branch}'s commit can't be read`)).trim() !== 'commit') refuse(`${branch} is not at a commit`);
        await gated({ kind: 'push', commit });
        ready.push({ after: { kind: 'pushed', commit }, file: GIT, args: ['push', '--no-recurse-submodules', '--no-follow-tags', ...given, '--', remote, `${commit}:refs/heads/${branch}`], env: gitEnv });
      } else refuse('only git fetch, git push, git ls-remote and gh are run for a job');
    }
    let output = '';
    for (const r of ready) {
      const done = await exec(r.file, r.args, { cwd: emptyDir, env: r.env, timeout: STEP_TIMEOUT });
      remove(r.copies ?? []);
      output += done.output;
      if (output.length > OUTPUT_MAX) output = `${output.slice(0, OUTPUT_MAX)}\n(The output is cut here.)\n`;
      if (done.code !== 0) return { code: Number.isInteger(done.code) ? done.code : 1, output };
      if (r.after && gate) { try { await gate(r.after); } catch { /* it went: what is kept of it is only for the next look */ } }
    }
    return { code: 0, output };
  } catch (err) {
    // Anything that goes wrong here is a step not run: nothing is assumed to have worked.
    const why = err instanceof Refused ? err.message : 'something in the job\'s folders could not be read';
    return { code: 2, refused: why, output: `Starbase did not run this: ${why}.\n` };
  } finally { remove(copied.flat()); }
}
