// Builds the dashboard's view of every feature from disk. Read-only.

import fs from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import path from 'node:path';
import { readPlainSoon } from './plain-read.js';
import { parseWorkflowStatus } from './workflow-status.js';
import { parseStatusJson } from './status-json.js';
import { usageByModel, activityState, quietHint, spendSince, newLogState, cloneLogState, feedSessionLog } from './session-log.js';
import { agentInfo } from './stages.js';
import { readOptions, skippedFor } from './options.js';
import { estimateCost, calibrationFactors } from './cost.js';
import { locateJob, ownBranch } from './locate.js';
import { suggestLevel } from './levels.js';
import { versionsFrom } from './gate.js';
import { walkthroughInfo, wireframesInfo } from './docs.js';
import { prototypeInfo } from './prototype.js';

const ARTIFACT_FILES = [
  ['Workflow status', 'workflow-status.md'],
  ['Findings', 'findings.md'],
  ['Implementation plan', 'implementation-plan.md'],
  ['Test plan', 'test-plan.md'],
  ['Implementation log', 'implementation-log.md'],
  ['Test report', 'test-report.md'],
  ['Review (combined)', 'review.md'],
];

async function readText(file) {
  try { return await readPlainSoon(file); } catch { return null; }
}
async function statOrNull(file) {
  try { return await fs.stat(file); } catch { return null; }
}
async function listDir(dir) {
  try { return await fs.readdir(dir, { withFileTypes: true }); } catch { return []; }
}

// ---------- Session logs ----------

// Which stage a worker's cost belongs to.
function stageForAgent(agentType, description = '') {
  if (agentType === 'feature-spec-writer') {
    if (/post-investigation|spec update|update.*findings/i.test(description)) return 'spec-update';
    if (/refine/i.test(description)) return 'refine';
    return 'spec';
  }
  return agentInfo(agentType).stage ?? 'other';
}

// A session belongs to the workflow if it ran /feature or one of its stage commands
// (/feature-spec, /feature-plan, …) or sent work to a feature-* worker.
const isWorkflowSession = (parsed, text) =>
  parsed.dispatches.some((d) => d.agentType?.startsWith('feature-')) ||
  /^\/feature(-[a-z]+)?(\s|$)/.test(parsed.firstPrompt?.trim() ?? '') ||
  text.includes('"skill":"feature') ||
  /<command-name>\/?feature(-[a-z]+)?<\/command-name>/.test(text);

// How many bytes of a log's start are kept to tell a log that grew from one that was replaced.
const HEAD_BYTES = 256;
const NL = 0x0a;

// Bytes [start, end) of an open file, with a positioned read (never the whole file).
async function readRange(fh, start, end) {
  const buf = Buffer.alloc(Math.max(0, end - start));
  let got = 0;
  while (got < buf.length) {
    const { bytesRead } = await fh.read(buf, got, buf.length - got, start + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return got < buf.length ? buf.subarray(0, got) : buf;
}

// How many times `needle` is in `text` (as the old text.split(needle).length - 1 counted).
function countIn(text, needle) {
  if (!needle) return 0;
  let n = 0;
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) n++;
  return n;
}

// Caches parsed logs by file path + size + mtime, so refreshes only re-read changed files. A log only
// grows (JSON lines appended), so a changed log is read on from where the last read stopped: the
// parser's state after the last whole line is kept with its byte offset, and only the bytes after it
// are read. A last line not yet ended with a newline is read into a copy each time and kept for
// next time, so the result is always what a full read of the file says. A log that got shorter,
// whose first bytes changed, or that turned out to be a workflow session (whose whole text is kept)
// is read again in full.
export class SessionIndex {
  constructor(projectsDir) {
    this.projectsDir = projectsDir;
    this.cache = new Map();
    this.fullReads = 0; // tests and measuring: how many logs were read in full
    this.partReads = 0; // … and how many were read on from their offset
    this.#allLoading = null;
  }

  #allLoading;
  #metas = new Map();

  async #load(file) {
    const st = await statOrNull(file);
    if (!st) return null;
    const key = `${st.size}:${st.mtimeMs}`;
    const hit = this.cache.get(file);
    if (hit && hit.key === key) return hit.value;
    let fh;
    try { fh = await fs.open(file, 'r'); } catch { return null; }
    try {
      const size = (await fh.stat()).size;
      const head = await readRange(fh, 0, Math.min(HEAD_BYTES, size));
      const kept = hit?.kept;
      const grew = kept && size >= kept.offset && head.subarray(0, kept.head.length).equals(kept.head);
      const entry = grew ? await this.#readOn(fh, file, kept, head, size) : null;
      const next = entry ?? await this.#readAll(fh, file, head, size);
      if (!next) return null;
      next.value.mtimeMs = st.mtimeMs;
      this.cache.set(file, { key, value: next.value, kept: next.kept });
      return next.value;
    } finally {
      await fh.close().catch(() => {});
    }
  }

  // The value handed out for a kept state and the unfinished last line after it (not kept).
  #valueOf(file, kept, tailText) {
    let parsed = kept.state.out;
    if (tailText) parsed = feedSessionLog(cloneLogState(kept.state), tailText).out;
    const isWorkflow = kept.isWorkflow || (Boolean(tailText) && isWorkflowSession(parsed, tailText));
    const text = kept.isWorkflow ? kept.text + tailText : '';
    // How many times the log names a folder (the session's owner, sessionsByFeature), counted once per
    // folder over the kept text and added to as the log grows.
    const mentions = (needle) => {
      if (!kept.counts.has(needle)) kept.counts.set(needle, countIn(kept.text, needle));
      return kept.counts.get(needle) + (tailText ? countIn(tailText, needle) : 0);
    };
    return { file, parsed, text, isWorkflow, mentions };
  }

  async #readAll(fh, file, head, size) {
    this.fullReads++;
    const buf = head.length === size ? head : await readRange(fh, 0, size);
    const end = buf.lastIndexOf(NL) + 1;
    const whole = buf.toString('utf8', 0, end);
    const tailText = buf.toString('utf8', end);
    const state = feedSessionLog(newLogState(), whole);
    const isWorkflow = isWorkflowSession(state.out, whole);
    // Keep the raw text only for workflow sessions (needed to match feature folders); others can be large.
    const kept = { state, offset: end, head: Buffer.from(head), isWorkflow, text: isWorkflow ? whole : '', counts: new Map() };
    const value = this.#valueOf(file, kept, tailText);
    // Not a workflow session until its unfinished last line: kept as one would be on its next read.
    if (value.isWorkflow && !kept.isWorkflow) { kept.isWorkflow = true; kept.text = whole; value.text = whole + tailText; }
    return { kept, value };
  }

  // Read on from the kept offset. Null when the log must be read in full instead.
  async #readOn(fh, file, prev, head, size) {
    const buf = await readRange(fh, prev.offset, size);
    const end = buf.lastIndexOf(NL) + 1;
    const whole = buf.toString('utf8', 0, end);
    const tailText = buf.toString('utf8', end);
    // The kept state is never changed in place: a value handed out before still says what it said.
    const state = end ? feedSessionLog(cloneLogState(prev.state), whole) : prev.state;
    const nowWorkflow = prev.isWorkflow || isWorkflowSession(state.out, whole) || (Boolean(tailText) && isWorkflowSession(feedSessionLog(cloneLogState(state), tailText).out, tailText));
    // It just became a workflow session: its earlier text wasn't kept, so read it all.
    if (nowWorkflow && !prev.isWorkflow) return null;
    this.partReads++;
    const counts = new Map();
    for (const [needle, n] of prev.counts) counts.set(needle, n + countIn(whole, needle));
    const kept = { state, offset: prev.offset + end, head: prev.head.length < HEAD_BYTES ? Buffer.from(head) : prev.head, isWorkflow: prev.isWorkflow, text: prev.isWorkflow ? prev.text + whole : '', counts };
    return { kept, value: this.#valueOf(file, kept, tailText) };
  }

  async #subagents(sessionFile) {
    const dir = path.join(sessionFile.replace(/\.jsonl$/, ''), 'subagents');
    const out = [];
    for (const ent of await listDir(dir)) {
      if (!ent.isFile() || !ent.name.endsWith('.jsonl')) continue;
      const file = path.join(dir, ent.name);
      const log = await this.#load(file);
      if (!log) continue;
      // A worker's .meta.json is written once, when it starts: read until it has been read once.
      let meta = this.#metas.get(file);
      if (!meta) {
        const raw = await readText(file.replace(/\.jsonl$/, '.meta.json'));
        try { meta = JSON.parse(raw ?? '{}'); } catch { meta = {}; }
        if (raw !== null && meta && typeof meta === 'object') this.#metas.set(file, meta); else meta ??= {};
      }
      out.push({ ...log, meta });
    }
    return out;
  }

  // All top-level session logs (not subagent logs). Callers at the same moment share one walk.
  allSessions() {
    this.#allLoading ??= this.#walk().finally(() => { this.#allLoading = null; });
    return this.#allLoading;
  }

  async #walk() {
    const sessions = [];
    for (const proj of await listDir(this.projectsDir)) {
      if (!proj.isDirectory()) continue;
      const projDir = path.join(this.projectsDir, proj.name);
      for (const ent of await listDir(projDir)) {
        if (!ent.isFile() || !ent.name.endsWith('.jsonl')) continue;
        const log = await this.#load(path.join(projDir, ent.name));
        if (log) sessions.push(log);
      }
    }
    return sessions;
  }

  // Spend and tokens across every session on this machine (features or not), from each time in `since`.
  async spendSince(since) {
    const out = Object.fromEntries(Object.keys(since).map((k) => [k, { usd: 0, tokens: 0 }]));
    for (const log of await this.allSessions()) {
      const logs = [log.parsed, ...(await this.#subagents(log.file)).map((s) => s.parsed)];
      for (const parsed of logs) {
        for (const [k, ms] of Object.entries(since)) {
          const s = spendSince(parsed, ms);
          out[k].usd += s.usd;
          out[k].tokens += s.tokens;
        }
      }
    }
    return out;
  }

  // Assign each workflow session to the one feature folder it mentions most.
  async sessionsByFeature(featureDirs, explicitIds = {}) {
    const result = Object.fromEntries(featureDirs.map((d) => [d, []]));
    for (const log of await this.allSessions()) {
      const explicit = Object.entries(explicitIds).find(([, id]) => id && id === log.parsed.sessionId);
      let owner = explicit?.[0] ?? null;
      if (!owner && log.isWorkflow) {
        let best = 0;
        for (const dir of featureDirs) {
          // The log is JSON lines: the folder is in it as JSON writes it (on Windows every \ is \\).
          const n = log.mentions(JSON.stringify(dir).slice(1, -1));
          if (n > best) { best = n; owner = dir; }
        }
      }
      if (owner) result[owner].push({ ...log, subagents: await this.#subagents(log.file) });
    }
    return result;
  }
}

// ---------- Cost and activity per feature ----------

// A worker whose call the Foreman got a result for, and that has written nothing since, has
// finished, whatever its own log ends with. A worker that writes on after its result (resumed for
// another round, or launched in the background) is judged by its own log.
function workerState(sub, foreman) {
  const answeredAt = Date.parse(foreman.answeredToolUses.get(sub.meta.toolUseId) ?? '');
  const lastAt = Date.parse(sub.parsed.lastAt ?? '');
  if (answeredAt && lastAt && lastAt <= answeredAt) return 'finished';
  return activityState(sub.parsed);
}

export function summariseSessions(sessions, now = Date.now()) {
  const agents = []; // { agentType, name, model, stage, usd, tokens, state, lastAction, startedAt, lastAt }
  const perModel = {};
  let cliTotal = 0;
  let usedCli = true;

  for (const s of sessions) {
    const entries = [];
    // The conductor's own messages are attributed to the stage of the latest dispatch before them.
    const dispatches = [...s.parsed.dispatches].sort((a, b) => (a.at || '').localeCompare(b.at || ''));
    for (const msg of s.parsed.messages.values()) {
      const prior = dispatches.filter((d) => d.at && msg.at && d.at <= msg.at).pop();
      const stage = prior ? stageForAgent(prior.agentType, prior.description) : 'spec';
      entries.push({ agentType: 'conductor', model: msg.model, stage, usd: estimateCost(msg.model, msg.tokens) ?? 0, tokens: msg.tokens });
    }
    for (const sub of s.subagents) {
      const type = sub.meta.agentType ?? 'unknown';
      for (const [model, u] of Object.entries(usageByModel(sub.parsed))) {
        entries.push({
          agentType: type, model, stage: stageForAgent(type, sub.meta.description), usd: u.estimateUsd, tokens: u.tokens,
        });
      }
    }

    // Prefer Claude Code's own figure, unless it is older than the log (live session).
    const estByModel = {};
    for (const e of entries) estByModel[e.model] = (estByModel[e.model] || 0) + e.usd;
    const estTotal = Object.values(estByModel).reduce((a, b) => a + b, 0);
    const cli = s.parsed.cliCost;
    const cliFresh = cli && estTotal <= cli.totalUsd * 1.05;
    const factors = cliFresh ? calibrationFactors(estByModel, cli.byModel) : {};
    if (cliFresh) cliTotal += cli.totalUsd; else usedCli = false;

    for (const e of entries) {
      const usd = e.usd * (factors[e.model] ?? 1);
      perModel[e.model] = (perModel[e.model] || 0) + usd;
      let row = agents.find((a) => a.agentType === e.agentType && a.stage === e.stage && a.model === e.model);
      if (!row) {
        row = { agentType: e.agentType, name: agentInfo(e.agentType).name, model: e.model, stage: e.stage, usd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } };
        agents.push(row);
      }
      row.usd += usd;
      for (const k of Object.keys(row.tokens)) row.tokens[k] += e.tokens[k];
    }
  }

  // Live activity: the conductor and any worker still running.
  const activity = [];
  for (const s of sessions) {
    activity.push({
      who: 'conductor', name: agentInfo('conductor').name, sessionId: s.parsed.sessionId, model: s.parsed.lastModel ?? null,
      state: activityState(s.parsed), quiet: quietHint(s.parsed, now), doing: s.parsed.lastAction?.text ?? null,
      since: s.parsed.lastAction?.at ?? s.parsed.lastAt, lastAt: s.parsed.lastAt,
      // The job page's live feed (lib/session-log.js): its last actions, and its last command.
      recent: s.parsed.recent ?? [], lastCommand: s.parsed.lastCommand ?? null,
    });
    for (const sub of s.subagents) {
      activity.push({
        who: sub.meta.agentType ?? 'unknown', name: agentInfo(sub.meta.agentType).name, description: sub.meta.description ?? null,
        // The Stage (lib/stage-view.js): which transcript this is (agent-<agentId>.jsonl) and the model it ran on most.
        agentId: sub.parsed.agentId ?? (/agent-([\w-]+)\.jsonl$/.exec(sub.file)?.[1] ?? null),
        model: Object.entries(usageByModel(sub.parsed)).sort((a, b) => b[1].tokens.output - a[1].tokens.output)[0]?.[0] ?? null,
        sessionId: s.parsed.sessionId, state: workerState(sub, s.parsed), quiet: quietHint(sub.parsed, now),
        doing: sub.parsed.lastAction?.text ?? null, startedAt: sub.parsed.firstAt, lastAt: sub.parsed.lastAt,
        recent: sub.parsed.recent ?? [], lastCommand: sub.parsed.lastCommand ?? null,
      });
    }
  }

  const totalUsd = Object.values(perModel).reduce((a, b) => a + b, 0);
  return {
    totalUsd,
    source: sessions.length === 0 ? 'none' : usedCli ? 'claude-code' : 'estimate',
    cliTotalUsd: usedCli ? cliTotal : null,
    perModel,
    agents: agents.sort((a, b) => b.usd - a.usd),
    activity,
  };
}

// ---------- Features ----------

// The project is the repository's folder name. Worktrees (orbit-<slug>) count as their main repo
// when the main checkout's path is known; otherwise the folder name is used as is.
export function projectFor(repoPath) {
  if (!repoPath) return { name: 'Unknown project', path: null };
  const clean = repoPath.replace(/\/+$/, '');
  return { name: path.basename(clean) || clean, path: clean };
}

// Feature or bug: status.json's `kind` when present, else a guess from the branch or slug.
export function kindFor(kind, branch, slug) {
  if (kind) return kind;
  return /^(fix|bug|hotfix)[/-]/i.test(branch || '') || /^(fix|bug)-/i.test(slug || '') ? 'bug' : 'feature';
}

// The job's brief files (briefs/NNN-stage.md), oldest first; at: the file's time (ISO), or null.
async function listBriefs(dir) {
  const briefs = (await listDir(path.join(dir, 'briefs')))
    .filter((e) => e.isFile() && /^\d+-.+\.md$/.test(e.name))
    .map((e) => {
      const [, n, stage] = /^(\d+)-(.+)\.md$/.exec(e.name);
      return { number: Number(n), stage, file: `briefs/${e.name}` };
    })
    .sort((a, b) => a.number - b.number);
  return Promise.all(briefs.map(async (b) => ({ ...b, at: (await statOrNull(path.join(dir, b.file)))?.mtime.toISOString() ?? null })));
}

// The brief the Foreman is on: the one status.json names, else the newest brief file (detail
// files left out). statusBriefFile is set only when status.json names it: its versions are known.
// gateWaitingSince: since when the gate waits (waiting_since, else that brief's file time, else
// the record's). Shared by the full read and the light one the parking timer uses.
async function gateFields(dir, status, briefs, waitingSince) {
  const isDetail = (b) => /(^|-)detail$/.test(b.stage);
  const named = status?.brief ?? null;
  const namedPath = named?.path ? path.resolve(dir, named.path) : null;
  const namedFile = named
    ? briefs.find((b) => namedPath && path.join(dir, b.file) === namedPath) ?? briefs.find((b) => !isDetail(b) && named.number && b.number === named.number) ?? null
    : null;
  const current = named ? namedFile : briefs.filter((b) => !isDetail(b)).at(-1) ?? null;
  const currentStat = current ? await statOrNull(path.join(dir, current.file)) : null;
  const currentBrief = named || current ? {
    number: named?.number ?? current?.number ?? null,
    file: current?.file ?? null,
    headline: named?.headline ?? null,
    at: currentStat?.mtime.toISOString() ?? null,
  } : null;
  return {
    currentBrief,
    statusBriefFile: named ? namedFile?.file ?? null : null,
    gateWaitingSince: status?.waitingSince ?? currentBrief?.at ?? waitingSince,
    versions: versionsFrom(status),
  };
}

async function readFeatureFolder(dir) {
  const slug = path.basename(dir);
  const wsFile = path.join(dir, 'workflow-status.md');
  const [wsText, sjText, wsStat, dirStat] = await Promise.all([
    readText(wsFile), readText(path.join(dir, 'status.json')), statOrNull(wsFile), statOrNull(dir),
  ]);
  const ws = wsText ? parseWorkflowStatus(wsText) : null;
  const recordText = wsText ?? null;
  const sj = sjText ? parseStatusJson(sjText) : null;
  const status = sj?.ok ? sj : null;

  const briefs = await listBriefs(dir);

  const artifacts = [];
  for (const [name, file] of ARTIFACT_FILES) {
    const st = await statOrNull(path.join(dir, file));
    if (st) artifacts.push({ name, file, modifiedAt: st.mtime.toISOString() });
  }
  // The evidence of each acceptance line (lib/evidence.js): evidence.json in the evidence/ folder.
  const evidenceSt = await statOrNull(path.join(dir, 'evidence', 'evidence.json'));
  if (evidenceSt?.isFile()) artifacts.push({ name: 'Evidence', file: 'evidence/evidence.json', modifiedAt: evidenceSt.mtime.toISOString() });
  // The lenses' reviews, then the facts block they were given (review/facts.md, facts-r2.md…), apart.
  const facts = [];
  for (const e of await listDir(path.join(dir, 'review'))) {
    if (e.isFile() && e.name.endsWith('.md')) {
      const st = await statOrNull(path.join(dir, 'review', e.name));
      const round = /^facts(?:-r(\d+))?\.md$/.exec(e.name);
      const entry = { name: round ? `Review facts (round ${Number(round[1] ?? 1)})` : `Review: ${e.name.replace(/\.md$/, '')}`, file: `review/${e.name}`, modifiedAt: st?.mtime.toISOString() ?? null };
      (round ? facts : artifacts).push(entry);
    }
  }
  artifacts.push(...facts.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })));

  const stageState = status?.stageState ?? ws?.stageState ?? null;
  const waitingSince = status?.waitingSince
    ?? (stageState === 'waiting_for_you' && wsStat ? wsStat.mtime.toISOString() : null);
  const route = status?.route ?? ws?.route ?? null;
  const options = await readOptions(dir);

  const gate = await gateFields(dir, status, briefs, waitingSince);
  // The screens the wireframer drew (wireframes.html), with their version; null when there are none.
  const wireframes = await wireframesInfo(dir, status?.artifacts?.length ? status.artifacts : ws?.artifacts ?? []);
  // Its last publish to the prototypes site (prototype.json), or null.
  const prototype = await prototypeInfo(dir);
  // The rules' level from the description alone (no git here: this runs for every job on every refresh).
  const description = options?.title ?? status?.title ?? ws?.title ?? slug;

  return {
    slug,
    dir,
    title: status?.title ?? ws?.title ?? options?.title ?? slug,
    route,
    kind: kindFor(status?.kind ?? options?.kind, status?.branch ?? ws?.repository?.branch, slug),
    kindGuessed: !status?.kind && !options?.kind,
    skipped: skippedFor(route ?? (options?.flow === 'quick' ? 'quick' : null), options),
    options,
    stage: status?.stage ?? ws?.stage ?? null,
    stageState,
    waitingFor: status?.waitingFor ?? null,
    waitingSince,
    needsYou: stageState === 'waiting_for_you' || Boolean(status?.waitingFor),
    currentText: ws?.currentRaw ?? null,
    nextProposed: status?.nextProposed ?? ws?.nextProposed ?? null,
    spec: status?.spec ?? ws?.spec ?? null,
    branch: status?.branch ?? ws?.repository?.branch ?? null,
    worktree: status?.worktree ?? ws?.worktree ?? null,
    baseSha: status?.baseSha ?? null,
    repoPath: status?.repo?.path ?? ws?.repository?.path ?? options?.repo ?? null,
    prs: status?.prs ?? null,
    questions: status?.questions ?? [],
    decidedOnYourBehalf: status?.decidedOnYourBehalf ?? [],
    latestBrief: status?.brief ?? (briefs.length ? { number: briefs.at(-1).number, path: briefs.at(-1).file, headline: null } : null),
    briefs,
    approvals: ws?.approvals ?? [],
    history: ws?.history ?? [],
    artifacts,
    recordedArtifacts: status?.artifacts?.length ? status.artifacts : ws?.artifacts ?? [],
    wireframes,
    prototype,
    recordText, recordAt: wsStat?.mtime.toISOString() ?? null, statusSummary: status?.summary ?? null,
    statusRepo: status?.repo?.path ?? null, statusBranch: status?.branch ?? null, statusWorktree: status?.worktree ?? null,
    wsRepository: ws?.repository ?? null,
    sessionId: status?.sessionId ?? null,
    // Levels: the one chosen (options.json), the Foreman's suggestion and reason (status.json),
    // and the rules' suggestion from the description (lib/levels.js; changed paths are added on the job page).
    level: options?.level ?? null,
    suggestedLevel: status?.suggestedLevel ?? null,
    levelReason: status?.levelReason ?? null,
    // The first brief thinks the ticket is big enough for a stack: why (status.json stack_suggested).
    stackSuggested: status?.stackSuggested ?? null,
    predictedPaths: status?.predictedPaths ?? [],
    description,
    rulesLevel: { ...suggestLevel({ description }), fromDiff: false, changedFiles: null },
    baseBranch: status?.repo?.baseBranch ?? null,
    // The gate: the brief the Foreman waits on (currentBrief, statusBriefFile), since when
    // (gateWaitingSince), and the versions status.json names now (null without status.json).
    ...gate,
    updatedAt: status?.updatedAt ?? wsStat?.mtime.toISOString() ?? null,
    // When the job's folder was made (where the file system keeps it): the start time when no session says.
    folderCreatedAt: dirStat && dirStat.birthtimeMs > 0 ? dirStat.birthtime.toISOString() : null,
    sources: { workflowStatus: Boolean(ws?.ok), statusJson: Boolean(status) },
    warnings: [...(ws?.warnings ?? []), ...(sj?.warnings ?? [])],
  };
}

/**
 * Just enough of every job to time its gate, for the parking timer: status.json (the record only
 * when there's no status.json), the briefs listing and one file time. No session logs, no git, no
 * repository search, so it is cheap to run every few minutes.
 * Each: { slug, dir, stage, stageState, waitingFor, currentBrief, statusBriefFile, gateWaitingSince, versions, updatedAt }.
 */
export async function loadGateStates({ featuresDir }) {
  const dirs = (await listDir(featuresDir)).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => path.join(featuresDir, e.name));
  return Promise.all(dirs.map(async (dir) => {
    const wsFile = path.join(dir, 'workflow-status.md');
    const [sjText, wsStat] = await Promise.all([readText(path.join(dir, 'status.json')), statOrNull(wsFile)]);
    const sj = sjText ? parseStatusJson(sjText) : null;
    const status = sj?.ok ? sj : null;
    const ws = !status && wsStat ? parseWorkflowStatus((await readText(wsFile)) ?? '') : null;
    const stageState = status?.stageState ?? ws?.stageState ?? null;
    const waitingSince = status?.waitingSince ?? (stageState === 'waiting_for_you' && wsStat ? wsStat.mtime.toISOString() : null);
    return {
      slug: path.basename(dir), dir,
      stage: status?.stage ?? ws?.stage ?? null, stageState, waitingFor: status?.waitingFor ?? null,
      ...(await gateFields(dir, status, await listBriefs(dir), waitingSince)),
      updatedAt: status?.updatedAt ?? wsStat?.mtime.toISOString() ?? null,
    };
  }));
}

// overrides: { [featureDir]: { repoPath, branch } } chosen by the person; knownRepos: repositories to search.
// restartedAt: { [featureDir]: time of its last restart that counts } (lib/state.js restartTimes). A
// restart starts a new job in the same folder: a session log whose last line is at or before that time
// is the old job's, so it is left out (its sessions, spend, crew, pull request links and Foreman).
// workspaces: { [featureDir]: { repoPath, worktree, branch, base, now } } of the locked jobs (lib/locate.js locateJob).
export async function loadFeatures({ featuresDir, sessionIndex, now = Date.now(), overrides = {}, knownRepos = [], restartedAt = {}, workspaces = {} }) {
  const dirs = (await listDir(featuresDir)).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => path.join(featuresDir, e.name));
  const features = await Promise.all(dirs.map(readFeatureFolder));
  const explicit = Object.fromEntries(features.map((f) => [f.dir, f.sessionId]));
  const sessions = sessionIndex ? await sessionIndex.sessionsByFeature(dirs, explicit) : {};
  for (const f of features) {
    const bound = Date.parse(restartedAt?.[f.dir] ?? '');
    const s = (sessions[f.dir] ?? []).filter((x) => !(bound && Date.parse(x.parsed.lastAt ?? '') <= bound));
    f.sessionIds = s.map((x) => x.parsed.sessionId);
    // For the play ledger: when the Foreman's first session began, and the PRs the logs say were
    // created (Claude Code's pr-link lines), with when.
    f.firstSessionAt = s.map((x) => x.parsed.firstAt).filter(Boolean).sort()[0] ?? null;
    f.prLinks = s.flatMap((x) => [x.parsed, ...(x.subagents ?? []).map((sub) => sub.parsed)]).flatMap((p) => p?.prLinks ?? []);
    // The Foreman's own session (the newest one), used to reply from the dashboard.
    const newest = [...s].sort((a, b) => (b.parsed.lastAt ?? '').localeCompare(a.parsed.lastAt ?? ''))[0];
    f.conductorSession = newest ? {
      sessionId: newest.parsed.sessionId, cwd: newest.parsed.cwd, model: newest.parsed.lastModel,
      lastAt: newest.parsed.lastAt, lastEntrypoint: newest.parsed.lastEntrypoint, lastTerminalAt: newest.parsed.lastTerminalAt,
      state: activityState(newest.parsed),
    } : null;
    f.cost = summariseSessions(s, now);
    f.activity = f.cost.activity;
    delete f.cost.activity;
    f.working = f.activity.some((a) => a.state === 'running');
    f.quiet = f.activity.some((a) => a.state === 'running' && a.quiet);
    // Repository, branch and worktree from every clue we have (records, spec, sessions, git, your choice).
    const spec = f.spec?.path && path.isAbsolute(f.spec.path) ? f.spec.path : null;
    f.locate = await locateJob({
      slug: f.slug, title: f.title, statusRepo: f.statusRepo, statusBranch: f.statusBranch, statusWorktree: f.statusWorktree,
      wsRepository: f.wsRepository, wsText: f.recordText, specPath: spec,
      sessionCwds: s.map((x) => x.parsed.cwd).filter(Boolean), override: overrides[f.dir], knownRepos, workspace: workspaces[f.dir] ?? null,
    });
    // The commit a locked job's branch was made from, until status.json says one.
    f.baseSha ??= workspaces[f.dir]?.base ?? null;
    f.repoPath = f.locate.path ?? f.repoPath;
    f.branch = f.locate.branch ?? f.branch;
    f.worktree = f.locate.worktree ?? f.worktree;
    // A job that was ever locked: its folders are Starbase's record only (locateJob), never the ones its status.json names.
    if (workspaces[f.dir]) Object.assign(f, { repoPath: f.locate.path, worktree: f.locate.worktree, statusRepo: null, statusWorktree: null });
    // The review walkthrough page for the job's branch (the review-walkthrough skill), if one was built.
    // None for a branch only guessed (ownBranch): the page built for it may be another job's.
    f.walkthrough = await walkthroughInfo({ ...f, branch: ownBranch(f) });
    f.project = projectFor(f.repoPath ?? s[0]?.parsed.cwd ?? null);
  }
  // Features waiting on you first (longest wait first), then working, then the rest by last update.
  const rank = (f) => (f.needsYou ? 0 : f.working || f.stageState === 'working' ? 1 : f.stageState === 'done' ? 3 : 2);
  features.sort((a, b) => rank(a) - rank(b)
    || (a.needsYou ? (a.waitingSince || '').localeCompare(b.waitingSince || '') : 0)
    || (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  return features;
}
