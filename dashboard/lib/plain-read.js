// Reading a file that a locked job can write (its worktree, its private folder, its worktree's record): the opening and the
// reading never wait, whatever it is. A file swapped for a pipe would hold up the one event loop, or one of its few threads, for
// good. What is looked at is what was opened.
//
// Writing under such a folder: every folder on the way is a plain one of its own (ownDir), so a folder a locked job swapped for
// a link (review/rounds pointing at ~/.claude/commands) is never written through; the file itself is then saved whole
// (atomic-write.js), whose rename replaces a link of that name rather than following it.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/** The same, without holding the event loop: for what the pages read. */
export async function readPlainSoon(file, max = 1024 * 1024) {
  const fh = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size > max) throw Object.assign(new Error('not a plain file of a size that can be read'), { code: 'ENOTPLAIN' });
    const buf = Buffer.alloc(stat.size);
    let n = 0;
    while (n < buf.length) { const { bytesRead } = await fh.read(buf, n, buf.length - n, n); if (!bytesRead) break; n += bytesRead; }
    return buf.toString('utf8', 0, n);
  } finally { await fh.close(); }
}

/** The text of a plain file of at most max bytes; throws (with the system's code when there is one) for anything else. */
export function readPlain(file, max = 16 * 1024 * 1024) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > max) throw Object.assign(new Error('not a plain file of a size that can be read'), { code: 'ENOTPLAIN' });
    const buf = Buffer.alloc(stat.size + 1);
    let n = 0;
    for (let got = -1; got !== 0 && n < buf.length; n += got) got = fs.readSync(fd, buf, n, buf.length - n, null);
    return buf.toString('utf8', 0, Math.min(n, stat.size));
  } finally { fs.closeSync(fd); }
}

/** macOS's open flag: no link anywhere in the path is followed. */
const O_NOFOLLOW_ANY = 0x20000000;

/**
 * A file in a folder a locked job can write (its worktree, its private folder), read or written by Starbase: opened by its
 * real folder's path, with no link anywhere followed, never waiting, and only a plain file with one name counts. Without a
 * text: its text, or null when there is none. With one: writes it (mode stays the file's, a new one gets `mode`). Throws for
 * anything else, and on any system but macOS.
 */
export function inPlace(root, file, text = null, { max = 16 * 1024 * 1024, mode = 0o644 } = {}) {
  const no = () => { throw Object.assign(new Error(`${path.basename(file)} isn’t a plain file in a plain folder, so it was left alone.`), { plain: true }); };
  if (process.platform !== 'darwin') no();
  let dir;
  try { dir = fs.realpathSync.native(path.dirname(file)); } catch (err) { if (text === null && err?.code === 'ENOENT') return null; no(); }
  const top = fs.realpathSync.native(root);
  if (dir !== top && !dir.startsWith(`${top}${path.sep}`)) no();
  const flags = (text === null ? fs.constants.O_RDONLY : fs.constants.O_RDWR | fs.constants.O_CREAT) | fs.constants.O_NONBLOCK | O_NOFOLLOW_ANY;
  let fd = null;
  try { fd = fs.openSync(path.join(dir, path.basename(file)), flags, mode); } catch (err) { return text === null && err?.code === 'ENOENT' ? null : no(); }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) no();
    if (text === null) return fs.readFileSync(fd, 'utf8');
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, String(text), 0, 'utf8');
    return text;
  } finally { fs.closeSync(fd); }
}

/**
 * The folder root/…parts, made where it is missing, every step below root a plain folder (lstat: a link is not one, and none is
 * made through one). Its path; throws, with plain: true, for anything else. root itself is the caller's own folder (made when missing).
 */
export async function ownDir(root, ...parts) {
  const no = (dir) => { throw Object.assign(new Error(`${dir} isn’t a plain folder, so nothing was written.`), { plain: true }); };
  let dir = path.resolve(root);
  const top = await fsp.stat(dir).catch((err) => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!top) await fsp.mkdir(dir, { recursive: true }); // root is the caller's own, trusted as it is named
  else if (!top.isDirectory()) no(dir);
  for (const p of parts.flatMap((x) => String(x).split(/[\\/]/)).filter(Boolean)) {
    if (p === '.' || p === '..') no(path.join(dir, p));
    dir = path.join(dir, p);
    let st = await fsp.lstat(dir).catch((err) => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
    if (!st) {
      await fsp.mkdir(dir, { mode: 0o700 }).catch((err) => { if (err?.code !== 'EEXIST') throw err; });
      st = await fsp.lstat(dir);
    }
    if (!st.isDirectory()) no(dir);
  }
  return dir;
}
