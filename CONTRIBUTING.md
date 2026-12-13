# Contributing to lira

Thanks for your interest in contributing!

## Quick Dev Setup (No Jira Account Needed)

You can develop and test almost everything against the built-in disposable fake Jira server:

```sh
bun install
FIXTURE_PORT=3200 bun scripts/fixture-server.ts
```

Open http://127.0.0.1:3200 to drive the full app with synthetic fixture issues and zero external network calls.

## Developing Against a Real Jira Sandbox

Use the app's workspace menu to add a personal sandbox. Keep the work workspace read-only. All workspaces share the existing server; a sandbox does not need another port or process.

For source development on macOS, stop the existing server in Rex before switching launch modes, then run in its Rex window:

```sh
bun run dev "$HOME/Library/Application Support/Lira"
```

This mode restarts the backend on source changes and keeps Jira writes disabled. To test the production build, use `bun start` with the same home, then select the personal workspace. Existing named folders below `instances/` are legacy import sources, not new sandbox profiles. See [the architecture guide](./ARCHITECTURE.md).

## Checks Before Opening a PR

```sh
bun run typecheck
bun run lint
bun test
bun run build
```

Playwright end-to-end suite (against the disposable fixture server):

```sh
bunx playwright install chromium
bun run test:e2e -- --grep-invert "speed:"
```

It runs a worker per core. Failure traces are off locally (they cost about a third of the suite's CPU): rerun a failure with
`E2E_TRACE=1` to keep its trace in `test-results/`. CI always keeps them.

All the fast checks at once (typecheck, lint, unit tests, and the TLA+ models with their bug replays), in about 3 seconds:

```sh
bun run check:all
```

Only what your branch touched (lint of the changed files, Turborepo-cached typecheck and build of the affected packages
and their dependents, the tests beside or importing the changed modules, the models when a modelled file changed):

```sh
bun run check:changed          # against the merge base with origin/main; `HEAD` for uncommitted work only; --plan to preview
bun run hooks:install          # optional git pre-commit hook that lints staged files (jj never runs git hooks)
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
- Keep PRs focused and include unit or Playwright E2E tests for behavioral changes.
