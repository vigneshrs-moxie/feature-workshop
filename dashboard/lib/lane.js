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

/** Who decided a lane: you, the ticket's severity, nothing to go on (default), no ticket, or kept from before a restart. */
export const LANE_BY = ['you', 'severity', 'default', 'no-ticket', 'kept'];
const NO_TICKET_WHY = 'the hotfix lane needs an Orbit ticket';

/**
 * The lane for a job: { lane, by, why }. by: 'you' (the start asked for one), 'severity' (the ticket's
 * severity decided), 'no-ticket' (a job with no Orbit ticket is never a hotfix) or 'default' (nothing to
 * go on). A feature job is never a hotfix, and neither is a job with no ticket.
 *   kind      'feature' | 'bug'
 *   severity  the ticket's severity (critical, high, medium, low); anything else is not known
 *   choice    'auto' | 'release' | 'hotfix' (anything else reads as auto)
 *   ticket    false for a job started with no Orbit ticket
 */
export function laneFor({ kind = 'feature', severity = null, choice = 'auto', ticket = true } = {}) {
  const c = laneChoiceOf(choice);
  const bug = kind === 'bug';
  if (c === 'hotfix') {
    if (!bug) return { lane: 'release', by: 'you', why: 'a feature never goes in the hotfix lane, only a bug' };
    return ticket ? { lane: 'hotfix', by: 'you', why: 'you chose the hotfix lane' } : { lane: 'release', by: 'no-ticket', why: NO_TICKET_WHY };
  }
  if (c === 'release') return { lane: 'release', by: 'you', why: 'you chose the release lane' };
  if (!bug) return { lane: 'release', by: 'default', why: 'a feature goes in the release lane' };
  if (!ticket) return { lane: 'release', by: 'no-ticket', why: NO_TICKET_WHY };
  if (HOTFIX_SEVERITIES.includes(severity)) return { lane: 'hotfix', by: 'severity', why: `ticket severity is ${severity}` };
  if (SEVERITIES.includes(severity)) return { lane: 'release', by: 'severity', why: `ticket severity is ${severity}` };
  return { lane: 'release', by: 'default', why: 'the ticket’s severity is not known' };
}

/** A decided lane as options.json keeps it ({ lane, by, why }), or null when it isn't one. */
export function laneDecidedOf(v) {
  if (!v || typeof v !== 'object' || !LANES.includes(v.lane)) return null;
  const by = LANE_BY.includes(v.by) ? v.by : 'default';
  const why = typeof v.why === 'string' ? v.why.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  return { lane: v.lane, by, why };
}

/**
 * A restart's lane (lib/restart.js): the new start decides again from the ticket, but when the new read gives nothing to go on
 * (by 'default': Orbit could not be read) the old job's decided lane is kept, saying so. decided: the new start's (laneFor);
 * before: the old job's lane_decided. A lane the old job had only by default is not worth keeping.
 */
export function restartLane(decided, before) {
  const old = laneDecidedOf(before);
  if (decided?.by !== 'default' || !old || old.by === 'default') return decided;
  const why = old.by === 'kept' ? old.why : `kept from before the restart${old.why ? `: ${old.why}` : ''}`;
  return { lane: old.lane, by: 'kept', why };
}

/** A bug job whose lane is release only because the ticket's severity could not be read: it may be a hotfix after all. */
export const laneUnsure = (decision, kind) => kind === 'bug' && laneDecidedOf(decision)?.by === 'default';

/**
 * The one line the Foreman reads (the first message, and every stage through describeOptions). kind: the job's ('bug' or
 * 'feature'); a bug whose severity could not be read is told to stop and ask before its branch exists.
 */
export function laneLine(decision, branch = null, { kind = null } = {}) {
  const d = laneDecidedOf(decision);
  if (!d) return null;
  if (d.lane === 'hotfix') {
    return `Lane: hotfix (${d.why}). ${branch ? `Branch ${branch}, ` : 'The branch is hotfix/…, '}from moxie/main. Test it on your computer, then on the org branch's Vercel preview; PR #2 goes into main with the hotfix template, never into staging. If the bug exists only on staging it is not a hotfix: stop and ask.`;
  }
  const words = laneUnsure(d, kind)
    ? ' (the ticket\'s severity could not be read; if this is a critical or high production bug, stop and ask before the branch exists)'
    : d.by === 'default' ? '' : ` (${d.why})`;
  return `Lane: release${words}. PR #2 goes into staging; the Monday release takes it to main.`;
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
