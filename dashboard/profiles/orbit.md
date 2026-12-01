---
# Orbit (the Moxie portal). Starbase's registry keeps this copy (plan G31): Orbit's own
# repository doesn't carry a starbase.md yet. Once it does, that one is used instead.
name: Orbit
github: Moxie-Pest-Control-Phoenix/moxie-portal
remotes:
  fork: origin
  org: moxie
base: moxie/main

# A job's folder, branch and worktree. {n} is the ticket's number, {title} its short title.
slug: "orbit-{n}-{title}"
branch: "{kind}/{slug}"
kinds:
  feature: feature
  bug: fix
  # A bug in the hotfix lane (critical or high severity, in production): hotfix/orbit-<n>-<title>.
  hotfix: hotfix
worktree: "../orbit-{slug}"

# The release lane: fork branch, then the same-named org branch, then staging, then main
# (skills/orbit-ship/SKILL.md). In the brackets: who reviews and who merges each one (review rounds,
# lib/review-round.js reads them): "<who> reviews it", "<who> reviews and merges it", "<who> merges
# it", "you may merge it", and "@login" after a name for that person's GitHub login.
prRoute:
  - "PR #1: your fork's branch into the same-named branch on moxie (you review and merge it)"
  - "PR #2: the moxie branch into staging (you merge it)"
  - "PR #3: staging into main (the weekly release PR: the release bot opens it, not a job; the release owner reviews and merges it)"

# The hotfix lane (lib/lane.js): a production bug of severity critical or high. Its branch is
# hotfix/orbit-<n>-<title>, from moxie/main, and its PR #2 goes into main, never into staging.
hotfixRoute:
  - "PR #1: your fork's hotfix branch into the same-named hotfix branch on moxie (you review and merge it)"
  - "PR #2: the moxie hotfix branch into main (with the hotfix template, once it was tested on your computer and on the branch's preview; you merge it)"

# Changes here raise the review level to at least the one given (as lib/level-rules.js does today).
riskFloors:
  - path: "**/migrations/**"
    level: 3
    why: database changes
  - path: "**/*auth*/**"
    level: 3
    why: "sign-in, roles or permissions"
  - path: "**/*permission*/**"
    level: 3
    why: "sign-in, roles or permissions"

tryIt:
  app: app
  command: "npm run dev -- -p {port} -H 127.0.0.1"
  ports: 3001-3099
  url: "http://localhost:{port}"

# Copied from your main checkout into the job's worktree when you press Set up.
filesToCopy:
  - from: app/.env.local
    to: app/.env.local
    portKeys:
      - AUTH_URL
      - NEXTAUTH_URL
      - NEXT_PUBLIC_APP_URL
      - APP_URL
      - NEXT_PUBLIC_SITE_URL
      - SITE_URL
    signInSkip: DEV_BYPASS_AUTH

# The shared local database: its address is DATABASE_URL in the copied settings file.
database:
  urlKey: DATABASE_URL
  check: "pg_isready -h localhost"

setup:
  - "cd app && npm install"
  - "cd app && npx prisma generate"
# Stacks: a big ticket split into sections (stack.md). Each section gets its own worktree and
# branch, made from the stack's branch; after each section merges into it, these checks run there.
sectionWorktree: "../orbit-{n}-{section}"
sectionBranch: "{kind}/orbit-{n}-{section}"
checks:
  - "cd app && npm run check"
  - "cd app && npm run build"
# Starbase removes the worktree itself when you mark the job done and everything is on GitHub.
cleanup:
  - "git worktree remove ../orbit-{slug}"
---

# Orbit

How work is done in Orbit, for the app and for people reading this.

- **Remotes.** `origin` is your fork; `moxie` is the org repository, which is never pushed to. Work
  starts from the latest `moxie/main`.
- **A job from a ticket** is called `orbit-<number>-<short title>`. Its branch is
  `feature/<that name>`, or `fix/<that name>` for a bug, or `hotfix/<that name>` for a bug in the
  hotfix lane, with the same name in the fork and the org. Its worktree is the folder
  `orbit-<that name>` next to your main checkout.
- **Pull requests (the release lane)** go from your fork's branch to the org branch of the same name
  (PR #1), then to `staging` (PR #2). The weekly release PR, `staging` into `main` (PR #3), is opened
  by the release bot; it is not part of a job. `skills/orbit-ship/SKILL.md` has the details.
- **The hotfix lane.** A production bug of severity critical or high (Starbase reads the ticket's
  severity when the job starts, or you pick the lane in New job) gets a `hotfix/` branch from
  `moxie/main`. PR #1 goes from your fork's hotfix branch to the same-named org hotfix branch; PR #2
  goes from that branch into `main`, with the hotfix PR template, once the fix was tested on your
  computer and then on the org branch's Vercel preview. A bot brings `main` back into `staging`
  afterwards. A bug that exists only on staging is never a hotfix. CI only lets `hotfix/*` (and
  `staging`) into `main`, so the branch name must start with `hotfix/`.
- **Who reviews and merges.** You review and merge PR #1, and you merge PR #2 yourself in either
  lane: no one else's approval is needed. The release owner reviews and merges the weekly release PR.
- **Try it on your computer** runs the app in `app/` on its own port from 3001 to 3099, with
  `app/.env.local` copied from your main checkout, pointed at that port and with sign-in skipped
  (`DEV_BYPASS_AUTH=true`). The app only listens on this computer.
- **A stack** (a big ticket split into sections) gives each section the worktree
  `orbit-<number>-<section>` and the branch `feature/orbit-<number>-<section>`, made from the
  stack's own branch, and a port from the same range. After each section merges into the stack's
  branch, `npm run check` and `npm run build` run in `app/`; a failure undoes that merge.
- **Setup** (run these yourself in a new worktree for now): `npm install` and `npx prisma generate`
  in `app/`. The app doesn't run them by itself yet.
