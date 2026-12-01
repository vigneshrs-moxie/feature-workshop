// The hotfix lane's chip (dashboard/lib/lane.js): "Hotfix" beside a job's state or level, on the job card and the job
// page, with why in its title. A job in the release lane shows nothing. Words, not colour alone.
import { Chip } from './Chip';

/** The chip's title: why the job is in the hotfix lane, and what that means for its PR #2. */
export const hotfixTitle = (why: string) => `Hotfix lane: ${why}. Its PR #2 goes into main, not staging; a bot brings main back into staging afterwards.`;

/** The "Lane unsure" hint's title: a bug put in the release lane because its ticket's severity could not be read. */
export const LANE_UNSURE_TITLE = 'Release lane, because the ticket’s severity could not be read when the job started. If this is a critical or high production bug, it belongs in the hotfix lane: tell the Foreman before its branch is made.';

/**
 * unsure: a bug job in the release lane only because its severity could not be read: a small "Lane unsure" in words.
 * warning: the lane decided at the start and the branch disagree (one line): "Lane and branch disagree", the line its title.
 */
export function HotfixChip({ hotfix, unsure = false, warning = null }: { hotfix?: { why: string } | null; unsure?: boolean; warning?: string | null }) {
  const warn = warning ? <span className="lane-unsure is-warning" title={warning}>Lane and branch disagree</span> : null;
  if (!hotfix) return unsure || warn ? <>{unsure && <span className="lane-unsure" title={LANE_UNSURE_TITLE}>Lane unsure</span>}{warn}</> : null;
  return <><Chip tone="warn" icon="flame" className="hotfix-chip" title={hotfixTitle(hotfix.why)}>Hotfix</Chip>{warn}</>;
}
