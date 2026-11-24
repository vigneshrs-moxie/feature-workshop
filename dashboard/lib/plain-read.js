// Reading a file that a locked job can write (its worktree, its private folder, its worktree's record): the opening and the
// reading never wait, whatever it is. A file swapped for a pipe would hold up the one event loop, or one of its few threads, for
// good. What is looked at is what was opened.

import fs from 'node:fs';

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
