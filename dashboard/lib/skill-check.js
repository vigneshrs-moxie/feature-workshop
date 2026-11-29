// Is the installed /feature skill new enough to know levels? The dashboard writes `level` (L0–L3)
// and gate-card chip lines into a job's options and replies; a skill from before levels doesn't know
// them (it reads `flow`, so L0 runs like L1, and it ignores chip lines it doesn't recognise).
//
// Also whether the skills know the locked workspace (hands-off Auto, final fix wave item 8): rule 8 of job-options.md's Auto
// section, the one that says what to do when options.json says "locked": true. A new Auto job is locked only when it is there
// (runner/index.js locksNewJobs); older skills would make their own worktree and run into refusal after refusal.
//
// Also whether the bug-fix conductor is installed (<skills dir>/bugfix/SKILL.md): a Bug fix job then
// starts with /bugfix instead of /feature (runner/index.js).
//
// Reads <skills dir>/feature/job-options.md, READ ONLY, and looks for its Levels table: a
// "## Levels" heading and a table whose header starts "| Level |". The skills dir is the
// dashboard's SKILLS_DIR (STARBASE_SKILLS_DIR overrides ~/.claude/skills, so tests never read the
// real one). The answer is kept until the file's modification time or size changes, so asking on
// every /api/meta costs one stat.

import fsp from 'node:fs/promises';
import path from 'node:path';

/** Whether a job-options.md's text has the Levels table. */
export function hasLevelsTable(text) {
  return /^#{2,3}\s+Levels\b/m.test(text) && /^\|\s*Level\s*\|/m.test(text);
}

/** Whether a job-options.md's Auto section has the locked workspace's rule: a numbered rule that names "locked": true. */
export function hasLockRule(text) {
  const start = /^#{2}\s+Auto\b.*$/m.exec(String(text ?? ''));
  if (!start) return false;
  const rest = String(text).slice(start.index + start[0].length);
  const end = rest.search(/^#{2}\s/m);
  return /^\s*\d+\.\s.*"locked": true/m.test(end < 0 ? rest : rest.slice(0, end));
}

/**
 * A checker for one skills folder. check() resolves to
 *   { installed, levels, locked, bugfix, path }:
 *   installed: job-options.md is there and readable as a plain file (or a link to one, as install.sh makes);
 *   levels: it has the Levels table (false when it isn't installed);
 *   locked: its Auto section has the locked workspace's rule (hasLockRule; false when it isn't installed);
 *   bugfix: <skills dir>/bugfix/SKILL.md is there (the /bugfix conductor);
 *   path: the file it reads.
 */
export function skillChecker(skillsDir) {
  const file = path.join(skillsDir, 'feature', 'job-options.md');
  const bugfixFile = path.join(skillsDir, 'bugfix', 'SKILL.md');
  let cache = null; // { key, result }
  return {
    path: file,
    async check() {
      let st;
      try { st = await fsp.stat(file); } catch { st = null; }
      let bugfix = false;
      try { bugfix = (await fsp.stat(bugfixFile)).isFile(); } catch { bugfix = false; }
      if (!st || !st.isFile()) {
        cache = null;
        return { installed: false, levels: false, locked: false, bugfix, path: file };
      }
      const key = `${st.mtimeMs}:${st.size}:${bugfix}`;
      if (cache?.key === key) return cache.result;
      let result;
      try {
        const text = await fsp.readFile(file, 'utf8');
        result = { installed: true, levels: hasLevelsTable(text), locked: hasLockRule(text), bugfix, path: file };
      } catch {
        result = { installed: false, levels: false, locked: false, bugfix, path: file };
      }
      cache = { key, result };
      return result;
    },
  };
}
