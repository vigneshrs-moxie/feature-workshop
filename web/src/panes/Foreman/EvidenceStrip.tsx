// The evidence strip (packet L): on the gate card at the test gate and every later one, one row per
// acceptance line of the job's evidence (dashboard/lib/evidence.js, GET /api/job/:slug/evidence):
// its id and title, the result in words with an icon, the first picture small (it opens the rest,
// each with the words the spec gave it) and "Play video". "Copy link" copies the evidence folder's
// address for the ticket. Evidence for an older commit than the one the checks ran on says so.
// Record (again) asks the dashboard to record for the commit the test report names now.
//
// Everything here is a button or a link, so it is reached with Tab; it has no keys of its own.
//
// On the website the folder and Record are on the laptop: no Copy link and no Record, and Play video
// only for a video the laptop has put on the site (the answer's onSite list).
//
// Folded (the gate card, design 3.3): one line until it is opened, "Evidence: 17 passed, 2 failed"
// with when and for which commit it was recorded, "Evidence: recording, line 4 of 19" while it
// records, "Evidence: not recorded yet" with none; Show opens the rows, Copy link and Record again.
import { useEffect, useId, useState } from 'react';
import { ApiError } from '../../api/client';
import type { EvidenceCriterion, EvidenceRecordResult, EvidenceView } from '../../api/types';
import { useWorkshop } from '../../state/store';
import { BRAND } from '../../app/brand';
import { Button } from '../../components/Button';
import { agoWords } from '../../views/Review/GithubLine';

/** The gates that show the strip: the test gate and every one after it. */
export const EVIDENCE_STAGES = ['test', 'review', 'pr1', 'pr2', 'staging-qa', 'pr3'];

const short = (sha: string | null | undefined) => String(sha ?? '').slice(0, 7);
const sameCommit = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && (a.startsWith(b) || b.startsWith(a)));
const fileUrl = (slug: string, file: string) => `/api/job/${encodeURIComponent(slug)}/evidence/file?path=${encodeURIComponent(file)}`;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
/** While a recording is under way, look again this often (ms). */
const POLL_MS = 3000;

/**
 * Whether a video can play here: always in the laptop app; on the website only once the laptop has
 * put it on the site (the evidence view's onSite list), since one still on its way answers 404.
 */
export function canPlay(video: string | null | undefined, { hosted, onSite }: { hosted: boolean; onSite: unknown }): boolean {
  if (!video) return false;
  return !hosted || (Array.isArray(onSite) && onSite.includes(video));
}

/** A line's result in words, with its icon (the icon is never the only sign). */
export function resultOf(c: Pick<EvidenceCriterion, 'status' | 'spec'>): { icon: string; word: string } {
  if (c.status === 'passed') return { icon: '✓', word: 'Passed' };
  if (c.status === 'failed') return { icon: '✗', word: 'Failed' };
  if (!c.spec) return { icon: '–', word: 'Not recorded: nothing to see' };
  return { icon: '–', word: 'Skipped' };
}

/** The reason worth showing under a row: why it failed, why there is nothing to see, why it skipped. */
function reasonOf(c: EvidenceCriterion): string | null {
  if (!c.reason) return null;
  if (c.status === 'skipped' && !c.spec) return c.reason.replace(/^Nothing to see:?\s*/, '').replace(/^\.$/, '') || null;
  return c.reason;
}

function Row({ slug, c, canPlay }: { slug: string; c: EvidenceCriterion; /** False on the website for a video not on the site yet. */ canPlay: boolean }) {
  const uid = useId();
  const [shotsOpen, setShotsOpen] = useState(false);
  const [videoOpen, setVideoOpen] = useState(false);
  const { icon, word } = resultOf(c);
  const reason = reasonOf(c);
  const first = c.screenshots[0] ?? null;
  const many = c.screenshots.length;
  const video = canPlay ? c.video : null;
  return (
    <li className="evidence-row" data-status={c.status}>
      <p className="evidence-line">
        <span className="evidence-id num">{c.id}</span>{' '}
        <span className="evidence-title">{c.title}</span>{' '}
        <span className={`chip evidence-result is-${c.status}`}><span aria-hidden="true">{icon} </span>{word}</span>
      </p>
      {reason && <p className="muted evidence-reason">{reason}</p>}
      {(first || video) && (
        <div className="evidence-media">
          {first && (
            <button
              type="button" className="evidence-thumb" aria-expanded={shotsOpen} aria-controls={`${uid}-shots`}
              onClick={() => setShotsOpen(!shotsOpen)}
              title={shotsOpen ? 'Fold the pictures away.' : `Open ${many === 1 ? 'the picture' : `all ${many} pictures`} of ${c.id}.`}
            >
              <img src={fileUrl(slug, first.file)} alt={first.description} width={160} height={100} loading="lazy" />
              <span className="evidence-thumb-label">{shotsOpen ? 'Fold the pictures' : many === 1 ? 'Open the picture' : `Open all ${many} pictures`}</span>
            </button>
          )}
          {video && (
            <button type="button" className="link-button evidence-play" aria-expanded={videoOpen} aria-controls={`${uid}-video`} onClick={() => setVideoOpen(!videoOpen)} title={`Watch the recording of ${c.id} in the card.`}>
              {videoOpen ? 'Hide video' : 'Play video'}
            </button>
          )}
        </div>
      )}
      {shotsOpen && (
        <ol className="evidence-shots" id={`${uid}-shots`} aria-label={`Pictures of ${c.id}`}>
          {c.screenshots.map((s, i) => (
            <li key={s.file}>
              <figure className="evidence-shot">
                <a href={fileUrl(slug, s.file)} target="_blank" rel="noreferrer" title="Open this picture at full size in a new tab.">
                  <img src={fileUrl(slug, s.file)} alt={s.description} width={640} height={400} loading="lazy" />
                </a>
                <figcaption>{i + 1}. {s.description}</figcaption>
              </figure>
            </li>
          ))}
        </ol>
      )}
      {videoOpen && video && (
        <video className="evidence-video" id={`${uid}-video`} src={fileUrl(slug, video)} controls autoPlay muted width={640} aria-label={`The recording of ${c.id}: ${c.title}`} />
      )}
    </li>
  );
}

/**
 * What else a recording says (evidence.json notes, laptop only; the site never gets them): one quiet
 * line each, "Note: …", drawn under the evidence's summary line (the gate card's fold line, the Test
 * step's row). Nothing at all when there are none.
 */
export function EvidenceNotes({ notes }: { notes: unknown }) {
  const lines = Array.isArray(notes) ? notes.filter((n): n is string => typeof n === 'string' && n.trim() !== '') : [];
  return <>{lines.map((n, i) => <p key={i} className="muted gate-evidence-note">{`Note: ${n}`}</p>)}</>;
}

/** An Auto job's recording behind another's: they take turns on Auto's copy of the database. */
export const RECORDING_WAITS = 'Waiting for its turn to record: one job is recorded at a time.';

/** The folded strip's one line: the counts, recording by line, or not recorded yet. */
export function foldLine(view: Pick<EvidenceView, 'evidence' | 'recording' | 'waitsTurn' | 'progress'>): string {
  if (view.recording && view.waitsTurn) return 'Evidence: waiting for its turn to record';
  if (view.recording) return view.progress && view.progress.line >= 1 ? `Evidence: recording, line ${view.progress.line} of ${view.progress.of}` : 'Evidence: recording';
  const ev = view.evidence;
  if (!ev) return 'Evidence: not recorded yet';
  const n = (s: EvidenceCriterion['status']) => ev.criteria.filter((c) => c.status === s).length;
  const skipped = n('skipped');
  return `Evidence: ${n('passed')} passed, ${n('failed')} failed${skipped > 0 ? `, ${skipped} not recorded` : ''}`;
}

/**
 * The strip. tested: the commit the checks ran on (the gate's proof stamp), else the one the test
 * report names; refresh: anything that changes when the job is fetched again (it reads again then).
 * fold: one line until it is opened (the gate card). view: the page's own evidence view (the new job
 * page asks once for every part of it): when it is passed, even as null, the strip neither asks nor
 * polls and draws that one; left out, the strip asks for itself as before.
 */
export function EvidenceStrip({ slug, tested = null, refresh = null, fold = false, view: given }: { slug: string; tested?: string | null; refresh?: unknown; fold?: boolean; view?: EvidenceView | null }) {
  const { api } = useWorkshop();
  const hosted = Boolean(api.hosted?.());
  const headId = useId();
  const shared = given !== undefined;
  // Folded: null until he opens or folds it himself, so it follows what the evidence says (open when something is wrong).
  const [opened, setOpen] = useState<boolean | null>(null);
  const [own, setView] = useState<EvidenceView | null>(null);
  // Record pressed with the page's view: the answer shows until the page's view next changes.
  const [posted, setPosted] = useState<{ over: EvidenceView | null | undefined; view: EvidenceView } | null>(null);
  const [note, setNote] = useState<{ tone: 'ok' | 'problem'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const view = shared ? (posted && posted.over === given ? posted.view : given) : own;

  useEffect(() => {
    if (shared) return;
    let cancelled = false;
    Promise.resolve(api.get<EvidenceView>(`/api/job/${encodeURIComponent(slug)}/evidence`)).then(
      (v) => { if (!cancelled) setView(v && typeof v === 'object' ? v : null); },
      // The strip is extra to the card: when it can't be read, the card shows without it (or with the last one read).
      () => {},
    );
    return () => { cancelled = true; };
  }, [api, slug, refresh, tick, shared]);

  // While it records, look again now and then until it is done (the page does this for a view it passes).
  useEffect(() => {
    if (shared || !view?.recording) return;
    // Not while the tab is hidden: the look waits, and happens once it is in view again.
    let due = false;
    const t = setTimeout(() => { if (document.visibilityState === 'hidden') due = true; else setTick((n) => n + 1); }, POLL_MS);
    const onVisibility = () => { if (due && document.visibilityState === 'visible') { due = false; setTick((n) => n + 1); } };
    document.addEventListener('visibilitychange', onVisibility);
    return () => { clearTimeout(t); document.removeEventListener('visibilitychange', onVisibility); };
  }, [view, shared]);

  if (!view) return null;
  const ev = view.evidence;
  if (!ev && !view.wanted) return null;

  const against = tested ?? view.commit;
  const earlier = Boolean(ev && against && !sameCommit(ev.commit, against));
  const canRecord = !hosted && view.wanted && !view.recording && (!ev || earlier || Boolean(view.problem));

  async function copyLink() {
    if (!view) return;
    try {
      await navigator.clipboard.writeText(view.folderUrl);
      setNote({ tone: 'ok', text: 'Link copied. Paste it on the ticket.' });
    } catch {
      setNote({ tone: 'problem', text: `Couldn’t copy. The evidence folder is ${view.folder}` });
    }
  }

  async function record() {
    if (busy) return;
    // Pressed inside the open fold: it stays open while the view turns to recording (his choice from now on).
    if (fold) setOpen(open);
    setBusy(true);
    setNote(null);
    try {
      const r = await api.post<EvidenceRecordResult>(`/api/job/${encodeURIComponent(slug)}/evidence/record`, {});
      if (r && typeof r === 'object') {
        if (shared) setPosted({ over: given, view: r });
        else setView(r);
      }
      setNote({ tone: 'ok', text: r?.started ? 'Recording now. The rows fill in when it is done.' : 'Recorded.' });
    } catch (err) {
      setNote({ tone: 'problem', text: err instanceof ApiError ? err.message : `Couldn’t record: ${message(err)}` });
      setTick((n) => n + 1);
    } finally {
      setBusy(false);
    }
  }

  const counts = ev ? (['passed', 'failed', 'skipped'] as const).map((s) => [s, ev.criteria.filter((c) => c.status === s).length] as const) : [];
  const summary = counts.filter(([, n]) => n > 0).map(([s, n]) => `${n} ${s === 'passed' ? 'passed' : s === 'failed' ? 'failed' : 'not recorded'}`).join(', ');

  // Folded: the line, then the rest once opened. It starts open when the evidence is for an earlier
  // commit or the last recording failed, so neither warning hides behind the line.
  const open = opened ?? Boolean(earlier || (!view.recording && view.problem));
  const recordedWhen = ev && !view.recording ? agoWords(ev.at, Date.now()) : null;
  const head = fold ? (
    <p className="gate-evidence-head sb-gate-evidence-fold">
      <span id={headId}>{foldLine(view)}</span>
      {ev && !view.recording && <span className="muted sb-gate-evidence-when"> · recorded {recordedWhen ? `${recordedWhen} ` : ''}for commit <code className="num">{short(ev.commit)}</code></span>}{' '}
      <button type="button" className="link-button sb-gate-fold-word" aria-expanded={open} aria-controls={`${headId}-body`} onClick={() => setOpen(!open)} title={open ? 'Fold the evidence back to this line.' : 'Show each acceptance line, Copy link and Record again.'}>
        {open ? 'Hide' : 'Show'}
      </button>
    </p>
  ) : (
    <h4 className="gate-evidence-head" id={headId}>
      Evidence{ev ? <> at <code className="num">{short(ev.commit)}</code></> : ''}
      {summary && <span className="muted gate-evidence-count"> · {summary}</span>}
    </h4>
  );

  return (
    <section className={`gate-evidence${fold ? ' is-fold' : ''}`} aria-labelledby={headId} aria-busy={view.recording || busy}>
      {head}
      {/* Folded (the gate card), the line is the summary: the notes go under it, seen while it is closed. Open on the Test step, its row has them. */}
      {fold && ev && !view.recording && <EvidenceNotes notes={ev.notes} />}
      <div className="sb-gate-evidence-body" id={`${headId}-body`} hidden={fold && !open}>
        {earlier && ev && (
          <p className="perm-warn gate-evidence-earlier" title={`These pictures were recorded at ${short(ev.commit)}; the checks ran on ${short(against)}.`}>
            <span aria-hidden="true">⚠ </span>From an earlier commit ({short(ev.commit)})
          </p>
        )}
        {view.recording && <p className="muted gate-evidence-recording" role="status">{view.waitsTurn ? RECORDING_WAITS : 'Recording the evidence now: the app runs on its own port and each acceptance line is played in a browser. This takes a minute or two.'}</p>}
        {!view.recording && view.problem && (
          <p className="perm-warn gate-evidence-problem" role="status">
            {view.problem.message}
            {view.problem.fix && <> <code>{view.problem.fix}</code></>}
          </p>
        )}
        {!ev && !view.recording && !view.problem && (
          <p className="muted gate-evidence-none">Not recorded yet. {BRAND.name} records it once the tester’s report names the commit it tested.</p>
        )}
        {ev && ev.criteria.length > 0 && (
          <ul className="evidence-list" aria-label="Each acceptance line">
            {ev.criteria.map((c) => <Row key={c.id} slug={slug} c={c} canPlay={canPlay(c.video, { hosted, onSite: view.onSite })} />)}
          </ul>
        )}
        <p className="gate-evidence-actions">
          {ev && !hosted && (
            <button type="button" className="link-button" onClick={copyLink} title="Copy the evidence folder’s address, to paste on the ticket.">Copy link</button>
          )}
          {canRecord && (
            <Button kind="quiet" size="sm" busy={busy} busyLabel="Recording…" onClick={() => void record()} title="Record the evidence for the commit the test report names now: starts this job’s app, plays each acceptance line in a browser and keeps the pictures and video.">
              {ev || view.problem ? 'Record again' : 'Record'}
            </Button>
          )}
        </p>
        {note && <p className={note.tone === 'ok' ? 'muted gate-evidence-note' : 'perm-warn gate-evidence-note'} role="status">{note.text}</p>}
      </div>
    </section>
  );
}
