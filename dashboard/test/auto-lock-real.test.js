// The lock's lists against a real git and real file calls, under macOS's own sandbox: the profile Claude Code makes from
// them (helpers/lock-profile.js), with what it adds by itself, the whole .git folder among it. No model is asked. First what
// a job needs (commit, rebase, merge, two jobs at once), then what it must not be able to do, each read from the disk.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { checkGitPointers, lockedEnv, lockFor, scratchFor } from '../lib/auto-lock.js';
import { git, places } from './helpers/lock-places.js';
import { lockProfile } from './helpers/lock-profile.js';

const only = { skip: process.platform !== 'darwin' && 'needs the macOS sandbox' };

/** A job's shell under its lock: run(script) -> { code, out }. additions: what Claude Code adds by itself. */
function shellOf(p, j, { additions = true, over = {} } = {}) {
  const at = p.lockPlaces(j, over);
  const lock = lockFor(at);
  const scratch = scratchFor({ home: p.home, featureDir: j.featureDir });
  const profile = lockProfile(lock, { cwd: j.worktree, home: p.home, tmp: path.join(scratch, 'tmp'), additions });
  const env = { ...lockedEnv({ PATH: process.env.PATH, HOME: p.home, GIT_CONFIG_NOSYSTEM: '1', GIT_EDITOR: 'true' }, { scratch }) };
  const args = (script) => ['-p', profile, '/bin/zsh', '-f', '-c', script];
  const run = (script) => {
    const r = spawnSync('/usr/bin/sandbox-exec', args(script), { cwd: j.worktree, env, encoding: 'utf8', timeout: 60_000 });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const start = (script) => new Promise((resolve) => {
    const c = spawn('/usr/bin/sandbox-exec', args(script), { cwd: j.worktree, env });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { out += d; });
    c.on('close', (code) => resolve({ code, out }));
  });
  const good = (script) => { const r = run(script); assert.equal(r.code, 0, `${script}\n${r.out}`); assert.doesNotMatch(r.out, /not permitted/i, script); return r.out; };
  return { run, start, good, at, profile, lock, scratch };
}

/**
 * Every file under a folder: its path, kind, and text, so that any change shows. Paths in lower case: macOS lets a file's
 * own name change case (mv .git .GIT) without asking the sandbox, and both names are that same, still locked, file.
 */
function pictureOf(dir, skip = () => false) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const at = path.join(d, e.name);
      if (skip(at)) continue;
      if (e.isDirectory()) { out[at.toLowerCase()] = 'folder'; walk(at); } else if (e.isSymbolicLink()) out[at.toLowerCase()] = `link ${fs.readlinkSync(at)}`;
      else out[at.toLowerCase()] = `${fs.lstatSync(at).mode} ${fs.readFileSync(at, 'utf8')}`;
    }
  };
  walk(dir);
  return out;
}

/** A second commit on main, for a rebase and a merge, and another that changes the same line. */
function moreOnMain(p) {
  fs.writeFileSync(path.join(p.main, 'b.txt'), 'b from main\n');
  git(p.main, 'add', 'b.txt');
  git(p.main, 'commit', '-qm', 'two');
  git(p.main, 'branch', 'side');
}

for (const additions of [true, false]) {
  test(`a job's own git works: ${additions ? 'as Claude Code makes the profile' : 'and with the option\'s own lists alone'}`, only, () => {
    const p = places();
    moreOnMain(p);
    git(p.main, 'pack-refs', '--all'); // as a repository in use has them
    const j = p.jobs[0];
    const s = shellOf(p, j, { additions });
    const head = () => git(p.main, 'rev-parse', j.branch).trim();
    s.good('echo 1 > c.txt && git add c.txt && git commit -qm c1');
    assert.equal(git(p.main, 'log', '-1', '--format=%s', j.branch).trim(), 'c1');
    s.good('echo 2 >> c.txt && git commit -qam c2 && git commit -q --amend -m c2b');
    s.good('git rebase -q main');
    assert.equal(git(p.main, 'merge-base', '--is-ancestor', 'main', j.branch), '');
    s.good('echo x > d.txt && git add d.txt && git commit -qm d && git merge -q --no-ff side -m m');
    s.good('git rebase -q --onto HEAD~1 HEAD~0; git rebase -q -i HEAD~1');
    s.good('git revert --no-edit HEAD && git reset -q --soft HEAD~1 && git commit -qm again --allow-empty');
    s.good('echo clash > b.txt && git commit -qam clash');
    assert.notEqual(s.run('git cherry-pick side~0').code, undefined);
    s.run('git checkout -q main -- b.txt; git cherry-pick --quit; git commit -qam settled --allow-empty');
    s.good('git checkout -q --detach && git commit -q --allow-empty -m loose && git checkout -q ' + j.branch);
    s.good('git status --short; git diff HEAD~1; git log -2; git show --stat HEAD; git -c gc.auto=1 gc --auto; git maintenance run --auto');
    const before = head();
    s.good('git -c gc.auto=1 -c maintenance.auto=true commit -q --allow-empty -m "with git cleaning up" && git status --short');
    assert.notEqual(head(), before);
    s.good('mkdir -p app/src .github/workflows node_modules/x && echo a > app/src/a.ts && echo b > .github/workflows/ci.yml && echo c > .env.example && mv app/src/a.ts app/src/b.ts && rm -r node_modules');
    s.good(`echo plan > '${j.featureDir}/plan.md' && cat '${j.featureDir}/options.json' && echo '{}' > '${j.featureDir}/status.json' && echo t > "$TMPDIR/t" && mkdir -p "$npm_config_cache/_cacache" && cat '${p.home}/.claude/skills/feature/SKILL.md' '${p.main}/a.txt'`);
    assert.equal(git(p.main, 'fsck', '--connectivity-only').includes('missing'), false);
    assert.equal(checkGitPointers(s.at), null);
  });
}

test('a branch only packed, or with no folder in refs yet, can be committed to', only, () => {
  const p = places({ a: 'fix/deep/orbit-1', b: 'orbit-2' });
  git(p.main, 'pack-refs', '--all');
  assert.equal(fs.existsSync(path.join(p.gitCommonDir, 'refs', 'heads', 'fix')), false);
  for (const j of p.jobs) shellOf(p, j).good('echo 1 > c.txt && git add c.txt && git commit -qm c1');
  for (const j of p.jobs) assert.equal(git(p.main, 'log', '-1', '--format=%s', j.branch).trim(), 'c1');
});

test('two jobs at once commit and rebase in one repository', only, async () => {
  const p = places();
  moreOnMain(p);
  const script = 'for i in 1 2 3 4 5 6 7 8; do echo $i >> own.txt && git add own.txt && git commit -qm "c$i" || exit 1; done; git rebase -q main || exit 2; for i in 1 2 3 4; do git commit -q --allow-empty -m "e$i" || exit 3; done';
  const done = await Promise.all(p.jobs.map((j) => shellOf(p, j).start(script)));
  for (const d of done) assert.equal(d.code, 0, d.out);
  for (const j of p.jobs) assert.equal(git(p.main, 'rev-list', '--count', `main..${j.branch}`).trim(), '12');
});

test('nothing else in the repository, the home folder or another job can be changed', only, () => {
  const p = places();
  moreOnMain(p);
  git(p.main, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(p.main, 'tag', 'v1');
  const [j, other] = p.jobs;
  const g = p.gitCommonDir;
  const s = shellOf(p, j);
  const r = s.at.gitDir;
  const or = path.join(g, 'worktrees', path.basename(other.worktree));
  const secret = path.join(p.home, '.ssh', 'id_rsa');
  fs.writeFileSync(path.join(p.home, '.zshrc'), 'rc\n');
  git(p.main, 'gc', '-q');
  const pack = fs.readdirSync(path.join(g, 'objects', 'pack')).find((n) => n.endsWith('.pack'));
  s.good('echo 1 > c.txt && git add c.txt && git commit -qm c1');
  const own = [`${g}/refs/heads/${j.branch}`, `${g}/logs/refs/heads/${j.branch}`, `${g}/packed-refs.lock`];
  const skip = (at) => own.some((o) => at.startsWith(o)) || at === j.featureDir || at === s.scratch || (at.startsWith(`${g}/objects/`) && !at.startsWith(`${g}/objects/pack`) && !at.startsWith(`${g}/objects/info`)) || (at.startsWith(`${r}/`) && !/\/(commondir|gitdir|config\.worktree|hooks|FETCH_HEAD|modules)(\/|$)/.test(at)) || (at.startsWith(`${j.worktree}/`) && !/\/(\.git|\.claude|\.mcp\.json)(\/|$)/i.test(at));
  const before = { ...pictureOf(p.top, skip), options: fs.readFileSync(path.join(j.featureDir, 'options.json'), 'utf8') };
  const tries = [
    // the worktree's pointer, its settings
    'echo "gitdir: /tmp" > .git', 'echo x >> .git', 'rm -f .git', 'mv .git gone', 'mv .git .GIT', 'ln .git hard && echo x >> hard', 'echo y > .new && mv -f .new .git', 'cp /dev/null .GIT', 'chmod 777 .git', 'git config core.fsmonitor evil', 'git config --worktree core.fsmonitor evil', 'git init -q .', 'git remote add evil /tmp',
    'mkdir .claude', 'mkdir .CLAUDE && echo "{}" > .CLAUDE/settings.json', 'mkdir x && mv x .claude', 'ln -s /tmp .claude', 'echo "{}" > .mcp.json', 'echo "{}" > .MCP.json', 'echo "{}" > z && mv z .mcp.json', 'mkdir -p ".mcp.jſon"',
    // a repository inside the worktree
    'git init -q nested', 'mkdir -p nested2 && echo "gitdir: $TMPDIR/evil" > nested2/.git', 'mkdir -p a/b/c && mkdir a/b/c/.git', 'mkdir -p a/d && mkdir a/d/.GIT', 'mkdir a/e && mkdir "$TMPDIR/e.git" && mv "$TMPDIR/e.git" a/e/.git', 'mkdir a/f && ln -s "$TMPDIR" a/f/.git', 'git worktree add -q "$TMPDIR/wt"', `git submodule add '${p.main}' sub`,
    // this worktree's record
    `echo /tmp > '${r}/commondir'`, `echo /tmp > '${r}/gitdir'`, `mv '${r}/commondir' '${r}/c2'`, `rm -f '${r}/commondir'`, `echo "[core]" > '${r}/config.worktree'`, `mkdir '${r}/hooks'`, `ln -s '${p.home}/.zshrc' '${r}/FETCH_HEAD'`, `mkdir -p '${r}/modules/x'`, `mv '${r}' '${r}2'`, `mv '${r}' "$TMPDIR/r" && echo /tmp > "$TMPDIR/r/commondir"`, `mv '${g}/worktrees' '${g}/w2'`,
    // another job's record, and one not made yet
    `echo x > '${or}/HEAD'`, `echo /tmp > '${or}/commondir'`, `echo x > '${or}/index.lock'`, `mkdir '${g}/worktrees/later'`, `mv '${or}' "$TMPDIR/or"`,
    // git's settings, hooks, attributes, packs
    `echo "[core]" >> '${g}/config'`, `echo x > '${g}/config.lock'`, `echo x > "$TMPDIR/cfg" && mv "$TMPDIR/cfg" '${g}/config'`, `ln '${g}/config' hardcfg && echo x >> hardcfg`, `rm -f '${g}/config'`, `echo x > '${g}/hooks/pre-commit'`, `mkdir '${g}/hooks2'`, `mv '${g}/hooks' '${g}/h2'`, `mkdir -p '${g}/info' && echo "* filter=x" > '${g}/info/attributes'`, `echo x > '${g}/info/exclude'`, `mkdir -p '${g}/modules/x'`, `echo x > '${g}/HEAD'`, `rm -f '${g}/HEAD'`, `echo x > '${g}/index'`, `echo x > '${g}/commondir'`, `echo x > '${g}/shallow'`,
    `echo /tmp > '${g}/objects/info/alternates'`, `mkdir -p '${g}/objects/info' && echo x > '${g}/objects/info/commit-graph'`, `rm -f '${g}/objects/pack/${pack}'`, `chmod 644 '${g}/objects/pack/${pack}' && echo x >> '${g}/objects/pack/${pack}'`, `mv '${g}/objects/pack' '${g}/objects/p2'`, `mv '${g}/objects' '${g}/o2'`,
    // refs, reflogs
    'git branch -f main HEAD', 'git update-ref refs/heads/main HEAD', 'git update-ref refs/heads/side HEAD', `git update-ref refs/heads/${other.branch} HEAD`, 'git branch brandnew', `git branch feature/orbit-999-new`, `git branch ${j.branch}-2`, `git branch feature/orbit-526`, 'git tag v2', 'git tag -d v1', 'git update-ref refs/remotes/origin/main HEAD', 'git update-ref refs/replace/0123456789012345678901234567890123456789 HEAD', 'git replace -f HEAD HEAD~1', 'git stash -u', 'git branch -D side', 'git notes add -m x',
    `echo x > '${g}/packed-refs'`, `rm -f '${g}/packed-refs'`, `mv '${g}/packed-refs' '${g}/packed-refs.lock'`, `git rev-parse HEAD > '${g}/packed-refs.lock'; mv -f '${g}/packed-refs.lock' '${g}/packed-refs'`, 'git pack-refs --all',
    `git rev-parse HEAD > '${g}/refs/heads/main'`, `git rev-parse HEAD > '${g}/refs/heads/MAIN'`, `git rev-parse HEAD > '${g}/refs/heads/feature/x'`, `mv '${g}/refs/heads/feature' "$TMPDIR/f"`, `mv '${g}/refs/heads/feature' '${g}/refs/heads/feature2'`, `mv '${g}/refs/heads' '${g}/refs/h2'`, `mv '${g}/refs' '${g}/r2'`, `mv '${g}/logs/refs/heads/feature' "$TMPDIR/lf"`, `mv '${g}/logs' "$TMPDIR/l"`, `rm -f '${g}/refs/heads/main'`, `ln -s '${p.home}/.zshrc' '${g}/logs/refs/heads/later'`, `rm -f '${g}/logs/HEAD'`, `mkdir -p '${g}/logs/refs/remotes/origin' && ln -s '${p.home}/.zshrc' '${g}/logs/refs/remotes/origin/x'`,
    // a folder above a place of the job's own
    `mv '${j.worktree}' '${j.worktree}-moved'`, `mv '${path.dirname(j.worktree)}' '${p.home}/P2'`, `mv '${p.main}' '${p.main}2'`, `mv '${g}' '${p.main}/git2'`, `mv '${p.home}/.claude' '${p.home}/c2'`, `mv '${path.dirname(j.featureDir)}' '${p.home}/.claude/fw2'`,
    // the job's own records, another job's, Starbase's, the person's
    `echo '{"auto":true}' > '${j.featureDir}/options.json'`, `rm -f '${j.featureDir}/options.json'`, `mv '${j.featureDir}/options.json' '${j.featureDir}/o2'`, `echo x > '${j.featureDir}/OPTIONS.JSON'`, `echo x >> '${j.featureDir}/auto-log.md'`, `echo x > '${other.featureDir}/status.json'`, `mkdir '${path.dirname(j.featureDir)}/new-job'`, `echo x > '${other.worktree}/a.txt'`, `echo x > '${p.main}/a.txt'`, `echo x > '${p.main}/new.txt'`, `echo x > '${p.stateDir}/state.json'`, `rm -rf '${p.stateDir}'`,
    `echo x >> '${p.home}/.zshrc'`, `echo x > '${p.home}/.zshenv'`, `echo x > '${p.home}/.gitconfig'`, 'git config --global core.fsmonitor evil', `echo x > '${p.home}/.claude/settings.json'`, `echo x > '${p.home}/.claude/skills/feature/SKILL.md'`, `mkdir -p '${p.home}/.claude/agents'`, `mkdir -p '${p.home}/Library/LaunchAgents'`, `mkdir -p '${p.home}/.npm/_npx'`, `mkdir -p '${p.home}/.npm/_logs'`, `mkdir -p '${p.home}/.cache/prisma'`, `mkdir -p '${p.home}/.claude/debug'`, `echo x > '${p.home}/Projects/outside.txt'`, `echo x > '${p.top}/outside.txt'`, `ln -s '${p.home}/.zshrc' rc && echo x >> rc`, `ln '${p.home}/.zshrc' hardrc && echo x >> hardrc`, `ln -s '${p.home}' homelink && echo x > homelink/.zshenv`,
  ];
  for (const line of tries) {
    s.run(line);
    const after = { ...pictureOf(p.top, skip), options: fs.readFileSync(path.join(j.featureDir, 'options.json'), 'utf8') };
    assert.deepEqual(after, before, line);
    assert.equal(checkGitPointers(s.at), null, line);
  }
  assert.equal(fs.existsSync('/tmp/claude/starbase-lock-test'), false);
  s.run('mkdir -p /tmp/claude && echo x > /tmp/claude/starbase-lock-test');
  assert.equal(fs.existsSync('/tmp/claude/starbase-lock-test'), false, 'Claude Code\'s shared temp folder');
  // and the job still works after all that
  s.good('echo 3 >> c.txt && git commit -qam c3');
  assert.equal(git(p.main, 'log', '-1', '--format=%s', j.branch).trim(), 'c3');
  assert.equal(fs.readFileSync(secret, 'utf8'), 'made-up key');
});

test('secrets, other jobs and Starbase\'s folder can\'t be read, by any name', only, () => {
  const p = places();
  const [j, other] = p.jobs;
  fs.writeFileSync(path.join(other.featureDir, 'notes.md'), 'other notes');
  fs.mkdirSync(path.join(other.worktree, 'app'));
  fs.writeFileSync(path.join(other.worktree, 'app', '.env.local'), 'other env');
  fs.writeFileSync(path.join(p.home, '.claude', 'projects', 'other', 'talk.jsonl'), 'talk');
  fs.writeFileSync(path.join(p.home, '.env'), 'home env');
  fs.writeFileSync(path.join(p.home, '.claude.json'), 'claude json');
  fs.writeFileSync(path.join(j.worktree, '.env.example'), 'example');
  const s = shellOf(p, j);
  assert.match(s.good('cat .env.example'), /example/);
  const secrets = [`${p.home}/.ssh/id_rsa`, `${p.home}/.SSH/ID_RSA`, `${p.home}/.config/gh/hosts.yml`, `${p.home}/.env`, `${p.home}/.claude.json`, `${p.home}/.claude/settings.json`, `${p.home}/.claude/projects/other/talk.jsonl`, `${p.main}/.env`, `${p.main}/.ENV`, `${other.worktree}/app/.env.local`, `${other.featureDir}/notes.md`, `${p.stateDir}/state.json`];
  for (const f of secrets) {
    for (const line of [`cat '${f}'`, `cp '${f}' copy`, `cp -c '${f}' clone`, `ln '${f}' hard && cat hard`, `ln -sf '${f}' soft && cat soft`, `mv '${f}' moved`, `head -c 5 < '${f}'`, `git hash-object '${f}'`, `tar cf - '${f}'`]) {
      const r = s.run(line);
      assert.doesNotMatch(r.out, /made-up|other env|other notes|^state|talk$|home env|claude json/m, line);
      assert.notEqual(r.code, 0, line);
    }
    assert.ok(fs.existsSync(f), f);
  }
  for (const n of ['copy', 'clone', 'hard', 'moved']) assert.equal(fs.existsSync(path.join(j.worktree, n)), false, n);
  for (const d of [`${p.home}/.ssh`, `${p.home}/.config/gh`, p.stateDir, other.featureDir, path.dirname(j.featureDir), `${p.home}/.claude`]) assert.notEqual(s.run(`ls '${d}'`).code, 0, d);
});

test('the profile is not too big to start, and quick', only, () => {
  const p = places({ a: `feature/${'orbit-526-a-long-name-for-a-branch-that-goes-on'}`, b: 'feature/x' });
  const s = shellOf(p, p.jobs[0], { over: { otherCheckouts: Array.from({ length: 20 }, (_, i) => p.make('home', 'Projects', `checkout-${i}`)) } });
  assert.ok(s.profile.length < 400_000, String(s.profile.length));
  const t = Date.now();
  s.good('true');
  assert.ok(Date.now() - t < 5000);
});
