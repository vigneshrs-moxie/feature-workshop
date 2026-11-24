// What failed in a command's output, by name, for the checks Starbase runs before PR #1 (runner/auto-checks.js). The names are
// what a Carry on tells the Foreman and what is compared with the branch's starting commit, so a name holds nothing that moves
// when a file above it changes: no line number, no time. The output is the job's own code's words: names are cut, kept plain
// and few, and nothing here decides whether the command failed (its exit code does).
//
//   vitest, jest   a FAIL line: the file, and the test's path when there is one ("a.test.ts > adds > twice")
//   tsc            file(line,col): error TS1234 (or its --pretty form) as "file TS1234"
//   eslint         the stylish report's file and each error's rule as "file rule" (warnings are not errors)
//   next build     "Failed to compile", "Type error", a module not found, a prerender error, as "file: what"
//
// None found: [command], so a red command always has a name.

const NAME_MAX = 200;
const MAX_NAMES = 500;

/** The output without colours and other control characters, and with plain line ends. */
// eslint-disable-next-line no-control-regex
const plain = (text) => String(text ?? '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
/** One name: on one line, no doubled spaces, cut. */
const oneName = (s) => { const n = s.replace(/\s+/g, ' ').trim(); return n.length > NAME_MAX ? `${n.slice(0, NAME_MAX - 1)}…` : n; };
/** A path as the report shows it: without a leading ./ and without the checkout's own folder, which differs at the base. */
const file = (p, root) => { const at = p.trim(); return (root && at.startsWith(`${root}/`) ? at.slice(root.length + 1) : at).replace(/^\.\//, ''); };

const TS = /^(\S.*?)(?:\(\d+,\d+\)|:\d+:\d+)(?:: | - )error (TS\d+)\b/;
const FAIL = /^(?:[ \t]*(?:❯|×)?[ \t]*)FAIL[ \t]+(\S.*)$/;
const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|mdx?|json)$/;
const ESLINT_ROW = /^[ \t]+\d+:\d+[ \t]+(error|warning)[ \t]+(.*)$/;
const NEXT_AT = /^\.?\/?(\S+\.(?:[cm]?[jt]sx?|css|scss|mdx?))(?::\d+:\d+)?$/;
const NEXT_WHAT = /^(Type error|Module not found|Syntax error|SyntaxError|ReferenceError|TypeError|Parsing ecmascript source code failed|Error)\b:?[ \t]*(.*)$/;

/** The FAIL lines' names: the file and the test's path, without the project's name in front, the suite's and the time. */
function failName(rest, root) {
  const words = rest.replace(/^\|?[\w@./-]+\|[ \t]+/, '').replace(/[ \t]+\[[^\]]*\]$/, '').replace(/[ \t]+\(?\d+(?:\.\d+)? ?m?s\)?$/, '');
  return file(words, root);
}

/** What failed, by name, each once, in the order it came; never empty. root: the folder the command ran in, left off the paths. */
export function failuresOf(command, output, { root = null } = {}) {
  const found = new Set();
  const add = (name) => { const n = oneName(name); if (n && found.size < MAX_NAMES) found.add(n); };
  let lint = null; // the file the eslint rows below belong to
  let at = null; // the file a next build error below it belongs to
  for (const line of plain(output).split('\n')) {
    const ts = TS.exec(line);
    if (ts) { add(`${file(ts[1], root)} ${ts[2]}`); continue; }
    const fail = FAIL.exec(line);
    if (fail) { add(failName(fail[1], root)); continue; }
    const row = ESLINT_ROW.exec(line);
    if (row && lint) {
      const rule = /[ \t]{2,}(\S+)$/.exec(row[2])?.[1] ?? (/parsing error/i.test(row[2]) ? 'parsing error' : row[2]);
      if (row[1] === 'error') add(`${lint} ${rule}`);
      continue;
    }
    if (/^\S/.test(line) && CODE_FILE.test(line.trim()) && !/\s{2,}/.test(line)) lint = file(line, root);
    const where = NEXT_AT.exec(line.trim());
    if (where) { at = file(where[1], root); continue; }
    const pre = /^Error occurred prerendering page "([^"]+)"/.exec(line.trim());
    if (pre) { add(`next build: prerendering ${pre[1]}`); at = null; continue; }
    const what = at ? NEXT_WHAT.exec(line.trim()) : null;
    if (what) { add(`${at}: ${what[1]}${what[2] ? ` ${what[2]}` : ''}`); at = null; continue; }
    if (!line.trim()) continue;
    if (at && /^\S/.test(line) && !NEXT_WHAT.test(line)) at = null;
  }
  return found.size ? [...found] : [oneName(String(command))];
}
