// Test only: a home folder, a repository with two jobs' worktrees, the jobs' private folders and Starbase's folder, all in
// a fresh temp folder (left behind), and what lockFor takes for each job.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const git = (dir, ...args) => execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } });

export function places({ name = 'lock-', a = 'feature/orbit-526-dates', b = 'feature/orbit-526-dates-two' } = {}) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  const make = (...p) => { const d = path.join(top, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const home = make('home');
  const main = make('home', 'Projects', 'orbit');
  const stateDir = make('home', '.starbase');
  fs.writeFileSync(path.join(stateDir, 'state.json'), 'state');
  for (const d of ['.ssh', '.config/gh', '.claude/skills/feature', '.claude/projects/other', 'Library/Keychains', 'Documents', '.nvm/versions/node/v1/bin', '.nvm/versions/node/v1/lib', 'Projects/workflow/skills/one', 'Projects/workflow/skills/two']) make('home', d);
  for (const n of ['one', 'two']) { fs.writeFileSync(path.join(home, 'Projects', 'workflow', 'skills', n, 'run.sh'), 'echo skill\n'); fs.symlinkSync(path.join(home, 'Projects', 'workflow', 'skills', n), path.join(home, '.claude', 'skills', n)); }
  fs.writeFileSync(path.join(home, '.ssh', 'id_rsa'), 'made-up key');
  fs.writeFileSync(path.join(home, '.config', 'gh', 'hosts.yml'), 'made-up token');
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}');
  fs.writeFileSync(path.join(home, '.claude', 'skills', 'feature', 'SKILL.md'), 'skill');
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.email', 't@example.invalid');
  git(main, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(main, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(main, '.gitignore'), 'node_modules\n.env\n');
  fs.writeFileSync(path.join(main, '.env.example'), 'A=\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'one');
  const base = git(main, 'rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(main, '.env'), 'made-up secret\n');
  const job = (slug, branch) => {
    const worktree = path.join(home, 'Projects', slug);
    git(main, 'worktree', 'add', '-q', '--no-track', '-b', branch, worktree, base);
    const featureDir = make('home', '.claude', 'feature-work', slug);
    fs.writeFileSync(path.join(featureDir, 'options.json'), '{}');
    fs.writeFileSync(path.join(featureDir, 'status.json'), '{}');
    return { slug, branch, worktree, featureDir };
  };
  const jobs = [job('orbit-526-dates', a), job('orbit-526-dates-two', b)];
  const gitCommonDir = path.join(main, '.git');
  const lockPlaces = (j, over = {}) => ({
    worktree: j.worktree, featureDir: j.featureDir, mainCheckout: main, gitCommonDir, gitDir: path.join(gitCommonDir, 'worktrees', path.basename(j.worktree)),
    branch: j.branch, stateDir, home, otherCheckouts: [], otherJobs: jobs.filter((o) => o !== j).map((o) => o.featureDir), secretPaths: [], ...over,
  });
  return { top, home, main, stateDir, gitCommonDir, base, jobs, lockPlaces, make };
}
