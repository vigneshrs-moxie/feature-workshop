# Auto runs hands-off to PR #1

Date: November 23, 2026. Base: main f0de20a. Status: approved by the owner on November 24, 2026, with one change: ORBIT-526's failed recordings need no explaining.

## Why

The owner gives Starbase a ticket (assigned to them, with the Auto tag) and wants to not look at it again until PR #1 is open. Up to five jobs run at once and a ticket starts soon after it arrives. They run it at work with the laptop open.

On November 23 three Auto jobs stopped 16 times:

| Stops | Cause |
|---|---|
| 13 | A command Auto refused (worktree, `npm ci`), so the Foreman reported blocked. The commands are fixed on f0de20a; the cause, judging each command, is not. |
| 1 | `AUTO_CARDS_PER_REPLY` (40) on ORBIT-530. The Approver answered 95 cards on that job, all allowed at low risk, about $19, mostly read-only searches with a backslash in quotes. |
| 2 | The Approver failed twice running, at two steps. Likely its $0.40 cap: the SDK throws after an error result, so `askApprover` takes its error branch before its budget branch. |

Also: ORBIT-526 and 518 were raised to L3 wrongly (the diff runs from the base recorded at the start, while the branch starts at a newer org main, so main's own commits count); pickup is every 15 minutes unless the Inbox is open; a job holds the one test place for its whole Test stage.

## Goals

1. After a start, an Auto job reaches PR #1 open without the owner, unless the ticket cannot be done as written.
2. A tagged ticket starts within about a minute while the laptop is awake and a place is free. Five work at once.
3. The owner sets how hard Auto jobs think, with a default and a choice per job.

## Non-goals

Auto past PR #1 (it ends there, as today). Running with the lid closed. A trial period. Jobs with Auto off: nothing changes for them.

## What would make this a failure

- An Auto job writes outside its folders, reads a secret, reaches the owner's database, merges, or pushes anywhere but its own branch on the fork.
- Auto opens PR #1 on work that failed its checks, to avoid stopping.
- Auto loops, using up the Claude limit.

## Approaches considered

- **A. Locked workspace (the owner picked this).** macOS limits what commands can touch; Auto judges only what leaves the lock. Tested on November 23 (below).
- **B. Keep adding rules.** Smallest change; the next unknown command can still stop a job.
- **C. Allow all but a blocked list.** Fewest stops; one bad command can change files outside the job.

## What the test showed (Opus 5.5 at Medium, throwaway worktree, removed after)

- Inside Claude Code's lock, with no cards: `npm ci`, type check, lint, 8,064 tests, git commit, quoted backslash searches. Subagents are locked too.
- Refused by the lock: writes to other folders, `.git/hooks` and `.git/config`; reads of `~/.ssh`, `~/.config/gh`, `~/.starbase`; sites not on the list; Postgres on 5432 and its socket (with `allowLocalBinding: false`; `true` opens Postgres, so it stays false).
- `gh`, `git fetch` and `git push` work with `dangerouslyDisableSandbox: true`, and each such call reached `canUseTool`. Push and `gh pr create` were dry runs. ORBIT-530's real PR #331 was opened through Auto's existing rule for `gh pr create`.
- `next build` needs a local port, so it fails in Claude Code's lock. It passes under a Starbase `sandbox-exec` profile that allows ports and still refuses Postgres, other folders, keys and the keychain.
- A path in `allowWrite` that does not exist when the session starts is not writable.
- A failed Turbopack build is cached in `.next`; a retry must start from a clean one.
- Some calls (`node -e …`) still ask. Allowed, they still run locked.

## Design

### 1. The locked workspace

**Which jobs.** A job that starts with Auto on after this goes live. A job already started, one continued from a past conversation, and one switched to Auto midway keep today's rules (my call: their session folder can't move).

**Where it runs.** Starbase makes the worktree and the org branch before the first session, in the forms Auto already accepts, and the session's folder is the worktree, not the owner's main checkout. The recorded base is the commit the branch was made from. options.json says `"locked": true`; the skills then use the worktree that is there and never make one. Added directories are the worktree and the job's private folder only; skills and agents are read-only. No env file is copied in.

**The lock** is the SDK's `sandbox` option: `enabled`, `failIfUnavailable`, `autoAllowBashIfSandboxed`, `allowUnsandboxedCommands`, `strictAllowlist`, `allowLocalBinding: false`.

- Write: the worktree; the private folder but not its `options.json` and `auto-log.md`; the git objects, logs, this worktree's record and the job's own branch, never `hooks`, `config` or another job's branch or record; package caches.
- Read denied: `~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.netrc`, `~/.npmrc`, the keychain folder, `~/.starbase`, other checkouts' env files, every place `auto-rules.js` calls secret. Tokens in the session's environment are hidden from locked commands.
- Network: the npm registry, Prisma's engines, Google Fonts. Nothing else.

**Inside the lock** a Bash call is allowed without the Approver and without the plain-command rules; one that still asks is allowed. The hard lines and the database, merge and push rules still run first on every call.

**Outside the lock** (`dangerouslyDisableSandbox`) a call is judged exactly as today: the rules, then the Approver. Starbase runs every such git or `gh` call with git hooks off. This closes a hole found in review: Orbit's hooks live in `app/.husky/_` inside the worktree, which locked code can write, and an unlocked `git push` would run them.

**The build** needs a local port, so Starbase's hook runs it under Starbase's own profile (beside `lib/db-door.js`), from a clean `.next`. Only the build on its own is rewritten (`npm run build` or `next build`, with an output redirect at most); in a longer line the crew is told to run it alone. The profile refuses other folders, keys, the keychain, Postgres, Starbase's own ports and the test doors, and every connection but HTTPS (port 443, for fonts).

**Test** has the same file rules: the job's app and its Playwright specs are the job's own code, and today their profile allows everything but Postgres. They get the build profile's file and secret rules.

**Write and Edit tools** keep today's path rules.

**If the lock cannot start,** the job does not run unlocked; one problem notice says so.

**Off switch:** Settings → Workflow, "Run Auto jobs in a locked workspace", on by default. It is read at a job's start; off means today's rules, and the crew makes the worktree as now.

### 2. Auto recovers by itself

| Today: Auto stops | New |
|---|---|
| The Foreman reports blocked | With questions: the Approver answers them, as at any step. With none: Starbase sends "Carry on" (below). Two at one stage with no new commit, artifact or stage: Auto stops. |
| The Approver fails twice | Asked again on Opus with a $1.50 cap, then once more after five minutes, then Auto stops. The real reason is recorded (the budget branch is fixed). |
| 40 cards in one reply | Counts only cards the Approver answered; the limit is 150. |
| A reply cut off by a restart | Auto resumes it, once per cut-off. |
| Nothing runs and no step waits | One "Carry on"; the second time, Auto stops. |
| "Not now" three times, or a card error | Tried for ten minutes, then Auto stops. |
| Claude's limit | Waits, and carries on when it resets. |
| A failed start | Tried again after 10 minutes, twice, then Couldn't start. |

- **"Carry on"** is fixed text from Starbase, never the Approver's words. It approves nothing and answers nothing: try again, or go on without what was refused and name it in the next brief. The skills get one new rule that says so (feature and bugfix `job-options.md`, with `SKILL.md` and `git-workflow.md` for the ready-made worktree). At most six per job.
- **A stop stays what it is today:** it frees the job's place, says why once, and the owner's answer resumes Auto. Ten unfinished jobs is still the ceiling.
- **Unchanged:** merge, database and push calls are refused and the job carries on. Auto still stops when the owner wrote while a step waited, on the same step three times, a bad status file, a brief too long to read, a migration that didn't land, and a ticket too big for Auto.
- **Never past red:** before the go-ahead to open PR #1, Starbase runs the repository's check and build itself on the branch's commit, in the same locks. A failure that the branch's starting commit has too doesn't count. Otherwise the failure goes back as a "Carry on" with the names of what failed. The third red stops Auto.

### 3. Pickup

- The Inbox is read every 60 seconds while Auto start is on, with or without a page open (one small request; Orbit's own wait is still respected).
- Starts stay one after another, chained, so five tickets start in one go.
- `caffeinate -i` runs while any Auto job works, so an open laptop does not idle-sleep. Closing the lid still sleeps it.
- **Five in Test:** the crew never uses a database in an Auto job; only the recording does. So a job holds the test place only while its recording is made, not for the whole Test stage, and goes on to review while its recording waits. Recordings stay one at a time on one copy. The recording must be done, or have failed and been reported, before PR #1.
- The Inbox line says why nothing is starting (full, limit, Orbit not reached).

### 4. Effort

- Settings → Workflow: **Auto effort**: Low, Medium, High. Default **Medium**.
- The same choice at Start and in the job's options, named "Effort", with "Default (Medium)" first. A change applies from the next reply.
- It sets the Foreman and the workers that do the work (investigator, spec writer, planner, implementer, wireframer, diagnoser, reproducer). Reviewers, the tester and the Fable check keep their own effort.
- An L3 job runs at High unless the job's own choice says otherwise.
- Jobs with Auto off are unchanged.

### 5. Fixes

- **False L3:** the diff the level is judged on is the branch against its merge base with org main, not the recorded base.
- The Approver's budget branch (section 2).

## Decided by the owner

A over B and C. Auto ends at PR #1 open. No trial. Medium by default with a choice per job; reviewers unchanged; L3 stays High. `gh` must work so Auto opens PR #1 itself. Five jobs at once. Starbase may make the worktree and org branch.

## My calls, approved by the owner

- Only jobs started after this goes live are locked.
- One test copy used in turn, for the recording only, instead of five databases.
- Starbase runs the checks and build itself before PR #1.
- A job the owner must look at stays "stopped", as today, instead of a new "parked" state.
- The build may reach the internet on HTTPS, because it fetches fonts.
- A stop after six "Carry on" messages.

## Left to the builder

Names, file layout, how crew effort is passed (the SDK `agents` option or a settings cap; check that it reaches subagents), whether added directories are writable in the lock, how narrow git's write list can be, and how failures are compared with the starting commit. Safety tests that pin today's refusals stay, and run with the lock on and off.

## Proof before it goes live

- Each refusal in "What the test showed" is a test that runs a real lock on this computer.
- The 95 cards of ORBIT-530 and every refused call of 526 and 518 are replayed: none may reach the owner.
- An independent review whose only question is how to get out of the lock (git hooks, the build, the specs, the app).
- Not needed, the owner's decision: explaining ORBIT-526's ten failed recordings. Recordings aren't finished as a feature; the owner tests locally once PR #1 is open. A recording that fails is reported in the brief and never stops Auto.
