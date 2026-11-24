// Test only: the macOS sandbox profile Claude Code makes from a `sandbox` option, for the tests that run real git
// inside the lock with no model. It follows the code in Claude Code 2.1.296 (the claude binary of claude-agent-sdk
// 0.3.296, read on Nov 24), the parts that decide file access:
//   - everything is denied but what is listed; allowWrite, then denyWrite, so a denied place wins over an allowed one;
//   - a path with * ? [ ] is a glob: it becomes a regular expression, and a denied one also covers what is below it;
//   - a denied path, and every folder above it, cannot be removed, renamed or made ("pins"): that is why a folder
//     above a denied path must exist before the session;
//   - reads are open but for denyRead, with allowRead opened again inside it;
//   - what Claude Code adds on its own. The one that matters most: a session whose folder is a git worktree may write
//     the repository's WHOLE .git folder (but its hooks, config, commondir and alternates). The lists must hold against it.
// No network line is made, so every connection is refused.

import fs from 'node:fs';
import path from 'node:path';

const isGlob = (p) => /[*?[\]]/.test(p);
const quote = (s) => JSON.stringify(s);
const above = (p) => { const out = []; for (let d = path.dirname(p); d !== '/' && d !== '.'; d = path.dirname(d)) out.push(d); return out; };

/** Claude Code's path reading: a real path when the path's links stay inside its own spelling (or are /private's), else as written. */
function placed(p) {
  const base = isGlob(p) ? (() => { const s = p.split(/[*?[\]]/)[0]; return s.endsWith('/') ? s.slice(0, -1) : path.dirname(s); })() : p;
  if (base === '' || base === '/') return p;
  let real;
  try { real = fs.realpathSync(base); } catch { return p; }
  const own = real === base || real === `/private${base}` || real.startsWith(`${base}/`);
  return own ? real + p.slice(base.length) : p;
}
const exact = (g) => `^${g.replace(/[.^$+{}()|\\]/g, '\\$&').replace(/\[([^\]]*?)$/g, '\\[$1').replace(/\*\*\//g, '__GLOBSTAR_SLASH__').replace(/\*\*/g, '__GLOBSTAR__').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/__GLOBSTAR_SLASH__/g, '(.*/)?').replace(/__GLOBSTAR__/g, '.*')}$`;
const andBelow = (g) => `${exact(g).slice(0, -1)}(/.*)?$`;
const entry = (p) => ({ glob: isGlob(p), path: placed(p.replace(/\/\*\*$/, '') || '/') });
const allowed = (e) => (e.glob ? `(regex ${quote(exact(e.path))})` : `(subpath ${quote(e.path)})`);
const denied = (e) => (e.glob ? `(regex ${quote(andBelow(e.path))})` : `(subpath ${quote(e.path)})`);
const baseOf = (e) => { if (!e.glob) return e.path; const s = e.path.split(/[*?[\]]/)[0]; return !s || s === '/' ? '/' : s.endsWith('/') ? s.slice(0, -1) : path.dirname(s); };
const rule = (verb, ops, lines) => (lines.length ? [`(${verb} ${ops}`, ...[...new Set(lines)].map((l) => `  ${l}`), ')'] : []);
const pins = (list) => list.flatMap((e) => [denied(e), ...(e.glob ? [`(literal ${quote(baseOf(e))})`] : []), ...above(baseOf(e)).map((d) => `(literal ${quote(d)})`)]);

/**
 * Where Claude Code keeps what locked commands write, from the session's environment: claude-<uid> in CLAUDE_CODE_TMPDIR
 * when that path is at most 44 bytes, else its shared one. It is also the commands' TMPDIR.
 */
export function claudeTemp(env) {
  const at = path.join(env.CLAUDE_CODE_TMPDIR || '/tmp', `claude-${process.getuid()}`);
  return Buffer.byteLength(at) <= 44 ? at : path.join('/private/tmp', `claude-${process.getuid()}`);
}

/** What Claude Code adds for a session in `cwd`: places it may write, and places it may not. Two in the home folder it leaves out when they can't be read. */
function ownAdditions(cwd, { home, tmp, closed }) {
  const write = [cwd, tmp, '/dev/stdout', '/dev/stderr', '/dev/null', '/dev/tty', '/dev/dtracehelper', '/dev/autofs_nowait', '/tmp/claude', '/private/tmp/claude', ...[path.join(home, '.npm', '_logs'), path.join(home, '.claude', 'debug')].filter((p) => !closed(p))].filter(Boolean);
  const never = [];
  for (const n of ['.gitconfig', '.gitmodules', '.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.profile', '.ripgreprc', '.mcp.json']) never.push(path.join(cwd, n), `${cwd}/**/${n}`);
  for (const n of ['.vscode', '.idea', '.claude/commands', '.claude/agents']) never.push(path.join(cwd, n), `${cwd}/**/${n}`);
  never.push(path.join(cwd, '.git/hooks'), `${cwd}/**/.git/hooks`, path.join(cwd, '.git/config'), `${cwd}/**/.git/config`);
  for (const n of ['HEAD', 'objects', 'refs', '.git']) never.push(path.join(cwd, n));
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(cwd, '.git'), 'utf8'));
    const record = path.resolve(cwd, m[1].trim());
    const common = path.dirname(path.dirname(record));
    if (path.basename(path.dirname(record)) === 'worktrees' && common.endsWith('.git')) {
      write.push(common);
      for (const n of ['hooks', 'config', 'config.lock', 'config.worktree', 'config.worktree.lock', 'commondir', 'objects/info/alternates', 'objects/info/http-alternates']) never.push(path.join(common, n));
      for (const id of fs.readdirSync(path.join(common, 'worktrees'))) for (const n of ['config.worktree', 'config.worktree.lock', 'commondir']) never.push(path.join(common, 'worktrees', id, n));
    }
  } catch { /* not a worktree */ }
  return { write, never };
}

/**
 * The profile's text for a `sandbox` option, as Claude Code makes it for a session in cwd.
 * additions: false leaves out what Claude Code adds on its own (the option's lists alone).
 */
export function lockProfile(sandbox, { cwd, home, tmp = null, additions = true }) {
  const under = (list, p) => (list ?? []).some((d) => !isGlob(d) && (p === placed(d) || p.startsWith(`${placed(d)}/`)));
  const closed = (p) => under(sandbox.filesystem.denyRead, placed(p)) && !under(sandbox.filesystem.allowRead, placed(p));
  const own = additions ? ownAdditions(cwd, { home, tmp, closed }) : { write: ['/dev/null', '/dev/tty', '/dev/dtracehelper'], never: [] };
  const fsList = sandbox.filesystem;
  const write = [...own.write, ...fsList.allowWrite].map(entry);
  const never = [...fsList.denyWrite, ...own.never].map(entry);
  const noRead = [...fsList.denyRead, ...(sandbox.credentials?.files ?? []).filter((f) => f.mode === 'deny').map((f) => f.path)].map(entry);
  const reopened = (fsList.allowRead ?? []).map(entry);
  const inside = (p, dir) => p !== dir && p.startsWith(`${dir}/`);
  const again = noRead.filter((e) => (e.glob ? true : reopened.some((a) => !a.glob && inside(e.path, a.path))));
  const inWrite = noRead.filter((e) => (e.glob ? write.some((w) => !w.glob && (baseOf(e) === w.path || inside(baseOf(e), w.path) || inside(w.path, baseOf(e)))) : write.some((w) => !w.glob && inside(e.path, w.path))));
  return [
    '(version 1)', '(deny default)',
    '(allow process-exec)', '(allow process-fork)', '(allow process-info* (target same-sandbox))', '(allow signal (target same-sandbox))', '(allow mach-priv-task-port (target same-sandbox))',
    '(allow user-preference-read)', '(allow ipc-posix-shm)', '(allow ipc-posix-sem)',
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.opendirectoryd.membership") (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center") (global-name "com.apple.bsd.dirhelper") (global-name "com.apple.securityd.xpc") (global-name "com.apple.SecurityServer"))',
    '(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name-prefix "kern.os") (sysctl-name-prefix "kern.proc.all") (sysctl-name-prefix "kern.proc.pid.") (sysctl-name "kern.argmax") (sysctl-name "kern.hostname") (sysctl-name "kern.ngroups") (sysctl-name "kern.maxfilesperproc") (sysctl-name "kern.version") (sysctl-name "kern.usrstack64") (sysctl-name "vm.loadavg") (sysctl-name-prefix "machdep.cpu."))',
    '(allow file-ioctl (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/dtracehelper") (literal "/dev/tty"))',
    '(allow file-ioctl file-read-data file-write-data (require-all (literal "/dev/null") (vnode-type CHARACTER-DEVICE)))',
    '; reads', '(allow file-read*)',
    ...rule('deny', 'file-read*', noRead.map(denied)),
    ...rule('allow', 'file-read*', reopened.map(allowed)),
    ...rule('deny', 'file-read*', again.map(denied)),
    ...(noRead.length ? ['(allow file-read-metadata (vnode-type DIRECTORY))'] : []),
    ...rule('deny', 'file-write-unlink file-write-create', pins(noRead)),
    ...rule('allow', 'file-write-unlink file-write-create', write.map(allowed)),
    '; writes',
    ...rule('allow', 'file-write*', write.map(allowed)),
    ...rule('deny', 'file-write*', never.map(denied)),
    ...rule('deny', 'file-write-unlink file-write-create', pins(never)),
    ...rule('deny', 'file-write-unlink', inWrite.flatMap((e) => [denied(e), ...above(baseOf(e)).filter((d) => write.some((w) => !w.glob && (d === w.path || inside(d, w.path)))).map((d) => `(literal ${quote(d)})`)])),
  ].join('\n');
}
