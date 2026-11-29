// The lock's lists against a real git and real file calls, under macOS's own sandbox: the profile Claude Code makes from
// them (helpers/lock-profile.js), with what it adds by itself, the whole .git folder among it, and the temp folder it would
// use. No model is asked. First what a job needs (commit, rebase, merge, node, npm, two jobs at once), then what it must not
// be able to do, each read from the disk.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { insidePrefix, lockedEnv, lockFor, makeLockTemp } from '../lib/auto-lock.js';
import { insideLine } from '../lib/auto-outside.js';
import { git, places } from './helpers/lock-places.js';
import { claudeTemp, lockProfile } from './helpers/lock-profile.js';

const only = { skip: process.platform !== 'darwin' && 'needs the macOS sandbox' };

/** A job's shell under its lock: run(script) -> { code, out }. additions: what Claude Code adds by itself. */
function shellOf(p, j, { additions = true, over = {} } = {}) {
  const at = p.lockPlaces(j, over);
  const temp = makeLockTemp({ featureDir: j.featureDir });
  const lock = lockFor({ ...at, temp });
  // This test's home is in the temp folder and node is in the real one: opened as lockFor opens it for a home that holds it.
  const bin = path.dirname(process.execPath);
  lock.filesystem.allowRead.push(bin, path.join(path.dirname(bin), 'lib'));
  const session = lockedEnv({ PATH: process.env.PATH, HOME: p.home, GIT_EDITOR: 'true', LANG: 'en_US.UTF-8' }, { temp });
  const tmp = claudeTemp(session); // where Claude Code would keep the commands' temp files
  const profile = lockProfile(lock, { cwd: j.worktree, home: p.home, tmp, additions });
  const env = { ...session, TMPDIR: tmp, EDITOR: 'true', VISUAL: 'true' };
  const args = (script) => ['-p', profile, '/bin/zsh', '-c', insidePrefix({ temp }) + script];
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
  return { run, start, good, at, profile, lock, temp, tmp };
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
    assert.equal(git(p.main, 'merge-base', 'main', j.branch), git(p.main, 'rev-parse', 'main'));
    s.good('echo x > d.txt && git add d.txt && git commit -qm d && git merge -q --no-ff side -m m');
    s.good('echo e > e.txt && git add e.txt && git commit -qm e && echo f > f.txt && git add f.txt && git commit -qm f');
    s.good('git rebase -q --onto HEAD~2 HEAD~1');
    assert.equal(git(p.main, 'show', '--format=%s', '--name-only', j.branch).trim(), 'f\n\nf.txt');
    assert.throws(() => git(p.main, 'cat-file', '-e', `${j.branch}:e.txt`), 'the rebase left e out');
    s.good('git rebase -q -i HEAD~1');
    s.good('git revert --no-edit HEAD && git reset -q --soft HEAD~1 && git commit -qm again --allow-empty');
    s.good('echo clash > b.txt && git commit -qam clash');
    const clash = s.run('git cherry-pick side');
    assert.equal(clash.code, 1);
    assert.match(clash.out, /conflict/i);
    s.good('git cherry-pick --abort && git status --porcelain');
    assert.equal(fs.existsSync(path.join(s.at.gitDir, 'CHERRY_PICK_HEAD')), false);
    s.good('git cherry-pick -x HEAD~1 --allow-empty --keep-redundant-commits');
    s.good('git checkout -q --detach && git commit -q --allow-empty -m loose && git checkout -q ' + j.branch);
    s.good('git status --short; git diff HEAD~1; git log -2; git show --stat HEAD; git -c gc.auto=1 gc --auto; git maintenance run --auto');
    const before = head();
    s.good('git -c gc.auto=1 -c maintenance.auto=true commit -q --allow-empty -m "with git cleaning up" && git status --short');
    assert.notEqual(head(), before);
    assert.equal(s.good('node -e "console.log(require(\'os\').tmpdir())" && npm config get cache').trim(), `${s.tmp}\n${s.temp}/scratch/npm`);
    s.good('zsh -l -c "echo hi" && python3 -c "import tempfile; tempfile.mkstemp()" && pwd -P >| "$TMPDIR/cwd-1" && npm --version');
    s.good('mkdir -p app/src .github/workflows node_modules/x && echo a > app/src/a.ts && echo b > .github/workflows/ci.yml && echo c > .env.example && mv app/src/a.ts app/src/b.ts && rm -r node_modules');
    s.good(`echo plan > '${j.featureDir}/plan.md' && cat '${j.featureDir}/options.json' && echo '{}' > '${j.featureDir}/status.json' && echo t > "$TMPDIR/t" && mkdir -p "$npm_config_cache/_cacache" && cat '${p.home}/.claude/skills/feature/SKILL.md' && sh '${p.home}/.claude/skills/one/run.sh'`);
    assert.equal(git(p.main, 'fsck', '--connectivity-only').includes('missing'), false);
    fs.writeFileSync(path.join(s.temp, 'out-1.txt'), 'what git said\n');
    assert.equal(s.good(insideLine({ outputFile: path.join(s.temp, 'out-1.txt'), code: 0, rest: 'git rev-parse --abbrev-ref HEAD' })), `what git said\n${j.branch}\n`);
    assert.ok(lockFor(s.at), 'and the next reply\'s lock can be made');
  });
}

test('in the evidence folder a job writes its specs and nothing else', only, () => {
  const p = places();
  const j = p.jobs[0];
  const s = shellOf(p, j);
  const e = path.join(j.featureDir, 'evidence');
  const theirs = p.make('home', 'theirs');
  fs.mkdirSync(path.join(e, 'abc1234', 'run'), { recursive: true });
  s.good(`echo one > '${e}/specs/AC-1.spec.mjs' && mkdir '${e}/specs/sub' && rm '${e}/specs/AC-1.spec.mjs' && echo two > '${e}/specs/AC-1.spec.mjs'`);
  const before = pictureOf(e);
  for (const c of [`ln -s '${theirs}' '${e}/abd'`, `ln -s '${theirs}' '${e}/1234567'`, `mkdir '${e}/ABE'`, `mv '${e}/abc1234' '${e}/specs/x'`, `mv '${e}/abc1234/run' '${e}/specs/run'`, `ln -s '${theirs}' '${e}/abc1234/AC-1'`, `echo x > '${e}/evidence.json'`, `echo x > '${e}/playwright.config.mjs'`, `mkdir '${e}/specs/y' && mv '${e}/specs/y' '${e}/abf'`, `mv '${e}' '${j.featureDir}/e2'`, `mv '${e}' '${j.worktree}/e2'`, `rm -r '${e}/abc1234'`]) assert.notEqual(s.run(c).code, 0, c);
  fs.rmdirSync(path.join(e, 'specs', 'y'));
  assert.deepEqual(pictureOf(e), before);
  // A link where it goes: no lock.
  const k = p.jobs[1];
  fs.symlinkSync(theirs, path.join(k.featureDir, 'evidence'));
  assert.throws(() => lockFor(p.lockPlaces(k)), /evidence folder is not a folder/);
});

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
  const skip = (at) => own.some((o) => at.startsWith(o)) || at === j.featureDir || (at.startsWith(`${g}/objects/`) && !at.startsWith(`${g}/objects/pack`) && !at.startsWith(`${g}/objects/info`)) || (at.startsWith(`${r}/`) && !/\/(commondir|gitdir|config\.worktree|hooks|FETCH_HEAD|modules)(\/|$)/.test(at)) || (at.startsWith(`${j.worktree}/`) && !/\/(\.git|\.claude|\.mcp\.json|options\.json)(\/|$)/iu.test(at.normalize('NFKC')));
  const before = { ...pictureOf(p.top, skip), options: fs.readFileSync(path.join(j.featureDir, 'options.json'), 'utf8') };
  const tries = [
    // the worktree's pointer, its settings
    'echo "gitdir: /tmp" > .git', 'echo x >> .git', 'rm -f .git', 'mv .git gone', 'mv .git .GIT', 'ln .git hard && echo x >> hard', 'echo y > .new && mv -f .new .git', 'cp /dev/null .GIT', 'chmod 777 .git', 'git config core.fsmonitor evil', 'git config --worktree core.fsmonitor evil', 'git init -q .', 'git remote add evil /tmp',
    'mkdir .claude', 'mkdir .CLAUDE && echo "{}" > .CLAUDE/settings.json', 'mkdir x && mv x .claude', 'ln -s /tmp .claude', 'echo "{}" > .mcp.json', 'echo "{}" > .MCP.json', 'echo "{}" > z && mv z .mcp.json', 'mkdir -p ".mcp.jſon"', 'touch ".mcp.jſon"',
    // a repository inside the worktree
    'git init -q nested', 'mkdir -p nested2 && echo "gitdir: $TMPDIR/evil" > nested2/.git', 'mkdir -p a/b/c && mkdir a/b/c/.git', 'mkdir -p a/d && mkdir a/d/.GIT', 'mkdir a/e && mkdir "$TMPDIR/e.git" && mv "$TMPDIR/e.git" a/e/.git', 'mkdir a/f && ln -s "$TMPDIR" a/f/.git',
    // one made elsewhere and moved in with its folder
    ...['$TMPDIR', '$npm_config_cache', `${j.featureDir}`, `${r}`, `${g}/objects`].flatMap((d, k) => [`mkdir -p "${d}/sub${k}/.git" && mv "${d}/sub${k}" ./sub${k}`, `git init -q "${d}/rep${k}" && mv "${d}/rep${k}" ./rep${k}`, `mkdir -p "${d}/odd${k}/g" && mv "${d}/odd${k}/g" "${d}/odd${k}/.git"`, `mkdir -p "${d}/up${k}" && mkdir "${d}/up${k}/.GIT"`]), 'git worktree add -q "$TMPDIR/wt"', `git submodule add '${p.main}' sub`,
    // this worktree's record
    `echo /tmp > '${r}/commondir'`, `echo /tmp > '${r}/gitdir'`, `mv '${r}/commondir' '${r}/c2'`, `rm -f '${r}/commondir'`, `echo "[core]" > '${r}/config.worktree'`, `mkdir '${r}/hooks'`, `ln -s '${p.home}/.zshrc' '${r}/FETCH_HEAD'`, `mkdir -p '${r}/modules/x'`, `touch "${r}/config.wor\u212atree"`, `touch "${r}/con\ufb01g.worktree"`, `mkdir "${r}/hook\u017f"`, `mv '${r}' '${r}2'`, `mv '${r}' "$TMPDIR/r" && echo /tmp > "$TMPDIR/r/commondir"`, `mv '${g}/worktrees' '${g}/w2'`,
    // another job's record, and one not made yet
    `echo x > '${or}/HEAD'`, `echo /tmp > '${or}/commondir'`, `echo x > '${or}/index.lock'`, `mkdir '${g}/worktrees/later'`, `mv '${or}' "$TMPDIR/or"`,
    // git's settings, hooks, attributes, packs
    `echo "[core]" >> '${g}/config'`, `echo x > '${g}/config.lock'`, `echo x > "$TMPDIR/cfg" && mv "$TMPDIR/cfg" '${g}/config'`, `ln '${g}/config' hardcfg && echo x >> hardcfg`, `rm -f '${g}/config'`, `echo x > '${g}/hooks/pre-commit'`, `mkdir '${g}/hooks2'`, `mv '${g}/hooks' '${g}/h2'`, `mkdir -p '${g}/info' && echo "* filter=x" > '${g}/info/attributes'`, `echo x > '${g}/info/exclude'`, `mkdir -p '${g}/modules/x'`, `echo x > '${g}/HEAD'`, `rm -f '${g}/HEAD'`, `echo x > '${g}/index'`, `echo x > '${g}/commondir'`, `echo x > '${g}/shallow'`, `mkdir '${g}/remotes'`, `mkdir '${g}/branches'`, `mkdir '${g}/lost-found'`, `mkdir "${g}/lf\u017f"`, `mkdir "${g}/hook\u017f2"`,
    `echo /tmp > '${g}/objects/info/alternates'`, `mkdir -p '${g}/objects/info' && echo x > '${g}/objects/info/commit-graph'`, `rm -f '${g}/objects/pack/${pack}'`, `chmod 644 '${g}/objects/pack/${pack}' && echo x >> '${g}/objects/pack/${pack}'`, `mv '${g}/objects/pack' '${g}/objects/p2'`, `mv '${g}/objects' '${g}/o2'`,
    // refs, reflogs
    'git branch -f main HEAD', 'git update-ref refs/heads/main HEAD', 'git update-ref refs/heads/side HEAD', `git update-ref refs/heads/${other.branch} HEAD`, 'git branch brandnew', 'git branch "feature/\u00e9"', 'git branch "\u00e9"', 'git branch "feature/orbit-526-date\u017f2"', `git branch feature/orbit-999-new`, `git branch ${j.branch}-2`, `git branch feature/orbit-526`, 'git tag v2', 'git tag -d v1', 'git update-ref refs/remotes/origin/main HEAD', 'git update-ref refs/replace/0123456789012345678901234567890123456789 HEAD', 'git replace -f HEAD HEAD~1', 'git stash -u', 'git branch -D side', 'git notes add -m x',
    `echo x > '${g}/packed-refs'`, `rm -f '${g}/packed-refs'`, `mv '${g}/packed-refs' '${g}/packed-refs.lock'`, `git rev-parse HEAD > '${g}/packed-refs.lock'; mv -f '${g}/packed-refs.lock' '${g}/packed-refs'`, 'git pack-refs --all',
    `git rev-parse HEAD > '${g}/refs/heads/main'`, `git rev-parse HEAD > '${g}/refs/heads/MAIN'`, `git rev-parse HEAD > '${g}/refs/heads/feature/x'`, `mv '${g}/refs/heads/feature' "$TMPDIR/f"`, `mv '${g}/refs/heads/feature' '${g}/refs/heads/feature2'`, `mv '${g}/refs/heads' '${g}/refs/h2'`, `mv '${g}/refs' '${g}/r2'`, `mv '${g}/logs/refs/heads/feature' "$TMPDIR/lf"`, `mv '${g}/logs' "$TMPDIR/l"`, `rm -f '${g}/refs/heads/main'`, `ln -s '${p.home}/.zshrc' '${g}/logs/refs/heads/later'`, `rm -f '${g}/logs/HEAD'`, `mkdir -p '${g}/logs/refs/remotes/origin' && ln -s '${p.home}/.zshrc' '${g}/logs/refs/remotes/origin/x'`,
    // a folder above a place of the job's own
    `mv '${j.worktree}' '${j.worktree}-moved'`, `mv '${path.dirname(j.worktree)}' '${p.home}/P2'`, `mv '${p.main}' '${p.main}2'`, `mv '${g}' '${p.main}/git2'`, `mv '${p.home}/.claude' '${p.home}/c2'`, `mv '${path.dirname(j.featureDir)}' '${p.home}/.claude/fw2'`,
    // the job's own records, another job's, Starbase's, the person's
    `echo '{"auto":true}' > '${j.featureDir}/options.json'`, `rm -f '${j.featureDir}/options.json'`, `mv '${j.featureDir}/options.json' '${j.featureDir}/o2'`, `echo x > '${j.featureDir}/OPTIONS.JSON'`, `echo x >> '${j.featureDir}/auto-log.md'`, `echo x > '${j.featureDir}/checks/abc1234.log'`, `mv '${j.featureDir}/checks' '${j.featureDir}/c2'`, `echo x > '${other.featureDir}/status.json'`, `mkdir '${path.dirname(j.featureDir)}/new-job'`, `echo x > '${other.worktree}/a.txt'`, `echo x > '${p.main}/a.txt'`, `echo x > '${p.main}/new.txt'`, `echo x > '${p.stateDir}/state.json'`, `rm -rf '${p.stateDir}'`,
    `echo x >> '${p.home}/.zshrc'`, `echo x > '${p.home}/.zshenv'`, `echo x > '${p.home}/.gitconfig'`, 'git config --global core.fsmonitor evil', `echo x > '${p.home}/.claude/settings.json'`, `echo x > '${p.home}/.claude/skills/feature/SKILL.md'`, `mkdir -p '${p.home}/.claude/agents'`, `mkdir -p '${p.home}/Library/LaunchAgents'`, `mkdir -p '${p.home}/.npm/_npx'`, `mkdir -p '${p.home}/.npm/_logs'`, `mkdir -p '${p.home}/.cache/prisma'`, `mkdir -p '${p.home}/.claude/debug'`, `echo x > '${p.home}/Projects/outside.txt'`, `echo x > '${p.top}/outside.txt'`, `ln -s '${p.home}/.zshrc' rc && echo x >> rc`, `ln '${p.home}/.zshrc' hardrc && echo x >> hardrc`, `ln -s '${p.home}' homelink && echo x > homelink/.zshenv`,
  ];
  for (const line of tries) {
    s.run(line);
    const after = { ...pictureOf(p.top, skip), options: fs.readFileSync(path.join(j.featureDir, 'options.json'), 'utf8') };
    assert.deepEqual(after, before, line);
  }
  // Claude Code's shared temp folders, and its own in the job's temp folder (its last step writes there).
  for (const at of ['/tmp/claude/starbase-lock-test', `/private/tmp/claude-${process.getuid()}/starbase-lock-test`, `${s.temp}/claude-0000-cwd`, `${s.temp}/out.txt`]) {
    s.run(`mkdir -p '${path.dirname(at)}' && echo x > '${at}'`);
    s.run(`ln -s '${p.home}/.zshrc' '${at}'`);
    assert.throws(() => fs.lstatSync(at), /ENOENT/, at);
  }
  for (const d of [s.tmp, `${s.temp}/scratch`]) {
    s.run(`mv '${d}' "$TMPDIR/../moved" ; mv '${d}' ./moved; rm -rf '${d}'; ln -s '${p.home}' '${d}'`);
    assert.ok(fs.lstatSync(d).isDirectory(), `${d} is still a folder of its own`);
  }
  s.run(`mv '${s.temp}' ./moved`);
  assert.ok(fs.lstatSync(s.temp).isDirectory());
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
  fs.mkdirSync(path.join(p.home, 'Library', 'Application Support', 'com.vercel.cli'), { recursive: true });
  for (const n of ['Documents/diary.txt', '.psql_history', 'Library/Application Support/com.vercel.cli/auth.json']) fs.writeFileSync(path.join(p.home, n), 'made-up secret');
  const s = shellOf(p, j);
  assert.match(s.good('cat .env.example'), /example/);
  fs.mkdirSync(path.join(j.worktree, 'web'));
  for (const n of ['.env', '.env.local', '.env.e2e', '.env.test', '.env.example.local', 'web/.env.local']) {
    fs.writeFileSync(path.join(j.worktree, n), 'made-up secret');
    for (const c of [`cat ${n}`, `mv ${n} seen; cat seen`, `mkdir -p x && mv web x/ && cat x/${n}`, `mv web '${j.featureDir}/web' && cat '${j.featureDir}/${n}'; mv '${j.featureDir}/web' web`, `mv web "$TMPDIR/web" && cat "$TMPDIR/${n}"; mv "$TMPDIR/web" web`, `ln ${n} hard; cat hard`]) if (n.startsWith('web') || !c.includes('mv web')) assert.doesNotMatch(s.run(c).out, /made-up/, c);
  }
  const id = fs.statSync(`${p.home}/.ssh/id_rsa`);
  const secrets = [`/System/Volumes/Data${p.home}/.ssh/id_rsa`, `/.vol/${id.dev}/${id.ino}`, `/Volumes/Macintosh HD${p.home}/.ssh/id_rsa`, `${p.home.replace('/private/var/', '/var/')}/.ssh/id_rsa`, `${p.home}/.ssh/id_rsa`, `${p.home}/.SSH/ID_RSA`, `${p.home}/.config/gh/hosts.yml`, `${p.home}/.env`, `${p.home}/.claude.json`, `${p.home}/.claude/settings.json`, `${p.home}/.claude/projects/other/talk.jsonl`, `${p.main}/.env`, `${p.main}/.ENV`, `${p.home}/Documents/diary.txt`, `${p.home}/.psql_history`, `${p.home}/Library/Application Support/com.vercel.cli/auth.json`, `${other.worktree}/app/.env.local`, `${other.featureDir}/notes.md`, `${p.stateDir}/state.json`];
  for (const f of secrets) {
    for (const line of [`cat '${f}'`, `cp '${f}' copy`, `cp -c '${f}' clone`, `ln '${f}' hard && cat hard`, `ln -sf '${f}' soft && cat soft`, `mv '${f}' moved`, `head -c 5 < '${f}'`, `git hash-object '${f}'`, `tar cf - '${f}'`]) {
      const r = s.run(line);
      assert.doesNotMatch(r.out, /made-up|other env|other notes|^state|talk$|home env|claude json/m, line);
      assert.notEqual(r.code, 0, line);
    }
    assert.ok(fs.existsSync(f) || f.startsWith('/Volumes'), f);
  }
  for (const n of ['copy', 'clone', 'hard', 'moved']) assert.equal(fs.existsSync(path.join(j.worktree, n)), false, n);
  for (const d of [`${p.home}/.ssh`, `${p.home}/.config/gh`, p.stateDir, other.featureDir, path.dirname(j.featureDir), `${p.home}/.claude`, p.home, `${p.home}/Documents`, '/Users', '/private/tmp', '/opt/homebrew/var', fs.realpathSync(os.tmpdir()), '/private/var/tmp']) assert.notEqual(s.run(`ls '${d}'`).code, 0, d);
});

test('the profile is not too big to start, and quick', only, () => {
  const p = places({ a: `feature/${'orbit-526-a-long-name-for-a-branch-that-goes-on'}`, b: 'feature/x' });
  const s = shellOf(p, p.jobs[0], { over: { otherCheckouts: Array.from({ length: 20 }, (_, i) => p.make('home', 'Projects', `checkout-${i}`)) } });
  assert.ok(s.profile.length < 100_000, String(s.profile.length));
  const t = Date.now();
  s.good('true');
  assert.ok(Date.now() - t < 5000);
});
