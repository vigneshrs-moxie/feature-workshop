// The hotfix lane's chip (dashboard/lib/lane.js): "Hotfix" beside a job's state or level, on the job card and the job
// page, with why in its title. A job in the release lane shows nothing. Words, not colour alone.
import { Chip } from './Chip';

/** The chip's title: why the job is in the hotfix lane, and what that means for its PR #2. */
export const hotfixTitle = (why: string) => `Hotfix lane: ${why}. Its PR #2 goes into main, not staging; a bot brings main back into staging afterwards.`;

export function HotfixChip({ hotfix }: { hotfix?: { why: string } | null }) {
  if (!hotfix) return null;
  return <Chip tone="warn" icon="flame" className="hotfix-chip" title={hotfixTitle(hotfix.why)}>Hotfix</Chip>;
}
