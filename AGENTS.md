# What we are building

We are building a fast, Linear-inspired local UI on a Jira Cloud backend: match Linear's speed, keyboard ergonomics, and polish unless the user asks for something different.

- Supports Kanban and Scrum boards on Jira Cloud. Story points are available for sprint boards. Components and time logging are out of scope.
- Goal: anyone who uses Jira Cloud can connect their own Jira account and use this app every day instead, with local-first speed.
- Jira names on the UI: Space = Linear Team, Epic = Linear Project, fix version = Linear Milestone, Sprint = Linear Cycle.
- Out of scope: bulk actions, shared views, triage, templates, recurring issues, real-time collaboration, and anything Jira can't store or run.
- Notifications and activity must carry everything the production Jira web app shows, drawn cleanly in Linear's style.

# Reference UI & Verification (Mandatory)

This app is a Linear clone on Jira Cloud. Never guess Linear's layout, styling, focus, or keyboard behavior from code alone:

1. **Check live Linear first (mandatory before UI, keyboard, focus, or interaction edits):** Use Browse MCP against the user's personal Linear workspace (`raj-chrome`, `https://linear.app/sairajchouhan`) to observe exact interactive behavior, focus chain, Escape rules, and transitions, and check `.raj/linear-bundle/` (when present locally) for exact CSS tokens, timings, and wording.
2. **Drive the dev server `:4800` visually before finishing (mandatory after UI, keyboard, focus, or interaction edits):** Rebuild and restart `:4800`, then open it via Browse MCP (it runs on the personal sandbox Jira, safe to write, per `verify-better-jira`), run through the changed flow end-to-end, and verify both visual output and DOM/focus invariants. Always close any tab you opened when done.
3. **Test one step past every transition & assert negative invariants:** Never stop an E2E test right at the state transition you changed (e.g. `Escape` restoring focus). Exercise the *next* user action (`j` → `Enter`) and assert uniqueness invariants (e.g. `toHaveCount(1)` on `[data-selected='true']` and `[data-focus-visible='true']`, `0px` layout shift).

## Rule enforcement table

| Rule | Enforced by |
| --- | --- |
| No undefined `bg-bg` surface token (use `bg-app`/`bg-panel`/`bg-col`/`bg-card`) | `better-jira/no-undefined-bg-token` in `lint/better-jira-rules.mjs` (`bun run lint`, CI) |
| Single focus chain on Board & List (`j`/`k`/arrows, `Enter`, `Escape` never leave two focus rings) | `e2e/keyboard-journeys.e2e.ts` (CI Playwright suite) |
| `⌘K` opens with 0px layout shift across Chromium & WebKit | `e2e/search-dialog-parity.e2e.ts` (CI Playwright suite) |
| Sync & inbox protocol invariants (outbox, uploads, read/unread marks, offline recovery) | `bun run verify:models --prove-bugs` (TLA+/TLC in CI) |
| Check live Linear (`raj-chrome`) before UI/keyboard/focus edits & verify visually on `:4800` before finishing | Mandatory workflow rule above (`AGENTS.md`, injected every turn) |

# Sites and servers

- **Prod is the user's installed released app: `127.0.0.1:4747`.** The user does their real work there. Agents never open, drive, stop, restart, update or uninstall it, never touch its LaunchAgent, and never read its data or cache folders. New code reaches prod only through a published release.
- **Dev is the source server: `127.0.0.1:4800`.** The main session starts and restarts it with `.raj/restart-server.sh`, using its existing separate dev data and Rex window. Its default profile is the user's personal sandbox Jira (`cloudsairaj.atlassian.net`), safe to write. Never point it at the work Jira, and never start another port for it.
- Jira tokens live in the store each profile chose (`credentialStore` in its `settings.json`): the system keychain (service `Lira`, item named by the profile folder) or its private `secrets/jira-credential.json` (0700 dir, 0600 file). A profile without a choice uses the file. `LIRA_HOME` is the only path override. Tests and disposable servers never touch the login keychain (`bun test` uses an in-memory one; e2e servers run with `LIRA_KEYCHAIN=off`).
- `instances/<name>/` is the old dev layout, kept only as a backup and import source.
- Dev servers run in Rex, never as background shells. Only the main session stops or restarts `:4800`. Never use port 6000, and never bind 4747–4756 (prod and its fallbacks).
- After making code updates in the main session, automatically rebuild and restart `:4800` in Rex without asking the user to restart it.
- Never write to a work/production Jira site through any app instance, script, or tool. Test and prove every change on the user's personal sandbox Jira, never the work Jira: on `:4800` (main session) or with `bun run test:real` (any checkout, including worktrees). The fake Jira (`scripts/fixture-server.ts`) is only the CI regression suite; it is never the proof that a change works.

# Safety

- Never read, print, or commit `.env`, `.env.*`, `credentials.env`, `instances/`, the prod or dev app root folders above, or Keychain values.
- Work Jira is strictly read-only for agents: never invoke any write or destructive Jira MCP tool against a work site.
- Never commit real company or personal data. Fixtures copy only the shape, with made-up keys, names, and text.
- Browser automation: use your own named session and close it when done; never touch the user's tabs.
- No `pkill` by pattern; stop only PIDs you started.

# Skills

- Use only pstack (vendored in `.agents/skills/`) and this project's own skills in `.agents/skills/` (`deslop`, `verify-better-jira`, `verify-sync-and-inbox`, `verify-lazy-recovery`, symlinked into `.claude/skills/` for Claude Code).
- `.claude/settings.json` enforces this allowlist in Claude Code with `disableBundledSkills` and `skillOverrides`.
- Start every subagent with T3 Code's `delegate_task`, never a harness's built-in subagent/Agent tool, even when a pstack skill says `Task` or `Agent`. Map each role from the pstack model rule below to `target`.

## pstack model configuration

Read `.agents/rules/pstack-models.md` (symlinked at `.claude/rules/pstack-models.md`) for role models:

@[pstack-models](.agents/rules/pstack-models.md)

# Local scratch directory (`.raj`, gitignored)

- Write a temporary doc only when needed; keep scratch notes/reports in `.raj/tmp/` and delete them once merged.
- Do not commit status-tracking files; report findings directly in replies or issues.
