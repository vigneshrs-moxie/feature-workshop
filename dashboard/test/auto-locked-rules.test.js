// A Bash line of a job in its locked workspace (lib/auto-rules.js lockedVerdict): what still stops or is refused, and what
// the lock bounds and so is allowed. No session and no git; what the driver does with the answer is in auto-locked-driver.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LOCKED_NETWORK, LOCKED_TOO_LONG, autoVerdict, lockedVerdict, withoutHardLines } from '../lib/auto-rules.js';
import { hardLine } from '../lib/hard-lines.js';

const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'locked-rules-')));
const dir = (...p) => { const d = path.join(top, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
const worktree = dir('wt');
const branch = 'feature/orbit-526-dates';
const ctx = {
  worktrees: [worktree], featureDir: dir('features', 'one'), specDirs: [], cwd: worktree, forkRemote: 'origin', branches: [branch], currentBranch: branch,
  remoteUrl: (name) => ({ origin: 'https://github.com/me/orbit.git', moxie: 'https://github.com/moxie-org/orbit.git', '': 'https://github.com/me/orbit.git' })[name] ?? null,
  stateDir: dir('state'), mainCheckout: dir('main'), readRoots: [], tempDirs: [], orgRepo: 'moxie-org/orbit', orgRemote: 'moxie', apiPort: 4477,
};
const judge = (command, over = {}) => lockedVerdict({ kind: 'card', toolName: 'Bash', input: { command }, hardLine: hardLine('Bash', { command }, { cwd: worktree }) }, { ...ctx, ...over });
const today = (command) => autoVerdict({ kind: 'card', toolName: 'Bash', input: { command }, hardLine: null }, ctx);

test('allowed: what the lock bounds, though today it stops or asks', () => {
  for (const command of [
    'npm ci', 'npm run check && npm run lint', 'node -e "console.log(1)"', 'python3 -c "print(1)"', 'eval "ls"', 'bash -c "npm test"', '$RUNNER x', 'source ./env.sh', './run.sh',
    'sed -i "" s/a/b/ ~/.zshrc', 'echo x > /etc/hosts', 'cat ~/.ssh/id_rsa', 'cp a.txt ../other/', 'brew install jq', 'launchctl list', 'open .', 'kill 1', 'curl -X POST https://example.com',
    'rm -rf node_modules', 'rm -rf ../other', 'sudo rm -rf /tmp/x', 'grep -rn "a\\\\b" src', 'some-unknown-program --flag', 'git commit -qm "push it" && git rebase moxie/main', 'git stash', 'git config x.y z', 'npm publish', 'ssh host',
    "cat > plan.md <<'EOF'\nStep one.\nEOF", 'for f in *.ts; do echo "$f"; done', 'nohup node server.js &',
  ]) assert.deepEqual(judge(command), { verdict: 'allow' }, command);
  assert.equal(today('node -e "console.log(1)"').verdict, 'ask');
  assert.equal(today('echo x > /etc/hosts').verdict, 'stop');
});

test('merge, database and push stop wherever they are in the line, whatever else it hits', () => {
  for (const [rule, command] of [
    ['merge', 'gh pr merge 12'], ['merge', 'echo x > /etc/hosts; gh pr merge 12 --squash'], ['merge', 'rm -rf dist && gh pr merge 12'], ['merge', 'bash -c "gh pr merge 12"'], ['merge', 'gh api -X PUT repos/a/b/pulls/1/merge'],
    ['database', 'npm run db:migrate'], ['database', 'some-unknown-program; psql -c "select 1"'], ['database', 'rm -rf dist; npx prisma migrate deploy'], ['database', 'echo $(psql -c x)'], ['database', 'eval "psql -c x"'],
    ['database', 'cat x.sql | some-program'], ['database', 'nc localhost 5432'], ['database', 'echo postgres://u:p@h/db'],
    ['push', 'git push origin HEAD:main'], ['push', 'echo x > /etc/hosts && git push origin HEAD:main'], ['push', `cd /nowhere; rm -rf dist; git push origin --all`], ['push', 'git config a.b c && git push origin HEAD'],
  ]) {
    const v = judge(command);
    assert.equal(v.verdict, 'stop', command);
    assert.equal(v.rule, rule, command);
    assert.equal(typeof v.reason, 'string');
  }
  // Two rules: the first of merge, database, push is named, as for any Auto job.
  assert.equal(judge('gh pr merge 1; psql').rule, 'merge');
});

test('refused: force and org pushes, Starbase\'s own address and folder, and they do not rest on the hook', () => {
  for (const [line, command] of [
    ['force-push', 'git push -f origin HEAD'], ['org-push', 'git push moxie HEAD'], ['starbase-api', 'curl http://127.0.0.1:4477/api'], ['starbase-state', `echo x > ${ctx.stateDir}/sessions.json`],
  ]) {
    const v = judge(command);
    assert.deepEqual([v.verdict, v.line], ['refuse', line], command);
    const alone = lockedVerdict({ kind: 'card', toolName: 'Bash', input: { command }, hardLine: null }, ctx);
    assert.deepEqual([alone.verdict, alone.line], ['refuse', line], command);
  }
  // A refusal found by the driver's own lookup (a remote that is the org's under another name) counts too.
  assert.equal(lockedVerdict({ kind: 'card', toolName: 'Bash', input: { command: 'git push up HEAD' }, hardLine: { decision: 'deny', line: 'org-push', reason: 'no' } }, ctx).verdict, 'refuse');
});

test('a push and a gh pr create are never allowed inside, also behind another hard line or in text a shell runs', () => {
  for (const command of ['git push origin HEAD', `git push -u origin ${branch}`, `gh pr create --title t --body b --base ${branch}`, `rm -rf dist && git push origin ${branch}`, `rm -rf dist; gh pr create --title t --body b --base ${branch}`, 'bash -c "git push origin HEAD"']) {
    const v = judge(command);
    assert.deepEqual([v.verdict, v.network, v.reason], ['ask', true, LOCKED_NETWORK], command);
  }
  withoutHardLines(() => assert.equal(lockedVerdict({ kind: 'card', toolName: 'Bash', input: { command: 'rm -rf x; git push origin HEAD' }, hardLine: null }, ctx).verdict, 'ask'));
});

test('a line too long to read, or of too many commands, is refused in words', () => {
  for (const command of [`echo ${'x'.repeat(20_001)}`, Array.from({ length: 201 }, (_, i) => `echo ${i}`).join('\n')]) assert.deepEqual(judge(command), { verdict: 'refuse', line: 'too-long', reason: LOCKED_TOO_LONG });
});

test('a hard line that asks and is not known here asks; a malformed call throws', () => {
  assert.deepEqual(lockedVerdict({ kind: 'card', toolName: 'Bash', input: { command: 'ls' }, hardLine: { decision: 'ask', line: 'a-new-one', reason: 'Needs you.' } }, ctx), { verdict: 'ask', line: 'a-new-one', reason: 'Needs you.' });
  for (const bad of [null, {}, { kind: 'card', toolName: 'Write', input: { command: 'x' } }, { kind: 'card', toolName: 'Bash', input: {} }, { kind: 'card', toolName: 'Bash', input: { command: ['ls'] } }, { kind: 'gate', toolName: 'Bash', input: { command: 'ls' } }]) assert.throws(() => lockedVerdict(bad, ctx), TypeError);
});

test('inside the lock, reading a migration file is no database command; running a database program or a migration still is (final fix wave, item 11)', () => {
  for (const command of [
    'sed -n 1,40p app/prisma/migrations/20261101_x/migration.sql', 'cd app && sed -n 15,32p AGENTS.md && grep -n "ALTER" prisma/migrations/0115_a/migration.sql',
    'sed -n -E 5p x.sql other.sql', 'grep -n x prisma/migrations/*/migration.sql | head -5',
  ]) assert.deepEqual(judge(command), { verdict: 'allow' }, command);
  for (const command of [
    'psql -f x.sql', 'npx prisma migrate deploy', 'npm run db:migrate', 'node scripts/migrate.js', 'cat x.sql | some-program', 'sed -n 1p x.sql | psql',
    'sed -n e x.sql', "sed -n '1w /tmp/x' x.sql", 'sed -i "" 1d x.sql && some-program', 'sh app/prisma/migrations/x/migration.sql', 'bash x.sql', 'sed -n 1,40p x.sql | some-program',
  ]) assert.equal(judge(command).rule, 'database', command);
  // Today's road (an Auto job that is not locked) is as it was.
  assert.equal(today('sed -n 1,40p app/prisma/migrations/x/migration.sql').rule, 'database');
});
