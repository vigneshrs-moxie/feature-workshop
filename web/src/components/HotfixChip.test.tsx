// The hotfix lane's chip (dashboard/lib/lane.js): a word and why in its title; nothing in the release lane.
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { HotfixChip, LANE_UNSURE_TITLE, hotfixTitle } from './HotfixChip';

describe('HotfixChip', () => {
  it('says Hotfix, with why and where PR #2 goes in its title', () => {
    render(<HotfixChip hotfix={{ why: 'ticket severity is high' }} />);
    const chip = screen.getByText('Hotfix');
    expect(chip).toHaveAttribute('title', hotfixTitle('ticket severity is high'));
    expect(chip.getAttribute('title')).toMatch(/^Hotfix lane: ticket severity is high\. Its PR #2 goes into main, not staging/);
  });

  it('shows nothing for a job in the release lane', () => {
    const { container } = render(<><HotfixChip hotfix={null} /><HotfixChip /></>);
    expect(container).toBeEmptyDOMElement();
  });

  it('says when the decided lane and the branch disagree, the line in its title', () => {
    const line = 'This job is in the hotfix lane, but its branch fix/x does not start with hotfix/: CI only lets hotfix/ branches into main.';
    render(<HotfixChip hotfix={{ why: 'ticket severity is high' }} warning={line} />);
    expect(screen.getByText('Hotfix')).toBeInTheDocument();
    expect(screen.getByText('Lane and branch disagree')).toHaveAttribute('title', line);
  });

  it('says "Lane unsure" in words for a bug whose severity could not be read, with why in its title', () => {
    render(<HotfixChip hotfix={null} unsure />);
    expect(screen.getByText('Lane unsure')).toHaveAttribute('title', LANE_UNSURE_TITLE);
  });
});
