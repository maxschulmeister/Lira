# Contributing to Lira

Thanks for your interest in contributing!

## Quick Dev Setup (No Jira Account Needed)

Run the desktop app and its real server against a synthetic Jira site, on a disposable home, with hot reload:

```sh
bun install
bun run dev:desktop
```

## Developing Against a Real Jira Sandbox

Use a personal sandbox Jira site, never a production one you do not want to write to. Give source runs their own folder, separate from the installed app's data:

```sh
bun run setup ~/lira-sandbox   # site, email, token, boards, and whether edits go to Jira
bun run dev ~/lira-sandbox     # restarts the backend on source changes, with Jira writes off
bun start ~/lira-sandbox       # the production build, with the edits setting setup saved
```

Use a port other than the installed app's (`PORT=4800 bun run dev ~/lira-sandbox`) when both run at once. See [the architecture guide](./ARCHITECTURE.md).

## Checks Before Opening a PR

```sh
bun run typecheck
bun run lint
bun test
bun run build
```

All the checks at once (typecheck, lint, unit tests, the TLA+ models with their bug replays, and the user journeys):

```sh
bun run check:all
```

The user journeys alone. Each one builds the real server and web app, runs it on a throwaway home against an in-memory
Jira (`e2e/fake-jira.ts`), drives it in Chromium, and reads Jira back to check what arrived. Run
`bunx playwright install chromium` once first:

```sh
bun run test:e2e
```

The journeys tagged `@sandbox` also run on the personal sandbox Jira before every release. They change one issue
(`SAM1-8`) and put it back afterwards. To run them yourself, give them the sandbox account; they never read the keychain:

```sh
E2E_JIRA=sandbox SANDBOX_JIRA_EMAIL=… SANDBOX_JIRA_TOKEN=… bun run test:e2e
```

A journey covers one thing a user does from start to finish, and asserts only what that user can see, after a reload, and
what Jira holds. Keep the suite to about ten journeys and under three minutes in CI, with no retries. Fix or delete a
flaky journey the same day. Pixel, layout and timing checks don't belong here.

Only what your branch touched (lint of the changed files, Turborepo-cached typecheck and build of the affected packages
and their dependents, the tests beside or importing the changed modules, the models when a modelled file changed):

```sh
bun run check:changed          # against the merge base with origin/main; `HEAD` for uncommitted work only; --plan to preview
bun run audit                  # bun audit, failing only on packages the app actually ships
bun run licenses               # dist/licenses/THIRD_PARTY_LICENSES.txt, packaged into the desktop app
bun run profile:startup        # Bun sidecar + Electron CPU profiles and a Chromium trace under dist/profiles/<time>/
```

Formal sync & inbox protocol verification (requires Java 21+ and `tla2tools.jar`):

```sh
bun run verify:models --prove-bugs
```

## Guidelines

- Keep Jira sync, outbox, and inbox reliability invariants intact (run `bun run verify:models --prove-bugs` if touching sync/outbox/inbox state).
- Never commit `.env`, `credentials.env`, `instances/`, or real company/user data. Fixtures must use synthetic keys, names, and text.
- Keep PRs focused, add unit tests for behavioral changes, and try UI changes by hand against a sandbox Jira.
