// A job's lane: the way its work goes to main (Orbit's release process, decided Nov 2026).
//
//   release  the usual way: fork branch → same-named org branch (PR #1) → staging (PR #2) → the Monday
//            release PR takes staging to main. Every feature, and every bug that is not urgent.
//   hotfix   a production bug of severity critical or high: hotfix/<name> from moxie/main → the
//            same-named org hotfix/ branch (PR #1) → main (PR #2, with the hotfix template). Tested on
//            your computer, then on the org branch's Vercel preview, before PR #2 opens. A bot brings
//            main back into staging afterwards. A bug that exists only on staging is never a hotfix.
//
// The lane is decided once, when the job starts, before its branch is named (the branch's first word
// is the lane's: hotfix/… or fix/…). The choice (options.json `lane`) is 'auto' (from the ticket's
// severity), 'release' or 'hotfix'. The skills (/bugfix, orbit-ship) carry the detail; this only says
// which lane and why, in plain words.

export const LANES = ['release', 'hotfix'];
export const LANE_CHOICES = ['auto', 'release', 'hotfix'];
/** The severities that put a bug in the hotfix lane by themselves. */
export const HOTFIX_SEVERITIES = ['critical', 'high'];
/** Orbit's severities (lib/ticket-file.js KNOWN); any other value reads as not known. */
export const SEVERITIES = ['critical', 'high', 'medium', 'low'];

/** A choice as one of LANE_CHOICES, else 'auto'. */
export const laneChoiceOf = (v) => (LANE_CHOICES.includes(v) ? v : 'auto');

/**
 * The lane for a job: { lane, by, why }. by: 'you' (the start asked for one), 'severity' (the ticket's
 * severity decided) or 'default' (nothing to go on). A feature job is never a hotfix.
 *   kind      'feature' | 'bug'
 *   severity  the ticket's severity (critical, high, medium, low); anything else is not known
 *   choice    'auto' | 'release' | 'hotfix' (anything else reads as auto)
 */
export function laneFor({ kind = 'feature', severity = null, choice = 'auto' } = {}) {
  const c = laneChoiceOf(choice);
  const bug = kind === 'bug';
  if (c === 'hotfix') {
    return bug
      ? { lane: 'hotfix', by: 'you', why: 'you chose the hotfix lane' }
      : { lane: 'release', by: 'you', why: 'a feature never goes in the hotfix lane, only a bug' };
  }
  if (c === 'release') return { lane: 'release', by: 'you', why: 'you chose the release lane' };
  if (!bug) return { lane: 'release', by: 'default', why: 'a feature goes in the release lane' };
  if (HOTFIX_SEVERITIES.includes(severity)) return { lane: 'hotfix', by: 'severity', why: `ticket severity is ${severity}` };
  if (SEVERITIES.includes(severity)) return { lane: 'release', by: 'severity', why: `ticket severity is ${severity}` };
  return { lane: 'release', by: 'default', why: 'the ticket’s severity is not known' };
}

/** A decided lane as options.json keeps it ({ lane, by, why }), or null when it isn't one. */
export function laneDecidedOf(v) {
  if (!v || typeof v !== 'object' || !LANES.includes(v.lane)) return null;
  const by = ['you', 'severity', 'default'].includes(v.by) ? v.by : 'default';
  const why = typeof v.why === 'string' ? v.why.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  return { lane: v.lane, by, why };
}

/** The one line the Foreman reads (the first message, and every stage through describeOptions). */
export function laneLine(decision, branch = null) {
  const d = laneDecidedOf(decision);
  if (!d) return null;
  if (d.lane === 'hotfix') {
    return `Lane: hotfix (${d.why}). ${branch ? `Branch ${branch}, ` : 'The branch is hotfix/…, '}from moxie/main. Test it on your computer, then on the org branch's Vercel preview; PR #2 goes into main with the hotfix template, never into staging. If the bug exists only on staging it is not a hotfix: stop and ask.`;
  }
  return `Lane: release${d.by === 'default' ? '' : ` (${d.why})`}. PR #2 goes into staging; the Monday release takes it to main.`;
}

/**
 * What a job card and the job page show of the lane: { why } for a job in the hotfix lane (a "Hotfix" chip whose title
 * says why), else null (the release lane shows nothing). From options.json's lane_decided; a job started before the lane
 * existed, or from a terminal, is in the hotfix lane only when its branch is a hotfix/ one.
 */
export function hotfixView(options, branch = null) {
  const d = laneDecidedOf(options?.lane_decided);
  if (d) return d.lane === 'hotfix' ? { why: d.why || 'the hotfix lane' } : null;
  return /^hotfix\//.test(typeof branch === 'string' ? branch : '') ? { why: 'its branch is a hotfix/ branch' } : null;
}
