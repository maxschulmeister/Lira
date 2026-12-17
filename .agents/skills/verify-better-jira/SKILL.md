---
name: verify-better-jira
description: Drive better-jira the way a user does and prove a change works, on the writable personal sandbox workspace of the dev server on :4800 through the browse MCP, or on the fake Jira through the Playwright e2e harness. Use to reproduce a bug, verify a fix or feature, or capture before/after evidence.
---

# Verify better-jira

Two surfaces. Pick by what the proof needs.

- **Real Jira (primary).** The dev server on `:4800` runs on the user's personal sandbox Jira, which you may write to. Drive it in your own browser tab with the browse MCP. Proves what real Jira does with the app's writes.
- **Fake Jira (CI regression only, never the proof).** The Playwright suite in `e2e/` against `scripts/fixture-server.ts`. Add to it only for states real Jira can't make on demand: refused writes, unanswered writes, a change "made in Jira" mid-test, a dropped connection at an exact moment.

## Where it lives

| | URL |
| --- | --- |
| app (sandbox) | `http://127.0.0.1:4800/` |
| API (sandbox) | `http://127.0.0.1:4800/api/…` |

The dev server runs this checkout's source with its own data in `~/Library/Application Support/Lira-dev`. It runs the code it was built from: after a change, the main session rebuilds and restarts it with `.raj/restart-server.sh`; nothing reloads on its own. `:4747` is the user's installed prod copy: never open, drive or restart it.

Never start a second server, on another port or from another build. Only the main session starts or stops the dev server.

Worktrees have no `:4800` of their own. Prove a worktree change on the real sandbox with `bun run test:real` (`e2e/*.real.ts`), adding a real journey for the change; the main session also verifies it on `:4800` before landing.

## Check first

```sh
.agents/skills/verify-better-jira/verify.sh doctor
```

Read-only: GETs only, no clicks, no writes. It reads `/api/client` and passes only when the `site` is the sandbox Jira (never `contentstack.atlassian.net`), `writable` is `true`, and its issue list is non-empty. It warns when workspace source is newer than the build the dev server runs (`dist/Lira-dev/index.js`). Run it first, and again whenever anything looks off. If it reports another site, stop and drive nothing.

## Drive

- Open your own named browser tab on `http://127.0.0.1:4800/` only, and close it when finished. Never touch the user's tabs.
- Drive via `browse execute --tab verify-better-jira --file -` (stdin script) or individual `browse` subcommands; inspect with `await snapshot({ within: "body", interactive: true })` and act on refs or roles.
- Paths below are relative to that tab: `/board/1/all` is `http://127.0.0.1:4800/board/1/all`.
- Open an issue by clicking its title text: `page.getByText("<title>", { exact: true }).first().click()`.
- Save state is the status `Jira save status`: `Saved to Jira`, `Still sending N to Jira: …`, or `Not saved to Jira: …`.
- Offline: `await browse.emulate({ offline: true })`, and `{ offline: false }` to reconnect.

## Read back what Jira holds

```sh
.agents/skills/verify-better-jira/verify.sh jira '/rest/api/3/issue/SAM1-9?fields=summary,priority,status,updated'
.agents/skills/verify-better-jira/verify.sh jira '/rest/api/3/issue/SAM1-9/changelog'
.agents/skills/verify-better-jira/verify.sh jira SAM1-9            # the issue as the app mirrors it
.agents/skills/verify-better-jira/verify.sh jira SAM1-9 history    # its Jira changelog
```

Read-only GETs on the sandbox Jira, authenticated from the dev profile's own credential store into the request process only: nothing is printed but the JSON. `/rest/…` paths are refused unless `:4800` and the credential both report the sandbox site, so the work Jira is unreachable from here.

Fake Jira: `bun run test:e2e` runs everything. `bunx playwright test <file> -g "<name>"` runs one flow, and `--repeat-each 30` runs an intermittent one. Traces are off locally; `E2E_TRACE=1` keeps one per failed test. Write a new flow in `e2e/*.e2e.ts` with `test` and `app` from `e2e/app.ts`. `bun run test:e2e --project=webkit` runs the WebKit set the desktop shell renders with.

`bun run test:real` (`e2e/journeys.real.ts`) runs real-Jira journeys on a dedicated build at `:3052`, reads each result back from Jira, and puts issues back after every test.

The feature map in `features/README.md` holds one recipe per feature.

## Evidence

```sh
D=$(.agents/skills/verify-better-jira/verify.sh evidence <run-id>)   # .raj/tmp/verify/runs/<run-id>
```

- Capture the action and resulting state: screenshot before/after, save status text, ARIA snapshot, and `verify.sh jira` JSON before/after.
- Exercise the real user path, never internal setters or test-only endpoints.

## Cleanup

1. Put back any Jira data the run changed, through the UI, and confirm with `verify.sh jira`.
2. Close your browser tab. Don't stop or restart the dev server.

## Gotchas

- Two runs editing the same sandbox issue at once clobber each other; pick distinct issues.
- Don't add, rename or remove workspaces in the workspace menu: that edits the dev app root.
- Don't add or remove Jira boards on the sandbox mid-run if another run is watching the same board.
