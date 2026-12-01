// Hand-off nudges (plan §2 C): after the review, a job's PRs change hands (you, PR #2's reviewer when
// the repository's route names one, the release owner). Each hand-off is one Desk item with one key instead of a Foreman stage asking for a
// go-ahead. Worked out here from a card's facts, its flow lane and the finish line, and sent on
// every card as `nudges` (boardCard in server.js); the Desk (web/src/home/nudges.ts) lists them.
//
//   pr1-merge   PR #1 open from your fork          → "Self-review and merge PR #1 on GitHub" (a link)
//   pr2-open    PR #1 merged, no PR #2 yet         → "Open PR #2 to staging?" (yes asks the Foreman)
//   pr2-review  PR #2 open, no approval yet, and the route names its reviewer
//                                                  → "Ask <reviewer> for a review?" (yes asks the Foreman)
//   pr2-changes PR #2 open, changes requested      → "Address <reviewer>’s review on PR #2" (a link)
//   pr2-merge   PR #2 approved, not merged         → "Merge PR #2 into staging on GitHub" (a link); also
//               when the route names no reviewer for PR #2 (Orbit's: "you merge it") and its checks
//               are green: nobody else's approval is needed (decided Nov 2026)
//
// PR #2's reviewer comes from the repository profile's route (lib/review-round.js parseRoute; the
// runner reads it and hands it in as pr2Reviewer), never a name written here.
//   pr1-merged  GitHub has PR #1 merged, the Foreman's status.json doesn't (it is still at pr1)
//   pr2-merged  the same for PR #2 (at pr2)        → "PR #n is merged: tell the Foreman?" (yes
//               tells it, so it carries on instead of asking you to merge; 2026-10-22)
//
// A job in the hotfix lane (lib/lane.js; its flow lane says hotfix): PR #2 goes into main, with the
// hotfix template, once the fix was tried on the org branch's preview ("Open PR #2 into main?"), and
// nobody else reviews it: while it is open the one nudge is "Merge PR #2 into main on GitHub".
//
// The dashboard never merges or approves anything itself: a link nudge opens GitHub; an ask nudge
// sends one sentence to the job's Foreman, which does the git work as the skill's pr2 stage does.
// `afterLine` marks a nudge on a job past your finish line: the Desk lists those under a quieter
// Shipping heading at the end of its queue, never first. Dismissed ids, and the ids whose sentence
// already went to the Foreman (both per job, in the dashboard's session record), are left out.
// Pure: nothing here reads a file or calls anything.

import { finishLineReached } from './finish.js';
import { STAGE_IDS } from './stages.js';
import { PRODUCT } from './brand.js';

export const NUDGE_IDS = ['pr1-merge', 'pr2-open', 'pr2-review', 'pr2-changes', 'pr2-merge', 'pr1-merged', 'pr2-merged'];
/** The nudges a review round's own steps cover (packet Q). */
export const ROUND_COVERS = ['pr1-merge', 'pr2-review', 'pr2-changes', 'pr2-merge'];
/** The ask nudges' fixed sentences (the job page's PR lines send the same words: lib/pr-lines.js). */
export const PR2_OPEN_SENTENCE = 'Please open PR #2 (org branch → staging).';
/** The hotfix lane's PR #2 (lib/lane.js): into main, never staging. */
export const PR2_HOTFIX_OPEN_SENTENCE = 'Please open PR #2 (org hotfix branch → main) with the hotfix PR template, once the fix was tested on my computer and on the org branch’s Vercel preview.';
/** The sentence that asks the Foreman to request the route's PR #2 reviewer's review (lib/pr-lines.js sends the same). */
export const pr2ReviewSentence = (name) => `Please request ${name}’s review on PR #2.`;
/** The route's PR #2 reviewer's name in words: the name, else the GitHub login, else "the reviewer". */
export const reviewerName = (r) => (r && typeof r === 'object' && (r.name || r.login)) || 'the reviewer';

const prState = (p) => String(p?.state ?? '').toLowerCase();
// A draft isn't ready for anyone yet: no nudge until it is marked ready.
const isOpen = (p) => p !== null && prState(p) === 'open';
const isMerged = (p) => p !== null && prState(p) === 'merged';
const num = (p) => (Number.isInteger(p?.number) && p.number > 0 ? ` (#${p.number})` : '');

/**
 * PR #n as the map knows it (the lane's pr1/pr2), else as the job's status.json names it
 * (prs[n-1]: { number, url, state }); null when it hasn't been opened.
 */
function prOf(lane, prs, n) {
  const fromLane = n === 1 ? lane?.pr1 : lane?.pr2;
  if (fromLane) return fromLane;
  // A new round on the map (lib/flow.js laneOf): status.json's PR #2 is the last round's, not this one's.
  if (n >= 2 && lane?.newRound === true) return null;
  const s = Array.isArray(prs) ? prs[n - 1] : null;
  if (!s || !['open', 'draft', 'merged', 'closed'].includes(prState(s))) return null; // not_started: no PR
  return { number: s.number ?? null, url: s.url ?? null, state: prState(s), review: s.review ?? null, checks: s.checks ?? null };
}

/** Whether the job's stage is already past `stage` in the workflow (an unknown stage isn't). */
function pastStage(current, stage) {
  const i = STAGE_IDS.indexOf(current);
  return i >= 0 && i > STAGE_IDS.indexOf(stage);
}

/**
 * The nudges for one job.
 *   card     { stage, prs, closed, finish? } as boardCard has them (finish from finishLineReached;
 *            worked out here from `finishLine` when the card doesn't carry it)
 *   lane     the job's flow lane (flow.js laneOf), or null when the map doesn't know it
 *   finishLine  the setting (lib/finish.js), used only when the card has no `finish`
 *   dismissed   nudge ids you dismissed on this job
 *   sent        nudge ids whose sentence already went to this job's Foreman (yes on the Desk)
 *   inRound     the job has a review round going (lib/review-round.js): the round's own steps
 *               cover PR #1's merge and PR #2's review, changes and merge, so those four are left
 *               out (and the Foreman is never asked to request a review outside the round's go)
 *   pr2Reviewer the route's reviewer of PR #2 ({ name, login }), null when it names nobody else (you
 *               merge it: no review is asked for, and a green PR #2 is yours to merge), undefined when
 *               not known yet (then nothing asks for a review or says to merge an unapproved PR #2)
 * Each: { id, kind: 'link' | 'ask', title, text, link, action: { send } | null, afterLine }.
 */
export function nudgesFor(card, lane, { finishLine, dismissed = [], sent = [], inRound = false, pr2Reviewer = undefined } = {}) {
  if (!card || card.closed?.as === 'dropped') return [];
  const pr1 = prOf(lane, card.prs, 1);
  const pr2 = prOf(lane, card.prs, 2);
  const finish = card.finish ?? finishLineReached(card, lane, finishLine);
  const afterLine = Boolean(finish?.reached);
  const out = [];
  const add = (id, kind, title, text, extra) => out.push({ id, kind, title, text, link: null, action: null, ...extra, afterLine });
  const hotfix = lane?.hotfix === true;

  // Merged on GitHub while the Foreman, still at that PR's stage, has it as not merged yet.
  const unseen = (n, p) => isMerged(p) && card.stage === `pr${n}` && lane?.[`pr${n}`] === p
    && prState(Array.isArray(card.prs) ? card.prs[n - 1] : null) !== 'merged';
  for (const n of [1, 2]) {
    const p = n === 1 ? pr1 : pr2;
    if (!unseen(n, p)) continue;
    add(`pr${n}-merged`, 'ask', `PR #${n} is merged: tell the Foreman?`,
      `GitHub has PR #${n}${num(p)} merged, but the Foreman hasn’t seen it yet. Yes tells it, so it carries on instead of asking you to merge.`,
      { link: p.url ?? null, action: { send: `PR #${n}${num(p)} is already merged on GitHub (${PRODUCT} just checked). Update status.json and carry on from there; don't ask me to merge it.` } });
  }
  if (isOpen(pr1)) {
    const checks = pr1.checks === 'failing' ? ' Its checks are failing.' : '';
    add('pr1-merge', 'link', 'Self-review and merge PR #1 on GitHub',
      `PR #1${num(pr1)} is open from your fork to the Moxie branch. Read it over and merge it there; merges stay yours.${checks}`,
      { link: pr1.url ?? null });
  } else if (isMerged(pr1) && !unseen(1, pr1) && pr2 === null && !pastStage(card.stage, 'pr2') && (lane?.position ?? 'org') === 'org') {
    if (hotfix) {
      add('pr2-open', 'ask', 'Open PR #2 into main?',
        'PR #1 is merged: the hotfix is on the Moxie hotfix branch. Try it on that branch’s Vercel preview first; then yes asks the Foreman to open PR #2 (Moxie hotfix branch → main) with the hotfix template.',
        { action: { send: PR2_HOTFIX_OPEN_SENTENCE } });
    } else {
      add('pr2-open', 'ask', 'Open PR #2 to staging?',
        'PR #1 is merged: your work is on the Moxie branch. Yes asks the Foreman to open PR #2 (Moxie branch → staging).',
        { action: { send: PR2_OPEN_SENTENCE } });
    }
  }
  if (isOpen(pr2) && hotfix) {
    const checks = pr2.checks === 'failing' ? ' Its checks are failing.' : '';
    add('pr2-merge', 'link', 'Merge PR #2 into main on GitHub',
      `PR #2${num(pr2)} takes the hotfix into main. Merge it there yourself; a bot brings main back into staging afterwards.${checks}`,
      { link: pr2.url ?? null });
  } else if (isOpen(pr2)) {
    const into = typeof pr2.base === 'string' && pr2.base ? pr2.base : 'staging';
    const reviewer = pr2Reviewer && typeof pr2Reviewer === 'object' && !pr2Reviewer.you ? pr2Reviewer : pr2Reviewer === undefined ? undefined : null;
    const who = reviewer ? reviewerName(reviewer) : null;
    if (pr2.review === 'approved') {
      add('pr2-merge', 'link', `Merge PR #2 into ${into} on GitHub`,
        `${who ? `${who} approved` : 'GitHub has an approval on'} PR #2${num(pr2)}. Merge it on GitHub; the work lands in ${into}.`,
        { link: pr2.url ?? null });
    } else if (pr2.review === 'changes_requested') {
      add('pr2-changes', 'link', who ? `Address ${who}’s review on PR #2` : 'Address the review on PR #2',
        `${who ?? 'A reviewer'} asked for changes on PR #2${num(pr2)}. Read the review on GitHub, then tell the Foreman what to change.`,
        { link: pr2.url ?? null });
    } else if (reviewer) {
      add('pr2-review', 'ask', `Ask ${who} for a review?`,
        `PR #2${num(pr2)} is open and has no approval yet. Yes asks the Foreman to request ${who}’s review on it.`,
        { action: { send: pr2ReviewSentence(who) } });
    } else if (reviewer === null && pr2.checks === 'passing') {
      // The route names no one else for PR #2 (Orbit's: "you merge it"): no review to ask for. Green checks: yours to merge.
      add('pr2-merge', 'link', `Merge PR #2 into ${into} on GitHub`,
        `PR #2${num(pr2)} is open and its checks are green. Merge it on GitHub yourself; no one else’s approval is needed, and the work lands in ${into}.`,
        { link: pr2.url ?? null });
    }
  }
  const gone = new Set([...(Array.isArray(dismissed) ? dismissed : []), ...(Array.isArray(sent) ? sent : []), ...(inRound ? ROUND_COVERS : [])]);
  return out.filter((n) => !gone.has(n.id));
}
