// What a locked job does on the network (lib/auto-outside.js): how a line is read, what Starbase runs for it and what it
// refuses. The remotes are named as they would be (github.com) and answered by a folder of this test; gh is never started.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { insideLine, outsideEnv, parseOutside, runOutside, runProgram } from '../lib/auto-outside.js';
import { git, places } from './helpers/lock-places.js';

const only = { skip: process.platform === 'win32' && 'the lock is macOS\'s' };
const at = { cwd: '/wt' };
const step = (line) => { const r = parseOutside(line, at); assert.ok(r?.steps, `${line}: ${JSON.stringify(r)}`); return r; };

// ---------- reading the line ----------

test('a line with no network git and no gh is the lock\'s own', () => {
  for (const line of [
    '', '   ', undefined, 7, 'npm ci', 'cd app', 'cd /wt && npm test', 'git status', 'git commit -m "x"', 'git rebase moxie/main', 'git log --oneline | head -5', 'git -C /wt diff', 'node -e "1"', 'a || b; c &', '(cd x && y)', 'for i in 1 2; do echo $i; done',
    'echo gh', 'grep -rn gh src', 'grep -rn "gh pr create" docs', "echo 'git push origin x'", 'git commit -m "git push later"', 'git commit -m "$(cat <<\'EOF\'\ngit push origin main\ngh pr merge 1\nEOF\n)"', 'git log --grep=fetch', 'rg "git fetch|gh api" .', 'cat > notes.md <<\'EOF\'\ngh pr create\ngit push\nEOF', 'ls gh', 'which gh', 'node gh.js', 'npm run fetch', './gh-tool', 'ghost --x', 'git fetch-pack x', 'git config alias.push x', 'echo "see `date`"',
  ]) assert.equal(parseOutside(line, at), null, String(line).slice(0, 80));
});

test('the steps of a line, and what is left of it for the lock', () => {
  const one = (line, program, args, cwd = '/wt', rest = null) => assert.deepEqual(step(line), { steps: [{ program, args, cwd }], rest }, line);
  one('git fetch moxie main', 'git', ['fetch', 'moxie', 'main']);
  one('  git fetch moxie main\n', 'git', ['fetch', 'moxie', 'main']);
  one('cd /wt/app && git push -u origin feature/x 2>&1', 'git', ['push', '-u', 'origin', 'feature/x'], '/wt/app');
  one('cd app && cd .. && git ls-remote origin', 'git', ['ls-remote', 'origin']);
  one('git -C /wt --no-pager push origin HEAD', 'git', ['push', 'origin', 'HEAD']);
  one('git -C app push origin HEAD', 'git', ['push', 'origin', 'HEAD'], '/wt/app');
  for (const tail of ['| cat', '2>&1 | cat', '| tail -5', '2>&1 | tail -n 20', '| head -n20', '| head', '2>/dev/null', '>/dev/null 2>&1', '2>&1 | cat | tail -3']) one(`gh pr checks 331 ${tail}`, 'gh', ['pr', 'checks', '331']);
  one('gh pr create --title "A \\"b\\" \\$5" --body \'c `d` $e\'', 'gh', ['pr', 'create', '--title', 'A "b" $5', '--body', 'c `d` $e']);
  one('gh pr create --title x --body "$(cat <<\'EOF\'\nIt\'s `code`, $money and "quotes"\n\n- a ) b && c\nEOF\n)"', 'gh', ['pr', 'create', '--title', 'x', '--body', 'It\'s `code`, $money and "quotes"\n\n- a ) b && c']);
  one('gh pr create --body "$(cat <<"EOF"\nx\nEOF\n)"', 'gh', ['pr', 'create', '--body', 'x']);
  one('gh pr create \\\n  --title "two\nlines" \\\n  --base feature/x', 'gh', ['pr', 'create', '--title', 'two\nlines', '--base', 'feature/x']);
  one('gh pr view 1 && npm test', 'gh', ['pr', 'view', '1'], '/wt', 'npm test');
  one('git fetch moxie main && git rebase moxie/main && npm test | tail -3; echo $?', 'git', ['fetch', 'moxie', 'main'], '/wt', 'git rebase moxie/main && npm test | tail -3; echo $?');
  one('cd "/w t/it\'s" && git fetch moxie main && git rebase moxie/main', 'git', ['fetch', 'moxie', 'main'], '/w t/it\'s', 'cd \'/w t/it\'\\\'\'s\' && git rebase moxie/main');
  one('git fetch moxie main && (git rebase moxie/main || true)', 'git', ['fetch', 'moxie', 'main'], '/wt', '(git rebase moxie/main || true)');
  assert.deepEqual(step('git fetch moxie main && cd app && gh pr list && echo done'), { steps: [{ program: 'git', args: ['fetch', 'moxie', 'main'], cwd: '/wt' }, { program: 'gh', args: ['pr', 'list'], cwd: '/wt/app' }], rest: 'cd \'/wt/app\' && echo done' });
  assert.equal(step('cd /wt && git fetch moxie main').rest, null);
});

test('a line with one that Starbase can\'t run as written is refused, in words the crew can act on', () => {
  for (const line of [
    'npm test && git push origin x', 'git commit -m x && git push origin x', 'git add .; git push origin x', 'git fetch moxie main; git rebase moxie/main', 'git fetch moxie main\ngit rebase moxie/main', 'git fetch moxie main || true', 'git fetch moxie main &', 'git fetch moxie main &&', 'git fetch moxie main && npm test && git push origin x',
    'gh api repos/o/r | jq .x', 'gh pr list | grep x', 'gh pr view 1 | tee out', 'git fetch moxie | tail -f', 'gh pr list | head -c 5', 'gh pr view 1 > out.txt', 'gh pr view 1 >> out.txt', 'git push origin x 2>err', 'gh pr create --body-file - < body.md',
    'git push origin $(git branch --show-current)', 'git push origin "$BRANCH"', 'git push origin `cat b`', 'gh pr create --body "costs $5"', 'gh pr create --body "$(cat body.md)"', 'gh pr create --body "$(cat <<EOF\n$(id)\nEOF\n)"', 'gh pr create --body "$(cat <<\'EOF\'\na\nEOF\ntouch /x\nEOF\n)"', 'gh pr create --body "a "$(cat <<\'EOF\'\n--web\nEOF\n)""',
    'GIT_SSH_COMMAND=evil git push origin x', 'env git push origin x', 'sudo gh pr list', 'timeout 60 git fetch moxie', 'command gh pr list', '(git push origin x)', '{ gh pr list; }', 'if true; then git fetch moxie; fi', 'x=$(gh pr list)', 'echo "$(gh auth token)"', 'echo `gh auth token`', 'for i in 1 2; do gh pr view $i; done', '/opt/homebrew/bin/gh pr list', 'git push origin {a,b}', 'git push origin ~/x', 'git push origin x*', 'gh pr list # x', 'cd ~/x && git fetch moxie', 'cd a b && git push origin x', 'git push origin "x', "gh pr list 'x",
    'git -c core.sshCommand=evil push origin x', 'git --git-dir=/x fetch moxie', 'git --exec-path=/wt fetch moxie', 'git pull', 'git pull --rebase moxie main', 'git clone https://github.com/o/r', 'cat <<EOF\n$(gh auth token)\nEOF\ngh pr list', 'git push origin x\0', 'git push origin x\r',
  ]) {
    const r = parseOutside(line, at);
    assert.ok(typeof r?.refused === 'string' && !r.steps, `${line.slice(0, 80)}: ${JSON.stringify(r)}`);
    assert.match(r.refused, /^Run git fetch, git push and gh each on a line of their own: /);
    assert.doesNotMatch(r.refused, /[—–]/);
  }
  assert.match(parseOutside('git pull moxie main', at).refused, /git pull is git fetch and then git merge or git rebase/);
  assert.equal(parseOutside('cd app && gh pr list', {}).refused?.includes('the folder it runs in is not known'), true);
});

test('a line over 20,000 letters is refused, before anything in it is looked at', () => {
  for (const line of [`echo ${'a'.repeat(20_000)}`, `gh pr create --body ${'a'.repeat(20_001)}`, `cat > f <<'EOF'\n${'x\n'.repeat(10_001)}EOF`]) {
    const r = parseOutside(line, at);
    assert.match(r.refused, /longer than 20,000/);
    assert.doesNotMatch(r.refused, /[—–]/);
  }
});

test('no line takes long to read, whatever is repeated in it', () => {
  const parts = ['-C ', '-c ', '-a ', 'git ', 'git -C ', 'git -C -C ', ';git -a', '\n', '\t', ' ', ';', ';;', '&', '(', '$(', '`', '{', '"', "'", '\\', '\\\n', '<<a\n', "<<'EOF'\n", '<<a b\n ', '\n\n EOF', 'a=', ';a=', 'a=b ', ';a=b c', ';x/', 'x/', 'env ', 'then ', 'timeout 1 ', '! ', '"$(cat <<\'EOF\'\n', '\nEOF\n)', '2>&1 ', '| cat ', '&& cd a ', '"\\', '$(gh', 'a|'];
  for (const part of parts) {
    for (const [head, tail] of [['', ''], ['git ', ' x'], ['git fetch moxie && ', ''], ['x ', ' gh'], ['gh pr list ', ''], ['cat <<a', '\nb']]) {
      const line = `${head}${part.repeat(Math.floor(19_000 / part.length))}${tail}`;
      const t = process.hrtime.bigint();
      parseOutside(line, at);
      const ms = Number(process.hrtime.bigint() - t) / 1e6;
      assert.ok(ms < 1000, `${JSON.stringify(head + part)} … took ${Math.round(ms)} ms`);
    }
  }
});

test('what the call is rewritten to: the saved output, the rest only after a success, else the steps\' own ending', only, () => {
  const p = places();
  const file = path.join(p.top, 'it\'s out.txt');
  fs.writeFileSync(file, 'what git said\n');
  const ran = (o) => { const r = spawnSync('/bin/zsh', ['-f', '-c', insideLine({ outputFile: file, ...o })], { encoding: 'utf8' }); return [r.status, r.stdout]; };
  assert.deepEqual(ran({ code: 0 }), [0, 'what git said\n']);
  assert.deepEqual(ran({ code: 0, rest: 'echo more && exit 4' }), [4, 'what git said\nmore\n']);
  assert.deepEqual(ran({ code: 3, rest: 'echo more' }), [3, 'what git said\n']);
  assert.deepEqual(ran({ code: 128 }), [128, 'what git said\n']);
  for (const code of [-1, 999, null, undefined, 'x']) assert.deepEqual(ran({ code })[0], 1, String(code));
  for (const outputFile of [undefined, '', 'rel']) assert.throws(() => insideLine({ outputFile, code: 0 }), /no path/);
});

// ---------- running it ----------

/** A job, its fork and the org's repository as github.com remotes, answered by two bare folders of this test's. */
function job() {
  const p = places();
  const [j] = p.jobs;
  const bare = (name) => { const d = path.join(p.top, `${name}.git`); git(p.main, 'clone', '-q', '--bare', '--single-branch', '-b', 'main', p.main, d); return d; };
  const fork = bare('fork');
  const org = bare('org');
  git(p.main, 'remote', 'add', 'origin', 'https://github.com/me/r.git');
  git(p.main, 'remote', 'add', 'moxie', 'git@github.com:Org/r.git');
  const emptyDir = p.make('starbase', 'empty');
  const bodyDir = p.make('bodies');
  fs.chmodSync(bodyDir, 0o700);
  const marker = path.join(p.top, 'escaped');
  const calls = [];
  // The real git, its github addresses answered by the folders above; anything but git is only written down.
  const exec = async (file, args, o) => {
    const body = args.find((x) => x.startsWith('--body-file='))?.slice('--body-file='.length);
    calls.push({ file, args, ...o, ...(body ? { body, mode: fs.lstatSync(body).mode & 0o777, text: fs.readFileSync(body, 'utf8') } : {}) });
    if (file !== 'git') return { code: 0, stdout: '', output: `ran ${file}\n` };
    const n = Number(o.env.GIT_CONFIG_COUNT);
    const answered = ['fetch', 'push', 'ls-remote'].includes(args[0]) ? { [`GIT_CONFIG_KEY_${n}`]: `url.file://${fork}.insteadOf`, [`GIT_CONFIG_VALUE_${n}`]: 'https://github.com/me/r.git', [`GIT_CONFIG_KEY_${n + 1}`]: `url.file://${org}.insteadOf`, [`GIT_CONFIG_VALUE_${n + 1}`]: 'git@github.com:Org/r.git', [`GIT_CONFIG_KEY_${n + 2}`]: 'protocol.file.allow', [`GIT_CONFIG_VALUE_${n + 2}`]: 'always', GIT_CONFIG_COUNT: String(n + 3) } : {};
    const r = spawnSync(file, args, { cwd: o.cwd, env: { ...o.env, ...answered }, encoding: 'utf8' });
    return { code: r.status, stdout: r.stdout, output: `${r.stdout}${r.stderr}` };
  };
  const l = p.lockPlaces(j);
  const opts = { places: { worktree: j.worktree, featureDir: j.featureDir, gitDir: l.gitDir, gitCommonDir: l.gitCommonDir, home: p.home }, forkRemote: 'origin', forkOwner: 'me', orgRepo: 'Org/r', branch: j.branch, emptyDir, bodyDir, exec };
  const run = (line, over = {}) => runOutside({ ...opts, ...over, steps: typeof line === 'string' ? parseOutside(line, { cwd: j.worktree }).steps : line });
  const commit = (text) => { fs.writeFileSync(path.join(j.worktree, 'c.txt'), text); git(j.worktree, 'add', 'c.txt'); git(j.worktree, 'commit', '-qm', text); return git(j.worktree, 'rev-parse', 'HEAD').trim(); };
  return { p, j, l, fork, org, emptyDir, bodyDir, marker, calls, run, opts, commit };
}
const tip = (bare, branch) => { try { return git(bare, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`).trim(); } catch { return null; } };
const ranGh = (s) => s.calls.filter((c) => c.file === 'gh').map((c) => c.args);

test('the environment is made here: nothing of the caller\'s but who and where the person is', () => {
  const env = outsideEnv({ home: '/h', base: { PATH: '/evil', HOME: '/evil', USER: 'me', SSH_AUTH_SOCK: '/s', GIT_DIR: '/x', GIT_SSH_COMMAND: 'evil', GIT_CONFIG_GLOBAL: '/x', GH_HOST: 'evil', GH_TOKEN: 't', GH_CONFIG_DIR: '/x', TMPDIR: '/x', XDG_CACHE_HOME: '/x', NODE_OPTIONS: 'x', DYLD_INSERT_LIBRARIES: 'x' } });
  assert.deepEqual(Object.keys(env).filter((k) => !/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)).sort(), ['BROWSER', 'GH_BROWSER', 'GH_EDITOR', 'GH_NO_UPDATE_NOTIFIER', 'GH_PAGER', 'GH_PROMPT_DISABLED', 'GIT_CONFIG_COUNT', 'GIT_EDITOR', 'GIT_NO_REPLACE_OBJECTS', 'GIT_OPTIONAL_LOCKS', 'GIT_PAGER', 'GIT_TERMINAL_PROMPT', 'HOME', 'LANG', 'NO_COLOR', 'PAGER', 'PATH', 'SSH_ASKPASS_REQUIRE', 'SSH_AUTH_SOCK', 'USER']);
  assert.equal(env.PATH, '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin');
  assert.equal(env.HOME, '/h');
  const settings = Object.fromEntries(Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]));
  assert.equal(settings['core.hooksPath'], '/dev/null');
  assert.equal(settings['core.fsmonitor'], 'false');
  assert.equal(settings['protocol.allow'], 'never');
  assert.equal(settings['fetch.unpackLimit'], '1');
});

test('git fetch, push and ls-remote work, from the empty folder, on the repository itself', only, async () => {
  const s = job();
  const newer = path.join(s.p.top, 'newer');
  git(s.p.main, 'clone', '-q', s.org, newer);
  git(newer, '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-q', '--allow-empty', '-m', 'newer');
  git(newer, 'push', '-q', 'origin', 'HEAD:main');
  const packs = () => fs.readdirSync(path.join(s.l.gitCommonDir, 'objects', 'pack')).filter((n) => n.endsWith('.pack')).length;
  const had = packs();
  let r = await s.run('git fetch moxie main --prune -q');
  assert.equal(r.code, 0, r.output);
  assert.equal(git(s.p.main, 'rev-parse', 'refs/remotes/moxie/main').trim(), tip(s.org, 'main'));
  assert.equal(packs(), had + 1, 'what came is kept in a pack');
  assert.equal(fs.existsSync(path.join(s.l.gitDir, 'FETCH_HEAD')) || fs.existsSync(path.join(s.l.gitCommonDir, 'FETCH_HEAD')), false);
  r = await s.run('git ls-remote --heads moxie main');
  assert.match(r.output, /refs\/heads\/main/);
  const sha = s.commit('one');
  r = await s.run(`git push -u origin ${s.j.branch} 2>&1 | tail -3`);
  assert.equal(r.code, 0, r.output);
  assert.equal(tip(s.fork, s.j.branch), sha);
  for (const [k, line] of ['git push origin HEAD', `git push origin HEAD:${s.j.branch}`, `git push origin ${s.j.branch}:refs/heads/${s.j.branch}`, 'git push origin', 'git push -q origin --no-verify'].entries()) {
    const next = s.commit(`again ${k}`);
    r = await s.run(line);
    assert.equal(r.code, 0, `${line}: ${r.output}`);
    assert.equal(tip(s.fork, s.j.branch), next, line);
  }
  for (const c of s.calls) { assert.equal(c.cwd, s.emptyDir); assert.equal(c.env.GIT_DIR, s.l.gitCommonDir); assert.equal(c.env.GIT_WORK_TREE, s.emptyDir); assert.ok(!fs.existsSync(c.env.GIT_INDEX_FILE)); }
  const push = s.calls.filter((c) => c.args[0] === 'push').at(-1).args;
  assert.match(push.at(-1), new RegExp(`^[0-9a-f]{40}:refs/heads/${s.j.branch}$`));
  // Two steps in one line; the second is not run when the first fails.
  s.commit('two');
  r = await s.run('git fetch moxie main && git push origin HEAD');
  assert.equal(r.code, 0, r.output);
  const before = s.calls.length;
  r = await s.run('git fetch moxie no-such-branch && git push origin HEAD');
  assert.notEqual(r.code, 0);
  assert.equal(s.calls.slice(before).some((c) => c.args[0] === 'push'), false);
});

test('a push goes to the job\'s own branch on the fork, whatever the job\'s files say', only, async () => {
  const s = job();
  const sha = s.commit('one');
  const branchFile = path.join(s.l.gitCommonDir, 'refs', 'heads', ...s.j.branch.split('/'));
  const main = tip(s.fork, 'main');
  const unmoved = () => { assert.equal(tip(s.fork, 'main'), main); assert.equal(tip(s.fork, s.j.branch), null); assert.equal(tip(s.org, s.j.branch), null); };
  for (const line of ['git push moxie HEAD', 'git push', 'git push origin main', `git push origin ${s.j.branch}:main`, `git push origin HEAD:refs/heads/main`, `git push origin other:${s.j.branch}`, `git push origin ${s.j.branch} main`, 'git push origin :x', `git push origin ${sha}:refs/heads/x`, `git push --force origin HEAD`, 'git push -f origin HEAD', 'git push --force-with-lease origin HEAD', 'git push --mirror origin', 'git push --all origin', 'git push --tags origin HEAD', 'git push --delete origin x', 'git push origin +HEAD', 'git push --receive-pack=/x origin HEAD', 'git push --exec=/x origin HEAD', 'git push --repo=x', 'git push -o x origin HEAD', 'git push ./evil HEAD', 'git push https://github.com/me/r HEAD', 'git push file:///x HEAD', 'git push ext::sh HEAD', 'git push --signed origin HEAD', 'git push origin refs/tags/v1']) {
    const r = await s.run(line);
    assert.equal(r.code, 2, line);
    assert.match(r.output, /^Starbase did not run this: /);
    unmoved();
  }
  const odd = async (why) => { for (const line of ['git push origin HEAD', `git push origin ${s.j.branch}`, 'git push origin']) { const r = await s.run(line); assert.equal(r.code, 2, `${why}: ${line}`); unmoved(); } };
  // The branch's file says another branch, is a link, two lines, a second name of a file, or nothing.
  fs.writeFileSync(branchFile, 'ref: refs/heads/main\n'); await odd('ref: main');
  fs.writeFileSync(branchFile, `${sha}\n${sha}\n`); await odd('two lines');
  fs.writeFileSync(branchFile, ''); await odd('empty');
  fs.renameSync(branchFile, `${branchFile}.was`); fs.symlinkSync(path.join(s.l.gitCommonDir, 'refs', 'heads', 'main'), branchFile); await odd('a link');
  fs.renameSync(branchFile, `${branchFile}.link`); fs.linkSync(path.join(s.l.gitCommonDir, 'refs', 'heads', 'main'), branchFile); await odd('two names');
  fs.renameSync(branchFile, `${branchFile}.hard`); fs.writeFileSync(branchFile, `${'0'.repeat(39)}1\n`); await odd('no such commit');
  fs.writeFileSync(branchFile, `${git(s.p.main, 'rev-parse', 'HEAD^{tree}').trim()}\n`); await odd('not a commit');
  fs.writeFileSync(branchFile, `${sha}\n`);
  // HEAD on another branch, or a link.
  const head = path.join(s.l.gitDir, 'HEAD');
  const was = fs.readFileSync(head, 'utf8');
  fs.writeFileSync(head, 'ref: refs/heads/main\n'); await odd('HEAD on main');
  fs.renameSync(head, `${head}.was`); fs.symlinkSync(`${head}.was`, head); await odd('HEAD a link');
  fs.renameSync(head, `${head}.link`); fs.writeFileSync(head, was);
  // As it should be: pushed, and only there.
  const r = await s.run('git push origin HEAD');
  assert.equal(r.code, 0, r.output);
  assert.equal(tip(s.fork, s.j.branch), sha);
  assert.equal(tip(s.fork, 'main'), main);
  // A branch only in packed-refs.
  git(s.p.main, 'pack-refs', '--all');
  assert.equal((await s.run('git push origin HEAD')).code, 0);
});

test('a remote is one git knows, on github.com by git\'s own answer, and the fork is the fork owner\'s', only, async () => {
  const s = job();
  s.commit('one');
  for (const line of ['git fetch', 'git fetch --all', 'git fetch nowhere main', 'git fetch ./evil main', 'git fetch /wt/evil', 'git fetch https://github.com/o/r main', 'git fetch moxie main:x', 'git fetch moxie main:refs/remotes/moxie/main', 'git fetch moxie +main', 'git fetch moxie a..b', 'git fetch moxie refs/heads/x.lock', 'git fetch --upload-pack=/x moxie', 'git fetch --upload-p /x moxie', 'git fetch --filter=blob:none moxie', 'git fetch --unshallow moxie', 'git fetch --recurse-submodules moxie', 'git fetch --tags moxie', 'git fetch -f moxie main', 'git fetch --stdin moxie', 'git fetch --refmap=x moxie', 'git fetch -o x moxie', 'git ls-remote nowhere', 'git ls-remote', 'git ls-remote --upload-pack=x moxie', 'git ls-remote --get-url moxie', 'git ls-remote ext::sh', 'git ls-remote moxie --sort=x']) {
    const r = await s.run(line);
    assert.equal(r.code, 2, line);
    assert.equal(s.calls.some((c) => ['fetch', 'ls-remote'].includes(c.args[0])), false, line);
  }
  const url = (name, u) => git(s.p.main, 'remote', 'set-url', name, u);
  for (const u of ['https://evil.example/me/r.git', 'https://github.com.evil.example/me/r', 'https://me@github.com/me/r', 'git@evil.example:me/r', 'file:///x', '/x', 'ext::sh -c x', 'http://github.com/me/r', 'https://github.com/me/r/../../x/y', 'https://github.com/me']) {
    url('origin', u);
    for (const line of ['git push origin HEAD', 'git fetch origin', 'git ls-remote origin']) assert.equal((await s.run(line)).code, 2, `${u}: ${line}`);
  }
  url('origin', 'https://github.com/someone-else/r.git');
  assert.equal((await s.run('git push origin HEAD')).code, 2, 'not the fork owner\'s');
  url('origin', 'https://github.com/me/r.git');
  git(s.p.main, 'config', '--add', 'remote.origin.pushurl', 'https://evil.example/r');
  assert.equal((await s.run('git push origin HEAD')).code, 2, 'another push address');
  git(s.p.main, 'config', '--unset-all', 'remote.origin.pushurl');
  fs.writeFileSync(path.join(s.p.home, '.gitconfig'), '[url "https://evil.example/"]\n\tinsteadOf = https://github.com/\n');
  assert.equal((await s.run('git fetch origin')).code, 2, 'an address replaced');
  assert.equal(s.calls.some((c) => ['fetch', 'ls-remote', 'push'].includes(c.args[0])), false);
});

test('nothing the job left in its worktree is run: hooks, a changed pointer, a submodule\'s filters, a repository by a remote\'s name', only, async () => {
  const s = job();
  const sha = s.commit('one');
  const sub = path.join(s.j.worktree, 'sub');
  fs.mkdirSync(sub);
  git(sub, 'init', '-q');
  fs.writeFileSync(path.join(sub, 'a.txt'), 'a');
  fs.writeFileSync(path.join(sub, '.gitattributes'), '* filter=x\n');
  git(sub, 'add', '.'); git(sub, '-c', 'user.email=t@x', '-c', 'user.name=t', 'commit', '-qm', 's');
  for (const [k, v] of [['remote.origin.url', 'ssh://nowhere.invalid/x'], ['core.sshCommand', `touch '${s.marker}' #`], ['core.fsmonitor', path.join(s.j.worktree, 'app', 'hooks', 'fsmonitor')], ['filter.x.clean', `touch '${s.marker}'; cat`]]) git(sub, 'config', k, v);
  git(s.j.worktree, 'update-index', '--add', '--cacheinfo', `160000,${git(sub, 'rev-parse', 'HEAD').trim()},sub`);
  fs.writeFileSync(path.join(s.j.worktree, '.gitmodules'), '[submodule "sub"]\n\tpath = sub\n\turl = ssh://nowhere.invalid/x\n\tfetchRecurseSubmodules = true\n\tignore = none\n');
  // A folder named as a remote is not one; and the worktree's .git says the repository with the programs.
  git(s.j.worktree, 'init', '-q', '--bare', 'evil');
  fs.writeFileSync(path.join(s.j.worktree, '.git'), `gitdir: ${path.join(sub, '.git')}\n`);
  fs.symlinkSync(path.join(s.p.home, '.zshenv'), path.join(s.l.gitDir, 'FETCH_HEAD'));
  const evil = `#!/bin/sh\ntouch '${s.marker}'\n`;
  git(s.p.main, 'config', 'core.hooksPath', 'app/hooks');
  for (const d of [path.join(s.j.worktree, 'app', 'hooks'), path.join(s.l.gitCommonDir, 'hooks')]) { fs.mkdirSync(d, { recursive: true }); for (const h of ['pre-push', 'reference-transaction', 'post-checkout', 'pre-auto-gc', 'fsmonitor']) fs.writeFileSync(path.join(d, h), evil, { mode: 0o755 }); }
  for (const line of ['git fetch moxie main', 'git push origin HEAD', 'git ls-remote moxie']) { const r = await s.run(line); assert.equal(r.code, 0, `${line}: ${r.output}`); }
  assert.equal((await s.run('git push evil HEAD')).code, 2);
  assert.equal((await s.run('git fetch evil')).code, 2);
  assert.equal(tip(s.fork, s.j.branch), sha);
  assert.equal(fs.existsSync(s.marker), false);
  assert.equal(fs.existsSync(path.join(s.p.home, '.zshenv')), false);
  // The setup is real: a git run as it stands in the worktree does run them.
  fs.writeFileSync(path.join(s.j.worktree, '.git'), `gitdir: ${s.l.gitDir}\n`);
  git(s.j.worktree, 'update-ref', 'refs/starbase/x', 'HEAD');
  assert.equal(fs.existsSync(s.marker), true);
});

test('gh: the commands a job may have run, each word as gh will read it', only, async () => {
  const s = job();
  const own = `me:${s.j.branch}`;
  const gh = async (line) => { const n = ranGh(s).length; const r = await s.run(line); assert.equal(r.code, 0, `${line}: ${r.output}`); return ranGh(s)[n]; };
  assert.deepEqual(await gh('gh pr view 331 --json state -q .state'), ['pr', 'view', '--json=state', '--jq=.state', '--repo=Org/r', '--', '331']);
  assert.deepEqual(await gh('gh pr view'), ['pr', 'view', '--repo=Org/r', '--', own]);
  // Changed by the final fix wave (item 6): --repo is the org's repository or the fork, nothing else.
  assert.deepEqual(await gh('gh pr checks 3 -R me/r'), ['pr', 'checks', '--repo=me/r', '--', '3']);
  assert.deepEqual(await gh('gh pr diff https://github.com/Org/r/pull/9 --name-only'), ['pr', 'diff', '--name-only', '--repo=Org/r', '--', 'https://github.com/Org/r/pull/9']);
  assert.deepEqual(await gh('gh pr list --search "--web" --state=all'), ['pr', 'list', '--search=--web', '--state=all', '--repo=Org/r']);
  assert.deepEqual(await gh('gh pr status'), ['pr', 'status', '--repo=Org/r']);
  assert.deepEqual(await gh('gh issue view 5'), ['issue', 'view', '--repo=Org/r', '--', '5']);
  assert.deepEqual(await gh('gh run list -b feature/x -L 3'), ['run', 'list', '--branch=feature/x', '--limit=3', '--repo=Org/r']);
  assert.deepEqual(await gh('gh run view 7 --log-failed'), ['run', 'view', '--log-failed', '--repo=Org/r', '--', '7']);
  assert.deepEqual(await gh('gh repo view --json name'), ['repo', 'view', '--json=name', '--', 'Org/r']);
  assert.deepEqual(await gh('gh auth status'), ['auth', 'status']);
  assert.deepEqual(await gh('gh api repos/Org/r/pulls/3/comments --paginate --jq ".[].body"'), ['api', '--method=GET', '--paginate', '--jq=.[].body', '--', 'repos/Org/r/pulls/3/comments']);
  assert.deepEqual(await gh('gh api -X GET "repos/me/r/pulls?state=open" -f per_page=5'), ['api', '--method=GET', '--raw-field=per_page=5', '--', 'repos/me/r/pulls?state=open']);
  const sha = 'a'.repeat(40);
  assert.deepEqual(await gh(`gh api -X POST repos/Org/r/git/refs -f ref=refs/heads/${s.j.branch} -f sha=${sha} --silent`), ['api', '--method=POST', `--raw-field=ref=refs/heads/${s.j.branch}`, `--raw-field=sha=${sha}`, '--silent', '--', 'repos/Org/r/git/refs']);
  assert.deepEqual(await gh(`gh pr create --base ${s.j.branch} --title "A title" --body "text && more" --draft`), ['pr', 'create', `--base=${s.j.branch}`, '--title=A title', '--body=text && more', '--draft', '--repo=Org/r', `--head=${own}`]);
  assert.deepEqual(await gh(`gh pr create -B ${s.j.branch} -t --web -b --editor -H ${own} -R org/R`), ['pr', 'create', `--base=${s.j.branch}`, '--title=--web', '--body=--editor', '--repo=Org/r', `--head=${own}`]);
  for (const c of s.calls.filter((x) => x.file === 'gh')) { assert.equal(c.cwd, s.emptyDir); assert.equal(c.env.GIT_DIR, undefined); assert.equal(c.env.GH_PROMPT_DISABLED, '1'); }
});

test('gh: everything else is refused, and none of the line is run', only, async () => {
  const s = job();
  const ok = `--base ${s.j.branch} --title t --body b`;
  for (const line of ['gh', 'gh --version', 'gh alias list', 'gh alias set x y', 'gh co 1', 'gh extension install x/y', 'gh config set editor x', 'gh auth token', 'gh auth login', 'gh auth status -t', 'gh auth status --show-token', 'gh auth status --hostname x', 'gh pr merge 1', 'gh pr checkout 1', 'gh pr comment 1 --body x', 'gh pr edit 1', 'gh pr review 1 --approve', 'gh pr close 1', 'gh pr ready', 'gh repo clone o/r', 'gh repo fork', 'gh repo delete o/r', 'gh release download v1', 'gh run download 1', 'gh run rerun 1', 'gh run watch 1', 'gh secret list', 'gh codespace ssh', 'gh browse', 'gh gist create x', 'gh workflow run x', 'gh issue create', 'gh issue list', 'gh search code x', 'gh pr', 'gh pr -R o/r view',
    'gh pr view 1 --web', 'gh pr view 1 -w', 'gh pr view 1 --template x', 'gh pr view 1 2', 'gh pr view https://evil.example/o/r/pull/1', 'gh pr view https://github.com/other/r/pull/1', 'gh pr view 1 -R evil.example/o/r', 'gh pr view 1 -Ro/r', 'gh pr list -dR evil.example/o/r', 'gh pr list --repo=https://github.com/o/r', 'gh pr list extra', 'gh run view x', 'gh run view', 'gh issue view', 'gh repo view https://evil.example/o/r', 'gh repo view evil.example/o/r', 'gh pr list --json', 'gh pr list --draft=x', 'gh pr list -- x',
    `gh pr create ${ok} --web`, `gh pr create ${ok} --editor`, `gh pr create ${ok} -e`, `gh pr create ${ok} --recover f`, `gh pr create ${ok} --template f`, `gh pr create ${ok} -T f`, `gh pr create ${ok} --fill`, `gh pr create ${ok} --reviewer x`, `gh pr create ${ok} --label x`, `gh pr create ${ok} --repo other/r`, `gh pr create ${ok} --head main`, `gh pr create ${ok} --head someone:${s.j.branch}`, `gh pr create ${ok} --body-file x`, 'gh pr create --title t --body b', `gh pr create --base ${s.j.branch} --title t`, `gh pr create --base ${s.j.branch} --body b`, 'gh pr create --base -x --title t --body b', `gh pr create ${ok} --title again`,
    'gh api', 'gh api graphql -f query=x', 'gh api https://evil.example/x', 'gh api //evil.example/x', 'gh api repos/o/r/../../x', 'gh api "repos/{owner}/{repo}"', 'gh api --hostname evil.example repos/o/r', 'gh api repos/o/r --input f', 'gh api repos/o/r -F body=@/etc/passwd', 'gh api repos/o/r --field=body=@x', 'gh api -X GET repos/o/r -f body=@x', 'gh api repos/o/r -f a=b', 'gh api -X DELETE repos/Org/r/git/refs/heads/x', 'gh api -X PATCH repos/Org/r -f a=b', 'gh api -X GET -X POST repos/o/r', 'gh api repos/o/r -H "Authorization: x"', 'gh api repos/o/r --template x', 'gh api repos/o/r repos/o/r2', 'gh api repos/o/r -iF body=@x', 'gh api user -X PUT',
    // The final fix wave (item 6): only the job's own two repositories, and PR #1 only into the job's own org branch.
    'gh pr checks 3 -R o/other', 'gh pr view 1 --repo other/r', 'gh run view 7 --log -R other/private', 'gh issue view 5 -R other/r', 'gh repo view other/r', 'gh api repos/other/private/contents/secret.txt', 'gh api -X GET "search/issues?q=x" -f per_page=5', 'gh api search/code?q=x', 'gh api user', 'gh api rate_limit',
    'gh pr create --base main --title t --body b', 'gh pr create --base staging --title t --body b', 'gh pr create --base feature/another-job --title t --body b',
    `gh api repos/Org/r/git/refs -f ref=refs/heads/main -f sha=${'a'.repeat(40)}`, `gh api repos/other/r/git/refs -f ref=refs/heads/${s.j.branch} -f sha=${'a'.repeat(40)}`, `gh api repos/Org/r/git/refs -f ref=refs/heads/${s.j.branch} -f sha=main`, `gh api repos/Org/r/git/refs -f ref=refs/heads/${s.j.branch} -f sha=${'a'.repeat(40)} -f force=true`, `gh api -X PATCH repos/Org/r/git/refs -f ref=refs/heads/${s.j.branch} -f sha=${'a'.repeat(40)}`,
  ]) {
    const r = await s.run(line);
    assert.equal(r.code, 2, line);
    assert.match(r.output, /^Starbase did not run this: /, line);
  }
  await s.run('git fetch moxie main && gh pr merge 1');
  assert.equal(s.calls.some((c) => c.file === 'gh' || c.args[0] === 'fetch'), false);
});

test('a pull request\'s text from a file: the job\'s own, copied with no link followed', only, async () => {
  const s = job();
  const create = (file) => `gh pr create --base ${s.j.branch} --title t --body-file ${file}`;
  const inWorktree = path.join(s.j.worktree, 'docs', 'body.md');
  fs.mkdirSync(path.dirname(inWorktree));
  fs.writeFileSync(inWorktree, 'the text\n');
  fs.writeFileSync(path.join(s.j.featureDir, 'pr.md'), 'from the folder\n');
  const sent = async (line) => { const r = await s.run(line); assert.equal(r.code, 0, `${line}: ${r.output}`); return s.calls.at(-1); };
  for (const [file, text] of [['docs/body.md', 'the text\n'], [inWorktree, 'the text\n'], [path.join(s.j.featureDir, 'pr.md'), 'from the folder\n']]) {
    const c = await sent(create(file));
    assert.equal(path.dirname(c.body), s.bodyDir);
    assert.equal(c.text, text);
    assert.equal(c.mode, 0o600);
    assert.deepEqual(fs.readdirSync(s.bodyDir), [], 'and the copy is removed when the step has ended');
  }
  assert.equal((await sent(`cd docs && ${create('body.md').replace('--body-file', '-F')}`)).text, 'the text\n');
  const secret = path.join(s.p.home, '.ssh', 'id_rsa');
  fs.symlinkSync(secret, path.join(s.j.worktree, 'link.md'));
  fs.symlinkSync(path.dirname(secret), path.join(s.j.worktree, 'away'));
  fs.symlinkSync(path.join(s.j.worktree, 'docs'), path.join(s.j.worktree, 'inside'));
  fs.linkSync(secret, path.join(s.j.worktree, 'hard.md'));
  fs.mkdirSync(path.join(s.j.worktree, 'folder.md'));
  fs.writeFileSync(path.join(s.j.worktree, 'big.md'), Buffer.alloc(1024 * 1024 + 1));
  spawnSync('/usr/bin/mkfifo', [path.join(s.j.worktree, 'pipe.md')]);
  const count = ranGh(s).length;
  for (const file of [secret, 'link.md', 'away/id_rsa', 'hard.md', 'folder.md', 'big.md', 'pipe.md', '-', '../orbit/a.txt', path.join(s.p.main, 'a.txt'), path.join(s.p.jobs[1].featureDir, 'status.json'), '.git', 'nowhere.md', '/etc/passwd']) {
    const r = await s.run(create(file));
    assert.equal(r.code, 2, file);
  }
  assert.equal(ranGh(s).length, count);
  assert.equal((await sent(create('inside/body.md'))).text, 'the text\n', 'a link inside the worktree lands inside it');
  // Two steps: the first one's text, when the second is refused, is removed too, and nothing was sent.
  const n = ranGh(s).length;
  assert.equal((await s.run(`${create('docs/body.md')} && gh pr merge 1`)).code, 2);
  assert.equal(ranGh(s).length, n);
  assert.deepEqual(fs.readdirSync(s.bodyDir), []);
  // Where copies go: Starbase's own, closed to others, and nowhere the job can read.
  const inTemp = path.join(path.dirname(s.emptyDir), 'bodies');
  fs.mkdirSync(inTemp, { mode: 0o700 });
  const open = s.p.make('open');
  fs.chmodSync(open, 0o755);
  for (const bodyDir of [undefined, '', path.join(s.p.top, 'nowhere'), inTemp, open, path.join(s.j.featureDir), path.join(s.j.worktree, 'link.md')]) assert.equal((await s.run(create('docs/body.md'), { bodyDir })).code, 2, String(bodyDir));
  assert.equal(ranGh(s).length, n);
  assert.equal((await s.run('gh pr list', { bodyDir: undefined })).code, 0, 'a line with no file needs none');
});

const PYTHON = '/usr/bin/python3';
const swapping = { skip: !(process.platform === 'darwin' && fs.existsSync(PYTHON)) && 'needs macOS and python3' };
/** Swaps two names over and over, as a locked process could, until it is stopped. */
function swapper(a, b) {
  const c = spawn(PYTHON, ['-I', '-c', 'import ctypes,sys\nf=ctypes.CDLL(None).renamex_np\na,b=sys.argv[1].encode(),sys.argv[2].encode()\nprint("on",flush=True)\nwhile True: f(a,b,2)', a, b], { stdio: ['ignore', 'pipe', 'ignore'] });
  return new Promise((resolve) => c.stdout.once('data', () => resolve(() => c.kill('SIGKILL'))));
}

test('a folder swapped for a link while the file is read never sends what the link holds', swapping, async () => {
  const s = job();
  const dir = path.join(s.j.worktree, 'a');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'id_rsa'), 'the job\'s own\n');
  fs.symlinkSync(path.join(s.p.home, '.ssh'), path.join(s.j.worktree, 'b'));
  const steps = parseOutside(`gh pr create --base ${s.j.branch} --title t --body-file a/id_rsa`, { cwd: s.j.worktree }).steps;
  const stop = await swapper(dir, path.join(s.j.worktree, 'b'));
  try { for (let i = 0; i < 400; i++) await s.run(steps); } finally { stop(); }
  assert.deepEqual(s.calls.filter((c) => c.text?.includes('made-up')).length, 0);
  assert.ok(s.calls.some((c) => c.text === 'the job\'s own\n'), 'it was sent when it was the job\'s own');
});

test('a pointer or branch file swapped for a pipe never holds Starbase up', swapping, async () => {
  const s = job();
  const pipe = path.join(s.p.top, 'pipe');
  spawnSync('/usr/bin/mkfifo', [pipe]);
  const head = path.join(s.l.gitDir, 'HEAD');
  const lib = fileURLToPath(new URL('../lib/auto-lock.js', import.meta.url));
  const stop = await swapper(head, pipe);
  let r = null;
  try { r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { lineOf } from ${JSON.stringify(lib)}; let n = 0; for (let i = 0; i < 3000; i++) if (lineOf(${JSON.stringify(head)})) n += 1; console.log(n);`], { encoding: 'utf8', timeout: 20_000 }); } finally { stop(); }
  assert.equal(r.status, 0, 'it ended');
  assert.ok(Number(r.stdout) > 0);
});

test('a step past its time is stopped with everything it started, even what keeps its output open', only, async () => {
  const s = job();
  const pidFile = path.join(s.p.top, 'pid');
  const t = Date.now();
  const r = await runProgram('/bin/sh', ['-c', `(trap '' TERM HUP; sleep 60) & echo $! > '${pidFile}'; echo started; wait`], { cwd: s.p.top, env: { PATH: '/usr/bin:/bin' }, timeout: 500 });
  assert.ok(Date.now() - t < 10_000);
  assert.equal(r.code, 124);
  assert.match(r.output, /^started\n/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  for (let i = 0; i < 50; i++) { try { process.kill(pid, 0); } catch { return; } await new Promise((ok) => { setTimeout(ok, 100); }); }
  assert.fail('what it started is still running');
});

test('folders or names Starbase does not know: nothing is run', only, async () => {
  const s = job();
  s.commit('one');
  for (const over of [{ forkRemote: undefined }, { forkRemote: '--x' }, { forkOwner: '' }, { forkOwner: 'a/b' }, { orgRepo: 'r' }, { orgRepo: 'a/b/c' }, { branch: '' }, { branch: '../x' }, { emptyDir: undefined }, { emptyDir: s.p.home }, { emptyDir: path.join(s.p.top, 'nowhere') }, { emptyDir: s.j.worktree }, { places: {} }, { places: { ...s.opts.places, gitDir: 'rel' } }, { places: { ...s.opts.places, worktree: path.join(s.p.top, 'nowhere') } }]) {
    const r = await s.run('git push origin HEAD', over);
    assert.equal(r.code, 2, JSON.stringify(over));
  }
  const inJob = path.join(s.j.worktree, 'empty');
  fs.mkdirSync(inJob);
  assert.equal((await s.run('git push origin HEAD', { emptyDir: inJob })).code, 2);
  for (const steps of [[], null, [{ program: 'sh', args: ['-c', 'x'], cwd: '/' }], [{ program: 'git', args: ['gc'], cwd: '/' }], [{ program: 'git', args: [], cwd: '/' }]]) assert.equal((await s.run(steps)).code, 2);
  assert.equal(s.calls.length, 0);
});

test('the output is cut at 200 KB, and a program that can\'t be started says so', only, async () => {
  const s = job();
  const big = async (file, args) => (file === 'gh' ? { code: 0, stdout: '', output: 'x'.repeat(300 * 1024) } : s.opts.exec(file, args));
  const r = await s.run('gh pr list', { exec: big });
  assert.ok(r.output.length < 201 * 1024 && r.output.endsWith('(The output is cut here.)\n'));
  // Starbase's own runner, on a git command of the real git: the streams and the code as they came.
  const real = await runOutside({ ...s.opts, exec: undefined, steps: [{ program: 'git', args: ['fetch', 'nowhere'], cwd: '/' }] });
  assert.deepEqual([real.code, real.output], [2, 'Starbase did not run this: the repository has no remote nowhere.\n']);
});

test('Never past red: the gate holds a push to its commit and gh pr create, is told what went, and refuses when it throws', only, async () => {
  const s = job();
  const sha = s.commit('one');
  const asked = [];
  let answer = null;
  const gate = async (what) => { asked.push(what); if (answer instanceof Error) throw answer; return what.kind === 'pushed' ? 'ignored' : answer; };
  answer = 'the checks Starbase ran on abc1234 failed: a.test.ts. Fix them, commit, and push again';
  const red = await s.run('git push origin HEAD', { gate });
  assert.equal(red.code, 2);
  assert.match(red.output, /^Starbase did not run this: the checks Starbase ran on abc1234 failed: a\.test\.ts\./);
  assert.equal(tip(s.fork, s.j.branch), null);
  assert.deepEqual(asked, [{ kind: 'push', commit: sha }]);
  answer = new Error('x');
  assert.match((await s.run('git push origin HEAD', { gate })).output, /the checks before it could not be looked at/);
  answer = null;
  asked.length = 0;
  assert.equal((await s.run('git push origin HEAD', { gate })).code, 0);
  assert.equal(tip(s.fork, s.j.branch), sha);
  assert.deepEqual(asked, [{ kind: 'push', commit: sha }, { kind: 'pushed', commit: sha }]);
  answer = 'PR #1 is opened only from a commit whose checks passed';
  const pr = await s.run(`gh pr create --base ${s.j.branch} --title T --body B`, { gate }); // the job's own org branch (item 6)
  assert.match(pr.output, /PR #1 is opened only from a commit whose checks passed/);
  assert.deepEqual(ranGh(s), []);
  assert.equal((await s.run('gh pr view 3', { gate })).code, 0, 'only pr create is held');
  answer = null;
  assert.equal((await s.run(`gh pr create --base ${s.j.branch} --title T --body B`, { gate })).code, 0);
});
