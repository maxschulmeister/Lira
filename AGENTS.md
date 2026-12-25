# What we are building

We are building a fast local UI on a Jira Cloud backend: Linear's speed and keyboard ergonomics, with our own Jira-style look. The look is defined in `docs/design/jira-theme/HANDOFF.md`, not by Linear.

- Supports Kanban and Scrum boards on Jira Cloud. Story points are available for sprint boards. Components and time logging are out of scope.
- Goal: anyone who uses Jira Cloud can connect their own Jira account and use this app every day instead, with local-first speed.
- Jira names on the UI: Space = Linear Team, Epic = Linear Project, fix version = Linear Milestone, Sprint = Linear Cycle.
- Out of scope: bulk actions, shared views, triage, templates, recurring issues, real-time collaboration, and anything Jira can't store or run.
- Notifications and activity must carry everything the production Jira web app shows, drawn cleanly in the app's own style.

# Reference UI & Verification (Mandatory)

This app behaves like Linear but does not look like it. Two references, never mixed:

- **Look** (color, spacing, borders, radius, icons, what a card or row shows): `docs/design/jira-theme/HANDOFF.md` and the Figma file it links. Never restyle something to match Linear.
- **Behaviour** (keyboard, focus chain, Escape rules, transitions): Linear. Never guess it from code alone.

1. **Check live Linear before keyboard, focus or interaction edits** (not for visual edits): Use Browse MCP against the user's personal Linear workspace (`raj-chrome`, `https://linear.app/sairajchouhan`) to observe exact interactive behavior, focus chain, Escape rules, and transitions. If that workspace isn't available on this machine, keep the existing behaviour and say so.
2. **Drive the dev server `:4800` visually before finishing (mandatory after UI, keyboard, focus, or interaction edits):** Rebuild and restart `:4800`, then open it via Browse MCP (it runs on the personal sandbox Jira, safe to write, per `verify-better-jira`), run through the changed flow end-to-end, and verify both visual output and DOM/focus invariants. Always close any tab you opened when done.
3. **Check one step past every transition & assert negative invariants:** On `:4800`, never stop right at the state transition you changed (e.g. `Escape` restoring focus). Do the *next* user action (`j` → `Enter`) and check the uniqueness invariants: exactly one `[data-selected='true']` and one `[data-focus-visible='true']`, and `0px` layout shift.

## Rule enforcement table

| Rule | Enforced by |
| --- | --- |
| No undefined `bg-bg` surface token (use `bg-app`/`bg-panel`/`bg-col`/`bg-card`) | `better-jira/no-undefined-bg-token` in `lint/better-jira-rules.mjs` (`bun run lint`, CI) |
| Single focus chain on Board & List (`j`/`k`/arrows, `Enter`, `Escape` never leave two focus rings) | Focus model in `bun run verify:models --prove-bugs` (TLA+/TLC in CI), `focus-store.test.ts`, `e2e/board-keyboard.e2e.ts` (`bun run test:e2e`, CI), and the `:4800` check above |
| Sync & inbox protocol invariants (outbox, uploads, read/unread marks, offline recovery) | `bun run verify:models --prove-bugs` (TLA+/TLC in CI) |
| Follow `docs/design/jira-theme/HANDOFF.md` for visuals, check live Linear before keyboard/focus edits & verify visually on `:4800` before finishing | Mandatory workflow rule above (`AGENTS.md`, injected every turn) |

# Sites and servers

- **Prod is the user's installed released app: `127.0.0.1:4747`.** The user does their real work there. Agents never open, drive, stop, restart, update or uninstall it, never touch its LaunchAgent, and never read its data or cache folders. New code reaches prod only through a published release.
- **Dev is the source server: `127.0.0.1:4800`.** The main session starts and restarts it with `.raj/restart-server.sh`, using its existing separate dev data and Rex window. Its default profile is the user's personal sandbox Jira (`cloudsairaj.atlassian.net`), safe to write. Never point it at the work Jira, and never start another port for it.
- Jira tokens live in the store each profile chose (`credentialStore` in its `settings.json`): the system keychain (service `Lira`, item named by the profile folder) or its private `secrets/jira-credential.json` (0700 dir, 0600 file). A profile without a choice uses the file. `LIRA_HOME` is the only path override. Tests and disposable servers never touch the login keychain (`bun test` uses an in-memory one; disposable servers run with `LIRA_KEYCHAIN=off`).
- Dev servers run in Rex, never as background shells. Only the main session stops or restarts `:4800`. Never use port 6000, and never bind 4747–4756 (prod and its fallbacks).
- After making code updates in the main session, automatically rebuild and restart `:4800` in Rex without asking the user to restart it.
- Never write to a work/production Jira site through any app instance, script, or tool. Test and prove every change on the user's personal sandbox Jira, never the work Jira: on `:4800` (main session). The in-memory Jira in `e2e/fake-jira.ts`, behind `bun run dev:desktop` and the CI run of `bun run test:e2e`, is a guard and a way to run the app without a Jira account; it is never the proof that a change works.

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
