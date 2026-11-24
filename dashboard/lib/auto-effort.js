// How hard an Auto job thinks (hands-off Auto, spec section 4).
//
// The rule: while a job's Auto is on, its Foreman runs at one effort and so do the workers that do
// the work; the reviewers, the tester and the Fable check keep the effort of their own agent files. The
// effort is the job's own choice (options.json `effort`), else High at L3, else Settings → Workflow's
// Auto effort, Medium unless set. Only Low, Medium and High count. A job whose Auto is off, and a
// stack's section, get nothing from here.
//
// The workers' effort is in their agent files (~/.claude/agents/<name>.md), which every job and every
// terminal session reads, so the files are never changed. Each worker's file is read and handed to the
// session as a definition with only its effort replaced (a definition passed this way wins over the file;
// checked by hand with the SDK on November 24). A definition replaces the whole file, so a file is passed
// on whole or not at all: one that can't be read, holds a field with no place here, or a value this small
// reader isn't sure YAML would read the same way, is left out, and Claude Code reads that file itself, with
// the file's own effort. permissionMode has no place here on purpose: Starbase never hands a session one.

import fs from 'node:fs/promises';
import path from 'node:path';
import { AUTO_EFFORTS, DEFAULT_AUTO_EFFORT, autoEffortOf } from './options.js';

export { AUTO_EFFORTS, DEFAULT_AUTO_EFFORT };

/** The workers whose effort Auto sets. Never a reviewer, the tester or the Fable check. */
export const EFFORT_AGENTS = ['feature-investigator', 'feature-spec-writer', 'feature-planner', 'feature-implementer', 'feature-wireframer', 'bug-diagnoser', 'bug-reproducer'];

/** The effort an Auto job runs at: its own choice, else High at L3, else the setting, else Medium. */
export function effortOf({ options, level, setting }) {
  return autoEffortOf(options?.effort) ?? (level === 3 ? 'high' : autoEffortOf(setting) ?? DEFAULT_AUTO_EFFORT);
}

// What a definition takes from an agent file: each field's reader gives the value, or undefined when it can't be passed on.
const text = (v) => (typeof v === 'string' && v.trim() ? v : undefined);
const oneOf = (allowed) => (v) => (allowed.includes(v) ? v : undefined);
const flag = (v) => (v === 'true' ? true : v === 'false' ? false : undefined);
const count = (v) => (typeof v === 'string' && /^[1-9]\d{0,5}$/.test(v) ? Number(v) : undefined);
// Plain names, from a YAML list or from one line with commas (a comma inside brackets is the name's own:
// "Agent(one, two)"). "*", an empty list, and names held apart by spaces are not passed on.
function names(v) {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/,(?![^(]*\))/) : [];
  const out = list.map((x) => x.trim());
  return out.length && out.every((x) => /^[^\s()*{}]+(\([^()]*\))?$/.test(x)) ? out : undefined;
}
const FIELDS = {
  description: text, model: text, tools: names, disallowedTools: names, skills: names, mcpServers: names,
  maxTurns: count, background: flag, memory: oneOf(['user', 'project', 'local']), initialPrompt: text,
};

// One value as YAML would read it, or undefined when that isn't certain here.
function scalar(raw) {
  const v = raw.trim();
  if (v.startsWith('"')) { try { const s = JSON.parse(v); return typeof s === 'string' ? s : undefined; } catch { return undefined; } }
  if (v.startsWith('\'')) { const m = /^'((?:[^']|'')*)'$/.exec(v); return m ? m[1].replaceAll('\'\'', '\'') : undefined; }
  if (!v || /^[-?:,[\]{}#&*!|>%@`]/.test(v) || /:(\s|$)|\s#/.test(v) || /^(null|~)$/i.test(v)) return undefined;
  return v;
}
/** The front matter's fields ({ key: string | string[] }), or null when any line isn't one this reads for certain. */
function frontMatter(block) {
  const out = {};
  const lines = block.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'));
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z][\w-]*):(?:[ \t]+(.*))?$/.exec(lines[i]);
    if (!m || Object.hasOwn(out, m[1])) return null;
    const raw = (m[2] ?? '').trim();
    let value;
    if (!raw) {
      value = [];
      while (/^\s*-\s+\S/.test(lines[i + 1] ?? '')) value.push(scalar(lines[++i].replace(/^\s*-\s+/, '')));
    } else if (raw.startsWith('[') && raw.endsWith(']')) {
      value = raw.slice(1, -1).split(',').map(scalar);
    } else value = scalar(raw);
    if (value === undefined || (Array.isArray(value) && (!value.length || value.includes(undefined)))) return null;
    out[m[1]] = value;
  }
  return out;
}

/** One agent file as a definition at `effort`, or null when it can't be passed on whole. */
function definition(name, file, effort) {
  const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(file);
  const front = m && frontMatter(m[1]);
  const prompt = (m?.[2] ?? '').trim();
  if (!front || !prompt || front.name !== name || front.description === undefined) return null;
  const out = { description: '', prompt, effort };
  for (const [key, value] of Object.entries(front)) {
    if (key === 'name' || key === 'effort') continue; // the folder's name for it, and what is replaced
    const read = Object.hasOwn(FIELDS, key) ? FIELDS[key](value) : undefined;
    if (read === undefined) return null;
    out[key] = read;
  }
  return out;
}

/**
 * The workers' definitions for a session (the SDK's `agents`), each from its file in agentsDir with its
 * effort replaced: { name: AgentDefinition }. A file it can't read or pass on whole is left out (see the
 * top), so the answer may hold fewer, or none. Never throws.
 */
export async function crewAgents({ agentsDir, effort }) {
  if (!agentsDir || !autoEffortOf(effort)) return {};
  const all = await Promise.all(EFFORT_AGENTS.map(async (name) => {
    try { return [name, definition(name, await fs.readFile(path.join(agentsDir, `${name}.md`), 'utf8'), effort)]; } catch { return [name, null]; }
  }));
  return Object.fromEntries(all.filter(([, d]) => d));
}
