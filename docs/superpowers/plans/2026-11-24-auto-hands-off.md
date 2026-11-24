# Auto hands-off to PR #1: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps are checkboxes.

**Goal:** An Auto job reaches PR #1 open without the owner; five run at once and start within a minute.

**Architecture:** A new Auto job's session runs in its own worktree inside Claude Code's lock (the SDK `sandbox` option). The driver judges only what leaves the lock. Auto's pass recovers from its own failures with a fixed "Carry on" message, and Starbase runs the checks itself before PR #1.

**Tech stack:** Node 22 ESM, `node --test`, `@anthropic-ai/claude-agent-sdk` 0.3.296, React + vitest in `web/`.

**Spec:** `docs/superpowers/specs/2026-11-23-auto-hands-off-design.md` (read it first; it wins over this plan except where "Rulings" below says otherwise).

## Global constraints

- Jobs with Auto off, stacks' sections, and Auto jobs already started: no behaviour change. Only a job whose Auto record has `locked: true` gets the lock.
- Every new safety check fails closed: a throw, a missing folder or a failed lookup means "refused" or "asks", never "allowed".
- Existing safety tests stay and pass. A test may change only where the spec names the new behaviour; say which and why in the commit.
- UI and notice text: plain words, no long dashes, always "Starbase", never its old name.
- macOS only for real-lock tests: skip on other platforms with `{ skip: process.platform !== 'darwin' }`.
- Tests never touch the owner's Postgres, `~/.starbase`, `~/.claude/feature-work`, GitHub or Orbit. Temp folders only.
- Never run `rm`, `git clean`, `git reset --hard`, `git stash`, `git push`, `gh`, or anything on port 4477. Never restart Starbase. Remove a file you made with `git rm` or leave it.
- Code style of the file you are in: long comment at the top saying the rule, plain English, no new dependency.
- Run `npm test` (node) and, when `web/` changed, `npm run web:test` and `npm run web:build`, before each commit.
- Commits: `feat(auto): …` / `fix(auto): …`, ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Rulings (where this plan is stricter or more exact than the spec)

1. **Outside the lock, only network git and gh.** Outside calls are limited to lines made only of `cd`, `git fetch|push|ls-remote` and `gh`, then judged by today's rules and the Approver. Anything else with `dangerouslyDisableSandbox` is refused with "Run it without dangerouslyDisableSandbox: it works inside the job's locked workspace." Otherwise locked code could edit a test and have it run unlocked.
2. **Such a line leaves the lock by itself.** A line that qualifies under 1 is judged as outside and, when allowed, gets `dangerouslyDisableSandbox: true` from Starbase. The crew need not know.
3. **Outside git is pinned to the job's repository.** The hook sets, in the command it rewrites, `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_WORK_TREE` (the job's real ones), `GIT_CONFIG_COUNT` with `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `protocol.ext.allow=never`, and `GIT_TERMINAL_PROMPT=0`. A changed `.git` pointer or a nested repository in the worktree cannot redirect it.
4. **Permission mode.** A locked session starts in SDK mode `default`, not `auto`, so no model judges calls inside the lock. `state.policyFor` is unchanged ('auto').
5. **`settingSources: ['user']`** for a locked session, so nothing in the worktree's `.claude/` or `.mcp.json` can add hooks or servers.
6. **Recordings never stop Auto** (owner, Nov 24). A failed recording is one line in the brief/PR notes; it does not block PR #1.
7. **Checks run one job at a time**, in a queue, so five jobs don't build at once.
8. **Nothing ever leaves the lock (Nov 24, after Task 5's review; replaces 1 to 3).** The session gets `allowUnsandboxedCommands: false`. Network git (`fetch`, `push`, `ls-remote`) and `gh` are run by Starbase itself, from the line's own words as an argument list, never by a shell: judged first as today (rules, then the Approver, on the line as written), then run with a fixed environment, from an empty folder Starbase owns, git pinned to the repository with hooks, filters' triggers and helpers off, a push always `<commit>:refs/heads/<the job's branch>` to the fork, `gh` with the org repository and `--head` filled in and a body file copied first without following links. The call is then rewritten to print Starbase's saved output with its exit code, inside the lock. A line may go on inside the lock after it (`git fetch … && git rebase …`).
9. **Reading is closed by default too.** The whole home folder is unreadable but a short list. Writing is closed by default; the refused-write list holds only what Claude Code opens by itself.
10. **No `.git` can be made anywhere locked code can write** (a nested repository's settings are programs). Starbase's own reading git calls run with hooks and fsmonitor off and submodules ignored.
11. **Left open, accepted:** loose git objects are shared, so hostile locked code could spoil one (Starbase fetches keep packs, which are locked); the npm registry can carry data out, and only the job's own folders are readable.

## Review focus

1. A symlink inside the worktree pointing at `~/.ssh` or another job, used by Write, by `gh pr create --body-file`, and by git. Expected: refused.
2. A job whose worktree folder or branch already exists at start (restart, a second try). Expected: reused when it is this job's and clean at the same base or ahead of it; otherwise the start fails in words.
3. Starbase restarts while a job is locked, mid-reply, or mid-check. Expected: it comes back locked, resumes once, and the check runs again.
4. Two Auto jobs at once whose commits, refs and packed-refs share one `.git`. Expected: both commit; neither can write the other's branch.
5. The off switch turned off while a locked job runs. Expected: that job stays locked to its end.

---

### Task 1: The Approver recovers (Opus retry, budget words)

**Files:** Modify `dashboard/lib/approver.js`, `dashboard/runner/auto.js`, `dashboard/lib/auto.js` (record comment). Tests: `approver.test.js`, `auto-walk.test.js` or a new `auto-recover.test.js`.

**Produces:** `APPROVER_RETRY_BUDGET_USD = 1.5`, `APPROVER_RETRY_WAIT_MS = 300_000`; `askApprover` honours `task.budgetUsd` (one of 0.4 or 1.5, else 0.4).

- [ ] Tests: a query that yields a `result` with subtype `error_max_budget_usd` and then throws gives `problem` matching `/over its \$0\.40 budget/` (today it says "It ended with an error."). Same for success-then-throw: the answer is still used only if the result was a success. `error_max_turns` then throw gives "It ran out of turns before it answered."
- [ ] Tests (pass): failure 1 at a step: asked again at once on Opus with budget 1.5. Failure 2: nothing is written as a stop; the record gets `retryAt` (now + 5 min); passes before it ask nobody. At/after it: one more ask on Opus, 1.5. Failure 3: stops with "the Approver failed three times running (<problem>)". A good answer clears `failures` and `retryAt`. The same three steps for a card (the wait happens inside `attendCard`, with an injectable `wait(ms)`; if the card goes away or the owner writes meanwhile, as today). `jobStop`'s limit becomes 3.
- [ ] Implement. A timed-out run is charged the ceiling it was given (its own budget, not always 0.4).
- [ ] Commit.

### Task 2: No false L3

**Files:** Modify `dashboard/runner/index.js` (`checkLevelsNow`), `dashboard/lib/git.js`. Test: `auto-level-server.test.js`, `git` test file.

**Produces:** `mergeBase(dir, a, b) -> sha | null` in `lib/git.js`.

- [ ] Test: a repo where the recorded base is an old main commit, org main moved on with a change to a path that triggers L3 (`app/prisma/migrations/...`), and the branch starts from the newer org main with one harmless file. `checkLevelsNow` raises nothing. A second case: the branch itself adds such a path: raised, as today.
- [ ] Implement: base for the diff is `mergeBase(worktree, 'HEAD', '<org remote>/main')` (org remote from the profile rules, else `ORG_REMOTES`); falls back to the recorded base when there is no such ref. `levelDiffSeen`'s key uses the base used.
- [ ] Commit.

### Task 3: Pickup within a minute

**Files:** Modify `dashboard/lib/orbit.js`, `dashboard/lib/auto-start.js`, `dashboard/lib/auto-queue.js`, `dashboard/runner/index.js`; create `dashboard/lib/awake.js`; web: the Inbox Auto line (find it with `grep -rn "paused" web/src/home`). Tests beside each.

**Produces:** `AUTO_EVERY_MS = 60_000` (orbit.js), `OrbitInbox.setAutoWatch(on)`; `class Awake { constructor({ spawn, platform }); set(on) }`; memory `failed` entries gain `tries` and `nextAt`.

- [ ] Tests: `everyMs()` is 60 s whenever auto watch is on, whoever looks; Orbit's own wait (Retry-After/backoff) still wins; off: 3 and 15 min as today. `setAutoWatch` follows the Auto start setting.
- [ ] Tests: a failed start is tried again 10 minutes later, twice (`tries` 1 then 2), then stays in Couldn't start. A crash-mid-start entry ("Starbase stopped while…") is also retried, only when no job has the key. Old memory files (no `tries`) are read as `tries: 3` (never retried). A timer wakes the starter at `nextAt`.
- [ ] Tests: `Awake.set(true)` starts `caffeinate -i -w <pid>` once, `set(false)` ends it, nothing on non-darwin, a missing binary is silent. The runner sets it on when any job's Auto record is working (`isWorking`) and off otherwise, and ends it at stop.
- [ ] Tests: five tickets in one Inbox read start five jobs in one go (existing chaining), and the Auto line says why nothing starts: full ("5 of 5 working"), the limit, Orbit not reached, checks memory unreadable.
- [ ] Implement, commit.

### Task 4: Effort

**Files:** Modify `dashboard/lib/options.js` (+ `.d.ts`), `dashboard/lib/state.js` settings, `dashboard/lib/driver.js`, `dashboard/runner/index.js`; create `dashboard/lib/auto-effort.js`; web: Settings → Workflow, New job form, job options editor, `web/src/api/types.ts`. Tests beside each.

**Produces:** `AUTO_EFFORTS = ['low','medium','high']`; settings `workflow.autoEffort` default `'medium'`; options.json `effort: 'low'|'medium'|'high'` or absent (= default); `effortOf({ options, level, setting }) -> 'low'|'medium'|'high'` (own choice, else 'high' at level 3, else setting); `crewAgents({ agentsDir, effort }) -> Promise<Record<string, AgentDefinition>>` for `feature-investigator, feature-spec-writer, feature-planner, feature-implementer, feature-wireframer, bug-diagnoser, bug-reproducer` only; driver option `sessionFor(run) -> { effort?, agents?, … } | null` merged into query options last (Task 7 adds to it).

- [ ] Tests: `effortOf` table above; `normalize` keeps a valid effort, drops others; `optionsAtLevel` keeps the job's own effort.
- [ ] Tests: `crewAgents` parses front matter (name, description, model, tools, disallowedTools) and body into an AgentDefinition with the effort replaced; a file it can't read or parse is left out (Claude Code then uses the file). Reviewers, `feature-tester`, `feature-fable-check` are never in it.
- [ ] Tests (driver): an Auto job's query gets `effort` and `agents`; a job with Auto off gets neither; a section keeps `run.effort`.
- [ ] UI: Settings → Workflow "Auto effort" (Low, Medium, High) with the line "How hard Auto jobs think. Reviewers keep their own."; New job and job options "Effort" with "Default (Medium)" first (the word follows the setting). Shown for every job; note "Used when Auto is on."
- [ ] Live check, once, by hand, reported not committed: a tiny `query` with `agents: {'feature-implementer': {...prompt that says reply BANANA}}`, `settingSources: ['user']`, model Opus, effort low, `maxBudgetUsd: 0.5`, asking it to call that agent; the answer shows the passed definition wins over the file.
- [ ] Commit.

### Task 5: The lock's settings (`lib/auto-lock.js`)

**Files:** Create `dashboard/lib/auto-lock.js`, tests `auto-lock.test.js` (pure) and `auto-lock-real.test.js` (darwin, real `query` is NOT used; see below).

**Produces:**
```js
lockFor({ worktree, featureDir, mainCheckout, gitCommonDir, gitDir, branch, stateDir, home, otherCheckouts, otherJobs, secretPaths }) -> SandboxSettings  // throws when a folder is missing or not a real directory
outsideLine(command) -> { programs: ['git-fetch'|'git-push'|'git-ls-remote'|'gh'|'cd'] } | null   // ruling 1; null = not one
outsideEnvPrefix({ gitDir, gitCommonDir, worktree }) -> string   // 'export GIT_DIR=…; … ; ' shell-quoted
checkGitPointers({ worktree, gitDir, gitCommonDir }) -> null | 'why'  // the .git file and commondir still say what they said
lockedEnv(env) -> env without tokens   // names: the hard list plus /(TOKEN|SECRET|PASSWORD|API_KEY|_KEY)$/ except Claude Code's own sign-in names (SIGN_IN_NAMES)
```
- Filesystem write: worktree, featureDir, `<git>/objects`, `<git>/logs`, `<git>/refs/heads/<branch>` (and `.lock`), `gitDir` (this worktree's record), `<git>/packed-refs.lock`? (find out what `git commit`, `git fetch`-free rebase and `git gc --auto` need; `gc.auto=0` through env is fine), `~/.npm`, `~/.cache`, the temp folder Claude Code gives. Never write: `<worktree>/.git`, `<worktree>/.claude`, `<worktree>/.mcp.json`, `gitDir/{commondir,gitdir,config.worktree,hooks}`, `<git>/{hooks,config,info,modules,packed-refs}`, every other branch and worktree record, `options.json`, `auto-log.md`, `status` files of other jobs, `~/.claude` outside featureDir, shell rc files.
- Read denied: `~/.ssh ~/.aws ~/.gnupg ~/.config/gh ~/.config/gcloud ~/.netrc ~/.npmrc ~/.docker ~/.kube ~/Library/Keychains ~/Library/Application Support/{Google,Firefox,…browsers} stateDir`, every other checkout's `.env*`, the main checkout's env files, other jobs' private folders, and whatever `auto-rules.js` calls secret (export its list; don't copy it).
- Network: `registry.npmjs.org *.npmjs.org binaries.prisma.sh fonts.googleapis.com fonts.gstatic.com`, `strictAllowlist`, `allowLocalBinding: false`, `allowUnixSockets: []`, `allowAllUnixSockets: false`, `allowMachLookup: ['com.apple.trustd.agent']`. `excludedCommands: []`, `enableWeakerNestedSandbox` false/absent, `failIfUnavailable: true`, `autoAllowBashIfSandboxed: true`, `allowUnsandboxedCommands: true`. Use the SDK's `credentials` deny too if its schema takes env names and files.
- [ ] Pure tests for every list above, for `outsideLine` (allowed: `git push origin feature/x`, `cd /wt && git fetch moxie main`, `gh pr create …`, `gh api … 2>&1 | head`? no: pipes to other programs are null), and for quoting in `outsideEnvPrefix` (a path with a space and a quote).
- [ ] Real git test (no model): run `git commit`, `git rebase` onto a local ref, and a second worktree's commit under `sandbox-exec` with a profile made from the same lists (a small test-only translator), to prove the git list is enough and that `.git/config`, hooks, another branch's ref, `<worktree>/.git`, `commondir` cannot be changed.
- [ ] Live check script `docs/superpowers/proof/lock-live.mjs` (kept; run by hand, real `query`, `maxBudgetUsd: 2`, throwaway repo in a temp folder): every refusal in the spec's "What the test showed" plus `.git` pointer, `.claude/settings.json`, `open`, `osascript`, `launchctl submit`, `at`, reading a token from the parent's environment (`ps eww`), connecting to 127.0.0.1:4477 and :5432. Prints PASS/FAIL per line. Report its output.
- [ ] Commit.

### Task 6: Starbase makes the worktree before the first session

**Files:** Create `dashboard/lib/auto-worktree.js`; modify `dashboard/runner/index.js` (`HANDLERS.start`, sessions record), `dashboard/lib/auto.js` (record: `locked`, `worktree`, `branch`, `base`), `dashboard/lib/options.js` (`locked` mirrored like `auto`), settings `workflow.autoLock` default true, web Settings → Workflow toggle "Run Auto jobs in a locked workspace". Tests beside.

**Produces:** `makeAutoWorktree({ repo, slug, branch, orgRemote, orgRepo, profileWorktree, git, gh }) -> { worktree, branch, base, gitDir, gitCommonDir }`, throws in plain words.

- [ ] Tests with a local "org" bare repo and a fake `gh`: fetches the org main, makes the worktree with `worktree add --no-track -b <branch> <place> <full sha of org main>`, creates the org branch by the same `gh api …/git/refs` call Auto's rules accept (already there at the same or an ancestor commit: fine), records base. Place: the profile's, or the slug's own folder when the slug already starts with the repository's word (as `slugWorktreeOf`). Branch: `ticketBranch(...)`, never a `-vN` suffix, never main/staging. Existing worktree/branch: Review Focus 2. Not a symlink.
- [ ] Tests (start): Auto on + `autoLock` on + new session: the record is `locked: true` before `driver.start`, cwd is the worktree, options.json `"locked": true`, the first message says where the worktree and branch are and not to make one; `additionalDirectories` are worktree + featureDir + skills + agents (not the whole features folder). Continued from a conversation, switched to Auto midway, autoLock off, or macOS not there: not locked, today's path. A failure to make it fails the start in words (Task 3 retries it); nothing half-made is recorded as Auto.
- [ ] `driver` later replies: `sendPlan`'s cwd is the record's worktree for a locked job; `readDirs` becomes `readDirsFor(f)`.
- [ ] The status.json/locate code shows the right repo, worktree and branch for a locked job (check `lib/locate.js`, `jobContext`, `driveState`, the session index, which look at cwd).
- [ ] A restarted job (`restartOf`) with Auto on is locked too; its old worktree is moved as today.
- [ ] Commit.

### Task 7: The driver judges only what leaves the lock

**Files:** Modify `dashboard/lib/driver.js`, `dashboard/lib/hard-lines.js` (hook return only), `dashboard/lib/auto-rules.js` (export), `dashboard/runner/index.js`. Tests: new `auto-locked-driver.test.js`; existing driver/auto tests unchanged.

**Produces:** `lockedVerdict(input, ctx) -> { verdict: 'allow' } | { verdict: 'stop', rule, reason } | { verdict: 'outside' }` in `auto-rules.js`; driver option `lockOf(run) -> { sandbox, env, gitDir, … } | null`.

- [ ] `lockedVerdict` for Bash not outside: any `merge`, `database` or `push` hit anywhere in the line stops, even when another rule hits first (collect every hit, not the first); a hard-line deny denies; hard-line ask for `rm-rf` and `too-long` inside the lock: allowed (the lock bounds it) — unless it names featureDir's `options.json`/`auto-log.md` or the worktree itself; everything else allowed. `starbase-api`, `starbase-state`, database hard lines still refuse.
- [ ] Outside: `outsideLine` null + `dangerouslyDisableSandbox` → deny with ruling 1's sentence. `outsideLine` → today's whole road (rules, cover, policy, card, Approver); when allowed, `updatedInput` gets the env prefix and `dangerouslyDisableSandbox: true`, after `checkGitPointers` says null; every path that returns allow for a locked Bash goes through one function `lockedInput(run, input)` so none can forget. `goAheadCovers`, `policy` and the Approver see the command as written, never the rewritten one.
- [ ] Inside: the hook returns `permissionDecision: 'allow'` with `updatedInput.dangerouslyDisableSandbox` removed. `run_in_background` is fine.
- [ ] Write/Edit/MultiEdit/NotebookEdit: Auto's path rules first (as today); then allowed without a card when the real path is inside the worktree or featureDir and not `.git`, `.claude`, `.mcp.json`, `options.json`, `auto-log.md`. Else today's road. Read/Grep/Glob/LS: today's road.
- [ ] Every other tool: today's road.
- [ ] Before a locked session starts, Starbase clones (APFS `cp -c`) `~/.cache/prisma` into the job's scratch cache once, when it isn't there: engine downloads break off in the lock's proxy. A failure is logged only.
- [ ] A locked job's MCP servers and plugins: nothing that Claude Code starts unlocked may run from the worktree (npx, npm, relative commands): check the user's MCP and plugin entries, and turn off in a locked session whatever runs a program by a relative name or npx/npm (or start it with the lock's env), keeping Orbit's http one.
- [ ] Session options for a locked run (lockOf): `sandbox`, `permissionMode: 'default'` (and `applyModes` never moves a locked run to `auto`), `settingSources: ['user']`, env from `lockedEnv`. `lockOf` throwing: the run ends with status error and the words; the job's Auto stops with "The locked workspace could not start (<why>), so it needs you." and one problem notice. Nothing runs unlocked.
- [ ] If the session's init shows the sandbox is not active (find the signal in the SDK's init message or the `failIfUnavailable` error result), same.
- [ ] Orbit's MCP entry still gets its token (`mcpServers` env) while Bash does not see it; test that the env passed has no token and that the entry does, or say why it can't and what is lost.
- [ ] Tests for each line, with a fake query that calls the hook and canUseTool like the SDK does (hook first; an `ask` goes to canUseTool; an `allow` does not). Audit lines: an in-lock allow writes nothing (there are hundreds); an outside allow writes `auto-allowed` with `outside: true`.
- [ ] Commit.

### Task 8: The build under Starbase's own profile

**Files:** Create `dashboard/lib/build-lock.js`; modify `dashboard/lib/driver.js` (rewrite step), `dashboard/lib/local.js` and `dashboard/runner/evidence.js` (file rules for a locked job's app and specs), `dashboard/lib/db-door.js` (`sandboxProfile({ port, migrate, files })`). Tests: `build-lock.test.js` (real sandbox-exec), `db-door.test.js`.

**Produces:** `buildLine(command) -> { build: string, redirect: string | null } | null`; `buildProfile({ worktree, featureDir, home, stateDir, ports, tempDir }) -> string`; `buildCommand({ command, profile, worktree }) -> string`.

- [ ] `buildLine`: `[cd <inside the worktree> &&] npm run build|npx next build|next build` with at most one output redirect or `2>&1 | tail -N`/`tee <file inside>`; a build inside a longer line: refused with "Run the build on its own: npm run build".
- [ ] Profile: deny default, then what a Next build needs (process-fork, process-exec, sysctl-read, mach-lookup of a short list, file-read* except the secrets, file-write* to worktree, temp and `~/.npm ~/.cache`), local listen and loopback between its own ports, outbound TCP 443 only, no unix sockets but mDNSResponder and its own temp folder. Never: Postgres ports and sockets, 4477 and Starbase's other ports, keychain, `launchctl`, `osascript`, `open`, `at`, `crontab`, Apple events, other worktrees.
- [ ] Before each build Starbase moves `<app>/.next` away (rename to a temp name in the worktree's parent temp, removed later by Starbase's own code), never inside the crew's command.
- [ ] Real tests: a script under the profile can listen on a port and talk to itself; cannot connect to a 5432-named socket or port, cannot connect to a loopback port named in `ports`, cannot write outside, cannot read a fake `~/.ssh`, cannot run `open`/`osascript`/`launchctl submit`.
- [ ] Real Orbit build once by hand in a throwaway worktree (report it; leave the worktree for the controller to remove).
- [ ] Auto's app and specs (locked jobs only): `sandboxProfile({ …, files: { … } })` adds the same write and secret-read denies to today's profile (allow default stays, Chromium needs it) and denies `launchctl`, `osascript`, `open`, `at`, `crontab`. Try it by the owner: unchanged.
- [ ] Commit.

### Task 9: Auto recovers by itself

**Files:** Modify `dashboard/runner/auto.js`, `dashboard/lib/auto.js`, `dashboard/lib/auto-rules.js` (`jobStop`), `dashboard/lib/limits.js` if needed, `dashboard/runner/index.js` (`decide.carryOn`, `decide.resume`). Tests: `auto-recover.test.js`.

**Produces:** `CARRY_ON_KIND = 'auto-carry-on'` (in `OWN_SENDS`), `CARRY_ON_LIMIT = 6`, `carryOnText({ why, refused, failed }) -> string` in `lib/auto.js`; record field `carry: { total, stage, mark, here }` where `mark` is `<HEAD sha>|<artifact names and times>|<stage>`.

Text (exact): `Carry on. This is Starbase, not the person: it approves nothing and answers nothing. <why sentence> Try again, or go on without what was refused and say what you left out in your next brief. If it can't be done without the person, report blocked again with the question.`

- [ ] Tests, one per row of the spec's table in section 2: blocked with questions → the Approver answers; blocked with none → Carry on; second at one stage with the same mark → stop (with today's blocked words plus what it was blocked on); a new commit between them resets `here`. Nothing running and no step: after 10 minutes one Carry on; the second time stops. Cut off by a restart: resumed once per cut-off by Auto (`RESUME` text), no stop; cut off again: resumed again (a new cut-off); if the resume itself is refused for ten minutes, stops as today. Not-now: tried for ten minutes. A card error: the same card is tried again for ten minutes, then stops. Usage limit: an Auto job carries on when it resets even when the owner's carry-on switch is off. 150 cards counted only for cards the Approver answered; refused ones don't count, but 300 refused in one reply stops (loop).
- [ ] Six Carry on messages in one job: the seventh need is a stop "Auto has carried this job on six times, so it needs you."
- [ ] Unchanged stops (list in the spec) each keep a test.
- [ ] Carry on is sent by `startSend(by: 'auto', kind: 'auto-carry-on')` under the Auto lock with `autoMaySend`; an audit line `{ action: 'auto', what: 'carry-on', why }`; shown in the job's conversation as Starbase's, not the owner's; no notice.
- [ ] After a stop, the owner's answer resumes as today and sets `carry` to null.
- [ ] Commit.

### Task 10: Never past red

**Files:** Create `dashboard/runner/auto-checks.js`, `dashboard/lib/check-output.js`; modify `dashboard/runner/auto.js`, `dashboard/runner/index.js`, job payload (one line: "Starbase is running the checks", "Checks failed: …"). Tests beside.

**Produces:** `createAutoChecks({ run, git, stateDir, now }) -> { statusFor(dir, sha) -> {state:'none'|'queued'|'running'|'green'|'red', failed?: string[]}, start({ dir, worktree, base, commands }) }`; `failuresOf(command, output) -> string[]` (vitest/jest FAIL lines, tsc `file(line): error TSxxxx` as file+code, eslint file+rule, next build errors; none found → `[<command>]`).

- [ ] Tests: the go-ahead whose `nextStage` is `pr1` (or a brief at stage `pr1` before PR #1) waits while checks run for the worktree's HEAD; green → the Approver is asked as today; red → Carry on with `failed` (at most 20 names) and the red count; the third red stops "the checks failed three times (<names>)"; uncommitted changes in the worktree → Carry on "commit your work first" without running; a green result is kept per sha across restarts (a small JSON in stateDir), a running one at restart runs again.
- [ ] Commands: profile `checks` when set, else in the app folder (profile tryIt app, else the repository root) `npm run check` when there is one, then `npm run build` when there is one; `npm ci` first when `node_modules` is missing. All under `buildProfile`, 30-minute cap each, output to `<featureDir>/checks/<sha7>.log` (written by Starbase).
- [ ] Failures also at the branch's starting commit don't count: only then is the same command run at the base in Starbase's own worktree `<stateDir>/checks-base/<repo>` (detached), and names present there are left out; if it can't be run, nothing is left out.
- [ ] A failed command is run once more on the same commit before it counts as red (five jobs make time limits run out); only what fails both times is named.
- [ ] One job at a time (a queue); a job waiting for checks is not "stuck" and nobody is told.
- [ ] Once the checks are green and before the go-ahead, Starbase writes the job's decisions file into the worktree (lib/decisions.js `writeDecisionsFile`, the same file `starbase decisions <slug> --worktree` writes, a ticket's job only, never through a link); the crew commits it. A failure is logged and never holds the go-ahead.
- [ ] A locked job only. An unlocked Auto job: as today.
- [ ] Commit.

### Task 11: The test place is for the recording only

**Files:** Modify `dashboard/runner/auto.js` (`takePlace`, `placeAtStart`), `dashboard/runner/evidence.js`, `dashboard/runner/index.js`. Tests: `auto-queue.test.js`, `evidence-server.test.js`.

- [ ] Tests: two Auto jobs go into Test in the same pass, both. Recordings queue: one at a time; the second waits without holding its job's stage; its job may go on to review. The test place (and the Auto database) is taken when a recording starts and let go when it ends, fails, or the job stops.
- [ ] Before PR #1 the recording must be done, failed-and-reported, or not wanted; while it is queued or running the go-ahead waits (not stuck). It waits at most 30 minutes after the checks are green, then goes on with the recording reported as not made (ruling 6).
- [ ] A failed recording: one line in the note with the go-ahead to PR #1 ("Recording: 0 of 10 lines recorded.") and no stop, no notice.
- [ ] `waitingToTest` on the card now means "its recording waits its turn"; words on the page follow.
- [ ] Commit.

### Task 12: Skills

**Files (skills repo, branch `feature/auto-hands-off` in a new worktree):** feature and bugfix `job-options.md`, `SKILL.md`, shared `git-workflow.md`.

- [ ] `"locked": true`: the worktree and org branch are there; never make, move or remove one; run everything inside it; git fetch/push and gh work as written, nothing else needs `dangerouslyDisableSandbox`; run the build on its own; don't start servers; say nothing about the lock in briefs.
- [ ] "Carry on" from Starbase: approves nothing, answers nothing; try again or go on without and say what was left out; report blocked again only with a question.
- [ ] `"effort"`: for information only. Recording failures are reported, never block.
- [ ] Commit (not pushed).

### Task 13: Proof

- [ ] Replay test (`auto-replay-nov23.test.js`): a fixture made from audit.jsonl of ORBIT-530's 95 cards and every refused call of 526 and 518 (paths scrubbed to temp names; no customer or employee data), each put through `lockedVerdict` + outside road with a fake Approver that allows low risk: none reaches the owner; report how many reach the Approver (target: only pushes and PR creation).
- [ ] `lock-live.mjs` run and its output kept in `docs/superpowers/proof/`.
- [ ] Independent escape review (one reviewer, only question: how to get out of the lock).
- [ ] Whole-branch review. Full test runs. Handover note for go-live.
